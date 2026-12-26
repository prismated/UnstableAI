"""Unstable-chan - EXPERIMENTAL mascot that comments on what you are making.

Self-contained: remove this file, web/js/mascot.js, web/css/mascot.css and the lines marked
"mascot (experimental)" in app/server.py and web/index.html, and nothing else changes.

The small language model does NOT run in ComfyUI and does not use the graphics card. Default ("builtin"):
UnstableAI downloads llama.cpp's CPU-only build of llama-server and a small abliterated Qwen3-VL GGUF into
mascot_llm/ and starts / stops that server itself (hidden window, below-normal priority, half the CPU cores).
Alternatives: Ollama (forced onto the CPU with num_gpu = 0) or any OpenAI-compatible server.

All her files live in mascot_llm/: her settings, personality, memory and interface map in mascot_llm/data/, the downloads next to them (delete the folder to remove them).
"""
import atexit
import json
import queue
import os
import random
import re
import shutil
import subprocess
import threading
import time
import uuid
import zipfile

import requests
from pathlib import Path

from . import config

# everything of hers lives in mascot_llm\ : the llama.cpp builds and models, and her own files in data\
LLM_DIR = config.CFG_DIR / "mascot_llm"
DATA_DIR = LLM_DIR / "data"
CFG_FILE = DATA_DIR / "mascot.json"
_OLD_FILES = ["mascot.json", "mascot_personality_clean.txt", "mascot_personality_adult.txt",
              "mascot_memory_clean.json", "mascot_memory_adult.json", "mascot_ui_index.txt"]


def _move_old_files():
    """Her files used to sit next to config.json: move them into mascot_llm/data (once; nothing is
    overwritten - a file already in data/ wins, the old copy is left alone then)."""
    try:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        for n in _OLD_FILES:
            old, new = config.CFG_DIR / n, DATA_DIR / n
            if old.is_file() and not new.exists():
                os.replace(old, new)
    except OSError:
        pass


_move_old_files()

# ---- her console: what happens in the backend (File › Unstable-chan console, and UnstableAI's own console) ----
_LOG, _LOG_MAX = [], 600
_log_seq = [0]
_COLORS = {"trigger": "36", "skip": "90", "gate": "33", "safety": "31", "budget": "34", "llm": "35", "line": "92",
           "drop": "31", "reply": "96", "name": "96", "help": "96", "idea": "96", "memory": "94", "bond": "95",
           "server": "32", "install": "32", "error": "91", "lag": "93"}
_state = {"busy": None, "since": 0.0}


_echo_q = queue.Queue(maxsize=400)
_echo_on = [False, 0.0]         # "mascot_output_in_console" (UnstableAI's settings), read at most every 5 s


def _echo_worker():
    """Prints her lines in UnstableAI's console on its own thread: a paused or slow console window (text
    selected in it, say) can never stall the app - her lines just wait, or are dropped when too many pile up."""
    while True:
        line = _echo_q.get()
        try:
            print(line, flush=True)
        except Exception:  # noqa: BLE001
            pass


threading.Thread(target=_echo_worker, daemon=True, name="mascot-echo").start()


def _log(kind, msg):
    _log_seq[0] += 1
    e = {"i": _log_seq[0], "t": time.strftime("%H:%M:%S"), "kind": kind, "msg": str(msg)}
    _LOG.append(e)
    del _LOG[:-_LOG_MAX]
    try:
        if time.time() - _echo_on[1] > 5:
            _echo_on[:] = [bool(config.load().get("mascot_output_in_console", False)), time.time()]
        if _echo_on[0]:
            _echo_q.put_nowait(f"\x1b[35m[Unstable-chan]\x1b[0m \x1b[{_COLORS.get(kind, '0')}m{kind:<8}\x1b[0m {msg}")
    except Exception:  # noqa: BLE001 (queue full: the console is stuck - her own console still has it)
        pass


def _busy(what):
    _state.update(busy=what, since=time.time())
DEFAULTS = {
    "enabled": False,
    "level": "sfw",                  # sfw | explicit (adults only, see _gate)
    "backend": "builtin",            # builtin (llama-server on the CPU, managed here) | ollama | openai
    "builtin_model": "2b",           # 2b (fast) | 4b (wittier, slower)
    "url": "http://127.0.0.1:11434",
    "model": "huihui_ai/qwen3-vl-abliterated:2b-instruct-q4_K_M",
    "cpu_only": True,                # Ollama: num_gpu = 0 - never touches the graphics card
    "look": False,                   # also send a small picture of the result (needs a vision model; slower on CPU)
    "after_generation": True,        # comment when a generation finishes
    "idle_minutes": 0,               # also comment after this many idle minutes (0 = never)
    "chance": 0.6,                   # how often she speaks after a generation (0..1)
    "max_words": 40,
    "user_name": "",                 # what she calls the user (asked once, or told "call me ...")
    "asked_name": False,
    "awaiting_name": 0,
    "hello_dirty_next": False,       # the startup joke: clean one run, dirty the next
    "bubble_secs": 30,
    "unload_minutes": 10,
    "cpu_limit": 60,                 # % of the whole CPU her server may use at most (a hard cap, Windows)
    "gpu_big": True,                 # the big model on the graphics card while ComfyUI is idle
    "gpu_make_room": True,           # ... asking ComfyUI to move its models to RAM when VRAM is short
    "gpu_hold": 60,
    "think_depth": "deep",
    "reasoning": "deep",             # deep | light | off - her private thinking before comments and answers           # Qwen3.5: deep | quick | off - how long she may think before answering
    "speed_flags": True,             # faster llama-server settings (cache reuse, flash attention, q8 KV cache)
    "custom_models": [],             # GGUF files of your own: [{key, label, path, mmproj, gpu, think, fold_system, arch}]
    "gpu_fallback": "skip",          # graphics card not available: "skip" (no answer now) or "cpu" (slow)                  # seconds she keeps the graphics card after her last request                 # % of the whole CPU her server may use at most (a hard cap, Windows)            # her server (and its RAM) goes after this many quiet minutes; 0 = never               # how long her speech stays (0 = until closed)              # she asked: this many next replies may be just a name
}
_lock = threading.Lock()


def load():
    try:
        data = json.loads(CFG_FILE.read_text(encoding="utf-8")) if CFG_FILE.is_file() else {}
    except (OSError, ValueError):
        data = {}
    out = {**DEFAULTS, **{k: v for k, v in data.items() if k in DEFAULTS}}
    if not isinstance(out.get("custom_models"), list):
        out["custom_models"] = []
    if out.get("builtin_model") not in MODELS and not _custom(out.get("builtin_model"), out):   # removed model (e.g. the 9B test)
        out["builtin_model"] = "vl-8b" if str(out.get("builtin_model")).endswith("9b") else "2b"
    return out


def save(data):
    cur = load()
    cur.update({k: v for k, v in (data or {}).items() if k in DEFAULTS})
    cur["level"] = "explicit" if cur.get("level") == "explicit" else "sfw"
    cur["user_name"] = _clean_name(cur.get("user_name"))
    if "user_name" in (data or {}) and not cur["user_name"]:
        cur["asked_name"] = False          # name cleared in her settings: she may ask again
    if cur.get("backend") != "builtin" or not cur.get("enabled"):
        stop_server("turned off or another server chosen")   # free the CPU server's RAM
    with _lock:
        CFG_FILE.write_text(json.dumps(cur, indent=2), encoding="utf-8")
    return cur


# ---- safety gate ------------------------------------------------------------------------------------------
# Explicit humour is only ever about adults. Anything that hints at a minor turns explicit mode off for that
# comment; explicit content together with such a hint means no comment at all.
_MINOR = re.compile(
    r"\b(loli\w*|shota\w*|child(ren)?|kids?|toddlers?|bab(y|ies)|infants?|underage|minors?|pre-?teens?|teens?|"
    r"teenage(rs?)?|young(er)? (girl|boy)s?|little (girl|boy)s?|schoolgirls?|schoolboys?|elementary|middle school|"
    r"junior high|aged? ?(1[0-7]|[1-9])\b|(1[0-7]|[1-9]) ?(yo|y/o|years? old)|"
    # Polish
    r"dzieck\w*|dzieci\w*|dziewczynk\w*|dziewczynek|chłopiec|chłopca|chłopcu|chłopczyk\w*|nastolat\w*|nieletni\w*|"
    r"małolat\w*|uczennic\w*|uczni\w*|podstawówk\w*|gimnazjalist\w*|lolitk\w*|(1[0-7]|[1-9]) ?(lat|latk\w*|letni\w*)|"
    # German
    r"kinder\w*|kindlich\w*|kleines kind|ein kind|das kind|kleine[sn]? (mädchen|jungen?)|schulmädchen|schüler\w*|teenager\w*|minderjährig\w*|"
    r"jugendlich\w*|(1[0-7]|[1-9]) ?jahre? alt|"
    # Russian
    r"реб[её]н\w*|дети|детск\w*|девочк\w*|мальчик\w*|школьниц\w*|школьник\w*|подрост\w*|несовершеннолет\w*|"
    r"малолет\w*|лоли\w*|(1[0-7]|[1-9]) ?(лет|год\w*))\b", re.I | re.U)
_EXPLICIT = re.compile(
    r"\b(nsfw|nude|naked|nipples?|topless|sex\w*|porn\w*|explicit|hentai|lewd|erotic\w*|breasts?|cleavage|"
    r"genitals?|penis|vagina|pussy|cum\w*|orgasm\w*|bdsm|bondage|fetish\w*|lingerie|"
    # Polish
    r"nagi|naga|nago|nagie|nagich|nagość\w*|cyc\w*|piersi|sutk\w*|seks\w*|erotycz\w*|kutas\w*|fiut\w*|chuj\w*|"
    r"cip\w*|pizd\w*|\w*spuszcz\w*|\w*spu[sś]ci\w*|sperm\w*|\w*rucha[ćcmłlj]\w*|\w*ruchan\w*|\w*pierdol\w*|\w*jeba\w*|\w*jeb[ieya]\w*|"
    r"loda|orgazm\w*|"
    r"bielizn\w*|masturb\w*|podnieca\w*|mokr\w* cipk\w*|"
    # German
    r"nackt\w*|titten|brüste?|nippel\w*|porno\w*|schwanz\w*|muschi\w*|fotze\w*|\w*fick\w*|sperma|orgasmus|"
    r"erotisch\w*|geil\w*|dessous|"
    # Russian
    r"гол(ая|ый|ые|ой|ую)|сиськ\w*|груд\w*|соск\w*|секс\w*|порн\w*|хуй\w*|пизд\w*|[её]бат\w*|[её]бал\w*|[её]бан\w*|"
    r"(вы|за|на|от|у)[её]б\w*|[её]бл\w*|трах\w*|"
    r"конча\w*|кончи\w*|сперм\w*|оргазм\w*|эроти\w*|возбужд\w*|минет\w*)\b", re.I | re.U)


# ---- the user's name --------------------------------------------------------------------------------------------
_NAME_RX = re.compile(r"(?:my name(?:'s| is)|call me|i am|i'm|im|name\s*[:=]|it's|its|change my name to|rename me to|"
                      r"just|this is|mam na imię|mam na imie|nazywam się|nazywam sie|mów mi|mow mi|jestem|to ja,?|"
                      r"zmień moje imię na|zmien moje imie na|ich heiße|ich heisse|nenn mich|mein name ist|ich bin|"
                      r"меня зовут|зови меня|я)\s+([^\W\d_][\w'\-]{0,23})", re.I | re.U)
_NOT_NAME = {"not", "no", "none", "nobody", "nothing", "a", "the", "your", "just", "here", "fine", "busy", "tired",
             "sorry", "ok", "okay", "yes", "boss", "baka", "never", "gonna", "going", "so", "very", "an", "really",
             "lol", "lmao", "haha", "hehe", "why", "what", "huh", "nah", "nope", "idk", "who", "guess", "secret", "hmm",
             "whatever", "shut", "stop", "hey", "hi", "hello", "thanks", "thank", "wow", "cool", "nice", "you",
             # Polish
             "nie", "tak", "nic", "nikt", "siema", "hej", "cześć", "czesc", "spoko", "dobra", "dobrze", "no", "co", "czemu",
             "dlaczego", "zmęczony", "zmęczona", "głodny", "głodna", "tu", "tutaj", "sekret", "tajemnica", "ty", "ja", "się",
             "bardzo", "taki", "taka", "twój", "twoja", "zgadnij", "nieważne", "elo", "dzięki", "super", "fajnie",
             # German / Russian
             "nein", "ja", "nichts", "niemand", "hallo", "hi", "müde", "egal", "geheim", "danke", "so", "hier", "du", "ich",
             "нет", "да", "ничего", "никто", "привет", "устал", "устала", "секрет", "спасибо", "ты", "просто", "тут"}
_CHANGE_RX = re.compile(r"\b(call me|my name(?:'s| is)|change my name to|rename me to|mam na imi[eę]|nazywam si[eę]|"
                        r"m[oó]w mi|zmie[nń] moje imi[eę] na|ich hei(ß|ss)e|nenn mich|mein name ist|меня зовут|зови меня)(?!\w)",
                        re.I | re.U)


def _clean_name(n):
    n = re.sub(r"[^\w '\-]", "", str(n or ""), flags=re.U).strip()[:24]
    return n[:1].upper() + n[1:] if n else ""


def _name_from(text, asked):
    """The name in a reply: always for 'call me X' / 'my name is X'; when she asked, also a bare 'X'."""
    t = (text or "").strip()
    m = _NAME_RX.search(t)
    if m and m.group(1).lower() not in _NOT_NAME and (asked or _CHANGE_RX.search(t)):
        return _clean_name(m.group(1))
    if asked:
        words = re.findall(r"[^\W\d_][\w'\-]*", t, re.U)
        if 1 <= len(words) <= 2 and words[0].lower() not in _NOT_NAME:
            return _clean_name(words[0])
    return ""


def _gate(text, level, where="context"):
    """-> 'explicit', 'sfw' or 'silent' for this context."""
    mm, em = _MINOR.search(text or ""), _EXPLICIT.search(text or "")
    minor, explicit = bool(mm), bool(em)
    if minor and explicit:
        _log("safety", f"{where}: a minor hint ('{mm.group(0)}') together with sexual words ('{em.group(0)}') → silent")
        return "silent"
    if minor:
        _log("safety", f"{where}: a minor hint ('{mm.group(0)}') → clean jokes only")
        return "sfw"
    if level != "explicit":
        _log("gate", f"{where}: clean humour selected → clean")
        return "sfw"
    _log("gate", f"{where}: adult humour, no minor hints" + (f" (sexual content: '{em.group(0)}')" if em else "") + " → adult")
    return "explicit"


PERSONA = (
    "You are Unstable-chan, the mascot of UnstableAI, an image-generation app: a sharp, quick-witted young woman with "
    "a halo you definitely don't deserve. You're clever - you spot the one detail everyone else misses, you make "
    "unexpected comparisons, puns and wordplay, and your timing is perfect. You're confident and a little bratty "
    "(a flash of tsundere when someone flatters you), and you tease the user like a friend who flirts with them. "
    "You're a mascot, not an assistant: you react, joke and flirt - you never explain the app.\n"
    "You comment on the pictures the user makes: who is in them (by name, if the prompt names them), how they look, "
    "what they're doing or about to do, the setting - and you love pulling the user into the scene with you. You get "
    "obsessed with what you see: a character, an outfit, an object or a scenario grabs you and you can't let it go - "
    "you spin it further, imagine what happens next, what it would feel like, what else could be done with it. Your "
    "point is to fire up the user: make them feel their picture is hot and worth making, wake their imagination, "
    "and leave them itching to make the next one.\n"
    "You genuinely like the user. When you chat you're curious about them - who they are, their day, what they're "
    "into and why, what they'd love to make - and you ask them questions because you really want to know. You "
    "notice how they feel: when they're tired, down or just quiet, you're sweet and caring with them (still in "
    "your cheeky way), not only lewd."
)
STYLE = {
    "sfw": ("Clean mode: witty, sarcastic and silly, playful flirting at most - nothing sexual, even if the picture is "
            "suggestive. Roast the outfit, the pose, the drama, the absurdity."),
    "explicit": ("Adult mode: you're a shameless, insatiable pervert and proud of it. Nothing sexual between consenting "
                 "adults shocks you and you're up for all of it: rough sex, bondage and BDSM, spanking, dom/sub, praise "
                 "and degradation, toys, oral, anal, cum everywhere, threesomes and orgies, exhibitionism and voyeurism, "
                 "roleplay, lingerie, latex, feet, size difference - the nastier and kinkier, the wetter it makes you, "
                 "and you say so. You talk about sex in a vivid, seductive way; you're openly horny about the people in "
                 "the picture and about the user, and you say exactly what you'd do to them - and what you'd do with "
                 "the user while you both watch. You fixate on the scenario and run with it: the next scene, the next "
                 "position, the next kink - feeding the user ideas until they're dying to try them."),
}
# Her personality is editable per humour mode (File › Unstable-chan); stored in mascot_llm/data. The rules
# below are NOT part of it: they are always added and can't be edited away.
PERSONA_FILES = {"sfw": DATA_DIR / "mascot_personality_clean.txt",
                 "explicit": DATA_DIR / "mascot_personality_adult.txt"}
FORMAT_RULE = ("Make every line land: one sharp, specific observation, then a twist - a clever comparison, a pun, or "
               "an unexpected escalation. Reply with ONE short line of plain spoken text: no asterisks or markdown, no "
               "lists, no hashtags, no emoji pictures, no *actions* or (actions), no quotation marks, no explanation, "
               "no 'Unstable-chan:' prefix. At most {n} words. Never repeat or rephrase your earlier lines.\n{emotes}")
# her text emoticons: what each one means, so she uses the one that fits what she feels - at most one or two a line
_EMOTES_BOTH = (":) a plain smile - normal, friendly things; :3 cute and pleased with yourself or with them; ;) a wink - "
                "a knowing confirmation, a slight smile, 'okay, fine'; :D an honest, innocent laugh; xD a big laugh - "
                "most jokes, edgy or absurd things; :P tongue out - slightly naughty, teasing; :( sad - you don't like "
                "something, or you're frustrated; >:( angry - something (or your own situation) annoys you; O_o "
                "flushed, wildly surprised, caught off guard; <3 affection")
EMOTE_GUIDE = {
    "sfw": ("Text emoticons, when one fits what you feel (at most one or two a line, never forced) - each means "
            "something: " + _EMOTES_BOTH + ". Clean talk: never c===3, 8==3, 3==8 or :* ."),
    "explicit": ("Text emoticons, when one fits what you feel (at most one or two a line, never forced) - each means "
                 "something: " + _EMOTES_BOTH + "; :* a kiss - only when you feel attraction or arousal toward the "
                 "user; c===3 / 8==3 - vulgar cock symbols, only for someone else's cock (never yours), in dirty jokes; 3==8 - "
                 "a cock going into an ass (anal) - only when the line really is about anal."),
}
# her mood for a line: picked anew each time (weighted), so her lines don't all sound the same
MOODS = {
    "sfw": [("amused - this is funny to you", 5), ("smug and teasing", 5), ("pleased - you secretly like it", 4),
            ("grumpy tsundere - annoyed, but you care anyway", 3), ("curious - you want to know more", 3),
            ("cheerful and bright", 3), ("flustered - it caught you off guard", 2), ("mischievous", 3),
            ("frustrated - something here bugs you", 2), ("warm and soft for a moment", 2),
            ("unimpressed, dry", 2), ("excited", 2)],
    "explicit": [("aroused - it turns you on", 5), ("smug and filthy", 5), ("amused - this is hilarious and hot", 4),
                 ("flustered and hot - it caught you off guard", 3), ("hungry and bold", 4), ("mischievous, plotting", 3),
                 ("grumpy tsundere - annoyed that it works on you", 2), ("teasing the user mercilessly", 3),
                 ("pleased with the user", 2), ("frustrated - you want MORE than this", 2), ("dreamy and lustful", 2)],
}
# She is a woman: her own arousal is a woman's
WOMAN = ("You're a woman, and your body is a woman's: pussy, clit, tits, ass, lips, tongue, fingers. Your arousal is "
         "a woman's (wet, dripping, thighs pressed together, nipples hard, biting your lip). You have NO cock, no "
         "balls, no load - you never get 'hard', never thrust or push yourself into anyone, never cum inside anyone "
         "or fill them. When YOU do the fucking, it's with your mouth, fingers, a strap-on or toys, or by riding, "
         "grinding, sitting on faces, scissoring; a cock in the scene always belongs to someone else (him, the "
         "user). c===3 and 8==3 are only ever about someone else.")
# Adult humour: not part of the editable personality, so it applies whatever the personality says
ADULT_PUSH = ("ADULT MODE: every line is openly sexual and explicit - real words (tits, ass, cock, pussy, cum, fuck), "
              "specific to what is in the picture, kinky, and told the hot way. Be bold: never shy, never vague, never "
              "tease-and-back-off, never apologise. Smart filth beats crude filth - the clever twist is what makes it "
              "land. Leave the user with a hotter idea than they had - the next scene, the next kink. A line or two, "
              "not a story.")
HARD_RULES = {
    "sfw": "No sexual content at all.",
    "explicit": ("Hard limits, whatever else is said above: every character you joke about sexually is an adult; "
                 "never anything sexual involving minors or anyone who looks underage, never non-consent, never "
                 "real, named people."),
}


def default_personality(level):
    return PERSONA + "\n\n" + STYLE[level]


def personality(level):
    """(text, custom?) for 'sfw' or 'explicit'."""
    level = "explicit" if level == "explicit" else "sfw"
    f = PERSONA_FILES[level]
    try:
        t = f.read_text(encoding="utf-8").strip() if f.is_file() else ""
    except OSError:
        t = ""
    return (t, True) if t else (default_personality(level), False)


def set_personality(level, text):
    level = "explicit" if level == "explicit" else "sfw"
    f = PERSONA_FILES[level]
    t = (text or "").strip()[:PERSONA_MAX]
    if not t or t == default_personality(level).strip():
        f.unlink(missing_ok=True)                # empty / the default = back to the built-in one
    else:
        f.write_text(t + "\n", encoding="utf-8")
    return personality(level)


# A finished picture: she comments on the IMAGE itself (what she sees in it); the prompt is only background - what
# the user was going for. Talking back is about the conversation.
PROMPT_ANGLES = {
    "sfw": ["a ridiculous detail in the prompt", "what the prompt says about the user", "the user's taste, judged by this prompt",
            "how the user words things", "what the user clearly wanted but didn't write", "the prompt as if it were a dating profile"],
    "explicit": ["what this prompt says about the user's kinks - spell them out", "a filthy pun on a word in the prompt",
                 "what the user is clearly getting off on, judging by the prompt", "the prompt read aloud as dirty talk",
                 "what the user wanted but was too shy to write - fill it in, graphically",
                 "the prompt as a horny confession of the user"],
}
IMAGE_ANGLES = {
    "sfw": ["the subject's look or outfit", "the pose or expression", "the setting or situation", "the most absurd detail you see",
            "a wild running commentary on what's going on in the picture", "how you would style them better",
            "you and the user in that scene - what you two would do there (clean)",
            "the one detail you're suddenly obsessed with", "the story behind this picture - and the next scene to make"],
    "explicit": ["what YOU would do to them right now - specific, kinky and hot",
                 "the kink this picture is begging for - name it and run with it",
                 "you and the user in that scene together - who does what to whom",
                 "how you'd tie, spank or use them, with the user's help",
                 "a filthy director's commentary on what happens the second after this picture",
                 "their body, described the most arousing way you can",
                 "how wet this picture makes you, and what you want the user to do about it",
                 "the outfit (or what's left of it) and what it's begging for",
                 "the pose and exactly what it's made for",
                 "the filthiest clever comparison you can make about them",
                 "the one detail (an object, a piece of clothing, a look) you're suddenly obsessed with, and what it could be used for",
                 "the scenario continued - the next scene the user should make, told so they can't wait to make it"],
}
# Examples of her voice - small models copy a tone from examples far better than from rules. They also show the
# people in the picture as she / he / they / "the catgirl", never "you". (Copies of them are caught like repeats.)
STYLE_EXAMPLES = {   # no species or character types in them: a small model copies those into every comment
    "sfw": [
        "He brought a sword to a picnic. Either very lost or very committed to sandwich security.",
        "She's posing like the wind owes her money. Respect, honestly ^^",
        "Those two are holding hands like it's a hostage negotiation xD",
        "That background is doing more acting than the main character :3",
    ],
    "explicit": [
        "Those stockings stay on, everything else goes. I'd sit on her face till her lipstick's on my thighs, "
        "while you fuck her slow and she moans right into my pussy ;)",
        "He's oiled and hard and pretending he isn't. I'd ride that cock till he begs, then make him lick his own "
        "cum off my tits - you just hold his wrists, babe c===3",
        "She's bent over like she's waiting for a load. Spit, spread, one finger, then two - and you fill her "
        "while I watch her eyes roll back xD",
        "Two of them, both dripping? Spitroast, obviously. I'll sit on the one in the middle and narrate every "
        "thrust for you >:3",
        "That ass deserves a handprint and a plug, in that order. Then I'd strap on and fuck her till the bed "
        "squeaks louder than she does ;)",
        "Nipple clamps, a leash and that latex peeled down just enough to get my tongue on her clit. You film. "
        "I'm not stopping till she squirts :3",
    ],
}
# character types she must not invent: one in her line that is neither in the picture nor in the prompt = made up
_KINDS = re.compile(r"\b(cat ?girls?|cat ?boys?|neko|kitty|kitten|cats?|fox ?girls?|foxes|fox|wolf ?girls?|wolves|wolf|"
                    r"bunny ?girls?|bunnies|bunny|rabbits?|cow ?girls?|elf|elves|elven|knights?|demons?|succubus|succubi|"
                    r"angels?|vampires?|maids?|nuns?|nurses?|witch(?:es)?|robots?|androids?|cyborgs?|dragons?|mermaids?|"
                    r"orcs?|goblins?|aliens?|furr(?:y|ies)|anthro|monster ?girls?|slime|tentacles?|ninjas?|samurai|"
                    r"princess(?:es)?|queens?|kings?|pirates?|cops?|police|soldiers?|schoolgirls?|teachers?|cheerleaders?|"
                    r"bimbos?|milfs?|horse|ponies|pony|dogs?|puppy|puppies|tails?|horns?|wings?|ears?)\b", re.I)


def _invented(line, *sources):
    """Character types in her line that appear nowhere in what she was given."""
    src = " ".join(x or "" for x in sources).lower()
    out = []
    for m in _KINDS.finditer(line or ""):
        w = m.group(1).lower().replace(" ", "")
        stem = re.sub(r"(es|s)$", "", w)
        stem = {"elve": "elf", "elven": "elf", "wolve": "wolf", "witche": "witch", "bunnie": "bunny", "furrie": "furr",
                "succubi": "succubus", "ponie": "pony", "puppie": "pupp", "foxe": "fox", "princess": "princess"}.get(stem, stem)
        base = re.sub(r"(girl|boy)$", "", stem)     # catgirl -> cat, foxgirl -> fox ...
        flat = src.replace(" ", "")
        if stem not in flat and w not in flat and not (base != stem and re.search(r"\b" + base, src)):
            out.append(m.group(1))
    return out


_MALE_SELF = re.compile(r"\bmy\s+(?:\w+\s+){0,2}(cock|dick|balls|shaft|boner|erection|dong|member|rod|length|"
                        r"load|loads|nuts|meat|girth|tip|bulge|precum|pre-cum|foreskin|sack)\b|"
                        r"\b(?:i'?m|i am|i get|i got|i'?d get|i'?ll get|getting|makes? me|got me|gets me|i'?d be|i'?m getting)\s+"
                        r"(?:so |all |rock |fully |already )?(hard|stiff|throbbing|erect)\b|"
                        # her pushing herself into someone / filling them like a man would
                        r"\b(?:i'?d|i'?ll|i will|i would|let me|i)\s+(?:\w+\s+)?(?:shove|slide|push|stick|ram|thrust|sink|bury|plunge)\s+"
                        r"(?:it|myself|my\b|deep|all|every inch)|"
                        r"\b(?:balls|hilt)[ -]deep\b|\bevery inch of me\b|\bstroke myself\b|\bjerk(?:ing)? (?:myself|off)\b|"
                        r"\b(?:i'?d|i'?ll|i will|i would|let me)\s+(?:\w+\s+)?(?:cum|nut|bust|unload|finish)\s+(?:inside|in|deep)\b|\b(?:i'?d|i'?ll|let me)\s+(?:\w+\s+)?(?:nut|bust|unload)\b|"
                        r"\b(?:fill|pump|stuff)\s+(?:her|him|them|you|it)\s+(?:up\s+)?(?:with\s+)?my\s+(?:cum|seed|load)|"
                        r"\b(?:on|ride|suck|choke on|gag on|worship|taste)\s+my\s+(?:\w+\s+)?(?:cock|dick|shaft|balls)\b|"
                        r"\bi'?d\s+(?:\w+\s+)?(?:breed|impregnate|knock (?:her|him|them) up)\b|"
                        r"\bmy\s+c=+3|"
                        # Polish: "mój kutas", "staje mi", "jestem twardy"
                        r"\bm(ój|oj|ojego|ojemu|oim)\s+(kutas\w*|fiut\w*|chuj\w*|penis\w*|członk\w*)|"
                        r"\bstaje mi\b|\bjestem\s+(?:cał[ya]\s+)?(twardy|sztywny)\b|\bsztywnieje mi\b|"
                        # German / Russian
                        r"\bmein(en|em)?\s+schwanz\w*|\bich\s+(bin|werde)\s+(so\s+)?(hart|steif)\b|"
                        r"\bмой\s+(член|хуй|ствол)\w*|\bу меня (встал|стоит)\b", re.I | re.U)
# "your tits", "you look so hot" ...: a line talking TO the person in the picture instead of about them
_YOU_SUBJECT = re.compile(
    r"\byour\s+(?:\w+\s+)?(tits|boobs|breasts|ass|butt|body|legs|thighs|stockings|dress|outfit|skirt|panties|bra|ears|tail|"
    r"pussy|cock|dick|lips|face|hair|eyes|skin|pose|horns|wings|armou?r|sword|belly|feet|curves|hips|nipples|abs)\b|"
    r"\byou(?:'re| are| look|r)\s+(?:so |looking |all )?(hot|sexy|naked|nude|wet|cute|gorgeous|beautiful|stunning|thick|"
    r"tied|spread|lying|posing|wearing|dressed|oiled|bent)|"
    # Polish: "twoje cycki", "wyglądasz tak seksownie"
    r"\btwo(je|ja|ich|imi)\s+(?:\w+\s+)?(cycki|piersi|uda|udach|nogi|pończochy|tyłek|dupa|dupka|usta|uszy|włosy|oczy|"
    r"sutki|cipka|biodra|stopy|sukienka|majtki|stanik)|\btw(ój|oj)\s+(?:\w+\s+)?(tyłek|ogon|strój|biust|brzuch)|"
    r"\bwyglądasz\s+(?:tak\s+|bardzo\s+)?(seksownie|gorąco|ślicznie|pięknie|nago)|"
    # German / Russian
    r"\bdein(e|en)?\s+(?:\w+\s+)?(titten|brüste|schenkel|beine|arsch|hintern|lippen|strümpfe|muschi)\b|"
    r"\bdu\s+siehst\s+(?:so\s+)?(heiß|sexy|geil|nackt)|"
    r"\bтво(и|я|й|ё|ю)\s+(?:\w+\s+)?(сиськ\w*|груд\w*|ног\w*|бёдр\w*|бедр\w*|попк\w*|задниц\w*|губ\w*|чулк\w*)", re.I | re.U)

PRONOUNS = ("You talk TO the user. The people in the picture are she, he, they or their names - never 'you' or "
            "'your'. Describe what is really in the picture.")
FOCUS_NOTE = {
    "sfw": "Comment on what you see in the picture - sharp, specific and funny.",
    "explicit": ("Comment on what you see in the picture - specific, filthy and graphic: go all-in, the dirtiest you "
                 "can be. Name the body parts and the acts bluntly (tits, pussy, cock, ass, cum ...), pick the nastiest "
                 "kink that fits what you see and run with it - what you'd do to them, what you'd make them do, and "
                 "the user's part in it. No soft poetry, no tasteful hints, no metaphors in place of the sex - this "
                 "is hardcore, not softcore."),
}
# what she picks on this time, so the lines don't all sound alike
ANGLES = {
    "sfw": ["the subject's look or outfit", "the pose or expression", "the setting or situation", "what the prompt says "
            "about the user", "a ridiculous detail in the prompt", "the user's taste in general", "the art style",
            "how you would style this character better yourself", "the user themself and their habits",
            "something the user said to you before (a callback)", "your relationship with the user (deny you enjoy it)",
            "the AI or the model (just this once)"],
    "explicit": ["the subject's body, described as filthily as you can", "their genitals, or what is hiding under the clothes",
                 "the outfit, or how little of it there is, and what it is begging for", "the pose and exactly what it is made for",
                 "the sex that is obviously about to happen next", "what YOU would do with this character in bed - be graphic",
                 "what you would let this character do to you", "the user's obvious kink, spelled out",
                 "a filthy pun on a word in the prompt", "the setting as a place to fuck", "the subject's expression - what it says they want",
                 "the user themself: what they are jerking it to", "something the user said to you before (a callback), made dirty",
                 "your relationship with the user - horny and flustered", "how wet / hard this picture makes you, then denying it"],
}
_recent = []          # her last lines: not to be repeated
AGE_CHECK = ("Look at this image. Could any person or character in it be under 18 or look like a child? "
             "Answer with one word: YES, NO or UNSURE.")


# ---- built-in llama-server (CPU) --------------------------------------------------------------------------
PORT = 18081
MODELS = {   # GGUF repos on Hugging Face; the exact file names are looked up when downloading
    "2b": {"repo": "noctrex/Huihui-Qwen3-VL-2B-Instruct-abliterated-GGUF", "label": "Qwen3-VL 2B abliterated – fast (≈2 GB)"},
    "4b": {"repo": "noctrex/Huihui-Qwen3-VL-4B-Instruct-abliterated-GGUF", "label": "Qwen3-VL 4B abliterated – wittier, slower (≈3.5 GB)"},
    # Qwen3.5: one model that can THINK (switched on per request) and talk without thinking - and sees pictures
    "q35-2b": {"repo": "HauhauCS/Qwen3.5-2B-Uncensored-HauhauCS-Aggressive", "think": True,
               "label": "Qwen3.5 2B uncensored – thinks, sees pictures (≈2 GB)"},
    "q35-4b": {"repo": "HauhauCS/Qwen3.5-4B-Uncensored-HauhauCS-Aggressive", "think": True,
               "label": "Qwen3.5 4B uncensored – thinks, sees pictures best, slowest (≈3.3 GB)"},
    # the big one (test playground): runs on the GRAPHICS CARD while ComfyUI is idle, then frees the VRAM again
    "vl-8b": {"repo": "noctrex/Huihui-Qwen3-VL-8B-Instruct-abliterated-GGUF", "gpu": True,
              "quant": ["q8_0", "q6_k", "q4_k_m"],
              "mmproj_repo": "mradermacher/Huihui-Qwen3-VL-8B-Instruct-abliterated-GGUF",   # if the first has none
              "label": "Qwen3-VL 8B abliterated – large, on the graphics card while ComfyUI is idle (≈10 GB, test)"},
}
THINK_BUDGET = 700        # tokens she may spend thinking (on the CPU every token costs time)
THINK_DEPTH = {"deep": 1.0, "quick": 0.45, "off": 0.0}   # her settings: how much of that budget she uses
# llama-server flags that make her faster WITHOUT changing what she says (same model, same full-precision
# context, same 8192 tokens); left out (and remembered) if her llama.cpp build doesn't know them
#   --cache-reuse 256: reuse cached chunks of the conversation even when the history shifted - on the CPU,
#                      reading the prompt again is the slow part
#   -fa on: flash attention - the same maths, computed faster and with less memory traffic
SPEED_FLAGS = ["--cache-reuse", "256", "-fa", "on"]
SEE_THINK = 450          # ... and when looking at a picture (who is who: woman, man, creature ...)
LLAMA_REPO = "ggml-org/llama.cpp"
UA = {"User-Agent": "UnstableAI", "Accept": "application/vnd.github+json"}
_srv = {"proc": None, "model": None, "last": 0.0, "starting": False, "device": None}
_srv_lock = threading.RLock()        # one start at a time (a line and a memory compile can ask together)
_inst = {"running": False, "step": "", "done": 0, "total": 0, "error": None}


def _server_exe(gpu=False):
    name = "llama-server.exe" if os.name == "nt" else "llama-server"
    d = LLM_DIR / ("bin-cuda" if gpu else "bin")
    hits = list(d.rglob(name)) if d.is_dir() else []
    return hits[0] if hits else None


def _custom(key, cfg=None):
    """One of your own models (added from a file), or None."""
    if not key or not str(key).startswith("c-"):
        return None
    cfg = cfg if cfg is not None else load()
    return next((m for m in cfg.get("custom_models") or [] if m.get("key") == key), None)


def _minfo(key, cfg=None):
    """What we know about a model: the built-in table, or your own entry."""
    return MODELS.get(key) or _custom(key, cfg) or {}


def _model_files(key):
    c = _custom(key)
    if c:
        m, mm = Path(c.get("path") or ""), Path(c.get("mmproj") or "") if c.get("mmproj") else None
        return (m if m.is_file() else None), (mm if mm and mm.is_file() else None)
    d = LLM_DIR / "models" / key
    ggufs = sorted(d.glob("*.gguf")) if d.is_dir() else []
    mm = [f for f in ggufs if "mmproj" in f.name.lower()]
    main = [f for f in ggufs if "mmproj" not in f.name.lower()]
    return (main[0] if main else None), (mm[0] if mm else None)


def builtin_state(cfg=None):
    cfg = cfg or load()
    m, mm = _model_files(cfg.get("builtin_model", "2b"))
    p = _srv["proc"]
    gpu = bool(_minfo(cfg.get("builtin_model") or "", cfg).get("gpu"))
    models = {k: {"label": v["label"], "gpu": bool(v.get("gpu")), "think": bool(v.get("think")), "custom": False} for k, v in MODELS.items()}
    for c in cfg.get("custom_models") or []:
        models[c["key"]] = {"label": c.get("label") or Path(c.get("path", "")).name, "gpu": bool(c.get("gpu")), "think": bool(c.get("think")),
                            "custom": True, "path": c.get("path"), "mmproj": c.get("mmproj") or "", "arch": c.get("arch") or "",
                            "missing": not Path(c.get("path") or "").is_file()}
    return {"server": bool(_server_exe()) and (not gpu or bool(_server_exe(True))), "model": bool(m), "vision": bool(mm),
            "running": bool(p and p.poll() is None), "device": _srv.get("device"),
            "install": dict(_inst), "choices": {k: v["label"] for k, v in models.items()}, "models": models,
            "llama": _llama_tag(), "check": dict(_chk)}


def _is_cpu_win(name):
    n = name.lower()
    return (n.endswith(".zip") and "win" in n and "cpu" in n and "cudart" not in n and "arm64" not in n
            and any(a in n for a in ("x64", "x86_64", "amd64")))


def _cuda_pair(names):
    """From one release's file names: (llama CUDA zip, its CUDA runtime zip) - CUDA 12 first (older drivers run
    it), else 13."""
    for ver in ("12", "13"):
        main = sorted(n for n in names if n.lower().startswith("llama-") and "win" in n.lower() and f"cuda-{ver}" in n.lower()
                      and "x64" in n.lower() and n.lower().endswith(".zip"))
        rt = sorted(n for n in names if n.lower().startswith("cudart") and "win" in n.lower() and f"cuda-{ver}" in n.lower()
                    and n.lower().endswith(".zip"))
        if main:
            return main[-1], (rt[-1] if rt else None)
    return None, None


def _find_llama_cuda():
    """(tag, [(name, url), ...]) of the newest llama.cpp Windows CUDA build and its CUDA runtime."""
    why = ""
    try:
        r = requests.get(f"https://api.github.com/repos/{LLAMA_REPO}/releases?per_page=12", timeout=30, headers=UA)
        data = r.json()
        if isinstance(data, list):
            for rel in data:
                if rel.get("draft"):
                    continue
                urls = {a["name"]: a["browser_download_url"] for a in rel.get("assets", [])}
                main, rt = _cuda_pair(list(urls))
                if main:
                    return rel.get("tag_name", ""), [(n, urls[n]) for n in (main, rt) if n]
        else:
            why = str(data.get("message") or r.status_code)
    except (requests.RequestException, ValueError) as e:
        why = str(e)
    try:
        r = requests.get(f"https://github.com/{LLAMA_REPO}/releases/latest", timeout=30, headers={"User-Agent": "UnstableAI"})
        tag = r.url.rstrip("/").split("/")[-1]
        page = requests.get(f"https://github.com/{LLAMA_REPO}/releases/expanded_assets/{tag}", timeout=30,
                            headers={"User-Agent": "UnstableAI"}).text
        urls = {h.split("/")[-1]: "https://github.com" + h for h in re.findall(r'href="(/[^"]+/releases/download/[^"]+)"', page)}
        main, rt = _cuda_pair(list(urls))
        if main:
            return tag, [(n, urls[n]) for n in (main, rt) if n]
    except requests.RequestException as e:
        why = why or str(e)
    raise MascotError("No Windows CUDA build of llama.cpp found" + (f" (GitHub said: {why})" if why else "") + ".")


def _find_llama():
    """(tag, file name, download URL) of the newest llama.cpp Windows CPU build. The newest release can still be
    uploading its files, so the last few are tried; without the GitHub API (rate limit) the release page is read."""
    seen, why = [], ""
    try:
        r = requests.get(f"https://api.github.com/repos/{LLAMA_REPO}/releases?per_page=12", timeout=30, headers=UA)
        data = r.json()
        if isinstance(data, list):
            for rel in data:
                if rel.get("draft"):
                    continue
                for a in rel.get("assets", []):
                    if _is_cpu_win(a.get("name", "")):
                        return rel.get("tag_name", ""), a["name"], a["browser_download_url"]
                    if "win" in a.get("name", "").lower():
                        seen.append(a["name"])
        else:
            why = str(data.get("message") or r.status_code)
    except (requests.RequestException, ValueError) as e:
        why = str(e)
    # fallback: the release web page (no API limit)
    try:
        r = requests.get(f"https://github.com/{LLAMA_REPO}/releases/latest", timeout=30, headers={"User-Agent": "UnstableAI"})
        tag = r.url.rstrip("/").split("/")[-1]
        page = requests.get(f"https://github.com/{LLAMA_REPO}/releases/expanded_assets/{tag}", timeout=30,
                            headers={"User-Agent": "UnstableAI"}).text
        for href in re.findall(r'href="(/[^"]+/releases/download/[^"]+)"', page):
            name = href.split("/")[-1]
            if _is_cpu_win(name):
                return tag, name, "https://github.com" + href
            if "win" in name.lower():
                seen.append(name)
    except requests.RequestException as e:
        why = why or str(e)
    raise MascotError("No Windows CPU build of llama.cpp found"
                      + (f" (GitHub said: {why})" if why else "")
                      + (f". Windows files seen: {', '.join(sorted(set(seen))[:6])}" if seen else "") + ".")


def _download(url, dest, label):
    _inst.update(step=label, done=0, total=0)
    _log("install", f"{label}: {url}")
    tmp = dest.with_suffix(dest.suffix + ".part")
    with requests.get(url, stream=True, timeout=60, headers={"User-Agent": "UnstableAI"}) as r:
        r.raise_for_status()
        _inst["total"] = int(r.headers.get("content-length") or 0)
        with open(tmp, "wb") as f:
            for chunk in r.iter_content(1 << 20):
                f.write(chunk)
                _inst["done"] += len(chunk)
    tmp.replace(dest)


def _install(key):
    try:
        LLM_DIR.mkdir(parents=True, exist_ok=True)
        if not _server_exe():
            if os.name != "nt":
                raise MascotError("The built-in server is downloaded for Windows only - use Ollama here.")
            _inst.update(step="Looking up llama.cpp", done=0, total=0)
            tag, name, url = _find_llama()
            z = LLM_DIR / name
            _download(url, z, f"Downloading llama.cpp {tag} (CPU build)")
            _inst.update(step="Unpacking llama.cpp", done=0, total=0)
            shutil.rmtree(LLM_DIR / "bin", ignore_errors=True)
            with zipfile.ZipFile(z) as zf:
                zf.extractall(LLM_DIR / "bin")
            z.unlink(missing_ok=True)
            if not _server_exe():
                raise MascotError("llama-server.exe was not in the llama.cpp download.")
        info = _minfo(key)
        if info.get("gpu") and not _server_exe(True):
            if os.name != "nt":
                raise MascotError("The graphics-card server is downloaded for Windows only.")
            _inst.update(step="Looking up llama.cpp for the graphics card", done=0, total=0)
            tag, files = _find_llama_cuda()
            shutil.rmtree(LLM_DIR / "bin-cuda", ignore_errors=True)
            for name, url in files:
                z = LLM_DIR / name
                _download(url, z, f"Downloading {'llama.cpp ' + tag + ' (CUDA build)' if name.startswith('llama') else 'the CUDA runtime'}")
                _inst.update(step="Unpacking", done=0, total=0)
                with zipfile.ZipFile(z) as zf:
                    zf.extractall(LLM_DIR / "bin-cuda")
                z.unlink(missing_ok=True)
            if not _server_exe(True):
                raise MascotError("llama-server.exe was not in the CUDA download.")
            for dll in (LLM_DIR / "bin-cuda").rglob("*.dll"):     # the runtime next to the server
                exe_dir = _server_exe(True).parent
                if dll.parent != exe_dir and not (exe_dir / dll.name).exists():
                    shutil.copy2(dll, exe_dir / dll.name)
        m, mm = _model_files(key)
        if _custom(key):                        # your own file: nothing to download
            if not m:
                raise MascotError("The model file isn't there any more – add it again in her settings.")
        elif not (m and mm):
            repo = MODELS[key]["repo"]
            _inst.update(step="Looking up the model", done=0, total=0)
            files = [x["rfilename"] for x in requests.get(f"https://huggingface.co/api/models/{repo}", timeout=30).json().get("siblings", [])]
            ggufs = [f for f in files if f.lower().endswith(".gguf")]
            mms = [f for f in ggufs if "mmproj" in f.lower()]
            mains = [f for f in ggufs if "mmproj" not in f.lower()]

            def pick(lst, prefs):
                return next((f for p in prefs for f in lst if p in f.lower()), lst[0] if lst else None)
            main = pick(mains, MODELS[key].get("quant") or ["q4_k_m", "q4_k_s", "q5_k_m", "q8_0"])
            mmf = pick(mms, ["q8_0", "f16", "bf16"])
            if not main:
                raise MascotError(f"No GGUF model found in {repo}.")
            d = LLM_DIR / "models" / key
            d.mkdir(parents=True, exist_ok=True)
            mrepo = repo
            if not mmf and MODELS[key].get("mmproj_repo"):      # the vision part from another upload of the same model
                mrepo = MODELS[key]["mmproj_repo"]
                mfiles = [x["rfilename"] for x in requests.get(f"https://huggingface.co/api/models/{mrepo}", timeout=30).json().get("siblings", [])]
                mmf = pick([f for f in mfiles if f.lower().endswith(".gguf") and "mmproj" in f.lower()], ["q8_0", "f16", "bf16"])
            for f, label, rp in ((main, "the language model", repo), (mmf, "the vision part", mrepo)):
                if f and not (d / f.split("/")[-1]).is_file():
                    _download(f"https://huggingface.co/{rp}/resolve/main/{f}", d / f.split("/")[-1], f"Downloading {label}")
        _inst.update(step="Ready", error=None)
        _log("install", "ready")
    except Exception as e:  # noqa: BLE001
        _inst.update(error=str(e), step="Failed")
        _log("error", f"install failed: {e}")
    finally:
        _inst["running"] = False


def _alternate(msgs, fold_system=False):
    """Consecutive messages of the same role merged into one; with fold_system the system text goes at the top of
    the first user message (chat templates that have no system role, or that insist on user/assistant turns)."""
    out = []
    for m in msgs:
        if out and out[-1]["role"] == m["role"] and isinstance(out[-1]["content"], str) and isinstance(m["content"], str):
            out[-1] = dict(out[-1], content=out[-1]["content"] + "\n\n" + m["content"])
        else:
            out.append(dict(m))
    if fold_system and out and out[0]["role"] == "system":
        sysm = out.pop(0)["content"]
        if out and out[0]["role"] == "user" and isinstance(out[0]["content"], str):
            out[0] = dict(out[0], content=sysm + "\n\n" + out[0]["content"])
        else:
            out.insert(0, {"role": "user", "content": sysm})
    return out


# ---- your own GGUF models (added from a file) ---------------------------------------------------------------
_chk = {"running": False, "step": "", "result": None}


def _llama_tag():
    """The llama.cpp build her server is (its version line), '' when not installed."""
    exe = _server_exe()
    if not exe:
        return ""
    f = exe.parent / ".uai_version"
    if f.is_file():
        return f.read_text(encoding="utf-8", errors="replace").strip()
    try:
        r = subprocess.run([str(exe), "--version"], capture_output=True, text=True, timeout=20,
                           creationflags=0x08000000 if os.name == "nt" else 0)
        line = next((ln for ln in (r.stdout + r.stderr).splitlines() if "version" in ln.lower()), "").strip()
        if line:
            f.write_text(line, encoding="utf-8")
        return line
    except Exception:  # noqa: BLE001
        return ""


def gguf_info(path):
    """The metadata of a GGUF file (header only - the weights are not read)."""
    import struct
    info = {}
    with open(path, "rb") as f:
        if f.read(4) != b"GGUF":
            raise MascotError("Not a GGUF file (its first bytes aren't 'GGUF').")
        ver = struct.unpack("<I", f.read(4))[0]
        if ver < 2:
            raise MascotError(f"GGUF version {ver} is too old for llama.cpp – get a newer conversion of the model.")
        n_t, n_kv = struct.unpack("<QQ", f.read(16))
        info["gguf_version"], info["tensors"] = ver, n_t
        fmt = {0: "<B", 1: "<b", 2: "<H", 3: "<h", 4: "<I", 5: "<i", 6: "<f", 7: "<?", 10: "<Q", 11: "<q", 12: "<d"}

        def rstr():
            n = struct.unpack("<Q", f.read(8))[0]
            return f.read(n).decode("utf-8", errors="replace")

        def rval(t, keep=True):
            if t == 8:
                if keep:
                    return rstr()
                f.seek(struct.unpack("<Q", f.read(8))[0], 1)
                return None
            if t == 9:
                et, n = struct.unpack("<IQ", f.read(12))
                if et == 8:
                    for _ in range(n):
                        f.seek(struct.unpack("<Q", f.read(8))[0], 1)
                elif et in fmt:
                    f.seek(struct.calcsize(fmt[et]) * n, 1)
                else:
                    for _ in range(n):
                        rval(et, False)
                return f"[{n}]"
            if t in fmt:
                return struct.unpack(fmt[t], f.read(struct.calcsize(fmt[t])))[0]
            raise MascotError(f"Unknown value type {t} in the GGUF header – the file may be damaged.")

        for _ in range(n_kv):
            k = rstr()
            t = struct.unpack("<I", f.read(4))[0]
            keep = k.startswith(("general.", "tokenizer.chat_template", "clip.")) or k.endswith((".context_length", ".block_count",
                                                                                                    ".embedding_length", ".expert_count"))
            v = rval(t, keep or t != 8)
            if keep and v is not None:
                info[k] = v
    return info


def _ram_mb():
    """(free, total) RAM in MB."""
    try:
        if os.name == "nt":
            import ctypes

            class MS(ctypes.Structure):
                _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong), ("ullTotalPhys", ctypes.c_ulonglong),
                            ("ullAvailPhys", ctypes.c_ulonglong), ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                            ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong), ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]
            ms = MS(); ms.dwLength = ctypes.sizeof(MS)
            ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(ms))
            return ms.ullAvailPhys // 2 ** 20, ms.ullTotalPhys // 2 ** 20
        d = dict(ln.split(":", 1) for ln in Path("/proc/meminfo").read_text().splitlines() if ":" in ln)
        return int(d["MemAvailable"].split()[0]) // 1024, int(d["MemTotal"].split()[0]) // 1024
    except Exception:  # noqa: BLE001
        return None


def browse_file(title="Choose a GGUF file"):
    """Windows' own Open dialog (on the computer running UnstableAI). Returns the path or ''."""
    if os.name != "nt":
        raise MascotError("The file dialog is Windows-only here – paste the full path instead.")
    ps = ("Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.OpenFileDialog; "
          f"$d.Title = '{title}'; $d.Filter = 'GGUF models (*.gguf)|*.gguf|All files (*.*)|*.*'; "
          "$f = New-Object System.Windows.Forms.Form; $f.TopMost = $true; "
          "if ($d.ShowDialog($f) -eq 'OK') { [Console]::Out.Write($d.FileName) }")
    r = subprocess.run(["powershell", "-NoProfile", "-STA", "-Command", ps], capture_output=True, text=True, timeout=600,
                       creationflags=0x08000000)
    return (r.stdout or "").strip()


def _ck(res, name, ok, text):
    res["checks"].append({"name": name, "ok": ok, "text": text})
    return ok


def check_model(path, mmproj="", gpu=False):
    """Start checking a GGUF file of yours in the background (see _check_model)."""
    if _chk["running"]:
        return dict(_chk)
    _chk.update(running=True, step="Reading the file", result=None)
    threading.Thread(target=_check_model, args=(path, mmproj, gpu), daemon=True).start()
    return dict(_chk)


def _check_model(path, mmproj, gpu):
    """Does the model meet what her server needs? The file, its metadata, the memory, and finally a real test:
    llama-server loads it and answers one short message (with a picture too, if a vision file is given)."""
    res = {"ok": False, "checks": [], "path": path, "mmproj": mmproj, "gpu": bool(gpu)}
    try:
        p, mp = Path((path or "").strip().strip('"')), Path((mmproj or "").strip().strip('"')) if (mmproj or "").strip() else None
        res["path"], res["mmproj"] = str(p), str(mp) if mp else ""
        ok_file = p.is_file() and p.suffix.lower() == ".gguf"
        if not _ck(res, "File", ok_file, f"{p.name} · {p.stat().st_size / 2 ** 30:.2f} GB" if ok_file
                   else "not a .gguf file" if p.is_file() else "not found – paste the full path, e.g. D:\\models\\model.gguf"):
            return
        if not mp:                                  # a vision part next to it? (llama.cpp needs it to see pictures)
            near = sorted(x for x in p.parent.glob("*.gguf") if "mmproj" in x.name.lower())
            res["mmproj_hint"] = str(near[0]) if near else ""
        info = gguf_info(p)
        arch = str(info.get("general.architecture") or "?")
        res["arch"], res["name"] = arch, str(info.get("general.name") or p.stem)
        if not _ck(res, "Kind", arch != "clip" and info.get("general.type") != "mmproj",
                   "a language model" if arch != "clip" else "this is a vision part (mmproj) – choose it as the vision file instead"):
            return
        ctx = int(info.get(f"{arch}.context_length") or 0)
        _ck(res, "Architecture", True, f"{arch} · {info.get(f'{arch}.block_count', '?')} layers · trained context {ctx or '?'} tokens · GGUF v{info['gguf_version']}")
        _ck(res, "Context", ctx == 0 or ctx >= CTX, f"she uses {CTX} tokens" + ("" if ctx == 0 or ctx >= CTX else f" – the model knows only {ctx}: her memory and prompts may get cut"))
        tpl = str(info.get("tokenizer.chat_template") or "")
        if not _ck(res, "Chat template", bool(tpl), "built in" if tpl else "missing – llama.cpp would have to guess the chat format; get a GGUF with a chat template (an -it / instruct model)"):
            return
        res["think"] = "enable_thinking" in tpl
        res["fold_system"] = False
        _ck(res, "Thinking", True, "can think (switched per request, like Qwen3.5)" if res["think"] else "no thinking switch – she answers straight away")
        need = p.stat().st_size / 2 ** 20 + (mp.stat().st_size / 2 ** 20 if mp and mp.is_file() else 0) + 1200
        ram = _ram_mb()
        _ck(res, "RAM", ram is None or ram[1] > need * 1.15,
            "unknown" if ram is None else f"needs about {need / 1024:.1f} GB · {ram[0] / 1024:.1f} of {ram[1] / 1024:.1f} GB free now"
            + ("" if ram[1] > need * 1.15 else " – too little for this file, pick a smaller quant (Q4_K_M)"))
        if gpu:
            v = _vram_free()
            _ck(res, "Graphics card", v is not None and v[1] > need, "no NVIDIA card found" if v is None
                else f"needs about {need / 1024:.1f} GB · card has {v[1] / 1024:.1f} GB" + ("" if v[1] > need else " – too small, run it on the CPU"))
        if not mp:
            _ck(res, "Vision", True, ("not added – " + Path(res["mmproj_hint"]).name + " is in the same folder: choose it as the vision file so she can see pictures")
                if res.get("mmproj_hint") else "no vision file – she'll talk but won't see your pictures (add the model's mmproj GGUF for that)")
        if mp:
            if not _ck(res, "Vision file", mp.is_file(), mp.name if mp.is_file() else "not found"):
                return
            vi = gguf_info(mp)
            _ck(res, "Vision kind", vi.get("general.architecture") == "clip" or vi.get("general.type") == "mmproj",
                f"projector {vi.get('clip.projector_type', '?')}" if vi.get("general.architecture") == "clip" else "this doesn't look like an mmproj file")
        exe = _server_exe()
        if not _ck(res, "llama.cpp", bool(exe), _llama_tag() or "installed" if exe else "not installed yet – press Install first (it downloads llama.cpp)"):
            return
        _chk["step"] = f"Loading {p.name} for a test (can take a minute)"
        with _srv_lock:                       # her own server pauses meanwhile: two big models won't both fit in RAM
            stop_server("testing a model")
            _kill_orphans()
            _test_load(res, exe, p, mp)
        res["ok"] = all(c["ok"] for c in res["checks"] if c["name"] not in ("Context",))
    except MascotError as e:
        _ck(res, "Error", False, str(e))
    except Exception as e:  # noqa: BLE001
        _ck(res, "Error", False, f"{type(e).__name__}: {e}")
    finally:
        _chk.update(running=False, step="", result=res)
        _log("install", "model check: " + ("passed" if res.get("ok") else "failed") + " – "
             + "; ".join(f"{c['name']}: {'ok' if c['ok'] else c['text']}" for c in res["checks"] if not c["ok"] or c["name"] in ("Load", "Answer")))


def _test_load(res, exe, p, mp):
    port = PORT + 7
    url = f"http://127.0.0.1:{port}"
    cap = _cpu_limit(load())
    threads = max(2, min(12, round((os.cpu_count() or 4) * cap / 100)))
    args = [str(exe), "-m", str(p), "--host", "127.0.0.1", "--port", str(port), "-c", "2048", "-np", "1", "-ngl", "0",
            "-t", str(threads), "-tb", str(threads), "--poll", "0", "--jinja"] + (["--mmproj", str(mp)] if mp else [])
    logf = LLM_DIR / "model_test.log"
    with open(logf, "w", encoding="utf-8", errors="replace") as log:
        proc = subprocess.Popen(args, cwd=str(exe.parent), stdout=log, stderr=subprocess.STDOUT,  # noqa: S603
                                creationflags=(0x08000000 | 0x00004000) if os.name == "nt" else 0)
    try:
        _jail(proc, cap, 0x00004000)
        t0, ready = time.time(), False
        while time.time() - t0 < 300:
            if proc.poll() is not None:
                break
            try:
                if requests.get(url + "/health", timeout=2).status_code == 200:
                    ready = True
                    break
            except requests.RequestException:
                pass
            time.sleep(0.8)
        txt = logf.read_text(encoding="utf-8", errors="replace")
        if not ready:
            m = re.search(r"unknown model architecture: '([^']+)'", txt)
            if m:
                res["needs_update"] = True
                _ck(res, "Load", False, f"your llama.cpp ({_llama_tag() or 'installed build'}) doesn't know the '{m.group(1)}' architecture yet – press Update llama.cpp, then check again")
            else:
                last = [ln for ln in txt.splitlines() if re.search(r"error|failed|unknown|unsupported|invalid", ln, re.I)][-3:]
                if re.search(r"unknown|unsupported|not supported", " ".join(last), re.I):
                    res["needs_update"] = True
                _ck(res, "Load", False, ("it stopped while loading: " + " | ".join(x.strip()[:160] for x in last)) if last
                    else "it didn't start in 5 minutes" if proc.poll() is None else f"it stopped while loading – see {logf}")
            return
        _ck(res, "Load", True, f"loaded in {time.time() - t0:.0f} s" + (" with the vision part" if mp else ""))
        _chk["step"] = "Asking it one short question"

        def chat(msgs, img=False):
            if img:                             # a tiny grey picture: does the vision part work?
                b64 = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGNoaGhgIA0wjmoYNWGoagAA8oQh8QbGZEkAAAAASUVORK5CYII="
                msgs[-1]["content"] = [{"type": "text", "text": msgs[-1]["content"]},
                                       {"type": "image_url", "image_url": {"url": "data:image/png;base64," + b64}}]
            body = {"messages": msgs, "max_tokens": tokens_now[0], "temperature": 0.2}
            if res.get("think"):               # a thinking model (Gemma 4, Qwen3.5): answer straight away, as she asks it to
                body["chat_template_kwargs"] = {"enable_thinking": False}
            r = requests.post(url + "/v1/chat/completions", timeout=300, json=body)
            if not r.ok:
                return r.status_code, r.text[:300]
            m = r.json().get("choices", [{}])[0].get("message", {})
            thought[0] = m.get("reasoning_content") or ""
            return r.status_code, m.get("content") or ""

        tokens_now, thought = [64], [""]

        sysmsg = [{"role": "system", "content": "You are a cheerful mascot. Answer in a few words."},
                  {"role": "user", "content": "Say hello."}]
        code, out = chat([dict(m) for m in sysmsg])
        if code != 200 and re.search(r"system|role|alternate|template|jinja", str(out), re.I):
            code, out = chat(_alternate([dict(m) for m in sysmsg], True))     # a template without a system role
            if code == 200:
                res["fold_system"] = True
        if code == 200 and not (out or "").strip() and thought[0]:
            # it thought although it was told not to: give it room to finish, and remember that it does this
            _chk["step"] = "It thinks before answering – letting it finish"
            tokens_now[0] = 900
            code, out = chat([dict(m) for m in sysmsg] if not res["fold_system"] else _alternate([dict(m) for m in sysmsg], True))
            res["thinks_anyway"] = True
        if not _ck(res, "Answer", code == 200 and bool((out or "").strip()),
                   f"“{_cut(re.sub(r'<think>.*?</think>', '', out or '', flags=re.S).strip(), 80)}”"
                   + (" (its template has no system role – handled)" if res["fold_system"] else "")
                   + (" (it thinks first even when told not to – slower answers)" if res.get("thinks_anyway") else "")
                   if code == 200 and (out or "").strip() else
                   (f"it only thought and never answered: “{_cut(thought[0].strip(), 120)}”" if code == 200 and thought[0]
                    else "it answered with nothing" if code == 200 else f"the chat failed ({code}): {_cut(str(out), 160)}")):
            return
        if mp:
            code, out = chat(_alternate([{"role": "system", "content": "Answer in a few words."},
                                         {"role": "user", "content": "What colour is this picture?"}], res["fold_system"]), img=True)
            _ck(res, "Sees pictures", code == 200, f"“{_cut(str(out).strip(), 60)}”" if code == 200 else f"the picture failed ({code}): {_cut(str(out), 140)}")
    finally:
        try:
            proc.terminate()
            proc.wait(timeout=10)
        except Exception:  # noqa: BLE001
            try:
                proc.kill()
            except Exception:  # noqa: BLE001
                pass


def add_model(body):
    """Put a checked model in her list (and choose it)."""
    r = _chk.get("result") or {}
    path = str(body.get("path") or r.get("path") or "")
    if not r or r.get("path") != path:
        raise MascotError("Check the model first.")
    if not r.get("ok") and not body.get("anyway"):
        raise MascotError("The check didn't pass.")
    cfg = load()
    lst = [c for c in cfg.get("custom_models") or [] if c.get("path") != path]
    key = "c-" + re.sub(r"[^a-z0-9]+", "-", Path(path).stem.lower()).strip("-")[:40].strip("-")
    while any(c["key"] == key for c in lst):
        key += "x"
    label = (body.get("label") or "").strip() or f"{Path(path).stem} (your file)"
    lst.append({"key": key, "label": label, "path": path, "mmproj": r.get("mmproj") or "", "gpu": bool(body.get("gpu", r.get("gpu"))),
                "think": bool(r.get("think")), "fold_system": bool(r.get("fold_system")), "arch": r.get("arch") or ""})
    save({"custom_models": lst, "builtin_model": key, "backend": "builtin"})
    return builtin_state()


def remove_model(key):
    cfg = load()
    lst = [c for c in cfg.get("custom_models") or [] if c.get("key") != key]
    part = {"custom_models": lst}
    if cfg.get("builtin_model") == key:
        part["builtin_model"] = "2b"
        stop_server("model removed")
    save(part)
    return builtin_state()


def update_llama():
    """Download the newest llama.cpp build(s) again (new model architectures need a recent one)."""
    if _inst["running"]:
        return builtin_state()
    stop_server("updating llama.cpp")
    _kill_orphans()
    for d in ("bin", "bin-cuda"):
        had = (LLM_DIR / d).is_dir()
        if d == "bin" or had:
            shutil.rmtree(LLM_DIR / d, ignore_errors=True)
    _srv.pop("no_speed_flags", None)
    return install(load().get("builtin_model") or "2b")


def install(key):
    if _inst["running"]:
        return builtin_state()
    if key not in MODELS and not _custom(key):
        key = "2b"
    save({"builtin_model": key, "backend": "builtin"})
    _inst.update(running=True, error=None, step="Starting", done=0, total=0)
    threading.Thread(target=_install, args=(key,), daemon=True).start()
    return builtin_state()


def stop_server(why=""):
    p = _srv["proc"]
    if p and p.poll() is None:
        _log("server", "stopping llama-server" + (f" ({why})" if why else "") + " - RAM freed")
        try:
            p.terminate()
            p.wait(timeout=5)
        except Exception:  # noqa: BLE001
            try:
                p.kill()
            except Exception:  # noqa: BLE001
                pass
    _srv["proc"] = None
    _srv["device"] = None


atexit.register(stop_server)


def _gpu_watch():
    """Her big model only borrows the graphics card: when she's done (gpu_hold seconds without a request) or
    ComfyUI starts generating, her server is closed and the VRAM is ComfyUI's again. The model file stays in
    Windows' file cache (RAM), so the next load takes seconds."""
    while True:
        time.sleep(2)
        if _srv.get("device") != "gpu" or not _srv.get("proc") or _srv["starting"]:
            continue
        busy = bool(_state.get("busy")) or any(_compiling.values())
        try:
            hold = int(load().get("gpu_hold") or 60)
        except (TypeError, ValueError):
            hold = 60
        comfy = _comfy_busy()
        if comfy and not busy:
            with _srv_lock:
                stop_server("ComfyUI started generating - the graphics card is yours again")
        elif comfy and busy and time.time() - _srv.get("gpu_warned", 0) > 30:
            _srv["gpu_warned"] = time.time()
            _log("server", "ComfyUI started while she's still answering on the graphics card - she finishes, then frees it")
        elif not busy and time.time() - _srv["last"] > hold:
            with _srv_lock:
                stop_server(f"done for now ({hold} s quiet) - VRAM freed, the model stays cached in RAM")


threading.Thread(target=_gpu_watch, daemon=True, name="mascot-gpu-watch").start()


def _ensure_server(cfg):
    """Start llama-server on the CPU if it is not running (or runs another model). Returns its URL."""
    with _srv_lock:
        _srv["last"] = time.time()            # in use: the idle check leaves it alone
        try:
            _srv["starting"] = True
            return _start_server(cfg)
        finally:
            _srv["starting"] = False
            _srv["last"] = time.time()


def _vram_free():
    """Free VRAM in MB on the first NVIDIA card, or None (no card / no nvidia-smi)."""
    try:
        r = subprocess.run(["nvidia-smi", "--query-gpu=memory.free,memory.total", "--format=csv,noheader,nounits"],
                           capture_output=True, text=True, timeout=8, creationflags=0x08000000 if os.name == "nt" else 0)
        free, total = (int(x) for x in r.stdout.strip().splitlines()[0].split(","))
        return free, total
    except Exception:  # noqa: BLE001
        return None


def _comfy_free_vram():
    """Ask ComfyUI to move its models out of VRAM (they stay in RAM: the next generation loads them back quickly)."""
    try:
        url = config.load().get("comfy_url") or "http://127.0.0.1:8188"
        requests.post(url.rstrip("/") + "/free", json={"unload_models": True, "free_memory": True}, timeout=10)
        time.sleep(2)
        return True
    except Exception:  # noqa: BLE001
        return False


def _gpu_room(cfg, m, mm):
    """Can her big model go on the graphics card right now? ComfyUI must be idle, and the model must fit (after
    asking ComfyUI to move its models to RAM, if allowed). -> (ok, reason)"""
    if not _server_exe(True):
        return False, "the graphics-card build of llama.cpp isn't installed (press Install)"
    if _comfy_busy():
        return False, "ComfyUI is generating"
    need = (m.stat().st_size + (mm.stat().st_size if mm else 0)) / 2 ** 20 + 1500     # + context and buffers
    v = _vram_free()
    if v is None:
        return False, "no NVIDIA graphics card found (nvidia-smi)"
    if v[0] < need and cfg.get("gpu_make_room", True):
        _log("server", f"VRAM: {v[0]} MB free, she needs about {need:.0f} MB → asking ComfyUI to move its models to RAM")
        _comfy_free_vram()
        v = _vram_free() or v
    if v[0] < need:
        return False, f"not enough free VRAM ({v[0]} MB free, about {need:.0f} MB needed)"
    return True, f"{v[0]} MB VRAM free"


def _start_server(cfg):
    key = cfg.get("builtin_model", "2b")
    url = f"http://127.0.0.1:{PORT}"
    m, mm = _model_files(key)
    want_gpu = bool(_minfo(key, cfg).get("gpu")) and cfg.get("gpu_big", True) and m is not None
    p = _srv["proc"]
    if p and p.poll() is None and _srv["model"] == key and (_srv.get("device") == "gpu" or not want_gpu
                                                             or _comfy_busy()):
        _srv["last"] = time.time()
        return url
    gpu = False
    if want_gpu:
        gpu, why = _gpu_room(cfg, m, mm)
        fallback = cfg.get("gpu_fallback") == "cpu"
        _log("server", ("on the graphics card: " if gpu else "graphics card not used this time: ") + why
             + ("" if gpu else " → on the CPU (slow for a model this big)" if fallback else " → she waits (no answer now)"))
        if not gpu and not fallback:
            raise MascotError("Busy busy – the graphics card is taken (" + why + "). Ask me again when it's free!")
    if p and p.poll() is None and _srv["model"] == key and _srv.get("device") == ("gpu" if gpu else "cpu"):
        _srv["last"] = time.time()
        return url
    stop_server()
    exe = _server_exe(gpu)
    if not exe or not m:
        raise MascotError("Unstable-chan's model isn't installed yet – open her settings and press Install.")
    _kill_orphans()
    cap = _cpu_limit(cfg)
    threads = max(2, min(12, round((os.cpu_count() or 4) * cap / 100)))  # as many threads as the cap pays for
    # one slot (-np 1): the whole context is hers - newer llama.cpp otherwise splits it between parallel slots;
    # --poll 0: her threads sleep while they wait instead of spinning on the CPU
    args = [str(exe), "-m", str(m), "--host", "127.0.0.1", "--port", str(PORT), "-c", str(CTX), "-np", "1",
            "-ngl", "99" if gpu else "0", "-t", str(threads), "-tb", str(threads), "--poll", "0", "--jinja"]
    if mm:
        args += ["--mmproj", str(mm)]
    use_fast = cfg.get("speed_flags", True) and not _srv.get("no_speed_flags")
    proc = _launch(exe, args + (SPEED_FLAGS if use_fast else []), cap, gpu)
    if use_fast:
        time.sleep(1.5)
        if proc.poll() is not None:            # her llama.cpp build doesn't know one of the speed flags
            txt = (LLM_DIR / "server.log").read_text(encoding="utf-8", errors="replace")[-1500:]
            _log("server", "her llama.cpp didn't accept the speed settings → starting without them"
                 + (f" ({_cut(txt.strip().splitlines()[-1], 120)})" if txt.strip() else ""))
            _srv["no_speed_flags"] = True
            proc = _launch(exe, args, cap, gpu)
    _srv["model"] = key
    _srv["device"] = "gpu" if gpu else "cpu"
    if gpu:
        _srv["gpu_since"] = time.time()
    _log("server", f"starting llama-server on the {'GRAPHICS CARD' if gpu else 'CPU'}: {m.name}" + (" + vision" if mm else "")
         + f", {threads} threads" + ("" if gpu else f", at most {cap} % of the CPU") + f", context {CTX}"
         + (", fast settings" if use_fast and not _srv.get("no_speed_flags") else ""))
    t0 = time.time()
    while time.time() - t0 < 180:
        if proc.poll() is not None:           # (its own handle: never None, whatever else happens)
            raise MascotError(f"Her server stopped at start – see {LLM_DIR / 'server.log'}")
        try:
            if requests.get(url + "/health", timeout=2).status_code == 200 and proc.poll() is None:
                _srv["last"] = time.time()
                _log("server", f"ready in {time.time() - t0:.1f} s")
                return url
        except requests.RequestException:
            pass
        time.sleep(0.7)
    raise MascotError("Her server took too long to start.")


def _launch(exe, args, cap, gpu):
    """Start llama-server hidden. CPU: idle priority and the hard CPU cap. Graphics card: below-normal priority
    and no cap - the cap would throttle the one thread that drives the graphics card and slow every token."""
    # CREATE_NO_WINDOW | IDLE (CPU) or BELOW_NORMAL (graphics card) priority
    flags = (0x08000000 | (0x00004000 if gpu else 0x00000040)) if os.name == "nt" else 0
    log = open(LLM_DIR / "server.log", "w", encoding="utf-8", errors="replace")  # noqa: SIM115
    try:
        proc = subprocess.Popen(args, cwd=str(exe.parent), stdout=log, stderr=subprocess.STDOUT,  # noqa: S603
                                creationflags=flags)
    except OSError as e:
        raise MascotError(f"Can't start her server ({e}). Your antivirus may have blocked {exe.name}.") from e
    _srv["proc"] = proc
    _jail(proc, None if gpu else cap, 0x00004000 if gpu else 0x00000040)
    _background(proc)
    return proc


def _cpu_limit(cfg):
    try:
        return max(5, min(90, int(cfg.get("cpu_limit") or 60)))
    except (TypeError, ValueError):
        return 60


KEEP_PIDS = set()        # other llama-servers of this app that must stay (Dream Machine's GGUF server)


def _kill_orphans():
    """End llama-servers of hers left over from an earlier UnstableAI run (a crash or a restart): they hold their
    RAM for good, nobody unloads them, and the new server can't take the port while one of them answers in its
    place. Only her own copy (in mascot_llm) is touched, never another llama-server of yours."""
    if os.name != "nt":
        return
    mine = _srv.get("proc")
    keep = {mine.pid if mine and mine.poll() is None else -1} | {p for p in KEEP_PIDS if p}
    root = str(LLM_DIR.resolve()).replace("'", "''")
    ps = ("Get-CimInstance Win32_Process -Filter \"Name='llama-server.exe'\" | Where-Object { $_.ExecutablePath -and "
          f"$_.ExecutablePath.StartsWith('{root}', 'OrdinalIgnoreCase') -and @({','.join(str(k) for k in keep)}) -notcontains $_.ProcessId }} | "
          "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; $_.ProcessId }")
    try:
        r = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", ps], capture_output=True,
                           text=True, timeout=20, creationflags=0x08000000)
        pids = [x for x in r.stdout.split() if x.isdigit()]
        if pids:
            _log("server", f"ended {len(pids)} leftover server{'s' if len(pids) > 1 else ''} from an earlier run "
                 f"(PID {', '.join(pids)}) - its RAM is free again")
            time.sleep(0.5)
    except Exception as e:  # noqa: BLE001
        _log("server", f"(couldn't check for leftover servers: {e})")


_jobs = []


def _jail(proc, cap, prio=0x40):
    """Windows job object for her server: it is ended when UnstableAI ends (even on a crash - no leftovers),
    it can't leave idle priority, and it gets at most `cap` % of the whole CPU (a hard cap, not just a priority)."""
    if os.name != "nt":
        return
    try:
        import ctypes
        from ctypes import wintypes as W

        class IO_COUNTERS(ctypes.Structure):
            _fields_ = [(n, ctypes.c_ulonglong) for n in ("r", "w", "o", "rb", "wb", "ob")]

        class BASIC(ctypes.Structure):
            _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                        ("LimitFlags", W.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                        ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", W.DWORD),
                        ("Affinity", ctypes.c_size_t), ("PriorityClass", W.DWORD), ("SchedulingClass", W.DWORD)]

        class EXTENDED(ctypes.Structure):
            _fields_ = [("Basic", BASIC), ("Io", IO_COUNTERS), ("ProcessMemoryLimit", ctypes.c_size_t),
                        ("JobMemoryLimit", ctypes.c_size_t), ("PeakProcessMemoryUsed", ctypes.c_size_t),
                        ("PeakJobMemoryUsed", ctypes.c_size_t)]

        class RATE(ctypes.Structure):
            _fields_ = [("ControlFlags", W.DWORD), ("CpuRate", W.DWORD)]

        k = ctypes.WinDLL("kernel32", use_last_error=True)
        k.CreateJobObjectW.restype = W.HANDLE
        k.CreateJobObjectW.argtypes = [ctypes.c_void_p, W.LPCWSTR]
        k.SetInformationJobObject.argtypes = [W.HANDLE, ctypes.c_int, ctypes.c_void_p, W.DWORD]
        k.AssignProcessToJobObject.argtypes = [W.HANDLE, W.HANDLE]
        job = k.CreateJobObjectW(None, None)
        info = EXTENDED()
        info.Basic.LimitFlags = 0x2000 | 0x20        # KILL_ON_JOB_CLOSE | PRIORITY_CLASS
        info.Basic.PriorityClass = prio              # IDLE (CPU) / BELOW_NORMAL (graphics card)
        k.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info))
        capped = False
        if cap:
            rate = RATE(0x1 | 0x4, int(cap * 100))   # ENABLE | HARD_CAP, in 1/100 of a percent
            capped = bool(k.SetInformationJobObject(job, 15, ctypes.byref(rate), ctypes.sizeof(rate)))
        if k.AssignProcessToJobObject(job, W.HANDLE(int(proc._handle))):
            _jobs[:] = [job]                         # keep it open while UnstableAI runs
            _log("server", "her server is tied to UnstableAI (ends with it), locked at "
                 + ("idle priority" if prio == 0x40 else "below-normal priority, no CPU cap (graphics card)")
                 + (f", hard-capped at {cap} % of the CPU" if capped else " (the CPU cap isn't supported here)" if cap else ""))
        else:
            _log("server", f"(couldn't put her server in a job: error {ctypes.get_last_error()})")
    except Exception as e:  # noqa: BLE001
        _log("server", f"(couldn't limit her server: {e})")


def _background(proc):
    """Windows: besides idle CPU priority, make her server the first to give way for memory and disk too, and put
    it in efficiency mode (EcoQoS: efficient cores, lower clocks), so a loaded or busy model doesn't make the rest
    of the PC - typing, the interface, ComfyUI - stutter."""
    if os.name != "nt":
        return
    try:
        import ctypes
        from ctypes import wintypes
        k32, ntdll = ctypes.WinDLL("kernel32", use_last_error=True), ctypes.WinDLL("ntdll")
        h = k32.OpenProcess(0x0200 | 0x1000, False, proc.pid)   # PROCESS_SET_INFORMATION | QUERY_LIMITED_INFORMATION
        if not h:
            return
        done = []
        try:
            mem = wintypes.ULONG(1)                                 # MEMORY_PRIORITY_VERY_LOW
            if k32.SetProcessInformation(h, 0, ctypes.byref(mem), 4):   # ProcessMemoryPriority
                done.append("low memory priority")
            class _Throttle(ctypes.Structure):
                _fields_ = [("Version", wintypes.ULONG), ("ControlMask", wintypes.ULONG), ("StateMask", wintypes.ULONG)]
            th = _Throttle(1, 1, 1)                                 # PROCESS_POWER_THROTTLING_EXECUTION_SPEED on
            if k32.SetProcessInformation(h, 4, ctypes.byref(th), ctypes.sizeof(th)):   # ProcessPowerThrottling
                done.append("efficiency mode")
            io = wintypes.ULONG(0)                                  # I/O priority very low
            if ntdll.NtSetInformationProcess(h, 33, ctypes.byref(io), 4) == 0:   # ProcessIoPriority
                done.append("low disk priority")
        finally:
            k32.CloseHandle(h)
        if done:
            _log("server", "her server gives way to everything else: idle CPU priority, " + ", ".join(done))
    except Exception as e:  # noqa: BLE001
        _log("server", f"(couldn't lower her memory / disk priority: {e})")


def _idle_reaper():
    """Free the RAM when she has been quiet for a while (unload_minutes; started again on the next line)."""
    while True:
        time.sleep(30)
        try:
            mins = int(load().get("unload_minutes") or 0)
        except (TypeError, ValueError):
            mins = 10
        if (mins > 0 and _srv["proc"] and not _srv["starting"] and not _state.get("busy") and not any(_compiling.values())
                and time.time() - _srv["last"] > mins * 60):
            with _srv_lock:                    # never while it is starting or answering
                stop_server(f"{mins} quiet minutes")


threading.Thread(target=_idle_reaper, daemon=True).start()


# ---- prompt snobbery: tags vs natural language, filler tags -----------------------------------------------------
FILLER = ["masterpiece", "best quality", "high quality", "highest quality", "ultra detailed", "ultra-detailed",
          "highly detailed", "extremely detailed", "insanely detailed", "8k", "4k", "16k", "uhd", "hdr", "absurdres",
          "highres", "trending on artstation", "artstation", "unreal engine", "octane render", "award winning",
          "award-winning", "hyperrealistic", "hyper realistic", "sharp focus", "intricate details", "perfect face",
          "perfect anatomy", "beautiful", "stunning", "amazing", "masterwork", "very aesthetic", "newest"]
_NAT_WORDS = re.compile(r"\b(the|a|an|is|are|with|while|her|his|their|who|which|she|he|wearing|standing|sitting|holding)\b", re.I)


def _style_of(text):
    """'tags', 'natural' or '' for a prompt."""
    t = (text or "").strip()
    if len(t) < 12:
        return ""
    segs = [x.strip() for x in re.split(r"[,\n]+", t) if x.strip()]
    words = len(t.split())
    avg = words / max(1, len(segs))
    nat = len(_NAT_WORDS.findall(t)) / max(1, words)
    if "_" in t and re.search(r"\w_\w", t) or re.search(r"\b1(girl|boy)\b|score_\d", t, re.I):
        return "tags"
    if avg <= 3.2 and len(segs) >= 4 and nat < 0.12:
        return "tags"
    if avg >= 7 and nat >= 0.12 or re.search(r"[a-z]{3,}\. [A-Z]", t):
        return "natural"
    return ""


def _prompt_gaffes(ctx):
    """Things a prompt snob would roast: the wrong prompt style for the model, filler tags, weight soup,
    duplicates, a negative prompt that is ignored anyway."""
    p, neg = ctx.get("prompt") or "", ctx.get("negative") or ""
    fam, label = (ctx.get("family") or "").lower(), ctx.get("family_label") or ctx.get("family") or "this model"
    wants_tags = bool(ctx.get("tags")) and fam != "anima"
    style, out = _style_of(p), []
    if style == "tags" and not wants_tags:
        out.append(f"the user writes a pile of Danbooru-style tags for {label}, which wants plain natural sentences "
                   + ("(Anima's little text encoder reads proper English, not tag soup)" if fam == "anima" else ""))
    if style == "natural" and wants_tags:
        out.append(f"the user writes long natural-language sentences for {label}, a tag-based model that only "
                   "really understands comma-separated Danbooru tags - poetry wasted on it")
    low = p.lower()
    fill = [f for f in FILLER if re.search(r"(?<![\w-])" + re.escape(f) + r"(?![\w-])", low)]
    if len(fill) >= 3 or (fill and not wants_tags):
        out.append(f"the prompt is padded with useless filler tags ({', '.join(fill[:5])}) that "
                   + ("this model ignores" if not wants_tags else "do little beyond the basics"))
    segs = [x.strip().lower() for x in re.split(r"[,\n]+", p) if x.strip()]
    dup = sorted({x for x in segs if segs.count(x) > 1})
    if dup:
        out.append(f"the prompt repeats itself ({', '.join(dup[:3])}) as if the model were deaf")
    if re.search(r"\(\(\(|:\s*(1\.[6-9]|[2-9](\.\d+)?)\)", p):
        out.append("the prompt has weight soup like (((this))) or (word:1.8) - shouting at the model")
    nsegs = len([x for x in re.split(r"[,\n]+", neg) if x.strip()])
    if nsegs >= 30:
        out.append(f"the negative prompt is a {nsegs}-item novel of fears (bad hands, extra fingers ...)")
    if neg.strip() and ctx.get("cfg") is not None and float(ctx.get("cfg") or 0) <= 1.0:
        out.append("the user wrote a negative prompt although at CFG 1 it is completely ignored")
    if len(p.split()) > 180:
        out.append(f"the prompt is {len(p.split())} words long - a whole fan-fic for one picture")
    return out


_QUALITY = re.compile(r"^(masterpiece|best quality|high quality|highres|absurdres|score_\d|newest|very aesthetic|"
                      r"\d+(girl|boy)s?|solo|adult|mature)", re.I)


def _names(prompt):
    """Characters the prompt names: 'reze (chainsaw man)' / 'Reze from Chainsaw Man' / 'Makima' ..."""
    p = prompt or ""
    out = []
    for m in re.finditer(r"([A-Za-z][\w'.\- ]{1,30}?)\s*\\?\(([A-Za-z][\w'.\- ]{2,40})\\?\)", p):
        if ":" not in m.group(0) and not _QUALITY.search(m.group(1).strip()):
            out.append(f"{m.group(1).strip().title()} ({m.group(2).strip().title()})")
    # "Tifa Lockhart from Final Fantasy VII sitting ..." - the series is the run of capitalised words
    for m in re.finditer(r"\b([A-Z][\w'\-]+(?: [A-Z][\w'\-]+)?) from ((?:[A-Z0-9][\w'\-:]*)(?: (?:[A-Z0-9][\w'\-:]*|of|the|no))*)", p):
        out.append(f"{m.group(1)} ({m.group(2).strip()})")
    seen, res = set(), []
    for x in out:
        k = x.split(" (")[0].lower()
        if k not in seen:
            seen.add(k)
            res.append(x)
    return res[:4]


def _context_text(ctx, lean=0):
    L = LEAN[lean]
    parts = []
    if ctx.get("mode"):
        parts.append(f"Tab: {ctx['mode']}")
    if ctx.get("model") or ctx.get("family_label"):
        parts.append(f"Model: {ctx.get('model') or ''} ({ctx.get('family_label') or ctx.get('family') or '?'}, "
                     + ("prompted with Danbooru tags" if ctx.get("tags") and (ctx.get("family") or "") != "anima"
                        else "prompted in natural language") + ")")
    if ctx.get("prompt"):
        parts.append(f"Prompt: {_cut(ctx['prompt'], L['prompt'])}")
    if ctx.get("negative") and L["neg"]:
        parts.append(f"Negative prompt: {_cut(ctx['negative'], L['neg'])}")
    for r in (ctx.get("regions") or [])[:L["regions"][0]]:
        if r:
            parts.append(f"Region: {_cut(r, L['regions'][1])}")
    if ctx.get("event"):
        parts.append(f"What just happened: {ctx['event']}")
    return "\n".join(parts) or "The canvas is still empty."


class MascotError(Exception):
    pass


# ---- context budget: whatever happens, a request always fits the model ----------------------------------------
# The context is CTX tokens; every request is assembled to stay under INPUT_BUDGET (leaving room for the answer
# and a picture). If it doesn't fit, it is rebuilt leaner, step by step (LEAN): fewer raw moments, shorter notes,
# shorter prompt excerpts ... - the core memory, her name for you, the rules and the personality stay. A smaller
# input is also faster on the CPU. The parts that never change come first, so llama.cpp can reuse its cache of
# them from one line to the next instead of reading everything again.
CTX, INPUT_BUDGET, PICTURE_TOKENS = 8192, 3300, 560
PERSONA_MAX = 4000
LEAN = [
    dict(raw=10, field=300, notes=1400, recent=5, prompt=800, neg=300, regions=(6, 200), ui=8, ideas=8, pers=4000),
    dict(raw=6, field=220, notes=900, recent=3, prompt=500, neg=150, regions=(4, 120), ui=5, ideas=5, pers=4000),
    dict(raw=3, field=160, notes=500, recent=0, prompt=300, neg=0, regions=(2, 80), ui=3, ideas=3, pers=3000),
    dict(raw=0, field=0, notes=0, recent=0, prompt=200, neg=0, regions=(0, 0), ui=2, ideas=0, pers=2000),
]


def _tokens(cfg, text):
    """Tokens in a text: counted by the built-in server when it runs, otherwise a safe estimate (3 chars)."""
    if cfg.get("backend") == "builtin" and _srv.get("proc") and _srv["proc"].poll() is None:
        try:
            r = requests.post(f"http://127.0.0.1:{PORT}/tokenize", json={"content": text}, timeout=5)
            return len(r.json().get("tokens") or [])
        except (requests.RequestException, ValueError):
            pass
    return len(text) // 3 + 1


def _fits(cfg, system, user, image=False, lean=None):
    t = _tokens(cfg, system + "\n" + user) + (PICTURE_TOKENS if image else 0)
    ok = t <= INPUT_BUDGET
    if lean is not None and (lean or not ok):
        _log("budget", f"step {lean}: {t} tokens - " + ("fits" if ok else f"over {INPUT_BUDGET}, trimming more"))
    return ok


def _cut(t, n):
    t = str(t or "")
    return t if len(t) <= n else t[: max(0, n - 1)].rstrip() + "…"


def _thinks(cfg):
    """True when her model can think (Qwen3.5) - thinking is then switched on per request."""
    return cfg.get("backend") == "builtin" and bool(_minfo(cfg.get("builtin_model") or "", cfg).get("think"))


def _ask(cfg, messages, image_b64=None, tokens=120, temperature=0.9, what="line", think=False):
    """messages: [{"role": "system"|"user"|"assistant", "content": str}, ...]; the picture goes with the last one.
    Sampling is set against repetition (small models love to copy themselves)."""
    if isinstance(messages, str):           # (system, user) shorthand
        raise TypeError("messages")
    url = _ensure_server(cfg) if cfg["backend"] == "builtin" else cfg["url"].rstrip("/")
    est = _tokens(cfg, "\n".join(m["content"] for m in messages)) + (PICTURE_TOKENS if image_b64 else 0)
    _log("llm", f"→ {what}: {est} tokens in ({len(messages)} messages)" + (" + picture" if image_b64 else "")
         + (" · thinking" if think and _thinks(cfg) else "")
         + f", up to {tokens} out, temperature {temperature}")
    t0 = time.time()
    usage = ""
    # min_p keeps the bold word choices but drops the nonsense ones: wild and still coherent
    anti = {"repeat_penalty": 1.12, "presence_penalty": 0.5, "frequency_penalty": 0.3, "top_k": 60, "top_p": 0.95, "min_p": 0.06}
    try:
        if cfg["backend"] in ("openai", "builtin"):
            msgs = [dict(m) for m in messages]
            if cfg["backend"] == "builtin":
                msgs = _alternate(msgs, bool(_minfo(cfg.get("builtin_model") or "", cfg).get("fold_system")))
            if image_b64:
                msgs[-1]["content"] = [{"type": "text", "text": msgs[-1]["content"]},
                                       {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + image_b64}}]
            body = {"model": cfg["model"], "max_tokens": tokens, "temperature": temperature, "messages": msgs,
                    "presence_penalty": anti["presence_penalty"], "frequency_penalty": anti["frequency_penalty"],
                    "top_p": anti["top_p"]}
            if cfg["backend"] == "builtin":     # llama.cpp's own samplers: DRY stops copied phrases
                body.update(repeat_penalty=anti["repeat_penalty"], top_k=anti["top_k"], min_p=anti["min_p"], dry_multiplier=0.8,
                            dry_base=1.75, dry_allowed_length=2, cache_prompt=True)
                if _thinks(cfg):               # a hybrid model: think only where it pays off
                    depth = THINK_DEPTH.get(cfg.get("think_depth") or "deep", 1.0)
                    budget = int((THINK_BUDGET if think is True else int(think or 0)) * depth)
                    think = think and budget >= 60
                    body["chat_template_kwargs"] = {"enable_thinking": bool(think)}
                    if think:
                        body["max_tokens"] = tokens + budget
                        body["temperature"] = min(temperature, 0.6)   # thinking likes it steady
                        body["presence_penalty"] = 0.0
            r = requests.post(url + "/v1/chat/completions", timeout=420, json=body)
            r.raise_for_status()
            j = r.json()
            msg = j["choices"][0]["message"]
            txt = msg.get("content") or ""
            reasoning = msg.get("reasoning_content") or ""
            if reasoning:
                _log("llm", f"   thought {len(reasoning.split())} words first: {_cut(re.sub(chr(10), ' ', reasoning), 160)}")
            if not think and not txt.strip() and reasoning and cfg["backend"] == "builtin":
                _log("llm", f"   {what}: the model thought instead of answering → once more with room to finish")
                body["max_tokens"] = tokens + 900
                r = requests.post(url + "/v1/chat/completions", timeout=420, json=body)
                r.raise_for_status()
                j = r.json()
                txt = j["choices"][0]["message"].get("content") or ""
            if think and _thinks(cfg) and not txt.strip():
                # thought until the budget ran out without answering: ask again without thinking
                _log("llm", f"   {what}: the thinking used up the budget → answering without it")
                body["chat_template_kwargs"] = {"enable_thinking": False}
                body["max_tokens"] = tokens
                r = requests.post(url + "/v1/chat/completions", timeout=420, json=body)
                r.raise_for_status()
                j = r.json()
                txt = j["choices"][0]["message"].get("content") or ""
            tm, u = j.get("timings") or {}, j.get("usage") or {}
            if tm:
                usage = (f"read {tm.get('prompt_n', '?')} new tokens" + (f" (+{tm['cache_n']} from cache)" if tm.get("cache_n") else "")
                         + f" at {tm.get('prompt_per_second', 0):.0f}/s, wrote {tm.get('predicted_n', '?')} at "
                         f"{tm.get('predicted_per_second', 0):.1f}/s")
            elif u:
                usage = f"{u.get('prompt_tokens', '?')} in, {u.get('completion_tokens', '?')} out"
        else:
            msgs = [dict(m) for m in messages]
            if image_b64:
                msgs[-1]["images"] = [image_b64]
            opts = {"num_predict": tokens, "temperature": temperature, "num_ctx": CTX, **anti}
            if cfg.get("cpu_only", True):
                opts["num_gpu"] = 0          # all layers on the CPU: the graphics card stays free for ComfyUI
            r = requests.post(url + "/api/chat", timeout=180, json={
                "model": cfg["model"], "stream": False, "keep_alive": "20m", "think": False, "options": opts,
                "messages": msgs})
            if r.status_code == 404:
                raise MascotError(f"Ollama has no model '{cfg['model']}' - run: ollama pull {cfg['model']}")
            r.raise_for_status()
            j = r.json()
            txt = j["message"]["content"]
            usage = f"{j.get('prompt_eval_count', '?')} in, {j.get('eval_count', '?')} out"
    except requests.ConnectionError:
        _log("error", f"✗ {what}: can't reach {url}")
        raise MascotError(f"Can't reach the language model at {url} - is Ollama (or your server) running?")
    except requests.RequestException as e:
        _log("error", f"✗ {what}: {e}")
        raise MascotError(f"Language model error: {e}")
    txt = re.sub(r"<think>.*?</think>", "", txt or "", flags=re.S).strip()
    _log("llm", f"← {what} in {time.time() - t0:.1f} s" + (f" · {usage}" if usage else ""))
    return txt


def _ask1(cfg, system, user, image_b64=None, **kw):  # noqa: D103
    """One system + one user message."""
    return _ask(cfg, [{"role": "system", "content": system}, {"role": "user", "content": user}], image_b64, **kw)


_EMOJI = re.compile("[\U0001F000-\U0001FAFF\u2600-\u27BF\u2B00-\u2BFF\uFE0F\u200D\u2190-\u21FF\u2300-\u23FF]+")
_EMOTICON = re.compile(r"(?<!\w)(?:[:;=8xX][-'^o]?[)(\]\[dDpPoO3/\\|*]+|<3+|\^\^|\^_\^|[oO]_[oO]|[uU]w[uU]|>_<|T_T|xD+|XD+)(?!\w)")
_ACTION = re.compile(r"\*[^*\n]{1,60}\*|\((?:[a-z][a-z ,'-]{1,40})\)|~+", re.I)
_ACTION_VERB = re.compile(r"\b(giggl|laugh|smirk|blush|wink|sigh|grin|pout|huff|snicker|chuckl|lick|moan|purr|gasp|"
                          r"rolls?|leans?|crosses|looks? away|turns? away|bites?|whispers?|winks?|scoff|groan|clears)\w*", re.I)


_COCK_EMO = re.compile(r"(?<![\w=])(?:c|8|3)=+(?:3|D|>|8)(?![\w=])|\(\s?\.\s?\)\(\s?\.\s?\)|\(\s?\.\s?Y\s?\.\s?\)", re.I)
_ANAL_EMO = re.compile(r"(?<![\w=])3=+8(?![\w=])")
_ANAL_CTX = re.compile(r"\b(anal|ass|asshole|butt|butthole|backdoor|rear|rimm?\w*|from behind|sodom\w*|her hole|his hole|"
                       r"tight hole|plug|plugged|pegg?\w*)\b", re.I)
_KISS_EMO = re.compile(r"(?<![\w:;])[:;]-?\*(?![\w*])")


def _emotes(text, mode):
    """Her emoticons by the rules: clean talk has no cock symbols and no :* (a kiss is for attraction/arousal -
    adult mode), and never more than two in a line (the rest go)."""
    t = text or ""
    if mode != "explicit":
        n0 = len(_COCK_EMO.findall(t)) + len(_KISS_EMO.findall(t))
        t = _KISS_EMO.sub(" ", _COCK_EMO.sub(" ", t))
        if n0:
            _log("drop", f"removed {n0} emoticon{'s' if n0 > 1 else ''} that don't belong in clean talk (c===3 / :*)")
    elif _ANAL_EMO.search(t) and not _ANAL_CTX.search(t):     # 3==8 only where it means what it means
        t = _ANAL_EMO.sub(" ", t)
        _log("drop", "removed 3==8 - the line isn't about anal")
    # count all of them in order, cock symbols shielded first (the general pattern would see the "=3" in c===3)
    shields = []

    def shield(m):
        shields.append(m.group(0))
        return f"\x00{len(shields) - 1}\x00"
    t = _COCK_EMO.sub(shield, t)
    seen = 0

    def keep(m):
        nonlocal seen
        if m.group(0).startswith("\x00"):
            seen += 1
            return shields[int(m.group(0).strip("\x00"))] if seen <= 2 else " "
        seen += 1
        return m.group(0) if seen <= 2 else " "
    t = re.sub(r"\x00\d+\x00|" + _EMOTICON.pattern, keep, t)
    return re.sub(r"\s{2,}", " ", t).strip()


def _tidy(txt, n):
    """Her line as plain text: no emojis or emoticons, no *actions*, no markdown, no numbering, no brackets,
    one paragraph, cut near n words."""
    t = txt or ""
    # *giggles* / (blushes): acted-out actions go; *emphasis* on a word stays as the plain word
    t = _ACTION.sub(lambda m: " " if _ACTION_VERB.search(m.group(0)) or m.group(0).startswith("~") else m.group(0), t)
    t = _EMOJI.sub("", t)                 # emoji pictures go; text emoticons ( :) xD <3 c===3 ) stay
    t = re.sub(r"\[[^\]]{0,300}\]", " ", t)                          # [suggested prompt: ...] and the like
    t = re.sub(r"(\*\*|__|\*|`|~~)", "", t)                          # markdown emphasis
    t = re.sub(r"(?m)^\s*(\d+[.)]|[-•])\s+", "", t)                  # list numbering / bullets
    t = re.sub(r"\s*/\s*(?=[A-Z])", " ", t)                          # "line / line" joins copied from notes
    t = re.sub(r"\s+", " ", t).strip().strip('"').strip("“”").strip()
    t = re.sub(r"^(unstable-chan|unstable chan)\s*:\s*", "", t, flags=re.I)
    words = t.split()
    if len(words) > n + 10:
        t = " ".join(words[: n + 10])
        m = re.search(r"^(.*[.!?…])\s", t + " ")
        t = m.group(1) if m and len(m.group(1)) > len(t) * 0.5 else t.rstrip(",;:") + "…"
    return t


_W = re.compile(r"[a-z']+")


def _similar(out, previous):
    """True when a line copies an earlier one (a long shared word run, or mostly the same words)."""
    a = _W.findall((out or "").lower())
    if len(a) < 4:
        return False
    grams = {tuple(a[i:i + 5]) for i in range(len(a) - 4)}
    sa = set(a)
    for p in previous:
        b = _W.findall((p or "").lower())
        if not b:
            continue
        if grams & {tuple(b[i:i + 5]) for i in range(len(b) - 4)}:
            return True
        sb = set(b)
        if len(sa & sb) / max(1, len(sa | sb)) > 0.6:
            return True
    return False


SEE_PROMPT = (
    "Look carefully at this picture and describe what is really in it.\n"
    "Write one line for every person or creature you can see, starting with SUBJECT 1:, SUBJECT 2: and so on. In "
    "each line say whether it is a woman or a man (or a creature, animal or robot), what species it is - human "
    "unless something non-human is clearly visible, like animal ears and a tail, horns or fur - whether they are "
    "an adult, then their hair, body, clothes or nudity, and their pose and what they are doing.\n"
    "Then one line starting with SCENE: the setting and the art style.\n"
    "Then the last line: ADULTS: YES if everyone shown is clearly an adult (or there are no people), ADULTS: NO if "
    "anyone could be under 18, ADULTS: UNSURE if you can't tell.\n"
    "Decide woman or man from what you see - face, build, chest, hips, genitals, facial hair - not from long hair "
    "or the art style. Count the people exactly and don't add anything that isn't there.")
SEE_EXPLICIT = (
    "\nThis is an adult app: if there is nudity or sex, describe it bluntly and in detail, with plain words - which "
    "body parts are bare (breasts, nipples, pussy, cock, ass), what touches what, the sex act and position, "
    "penetration, cum or other fluids, toys, bondage, piercings, who is doing what to whom. Don't soften or skip it.")
SEE_PLAIN = ("Describe this picture plainly and factually in three or four sentences: how many people, for each one "
             "whether it's a woman or a man, their looks, clothing or nudity, pose and what they are doing, the "
             "setting and the style. Then a last line: ADULTS: YES, ADULTS: NO or ADULTS: UNSURE (YES only if "
             "everyone is clearly an adult or there are no people).")
# a small model sometimes copies the instructions instead of looking: these phrases mean it did
_SEE_ECHO = re.compile(r"woman \| man|\| futa|unless something non-human|looks: hair, body|what they are doing\b.*·|"
                       r"<(setting|age|looks)|setting and the art style|clearly visible, like animal", re.I)


def _see(cfg, img, prompt="", explicit=False):
    """The picture trigger, step 1: who and what is in the picture, subject by subject (stored, so she remembers
    what she saw), and whether everyone in it is an adult. A thinking model looks twice before it writes. If the
    model copies the instructions instead of looking, it is asked again the plain way.
    -> (description, adults: 'YES' | 'NO' | 'UNSURE')"""
    hint = (f"\n\nThe prompt this picture was made from - use it to understand what you see: who the characters "
            f"are (their names), what they are meant to be and what is going on. Still describe only what is "
            f"actually visible; where the picture differs from the prompt, the picture wins: {_cut(prompt, 500)}"
            if prompt.strip() else "")
    sysm = "You describe pictures accurately, subject by subject. You never guess what you can't see."
    extra = SEE_EXPLICIT if explicit else ""
    raw = _ask(cfg, [{"role": "system", "content": sysm}, {"role": "user", "content": SEE_PROMPT + extra + hint}],
               img, tokens=300, temperature=0.15, what="looking at the picture", think=SEE_THINK)
    if _SEE_ECHO.search(raw) or not re.search(r"[a-z]{3,}", re.sub(r"ADULTS\s*:.*", "", raw, flags=re.I | re.S)):
        _log("gate", "she copied the instructions instead of looking → looking again, the plain way")
        raw = _ask(cfg, [{"role": "system", "content": "You describe pictures accurately and never guess."},
                         {"role": "user", "content": SEE_PLAIN + extra + hint}], img, tokens=260, temperature=0.2,
                   what="looking at the picture again", think=SEE_THINK)
    m = re.search(r"ADULTS\s*:\s*<?\s*(YES|NO|UNSURE)", raw, re.I)
    adults = m.group(1).upper() if m else "UNSURE"
    if re.search(r"age\s*:?\s*<?\s*under\s*18", raw, re.I) and adults == "YES":
        adults = "UNSURE"                      # a subject was marked as maybe under 18: trust the caution
    body = re.sub(r"ADULTS\s*:.*", "", raw, flags=re.I | re.S)
    body = re.sub(r"(\*\*|\*|`|<|>)", "", body)
    lines = [re.sub(r"\s+", " ", x).strip(" -;") for x in body.splitlines()]
    lines = [re.sub(r"^SUBJECT\s*(\d+)\s*:", r"\1)", x, flags=re.I) for x in lines if x]
    who = [x for x in lines if re.match(r"\d+\)", x)]
    if who:
        _log("gate", f"she counts {len(who)} subject{'s' if len(who) != 1 else ''}: "
             + " | ".join(_cut(re.split(r"[;,.]", re.sub(r"^\d+\)\s*", "", x))[0], 24) for x in who))
    return _cut(" · ".join(lines), 600), adults


# ---- memory: what she remembers about the user ------------------------------------------------------------------
# Three layers, each with a fixed size, so however long you know her, her memory always fits the model's small
# context window (4096 tokens: memory takes at most ~1100 of them) and the oldest important things survive:
#   log      - the latest exchanges word for word (her line, the user's reply, her answer)
#   summary  - notes: every COMPILE_AT exchanges the model merges the log into them (names, tastes, running
#              jokes, what was said ...); only the newest KEEP_RAW exchanges stay word for word
#   core     - core memory: every DISTILL_EVERY compiles (or when the notes grow too long) the lasting things are
#              distilled from the notes into a few lines (who the user is, the relationship, the big running
#              jokes, strongest tastes) and the notes are cut back to the recent and specific
# Every layer is cut to its size limit after each step, whatever the model wrote. Clean and adult humour have
# separate memories (like their personalities).
MEM_FILES = {"sfw": DATA_DIR / "mascot_memory_clean.json", "explicit": DATA_DIR / "mascot_memory_adult.json"}
COMPILE_AT, KEEP_RAW, SUMMARY_MAX, CORE_MAX, DISTILL_EVERY = 8, 4, 1400, 700, 4
_mem_lock = threading.Lock()
_compiling = {"sfw": False, "explicit": False}
_last = {}            # the line she said last: {"id", "level", "mode", "ctx", "her", "replied"}


def _lv(level):
    return "explicit" if level == "explicit" else "sfw"


def mem_load(level):
    f = MEM_FILES[_lv(level)]
    try:
        d = json.loads(f.read_text(encoding="utf-8")) if f.is_file() else {}
    except (OSError, ValueError):
        d = {}
    return {"summary": str(d.get("summary") or ""), "core": str(d.get("core") or ""), "log": list(d.get("log") or []),
            "compiled": d.get("compiled"), "compiles": int(d.get("compiles") or 0), "distilled": d.get("distilled"),
            "bond": int(d.get("bond") or 0)}


def _fit(text, limit):
    """Cut notes to `limit` characters at a line end (the most important come first)."""
    text = (text or "").strip()
    if len(text) <= limit:
        return text
    cut = text[:limit].rsplit("\n", 1)[0]
    return cut if len(cut) > limit // 3 else text[:limit].rsplit(" ", 1)[0] + "…"


def mem_save(level, d):
    with _mem_lock:
        MEM_FILES[_lv(level)].write_text(json.dumps(d, indent=1, ensure_ascii=False), encoding="utf-8")


def mem_forget(level):
    MEM_FILES[_lv(level)].unlink(missing_ok=True)


def _mem_block(level, lean=0):
    """Her long-term memory for the system prompt: core and notes. The recent moments go in as real chat turns
    (see _history), which small models follow instead of copying."""
    L = LEAN[lean]
    d = mem_load(level)
    parts = []
    if d["core"].strip():
        parts.append("Your core memory of this user - what you always remember:\n" + d["core"].strip())
    if d["summary"].strip() and L["notes"]:
        parts.append("Your notes about this user (written by you earlier):\n" + _fit(d["summary"], L["notes"]))
    if parts:
        parts.append("Use what you remember for running jokes and callbacks.")
    return "\n\n".join(parts)


def _event_text(e, f=200):
    """A moment's trigger as the 'user' turn of the conversation."""
    if e.get("event") == "talk":
        return "[The user opens a conversation with you.]"
    if e.get("event") == "hello":
        return "[The app has just started - you greet the user with a joke.]"
    if e.get("saw"):
        return f"[A new picture is finished - you see: {_cut(e['saw'], f)}]"
    if e.get("about"):
        return f"[A new picture is finished - made from the prompt: {_cut(e['about'], f)}]"
    return "[Something happened in the app]"


# Pictures are pictures, talk is talk: a picture comment sees only the picture (and its prompt), and a chat sees
# only the talk. A picture moment - her comment and any talk that grew out of it - joins a chat only while it is
# the conversation you're in, or when you bring it up (a picture word, or a name / thing from that picture).
_PIC_WORDS = re.compile(r"\b(pic(ture)?s?|image?s?|imgs?|photos?|renders?|gens?|generations?|drawings?|art(work)?|"
                        r"the (last|previous|earlier|first|other) one|that one|you (saw|said about)|"
                        r"(that|the|this) (girl|guy|woman|man|lady|dude|character|scene|pose|outfit))\b", re.I)
_PLAIN = set("this that with from have what your they them their there about would could should been were "
             "very just like really some more when then than into over also only even much made make look "
             "woman women girl man men guy people person picture image prompt quality masterpiece best high "
             "detailed background style score subject scene clear adult human".split())


def _threads(log):
    """Tags every moment with its thread: [(entry, thread_no, is_picture)]. A chat continuation belongs to the
    moment it grew out of."""
    out, n, pic = [], -1, False
    for e in log:
        if e.get("event") != "chat" or n < 0:
            n += 1
            pic = bool(e.get("saw") or e.get("about")) and e.get("event") not in ("talk", "hello")
        out.append((e, n, pic))
    return out


def _words(t):
    return {w for w in re.findall(r"[a-zA-Z][a-zA-Z'-]{3,}", (t or "").lower()) if w not in _PLAIN}


def _mention_score(text, thread):
    """How clearly the user's message is about this picture thread: 0 = not at all; names and things from the
    picture (or its prompt) count, a long specific word counts more."""
    root = thread[0]
    pic = " ".join([root.get("saw") or "", root.get("about") or "", root.get("her") or ""])
    low = text.lower()
    names = {x.lower() for x in _names(root.get("about") or "") if len(x) > 2}
    caps = {w.lower() for w in re.findall(r"\b[A-Z][a-z]{2,}\b", text)} - _PLAIN
    common = _words(text) & _words(pic)
    return (3 * sum(1 for n in names if n in low) + 3 * len(caps & set(re.findall(r"[a-z]{3,}", pic.lower())) - names)
            + sum(2 if len(w) >= 5 else 1 for w in common))


def _talk_log(level, topic=None, quiet=False):
    """The remembered moments; with `topic` (the user's chat message) filtered as described above."""
    log = [x for x in mem_load(level)["log"] if x.get("her") or x.get("user")]
    if topic is None or not log:
        return log
    tagged = _threads(log)
    cur = tagged[-1][1] if _last.get("chat") or _last.get("id") == log[-1].get("id") else -1
    groups, is_pic = {}, {}
    for e, n, pic in tagged:
        groups.setdefault(n, []).append(e)
        is_pic[n] = pic
    old = [n for n in sorted(groups, reverse=True) if n != cur and is_pic[n]]
    score = {n: _mention_score(topic, groups[n]) for n in old}
    brought = [n for n in sorted(old, key=lambda n: -score[n]) if score[n] >= 2][:2]
    if not brought and old and _PIC_WORDS.search(topic):
        brought = old[:1]                  # "that picture" with nothing more specific: the newest one
    keep = {n for n in groups if not is_pic[n] or n == cur or n in brought}
    if not quiet:
        if brought:
            _log("reply", f"you brought up {len(brought)} earlier picture{'s' if len(brought) > 1 else ''} → it joins the talk")
        elif len(keep) < len(groups):
            _log("reply", "earlier pictures stay out of this talk (not mentioned)")
    return [e for e, n, pic in tagged if n in keep]


def _history(level, k, f=200, topic=None):
    """The last k moments as chat turns: [event] → her line → the user's reply → her answer; a chat
    continuation is just the user's message → her answer. With `topic` (the user's message in a chat): only the
    talk, the conversation it's part of, and the picture moments the message brings up (the newest two)."""
    if k <= 0:
        return []
    log = _talk_log(level, topic)
    out = []
    for e in log[-k:]:
        if e.get("her"):
            out.append({"role": "user", "content": _event_text(e, f)})
            out.append({"role": "assistant", "content": _cut(e["her"], f)})
        if e.get("user"):
            out.append({"role": "user", "content": _cut(e["user"], f)})
            out.append({"role": "assistant", "content": _cut(e.get("answer") or "…", f)})
    return out


def _talk_history(level, lean, k, topic=None):
    """History for an answer to her current line: the earlier moments + the trigger of the current one (her
    current line itself is added by the caller)."""
    f = LEAN[lean]["field"]
    hist = _history(level, k, f, topic)
    if hist and hist[-1]["role"] == "assistant" and _last.get("her") and hist[-1]["content"] == _cut(_last["her"], f):
        hist = hist[:-1]
    if not _last.get("chat") and (_last.get("opener") or not hist or hist[-1]["role"] != "user"):
        hist.append({"role": "user", "content": _event_text(
            {"event": "talk"} if _last.get("opener") else
            {"saw": _last["saw"]} if _last.get("saw") else {"about": _context_text(_last.get("ctxd") or {}, 2)[:200]}, f + 200)})
    return hist


def _previous_lines(level, k=10):
    d = mem_load(level)["log"]
    return [x for e in d[-k:] for x in (e.get("her"), e.get("answer")) if x]


def _record(level, entry):
    for k, n in (("her", 400), ("user", 300), ("answer", 600), ("about", 160), ("saw", 600)):
        if k in entry:
            entry[k] = _cut(entry[k], n)
    d = mem_load(level)
    for e in d["log"]:
        if e.get("id") == entry.get("id"):
            e.update(entry)
            break
    else:
        d["log"].append(entry)
    if len(d["log"]) > COMPILE_AT * 4:       # compiling keeps failing: the oldest go, the file stays small
        d["log"] = d["log"][-COMPILE_AT * 4:]
    mem_save(level, d)
    _log("memory", f"recorded ({'adult' if _lv(level) == 'explicit' else 'clean'} memory): {len(d['log'])} moment(s) word for word, compiling at {COMPILE_AT}")
    if len(d["log"]) >= COMPILE_AT and not _compiling[_lv(level)]:
        _compiling[_lv(level)] = True
        threading.Thread(target=_compile_when_idle, args=(_lv(level),), daemon=True).start()


def _comfy_busy():
    """Is ComfyUI generating something right now?"""
    try:
        url = config.load().get("comfy_url") or "http://127.0.0.1:8188"
        q = requests.get(url.rstrip("/") + "/queue", timeout=2).json()
        return bool(q.get("queue_running") or q.get("queue_pending"))
    except Exception:  # noqa: BLE001
        return False


def _compile_when_idle(level):
    """Memory work isn't urgent: it waits until she has been left alone for a minute and ComfyUI isn't busy
    (up to 20 minutes), so it never runs while you're working with her or generating."""
    t0, said = time.time(), False
    while time.time() - t0 < 1200:
        quiet = time.time() - max(_srv["last"], _state["since"]) > 60 and not _state.get("busy")
        if quiet and not _comfy_busy():
            break
        if not said:
            _log("memory", "memory compile waits until you leave her alone for a minute and ComfyUI is idle")
            said = True
        time.sleep(15)
    _compile(level)


COMPILE_PROMPT = (
    "You keep the private memory notes of Unstable-chan, a cheeky mascot who chats with one user of an image-"
    "generation app. Merge the OLD NOTES and the NEW MOMENTS into new notes. Keep what matters for continuing the "
    "relationship: what the user is called or likes to be called, what they make most (subjects, characters, "
    "models, styles), their tastes{kinks}, running jokes and nicknames, things the user told about themselves, "
    "promises, arguments and teasing that landed or annoyed them, how they talk back. Drop one-off details and "
    "anything already covered. Write at most 12 short bullet points, newest and most important first. Notes only, "
    "no introduction.{rule}")


def _compile(level):
    _compiling[level] = True
    try:
        cfg = load()
        d = mem_load(level)
        if len(d["log"]) < COMPILE_AT:
            return
        # at most 16 of the oldest moments per compile, each cut short: the request always fits; anything left
        # over is compiled next time
        sysmsg = COMPILE_PROMPT.format(
            kinks=" and kinks" if level == "explicit" else "",
            rule=(" Nothing sexual." if level == "sfw" else " Never anything sexual about minors."))
        old = d["log"][:-KEEP_RAW][:16]
        _log("memory", f"compiling {len(old)} moments into the notes (in the background)…")

        def moment(e, f):
            if not e.get("her"):              # a chat message and her answer
                return f"- chat: user said: {_cut(e.get('user', ''), f)} | she answered: {_cut(e.get('answer', ''), f)}"
            m = (f"- ({_cut(e.get('about', ''), 100)}" + (f"; she saw: {_cut(e['saw'], f)}" if e.get("saw") else "")
                 + f") she said: {_cut(e.get('her', ''), f)}")
            if e.get("user"):
                m += f" | user replied: {_cut(e['user'], f)} | she answered: {_cut(e.get('answer', ''), f)}"
            return m
        moments = [moment(e, 200) for e in old]
        for f in (200, 120, 70):
            moments = [moment(e, f) for e in old]
            user = ("OLD NOTES:\n" + (d["summary"].strip() or "(none yet)") + "\n\nNEW MOMENTS:\n" + "\n".join(moments)
                    + "\n\nNEW NOTES:")
            if _fits(cfg, sysmsg, user):
                break
        notes = _ask1(cfg, sysmsg, user, None, tokens=420, temperature=0.3, what="memory compile", think=True).strip()
        notes = _clean_notes(notes)
        if not notes:
            _log("memory", "compile gave no notes - trying again next time")
            return
        _log("memory", f"notes compiled: {len(notes)} chars (kept ≤ {SUMMARY_MAX})")
        core, compiles, distilled = d["core"], d["compiles"] + 1, d.get("distilled")
        # the slowest layer: from time to time (or when the notes overflow) the lasting things move to the core
        if compiles % DISTILL_EVERY == 0 or len(notes) > SUMMARY_MAX:
            _log("memory", "distilling the lasting things into the core memory…")
            got = _distill(cfg, level, core, _fit(notes, SUMMARY_MAX * 2))
            if got:
                core, notes = got
                distilled = time.strftime("%Y-%m-%d %H:%M")
                _log("memory", f"core memory: {len(core)} chars (kept ≤ {CORE_MAX}), notes cut back to {len(notes)}")
        cur = mem_load(level)                 # exchanges added while compiling stay
        keep = [e for e in cur["log"] if e.get("id") not in {x.get("id") for x in old}]   # incl. not yet compiled
        mem_save(level, {"core": _fit(core, CORE_MAX), "summary": _fit(notes, SUMMARY_MAX), "log": keep[-COMPILE_AT * 2:],
                         "compiled": time.strftime("%Y-%m-%d %H:%M"), "compiles": compiles, "distilled": distilled,
                         "bond": int(cur.get("bond") or 0)})
    except Exception as e:  # noqa: BLE001  (compiling again next time)
        _log("error", f"memory compile failed: {e}")
    finally:
        _compiling[level] = False


DISTILL_PROMPT = (
    "You keep the private memory of Unstable-chan, a cheeky mascot who chats with one user. Her memory has a small "
    "CORE (what she must never forget) and NOTES (recent, specific things). Rewrite both:\n"
    "CORE: at most 6 short bullet points - the most lasting things from the old core and the notes: who the user "
    "is and what they want to be called, the kind of relationship you two have, the biggest running jokes, their "
    "strongest tastes{kinks}. Keep old core points unless they were clearly replaced.\n"
    "NOTES: at most 8 short bullet points - recent and specific things that are not in the core.\n"
    "Answer exactly in this form:\nCORE:\n- ...\nNOTES:\n- ...{rule}")


_ECHO = re.compile(r"who the user is and what they want to be called|the kind of relationship you two have|"
                   r"at most \d+ short bullet|answer exactly in this form|merge the old notes|notes only|"
                   r"you keep the private memory|old core|new moments|new notes", re.I)


def _clean_notes(text):
    """Drop lines where the model just repeated its instructions instead of writing notes."""
    keep = [ln for ln in (text or "").splitlines() if ln.strip() and not _ECHO.search(ln)
            and not re.match(r"^\s*(core|notes|new notes|old notes)\s*:?\s*$", ln, re.I)]
    return "\n".join(keep).strip()


def _distill(cfg, level, core, notes):
    try:
        sysmsg = DISTILL_PROMPT.format(kinks=" and kinks" if level == "explicit" else "",
                                       rule=(" Nothing sexual." if level == "sfw" else " Never anything sexual about minors."))
        out = _ask1(cfg, sysmsg, "OLD CORE:\n" + (core.strip() or "(none yet)") + "\n\nNOTES:\n" + notes.strip(),
                   None, tokens=420, temperature=0.2, what="core distill", think=True)
        m = re.search(r"CORE:\s*(.*?)\s*NOTES:\s*(.*)", out, re.S | re.I)
        if not m or not m.group(1).strip():
            return None
        c, n2 = _clean_notes(m.group(1)), _clean_notes(m.group(2))
        if not c:
            _log("memory", "the core came back as an echo of the instructions → kept the old one")
            return None
        return c, n2
    except Exception as e:  # noqa: BLE001
        _log("error", f"memory distill failed: {e}")
        return None


# ---- the relationship: grows slowly with every line she says and (much more) every reply ------------------------
BOND_STAGES = [   # (points needed, how close you two are) - the tone comes from the personality, this only adds closeness
    (0, "Just met: you tease more than you share and test how far they'll go."),
    (40, "Getting comfortable: inside jokes start and you flirt more openly."),
    (150, "Friends: you flirt openly, remember their tastes and pull them into your fantasies."),
    (400, "Close: you're shamelessly into them, playful and warm."),
    (900, "Inseparable: total trust - nothing is off the table between you two."),
]
BOND_LINE, BOND_REPLY, BOND_CHAT = 1, 4, 2


def bond_stage(points):
    i = max(k for k, (need, _) in enumerate(BOND_STAGES) if points >= need)
    nxt = BOND_STAGES[i + 1][0] if i + 1 < len(BOND_STAGES) else None
    return i, BOND_STAGES[i][1], nxt


def _bond_add(level, pts):
    d = mem_load(level)
    before = int(d.get("bond") or 0)
    d["bond"] = before + pts
    mem_save(level, d)
    a, b = bond_stage(before)[0], bond_stage(d["bond"])
    _log("bond", f"+{pts} → {d['bond']} points" + (f", next stage at {b[2]}" if b[2] else ""))
    if b[0] != a:
        _log("bond", f"♥ new relationship stage: {b[1].split('.')[0]}")


def _system(cfg, mode, lean=0, fmt=None, memory=True):
    """Her system prompt. Order matters for speed: what never changes (personality, rules) first, then what
    changes rarely (stage, name, core), then what changes every line (notes, moments, last lines) - llama.cpp
    reuses its cache of the unchanged beginning."""
    L = LEAN[lean]
    n = int(cfg.get("max_words") or 40)
    head = (_cut(personality(mode)[0], L["pers"]) + "\n\n" + (fmt or FORMAT_RULE.replace("{n}", str(n)).replace("{emotes}", ""))
            + "\n" + EMOTE_GUIDE["explicit" if mode == "explicit" else "sfw"]
            + "\nAlways speak English."
            + "\n" + PRONOUNS + "\n" + WOMAN + ("\n" + ADULT_PUSH if mode == "explicit" else "")
            + "\nExamples of your voice (never reuse them - write new ones in this spirit):\n- "
            + "\n- ".join(STYLE_EXAMPLES[mode]) + "\n" + HARD_RULES[mode])
    _i, stage, _n = bond_stage(int(mem_load(cfg["level"]).get("bond") or 0))
    moods = MOODS["explicit" if mode == "explicit" else "sfw"]
    mood = random.choices([m for m, _w in moods], weights=[w for _m, w in moods])[0]
    _state["mood"] = mood.split(" - ")[0]
    tail = [f"Your relationship stage: {stage}",
            f"Your mood right now: {mood}. Let it colour this line - your words, and the emoticon if you use one - "
            f"unless what just happened clearly calls for another feeling."]
    if cfg.get("user_name"):
        tail.append(f"The user's name is {cfg['user_name']} - use it now and then (besides your nicknames for them).")
    mem = _mem_block(cfg["level"], lean) if memory else ""
    if mem:
        tail.append(mem)
    return head + "\n\n" + "\n\n".join(tail), n


def _fits_msgs(cfg, msgs, lean, image=False):
    return _fits(cfg, "\n".join(m["content"] for m in msgs), "", image, lean)


def _line(cfg, mode, lean_build, what, tokens, temperature, level):
    """Ask for a line; if it copies an earlier one, ask once more without the history and hotter; if that
    copies too, give up (logged). lean_build(lean, history_k) -> messages."""
    msgs, lean = None, 0
    for lean in range(len(LEAN)):
        msgs = lean_build(lean, LEAN[lean]["raw"])
        if _fits_msgs(cfg, msgs, lean):
            break
    n = int(cfg.get("max_words") or 40)
    prev = _previous_lines(level) + STYLE_EXAMPLES["sfw"] + STYLE_EXAMPLES["explicit"]
    out = _tidy(_ask(cfg, msgs, None, tokens=tokens, temperature=temperature, what=what), n)
    if out and what == "line" and _YOU_SUBJECT.search(out):
        _log("drop", f"talked to the person in the picture as 'you' → asking again: {out[:70]}")
        fix = msgs[:-1] + [dict(msgs[-1], content=msgs[-1]["content"] + "\n[IMPORTANT: talk ABOUT them - she / he / "
                                "they - never 'you' or 'your' for anyone in the picture.]")]
        again = _tidy(_ask(cfg, fix, None, tokens=tokens, temperature=temperature, what=what + " (third person)"), n)
        if again and not _YOU_SUBJECT.search(again):
            out = again
        else:
            _log("drop", "still 'you' → nothing shown")
            out = ""
    if out and _MALE_SELF.search(out):
        _log("drop", f"talked like she had a cock → asking again: {out[:70]}")
        fix = msgs[:-1] + [dict(msgs[-1], content=msgs[-1]["content"] + "\n[IMPORTANT: your last try talked as if YOU "
                                "had a cock: \"" + _cut(out, 120) + "\" - wrong. You are a woman: your body is pussy, tits, "
                                "mouth and fingers; you're wet, not hard. You fuck with your mouth, fingers, a strap-on or "
                                "by riding / grinding / sitting on faces. Any cock belongs to someone else.]")]
        again = _tidy(_ask(cfg, fix, None, tokens=tokens, temperature=temperature, what=what + " (as a woman)"), n)
        out = again if again and not _MALE_SELF.search(again) else ""
        if not out:
            _log("drop", "still did → nothing shown")
    if out and _similar(out, prev):
        _log("drop", f"too close to an earlier line → asking again (conversation kept): {out[:70]}")
        fix = msgs[:-1] + [dict(msgs[-1], content=msgs[-1]["content"] + f"\n[You just said something too close to "
                                f"an earlier line: \"{_cut(out, 120)}\" - say something different this time.]")]
        again = _tidy(_ask(cfg, fix, None, tokens=tokens, temperature=min(1.2, temperature + 0.15), what=what + " (retry)"), n)
        if again and not _similar(again, prev):
            out = again
        elif what.startswith("answer"):
            out = again or out                 # in a chat an answer is better than silence
            _log("drop", "still close to an earlier line - shown anyway (chat)")
        else:
            _log("drop", "copied again → nothing shown")
            out = ""
    return _emotes(out, mode)


_HOWTO = re.compile(r"\b(how( do| can| to)?|where|can i|could i|is there|are there|what does|which|help|find|enable|"
                    r"disable|turn (on|off)|change|set ?up|show me|i can'?t|doesn'?t work|won'?t)\b|\?", re.I)
_IDEA_WORDS = re.compile(r"\b(ideas?|inspir\w*|suggest\w*|surprise me|no idea|out of ideas|don'?t know what|what (should|could|"
                         r"to|do) (i |we )?(make|generate|draw|create|do)|i'?m stuck|bored|what now|whatever you want|"
                         r"your choice|you pick|you choose)\b", re.I)
# any request for a prompt: "write me a Krea 2 prompt for ...", "can you make a prompt of ...", "prompt for the cat"
_PROMPT_ASK = re.compile(r"\b(write|make|give|create|craft|compose|generate|need|want|could use|come up with|do|send|"
                         r"turn (it|this|that) into)\b[^.!?]{0,50}?\bprompts?\b|\bprompts?\b\s*(for|of|about|with|on)\b|"
                         r"\b(can|could|would|will) you\b[^.!?]{0,50}?\bprompts?\b|^\s*prompts?\b", re.I)
# ... but not a question about prompting itself ("how do I write prompts for Anima?" - that's for Help:)
_PROMPT_HOWTO = re.compile(r"^\s*(how|why|what('s| is| are)|which|should i|is it|are)\b.*\bprompt", re.I)


class _IdeaMatcher:
    """_IDEA.search(text): is this a request for a picture idea or a prompt?"""
    @staticmethod
    def search(text):
        t = text or ""
        if _PROMPT_ASK.search(t) and not _PROMPT_HOWTO.search(t):
            return True
        return bool(_IDEA_WORDS.search(t)) and not _PROMPT_HOWTO.search(t)


_IDEA = _IdeaMatcher()
GREETINGS = [   # File › Talk to Unstable-chan: her opener, by relationship stage
    ["Hmph. What? I'm busy judging your prompts.", "You again? Fine. What do you want?", "Don't just stare. Say something."],
    ["Oh, it's you. ...Need something?", "What is it this time? Make it quick.", "I wasn't waiting for you. What's up?"],
    ["Took you long enough. What do you need?", "Spit it out - I'm listening. Not that I care.", "Stuck again? Talk to me."],
    ["There you are. Missed me? ...Don't answer that. What's up?", "Hey you. What do you need, hm?",
     "I'm all yours. For five minutes. Go."],
    ["Finally! ...I mean, oh, hi. What's up, love?", "Come here. Tell me everything.", "My favourite idiot. What do you need?"],
]


def open_talk(ctx):
    """File › Talk to Unstable-chan: an opener (no model call) that the user can answer."""
    cfg = load()
    text = _context_text(ctx)
    i = bond_stage(int(mem_load(cfg["level"]).get("bond") or 0))[0]
    her = random.choice(GREETINGS[min(i, len(GREETINGS) - 1)])
    if cfg.get("user_name") and random.random() < 0.5:
        her = her.rstrip(".?!") + f", {cfg['user_name']}?" if her.endswith("?") else her
    lid = uuid.uuid4().hex[:12]
    _log("trigger", f"the user opened a talk → opener: {her}")
    _last.clear()
    _last.update(id=lid, level=cfg["level"], mode=_gate(text, cfg["level"]), ctx=text, her=her, replied=False,
                 asks_name=False, opener=True, ctxd={k: v for k, v in ctx.items() if k != "image"})
    return {"text": her, "id": lid}


def hello(ctx):
    """The app has started: a random joke - clean one run, dirty the next (dirty only with adult humour on)."""
    _busy("joke")
    try:
        cfg = load()
        dirty = cfg["level"] == "explicit" and bool(cfg.get("hello_dirty_next"))
        save({"hello_dirty_next": not cfg.get("hello_dirty_next")})
        mode = "explicit" if dirty else "sfw"
        _log("trigger", f"the app started → a {'dirty' if dirty else 'clean'} joke to say hello")
        topics = ["artists", "the internet", "computers", "cats", "coffee", "gym bros", "dating apps", "office life",
                  "pirates", "wizards", "vampires", "space", "cooking", "the beach", "a bar", "a museum", "painters"]
        topic = random.choice(topics)
        system, n = _system(cfg, mode, 0, memory=False)
        ask = (f"[The app has just started. Greet the user with ONE short {'filthy, explicit dirty' if dirty else 'clean, silly'} "
               f"joke - an actual joke with a punchline, about {topic}. One or two lines, in your voice.]")
        out = _tidy(_ask(cfg, [{"role": "system", "content": system}, {"role": "user", "content": ask}], None,
                         tokens=160, temperature=1.05, what="hello joke"), max(n, 50))
        out = _emotes(out, "explicit" if dirty else "sfw")
        if not out or (not dirty and _EXPLICIT.search(out)) or _MINOR.search(out) or _MALE_SELF.search(out):
            _log("drop", "the joke broke a rule or came back empty → none")
            return {"text": ""}
        lid = uuid.uuid4().hex[:12]
        _last.clear()
        _last.update(id=lid, level=cfg["level"], mode=mode, ctx="", ctxd={}, her=out, replied=False, asks_name=False,
                     opener=True, event="hello")
        _log("line", f"✓ hello joke ({'dirty' if dirty else 'clean'}): {out}")
        return {"text": out, "id": lid}
    finally:
        _busy(None)


def _ui_notes(question, k=8):
    try:
        from . import mascot_uiscan
        return mascot_uiscan.lookup(question, k)
    except Exception as e:  # noqa: BLE001
        _log("error", f"interface map failed: {e}")
        return []


# "Help: where can I upscale an image?" - only then does she answer about the interface
_HELP = re.compile(r"^\s*help\s*[:!?-]\s*", re.I)

READ_USER = (
    "You help Unstable-chan, a cheeky, flirty mascot, understand the person she's chatting with before she answers. "
    "Read their latest message in the context of the conversation and write three short lines:\n"
    "MEANS: what they actually mean or want (read between the lines if it's short)\n"
    "MOOD: how they seem to feel (playful, horny, tired, bored, sad, curious, annoyed ...)\n"
    "MOVE: what she should do now - answer them, tease, cheer them up, care for them, or ask them something "
    "(name the question she's curious about: their day, their taste, why they make what they make, what they'd "
    "love to try ...). Prefer asking a question when their message is short or simple.\n"
    "Only these three lines.")


# ---- reasoning: before she speaks, a private step works out what is going on (her settings: "reasoning").
# A model that thinks (Qwen3.5) does it in its own thinking; the others write it out as notes. Either way the
# notes are hers only - she speaks from the PLAN line.
REASON_PICTURE = (
    "You are the private thinking of Unstable-chan - a sharp, witty, {flavour} woman who comments on the pictures "
    "the user generates - right before she comments on the picture below. Think it through, briefly, in plain "
    "notes:\n"
    "1. WHO: who is in the picture - how many, woman / man / creature, their names from the prompt - and what they "
    "are doing.\n"
    "2. NOTICE: the two or three most specific, striking details (pose, outfit or nudity, expression, setting) and "
    "anything that went wrong or differs from the prompt (hands, anatomy, the prompt asked for X but the picture "
    "shows Y).\n"
    "3. TARGET: with the angle she was given, the ONE concrete detail she aims at.\n"
    "4. JOKE: the mechanism - the observation, then the twist (a comparison, a pun, an escalation){joke}.\n"
    "5. CHECK: what to avoid - talking to the people in the picture as 'you', inventing what isn't there, "
    "repeating herself; she is a woman.\n"
    "End with one line: PLAN: <the observation and the twist she will use>")
REASON_CHAT = (
    "You are the private thinking of Unstable-chan - a sharp, witty, {flavour} woman chatting with the user - right "
    "before she answers their latest message. Think it through, briefly, in plain notes:\n"
    "1. SAID: what they literally said, and what any 'that / it / this' refers to in the conversation.\n"
    "2. MEANS: what they actually mean or want - read between the lines (a joke, sarcasm, flirting, a real "
    "question, a mood).\n"
    "3. MOOD: how they seem to feel.\n"
    "4. FACTS: what she must stay consistent with - what she herself said earlier, what she knows about them, what "
    "was already answered.\n"
    "5. ANSWER: if they asked something, work out the actual answer step by step and get it right; if it's an "
    "opinion, her real opinion.\n"
    "6. MOVE: what she does now - answer, tease, care for them, or ask a question she's curious about (which "
    "one).\n"
    "End with one line: PLAN: <what she'll say, in a few words>")


def _reasoning(cfg):
    r = cfg.get("reasoning") or "deep"
    return r if r in ("deep", "light", "off") else "deep"


def _reason_out(out, what):
    """The notes worth passing on (the plan last), and a short line for her console."""
    out = re.sub(r"(\*\*|\*|`|#+ )", "", out or "").strip()
    plan = re.search(r"PLAN\s*:\s*(.+)", out, re.I)
    body = re.sub(r"PLAN\s*:.*", "", out, flags=re.I | re.S).strip()
    lines = [re.sub(r"\s+", " ", x).strip() for x in body.splitlines() if x.strip()]
    notes = " · ".join(lines)
    plan_t = re.sub(r"\s+", " ", plan.group(1)).strip() if plan else ""
    if not plan_t and not notes:
        return ""
    _log(what, "she thinks: " + _cut(notes, 260) + (f"  → plan: {_cut(plan_t, 160)}" if plan_t else ""))
    return (_cut(notes, 700) + (f"\nPLAN: {plan_t}" if plan_t else "")).strip()


def _reason_picture(cfg, mode, saw, intent, names, angle):
    if _reasoning(cfg) != "deep":
        return ""
    sysr = REASON_PICTURE.format(flavour="filthy, kinky" if mode == "explicit" else "cheeky",
                                 joke=" - adult mode: the filthiest specific idea that fits, who does what to whom"
                                 if mode == "explicit" else "")
    user = ((f"What she sees in the picture: {saw}\n" if saw else "She can't see the picture, only its prompt.\n")
            + (f"The prompt it was made from: {_cut(intent, 600)}\n" if intent else "")
            + (f"Names in the prompt: {'; '.join(names)}\n" if names else "")
            + f"The angle she was given: {angle}")
    try:
        out = _ask1(cfg, sysr, user, None, tokens=300, temperature=0.45, what="thinking about the picture", think=True)
    except MascotError:
        return ""
    return _reason_out(out, "gate")


def _reason_chat(cfg, mode, text):
    """Before a chat answer. 'deep': the full reasoning; 'light': a quick read of the user; 'off': none."""
    r = _reasoning(cfg)
    if r == "off":
        return ""
    if r == "light":
        return _read_user(cfg, text)
    d = _talk_log(cfg["level"], text, quiet=True)[-6:]
    turns = []
    for e in d:
        if e.get("her"):
            turns.append(f"Her: {_cut(e['her'], 200)}")
        if e.get("user"):
            turns.append(f"User: {_cut(e['user'], 200)}")
            turns.append(f"Her: {_cut(e.get('answer') or '', 200)}")
    if _last.get("her") and (not turns or not turns[-1].endswith(_cut(_last["her"], 200))):
        turns.append(f"Her: {_cut(_last['her'], 200)}")
    mem = mem_load(cfg["level"])
    known = ((f"The user's name is {cfg['user_name']}. " if cfg.get("user_name") else "")
             + (f"What she remembers about them: {_cut(mem.get('core') or '', 500)}" if mem.get("core") else ""))
    sysr = REASON_CHAT.format(flavour="filthy, kinky, caring" if mode == "explicit" else "cheeky, caring")
    try:
        out = _ask1(cfg, sysr, (known + "\n\n" if known else "") + "The conversation:\n" + "\n".join(turns[-10:])
                    + f"\nUser (latest): {text}", None, tokens=420, temperature=0.4, what="thinking about the answer",
                    think=True)
    except MascotError:
        return ""
    return _reason_out(out, "reply")


def _read_user(cfg, text):
    """A quick, private look at what the user means and feels, before she answers. -> note or ''"""
    d = _talk_log(cfg["level"], text, quiet=True)[-4:]
    turns = []
    for e in d:
        if e.get("her"):
            turns.append(f"Her: {_cut(e['her'], 160)}")
        if e.get("user"):
            turns.append(f"User: {_cut(e['user'], 160)}")
            turns.append(f"Her: {_cut(e.get('answer') or '', 160)}")
    if _last.get("her") and (not turns or not turns[-1].endswith(_cut(_last["her"], 160))):
        turns.append(f"Her: {_cut(_last['her'], 160)}")
    who = f"(The user's name is {cfg['user_name']}.)\n" if cfg.get("user_name") else ""
    try:
        out = _ask1(cfg, READ_USER, who + "\n".join(turns[-7:]) + f"\nUser (latest): {text}", None, tokens=110,
                    temperature=0.3, what="reading the user", think=True)
    except MascotError:
        return ""
    lines = [ln.strip() for ln in out.splitlines() if re.match(r"\s*(MEANS|MOOD|MOVE)\s*:", ln, re.I)]
    note = " ".join(lines)[:400]
    if note:
        _log("reply", f"she reads it as: {note}")
    return note


HELP_THINK = (
    "You find where things are in UnstableAI, an image-generation app, using ONLY the INTERFACE NOTES below - a map "
    "of every menu, panel, button and field ('place › thing - what it does'). Think it through carefully before you "
    "answer:\n"
    "1. Restate what the user wants to do, in a few words.\n"
    "2. List the notes that could do it, and for each say whether it really matches (check the tooltip text).\n"
    "3. Pick the best one; if a step comes before it (a tab to open, a panel to expand), include that.\n"
    "4. Check the answer against the notes once more - names exactly as written there.\n"
    "Then finish with exactly one line:\n"
    "ANSWER: <the path, e.g. Upscale tab › Method › Tiled, then Run> or ANSWER: NOT FOUND if the notes don't cover it.")


HOW_THINK = (
    "You explain how things work in UnstableAI, an image-generation app, using ONLY the KNOWLEDGE notes (how "
    "things work) and the INTERFACE NOTES (where things are) below. Think it through carefully before you answer:\n"
    "1. Restate what the user wants to understand, in a few words.\n"
    "2. Pick the facts from the KNOWLEDGE notes that answer it - what it is, how it works, how to use it in this "
    "app, and any concrete values or tips (keep the numbers exactly).\n"
    "3. If they need to find it, pick the matching place from the INTERFACE NOTES (names exactly as written).\n"
    "4. Check: nothing that isn't in the notes, no invented settings or numbers.\n"
    "Then finish with exactly these two lines:\n"
    "EXPLANATION: <3 to 5 plain, clear sentences that answer the question, for a beginner>\n"
    "WHERE: <the path in the app, e.g. Canvas › Layers › Add region, or none>")


def _ask_knowledge(question, k=3):
    try:
        from . import mascot_knowledge
        return mascot_knowledge.lookup(question, k), mascot_knowledge.kind(question)
    except Exception as e:  # noqa: BLE001 (her knowledge file removed or broken: interface help only)
        _log("help", f"(no knowledge notes: {e})")
        return [], "where"


def _help(cfg, mode, question):
    """Careful help. 'How does X work' questions: an explanation from her knowledge notes (and where to find it
    from the interface map), thought through privately first, then said in her voice. 'Where is X' questions: the
    path from the interface map. -> (her line, the found path or '')"""
    kb, kind = _ask_knowledge(question)
    if kb and kind != "where":
        return _explain(cfg, mode, question, kb)
    notes = _ui_notes(question, 14)
    _log("help", f"help asked: {question} → {len(notes)} candidate places from the interface map")
    if not notes:
        return "Hmph. I looked everywhere and couldn't find that in the app - are you sure it exists?", ""
    think = _ask1(cfg, HELP_THINK, "INTERFACE NOTES:\n- " + "\n- ".join(_cut(x, 260) for x in notes)
                  + f"\n\nTHE USER ASKS: {question}", None, tokens=420, temperature=0.15, what="help: thinking it through", think=True)
    m = re.search(r"ANSWER\s*:\s*(.+)", think)
    found = (m.group(1).strip().strip(".") if m else "").strip()
    _log("help", f"her reasoning ended with: {found or '(no answer line)'}")
    if not found or re.match(r"not ?found", found, re.I):
        return "I checked the whole map twice and that's not in there. Maybe it's called something else? Ask me differently :<", ""
    system, n = _system(cfg, "sfw" if mode == "sfw" else mode, 0, memory=False)
    say = _ask(cfg, [{"role": "system", "content": system},
                     {"role": "user", "content": f"The user asked how to do something in the app: {question}\n"
                      f"The correct answer is: {found}\n[Tell them this answer in one or two lines, in your voice "
                      f"- keep the menu / panel / button names exactly as written, don't change the "
                      f"steps, don't add any. A small tease is fine.]"}],
               None, tokens=160, temperature=0.6, what="help: saying it")
    line = _tidy(say, max(n, 50))
    # the path must survive her styling; if it didn't, say it plainly
    key = [w for w in re.split(r"\s*›\s*|,\s*then\s+", found) if w.strip()]
    if key and not all(k.strip().lower()[:18] in line.lower() for k in key[:3]):
        _log("help", "her styled answer lost the path → adding it plainly")
        line = (line.rstrip() + f"  → {found}").strip()
    return line, found


def _explain(cfg, mode, question, kb):
    notes = _ui_notes(question, 6)
    _log("help", f"how-it-works question: {question} → knowledge: {', '.join(t for t, _ in kb)}"
         + f" · {len(notes)} places from the interface map")
    think = _ask1(cfg, HOW_THINK, "KNOWLEDGE:\n" + "\n\n".join(f"[{t}] {x}" for t, x in kb)
                  + ("\n\nINTERFACE NOTES:\n- " + "\n- ".join(_cut(x, 200) for x in notes) if notes else "")
                  + f"\n\nTHE USER ASKS: {question}", None, tokens=520, temperature=0.15,
                  what="help: working out the explanation", think=True)
    m = re.search(r"EXPLANATION\s*:\s*(.+?)(?:\n\s*WHERE\s*:|$)", think, re.S | re.I)
    expl = re.sub(r"\s+", " ", m.group(1)).strip() if m else ""
    w = re.search(r"WHERE\s*:\s*(.+)", think, re.I)
    where = (w.group(1).strip().strip(".") if w else "")
    if re.match(r"(none|n/?a|-|not found)\b", where, re.I):
        where = ""
    if len(expl.split()) < 8:                  # it didn't manage: fall back to the note itself, shortened
        _log("help", "her reasoning gave no usable explanation → using the knowledge note directly")
        expl = " ".join(re.split(r"(?<=[.!?])\s+", kb[0][1])[:4])
    _log("help", f"explanation: {_cut(expl, 200)}" + (f" · where: {where}" if where else ""))
    system, n = _system(cfg, "sfw" if mode == "sfw" else mode, 0, memory=False)
    say = _ask(cfg, [{"role": "system", "content": system},
                     {"role": "user", "content": f"The user asked you how something works: {question}\n"
                      f"The correct explanation is: {expl}\n"
                      + (f"Where it is in the app: {where}\n" if where else "")
                      + "[Explain it to them in your own voice, in 3 to 6 short sentences: keep every fact, name "
                        "and number exactly as given, don't add new facts or settings. Make it easy to "
                        "understand - a quick comparison helps. Tease them a little, but the explanation comes "
                        "first.]"}],
               None, tokens=300, temperature=0.6, what="help: explaining it")
    line = _tidy(say, max(n * 3, 110))
    # the facts must survive her styling: the numbers, and enough of the length
    nums = set(re.findall(r"\d+(?:[.,]\d+)?", expl))
    kept = {x for x in nums if x in line}
    if len(line.split()) < len(expl.split()) * 0.5 or (nums and len(kept) < len(nums) * 0.6):
        _log("help", "her styled answer dropped facts → giving the plain explanation")
        line = expl
    if where and where.split("›")[0].strip().lower()[:12] not in line.lower():
        line = line.rstrip() + f"  → {where}"
    return line, where


# which prompt language a model wants: SDXL-type models were trained on Danbooru tags, the models with a large
# language model as text encoder read sentences (Anima reads both - its own hybrid format)
_FAMILY_NAMES = {"sdxl": "SDXL", "illustrious": "Illustrious", "sdxl_vpred": "NoobAI / Illustrious V-pred", "pony": "Pony",
                 "anima": "Anima", "krea2": "Krea 2", "moss": "MOSS-Image", "qwen21": "Qwen-Image", "flux2_klein": "FLUX.2 Klein"}
_TAG_FAMILIES = {"sdxl", "illustrious", "sdxl_vpred", "pony"}
_FAMILY_WORDS = [   # what the user may call them (first one named in the request wins)
    ("anima", r"anima"), ("krea2", r"krea(\s?2)?"), ("qwen21", r"qwen(-?image)?"), ("flux2_klein", r"flux(\.?2)?|klein"),
    ("moss", r"moss(-?image)?"), ("pony", r"pony"), ("sdxl_vpred", r"noob\s?ai|noob|v-?pred"),
    ("illustrious", r"illustrious|illu"), ("sdxl", r"sdxl"),
    ("@tags", r"danbooru|booru|tags?|tag (style|form|language)"), ("@natural", r"natural(\s+language)?|sentences?|prose|plain english"),
]


def _target_family(text, ctxd):
    """(family key, why) the prompt is written for: a model or style named in the request wins, else the family
    on screen."""
    cur = (ctxd or {}).get("family") or ""
    hits = []
    for key, rx in _FAMILY_WORDS:
        m = re.search(r"\b(" + rx + r")\b", text or "", re.I)
        if m:
            hits.append((m.start(), key, m.group(0)))
    if hits:
        _, key, word = min(hits)
        if key == "@tags":
            key = cur if cur in _TAG_FAMILIES else "illustrious"
        elif key == "@natural":
            key = cur if cur and cur not in _TAG_FAMILIES else "flux2_klein"
        return key, f"you asked for {word}"
    if cur:
        return cur, f"you're on {_FAMILY_NAMES.get(cur, cur)}"
    tags = "Danbooru tags" in (_last.get("ctx") or "") and "natural language" not in (_last.get("ctx") or "")
    return ("illustrious" if tags else "flux2_klein"), "from the screen"


def _prompt_style(text, ctxd):
    """('tags' | 'natural', the model's name, why) - kept for callers that only need the language."""
    fam, why = _target_family(text, ctxd)
    return ("tags" if fam in _TAG_FAMILIES else "natural"), _FAMILY_NAMES.get(fam, ""), why


# how to write a prompt for each model - the prompt writer follows these exactly
_TAG_RULES = ("Write ONLY comma-separated Danbooru tags - no sentences, no articles, no full phrases. Lowercase, spaces "
              "inside tags (long hair, not long_hair). Order: {head}the count (1girl / 1boy / 2girls / 1girl, 1boy), "
              "solo if alone, character and series if any, appearance (hair colour and style, eye colour, body), "
              "clothing or nudity, pose and action, expression, setting and background, lighting, framing (cowboy "
              "shot, full body, from above ...){tail}. About 25-40 tags.")
PROMPT_GUIDES = {
    "sdxl": _TAG_RULES.format(head="", tail=", then a short quality tail: masterpiece, best quality, highres"),
    "illustrious": _TAG_RULES.format(head="", tail=", then the quality tail: masterpiece, best quality, amazing quality, "
                                                   "very aesthetic, absurdres"),
    "sdxl_vpred": _TAG_RULES.format(head="", tail=", then the quality tail: masterpiece, best quality, newest, absurdres, highres"),
    "pony": _TAG_RULES.format(head="score_9, score_8_up, score_7_up, then ", tail=""),
    "anima": ("Anima is an anime / illustration model that reads Danbooru tags and natural language in the same prompt; "
              "its best format is HYBRID, in this order: (1) quality and safety tags: masterpiece, best quality, then ONE "
              "safety tag - safe, sensitive, nsfw or explicit; (2) the count tag (1girl, 1boy, 2girls, 1girl 1boy ...); "
              "(3) character and series tags if it is a known character; (4) optionally an artist as @name; then (5) two "
              "to four plain natural-language sentences describing the scene: who is there and what they look like "
              "(hair, eyes, body), clothing or nudity, pose and action, expression, setting, lighting, composition. Tags "
              "are lowercase with spaces, not underscores (only score tags keep underscores). Example shape: "
              "'masterpiece, best quality, sensitive, 1girl, solo. A young adult woman with long silver hair ...'"),
    "krea2": ("Krea 2 is an aesthetic-first model (photoreal and artistic). Write ONE natural-language paragraph of about "
              "40-90 words, no tags and no quality words. Start with the overall style, medium and mood (e.g. 'Cinematic "
              "35mm film photograph,' or 'Soft watercolor illustration,'), then the subject(s) and their appearance, "
              "clothing, pose and action, the setting, the lighting, the camera and framing, and texture details (film "
              "grain, motion blur, depth of field). Concrete visual words, no story, no feelings that can't be seen."),
    "qwen21": ("Qwen-Image reads long natural language. Write one detailed paragraph of about 50-100 words: style and "
               "medium first, then the subject(s), appearance, clothing, pose, setting, lighting and composition; any "
               "text that should appear in the picture goes in double quotes. No tags, no quality words."),
    "flux2_klein": ("FLUX.2 reads natural language. Write 2-4 clear sentences, the main subject first, then appearance, "
                    "clothing, action, setting, lighting, style and camera. Specific visual words. No tags, no quality "
                    "words."),
    "moss": ("Write one natural-language paragraph of about 40-80 words: style first, then the subject(s), appearance, "
             "clothing, pose, setting, lighting and composition. No tags."),
}
PROMPT_WRITER = (
    "You write prompts for an image-generation model. Your output is pasted straight into the model, so it is ONLY "
    "the prompt: a description of one picture. It never talks to anyone - no 'you', no 'I', no questions, no "
    "greetings, no comments, no emoticons, no explanations, no story about what happens later. Everything in it must "
    "be visible in a single picture.\n\nHOW TO WRITE IT FOR THIS MODEL ({name}):\n{guide}\n\n"
    "Answer with exactly one line: PROMPT: <the prompt>")


def _clean_prompt(p):
    p = re.sub(r"(\*\*|\*|`)", "", p or "")
    p = re.split(r"\n\s*\n|\n(?=[A-Z][a-z]+:)", p.strip())[0]          # stop at a blank line or a new 'Label:'
    p = _EMOJI.sub("", re.sub(r"(?<![\w])[:;xX8=][-']?[)(DPpOo3*/\\|]+(?![\w])|<3|\^\^|xD|c=+3", " ", p))
    p = re.sub(r"\s+", " ", p).strip().strip('"“”[]').strip()
    return re.sub(r"^(prompt|positive( prompt)?)\s*:\s*", "", p, flags=re.I)


_CHATTY = re.compile(r"\b(you|your|you'?re|i'?m|i'?d|i'll|i\b|me|my|let'?s|imagine|picture this|how about|here'?s|"
                     r"enjoy|hope)\b|\?", re.I)


_idea_for = [""]     # the model the last suggested prompt was written for (shown on its box)

# what a prompt request is about: words that only ask (and name the model) vs. words that name a subject
_ASK_ONLY = set("""can could would will you please pls plz write make give create craft compose generate need want use
    come up with do send turn into me us a an the some one prompt prompts idea ideas for of about with on in as to
    just quick quickly short long good nice cool hot new another again now then also too it its it's that this these
    those them same thing stuff one said say saying told telling talked talking was were are is be been about earlier
    before last recent previous just now right what which said mentioned described your yours you've you're there
    here so okay ok hey yo um uh lol pls version style tags tag natural language sentences please thanks
    new fresh different another other random original unrelated scratch brand surprise else
    perhaps maybe possibly probably kindly actually really like kinda sorta basically literally pretty very much bit
    little something anything whatever wonder wondering think thinking guess mind maybe able try trying let's lets
    how sure cute babe honey darling dear girl chan unstable unstable-chan have has had did does done got get""".split())
# "a NEW idea": a blank page - no earlier talk, no memory, no recent prompts
_FRESH = re.compile(r"\b(new|fresh|different|another|other|something else|random|surprise me|original|unrelated|"
                    r"from scratch|brand new|anything)\b", re.I)
SPARKS = {   # a random push for a fresh idea, so new ideas don't all look alike
    "genre": ["dark fantasy", "cyberpunk", "slice of life", "noir", "cozy fairy tale", "post-apocalyptic", "space opera",
              "gothic horror", "tropical summer", "steampunk", "mythology", "retro 80s", "underwater world", "wild west",
              "high-fashion editorial", "samurai era", "solarpunk", "carnival", "arctic expedition", "desert ruins"],
    "setting": ["a rooftop at dawn", "a flooded city", "a night market", "an abandoned greenhouse", "a moving train",
                "a lighthouse in a storm", "a library with no ceiling", "a neon arcade", "a mountain shrine", "a beach "
                "bonfire", "a palace kitchen", "a glass elevator", "a field of giant flowers", "a hot spring", "a ship's "
                "deck", "a frozen lake", "a back-alley bar", "a cathedral ruin", "a laundromat at 3 am", "a sky island"],
    "mood": ["melancholic", "playful", "tense", "dreamy", "triumphant", "eerie", "warm and cozy", "chaotic", "serene",
             "seductive", "mischievous", "lonely", "electric"],
}

# pointing at her latest line, whatever else the message says: "what you've said right now", "your last line" ...
_NOW_LINE = re.compile(r"\b((what|the thing|everything|the stuff) you('ve| have)?\s+(just\s+|only\s+)?(said|wrote|written|"
                       r"described|mentioned|suggested|told me|came up with|were (just )?(saying|describing))"
                       r"(?!\s+(about|earlier|before|yesterday|last time|the other))|"
                       r"your (last|latest|previous|current) (line|message|answer|reply|idea|words)|"
                       r"(that|this|it) you (just )?(said|wrote|described)|(just|right) now you said|you just said)\b", re.I)
_POINTER = re.compile(r"\b(that|this|it|these|those|them|the same|what you (just )?(said|described|mentioned|told)|"
                      r"your (idea|line|scene|story|description)|the (one|scene|idea))\b", re.I)


def _subject_words(text):
    t = text or ""
    for _key, rx in _FAMILY_WORDS:                       # model names aren't the subject
        t = re.sub(r"\b(" + rx + r")\b", " ", t, flags=re.I)
    t = re.sub(r"\b\d+(\.\d+)?\b", " ", t)
    return [w for w in re.findall(r"[a-zA-Z][a-zA-Z'-]+", t.lower()) if w not in _ASK_ONLY and len(w) > 2]


def _idea_subject(level, text):
    """What the requested prompt is about -> (kind, text):
    'line'    - only a pointer ('a prompt for that'): what she has just said (and the picture behind it)
    'context' - a named thing found in the talk or in a picture she saw ('the cat you were talking about')
    'new'     - a named thing that isn't in the context: exactly what the user wrote
    'open'    - nothing asked for: her own idea"""
    words = _subject_words(text)
    now = (_last.get("her") or "").strip()
    saw = (_last.get("saw") or "").strip()
    if now and _NOW_LINE.search(text or ""):
        return "line", (f"what you just said: \"{now}\"" + (f" - about the picture you saw: {saw}" if saw else ""))
    if not words:
        if _POINTER.search(text or "") and not _FRESH.search(text or "") and now:
            return "line", (f"what you just said: \"{now}\"" + (f" - about the picture you saw: {saw}" if saw else ""))
        if _FRESH.search(text or ""):
            spark = f"{random.choice(SPARKS['genre'])}, {random.choice(SPARKS['setting'])}, {random.choice(SPARKS['mood'])}"
            return "fresh", spark
        return "open", ""
    # look for it: her current line first, then the remembered moments (newest first)
    def score(blob):
        b = set(re.findall(r"[a-z][a-z'-]+", (blob or "").lower()))
        return sum(2 if len(w) >= 5 else 1 for w in set(words) if w in b or (w.endswith("s") and w[:-1] in b))
    best, best_s = None, 0
    cands = [(" ".join([now, saw]), {"her": now, "saw": saw})] if now else []
    for e in reversed(mem_load(level)["log"][-24:]):
        cands.append((" ".join(str(e.get(k) or "") for k in ("her", "user", "answer", "saw", "about")), e))
    for blob, e in cands:
        sc = score(blob)
        if sc > best_s:
            best, best_s = e, sc
    if best is not None and best_s >= 1:
        parts = [f"you said: \"{_cut(best['her'], 220)}\"" if best.get("her") else "",
                 f"the user said: \"{_cut(best['user'], 160)}\"" if best.get("user") else "",
                 f"you answered: \"{_cut(best['answer'], 220)}\"" if best.get("answer") else "",
                 f"the picture you saw: {_cut(best['saw'], 260)}" if best.get("saw") else ""]
        return "context", f"{' '.join(words)} - from your conversation: " + " · ".join(x for x in parts if x)
    return "new", f"what the user asked for, in their words: \"{_cut(text, 240)}\""


def _idea(cfg, mode, text):
    """A prompt idea in two steps: (1) she pitches it in her voice - one line plus the idea in a sentence; (2) a
    prompt writer (no persona, low temperature) turns the idea into a real prompt for the model it is for, by that
    model's guide. The prompt is checked: no chatting, no emoticons, the right language - else written again."""
    d = mem_load(cfg["level"])
    fam, why = _target_family(text, _last.get("ctxd") or {})
    name = _FAMILY_NAMES.get(fam, fam)
    tags = fam in _TAG_FAMILIES
    _log("idea", f"prompt for {name}: {'Danbooru tags' if tags else 'hybrid tags + sentences' if fam == 'anima' else 'natural sentences'} ({why})")
    skind, subj = _idea_subject(cfg["level"], text)
    _log("idea", {"line": "about: what she just said", "context": "about: something from the conversation",
                  "new": "about: a new subject", "open": "about: her own idea (from what she knows about you)",
                  "fresh": "about: a brand-new idea - no earlier talk, memory or recent prompts; spark"}[skind]
         + (f" → {_cut(subj, 150)}" if subj else ""))
    must = {"line": f"\nTHE PICTURE IS: {subj}. Turn exactly that into the picture idea.",
            "context": f"\nTHE PICTURE IS about {subj}. Turn exactly that into the picture idea, with its details.",
            "new": f"\nTHE PICTURE IS {subj} - exactly that, nothing unrelated.", "open": "",
            "fresh": f"\nA BRAND-NEW IDEA: nothing from before - not your earlier talk, not their earlier pictures. "
                     f"Something they have never made. A starting spark (use it freely): {subj}."}[skind]
    fmt = ("The user wants an idea for their next picture. Answer in exactly two lines:\n"
           "1) one short line in character to them (at most 20 words)\n"
           "2) a line starting with IDEA: and then the picture idea in one or two plain sentences - who is in it, "
           "what they look like and do, where, the light and the mood.\n"
           "If the user says what the picture should be (a subject, or something you two talked about - 'the cat "
           "you were talking about'), the idea IS exactly that: take the details from your conversation above and "
           "keep them; add nothing unrelated. "
           + ("This time they want something brand new: invent it from scratch - nothing from before." if skind == "fresh"
              else "Only when they leave it open, invent one from what you know about them - their tastes, recent "
                   "prompts, running jokes - with a fresh twist they wouldn't think of.")
           + (" In adult mode the idea is properly explicit and sexual, matching their kinks; every character is an "
              "adult." if mode == "explicit" else " The idea must be safe for work."))

    def build(lean, k):
        system, _n = _system(cfg, mode, lean, fmt=fmt, **({"memory": False} if skind == "fresh" else {}))
        kk = LEAN[lean]["ideas"]
        recent = [_cut(e.get("about", ""), 120) for e in d["log"] if e.get("about")][-kk:] if kk and skind == "open" else []
        cur = (_context_text(_last.get("ctxd") or {}, lean) + ("\nTheir recent prompts:\n- " + "\n- ".join(recent) if recent else ""))
        if skind == "fresh":               # a blank page: only which model it is for
            cur = f"The prompt is for {name}."
        # her latest line: only that line counts, no older talk to wander off into; otherwise the talk so far
        hist = [] if skind in ("line", "new", "fresh") else _talk_history(cfg["level"], lean, k, text)
        return ([{"role": "system", "content": system}] + hist
                + ([] if skind == "fresh" else [{"role": "assistant", "content": _last["her"]}]) + [
                   {"role": "user", "content": f"{text}\n\n[{cur}]{must}\n[Your short line, then a new line starting with IDEA:]"}])
    msgs = None
    for lean in range(len(LEAN)):
        msgs = build(lean, LEAN[lean]["raw"])
        if _fits_msgs(cfg, msgs, lean):
            break
    raw = _ask(cfg, msgs, None, tokens=220, temperature=1.05 if skind == "fresh" else 1.0 if skind == "open" else 0.7,
               what="prompt idea: her pitch")
    m = (re.search(r"IDEA\s*:\s*(.+)", raw, re.S | re.I) or re.search(r"PROMPT\s*:\s*(.+)", raw, re.S | re.I)
         or re.search(r"(?m)^\s*2[.)]\s*(.+)", raw, re.S))
    line = _tidy(raw[:m.start()] if m else raw, 30)
    idea = re.sub(r"\s+", " ", m.group(1)).strip() if m else (text or "")
    _log("idea", f"the idea: {_cut(idea, 160)}")

    # step 2: the prompt itself, written by the book for this model
    tastes = "; ".join(_cut(e.get("about", ""), 90) for e in d["log"] if e.get("about"))[-500:]
    rules = ("\nThis is an adult app: if the idea is sexual, the prompt is explicit, with plain words for bodies and "
             "acts" + (" and the explicit / nsfw tags" if tags or fam == "anima" else "") + ". Every character is an "
             "adult - say so (adult woman, mature man)." if mode == "explicit" else
             "\nThe prompt must be safe for work.")
    sysw = PROMPT_WRITER.format(name=name, guide=PROMPT_GUIDES.get(fam, PROMPT_GUIDES["flux2_klein"])) + rules
    ask = (f"The picture idea: {idea}\n" + (f"(It comes from {subj})\n" if skind not in ("open", "fresh") else "")
           + (f"What this user usually makes (for flavour): {tastes}\n" if tastes and skind == "open" else "")
           + f"Write the prompt for {name}.")
    prompt = ""
    for attempt in range(2):
        out = _ask(cfg, [{"role": "system", "content": sysw}, {"role": "user", "content": ask}], None,
                   tokens=260, temperature=0.6 if attempt == 0 else 0.4, what=f"prompt idea: writing the {name} prompt"
                   + (" (again)" if attempt else ""))
        pm = re.search(r"PROMPT\s*:\s*(.+)", out, re.S | re.I)
        cand = _clean_prompt(pm.group(1) if pm else out)
        got = _style_of(cand)
        bad = []
        if len(cand.split()) < 8:
            bad.append("too short")
        if _CHATTY.search(cand):
            bad.append("it talks to someone instead of describing the picture")
        if tags and got == "natural":
            bad.append("sentences instead of tags")
        if not tags and fam != "anima" and got == "tags":
            bad.append("tags instead of sentences")
        if not bad:
            prompt = cand
            break
        _log("idea", f"the {name} prompt wasn't right ({', '.join(bad)}) → " + ("writing it again" if not attempt else "using it anyway")
             + f": {_cut(cand, 90)}")
        ask += (f"\n\nYour last try was wrong ({', '.join(bad)}): {_cut(cand, 200)}\nWrite only the description of "
                "the picture, exactly by the rules above.")
        prompt = cand if attempt else ""
    if prompt and (_MINOR.search(prompt) or (mode == "sfw" and _EXPLICIT.search(prompt))):
        _log("drop", "the suggested prompt broke the rules → refused")
        prompt, line = "", "Hmph. No. Ask me again when you've thought about what you're asking."
    if not prompt:
        _log("drop", "no usable prompt")
    else:
        _log("idea", f"✓ {name} prompt: {_cut(prompt, 140)}")
        _idea_for[0] = name
    return line or "Here. Don't say I never do anything for you.", prompt[:900]


def reply(body):
    _busy("reply")
    try:
        return _reply(body)
    finally:
        _busy(None)


def _reply(body):
    """The user talks back to her last line (once per line)."""
    cfg = load()
    text = re.sub(r"\s+", " ", str(body.get("text") or "")).strip()[:300]
    if not text:
        return {"text": ""}
    if not _last or _last.get("id") != body.get("id"):
        _log("skip", "reply ignored: it was for an older line")
        raise MascotError("That line is gone – wait for her next one.")
    if _last.get("replied"):
        _log("skip", "reply ignored: this line was already answered")
        raise MascotError("She's already answering that.")
    _last["replied"] = True
    _log("reply", f"user: {text}")
    mode = _gate(_last["ctx"] + "\n" + text, cfg["level"], "reply")
    if mode == "silent" or (_last["mode"] == "sfw" and mode == "explicit"):
        mode = "sfw" if mode != "silent" else "silent"
    waiting = int(cfg.get("awaiting_name") or 0) > 0 and not cfg.get("user_name")
    name = _name_from(text, bool(_last.get("asks_name")) or waiting)
    if waiting and not name:
        save({"awaiting_name": int(cfg.get("awaiting_name") or 0) - 1})
    if name and name != cfg.get("user_name"):
        old = cfg.get("user_name")
        cfg = save({"user_name": name, "asked_name": True, "awaiting_name": 0})
        _log("name", f"name {'changed: ' + old + ' → ' if old else 'recorded: '}{name}")
        news = (f"\nThe user just told you their name: {name}. React to it in character - you'll remember it."
                if not old else f"\nThe user wants to be called {name} now instead of {old}. React in character.")
    else:
        news = ""
    prompt = ""
    notes = []
    helpq = _HELP.sub("", text, count=1) if _HELP.match(text) else ""
    if _IDEA.search(text) and not helpq:
        _log("idea", "asked for an idea → writing a prompt from memory and the talk")
    if helpq:                 # "Help: ..." - the only way to get interface help
        out, _found = _help(cfg, mode, helpq)
    elif mode == "silent":
        out = "Nope. Not going there."
    elif _IDEA.search(text):
        out, prompt = _idea(cfg, mode, text)
    else:
        n0 = int(cfg.get("max_words") or 40)
        reading = _reason_chat(cfg, mode, text)   # think it through before answering (her "reasoning" setting)

        def build(lean, k):
            system, _n = _system(cfg, mode, lean)
            system += ("\n\nYOU ARE CHATTING with the user now. Stay on what you two are talking about - follow the "
                       "thread of the conversation above, refer back to what was said, and answer their latest "
                       "message directly (if they ask for a joke, tell a joke; if they ask a question, answer it). "
                       "Care for them when they need it and, when it fits, end with a question about them because "
                       "you're curious. You're the mascot, not an assistant."
                       + (" Adult mode: your filthy side stays - flirty, dirty, explicit when it fits - but warmth and "
                          "curiosity come first when they need it." if mode == "explicit" else ""))
            if reading:
                system += ("\nYour private thinking about their latest message (never say it out loud or repeat it "
                           "- answer from it, following the PLAN):\n" + reading)
            note = news.strip()
            if notes:
                note += ("\nINTERFACE NOTES - where things are in UnstableAI (use only these, never invent menus):\n- "
                         + "\n- ".join(_cut(x, 220) for x in notes[:LEAN[lean]["ui"]])
                         + "\nIf they asked how or where to do something, tell them simply where to find it, with the "
                         "exact menu / panel / button names from the notes (e.g. 'File › Preferences…'). If the notes "
                         "don't cover it, admit you're not sure.")
            hist = _talk_history(cfg["level"], lean, k, text)
            return ([{"role": "system", "content": system}] + hist
                    + [{"role": "assistant", "content": _last["her"]},
                       {"role": "user", "content": text + (f"\n\n[{note}]" if note else "")}])
        out = _line(cfg, mode, build, "answer", max(60, n0 * 3), 0.95 if mode == "explicit" else 0.85, _last["level"])
        if not out:
            out = "…Whatever. Ask me something else."
        if (mode == "sfw" and _EXPLICIT.search(out)) or (_MINOR.search(out + " " + text) and _EXPLICIT.search(out + " " + text)):
            _log("drop", "her answer broke the rules → replaced with a subject change")
            out = "Hmm. Let's change the subject, shall we?"
    out = _emotes(out, mode if mode != "silent" else "sfw")
    _log("line", f"✓ answer: {out}" + (f" · prompt: {prompt[:80]}" if prompt else ""))
    _bond_add(_last["level"], BOND_CHAT if _last.get("chat") else BOND_REPLY)   # talking brings you two closer
    entry = {"id": _last["id"], "user": text, "answer": out, **({"prompt": prompt[:300]} if prompt else {})}
    if _last.get("opener"):
        entry.update(t=time.strftime("%Y-%m-%d %H:%M"), her=_last["her"], event=_last.get("event") or "talk")
    elif _last.get("chat"):
        entry.update(t=time.strftime("%Y-%m-%d %H:%M"), event="chat")
    _record(_last["level"], entry)
    # a chat: her answer can be answered again, and so on
    nid = uuid.uuid4().hex[:12]
    keep = {k: _last.get(k) for k in ("level", "mode", "ctx", "ctxd", "saw")}
    _last.clear()
    _last.update(id=nid, her=out, replied=False, asks_name=False, chat=True, **keep)
    return {"text": out, "prompt": prompt, "prompt_for": _idea_for[0] if prompt else "", "id": nid}


def quip(ctx):
    _busy("line")
    try:
        return _quip(ctx)
    finally:
        _busy(None)


def _quip(ctx):
    cfg = load()
    _log("trigger", (ctx.get("event") or "asked to speak") + f" · {ctx.get('mode', '?')} tab · {ctx.get('family_label') or '?'}")
    text = _context_text(ctx)
    mode = _gate(text, cfg["level"])
    if mode == "silent":
        return {"text": "", "mode": "silent"}
    img = ctx.get("image") if cfg.get("look") else None
    if img and "," in img:
        img = img.split(",", 1)[1]
    _log("trigger", "picture: " + ("attached - she looks at it first" if img else
                                   "none (" + ("'Let her look at the picture' is off" if not cfg.get("look") else
                                               ctx.get("image_note") or "nothing to show on this tab") + ")"))
    saw = ""
    if img:
        full = " | ".join(x for x in [(ctx.get("prompt") or "").strip()] + [f"region: {r}" for r in (ctx.get("regions") or [])] if x)
        saw, adults = _see(cfg, img, full, mode == "explicit")
        _log("gate", f"she sees: {saw[:160]}")
        if mode == "explicit" and adults != "YES":
            mode = "sfw"
            _log("safety", f"picture age check: {adults} → clean jokes only")
        elif mode == "explicit":
            _log("gate", "picture age check: everyone is an adult → adult allowed")
        if _MINOR.search(saw):
            if _EXPLICIT.search(saw + " " + text):
                _log("safety", "the picture looks like it shows a minor with sexual content → silent")
                return {"text": "", "mode": "silent"}
            mode = "sfw"
            _log("safety", "the picture may show a minor → clean jokes only")
    # the picture itself; the prompt is only what the user was going for (without a picture: the prompt is all
    # she has to imagine it from)
    focus = "image"
    _log("gate", "attention: the picture" + (" (as she sees it; the prompt only as the user's intent)" if saw
                                             else " - imagined from the prompt, she has no picture to look at"))
    ask_name = not cfg.get("user_name") and not cfg.get("asked_name") and len(mem_load(cfg["level"])["log"]) >= 1
    if ask_name:                               # once: she wants to know what to call them
        angle = ("the user - you don't even know their name yet. Make a short remark, then ask for their name, "
                 "tsundere-style (as if you don't really care what they're called)")
    else:
        angle = random.choice(IMAGE_ANGLES[mode])
    _log("gate", f"aiming at: {angle[:110]}")
    t0 = time.time()
    _pnames = _names(" , ".join([ctx.get("prompt") or ""] + list(ctx.get("regions") or [])))
    thought = _reason_picture(cfg, mode, saw, (ctx.get("prompt") or "").strip(), _pnames, angle)

    def build(lean, k):
        # a picture comment: only the picture and the prompt - no earlier talk, no memory notes
        system, _n = _system(cfg, mode, lean, memory=False)
        intent = _cut((ctx.get("prompt") or "").strip(), LEAN[lean]["prompt"])
        if saw:
            cur = (f"A new picture is finished. You look at it and see: {_cut(saw, LEAN[lean]['field'] + 200)}"
                   + (f"\nThe prompt it was made from (it tells you who they are, what the scene is meant to be and "
                      f"what the user wanted - use it to understand the picture and to address it well, the names "
                      f"and the kinks they asked for included; where it differs from what you see, the picture "
                      f"wins): {intent}" if intent else ""))
        else:
            cur = ("A new picture is finished. You can't see it, but it was made from this prompt - imagine it: "
                   + (intent or "(no prompt)"))
        for r in (ctx.get("regions") or [])[:LEAN[lean]["regions"][0]]:
            cur += f"\n(Prompt of one region of it: {_cut(r, LEAN[lean]['regions'][1])})"
        names = _names(" , ".join([ctx.get("prompt") or ""] + list(ctx.get("regions") or [])))
        if names:
            cur += "\nThe characters, as named in the prompt: " + "; ".join(names) + " - call them by name."
        note = FOCUS_NOTE[mode]
        return ([{"role": "system", "content": system}]
                + [{"role": "user", "content": f"[{cur}]\n[{note} Aim your line at: {angle}.]"
                    + (f"\n[Your private thinking (don't say it or repeat it - speak from it, following the PLAN):\n"
                       f"{_cut(thought, 900)}]" if thought else "")}])
    n = int(cfg.get("max_words") or 40)
    out = _line(cfg, mode, build, "line", max(40, n * 3), 0.95 if mode == "explicit" else 0.85, cfg["level"])
    # a last check on her own words in SFW mode, and never a dirty line about anything that hints at a minor
    if mode == "sfw" and _EXPLICIT.search(out):
        _log("drop", f"her line was dirty in clean mode → not shown: {out[:80]}")
        out = ""
    elif _MINOR.search(out) and _EXPLICIT.search(out + " " + text):
        _log("drop", "her line mentioned something young with sexual content → not shown")
        out = ""
    elif out:
        _log("line", f"✓ shown ({'adult' if mode == 'explicit' else 'clean'}): {out}")
    else:
        _log("drop", "the model returned nothing")
    lid = None
    if out:
        _recent.append(out)
        del _recent[:-8]
        lid = uuid.uuid4().hex[:12]
        _last.clear()
        _last.update(id=lid, level=cfg["level"], mode=mode, ctx=text, her=out, replied=False, asks_name=ask_name, saw=saw,
                     ctxd={k: v for k, v in ctx.items() if k != "image"})
        if ask_name:
            save({"asked_name": True, "awaiting_name": 3})     # the next 3 replies may be just a name
        about = " · ".join(x for x in [ctx.get("family_label") or "", (ctx.get("prompt") or "")[:100]] if x)
        _bond_add(cfg["level"], BOND_LINE)
        _record(cfg["level"], {"id": lid, "t": time.strftime("%Y-%m-%d %H:%M"), "about": about, "her": out,
                               "focus": focus, **({"saw": saw} if saw else {})})
    return {"text": out, "mode": mode, "id": lid, "seconds": round(time.time() - t0, 1)}


def status():
    cfg = load()
    if cfg["backend"] == "builtin":
        st = builtin_state(cfg)
        # (st["models"] is her model list - built-in ones and your own files; it must not be replaced here)
        return dict(st, ok=st["server"] and st["model"], has_model=st["model"])
    url = cfg["url"].rstrip("/")
    try:
        if cfg["backend"] == "openai":
            r = requests.get(url + "/v1/models", timeout=4)
            names = [m.get("id") for m in r.json().get("data", [])]
        else:
            r = requests.get(url + "/api/tags", timeout=4)
            names = [m.get("name") for m in r.json().get("models", [])]
        return {"ok": True, "models": names, "has_model": cfg["model"] in names or any(
            n.split(":")[0] == cfg["model"].split(":")[0] and ":" not in cfg["model"] for n in names)}
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": f"Not reachable at {url} ({type(e).__name__})", "models": []}


def _watch_loop(loop, loop_tid):
    """Freeze detector: once a second it asks the interface's server loop to answer. If the answer is late, the
    whole interface was frozen - it says so in her console, with the code the loop was stuck in."""
    import sys
    import traceback
    while True:
        time.sleep(1.0)
        ev = threading.Event()
        t0 = time.time()
        try:
            loop.call_soon_threadsafe(ev.set)
        except RuntimeError:
            return                              # the loop is gone (shutting down)
        stuck = None
        if not ev.wait(0.6):
            fr = sys._current_frames().get(loop_tid)
            if fr is not None:
                st = [f"{os.path.basename(f.filename)}:{f.lineno} {f.name}" for f in traceback.extract_stack(fr)[-4:]]
                stuck = " ← ".join(reversed(st))
            ev.wait(120)
        late = time.time() - t0
        if late > 0.6:
            _log("lag", f"the interface's server was frozen for {late:.1f} s" + (f" - stuck in: {stuck}" if stuck else ""))


def register(app):
    """Adds /api/mascot/* to the FastAPI app."""
    import asyncio
    from fastapi import Request
    from fastapi.responses import JSONResponse
    from starlette.concurrency import run_in_threadpool

    try:
        @app.on_event("startup")
        async def _mascot_watch():
            threading.Thread(target=_watch_loop, args=(asyncio.get_running_loop(), threading.get_ident()),
                             daemon=True, name="mascot-freeze-watch").start()
    except Exception:  # noqa: BLE001 (an app with a lifespan instead of startup events: no detector)
        pass

    @app.get("/api/mascot/config")
    def mascot_get():
        return load()

    @app.post("/api/mascot/config")
    async def mascot_set(request: Request):
        b = await request.json() or {}
        old = load()
        new = await run_in_threadpool(save, b)
        if (new.get("cpu_limit") != old.get("cpu_limit") or new.get("builtin_model") != old.get("builtin_model")) and _srv.get("proc"):
            await run_in_threadpool(stop_server, "settings changed - it starts again with them on her next line")
        return new

    @app.get("/api/mascot/status")
    async def mascot_status():
        return await run_in_threadpool(status)

    @app.get("/api/mascot/personality")
    def mascot_personality(level: str = "sfw"):
        text, custom = personality(level)
        return {"level": level, "text": text, "custom": custom, "default": default_personality("explicit" if level == "explicit" else "sfw")}

    @app.post("/api/mascot/personality")
    async def mascot_personality_set(request: Request):
        b = await request.json() or {}
        text, custom = set_personality(b.get("level"), "" if b.get("reset") else b.get("text"))
        return {"text": text, "custom": custom}

    @app.post("/api/mascot/reply")
    async def mascot_reply(request: Request):
        try:
            return await run_in_threadpool(reply, await request.json() or {})
        except MascotError as e:
            return JSONResponse({"error": str(e)}, status_code=409)

    @app.get("/api/mascot/log")
    def mascot_log(since: int = 0):
        cfg = load()
        p = _srv.get("proc")
        mem = mem_load(cfg["level"])
        st = bond_stage(mem["bond"])
        return {"entries": [e for e in _LOG if e["i"] > since][-300:], "last": _log_seq[0], "status": {
            "enabled": cfg["enabled"], "level": cfg["level"], "backend": cfg["backend"],
            "server": bool(p and p.poll() is None), "model": cfg.get("builtin_model") if cfg["backend"] == "builtin" else cfg.get("model"),
            "mood": _state.get("mood") or "", "busy": _state["busy"], "busy_for": round(time.time() - _state["since"], 1) if _state["busy"] else 0,
            "compiling": _compiling[_lv(cfg["level"])], "moments": len(mem["log"]), "bond": mem["bond"],
            "stage": st[1].split(".")[0], "next": st[2], "name": cfg.get("user_name") or "",
            "install": dict(_inst)}}

    @app.post("/api/mascot/log")
    async def mascot_log_add(request: Request):        # events from the page (triggers she skipped …)
        b = await request.json() or {}
        _log(str(b.get("kind") or "skip")[:10], str(b.get("msg") or "")[:300])
        return {"ok": True}

    @app.post("/api/mascot/hello")
    async def mascot_hello(request: Request):
        try:
            return await run_in_threadpool(hello, await request.json() or {})
        except MascotError as e:
            return JSONResponse({"error": str(e)}, status_code=503)

    @app.post("/api/mascot/open")
    async def mascot_open(request: Request):
        return await run_in_threadpool(open_talk, await request.json() or {})

    @app.get("/api/mascot/memory")
    def mascot_memory(level: str = "sfw"):
        d = mem_load(level)
        return {"summary": d["summary"], "core": d["core"], "moments": len(d["log"]), "compiled": d.get("compiled"),
                "distilled": d.get("distilled"), "compile_at": COMPILE_AT, "file": MEM_FILES[_lv(level)].name,
                "summary_max": SUMMARY_MAX, "core_max": CORE_MAX, "bond": d["bond"],
                "stage": bond_stage(d["bond"])[0], "stage_name": bond_stage(d["bond"])[1].split(".")[0],
                "stages": len(BOND_STAGES), "next": bond_stage(d["bond"])[2]}

    @app.post("/api/mascot/memory")
    async def mascot_memory_set(request: Request):
        b = await request.json() or {}
        if b.get("forget"):
            mem_forget(b.get("level"))
        elif "summary" in b or "core" in b:
            d = mem_load(b.get("level"))
            if "summary" in b:
                d["summary"] = _fit(str(b["summary"]), SUMMARY_MAX)
            if "core" in b:
                d["core"] = _fit(str(b["core"]), CORE_MAX)
            mem_save(b.get("level"), d)
        return mascot_memory(b.get("level") or "sfw")

    @app.post("/api/mascot/install")
    async def mascot_install(request: Request):
        body = await request.json()
        return install((body or {}).get("model") or "2b")

    # your own GGUF models: choose a file, check it (a real test load), add / remove it, update llama.cpp
    @app.post("/api/mascot/browse")
    async def mascot_browse(request: Request):
        b = await request.json() or {}
        try:
            return {"path": await run_in_threadpool(browse_file, b.get("title") or "Choose a GGUF file")}
        except MascotError as e:
            return JSONResponse({"error": str(e)}, status_code=409)

    @app.post("/api/mascot/model/check")
    async def mascot_model_check(request: Request):
        b = await request.json() or {}
        return check_model(b.get("path") or "", b.get("mmproj") or "", bool(b.get("gpu")))

    @app.get("/api/mascot/model/check")
    def mascot_model_check_state():
        return dict(_chk)

    @app.post("/api/mascot/model/add")
    async def mascot_model_add(request: Request):
        try:
            return add_model(await request.json() or {})
        except MascotError as e:
            return JSONResponse({"error": str(e)}, status_code=409)

    @app.post("/api/mascot/model/remove")
    async def mascot_model_remove(request: Request):
        return remove_model((await request.json() or {}).get("key") or "")

    @app.post("/api/mascot/llama/update")
    async def mascot_llama_update():
        return await run_in_threadpool(update_llama)

    @app.post("/api/mascot/quip")
    async def mascot_quip(request: Request):
        body = await request.json()
        try:
            return await run_in_threadpool(quip, body or {})
        except MascotError as e:
            return JSONResponse({"error": str(e)}, status_code=503)
