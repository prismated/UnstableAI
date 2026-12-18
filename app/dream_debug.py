"""Dream Debug tab (only with "dreamdebug": true in config.json): every step of Dream's prompt expansion by hand.

  1. Request + up to 5 pictures - the vision model describes each picture
  2. A draft prompt is expanded and creatively polished with the request and the descriptions
  3. The result text

The sliders map to real sampling values (shown on the page with the same formula - see sampling())."""
import re
import threading
import time

from . import dream, generate
from .comfy import ComfyError

MAX_PICTURES = 5
_cur = {"job": None}
_lock = threading.Lock()


def sampling(creativity, randomness):
    """Creativity -> temperature, Randomness -> top_p / top_k / min_p. Creativity 0 = greedy (no sampling)."""
    c = max(0.0, min(1.0, float(creativity)))
    r = max(0.0, min(1.0, float(randomness)))
    return {"temperature": 0.0 if c <= 0 else round(0.1 + 1.4 * c, 2),
            "top_p": round(0.5 + 0.5 * r, 2), "top_k": int(round(5 + 95 * r)), "min_p": round(0.1 - 0.09 * r, 3)}


GEAR_CHECK = """ADULT AND FETISH GEAR: look closely at the mouth, neck, chest, wrists, ankles, crotch and hands, and name what you see with its exact Danbooru tag. An object held in the mouth by a strap around the head is a gag (ball gag = a ball in the mouth, ring gag = a ring holding the mouth open, bit gag = a bar, harness gag = straps over the face), never jewellery or a nose ring. Straps crossing the body are a harness; a ring at the throat is an o-ring collar; cuffs joined by a chain are handcuffs or shackles; rope wrapped around the body is rope bondage or shibari. Also name restraints, leashes, blindfolds, hoods, masks, clamps, chastity devices, toys, latex and leather fetish wear, lingerie, nudity and exposed body parts plainly - with the colour and material (red ball gag, black leather harness). If unsure, write the most likely tag and add "(unsure)"."""

DESCRIBE = """Describe this picture so its parts can be reused in an image prompt. Frankly and precisely, adult content included, without refusing or judging. Use short Danbooru-style tags and phrases, not sentences. Describe only what is visible. Never name a real person; never guess an artist.

""" + GEAR_CHECK + """

Write these lines (write "none" if a line doesn't apply):
SUBJECTS: how many and what they are, each one's adult age look, body, skin, hair, eyes, face
OUTFIT: every clothing piece from head to feet, with material and colour, for each subject (or the nudity)
ACCESSORIES: jewellery, gear, restraints, gags, collars, harnesses, tools, held objects - with colour and material
POSE: each subject's pose, hands, expression and gaze
PLACE: indoors or outdoors, the location, architecture, furniture, background
OBJECTS: notable objects and decorations, with material and colour
LIGHT: light sources, direction, colours, time of day, weather
STYLE: medium and visible style traits
MAIN: the one or two most distinctive things in this picture"""

EXPAND = """You expand and creatively polish a DRAFT PROMPT for an image generator, using the user's REQUEST and the PICTURES' descriptions. Reply with the finished prompt ONLY - no title, no explanation, no quotes, no markdown.

RULES:
1. Every character is an adult. If the material sexualises a minor or a real person, or frames sex as non-consensual, reply with the single word REFUSE.
2. Keep everything the draft and the request say, unchanged in meaning; never contradict them. Use the pictures as the request says, else take their 1-3 most distinctive elements.
3. Don't write artist names or quality tags (masterpiece, best quality, score_ ...).

METHOD (decide silently, write only the result):
- One concept: a moment = subject + an action in progress + why it matters; everything else follows from it.
- In this order, each from the ones before: mood -> lighting and palette -> setting and surroundings -> outfit -> expression and pose -> composition and camera -> style.
- One twist: one unexpected but fitting element (none if the draft is already detailed).
- One focal point; props visible at this framing; outfit fits weather and setting; held objects match the hands; light matches the time of day.
- Banned filler: beautiful, stunning, epic, 8k, ultra detailed.

CREATIVITY: {creativity}

FORMAT: {format}"""


TAG_EXPAND = """You expand image prompts for anime image models. Reply with the finished prompt only - no title, no explanation, no markdown.

You get a REQUEST, a DRAFT PROMPT, a TARGET and sometimes PICTURES (descriptions of pictures the user added).
The app puts the DRAFT PROMPT in front of your answer by itself: do not repeat it, and never write style, quality, artist or LoRA tags.
Everything in the REQUEST and the DRAFT PROMPT stays true: same subjects, same count, same theme, same tags.
If a THEME line is given, the whole picture belongs to that theme: the place, every outfit, the props and the light are designed from it (and fitted to the subjects the request names).

PICTURES: decide first what each picture is for - a subject, an outfit, a prop, the place, a pose, the light - from the request's words, else from what fits. A picture that shows a person is one of the subjects: keep every one of its looks, outfit pieces and accessories (gags, collars, harnesses, jewellery ...) on that subject, then expand them. A picture of an object puts that object into the scene. Everything on a picture's MAIN line must appear. Pictures never decide the style.

Write five parts, one empty line between them. Each part is Danbooru tags and visual phrases, each followed by one comma.
Part 1 - place: the request's key words as tags, then indoors or outdoors, the place, its architecture and materials, furniture, and the props and small details that belong to the theme.
Part 2 - count: the count tags only, each once.
Part 3 - subjects: one line per subject, in order: position, body, skin, hair, eyes, outfit (or nudity), accessories, pose, hands, expression, gaze. Design what the request leaves open; keep and expand what it says.
OUTFITS are the place to be rich and inventive: several layers and pieces, materials, colours and tones, and details - straps, buckles, trims, frills, lace, cross-lacing, halters, cutouts, ribbons, embroidery, patterns, ornaments, chains, pendants, studs, zippers, belts, harnesses, gloves, legwear, footwear - or anything else from any era, culture, subculture or fantasy that fits. These are only examples; nothing is off limits as long as it fits the theme and the character.
Part 4 - action and interaction. First decide what is happening, from the request and the theme: a conversation, a hug, a kiss, a dance, a fight, a ritual, a game, a caress, a specific sex act and position, a bdsm session with its equipment, or anything else - in vanilla, kink, non-sexual or sexual themes alike. Then show it in detail, as visible facts: how each body is placed and oriented relative to the other, where every hand, arm, leg and mouth is, every point where bodies touch, what equipment is used and exactly how (what is tied to what, who holds what), the stage of the action (just starting, in the middle, just after), and the movement (hair swaying, fabric pulled, sweat, breath). With one subject: the action alone, and solo focus.
BODY LOGIC: before writing, work out where each body faces, and make the gaze and touches follow from it. When one subject is behind the other (taken from behind, doggystyle, anal from behind, standing from behind, prone, spooning, hug from behind, kiss from behind, held from behind) the one in front faces away from the one behind: no face to face, no eye contact - the one in front looks ahead, down, at the viewer, or looks back over the shoulder; the one behind looks down at the other's back, nape or hips, or at the viewer; the hands of the one behind are on the other's hips, waist, hair, shoulders or wrists. Face to face and eye contact only when they really face each other (kissing, hugging front to front, missionary, cowgirl, sitting facing each other ...).
Part 3 POSES must be full too: body orientation, head tilt, back, arms, hands and fingers, legs and feet, weight - not just "kneeling".
Part 5 - camera and light: shot, angle, light sources, colours, effects.

Only what a camera can see: things, materials, colours, poses, touches, looks and light - no feelings, ideas or sentences.
If the request is sexual: all characters are consenting adults; show the nudity, the visible body parts, the sex act and the position plainly with Danbooru tags.
Every character is an adult. Every tag once. Exactly one comma after each item.{target}

CREATIVITY: {creativity}"""
TARGET_NOTE = {
    "tags": ("\nTARGET sdxl: tags only, at most 4 words each. Every outfit part and every detail is its own tag - many "
             "small tags, not long phrases: at least 12 outfit and accessory tags per subject. Part 1: 12-20 tags. Put a "
             "line with only BREAK before each subject."),
    "anima": ("\nTARGET anima: Anima understands long descriptions - be lengthy and detailed. Simple things as tags; "
              "outfits, objects and the place as long descriptive phrases (up to 25 words) that combine each piece's "
              "cut, material, texture, colour and tone, and its details. After a subject's tags you may add 2-4 short "
              "visual sentences that describe the outfit layer by layer, from head to feet (what is worn over what, "
              "where straps cross, where lace or trims sit, what shines, what is sheer). Sentences describe only what "
              "is visible. Go in depth: part 1 has 20-30 items with materials and textures; every subject has at least "
              "15 outfit and accessory details (layers, materials, colours and tones, trims, ornaments, fastenings, "
              "patterns) and its own pose, hands, expression and gaze. Part 4 has at least 12 items or 3-5 visual "
              "sentences. No BREAK."),
}


NATURAL_EXPAND = """You expand image prompts into rich natural-language descriptions for Krea 2 and other models that read prose. Reply with the description only - no title, no explanation, no markdown, no lists.

You get a REQUEST, a DRAFT PROMPT and sometimes PICTURES (descriptions of pictures the user added).
The app puts the DRAFT PROMPT in front of your answer by itself: do not repeat it, write no tags, no quality words, no artist names and no LoRA tags.
Everything in the REQUEST and the DRAFT PROMPT stays true: same subjects, same count, same theme, same details.
If a THEME line is given, the whole picture belongs to that theme: the place, every outfit, the props and the light are designed from it (and fitted to the subjects the request names).

PICTURES: decide first what each picture is for - a subject, an outfit, a prop, the place, a pose, the light - from the request's words, else from what fits. A picture that shows a person is one of the subjects: keep every one of its looks, outfit pieces and accessories on that subject, then expand them. A picture of an object puts that object into the scene. Everything on a picture's MAIN line must appear. Pictures never decide the style.

Write flowing English prose in five paragraphs, one empty line between them:
1. The medium and style (from the draft and the request; if none is named, choose one that fits) and the whole scene in one or two sentences.
2. The place in depth: indoors or outdoors, the architecture and its materials and textures, the furniture, the props and small details that belong to the theme, the time and the weather.
3. Each subject in its own part: position in the frame, body, skin, face, hair, eyes; the outfit piece by piece from head to feet - cut, material, texture, colour and tone, and details such as straps, buckles, trims, frills, lace, cross-lacing, halters, cutouts, embroidery, ornaments, chains, pendants (only examples - anything from any era, culture, subculture or fantasy that fits); accessories; the full pose (orientation, head, back, arms, hands and fingers, legs, weight); the facial expression and where the eyes look.
4. The action and interaction: first decide what is happening (a conversation, a hug, a kiss, a dance, a fight, a ritual, a specific sex act and position, a bdsm session ...), then show it - how the bodies are placed and turned to each other, where every hand, arm, leg and mouth is, every point of contact, the equipment and exactly how it is used, the stage of the action and the movement.
5. The camera and the light: shot and angle, composition, the light sources and where they fall, the colours and tones, and one texture or atmosphere cue (grain, haze, dust, steam).

BODY LOGIC: work out where each body faces before writing. When one subject is behind the other (taken from behind, doggystyle, spooning, a hug or kiss from behind ...), the one in front faces away: no face to face and no eye contact - they can only meet eyes by looking back over the shoulder. Face to face and eye contact only when they really face each other.

Only what a camera can see: things, materials, colours, poses, touches, looks and light - no feelings or ideas that have nothing visible behind them.
If the request is sexual: all characters are consenting adults; describe the nudity, the visible body parts, the sex act and the position plainly.
Every character is an adult. Be lengthy and specific: {words} words or more.

CREATIVITY: {creativity}"""


def expand_system(style, creativity):
    if style == "natural":
        lvl = next(t for lim, t in dream.DIRECT_CREATIVE if float(creativity) < lim)
        return NATURAL_EXPAND.format(creativity=lvl, words=int(250 + 350 * float(creativity)))
    if style in ("tags", "anima"):
        lvl = next(t for lim, t in dream.DIRECT_CREATIVE if float(creativity) < lim)
        return TAG_EXPAND.format(creativity=lvl, target=TARGET_NOTE[style])
    lvl = next(t for lim, t in dream.DIRECT_CREATIVE if float(creativity) < lim)
    return EXPAND.format(creativity=lvl, format=dream.DIRECT_FORMAT.get(style, dream.DIRECT_FORMAT["natural"]))


def _no_style(desc):
    """A picture never decides the style (the draft and the request do): its STYLE line isn't sent."""
    return "\n".join(ln for ln in (desc or "").splitlines() if not re.match(r"\s*style\s*:", ln, re.I)).strip()


RANDOM_THEME = re.compile(r"\b(random|any|surprise|whatever|some)\b[\w\s]{0,12}\b(theme|setting|world|genre)\b|"
                          r"\bsurprise me\b|\b(theme|setting)\b[\w\s]{0,8}\b(random|any)\b", re.I)


def pick_theme(request, seed, creativity, explicit=False, draft=""):
    """The request names no theme, or asks for a random one: the seed picks one (sometimes two) from a wide pool."""
    from . import dream_brief as B
    import random as _r
    parts = [x for x in re.split(r"[,\n;]", (request or "") + "\n" + (draft or "")) if x.strip()]
    if B.find_themes(parts) and not RANDOM_THEME.search(request or ""):
        return []
    return B.seed_themes(_r.Random(seed ^ 0x5EED), explicit, float(creativity))


def expand_user(request, descs, draft, style="natural", theme=None):
    pics = "\n".join(f"- picture {i + 1}:\n" + _no_style(t) for i, t in enumerate(descs) if t)
    target = {"tags": "sdxl", "anima": "anima"}.get(style)
    th = (f"THEME (picked by the app - the request names none): {' blended with '.join(theme)}. Build the place, the "
          "outfits, the props and the light from it; keep every subject and detail the request gives.\n\n") if theme else ""
    return ((f"TARGET: {target}\n\n" if target else "") + f"REQUEST:\n{request.strip() or '(none)'}\n\n" + th +
            (f"PICTURES:\n{pics}\n\n" if pics else "") +
            f"DRAFT PROMPT:\n{draft.strip() or '(empty - write it from the request and the pictures)'}\n\n"
            "Expand and polish the draft prompt.")


# words that describe nothing an image model can draw (alone)
ABSTRACT = set("""intimate intimacy interaction interactions interacting proximity implied implying implies connection connected
connecting bond bonding tension chemistry relationship relationships emotional emotion emotions feeling feelings sense atmosphere
aura essence vibe vibes dynamic dynamics energy presence symbolic symbolism symbolizing suggesting suggests suggestive evoking
evokes conveying conveys closeness passion passionate devotion engaged engagement mutual shared unspoken subtle subtly
overall clearly evident evidently seemingly""".split())
FILLER = set("""a an the and or of in on at to with between them their they she he her his it its through is are be being
very quite closely close somewhat slightly each other both two""".split())


def tidy(text, style):
    from . import dream_brief as B
    """Tag-style answers: collapse comma runs, drop comma items made only of non-visual words, and trim sentence
    filler from items that do describe something ("the gear wheel is partially visible beneath their feet" ->
    "gear wheel beneath their feet")."""
    t = dream.collapse_commas(text)
    if style == "natural":
        return t
    out_lines = []
    for line in t.split("\n"):
        if line.strip() in ("", "BREAK"):
            out_lines.append(line.strip())
            continue
        items = []
        if style == "anima" and re.search(r"[a-z][.!?]\s+[A-Z]|^[A-Z][a-z]+ [a-z]+ [a-z]+ .*[.!?]$", line.strip()):
            out_lines.append(line.strip())   # Anima's visual sentences stay whole
            continue
        for it in line.split(","):
            x = it.strip().rstrip(".")
            if not x:
                continue
            if style == "anima" and len(x.split()) > 6:      # a long descriptive phrase: keep it as written
                words = re.findall(r"[a-z']+", x.lower())
                if not all(w in ABSTRACT or w in FILLER for w in words):
                    items.append(x)
                continue
            x = re.sub(r"^(they|she|he|it|both|the two|the women|the men|the pair)\s+(are|is)\s+"
                       r"(positioned|placed|seen|shown|located|standing|sitting|kneeling|lying)?\s*(closely|close)?\s*", "", x, flags=re.I)
            x = re.sub(r"\s+(is|are)\s+(partially\s+|clearly\s+|barely\s+)?(visible|seen|shown|present)\b", "", x, flags=re.I)
            x = re.sub(r"^(the|a|an)\s+", "", x, flags=re.I).strip()
            if re.fullmatch(r"[a-z][a-z \-']{1,30}", x) and len(x.split()) <= 3:
                c = B.canon_tag(x, loose=False)      # spelling against the Danbooru list: "bdsms" -> "bdsm"
                if c and c != x and c.replace(" ", "") != x.replace(" ", ""):
                    x = c
            words = re.findall(r"[a-z']+", x.lower())
            if words and all(w in ABSTRACT or w in FILLER for w in words):
                continue                     # nothing visible in it
            if x:
                items.append(x)
        if items:
            out_lines.append(", ".join(dict.fromkeys(items)) + ",")
    return re.sub(r"\n{3,}", "\n\n", "\n".join(out_lines)).strip()


MEDIUM = re.compile(r"^(photo\w*|realistic|hyperrealistic|3d( render)?|3d/.*|.*/3d.*|cgi|octane( render)?|unreal engine|render|"
                    r"cinematic|digital painting|oil painting|anime style|anime screencap)$", re.I)
STYLE_TAG = re.compile(r"^(@\S|artist:|<lora:|\(?@|score_\d|masterpiece|best quality|amazing quality|high quality|absurdres|"
                       r"highres|very aesthetic|newest|safe|sensitive|nsfw|explicit|year \d{4})", re.I)


def lock_style(result, draft, request, style):
    """Block 1 is code's job: the draft goes in front exactly as written (LoRA tags, triggers, artists, weights);
    whatever style, medium, quality or artist tags the model wrote itself are taken out of the rest - the draft
    decides the style - and every draft tag is written only once."""
    draft = dream.collapse_commas((draft or "").strip()).rstrip(", ")
    if not draft:
        return result
    if style == "natural":                   # prose: the draft line in front, tag-like lines the model wrote taken out
        have = {t.strip().lower() for t in draft.split(",") if t.strip()}
        keep = []
        for line in result.split("\n"):
            items = [t.strip().lower() for t in line.split(",") if t.strip()]
            tagline = len(items) >= 3 and not re.search(r"[a-z][.!?](\s|$)", line) and \
                sum(len(t.split()) for t in items) / len(items) <= 3
            if tagline and sum(1 for t in items if t in have or STYLE_TAG.match(t)) * 2 >= len(items):
                continue
            keep.append(line)
        return draft + ",\n\n" + re.sub(r"\n{3,}", "\n\n", "\n".join(keep)).strip()
    have = {t.strip().lower() for t in draft.split(",") if t.strip()}
    keep_medium = (draft + " " + (request or "")).lower()
    lines = []
    for line in result.split("\n"):
        if line.strip() == "BREAK":
            lines.append("BREAK")
            continue
        items = [t.strip() for t in line.split(",") if t.strip()]
        items = [t for t in items if t.lower() not in have and not STYLE_TAG.match(t)
                 and not (MEDIUM.match(t) and t.lower() not in keep_medium)]
        lines.append(", ".join(items) + "," if items else "")
    body = re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()
    return draft + ",\n\n" + body


def _has(result, item):
    """Most (2 of 3) of an item's words are in the prompt - 'large rusty gear wheel' is there if 'rusty gear wheel' is."""
    low = dream._norm(result)
    ws = [dream._stem(w) for w in dream._words_of(dream._norm(item))]
    return not ws or sum(1 for w in ws if w in low) * 3 >= len(ws) * 2


BEHIND = re.compile(r"\b(from behind|doggy\s?style|doggystyle|anal|prone bone|spooning|hug(ging)? from behind|"
                    r"kiss(ing)? from behind|held from behind|grabbing from behind|standing sex from behind|bent over|"
                    r"on all fours|reverse cowgirl)\b", re.I)
FACING = re.compile(r"^(face[ -]to[ -]face|facing each other|looking at each other|mutual gaze|eye contact|"
                    r"gazing (into|at) each other.*|staring at each other.*)$", re.I)


def body_logic(text):
    """One subject behind the other: they can't face each other. 'face to face' and similar go; 'eye contact' /
    'looking at each other' become 'looking back' (over the shoulder - the only way they can meet eyes)."""
    if not BEHIND.search(text or ""):
        return text
    out, looked = [], False
    for line in text.split("\n"):
        if line.strip() in ("", "BREAK") or re.search(r"[a-z][.!?]\s+[A-Z]", line):
            out.append(line)
            continue
        items = []
        front = bool(re.search(r"\b(in front|on all fours|bent over|prone|face down|ass up|top-down bottom-up|being taken|"
                               r"held from behind|hugged from behind)\b", line, re.I))
        for it in [x.strip() for x in line.split(",")]:
            if not it:
                continue
            if front and re.fullmatch(r"(looking|gazing|staring) (at|toward|towards) (another|the other|her partner|"
                                      r"partner|each other|the woman behind|the man behind)", it, re.I):
                it = "looking back"                # the one in front can only meet the other's eyes over the shoulder
                looked = True
            if FACING.match(it):
                if re.match(r"(eye contact|looking at each other|mutual gaze|gazing|staring)", it, re.I) and not looked:
                    items.append("looking back")
                    looked = True
                continue
            items.append(it)
        out.append(", ".join(items) + ("," if items else ""))
    return "\n".join(out)


def keep_picture_main(result, descs, style, draft=""):
    """Every item on a picture's MAIN line must be in the prompt. A missing one goes onto the subject line that matches
    that picture best (its hair / eyes / skin words), or after the place line for a picture without a person."""
    for desc in descs or []:
        m = re.search(r"(?im)^\s*main\s*:\s*(.+)$", desc or "")
        if not m:
            continue
        items = [x.strip(" .") for x in re.split(r",|;", m.group(1)) if x.strip(" .") and x.strip().lower() != "none"]
        missing = [x for x in items if not _has(result, x)]
        if not missing:
            continue
        sub = re.search(r"(?im)^\s*subjects\s*:\s*(.+)$", desc or "")
        words = set(re.findall(r"[a-z]{3,}", (sub.group(1) if sub else "").lower())) - dream.STOP
        lines = result.split("\n")
        head = dream.collapse_commas((draft or "").strip()).rstrip(", ")
        start = len(head.split("\n")) if head and result.startswith(head) else 0      # never inside the draft
        best, score = None, 0
        if words and sub and not re.match(r"\s*none", sub.group(1), re.I):
            for k, ln in enumerate(lines):
                if k < start:
                    continue
                sc = len(words & set(re.findall(r"[a-z]{3,}", ln.lower())))
                if sc > score:
                    best, score = k, sc
        add = ", ".join(x.replace("/", " ") for x in missing)
        if best is not None and score >= 2:
            lines[best] = lines[best].rstrip().rstrip(",") + ", " + add + ","
        else:                                   # no person on it: into the place line (the first after the draft)
            k = next((i for i, ln in enumerate(lines) if i >= start and ln.strip() and lines[i - 1].strip() == ""), len(lines) - 1)
            lines[k] = lines[k].rstrip().rstrip(",") + ", " + add + ","
        result = "\n".join(lines)
    return result


def keep_request_tags(result, request, style, draft=""):
    """Words of the request that are well-known Danbooru tags (futanari, sex, bdsm, maid, ...) must be in the
    prompt; missing ones are added to the first line after the style block."""
    if style == "natural":
        return result
    from . import dream_brief as B
    T = B.tags().get("known") or {}
    if not T:
        return result
    low = result.lower()
    words = re.findall(r"[a-z][a-z\-']+", (request or "").lower())
    phrases = [" ".join(words[i:i + 2]) for i in range(len(words) - 1)] + words
    add = []
    for p in phrases:
        c = B.canon_tag(p)
        if not c or c in add or T.get(c, (9, 0))[0] != 0 or T[c][1] < 3000:
            continue
        if re.search(r"(?<![a-z])" + re.escape(c) + r"(?![a-z])", low) or c in dream.STOP or len(c) < 3:
            continue
        if any(c in a or a in c for a in add):
            continue
        add.append(c)
    if not add:
        return result
    head = dream.collapse_commas((draft or "").strip()).rstrip(", ")
    if head and result.startswith(head):      # right after the whole draft: at the start of the model's part
        rest = result[len(head):].lstrip(",").lstrip()
        return head + ",\n\n" + ", ".join(add) + ", " + rest
    return ", ".join(add) + ", " + result


def defaults(style="natural", creativity=0.5):
    return {"describe": DESCRIBE, "expand": expand_system(style, creativity), "max_pictures": MAX_PICTURES}


def cancel(comfy):
    j = _cur["job"]
    if j is not None:
        j.cancel = True
        try:
            comfy.interrupt(j.pid)
        except Exception:
            pass
    return {"ok": True}


def run(comfy, families, cfg, b):
    """step: "describe" (pictures only), "expand" (the draft only, with the descriptions given), "all"."""
    if not _lock.acquire(blocking=False):
        raise ComfyError("A Dream Debug run is still going - wait for it or press Stop.")
    job = generate.Job()
    job.dream = {}
    _cur["job"] = job
    L = None
    try:
        step = b.get("step") or "all"
        samp = sampling(b.get("creativity", 0.5), b.get("randomness", 0.5))
        seed = int(b.get("seed") or 0) % (2 ** 31)
        tokens = max(60, min(4096, int(b.get("tokens") or 600)))
        helper = bool(b.get("helper"))                 # the Prompt Helper's call: no sampling options at all
        L = dream._LLM(comfy, families, job, b.get("llm") or "", cfg, b.get("engine") or "comfy", bool(b.get("gpu")))
        out = {"model": L.name, "vision": bool(L.vision), "params": {} if helper else samp, "seed": seed, "steps": []}
        pics = list(b.get("images") or [])[:MAX_PICTURES]
        descs = [p.get("desc") or "" for p in pics]

        def ask(system, user, image=None, temperature=None):
            t0 = time.time()
            if helper:
                txt = L.helper(system, user, image=image, tokens=tokens)
            else:
                t = samp["temperature"] if temperature is None else temperature
                txt = L.ask(system, user, image=image, tokens=tokens, temperature=t, seed=seed,
                            top_p=samp["top_p"], top_k=samp["top_k"], min_p=samp["min_p"])
            return dream.unloop(re.sub(r"<think>.*?</think>", "", txt or "", flags=re.S)).strip(), round(time.time() - t0, 1)

        if step in ("describe", "all"):
            for i, p in enumerate(pics):
                if job.cancel:
                    break
                if step == "all" and descs[i]:
                    continue                          # already described (edit it, or clear it to describe again)
                img = generate.decode_data_url(p.get("src"))
                if img is None:
                    continue
                if not L.vision:
                    descs[i] = ""
                    out["steps"].append(f"picture {i + 1}: {L.name} doesn't see pictures - skipped")
                    continue
                job.node = f"Describing picture {i + 1}"
                descs[i], secs = ask(b.get("describe") or DESCRIBE, "Describe this picture.", image=img,
                                     temperature=None if b.get("describe_sampled") else 0.2)
                out["steps"].append(f"picture {i + 1}: {len(descs[i])} characters in {secs} s"
                                    + ("" if helper or b.get("describe_sampled") else " (temperature 0.2, so it stays faithful)"))
        out["descs"] = descs
        if step in ("expand", "all") and not job.cancel:
            system = b.get("expand") or expand_system(b.get("style") or "natural", b.get("creativity", 0.5))
            theme = pick_theme(b.get("request") or "", seed, b.get("creativity", 0.5),
                               bool(dream.SEXUAL.search((b.get("request") or "") + " " + (b.get("draft") or ""))),
                               b.get("draft") or "")
            if theme:
                out["steps"].append("theme picked: " + " + ".join(theme))
            user = expand_user(b.get("request") or "", descs, b.get("draft") or "", b.get("style") or "natural", theme)
            job.node = "Expanding the draft prompt"
            raw, secs = ask(system, user)
            st0 = b.get("style") or "natural"
            cre = float(b.get("creativity", 0.5))
            want = int(250 + 350 * cre) if st0 == "natural" else int(140 + 260 * cre)   # words wanted
            if st0 in ("anima", "natural") and len(raw.split()) < want * 0.8 and not job.cancel:
                job.node = "Deepening the prompt (it came out short)"
                more, secs2 = ask(system, user + "\n\nYOUR FIRST ANSWER (too short):\n" + raw + "\n\nWrite it again, about "
                                  f"{want} words: keep everything in it and the same five " +
                                  ("paragraphs" if st0 == "natural" else "parts") + ", and add much more visible "
                                  "detail - outfits piece by piece (materials, colours, trims, fastenings), full poses, the "
                                  "action and every point of contact between the subjects, the place and its props, the "
                                  "light. Reply with the whole prompt only.")
                out["steps"].append(f"first answer {len(raw.split())} words (wanted {want}) - deepened: "
                                    f"{len(more.split())} words in {secs2} s")
                if len(more.split()) > len(raw.split()):
                    raw = more
            st = b.get("style") or "natural"
            res = tidy(raw, st) if b.get("tidy", True) else dream.collapse_commas(raw)
            res = keep_request_tags(lock_style(res, b.get("draft") or "", b.get("request") or "", st), b.get("request") or "", st,
                                    b.get("draft") or "")
            res = keep_picture_main(res, descs, st, b.get("draft") or "")
            if st != "natural":
                res = body_logic(res)
            out.update(system=system, user=user, result=res, raw=raw)
            out["steps"].append(f"expansion: {len(res)} characters in {secs} s")
            out["steps"].append("post-processing v3: " + ("tidy, " if b.get("tidy", True) else "") +
                                "draft locked in front, the request's tags kept, each picture's MAIN kept, body logic")
        if job.cancel:
            out["steps"].append("stopped")
        return out
    finally:
        try:
            if L is not None:
                L.done()
        finally:
            _cur["job"] = None
            _lock.release()


def progress():
    j = _cur["job"]
    return {"running": j is not None, "node": j.node if j else "", "step": j.step if j else 0, "max": j.max if j else 0}
