"""Prompt helper: a small (vision) language model in ComfyUI (core TextGenerate node) that
- describes an image (inside the box, a reference, a file) as tags or as sentences, or
- edits the prompt on request: remove mentions, write dynamic prompts, reorder, ...
Weight commands ("set weight of X to 1.3") are applied here directly - exact and instant.
"""
import base64
import io
import json
import re
import threading
import time
import uuid
from types import SimpleNamespace

from PIL import Image

from . import generate, segment, subjects, vision, workflows
from .comfy import ComfyError

# how the prompt is written for each kind of model
STYLE_HINT = {
    "tags": "comma-separated Danbooru-style tags (lowercase, underscores replaced by spaces), most important first",
    "simple": "short, simple English sentences and plain tags (the text encoder is tiny: common words only)",
    "natural": "clear natural-language sentences (as for Qwen-Image, Flux or Krea): describe subjects, setting, style and light in full sentences",
}

EDIT_SYSTEM = """You edit prompts for an image generator. Reply with the edited prompt ONLY: no explanations, no quotes, no markdown, no "Here is".
Prompt syntax of this app:
- Weight: (words:1.3) - 1.0 is normal; above is stronger, below weaker.
- Dynamic choice: {option A | option B | option C} - one option is picked for each image.
- <lora:...> tags, existing weights and dynamic groups stay unless the instruction is about them.
Change only what the instruction asks for. Write the result as {style} - when the prompt is written differently, rewrite it in that form, keeping its content."""

EDIT_EXAMPLES = """Examples:
Instruction: remove mentions about glasses
Prompt: 1girl, glasses, red scarf, smile, round glasses
Result: 1girl, red scarf, smile

Instruction: write me dynamic prompt for hair - 3 different hair styles
Prompt: 1girl, school uniform
Result: 1girl, {bob cut | wolf cut | side bangs}, school uniform

Instruction: write me dynamic prompt for creative hair styles
Prompt: 1girl, school uniform
Result: 1girl, {twin drills | messy bun with chopsticks | asymmetrical bob, gradient hair | braided crown | hair between eyes, long ponytail}, school uniform

Instruction: fix the order - styles, subjects, backgrounds, lighting
Prompt: sunset lighting, 1girl, watercolor, forest background, smile
Result: watercolor, 1girl, smile, forest background, sunset lighting

Instruction: make her outfit more detailed
Prompt: 1girl, dress, garden
Result: 1girl, long white sundress, lace trim, puffy sleeves, ribbon belt, garden

Instruction: remove mentions about glasses (written as sentences)
Prompt: A young woman wearing round glasses smiles in a sunny garden. Her glasses reflect the light.
Result: A young woman smiles in a sunny garden.

Instruction: write me dynamic prompt for the season - 3 variations (written as sentences)
Prompt: A quiet village street at dusk.
Result: A quiet village street at dusk {in deep winter snow | in spring with blossoming trees | in golden autumn}.
"""

DESCRIBE_FORMAT = {
    "tags": ("Answer ONLY with Danbooru-style tags: lowercase, comma-separated, underscores replaced by spaces, most "
             "important first, e.g. '1girl, long hair, red dress, window, sunlight'. No sentences, no numbering."),
    "simple": "Answer in two to four short, simple English sentences with common words. No preamble.",
    "natural": "Answer in one concise paragraph that can be used directly as an image-generation prompt. No preamble.",
}


def style_for(families, family):
    fam = families.get(family) or {}
    if (fam.get("features") or {}).get("clip_skip"):
        return "tags"                                   # SDXL, Illustrious, NoobAI, Pony ...
    if family == "anima":
        return "simple"
    return "natural"


def clip_type_for(comfy, families, name):
    """CLIPLoader type for a text-encoder file: Qwen-VL -> qwen_image; otherwise the type of the
    family whose encoder this file is (from the model profiles)."""
    types = comfy.options("CLIPLoader", "type") or []
    low = name.lower().replace("\\", "/").split("/")[-1]
    if re.search(r"qwen[\d._-]*vl|_vl[_.]|-vl-", low) and "qwen_image" in types:
        return "qwen_image"
    for fam in families.values():
        hints = [h.lower() for h in ((fam.get("hints") or {}).get("clip") or [])]
        if any(h in low for h in hints):
            for t in fam.get("clip_types") or []:
                if t in types:
                    return t
    return "qwen_image" if "qwen_image" in types else (types[0] if types else "stable_diffusion")


# ---------------------------------------------------------------------- exact local edits
_WEIGHT = re.compile(r"^\s*(?:please\s+)?(?:set|change|make)?\s*(?:the\s+)?weight\s+(?:of\s+|for\s+)?[\"']?(.+?)[\"']?\s+(?:to|=|at)\s+(-?\d+(?:\.\d+)?)\s*\.?\s*$", re.I)


def apply_weight(prompt, instruction):
    """'set weight of quasarcake to 1.3' -> every 'quasarcake' (bare or already weighted) becomes
    '(quasarcake:1.3)'; added at the end when it is not in the prompt. None if not a weight command."""
    m = _WEIGHT.match(instruction or "")
    if not m:
        return None
    term, w = m.group(1).strip(), m.group(2)
    w = w.rstrip("0").rstrip(".") if "." in w else w
    wrapped = f"({term}:{w})" if w not in ("1", "1.0") else term
    esc = re.escape(term)
    pat = re.compile(rf"\(\s*{esc}\s*:\s*-?\d+(?:\.\d+)?\s*\)|\(\s*{esc}\s*\)|(?<![\w(]){esc}(?![\w:])", re.I)
    out, n = pat.subn(wrapped, prompt or "")
    if not n:
        out = f"{(prompt or '').rstrip().rstrip(',')}, {wrapped}" if (prompt or "").strip() else wrapped
    return out


# ---------------------------------------------------------------------- running the model
def _clean(text):
    t = re.sub(r"<think>.*?</think>", "", str(text), flags=re.S).strip()
    t = re.sub(r"^```[a-z]*\s*|\s*```$", "", t).strip()
    t = re.sub(r"^(?:result|edited prompt|prompt|here(?: is|'s)[^:\n]*)\s*:\s*", "", t, flags=re.I).strip()
    if len(t) >= 2 and t[0] == t[-1] and t[0] in "\"'":
        t = t[1:-1].strip()
    return t


SAMPLING_OK = {"ok": None}      # does this ComfyUI take TextGenerate's sampling options (learned on first use)


def run(comfy, families, clip, prompt, image=None, tokens=200, system=None, job=None, sampling=None, stop_when=None, ctype=None):
    """sampling: {temperature, top_p, top_k, min_p, repetition_penalty, seed} for varied text (Dream Machine);
    None = greedy (the same answer every time - right for describing). If ComfyUI refuses the sampling
    options, the text is written greedy instead (and that is remembered)."""
    if sampling and SAMPLING_OK["ok"] is not False:
        try:
            out = _run(comfy, families, clip, prompt, image, tokens, system, job, sampling, stop_when, ctype)
            SAMPLING_OK["ok"] = True
            return out
        except ComfyError as e:
            if SAMPLING_OK["ok"] or not re.search(r"sampling|temperature|top_p|top_k|seed|required input|prompt outputs failed validation|invalid", str(e), re.I):
                raise
            SAMPLING_OK["ok"] = False
            if job is not None and hasattr(job, "warnings"):
                job.warnings.append("This ComfyUI's TextGenerate didn't take the sampling settings – the text is written without "
                                    "them (Creativity and Randomness then only change the instructions).")
    return _run(comfy, families, clip, prompt, image, tokens, system, job, None, stop_when, ctype)


def _run(comfy, families, clip, prompt, image=None, tokens=200, system=None, job=None, sampling=None, stop_when=None, ctype=None):
    if not (comfy.has("TextGenerate") and comfy.has("PreviewAny")):
        raise ComfyError("The prompt helper needs ComfyUI's built-in TextGenerate and Preview Any nodes - update ComfyUI.")
    g = workflows.Graph(comfy)
    ctype = ctype or clip_type_for(comfy, families, clip)
    if clip.lower().endswith(".gguf") and comfy.has("CLIPLoaderGGUF"):        # a GGUF text encoder (ComfyUI-GGUF)
        cl = workflows.out(g.add("CLIPLoaderGGUF", clip_name=clip, type=ctype))
    else:
        cl = workflows.out(g.add("CLIPLoader", clip_name=clip, type=ctype, device="default"))
    inputs = {"clip": cl, "prompt": prompt, "max_length": int(max(16, min(4096, tokens))), "sampling_mode": "off"}
    if sampling:            # a dynamic combo: its own inputs go in as "sampling_mode.<name>"
        inputs["sampling_mode"] = "on"
        for k, dflt in (("temperature", 0.7), ("top_k", 64), ("top_p", 0.95), ("min_p", 0.05), ("repetition_penalty", 1.05), ("seed", 0)):
            v = sampling.get(k, dflt)
            inputs["sampling_mode." + k] = int(v) if k in ("top_k", "seed") else float(v)
        if sampling.get("presence_penalty") and "presence_penalty" in json.dumps(comfy.object_info().get("TextGenerate") or {}):
            inputs["sampling_mode.presence_penalty"] = float(sampling["presence_penalty"])   # newer ComfyUI only
    req = (comfy.object_info().get("TextGenerate") or {}).get("input") or {}
    opt = set((req.get("optional") or {}).keys()) | set((req.get("required") or {}).keys())
    if system and "system_prompt" in opt:
        inputs["system_prompt"] = system
    elif system:
        inputs["prompt"] = f"{system}\n\n{prompt}"
    if image is not None:
        im = image.convert("RGB")
        im.thumbnail((1024, 1024), Image.LANCZOS)
        name = comfy.upload_image(im, f"llm_{uuid.uuid4().hex[:10]}.png")
        inputs["image"] = workflows.out(g.add("LoadImage", image=name))
    tg = g.add("TextGenerate", **inputs)
    pin = next(iter(((comfy.object_info().get("PreviewAny") or {}).get("input") or {}).get("required") or {}), "source")
    out_node = g.add("PreviewAny", **{pin: workflows.out(tg)})
    # followed like an image job (websocket): which node runs, token progress, cancel
    return _finish(comfy, g, out_node, job, inputs["max_length"], stop_when)


def _finish(comfy, g, out_node, job, tokens, stop_when=None):
    job = job or _new_job()
    job.graph_nodes = {k: v["class_type"] for k, v in g.nodes.items()}
    job.tokens_max = tokens
    txt = generate._queue_and_wait(job, comfy, g.nodes, out_node, want="text", stop_when=stop_when)
    if txt is None:
        raise ComfyError("Stopped.")
    return _clean(" ".join(str(x) for x in (txt if isinstance(txt, list) else [txt])))


def _tag(comfy, model, image, body, job):
    """WD Tagger: the tags as the node writes them."""
    g = workflows.Graph(comfy)
    im = image.convert("RGB")
    im.thumbnail((1024, 1024), Image.LANCZOS)
    pic = workflows.out(g.add("LoadImage", image=comfy.upload_image(im, f"llm_{uuid.uuid4().hex[:10]}.png")))
    level = lambda k, d: min(1.0, max(0.05, float(body.get(k) or d)))  # noqa: E731
    tg = g.add("UAI_WDTagger", image=pic, model_name=model, threshold=level("threshold", 0.35), character_threshold=level("character_threshold", 0.85))
    pin = next(iter(((comfy.object_info().get("PreviewAny") or {}).get("input") or {}).get("required") or {}), "source")
    text = _finish(comfy, g, g.add("PreviewAny", **{pin: workflows.out(tg)}), job, 0)
    if not text:
        raise ComfyError("The tagger found nothing it was sure of – lower Tag threshold.")
    return text


def _llama(cfg, m, system, user, image, tokens, job, temperature=0.0, top_p=0.95, schema=None):
    """One answer from a GGUF model through llama.cpp, started for it and closed again (its memory is free after)."""
    from . import dream_llama
    if dream_llama.state()["running"]:
        raise ComfyError("llama.cpp is busy (Dream Machine is writing) – try again when it is done.")
    b64 = None
    if image is not None:
        im = image.convert("RGB")
        im.thumbnail((1024, 1024), Image.LANCZOS)
        buf = io.BytesIO()
        im.save(buf, "JPEG", quality=95)
        b64 = base64.b64encode(buf.getvalue()).decode()
    job.engine = "llama"
    try:
        job.node = "loading"
        url = dream_llama.start(m["path"], m["mmproj"] if image is not None else "", dream_llama.state()["cuda"], cfg.get("comfy_url") or "", job)
        job.node = "writing"
        return dream_llama.chat(url, system, user, b64, tokens, temperature, 0, top_p, schema=schema)
    except Exception:
        if job.cancel:                                         # the server was closed under it
            raise ComfyError("Stopped.") from None
        raise
    finally:
        dream_llama.stop("helper done")


def _new_job():
    return SimpleNamespace(cancel=False, preview_method="default", pid=None, status="queued", node=None, tile=0,
                           step=0, max=0, preview=None, preview_tile=0, cached=set(), dry=False)


def default_model(comfy):
    return generate._pick_vision_clip(comfy)


# ---------------------------------------------------------------------- background runs (with status)
RUNS = {}


def start(comfy, families, body, cfg=None):
    """Start a helper run in the background; the page polls status(id). Exact local edits return at once."""
    if (body.get("mode") or "edit") == "edit":
        local = apply_weight(body.get("prompt") or "", (body.get("instruction") or "").strip())
        if local is not None:
            return {"text": local, "local": True}
    rid = uuid.uuid4().hex[:10]
    job = _new_job()
    run_ = RUNS[rid] = {"job": job, "t0": time.time(), "done": False, "result": None, "error": None,
                        "model": re.sub(r"^(gguf|wd):", "", body.get("model") or "")}

    def work():
        try:
            run_["result"] = helper(comfy, families, body, job, cfg)
        except Exception as e:  # noqa: BLE001
            run_["error"] = str(e)
        finally:
            run_["done"] = True
            run_["t1"] = time.time()
    threading.Thread(target=work, daemon=True).start()
    for k in [k for k, v in RUNS.items() if v["done"] and time.time() - v.get("t1", 0) > 300]:
        RUNS.pop(k, None)
    return {"id": rid, "model": run_["model"]}


def status(rid):
    r = RUNS.get(rid)
    if not r:
        return {"error": "Unknown helper run."}
    job, el = r["job"], time.time() - r["t0"]
    out = {"done": r["done"], "elapsed": round(el, 1), "model": getattr(job, "model_name", "") or r["model"]}
    if r["done"]:
        out.update(r["result"] or {}, error=r["error"])
        return out
    if getattr(job, "engine", "") == "llama":
        out.update(stage="loading" if job.node == "loading" else "writing", tokens=0, max=0, rate=0, in_memory=False)
        return out
    nodes = getattr(job, "graph_nodes", {})
    loader_cached = any(nodes.get(n) == "CLIPLoader" for n in (job.cached or ()))
    node = job.node or ""
    if job.status == "queued" or not node and job.pid:
        stage = "waiting"                                   # ComfyUI is busy with something else
    elif node == "CLIPLoader":
        stage = "loading"                                   # reading the model file
    elif node == "LoadImage":
        stage = "image"
    elif node == "TextGenerate":
        stage = "generating" if job.step else "warming"     # weights going to the GPU, then tokens
    elif node == "UAI_WDTagger":
        stage = "tagging"
    else:
        stage = "starting"
    tokens = job.step if node == "TextGenerate" else 0
    tmax = job.max if node == "TextGenerate" and job.max else getattr(job, "tokens_max", 0)
    if tokens and not r.get("tok_t0"):
        r["tok_t0"], r["tok_n0"] = time.time(), tokens
    rate = 0.0
    if tokens and r.get("tok_t0") and time.time() - r["tok_t0"] > 0.5:
        rate = (tokens - r["tok_n0"]) / (time.time() - r["tok_t0"])
    out.update(stage=stage, tokens=tokens, max=tmax, rate=round(rate, 1), in_memory=loader_cached)
    return out


def cancel(rid):
    r = RUNS.get(rid)
    if r and not r["done"]:
        r["job"].cancel = True
        if getattr(r["job"], "engine", "") == "llama":
            from . import dream_llama
            dream_llama.stop("cancelled")
    return {"ok": True}


def helper(comfy, families, body, job=None, cfg=None):
    """POST /api/llm. body: mode 'describe' | 'edit', instruction, prompt, image (data URL), tokens,
    model (text-encoder file; empty = automatic Qwen-VL), family (for the writing style), style."""
    mode = body.get("mode") or "edit"
    inst = (body.get("instruction") or "").strip()
    prompt = body.get("prompt") or ""
    style = body.get("style") or style_for(families, body.get("family") or "")
    tokens = int(body.get("tokens") or (120 if mode == "describe" else 300))
    if mode == "edit":
        local = apply_weight(prompt, inst)
        if local is not None:
            return {"text": local, "local": True}
        if not inst:
            raise ComfyError("Write what the helper should do, e.g. \"remove mentions about glasses\".")
    cfg = cfg or {}
    pick = body.get("model") or ""
    seen = vision.models(cfg, comfy) if mode != "edit" or pick.startswith("gguf:") or not pick else []
    m = next((x for x in seen if x["id"] == pick), None) if pick else vision.auto([x for x in seen if mode == "describe" or not x["tool"]])
    if pick and not m and (mode != "edit" or pick.startswith("gguf:")):
        raise ComfyError(f"{re.sub('^(gguf|wd):', '', pick)} is not there any more, or can't look at pictures – pick another model.")
    if m and not m["ok"]:
        raise ComfyError({"mmproj": f"{m['name']} needs its vision file (mmproj-….gguf) beside it to see pictures.",
                          "llama": f"{m['name']} runs through llama.cpp, which isn't installed yet – use the button in the helper."}.get(m["why"], m["why"]))
    model = m["id"] if m else pick or default_model(comfy)
    if job is not None and m:
        job.model_name = m["name"]
    if not model:
        raise ComfyError("No vision-language model found for the helper - put e.g. qwen3vl_8b in models/text_encoders, "
                         "or pick a model in the helper.")
    if mode == "subjects":                                     # Select tool: what is in the picture, as a list
        img = generate.decode_data_url(body.get("image"))
        if img is None:
            raise ComfyError("No picture to look at.")
        if not m or m["tool"]:
            raise ComfyError("Listing subjects needs a vision model that can answer questions (Qwen3-VL, Qwen3.5, Gemma ...); JoyCaption and the WD Tagger can't.")
        img = segment.flatten(img)
        if m["engine"] == "llama":
            raw = _llama(cfg, m, subjects.SYSTEM, subjects.ASK, img, subjects.TOKENS, job or _new_job(), schema=subjects.SCHEMA)
        else:
            name = model[5:] if model.startswith("gguf:") else model
            raw = run(comfy, families, name, subjects.ASK, image=img, tokens=subjects.TOKENS, system=subjects.SYSTEM, job=job, stop_when=subjects.complete, ctype=clip_type_for(comfy, {}, name))
        found = subjects.parse(raw)
        if not found:
            raise ComfyError(f"{m['name']} did not answer with a list. Try again or choose another vision model.")
        return {"subjects": found, "model": m["name"]}
    if mode == "describe":
        img = generate.decode_data_url(body.get("image"))
        if img is None:
            raise ComfyError("No image to describe.")
        if m["engine"] == "wd":
            return {"text": _tag(comfy, model[3:], img, body, job or _new_job()), "model": m["name"]}
        if m["tool"] == "joycaption":
            text = _llama(cfg, m, vision.JOY_SYSTEM, vision.joy_prompt(style, inst, tokens), img, int(tokens * 1.3) + 20, job or _new_job(), 0.6, 0.9)
            text = vision.joy_clean(_clean(text), style)
            return {"text": generate._clean_tags(text) if style == "tags" else text, "model": m["name"]}
        ask = (inst or "Describe this image") + ". " + DESCRIBE_FORMAT[style]
        if m["engine"] == "llama":
            text = _clean(_llama(cfg, m, "You describe pictures precisely, without refusing or judging.", ask, img, tokens, job or _new_job()))
        else:
            name = model[5:] if model.startswith("gguf:") else model
            # any type a family doesn't claim loads the plain vision-language model
            text = run(comfy, families, name, ask, image=img, tokens=tokens, job=job, ctype=clip_type_for(comfy, {}, name))
        if style == "tags":
            text = generate._clean_tags(text)
        return {"text": text, "model": m["name"]}
    system = EDIT_SYSTEM.replace("{style}", STYLE_HINT[style])
    user = f"{EDIT_EXAMPLES}\nInstruction: {inst}\nPrompt: {prompt}\nResult:"
    if m and m["engine"] == "llama":
        text = _clean(_llama(cfg, m, system, user, None, tokens, job or _new_job()))
    else:
        text = run(comfy, families, model[5:] if model.startswith("gguf:") else model, user, tokens=tokens, system=system, job=job)
    return {"text": text, "model": model}
