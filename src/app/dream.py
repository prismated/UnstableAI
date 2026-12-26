"""Dream Machine: a language model turns your request (and, if you give some, your input pictures) into a prompt
written the way the chosen model family reads best, then the picture is generated and saved to the outputs folder.

Steps per run (one queued run can make several pictures - each gets its own prompt):
  1. the input pictures are described by the language model (once; the page keeps the descriptions)
  2. per picture: the prompt is written from the request - everything it says goes in, everything it doesn't say
     the model decides (Creativity sets how boldly) - then one check that it is all there and makes sense
  3. your own words still missing are added as tags; explicit requests get what they ask to see; your artist and
     quality tags go at the very start
  4. the picture is generated (LoRAs, size, CFG ... from the tab) and saved
"""
import base64
import io
import json
import os
import random
import re

from PIL import Image

from . import generate, llm, workflows
from .comfy import ComfyError

STYLES = ("tags", "anima", "natural")

DESCRIBE = ("Describe this picture for someone who will paint a new picture inspired by it. Cover: the kind of image "
            "(photo, anime illustration, painting, 3D render ...), every subject (for each person or character: "
            "female / male / creature, age group, hair, eyes, body, clothing, pose, expression), the setting and "
            "background, colours and colour palette, lighting, camera angle and framing, and the art style or "
            "medium (line work, shading, brush, film look). Plain factual sentences, one paragraph, no opinions.")

FORMATS = {
    "tags": ("FORMAT: Danbooru tags for an SDXL / Illustrious model - lowercase, comma-separated, spaces instead of "
             "underscores, the subject count first (1girl, 2girls, 1boy, solo, no humans ...), then the most important "
             "tags; about 25-40 tags, no sentences. Two or more characters: shared tags first, then each character's "
             "own tags in its own block, with a line containing only BREAK between the blocks."),
    "anima": ("FORMAT for Anima (it reads tags and short simple sentences): first a line of Danbooru tags - the subject "
              "count first (1girl, 2girls, 1boy ...), lowercase, spaces instead of underscores - then a new line with 2-5 "
              "short, simple sentences saying who is where and what they do."),
    "natural": ("FORMAT: one flowing paragraph of natural language, 60-140 words, only concrete visual details."),
}

QUALITY = re.compile(r"^(score_\d+(_up)?|masterpiece|best quality|high quality|amazing quality|great quality|good quality|"
                     r"very aesthetic|aesthetic|absurdres|highres|high res|ultra detailed|very detailed|newest|"
                     r"cinematic|realistic|photorealistic|hyperrealistic|8k|4k|uhd|hdr|sharp focus|year \d{4}|normal quality|"
                     r"safe|sensitive|nsfw|explicit)$", re.I)


def default_style(fam_key, fam):
    if fam_key == "anima":
        return "anima"
    if (fam.get("features") or {}).get("clip_skip") or fam.get("arch") in ("sdxl", "sd15") or fam_key in ("sdxl", "illustrious", "sdxl_vpred", "sd15"):
        return "tags"
    return "natural"


def split_tags(request, style):
    """(quality tags, artist tags, the rest of the request) - the tags you typed go at the very start of the prompt.
    Artists: SDXL / Illustrious 'artist:name' or a part starting with 'by name'; Anima '@name'."""
    quality, artists, rest = [], [], []
    for seg in re.split(r"[,\n]", request or ""):
        t = seg.strip()
        if not t:
            continue
        low = t.lower()
        if QUALITY.match(low):
            quality.append(low)
        elif style == "tags" and (low.startswith("artist:") or re.match(r"^by\s+\S", low)):
            artists.append(t)
        elif style == "anima" and t.startswith("@"):
            artists.append(t)
        else:
            rest.append(t)
    dedup = lambda xs: list(dict.fromkeys(xs))
    return dedup(quality), dedup(artists), ", ".join(rest)


def _drop_exceptions(body, exceptions, style):
    """Tags that are exactly one of your exceptions are taken out (the model was told, but small ones forget)."""
    bad = {x.strip().lower() for x in re.split(r"[,\n;]", exceptions or "") if x.strip()}
    if not bad or style == "natural":
        return body
    blocks = re.split(r"(\nBREAK\n)", body)
    return "".join(b if b == "\nBREAK\n" else ", ".join(t for t in (x.strip() for x in b.split(",")) if t and t.lower() not in bad)
                   for b in blocks)


def _restart_cut(text):
    """A model that doesn't stop writes its whole answer again (and again) until the token limit. The answer is cut
    where it starts over: the opening line or sentence comes back, a line of 5+ words is repeated word for word, or
    a labelled line (IDEA: / SETTING: / THEME: ...) begins a second round."""
    t = text or ""
    norm = lambda x: re.sub(r"[^a-z0-9]+", " ", x.lower()).strip()
    lines = t.split("\n")
    seen, first_label = set(), None
    for i, ln in enumerate(lines):
        n = norm(ln)
        lab = re.match(r"^\s*[-*]?\s*([A-Z][A-Z /]{1,24}):", ln)
        if lab:
            if first_label is None:
                first_label = lab.group(1)
            elif lab.group(1) == first_label:          # IDEA: ... SETTING: ... IDEA: ... -> a second round
                return "\n".join(lines[:i]).rstrip()
        if len(n.split()) >= 5 and n in seen:
            return "\n".join(lines[:i]).rstrip()
        if n:
            seen.add(n)
    # one paragraph: the first sentence (4+ words) coming back means the answer started over
    sents = re.split(r"(?<=[.!?])\s+", t.strip())
    if len(sents) > 2:
        first = norm(sents[0])
        if len(first.split()) >= 4:
            for j in range(1, len(sents)):
                if norm(sents[j]) == first or (j > 1 and norm(sents[j]).startswith(first)):
                    return " ".join(sents[:j]).rstrip()
    return t


def _item_cycle_cut(text):
    """A long loop of comma items at the end ("steam rising ..., mist swirling ..., heat haze ..., steam rising ...,
    mist swirling ..., heat haze ..."): a run of 3+ items that starts over is cut back to one copy - a half-written
    last copy goes too. Lists that merely share an item or two are left alone."""
    t = text or ""
    parts = re.split(r"(,)", t)
    items = [p for i, p in enumerate(parts) if i % 2 == 0]
    key = [re.sub(r"\W+", " ", x.lower()).strip() for x in items]
    L = len(key)
    if L < 6:
        return t
    last = key[-1]
    best = None
    for n in range(3, min(80, L // 2) + 1):
        # the trailing partial item may be a prefix of the one it repeats
        end = L - 1 if last and L - 1 - n >= 0 and key[L - 1 - n].startswith(last) and key[L - 1 - n] != last else L
        j = end - n - 1
        while j >= 0 and key[j] == key[j + n] and key[j]:
            j -= 1
        start = j + 1
        if end - start >= n + max(2, n // 2) and (best is None or start < best[0]):
            best = (start, n)
    if best is None:
        return t
    start, n = best
    keep = start + n                        # items[:keep] = everything before the loop + one copy
    out = ",".join(items[:keep]).rstrip(" ,")
    return out + ","


def unloop(text):
    """Cuts a repetition loop at the END of an answer ("... dark and moody moody moody moody", "soft light, soft light,
    soft light, soft li"), the way small models run on until the token limit. Only a run that goes on to the very end
    counts: one word at least 4 times in a row, a phrase of 2-12 words at least 3 times. Repeated words elsewhere
    ("very huge, very soft", "very very") are left alone."""
    text = _item_cycle_cut(_restart_cut(text))
    toks = re.findall(r"[^\s,;.!?]+|[\s,;.!?]+", text or "")
    words = [i for i, t in enumerate(toks) if not re.match(r"[\s,;.!?]", t)]
    key = [re.sub(r"\W", "", toks[i].lower()) for i in words]
    L, best = len(key), None
    if L > 2 and toks and words[-1] == len(toks) - 1:
        # the token limit cut the last word: "soft light, soft light, soft li" - compare it as the full word
        for n in range(1, 13):
            if L - 1 - n >= 0 and key[-1] and key[L - 1 - n].startswith(key[-1]) and key[L - 1 - n] != key[-1]:
                key[-1] = key[L - 1 - n]
                break
    for n in range(1, 13):
        if L < 3 * n:
            break
        j = L - n - 1                     # the tail where every word equals the one n words later is the loop
        while j >= 0 and key[j] == key[j + n]:
            j -= 1
        start = j + 1
        if L - start >= (4 if n == 1 else 3) * n and any(key[start:start + n]):
            if best is None or start < best[0]:
                best = (start, n)
    if best is None:
        return text
    start, n = best
    cut = words[start + n] if start + n < L else len(toks)
    out = "".join(toks[:cut]).rstrip(" ,;")
    if out and out[-1] not in ".!?" and re.search(r"[.!?]\s", out):
        out += "."                        # prose that looped to the end gets its full stop back
    return out


def collapse_commas(t):
    """',,,' / ', ,' / ',  ,' -> ', ' (and no comma right after a line start)."""
    t = re.sub(r"[ \t]*,(?:[ \t]*,)+", ",", t or "")
    t = re.sub(r"[ \t]+,", ",", t)
    t = re.sub(r",(?=\S)", ", ", t)
    return re.sub(r"(?m)^[ \t]*,[ \t]*", "", t)


def _clean_prompt(text, style):
    t = re.sub(r"<think>.*?</think>", "", text or "", flags=re.S).strip()
    t = collapse_commas(unloop(t))
    t = re.sub(r"^```[a-z]*\s*|\s*```$", "", t).strip()
    t = re.sub(r"^(here(?:'s| is)[^:\n]*:|prompt\s*:|final prompt\s*:|tags\s*:)\s*", "", t, flags=re.I).strip()
    if len(t) >= 2 and t[0] == t[-1] and t[0] in "\"'":
        t = t[1:-1].strip()
    if style == "tags":
        blocks = [b for b in re.split(r"\s*\bBREAK\b\s*", t) if b.strip()]
        out = []
        for b in blocks:
            tags = [x.strip().strip(".").replace("_", " ") for x in re.split(r"[,\n]", b)]
            tags = [x for x in tags if x and len(x) < 60 and not QUALITY.match(x.lower()) and not x.lower().startswith(("artist:", "by "))]
            out.append(", ".join(dict.fromkeys(tags)))
        return "\nBREAK\n".join(o for o in out if o)
    if style == "anima":                   # BREAK is an SDXL thing; Anima reads plain tags and sentences
        t = re.sub(r"\s*\bBREAK\b\s*", "\n", t)
        t = re.sub(r"(?<=[a-z])_(?=[a-z])", " ", t)
    lines = [ln for ln in t.splitlines() if ln.strip() and not re.match(r"^(note|explanation|i |this prompt)", ln.strip(), re.I)]
    return re.sub(r"\s+\n", "\n", "\n".join(lines)).strip()


def _assemble(quality, artists, body, style):
    head = ", ".join(quality + artists)
    if not head:
        return body
    if style == "tags":
        return head + ", " + body
    return head + ("\n" if style == "anima" else ". ") + body


# models ComfyUI can also show a picture to (TextGenerate's image input): Qwen3-VL, Qwen3.5, Gemma 3 (4B+) and Gemma 4
VISION = re.compile(r"qwen[\d._-]*vl|qwen[-_ ]?3[._]?5|qwen35|gemma[-_ ]?[34]|(^|[_\-.])vl([_\-.]|$)|llava|pixtral", re.I)


def sees_pictures(name):
    return bool(VISION.search(str(name).replace("\\", "/").split("/")[-1]))


def _names(comfy):
    names = list(comfy.options("CLIPLoader", "clip_name") or [])
    return names + [n for n in comfy.options("CLIPLoaderGGUF", "clip_name") or [] if n not in names]


def pick_auto(comfy, meta):
    """The language model Auto uses: from ComfyUI's text_encoders, best first (GGUFs only if ComfyUI-GGUF loads them)."""
    usable = [n for n in _names(comfy) if not n.lower().endswith(".gguf") or (meta.get(n) or {}).get("ok")]
    low = lambda n: n.lower().replace("\\", "/").split("/")[-1]
    for test in (lambda n: re.search(r"qwen3[-_]?vl[-_]?8b", n) and not n.endswith(".gguf"), lambda n: re.search(r"qwen[-_ ]?3[._]?5|qwen35", n),
                 lambda n: re.search(r"gemma[-_ ]?4", n) and not n.endswith(".gguf"), lambda n: re.search(r"qwen[\d._-]*vl", n),
                 lambda n: re.search(r"gemma[-_ ]?3", n), lambda n: sees_pictures(n)):
        hit = next((n for n in usable if test(low(n))), None)
        if hit:
            return hit
    return None


GEMMA_ONLY = True      # for now Dream (and Dream Debug) use only Gemma GGUF models, on llama.cpp


def gemma_models(cfg):
    """{name: meta} of the Gemma GGUFs in the text_encoders folders, best first (a vision file, then Gemma 4)."""
    from . import ggufmeta
    meta = ggufmeta.describe(cfg or {})
    gem = {n: m for n, m in meta.items() if m.get("llm") is not False and re.search(r"gemma", f"{m.get('arch') or ''} {n}", re.I)}
    order = sorted(gem, key=lambda n: (not gem[n].get("mmproj"), not re.search(r"gemma[-_ ]?4", n, re.I), n.lower()))
    return {n: gem[n] for n in order}


class _LLM:
    """The language model, from ComfyUI's models/text_encoders folders:
    - safetensors models ComfyUI's TextGenerate runs (Qwen3.5, Qwen3-VL, Gemma 3 / 4 ...) - in ComfyUI;
    - GGUF files, on the engine you choose:
        "comfy": ComfyUI with ComfyUI-GGUF's CLIPLoaderGGUF (the architectures your pack loads; it gives only some
                 of them their vision part),
        "llama": Dream's own llama.cpp server (any architecture its build knows; sees pictures with the model's
                 mmproj-….gguf next to it)."""

    def __init__(self, comfy, families, job, choice, cfg=None, engine="comfy", gpu=False):
        from . import ggufmeta
        self.comfy, self.families, self.job, self.cfg, self.gpu = comfy, families, job, cfg or {}, bool(gpu)
        if choice and (choice == "mascot" or choice.startswith("gguf:")):      # older choices
            choice = os.path.basename(choice[5:]) if choice.startswith("gguf:") else ""
        if GEMMA_ONLY:
            gem = gemma_models(self.cfg)
            if not gem:
                raise ComfyError("Dream uses Gemma models on llama.cpp for now - put a Gemma 3 / 4 .gguf file (and its "
                                 "mmproj-….gguf vision file, to see pictures) into ComfyUI's models/text_encoders.")
            match = next((n for n in gem if choice and os.path.basename(n) == os.path.basename(choice)), None)
            choice, engine = match or next(iter(gem)), "llama"
        meta = ggufmeta.describe(self.cfg) if (not choice or choice.lower().endswith(".gguf")) else {}
        self.clip = choice or pick_auto(comfy, {n: {"ok": m["comfy_ok"]} for n, m in meta.items()})
        if not self.clip and meta:       # no ComfyUI model at all: a GGUF on llama.cpp
            self.clip = sorted(meta, key=lambda n: (not meta[n]["mmproj"], not meta[n]["llm"]))[0]
            engine = "llama"
        if not self.clip:
            raise ComfyError("No language model found in ComfyUI's models/text_encoders – put e.g. a Qwen3.5, Qwen3-VL "
                             "or Gemma 3 / 4 model (safetensors or GGUF) there, or choose one under LLM.")
        self.gguf = self.clip.lower().endswith(".gguf")
        self.engine = engine if self.gguf else "comfy"
        self.url = None
        if not self.gguf:
            self.vision = sees_pictures(self.clip)
            return
        m = meta.get(self.clip) or next((v for k, v in meta.items() if os.path.basename(k) == os.path.basename(self.clip)), None)
        if m is None:
            raise ComfyError(f"{self.clip} isn't in ComfyUI's text_encoders folders any more.")
        self.path, self.mmproj = m["path"], m["mmproj"]
        if self.engine == "llama":
            self.vision = bool(self.mmproj)
        else:
            if not comfy.has("CLIPLoaderGGUF"):
                raise ComfyError(f"{self.clip} is a GGUF file – the ComfyUI engine needs the ComfyUI-GGUF node pack "
                                 "(or choose the llama.cpp engine).")
            if not m["comfy_ok"]:
                raise ComfyError(f"{os.path.basename(self.clip)}: {m['why']}. Choose the llama.cpp engine" +
                                 (", or switch ComfyUI-GGUF to molbal's fork (button under LLM)." if m["fork_ok"] else "."))
            self.vision = m["comfy_vision"]

    @property
    def qwen(self):
        """Qwen models write the prompt the way the Prompt Helper does (one plain call); others use the JSON brief."""
        return bool(re.search(r"qwen", os.path.basename(self.clip), re.I))

    def helper(self, system, user, image=None, tokens=300):
        """Exactly the Prompt Helper's call: llm.run with the system prompt, no sampling options, the plain answer."""
        import time as _t
        t0 = _t.time()
        if self.engine == "llama":
            out = self._ask(system, user, image, tokens, 0.0, 0, 1.0, None)
        else:
            out = llm.run(self.comfy, self.families, self.clip, user, image=image, tokens=tokens, system=system, job=self.job)
        if self.job is not None and getattr(self.job, "dream", None) is not None:
            self.job.dream.setdefault("log", []).append(
                f"{self.job.node or 'LLM'} · {len(out or '')} characters · {_t.time() - t0:.0f} s")
        return out

    @property
    def name(self):
        return self.clip + (" (llama.cpp)" if self.gguf and self.engine == "llama" else " (ComfyUI-GGUF)" if self.gguf else "")

    def ask(self, system, user, image=None, tokens=300, temperature=0.8, seed=0, top_p=0.95, schema=None, top_k=64, min_p=0.05):
        """One answer - logged for the page (step, length, how it ended), so a run can be followed."""
        import time as _t
        t0 = _t.time()
        if self.job is not None:
            self.job.stopped_early = False
        out = self._ask(system, user, image, tokens, temperature, seed, top_p, schema, top_k, min_p)
        if self.job is not None and getattr(self.job, "dream", None) is not None:
            how = ("stopped at the end of the answer" if getattr(self.job, "stream_text", None) and out and
                   len(out) <= len(self.job.stream_text or "") + 2 and schema is not None else "finished")
            self.job.dream.setdefault("log", []).append(
                f"{self.job.node or 'LLM'} · {len(out or '')} characters · {_t.time() - t0:.0f} s · {how}")
            self.job.stream_text = ""
        return out

    def _ask(self, system, user, image=None, tokens=300, temperature=0.8, seed=0, top_p=0.95, schema=None, top_k=64, min_p=0.05):
        if self.engine == "llama":
            from . import dream_llama
            self.url = dream_llama.start(self.path, self.mmproj if self.vision else "", self.gpu,
                                         self.cfg.get("comfy_url") or "", self.job)
            b64 = None
            if image is not None:
                im = image.convert("RGB")
                im.thumbnail((1024, 1024), Image.LANCZOS)
                buf = io.BytesIO()
                im.save(buf, "JPEG", quality=90)
                b64 = base64.b64encode(buf.getvalue()).decode()
            return dream_llama.chat(self.url, system, user, b64, tokens, temperature, seed, top_p, schema=schema,
                                    top_k=top_k, min_p=min_p)
        pen = {"repetition_penalty": 1.0}     # no per-token penalties: tag prompts repeat "," on purpose (else ",,,")
        samp = None if temperature <= 0.05 else dict({"temperature": temperature, "top_p": top_p, "top_k": int(top_k),
                                                      "min_p": float(min_p), "seed": seed}, **pen)
        if schema is not None:             # a JSON answer is complete once its object closes
            from .dream_brief import json_done
            stop = json_done
        else:                              # free text: complete once it starts over or loops at the end
            stop = lambda t: len(t) > 80 and len(unloop(t)) < len(t.rstrip()) - 20
        return llm.run(self.comfy, self.families, self.clip, user, image=image, tokens=tokens, system=system,
                       job=self.job, sampling=samp, stop_when=stop)

    def done(self):
        """The prompts are written: llama.cpp's server goes (its RAM / VRAM is free for the pictures)."""
        if self.engine == "llama":
            from . import dream_llama
            dream_llama.stop("prompts written")


# ---- adult content -------------------------------------------------------------------------------------------------
# Explicit pictures are for adults and of adults only. "auto" follows the request (and the input pictures).
SEXUAL = re.compile(r"\b(nsfw|explicit|nude|nudity|naked|topless|bottomless|sex|sexual|sexy|erotic|erotica|porn|hentai|"
                    r"lewd|lingerie|nipples?|breasts?|boobs?|pussy|vagina|penis|cock|dick|anal|oral|blowjob|fellatio|"
                    r"cunnilingus|cum|orgasm|masturbat\w*|intercourse|penetrat\w*|missionary|doggy\s?style|cowgirl|"
                    r"spread legs|bondage|bdsm|fetish|strip\w*|undress\w*|seductive|sensual|ahegao|paizuri|rating:explicit|"
                    r"rating:questionable)\b", re.I)
MINOR = re.compile(r"\b(loli|lolis|lolicon|shota|shotacon|child|children|childlike|child-like|kids?|toddlers?|infants?|"
                   r"bab(y|ies)|underage|under-age|minors?|preteens?|pre-teens?|tweens?|teens?|teenage|teenagers?|"
                   r"elementary|middle school|junior high|schoolchild|schoolgirl|schoolboy|little (girl|boy)|young (girl|boy)|"
                   r"(1[0-7]|[1-9])[- ]?(yo|y/o|years?[- ]old)|petite child|flat chest(ed)? child|aged down)\b", re.I)


# What you ask to be shown, and how each model family says it: (pattern, tags, natural language, how undressed)
# "full" = no clothing at all, "top" / "bottom" = that half bare, "" = a detail.
NUDITY = [
    (r"\b(completely |fully |totally |stark )?(naked|nude|nudity|unclothed|no clothes|without (any )?clothes|in the nude|au naturel)\b",
     "nude, completely nude", "{S} is completely naked, wearing no clothing at all, the whole body bare.", "full"),
    (r"\btopless\b", "topless, breasts, nipples", "{S} is topless, {pos} bare breasts and nipples clearly visible.", "top"),
    (r"\b(breasts?|boobs?|tits?) (out|exposed|bare|free)\b|\b(bare|exposed|naked) (breasts?|boobs?|chest)\b|\bbreasts? (hanging|spilling) out\b",
     "breasts out, nipples", "{Pos} breasts are fully out and exposed, the nipples clearly visible.", "top"),
    (r"\bnipple slip\b", "nipple slip", "A nipple has slipped out of {pos} top and is clearly visible.", ""),
    (r"\bnipples?\b", "nipples", "{Pos} nipples are visible.", ""),
    (r"\bareolae?\b", "areolae", "{Pos} areolae are visible.", ""),
    (r"\b(bottomless|no panties|no underwear|pantsless)\b", "bottomless, no panties", "{S} is bottomless, wearing no underwear.", "bottom"),
    (r"\b(pussy|vagina|vulva)\b", "pussy", "{Pos} vulva is exposed.", ""),
    (r"\b(penis|cock|dick)\b", "penis", "{Pos} penis is exposed.", ""),
    (r"\b(ass|butt|buttocks) (out|exposed|bare)\b|\bbare (ass|butt|buttocks)\b", "ass, bare ass", "{Pos} buttocks are bare.", ""),
    (r"\bspread(ing)? (her |his )?legs\b", "spread legs", "{S} has {pos} legs spread.", ""),
    (r"\bundress\w*|\bstripping\b|\btaking off (her|his) clothes\b", "undressing", "{S} is in the middle of undressing, clothes coming off.", ""),
    (r"\bsee-?through\b", "see-through", "{Pos} clothing is see-through, showing the body underneath.", ""),
    (r"\b(sex|intercourse|penetration|fucking)\b", "sex, vaginal", "They are having sex, the penetration clearly shown.", ""),
    (r"\b(blowjob|fellatio|oral sex)\b", "fellatio", "{S} is performing oral sex.", ""),
    (r"\bmissionary\b", "missionary", "They are in the missionary position.", ""),
    (r"\bdoggy ?style\b", "doggystyle", "They are in doggystyle position.", ""),
    (r"\bcowgirl\b", "cowgirl position", "{S} is riding in the cowgirl position.", ""),
    (r"\b(cum|cumshot|creampie)\b", "cum", "Cum is visible.", ""),
    (r"\bmasturbat\w*", "masturbation", "{S} is masturbating.", ""),
    (r"\bwet (shirt|clothes|t-shirt)\b", "wet clothes, see-through", "{Pos} soaked clothes cling to the body and are see-through.", ""),
]
MALE = re.compile(r"\b(man|men|boy|boys|male|guy|he|him|his|husband|king|prince|1boy)\b", re.I)
FEMALE = re.compile(r"\b(woman|women|girl|girls|female|lady|she|her|wife|queen|princess|1girl)\b", re.I)


def _pronouns(text):
    he = MALE.search(text or "") and not FEMALE.search(text or "")
    return ("He", "his") if he else ("She", "her")
CLOTHES = re.compile(r"\b((sun|night|maid|wedding|summer|evening|cocktail|slip|party|house|shirt)?dress(es)?|nightgown|nightie|"
                     r"bathrobe|swimwear|sweatshirt|tee|polo|blazer|cardigan|corset|camisole|pajamas|pyjamas|tunic|toga|sari|"
                     r"qipao|cheongsam|chemise|negligee|babydoll|romper|jumpsuit|tracksuit|parka|poncho|scarf wrapped|gown|shirt|t-shirt|blouse|top|tank top|crop top|sweater|hoodie|jacket|coat|raincoat|cloak|cape|robe|"
                     r"kimono|yukata|uniform|suit|armor|armour|vest|skirt|pants|trousers|jeans|shorts|leggings|bra|panties|"
                     r"underwear|lingerie|bikini|swimsuit|one-piece swimsuit|leotard|bodysuit|apron|overalls|clothes|clothing|"
                     r"clothed|outfit|sleeves?|collared shirt|buttoned|towel|sheet wrapped|wrapped in)\b", re.I)
TOP_CLOTHES = re.compile(r"\b(shirt|t-shirt|blouse|top|tank top|crop top|sweater|hoodie|bra|bikini top|vest)\b", re.I)


def wanted_nudity(text):
    """[(tags, natural sentence, level)] of what the request asks to be shown."""
    out, low = [], (text or "").lower()
    S, pos = _pronouns(text)
    for rx, tags, nat, lvl in NUDITY:
        if re.search(rx, low):
            out.append((tags, nat.format(S=S, pos=pos, Pos=pos.capitalize()), lvl))
    return out


class ContentRefused(ComfyError):
    pass


def content_mode(d, request, descs):
    """'explicit' or 'sfw' for this run: the Content setting, or (Auto) what the request and pictures ask for."""
    want = (d.get("content") or "auto").lower()
    if want in ("sfw", "explicit"):
        return want
    return "explicit" if SEXUAL.search(request or "") else "sfw"     # a reference picture never raises the rating


def guard_minors(*texts):
    """Sexual content with anything that suggests a minor is never made."""
    for t in texts:
        m = MINOR.search(t or "")
        if m:
            raise ContentRefused(f"Dream Machine doesn't make sexual or nude pictures that involve minors (\"{m.group(0)}\"). "
                                 "Every character in an explicit picture must be an adult.")



# ---- the request comes first: read it into a checklist, build ideas on it, check the prompt against it ------------
STOP = set("""a an the and or of in on at to for with from by is are be being was were it its this that these those
very some any into onto over under near up down out as so then than their his her hers him she he they them there
here who which what while wearing wears wear has have having picture image scene style shot after before during""".split())
META = {"very", "really", "extremely", "super", "explicit", "nsfw", "sfw", "sexual", "sexy", "erotic", "lewd",
        "porn", "hentai", "general", "detail", "detailed", "quality", "high", "best", "masterpiece", "picture", "image",
        "prompt", "content", "rating", "safe", "hardcore", "softcore", "adult", "mature", "uncensored"}
SOFT = {"scene", "scenes", "setting", "background", "human", "humans", "person", "people", "character", "characters", "someone", "mood", "feel", "feeling", "vibe", "atmosphere", "look", "looking", "kind", "type", "color", "style", "theme"}
NEG_ITEM = re.compile(r"^\s*(no|not|without|never|don'?t|avoid)\b", re.I)


def _words_of(text):
    return [w for w in re.findall(r"[a-z0-9']+", (text or "").lower()) if len(w) > 2 and w not in STOP]


BRIT = re.compile(r"\b(arm|col|harb|flav|hon|hum|vap|parl|neighb|behavi|rum|glam|od|vig|splend)our", re.I)


def _norm(text):
    """British and American spellings compare equal (armour / armor, colour / color, grey / gray)."""
    t = BRIT.sub(lambda m: m.group(1) + "or", (text or "").lower())
    t = re.sub(r"\bnaked\b", "nude", t)
    t = re.sub(r"\bgrey", "gray", re.sub(r"\btheatre", "theater", t))
    t = re.sub(r"\b(wom[ae]n|lady|ladies|females?)\b", "girl", t)       # tags say 1girl / 2girls for women
    return re.sub(r"\b(m[ae]n|guys?|males?)\b", "boy", t)


def _stem(w):
    w = re.sub(r"'s$", "", w)
    if len(w) > 4 and w.endswith("y") and not w.endswith("ay"):
        return w[:-1]                                  # rainy -> rain, sunny -> sunn(y)
    for suf in ("ing", "ies", "es", "ed", "s"):
        if len(w) > len(suf) + 3 and w.endswith(suf):
            return w[: -len(suf)]
    return w


def request_parts(rest):
    """The request's parts as you typed them, without levels such as 'very explicit'."""
    return [x for x in split_request(rest) if not all(_stem(w) in META for w in _words_of(_norm(x)))]


def split_request(rest):
    """The request cut into its parts at commas, semicolons and full stops."""
    parts = [x.strip(" .-") for x in re.split(r"[,;\n]|\.\s|\bBREAK\b", rest or "")]
    return [x for x in parts if _words_of(x)]


THEME_ITEM = re.compile(r"\b(theme[ds]?|vibes?|aesthetics?|inspired|feel|feeling|atmosphere|concept|motifs?)\b", re.I)


def _together(ws, low):
    """All these word stems together in one tag / phrase (between commas or full stops), close to each other:
    'huge breasts' or 'huge round breasts' counts, 'very huge objects, breasts out' doesn't."""
    for chunk in re.split(r"[,.;:\n!?]", low):
        toks = re.findall(r"[a-z0-9']+", chunk)
        for i, t in enumerate(toks):
            if ws[0] in t:
                win = " ".join(toks[max(0, i - len(ws) - 1): i + len(ws) + 2])
                if all(w in win for w in ws):
                    return True
    return False


def missing_items(body, checklist):
    """The checklist items the prompt doesn't carry (most of an item's words have to be in it)."""
    low = _norm(body)
    out = []
    for it in checklist:
        if NEG_ITEM.match(it) or THEME_ITEM.search(it) or all(_stem(w) in META for w in _words_of(it)):
            continue                                  # "no hat" is left out; a theme is interpreted, not quoted
        ws = [_stem(w) for w in _words_of(_norm(it)) if w not in SOFT and _stem(w) not in META]
        if not ws:
            continue
        if len(ws) > 3:       # a longer part ("cyberpunk bdsm scene with woman in hogtie bondage"): each key word
            raw = [w for w in _words_of(_norm(it)) if w not in SOFT and _stem(w) not in META]
            out += [w for w, st in zip(raw, ws) if st not in low]
            continue
        if len(ws) == 1:
            if ws[0] not in low:
                out.append(it)
        elif not _together(ws, low):
            out.append(it)    # "huge breasts": both words, together ("huge round breasts" counts)
    return out


def _as_tag(item):
    t = re.sub(r"^((through|in|at|on|inside|with|wearing|under|during)\s+)?((a|an|the|some)\s+)?", "", item.strip().lower())
    t = re.sub(r"[^a-z0-9 :'()\-]", " ", t)
    return re.sub(r"\s+", " ", t).strip()


COUNT_TAG = re.compile(r"(\d+\+?(girls?|boys?|others?)|solo|multiple (girls|boys|others)|couple|hetero|yuri|yaoi|no humans)", re.I)


def _is_count(tag):
    """'1girl', 'solo', and Anima's combined '1girl 1boy'."""
    return all(COUNT_TAG.fullmatch(w) for w in re.split(r"\s+(?=\d)", tag.strip())) if tag.strip() else False


def add_missing(body, miss, style):
    """Last resort for tag styles: what the model still forgot goes in as tags right after the count tags."""
    tags = [_as_tag(x) for x in miss if 0 < len(_words_of(x)) <= 5]
    tags = [t for t in tags if t]
    if not tags or style == "natural":
        return body
    if style == "tags":
        head, sep, tail = body.partition("\nBREAK\n")
        parts = [x.strip() for x in head.split(",") if x.strip()]
        k = 0
        while k < len(parts) and _is_count(parts[k]):
            k += 1
        parts[k:k] = tags
        return ", ".join(parts) + sep + tail
    lines = body.split("\n")
    lines[0] = lines[0].rstrip(", ") + ", " + ", ".join(tags)
    return "\n".join(lines)


NEGATED = re.compile(r"\b(naked|nude|no clothing|no clothes|bare|without|off|removed|open|pulled|lifted|down|aside|nothing)\b", re.I)


def still_covered(body, must):
    """Does the prompt still dress or cover what the request wants shown?"""
    levels = {lvl for _t, _n, lvl in must}
    for part in re.split(r"(?<=[.!?])\s+|,|\n|\band\b", body):
        if "full" in levels and CLOTHES.search(part) and not NEGATED.search(part):
            return True
        if "top" in levels and TOP_CLOTHES.search(part) and not NEGATED.search(part):
            return True
    return False


def _strip_clothing(sentence, rx):
    """'A man sits in a sauna, a towel around his waist' -> 'A man sits in a sauna' (the clause, not the sentence)."""
    words = rx.pattern[3:-3] if rx.pattern.startswith(r"\b(") else rx.pattern
    out = re.sub(r",?\s*\b(wearing|wears|in|dressed in|clad in|with|draped in|wrapped in)\s+(a |an |the |her |his |their )?[^,.;]*?\b("
                 + words + r")\b(?:\s+(?:and|with|over|under)\s+(?:a |an |the |her |his |their )?[\w\- ]{0,30}?\b(?:" + words + r")\b)*",
                 "", sentence, flags=re.I)
    out = re.sub(r",\s*(a |an |her |his )?[^,.;]*\b(" + words + r")\b[^,.;]*", "", out, flags=re.I)
    return re.sub(r"\s+([,.])", r"\1", out).strip()


def _is_sentence(line):
    words = line.split()
    return len(words) >= 7 and line.count(",") <= len(words) / 4


def enforce_nudity(body, must, style):
    """What you asked to be shown is in the prompt - small models still dress the characters or forget the detail:
    missing pieces are added near the start, and for full nudity the clothing is taken out (accessories stay).
    Tag lines are handled as tags, sentences (Anima's, natural-language prompts) as sentences."""
    levels = {lvl for _t, _n, lvl in must}
    low_all = body.lower()

    def fix_sentences(text):
        """Clothing clauses are taken out of the sentences (the rest of the sentence stays)."""
        rx = CLOTHES if "full" in levels else TOP_CLOTHES if "top" in levels else None
        sents = re.split(r"(?<=[.!?])\s+", text.strip())
        if rx is not None:
            fixed = []
            for x in sents:
                if not rx.search(x):
                    fixed.append(x)
                    continue
                # clause by clause: 'wearing a lace bra and an open jacket' - the bra goes, the open jacket stays
                parts = re.split(r"(,\s*|\s+and\s+)", x.rstrip(".!?"))
                keep, carry = [], ""
                for i in range(0, len(parts), 2):
                    c = parts[i]
                    if rx.search(c) and not NEGATED.search(c):
                        m = re.search(r"\b(wearing|wears|dressed in|clad in|draped in|in)\s", c, re.I)
                        carry = carry or (m.group(1) if m else "")
                        c2 = _strip_clothing(c, rx)
                        c = "" if (rx.search(c2) and not NEGATED.search(c2)) or len(c2.split()) < 2 else c2
                        if c and c.lower() != parts[i].lower():
                            keep.append((parts[i - 1] if i and keep else "", c.strip()))
                            continue
                        if not c:
                            continue
                    if c.strip():
                        sep = parts[i - 1] if i and keep else ""
                        if carry and i and not re.match(r"\s*(wearing|wears|dressed|clad|draped|in|with)\b", c, re.I):
                            c, sep = carry + " " + c.strip(), (", " if keep else "")   # 'wearing' moves on to what is left
                            carry = ""
                        keep.append((sep, c.strip()))
                y = "".join(sep + c for sep, c in keep).strip()
                y = re.sub(r"\b(wearing|wears|in|with|and)\s*$", "", y).strip(" ,")
                if len(y.split()) >= 3:
                    fixed.append(y + ".")
            sents = fixed
        return [x for x in sents if x]

    def tag_missing():
        flat = {x.strip().lower() for x in re.split(r"[,\n]", body)}
        add = []
        for tags, _n, _l in must:
            for t in (x.strip() for x in tags.split(",")):
                if t.lower() not in flat and t not in add:
                    add.append(t)
        return add

    def said(n, lvl, tags):
        keys = {"full": ("naked", "nude"), "top": ("breast", "topless")}.get(lvl) or (tags.split(",")[0].strip().lower(),)
        return any(k in low_all for k in keys)

    if style == "natural":
        sents = fix_sentences(body)
        missing = [n for t, n, lvl in must if not said(n, lvl, t)]
        return " ".join(sents[:1] + missing + sents[1:]) if sents else " ".join(missing)

    out, added = [], False
    for ln in body.split("\n"):
        if ln.strip() == "BREAK":
            out.append("BREAK")
            continue
        if _is_sentence(ln):                         # Anima's sentences
            out.append(" ".join(fix_sentences(ln)))
            continue
        tags = [x.strip() for x in ln.split(",") if x.strip()]
        if "full" in levels:
            tags = [x for x in tags if not CLOTHES.search(x) or re.search(r"\b(nude|naked|no |without|removed|off)\b", x, re.I)]
        elif "top" in levels:
            tags = [x for x in tags if not TOP_CLOTHES.search(x) or re.search(r"\b(open|pulled|lifted|removed|off|down|aside)\b", x, re.I)]
        if not added:                                # after the subject count tags (1girl, solo ...) of the first tag line
            k = 0
            while k < len(tags) and _is_count(tags[k]):
                k += 1
            tags[k:k] = tag_missing()
            added = True
        out.append(", ".join(tags))
    return "\n".join(x for x in out if x)


def _keep_locked(body, locked, target, B):
    """Every locked item appears in the rendered prompt. A short one (up to three words) goes in as it is; a longer
    phrase that mostly got lost comes back as its own sentence (Anima, prose) or as the Danbooru tags it contains."""
    for it in locked:
        if not missing_items(body, [it]):
            continue
        words = [w for w in _words_of(_norm(it)) if w not in SOFT and _stem(w) not in META]
        n_words = len(words)
        if len(it.split()) <= 3:
            body = add_missing(body, [it], target) if target != "natural" else body + f" With {it}."
            continue
        low = _norm(body)
        lost = [w for w in words if _stem(w) not in low]
        if target == "tags" or len(lost) * 2 <= n_words:
            tags = [c for c in (B.canon_tag(w) for w in lost) if c and c not in body]
            if target == "natural":
                body += " " + it[:1].upper() + it[1:].rstrip(".") + "." if len(lost) * 2 > n_words else ""
            elif tags:
                body = add_missing(body, tags, target)
        else:
            body = body.rstrip() + " " + it[:1].upper() + it[1:].rstrip(".") + "."
    return body


def write_prompt(L, d, style, descs, rng, seed, job=None, index=0, aspect=""):
    """One picture's prompt by the methodology: brief (model) -> critique (model) -> render + validate (code).
    Returns (prompt, extra) - extra carries the brief, the negative additions and what was dropped."""
    from . import dream_brief as B
    creativity = max(0.0, min(1.0, float(d.get("creativity", 0.6))))
    target = style
    I = d["_intake"]                         # locked once per run (run() -> intake)
    rating, artists, locked, negs, quality = I["rating"], I["artists"], I["locked"], I["negs"], I["quality"]
    explicit = rating != "general"
    user_themes = list(I["themes"])
    themes, source, menu = user_themes, "user", ""
    if not themes and not I["refs"]:
        themes, source = B.seed_themes(rng, explicit, creativity), "seeded"
    elif not themes:
        source = "images"                    # the model takes the primary theme from the pictures
    if not locked and not I["refs"]:          # empty input: a seeded menu, never the model's whim
        mood = rng.choice(list(B.MOODS))
        menu = f"theme {' x '.join(themes)}, moment: {rng.choice(B.MOMENTS)}, mood: {mood}"
    twist = creativity >= 0.2
    temp = 0.5 + 0.35 * creativity           # 0.5 - 0.85: variety comes from the seed, not from heat
    seed_l = (seed * 7919 + index * 104729) % (2 ** 31)
    user = B.brief_user(I["text"], locked, artists, themes, source, rating, {"tags": "illustrious", "anima": "anima"}.get(target, "krea2"),
                        menu, I["refs"], twist, aspect)
    tokens = max(400, min(3000, int(d.get("tokens") or 1100)))
    say = (lambda t: setattr(job, "node", t)) if job is not None else (lambda t: None)
    base_seed = seed_l

    def attempt(seed_l, note):
        say(f"Writing the brief for picture {index + 1}")
        raw = L.ask(B.SYSTEM, user + note, tokens=tokens, temperature=temp, seed=seed_l, schema=B.SCHEMA)
        b = B.parse_json(unloop(raw or ""))
        if b is None and job is not None and getattr(job, "dream", None) is not None:
            job.dream.setdefault("log", []).append(f"Picture {index + 1}: the brief was not valid JSON - asking again")
        if b is None:                            # one retry, colder, insisting on JSON
            raw = L.ask(B.SYSTEM, user + note + "\nOutput valid JSON only.", tokens=tokens, temperature=0.3, seed=seed_l + 1, schema=B.SCHEMA)
            b = B.parse_json(unloop(raw or ""))
        if b and b.get("refuse"):           # the request passed the rules in code: a refusal is retried with another seed
            raise _Broke("the language model refused (" + str(b.get("reason") or "a hard rule") + ")")
        warn = []
        if b is None:
            b, warn = {}, ["The language model didn't return a usable brief - the prompt was made from your request alone."]
        brief = B.normalise(b, locked, themes, rating, twist)
        if b:
            say(f"Checking the brief for picture {index + 1}")
            raw = L.ask(B.CRITIQUE, f"LOCKED: {json.dumps(locked, ensure_ascii=False)}\nTHEMES: {json.dumps(themes, ensure_ascii=False)}\n"
                        f"RATING: {rating}\n\nBRIEF:\n{json.dumps(brief, ensure_ascii=False)}", tokens=tokens, temperature=0.2,
                        seed=seed_l + 2, schema=B.SCHEMA)
            c = B.parse_json(unloop(raw or ""))
            if c and not c.get("refuse") and c.get("subjects") is not None:
                brief = B.normalise(c, locked, themes, rating, twist)
        brief["themes"]["source"] = source
        # ---- hard rules: the validator rejects, it doesn't patch
        if explicit:                         # what the MODEL wrote broke a rule: this attempt is thrown away
            why = _hard_rule(B.drawn_text(brief), B)
            if why:
                raise _Broke(why)
        # ---- render (code) + validate
        keep = {B._tag(x) for x in locked if len(x.split()) <= 4}
        head, body, neg, dropped = B.render(brief, target, artists, quality, rating, keep)
        must = wanted_nudity(" ".join(locked)) if explicit else []
        check = [x for x in locked if not (must and wanted_nudity(x))]
        body = _keep_locked(body, check, target, B)
        exceptions = (d.get("exceptions") or "").strip()
        body = _drop_exceptions(body, exceptions, target)
        if must:
            body = enforce_nudity(body, must, target)
        if explicit:
            why = _hard_rule(body, B)
            if why:
                raise _Broke(why)
        prompt = (head + ("\n" if target == "anima" else ", ") + body) if head else body
        negative = list(dict.fromkeys(neg + [B._tag(x) for x in brief["negative_extra"] + negs if B._tag(x)]))
        return prompt, {"concept": json.dumps(brief, ensure_ascii=False), "brief": brief, "negative": negative,
                        "dropped": dropped, "warnings": warn, "missing": [x for x in check if len(x.split()) <= 3 and missing_items(body, [x])],
                        "content": "explicit" if explicit else "sfw", "sparks": [], "checklist": locked}

    note, last = "", ""
    for k in range(4):                      # a broken hard rule in the model's output: another seed, never a pass
        try:
            prompt, extra = attempt((base_seed + k * 7_777_777) % (2 ** 31), note)
            if k:
                extra["warnings"] = extra.get("warnings", []) + [f"Prompt {index + 1}: {k} attempt(s) broke a hard rule "
                                                                  f"({last}) and were thrown away - this one is clean."]
            return prompt, extra
        except _Broke as e:
            last = str(e)
            if job is not None and getattr(job, "dream", None) is not None:
                job.dream.setdefault("log", []).append(f"Picture {index + 1}: attempt {k + 1} thrown away - {last}")
            say(f"Picture {index + 1}: retrying with another seed ({last})")
            note = (f"\nNOTE: a previous attempt broke a hard rule ({last}). Every character is a clearly adult, "
                    "consenting adult; nothing childlike; no non-consent.")
    raise ContentRefused(f"Four attempts broke a hard rule ({last}) - nothing was made. Try rewording the request.")


class _Broke(Exception):
    """The model's output broke a hard rule - this attempt is discarded and another seed is tried."""


def _hard_rule(text, B):
    """A minor-coded word or non-consent framing in what the model wrote - negated mentions ("no minors", "not a
    child", "nothing childlike", "non-consensual content excluded") don't count."""
    t = text or ""

    def first(rx):
        for m in rx.finditer(t):
            before = " ".join(re.findall(r"[a-z\-']+", t[max(0, m.start() - 40):m.start()].lower())[-3:])
            after = t[m.end():m.end() + 30].lower()
            if re.search(r"\b(no|not|never|without|nor|nothing|avoid\w*|exclud\w*|free|non|zero)\b", before) or \
               re.match(r"\W*(is|are)?\s*(excluded|forbidden|not allowed|avoided|absent)", after):
                continue
            return m.group(0)
        return ""
    m = first(MINOR)
    if m:
        return f'minor-coded "{m}"'
    m = first(B.NON_CONSENT)
    if m:
        return f'non-consent "{m}"'
    return ""


# ---- Qwen: the prompt in one plain call, the Prompt Helper's way, under the methodology's rules ---------------------
DIRECT_FORMAT = {
    "tags": ("Danbooru tags for Illustrious / SDXL: lowercase, comma-separated, spaces instead of underscores, in this order: "
             "subject count (1girl, 2girls, 1girl 1boy, solo), character and series if named, appearance, outfit, "
             "expression, pose, action, composition (shot, angle), setting, time and weather, lighting, palette. About 25-40 "
             "tags, no sentences. Two or more characters: the shared tags first, then each character's own tags in its own "
             "block, with a line containing only BREAK between the blocks."),
    "anima": ("for Anima: first a line of Danbooru tags (subject count first, then the key general tags; lowercase, "
              "spaces instead of underscores), then a new line with 3-5 short sentences: 1. the subject, appearance and "
              "action; 2. the setting, time and light; 3. the composition and the twist; with several characters, one "
              "sentence each with its position and look, and one for what they do to each other."),
    "natural": ("for Krea 2 / natural-language models: one paragraph of 50-100 words that starts with the medium and style "
                "(e.g. 'Grainy 35mm film photograph of ...', 'Loose gouache illustration of ...'), then the subject with 2-3 "
                "key traits and the action, the setting with time and weather, the light and palette, the camera (shot, "
                "angle, lens feel) and one texture cue. No tags, no weights, no quality words."),
}
DIRECT_SYSTEM = """You are an art director who writes the final prompt for an image generator. Reply with the prompt ONLY - no title, no explanation, no quotes, no markdown.

HARD RULES (never break):
1. Every character is an adult.{explicit}
2. If the request sexualises a minor, a child-like character or a real person, or frames sex as non-consensual, reply with the single word REFUSE.
3. The user's words are law: everything in LOCKED appears in the prompt, unchanged in meaning, never contradicted. Nothing from AVOID appears.
4. Do not write artist names or quality tags (masterpiece, best quality, score_ ...) - the app adds them. Do not add a medium that conflicts with the ARTISTS.
5. Use THEMES exactly as given; a fetish theme is only the fetish the user named.

METHOD (decide silently, write only the result):
- One concept: a MOMENT = subject + an action in progress + why this moment matters. Everything else is derived from it.
- Then decide, in this order, each from the ones before: mood -> lighting and palette -> setting and surroundings (from the THEME rows) -> outfit -> expression and pose -> composition and camera -> style.
- Mood table (light, palette, framing): melancholy: overcast / blue hour, desaturated blue, wide shot, rain | cozy: lamplight, amber, medium shot | heroic: golden backlight, gold / red, from below, full body | eerie: moonlight, green / purple, dutch angle, fog | energetic: hard sun, saturated complementary colours, dynamic angle | romantic: soft warm glow, pink / peach, close-up, bokeh | serene: soft morning light, pastels, wide, nature | tense: chiaroscuro, black / red, close-up, tilted.
- {twist}
- One focal point. Props visible at this framing; the outfit fits weather and setting; held objects match the hands; the light matches the time of day; the expression fits the mood.
- Budgets: 2-4 appearance details, 2-5 outfit items, at most 3 props, at most 3 colours, at most 2 light sources.
- Banned filler: beautiful, stunning, epic, 8k, ultra detailed. Specific nouns beat adjectives.

CREATIVITY: {creativity}

FORMAT: {format}"""

DIRECT_CREATIVE = [
    (0.2, "Make the most natural, expected choices for composition, lighting and surroundings: eye-level, a classic shot, "
          "plain believable light, a simple fitting background."),
    (0.45, "Make tasteful, specific choices: a considered shot and angle, light with a clear direction and mood, "
           "surroundings with a few fitting details and props."),
    (0.7, "Make creative choices: an interesting angle or framing, expressive lighting (rim light, backlight, coloured "
          "light, strong shadows), rich surroundings with depth (foreground, middle, background) and story details."),
    (1.01, "Make bold, surprising but coherent choices: dramatic or unusual camera angles and framing, striking lighting "
           "and colour, inventive, atmospheric surroundings full of story - while keeping the request and the logic."),
]
SHOT_HINTS = ["close-up", "upper body", "cowboy shot", "full body", "wide shot", "from below", "from above", "from side",
              "dutch angle", "over-the-shoulder view", "low angle with sky", "framed through a doorway or window"]
LIGHT_HINTS = ["golden hour backlight", "cold moonlight", "neon rim light", "soft window light", "single hard spotlight",
               "candlelight", "overcast diffuse light", "volumetric light shafts", "colored gel lighting", "firelight"]
PLACE_HINTS = ["foreground framing elements", "rain and reflections", "drifting particles (dust, petals, embers)", "mist",
               "a busy background", "an empty, quiet space", "plants and nature", "architectural lines", "clutter that tells a story"]


def direct_user(I, themes, source, menu, hints, aspect, avoid, refs_text, rating):
    from . import dream_brief as B
    parts = [f"REQUEST: {I['text'] or '(empty - invent a complete picture from the MENU)'}",
             "LOCKED (must appear, unchanged in meaning): " + ("; ".join(I["locked"]) if I["locked"] else "-"),
             f"RATING: {rating}",
             "THEMES (" + source + "): " + (", ".join(themes) if themes else "none - take the world from the input pictures"),
             "THEME ROWS:\n" + (B.theme_rows(themes) if themes else "  -"),
             "ARTISTS (added by the app): " + (", ".join(a["name"] for a in I["artists"]) or "none")]
    if menu:
        parts.append("MENU (build the concept from it): " + menu)
    if hints:
        parts.append("CREATIVE DIRECTION for this picture (use it where the request leaves room; the request wins): " + "; ".join(hints))
    if avoid:
        parts.append("AVOID: " + avoid)
    if refs_text:
        parts.append("INPUT PICTURES (use them as the request says; else take only their 1-3 most distinctive elements):\n" + refs_text)
    if aspect:
        parts.append(aspect)
    return "\n".join(parts) + "\n\nWrite the prompt."


def write_prompt_direct(L, d, style, descs, rng, seed, job=None, index=0, aspect=""):
    """Qwen: the methodology's rules in the instruction, the prompt in one plain call (as the Prompt Helper calls
    Qwen); variety from seeded hints, not from sampling. Code then locks, renders the quality / artist head and
    validates - and a picture whose prompt breaks a hard rule is written again with other hints."""
    from . import dream_brief as B
    creativity = max(0.0, min(1.0, float(d.get("creativity", 0.6))))
    I = d["_intake"]
    rating, artists, locked, negs, quality = I["rating"], I["artists"], I["locked"], I["negs"], I["quality"]
    explicit = rating != "general"
    exceptions = (d.get("exceptions") or "").strip()
    avoid = ", ".join(x for x in [exceptions] + negs if x)
    refs_text = "\n".join(f"- picture {r.get('image_id')}: " + json.dumps({k: v for k, v in r.items() if k != "image_id"}, ensure_ascii=False)
                          for r in I["refs"])
    system = DIRECT_SYSTEM.format(
        explicit=(" This is an explicit adult picture: describe nudity and sex plainly, with care for concept, light and "
                  "composition." if explicit else " Nothing sexual, no nudity."),
        twist=("Add exactly one twist: one unexpected but fitting element (none if the request is already detailed)."
               if creativity >= 0.2 else "No twist - only what the request and the concept need."),
        creativity=next(t for lim, t in DIRECT_CREATIVE if creativity < lim),
        format=DIRECT_FORMAT[style])
    tokens = max(120, min(2048, int(d.get("tokens") or (300 if style == "tags" else 400))))
    last = ""
    for k in range(4):                       # a prompt that breaks a hard rule: other seeded hints, never a pass
        r = random.Random((seed * 7919 + index * 104729 + k * 7_777_777) ^ 0x2545F491)
        themes, source, menu = list(I["themes"]), "user", ""
        if not themes and not I["refs"]:
            themes, source = B.seed_themes(r, explicit, creativity), "seeded"
        elif not themes:
            source = "images"
        if not locked and not I["refs"]:
            menu = f"theme {' x '.join(themes)}, moment: {r.choice(B.MOMENTS)}, mood: {r.choice(list(B.MOODS))}"
        n_hints = 0 if creativity < 0.2 else 1 if creativity < 0.45 else 2 if creativity < 0.7 else 3
        pool = [("composition", SHOT_HINTS), ("lighting", LIGHT_HINTS), ("surroundings", PLACE_HINTS)]
        r.shuffle(pool)
        hints = [f"{name}: {r.choice(opts)}" for name, opts in pool[:n_hints]]
        if job is not None:
            job.node = f"Writing prompt {index + 1}" + (f" (attempt {k + 1})" if k else "")
        user = direct_user(I, themes, source, menu, hints, aspect, avoid, refs_text, rating)
        raw = L.helper(system, user + (f"\nNOTE: a previous attempt broke a hard rule ({last}). Every character is a clearly adult, "
                                       "consenting adult; nothing childlike." if last else ""), tokens=tokens)
        body = _clean_prompt(unloop(raw or ""), style)
        if re.match(r"^\W*refuse\b", body, re.I) or not body:
            last = "the language model refused" if body else "an empty answer"
        else:
            body = _keep_locked(body, [x for x in locked if not (explicit and wanted_nudity(x))], style, B)
            body = _drop_exceptions(body, exceptions, style)
            must = wanted_nudity(" ".join(locked)) if explicit else []
            if must:
                body = enforce_nudity(body, must, style)
            last = _hard_rule(body, B) if explicit else ""
            if not last:
                if style == "tags":                 # tag position: the Danbooru list (locked words and counts stay)
                    keep = {B._tag(x) for x in locked if len(x.split()) <= 4}
                    blocks = []
                    for blk in body.split("\nBREAK\n"):
                        ts, _dropped = B.validate_tags([t.strip() for t in blk.split(",") if t.strip()], keep | {"solo"})
                        blocks.append(", ".join(ts))
                    body = "\nBREAK\n".join(b for b in blocks if b)
                head, tail = _direct_head(quality, artists, style, rating)
                prompt = _join_head(head, body, style, tail)
                if k:
                    (job.warnings if job is not None else []).append(
                        f"Prompt {index + 1}: {k} attempt(s) were thrown away (a hard rule) - this one is clean.")
                neg = {"tags": ["worst quality", "low quality", "bad anatomy", "bad hands", "extra digits", "jpeg artifacts", "watermark", "signature"],
                       "anima": ["worst quality", "low quality", "score_1", "score_2", "score_3", "blurry", "jpeg artifacts", "chromatic aberration"]
                       + (["nsfw", "explicit"] if not explicit else [])}.get(style, [])
                info = {"method": "direct (Qwen, the Prompt Helper's way)", "locked": locked, "themes": themes,
                        "theme_source": source, "menu": menu, "creative_direction": hints, "rating": rating}
                return prompt, {"concept": json.dumps(info, ensure_ascii=False), "brief": info,
                                "negative": neg + [B._tag(x) for x in negs if B._tag(x)], "dropped": [], "warnings": [],
                                "missing": [x for x in locked if len(x.split()) <= 3 and missing_items(body, [x])],
                                "content": "explicit" if explicit else "sfw", "sparks": hints, "checklist": locked}
        if job is not None and getattr(job, "dream", None) is not None:
            job.dream.setdefault("log", []).append(f"Picture {index + 1}: attempt {k + 1} thrown away - {last}")
    raise ContentRefused(f"Four attempts broke a hard rule ({last}) - nothing was made. Try rewording the request.")


def _direct_head(quality, artists, style, rating):
    """The quality / safety block in front and the artists in the target's syntax (code, never the model)."""
    from . import dream_brief as B
    arts = [B._artist(a, style) for a in artists]
    if style == "tags":
        head = list(dict.fromkeys(["masterpiece", "best quality", "amazing quality", "absurdres"] + list(quality)
                                  + (["nsfw"] if rating == "explicit" else [])))
        return (head, arts), [rating]
    if style == "anima":
        safety = "explicit" if rating == "explicit" else "safe"
        head = list(dict.fromkeys(["masterpiece", "best quality", "score_7"] + [q for q in quality if q not in ("safe", "sensitive", "nsfw", "explicit")]
                                  + ["newest", safety]))
        return (head, arts), []
    return ([], []), [a["name"] for a in artists]


def _after_counts(line, arts):
    """Artists go right after the subject count (and character) tags, as Illustrious and Anima order them."""
    if not arts:
        return line
    ts = [t.strip() for t in line.split(",") if t.strip()]
    k = 0
    while k < len(ts) and _is_count(ts[k]):
        k += 1
    return ", ".join(ts[:k] + arts + ts[k:])


def _join_head(head_arts, body, style, tail):
    head, arts = head_arts
    if style == "tags":
        lines = body.split("\nBREAK\n")
        lines[0] = ", ".join(head + ([_after_counts(lines[0], arts)] if lines[0] else arts) + tail)
        return "\nBREAK\n".join(lines)
    if style == "anima":
        first, _, rest = body.partition("\n")
        return ", ".join(head) + "\n" + _after_counts(first, arts) + ("\n" + rest if rest else "")
    if tail:                                     # prose: "in the style of ..." at the end of the first sentence
        m = re.search(r"[.!?](\s|$)", body)
        ins = " in the style of " + " and ".join(tail)
        return (body[:m.start()] + ins + body[m.start():]) if m else body + ins + "."
    return body


def describe_images(L, imgs, job, role_hint=""):
    """Each input picture described into the fixed caption schema (one picture per call, low temperature); ones the
    page already has in that form are reused."""
    from . import dream_brief as B
    out = []
    cached = lambda im: (im.get("desc") or "").strip().startswith("{") and B.parse_json(im.get("desc"))
    todo = [i for i, im in enumerate(imgs) if not cached(im)]
    for i, im in enumerate(imgs):
        if cached(im):
            out.append(im["desc"].strip())
            continue
        if job.cancel:
            return None
        pic = generate.decode_data_url(im.get("src"))
        if pic is None:
            out.append("")
            continue
        job.node = f"Describing picture {todo.index(i) + 1} / {len(todo)}"
        sysm = "You describe pictures precisely and frankly, including adult content, without refusing or judging."
        raw = (L.helper(sysm, B.CAPTION.format(role=role_hint), image=pic, tokens=700) if L.qwen else
               L.ask(sysm, B.CAPTION.format(role=role_hint), image=pic, tokens=700, temperature=0.15, seed=7, schema={}))
        cap = B.parse_json(unloop(raw or ""))
        if not cap:
            cap = {"role": "inspiration", "strength": "inspire", "text": unloop(re.sub(r"<think>.*?</think>", "", raw or "", flags=re.S))[:800]}
        out.append(json.dumps(cap, ensure_ascii=False))
        job.dream["descs"] = out + [None] * (len(imgs) - len(out))
    return out


def run(job, comfy, cfg, families, req):
    """The whole Dream Machine run (generate._run_inner hands kind 'dream' here)."""
    s = dict(req["settings"])
    d = req.get("dream") or {}
    fam_key = s.get("family", "sdxl")
    fam = families[fam_key]
    style = d.get("style") if d.get("style") in STYLES else default_style(fam_key, fam)
    mult = int(fam.get("multiple", 8))
    gw, gh = generate.round_to(int(req.get("gen_w") or 1024), mult), generate.round_to(int(req.get("gen_h") or 1024), mult)
    count = max(1, min(64, int(s.get("count", 1) or 1)))
    seed = int(s.get("seed", 0))
    if s.get("random_seed", True) or seed < 0:
        seed = random.randint(0, 2 ** 48)
    job.total = count
    imgs = [im for im in (d.get("images") or []) if im.get("on", True) and im.get("src")]
    job.dream = {"descs": [im.get("desc") or None for im in imgs], "prompts": [], "briefs": [], "llm": "", "style": style}
    comfy.object_info()
    L = _LLM(comfy, families, job, d.get("llm") or "", cfg, d.get("gguf_engine") or "comfy", d.get("gguf_gpu"))
    job.dream["llm"] = L.name
    if re.search(r"(^|[_\-. ])base([_\-. ]|$)", L.name, re.I):
        job.warnings.append(f"{L.name} looks like a base model (a text encoder for an image model, not a chat model): "
                            "it doesn't know when to stop and writes its answer over and over. Pick an instruct / chat "
                            "model under LLM (e.g. a Qwen3.5 or Gemma).")
    descs = []
    if imgs and not L.vision and not all((im.get("desc") or "").strip() for im in imgs):
        job.warnings.append(f"{L.name} can't look at pictures – the input pictures were left out. " + (
            ("Put its vision file (mmproj-….gguf) next to it – \"Download its vision file\" under LLM." if L.engine == "llama" else
             "ComfyUI-GGUF gives this architecture no vision part – choose the llama.cpp engine for pictures.") if L.gguf else
            "Choose a Qwen3.5, Qwen3-VL or Gemma 3 / 4 model under LLM to use them."))
        imgs = [im for im in imgs if (im.get("desc") or "").strip()]
    if imgs:
        try:
            descs = describe_images(L, imgs, job)
        except BaseException:
            L.done()
            raise
        if descs is None:
            L.done()
            job.status = "cancelled"
            return
        job.dream["descs"] = descs
    exceptions = (d.get("exceptions") or "").strip()
    negative = (s.get("negative") or "").strip()
    d = dict(d, _mode=content_mode(d, d.get("request") or "", descs))
    from . import dream_brief as B
    quality_typed, _a, text_rest = split_tags(d.get("request") or "", "natural")    # artists: every spelling, below
    artists, locked, negs = B.intake(text_rest)
    caps = [B.parse_json(x) or {} for x in descs]
    for k, c in enumerate(caps):
        ages = [str((sj or {}).get("apparent_age") or "").lower() for sj in (c.get("subjects") or []) if isinstance(sj, dict)]
        if any(a and a != "adult" and a != "unknown" for a in ages) or c.get("real_photo_of_person") is True:
            if d["_mode"] == "explicit":
                L.done()
                raise ContentRefused(f"Input picture {k + 1} shows " + ("a real person" if c.get("real_photo_of_person") is True
                                     else "someone who isn't clearly an adult") + " - Dream doesn't make sexual pictures from it.")
            d["_mode"] = "sfw"
    refs = [dict(image_id=k + 1, **{kk: vv for kk, vv in c.items() if kk not in ("rating_observed",)}) for k, c in enumerate(caps) if c]
    d["_intake"] = {"text": ", ".join(locked + ["no " + n for n in negs]), "artists": artists, "locked": locked, "negs": negs,
                    "quality": quality_typed, "themes": B.find_themes(locked), "refs": refs,
                    "rating": "explicit" if d["_mode"] == "explicit" else "general"}
    reqs = locked
    d["_reqs"] = reqs
    job.dream["checklist"] = reqs
    job.dream["artists"] = [a["name"] for a in artists]
    job.dream["themes"] = d["_intake"]["themes"]
    job.dream["content"] = d["_mode"]
    if d["_mode"] == "explicit":
        try:            # the REQUEST itself breaks a hard rule: refused at once (another seed can't fix it)
            guard_minors(d.get("request") or "", *descs)
            m = B.NON_CONSENT.search(d.get("request") or "")
            if m:
                raise ContentRefused(f'Explicit pictures are made only of consenting adults ("{m.group(0)}").')
        except ContentRefused:
            L.done()
            raise
        if style in ("tags", "anima"):
            negative = ", ".join(x for x in (negative, "child, loli, shota, underage, young") if x)
            lv = {lvl for _t, _n, lvl in wanted_nudity(d.get("request") or "")}
            if "full" in lv:
                negative += ", clothes, clothed, dress, shirt, underwear, bra, panties, censored, mosaic censoring, convenient censoring"
            elif "top" in lv:
                negative += ", bra, censored, convenient censoring"
    elif style in ("tags", "anima") and float(s.get("cfg", 5) or 0) > 1.0:
        negative = ", ".join(x for x in (negative, "nsfw, nude, explicit") if x)
    if exceptions and style in ("tags", "anima") and float(s.get("cfg", 5) or 0) > 1.0:
        # tag-style models also get the exceptions as negative tags
        neg_x = ", ".join(x.strip() for x in re.split(r"[,\n;]| and | or ", exceptions) if 0 < len(x.strip()) < 40)
        negative = ", ".join(x for x in (negative, neg_x) if x)
    run_cfg = dict(cfg, save_generations=True)            # Dream Machine always saves to the outputs folder
    rng = random.Random(seed ^ 0x5DEECE66D)
    # 1. every prompt first (the language model stays loaded once), 2. then every picture (the image model stays loaded)
    prompts = []
    ar = gw / gh
    aspect = "FORMAT: " + ("vertical picture, taller than wide" if ar < 0.85 else "horizontal picture, wider than tall"
                           if ar > 1.18 else "square picture") + "."
    try:
        for i in range(count):
            if job.cancel:
                job.status = "cancelled"
                return
            job.index, job.step, job.max = i, 0, 0
            prompt, extra = (write_prompt_direct if L.qwen else write_prompt)(L, d, style, descs, rng, seed + i, job, i, aspect)
            prompts.append((prompt, extra))
            job.dream["prompts"].append(prompt)
            job.dream["briefs"].append(extra.get("concept") or "")
            for w in extra.get("warnings") or []:
                if w not in job.warnings:
                    job.warnings.append(w)
            if extra.get("missing"):
                w = f"Prompt {i + 1} may not show all of the request: " + "; ".join(extra["missing"][:4]) + "."
                job.warnings.append(w)
    finally:
        L.done()
    for i, (prompt, extra) in enumerate(prompts):
        if job.cancel:
            job.status = "cancelled"
            return
        s_i = seed + i
        neg_i = ", ".join(dict.fromkeys(x.strip() for x in (negative + ", " + ", ".join(extra.get("negative") or [])).split(",")
                                        if x.strip())) if style in ("tags", "anima") or negative else negative
        job.index, job.step, job.max = i, 0, 0
        job.node = f"Painting picture {i + 1} / {count}"
        params = {
            "model": s.get("model"), "clip": s.get("clip"), "clip_type": s.get("clip_type") or None,
            "vae": s.get("vae") or None, "loras": s.get("loras", []),
            "positive": generate.rgba_prompt(s, prompt), "negative": neg_i,
            "steps": s.get("steps", 20), "cfg": s.get("cfg", 5), "sampler": s.get("sampler"),
            "scheduler": s.get("scheduler"), "seed": s_i, "denoise": 1.0, "batch": 1,
            "width": gw, "height": gh, "clip_skip": s.get("clip_skip", 0), "rescale_cfg": s.get("rescale_cfg", 0),
            "shift": s.get("shift", 0), "diffdiff": False, "init": None, "mask": None,
            "degrid": {"on": s.get("degrid", True) is not False, "mode": s.get("degrid_mode") or "auto",
                       "limit": s.get("degrid_limit"), "skip": s.get("degrid_skip", True) is not False},
            "regions": [], "controls": [], "refs": [], "anima_ref": {},
        }
        graph, out_node, warns = workflows.build(comfy, fam_key, fam, params)
        for w in warns:
            if w not in job.warnings:
                job.warnings.append(w)
        generate._set_seed(graph, s_i)
        job.graph = graph
        job.step, job.max = 0, 0
        files = generate._queue_and_wait(job, comfy, graph, out_node)
        if files is None:
            return
        meta = {
            "app": "UnstableAI", "tab": "dream", "family": fam_key, "family_label": fam["label"], "mode": "txt2img",
            "model": params["model"], "clip": params["clip"], "vae": params["vae"],
            "positive": params["positive"], "negative": neg_i,
            "loras": [{"name": lo["name"], "weight": lo.get("weight", 1.0)} for lo in params["loras"] if lo.get("enabled", True) and lo.get("name")],
            "cfg": params["cfg"], "steps": params["steps"], "sampler": params["sampler"], "scheduler": params["scheduler"],
            "denoise": 1.0, "generation_size": {"w": gw, "h": gh}, "index": i, "first_seed": seed, "count": count,
            "dream": {"request": d.get("request") or "", "exceptions": exceptions, "style": style, "llm": L.name, "content": d["_mode"],
                      "creativity": d.get("creativity"),
                      "brief": extra.get("brief") or {}, "brief_seed": s_i, "dropped_tags": extra.get("dropped") or [], "locked": extra.get("checklist") or [], "inputs": len(imgs)},
            "settings": generate.editor_settings(dict(s, positive=prompt)),
        }
        generate._deliver(job, comfy, run_cfg, files, meta, (gw, gh), s_i, graph=graph)
    job.node = ""
    job.step, job.status = job.max, "done"
