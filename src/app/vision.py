"""Every model that can look at a picture and write about it, for the Prompt helper's "Describe image".

- Text encoders in ComfyUI's folders (.safetensors) that are whole vision-language models: found by what is inside the
  file (its header only), so any file works under any name. ComfyUI's TextGenerate node runs them.
- GGUF models with a vision part (mmproj-....gguf beside them): through ComfyUI-GGUF where that pack can, else through
  llama.cpp (the one Dream Machine uses). JoyCaption is one of these.
- WD Tagger models (models/wd_tagger): the UnstableAI node pack runs them.

ids: a text encoder's own name; "gguf:<name>"; "wd:<name>"."""
import json
import os
import re
import struct
from pathlib import Path

from . import ggufmeta

LLM_DIRS = ("LLM", "llm", "LLavacheckpoints", "llava")          # where caption node packs keep their GGUFs
VISION_KEY = re.compile(r"(^|\.)(visual|vision_model|vision_tower|vision_embedder|vision_encoder)\.")
LOOKS = re.compile(r"qwen[\d._-]*vl|(^|[_\-.])vl([_\-.]|$)|_vl", re.I)       # by name, when a file can't be read from here
GGUF_SEES = re.compile(r"joycaption|llava|[-_.]vl[-_.]|qwen[\d._-]*vl|vision|pixtral|minicpm-?v|moondream|internvl|smolvlm|gemma-?[34]|qwen-?3\.[5-9]", re.I)
_heads = {}


def header(path):
    """{tensor name: shape} of a .safetensors file (its header only; kept until the file changes)."""
    st = os.stat(path)
    key = (str(path), st.st_mtime_ns, st.st_size)
    if key not in _heads:
        with open(path, "rb") as f:
            n = struct.unpack("<Q", f.read(8))[0]
            if not 2 <= n <= 200_000_000:
                raise ValueError("not a safetensors file")
            h = json.loads(f.read(n))
        _heads[key] = judge({k: v.get("shape") or [] for k, v in h.items() if k != "__metadata__"})
    return _heads[key]


def _layers(names):
    """How many layers the language part has."""
    hit = [int(m.group(1)) for k in names if (m := re.match(r"(?:model\.|language_model\.)*layers\.(\d+)\.", k))]
    return max(hit) + 1 if hit else 0


def judge(t):
    """What a text encoder file is: None = it can't describe a picture; else {label, note, stock}. The same marks
    ComfyUI goes by (comfy/sd.py, detect_te_model), plus: is it whole? Encoders cut down for one image model keep the
    names but have no last layers, or no output layer, and would only write nonsense."""
    names = t.keys()
    sees = any(VISION_KEY.search(k) for k in names)
    depth = _layers(names)
    if not sees or not depth:
        return None
    head = any(k.endswith("lm_head.weight") for k in names)
    width = lambda *ks: next((t[k][0] for k in ks if t.get(k)), 0)  # noqa: E731

    def whole(label, layers, needs_head=False):
        if depth < layers or (needs_head and not head):
            return None
        return {"label": label}
    if any(k.endswith("text_connector.proj.weight") for k in names):          # p-h3-image's own encoder
        return None
    if any(k.endswith("linear_attn.A_log") for k in names):                                             # Qwen3.5
        w = width("model.language_model.layers.0.input_layernorm.weight", "model.layers.0.input_layernorm.weight")
        n = {1024: ("0.8B", 24), 2048: ("2B", 24), 2560: ("4B", 32), 4096: ("9B", 32), 5120: ("27B", 64)}.get(w)
        return whole(f"Qwen3.5 {n[0]}", n[1], w >= 4096) if n else {"label": "Qwen3.5"}
    if any("deepstack_merger_list.0.norm" in k for k in names):                                         # Qwen3-VL
        w = width("model.language_model.layers.0.input_layernorm.weight", "model.layers.0.input_layernorm.weight", "language_model.layers.0.input_layernorm.weight")
        n = {2048: ("2B", 28), 2560: ("4B", 36), 4096: ("8B", 36)}.get(w)
        return whole(f"Qwen3-VL {n[0]}", n[1], w == 4096) if n else None      # 32B: MiniMax H3's, cut after layer 50
    if "model.layers.0.post_feedforward_layernorm.weight" in t and "model.layers.0.self_attn.q_norm.weight" in t:   # Gemma
        w = width("model.layers.0.post_feedforward_layernorm.weight")
        for size, layers, label in ((5376, 60, "Gemma 4 31B"), (1536, 35, "Gemma 4 E2B"), (3840, 48, "Gemma 12B")):
            if w == size:
                return whole(label, layers)
        return whole("Gemma 3 4B", 34) if depth == 34 else whole("Gemma 4 E4B", 42)
    if t.get("model.layers.0.self_attn.k_proj.bias") in ([512], [256]) or any("qwen2" in k for k in names):
        return None                                            # Qwen2.5-VL: ComfyUI's TextGenerate never shows it the picture
    # a model this list doesn't know (a newer ComfyUI may): offered, not promised
    return {"label": "Vision model", "note": "Not a model UnstableAI knows: it works if your ComfyUI can run it."}


def _size(p):
    try:
        return round(os.stat(p).st_size / 1e9, 1)
    except OSError:
        return 0


def _find(dirs, name):
    rel = name.replace("\\", "/")
    return next((p for d in dirs if (p := Path(d) / rel).is_file()), None)


def _llm_dirs(cfg):
    from . import manager
    root = manager.comfy_root(cfg)
    out = []
    for n in LLM_DIRS if root else ():
        d = root / "models" / n
        if d.is_dir() and not any(os.path.samefile(d, x) for x in out):
            out.append(d)
    return out


def models(cfg, comfy):
    """[{id, name, label, engine: comfy | llama | wd, tool: '' | joycaption | wd, size, ok, why, mmproj}], best first."""
    from . import dream_llama, manager
    try:
        dirs = manager.folders(cfg).get("text_encoders") or []
    except Exception:  # noqa: BLE001
        dirs = []
    out = []
    can_text = comfy.has("TextGenerate") and comfy.has("PreviewAny")
    old = "" if can_text else "ComfyUI's Generate Text node is missing: update ComfyUI"
    for n in comfy.options("CLIPLoader", "clip_name"):
        base = n.replace("\\", "/").rsplit("/", 1)[-1]
        if not base.lower().endswith((".safetensors", ".sft")):
            continue
        p = _find(dirs, n)
        try:
            info = header(p) if p else ({"label": "Qwen-VL"} if LOOKS.search(base) else None)
        except Exception:  # noqa: BLE001
            info = {"label": "Qwen-VL"} if LOOKS.search(base) else None
        if info:
            tuned = bool(re.search(r"upsampler|[_-]pe[_-]|prompt", base, re.I))
            out.append({"id": n, "name": base, "label": info["label"], "engine": "comfy", "tool": "", "size": _size(p) if p else 0, "ok": can_text, "why": old,
                        "note": info.get("note") or ("Trained to write prompts for one image model: may answer in its own format." if tuned else ""), "tuned": tuned, "mmproj": ""})
    llama = dream_llama.state()
    for name, m in ggufmeta.describe(cfg, extra=_llm_dirs(cfg)).items():
        base = name.rsplit("/", 1)[-1]
        joy = bool(re.search(r"joy-?_?caption", base, re.I))
        if not (m["mmproj"] or m["comfy_vision"] or GGUF_SEES.search(base)):
            continue
        via = "comfy" if m["comfy_vision"] and m.get("listed", True) and can_text and not joy else "llama"
        why = ""
        if via == "llama":
            if not m["mmproj"]:
                why = "mmproj"
            elif not (llama["cpu"] or llama["cuda"]):
                why = "llama"
        out.append({"id": "gguf:" + name, "name": base, "label": "JoyCaption" if joy else (m["arch"] or "GGUF"), "engine": via, "tool": "joycaption" if joy else "",
                    "size": _size(m["path"]), "ok": not why, "why": why, "note": "", "tuned": False, "mmproj": m["mmproj"], "path": m["path"]})
    if comfy.has("UAI_WDTagger"):
        wd = [n for n in comfy.options("UAI_WDTagger", "model_name") if "mmproj" not in n.lower()]
        wdirs = manager.folders(cfg).get("wd_tagger") or []
        for n in wd:
            parts = n.replace("\\", "/").split("/")
            label = parts[-2] if parts[-1].lower().startswith("model.") and len(parts) > 1 else parts[-1]
            p = _find(wdirs, n)
            out.append({"id": "wd:" + n, "name": label, "label": "WD Tagger", "engine": "wd", "tool": "wd", "size": _size(p) if p else 0, "ok": True, "why": "", "note": "", "tuned": False, "mmproj": ""})

    def rank(m):
        n = m["name"].lower()
        return (m["engine"] != "comfy", m["tuned"], not re.search(r"qwen3[-_]?vl[-_]?8b", n), m["label"] == "Vision model", "qwen3-vl" not in m["label"].lower(), n)
    return sorted(out, key=rank)


def find(cfg, comfy, mid):
    return next((m for m in models(cfg, comfy) if m["id"] == mid), None)


def auto(ms):
    """The model used when none is chosen: a Qwen3-VL first, as before; then any other that is ready. Never the tagger
    (it writes tags only) unless there is nothing else."""
    ready = [m for m in ms if m["ok"]]
    return next((m for m in ready if m["tool"] != "wd"), ready[0] if ready else None)


# ---------------------------------------------------------------------------------------------- JoyCaption
JOY_SYSTEM = "You are a helpful image captioner."


def joy_prompt(style, focus, tokens):
    """JoyCaption follows the kinds of request it was trained on, not free instructions; a focus is added at the end."""
    words = max(20, round(tokens * 0.7 / 10) * 10)
    text = {"tags": "Generate only comma-separated Danbooru tags (lowercase_underscores), character and copyright first, then general tags. No extra text.",
            "simple": f"Write a straightforward caption for this image within {words} words.",
            "natural": f"Write a detailed description for this image in {words} words or less."}[style]
    focus = (focus or "").strip().rstrip(".")
    if focus and not re.match(r"describe (this|the) (image|picture)$", focus, re.I):
        text += f" Only {focus[0].lower()}{focus[1:]}." if re.match(r"describe\b", focus, re.I) else f" {focus[0].upper()}{focus[1:]}."
    return text


def joy_clean(text, style):
    if style != "tags":
        return text
    parts = [p.strip() for p in re.split(r"[,\n]+", text)]
    # artist and meta tags (highres, signature ...) say nothing about what to paint
    parts = [re.sub(r"^(character|copyright|general)\s*:\s*", "", p, flags=re.I) for p in parts if not re.match(r"(artist|meta)\s*:", p, re.I)]
    # a bracket in a prompt means weight: the ones in names (rem (re:zero)) are escaped
    return ", ".join(re.sub(r"(?<!\\)([()])", r"\\\1", p) for p in parts if p)
