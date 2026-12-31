"""Finding subjects in a picture with SAM 3 / 3.1 in ComfyUI (the Select tool of Canvas tabs).

  everything  the whole picture split into subjects and parts (UnstableAI's own node, comfy_nodes/.../segment.py)
  prompt      what a text names: "red car, person", and the parts of it (UnstableAI's node; without it ComfyUI's own
              SAM3 Detect node, which finds the matches only)

Both answer with packed masks: PNGs that hold 24 masks each, one per bit of R, G and B, about largest first."""
import base64
import hashlib
import io
import re
import threading
import time
import uuid

import numpy as np
from PIL import Image

from . import generate, workflows
from .comfy import ComfyError

MODEL = re.compile(r"(^|[^a-z0-9])sam[-_. ]?3(?![a-z]*d[-_ .]?body)", re.I)
NODE = "UAI_SegmentSubjects"
NODE_TEXT = "UAI_SegmentText"
NODE_QUICK = "UAI_SegmentQuick"     # one pass, also on the processor
MAX_SIDE = 1536                 # larger boxes are analysed at this size
_cache, _lock = {}, threading.Lock()


class Setup(ComfyError):
    """Something has to be installed first; tab = where in the Model Manager."""
    def __init__(self, msg, tab):
        super().__init__(msg)
        self.tab = tab


def is_sam3(name):
    return bool(MODEL.search(re.split(r"[\\/]", name)[-1]))


def find_model(comfy):
    names = [n for n in comfy.options("CheckpointLoaderSimple", "ckpt_name") if is_sam3(n)]
    return next((n for n in names if "3.1" in n), names[0] if names else None)


def status(comfy):
    return {"model": find_model(comfy), "text": comfy.has("SAM3_Detect"), "everything": comfy.has(NODE) and "sensitivity" in comfy.inputs(NODE)}


def flatten(img):
    """RGB on neutral grey, at most MAX_SIDE; sides kept whole."""
    img = img.convert("RGBA")
    k = min(1.0, MAX_SIDE / max(img.size))
    if k < 1:
        img = img.resize((max(1, round(img.width * k)), max(1, round(img.height * k))), Image.LANCZOS)
    flat = Image.new("RGB", img.size, (128, 128, 128))
    flat.paste(img, (0, 0), img)
    return flat


def text_prompt(text, most=16):
    """"cat, red car" -> "cat:16, red car:16" (without a number SAM 3 returns one match per word group)."""
    parts = [p.strip() for p in re.sub(r"[()\n]+", " ", text or "").split(",")]
    return ", ".join(p if re.search(r":\s*[\d.]+$", p) else f"{p}:{most}" for p in parts if p)


def build(comfy, image_name, mode, model, prompt="", threshold=0.5, sensitivity=65):
    g = workflows.Graph(comfy)
    out = workflows.out
    img = out(g.add("LoadImage", image=image_name))
    ck = g.add("CheckpointLoaderSimple", ckpt_name=model)
    if mode == "everything":
        n = g.add(NODE, model=out(ck), image=img, sensitivity=sensitivity, max_masks=240)
        pics = out(n)
    elif comfy.has(NODE_TEXT):
        cond = out(g.add("CLIPTextEncode", clip=out(ck, 1), text=text_prompt(prompt, 64)))
        n = g.add(NODE_TEXT, model=out(ck), image=img, conditioning=cond, threshold=threshold, detail=sensitivity, max_masks=240)
        return g.nodes, [g.add("PreviewImage", images=out(n)), g.add("PreviewImage", images=out(n, 1))]
    else:
        cond = out(g.add("CLIPTextEncode", clip=out(ck, 1), text=text_prompt(prompt)))
        n = g.add("SAM3_Detect", model=out(ck), image=img, conditioning=cond, threshold=threshold, refine_iterations=2, individual_masks=True)
        pics = out(g.add("MaskToImage", mask=out(n)))
    return g.nodes, [g.add("PreviewImage", images=pics)]


OUT_OF_MEMORY = re.compile(r"out of memory|OutOfMemory|allocation on device|not enough (gpu )?memory|cannot allocate|alloc_failed", re.I)
_cpu_only = {"why": ""}             # set once the graphics card had no room for SAM: the processor from then on (until a restart)


def cpu_ready(comfy):
    """Can SAM run on the processor here? (ComfyUI's Select Model Device and UnstableAI's current nodes)"""
    return comfy.has("SelectModelDevice") and comfy.has(NODE_QUICK)


def on_cpu(comfy, device):
    """Does the next search run on the CPU?"""
    return device == "cpu" or (device != "gpu" and bool(_cpu_only["why"]) and cpu_ready(comfy))


def build_quick(comfy, image_name, model, prompt, threshold, cpu):
    """The matches only, in one look at the picture: what the Face Detailer needs after every picture."""
    g = workflows.Graph(comfy)
    out = workflows.out
    img = out(g.add("LoadImage", image=image_name))
    ck = g.add("CheckpointLoaderSimple", ckpt_name=model)
    clip, mdl = out(ck, 1), out(ck)
    if cpu:
        mdl = out(g.add("SelectModelDevice", model=mdl, device="cpu"))
        # (no Select CLIP Device: ComfyUI reloads only the text part for it, which fails with SAM's checkpoint. The text is
        # short, encoded once and then comes from ComfyUI's cache.)
        cond = out(g.add("CLIPTextEncode", clip=clip, text=text_prompt(prompt, 64)))
        n = g.add(NODE_QUICK, model=mdl, image=img, conditioning=cond, threshold=threshold)
        return g.nodes, [g.add("PreviewImage", images=out(n))], True
    cond = out(g.add("CLIPTextEncode", clip=clip, text=text_prompt(prompt, 64)))
    n = g.add("SAM3_Detect", model=mdl, image=img, conditioning=cond, threshold=threshold, refine_iterations=0, individual_masks=True)
    return g.nodes, [g.add("PreviewImage", images=out(g.add("MaskToImage", mask=out(n))))], False


def quick(comfy, img, prompt, threshold=0.65, device="auto", cancelled=None):
    """[bool masks] of the matches; device: auto (graphics card; the processor when that is out of memory) | gpu | cpu."""
    comfy.object_info()
    st = status(comfy)
    if not st["text"]:
        raise Setup("This ComfyUI has no SAM 3 nodes – update ComfyUI (Model Manager › Workflows › Update ComfyUI).", "workflows")
    if not st["model"]:
        raise Setup("The SAM 3.1 model is not installed yet – the Model Manager downloads it (Models › Select tool).", "models")
    if device == "cpu" and not cpu_ready(comfy):
        raise Setup("SAM on the CPU needs the current UnstableAI nodes – update them in Model Manager › Node packs, then restart ComfyUI.", "packs")
    flat = flatten(img)
    threshold = max(0.05, min(0.95, float(threshold)))
    name = comfy.upload_image(flat, f"seg_{uuid.uuid4().hex[:10]}.png")
    cpu = on_cpu(comfy, device)
    while True:
        graph, nodes, packed = build_quick(comfy, name, st["model"], prompt, threshold, cpu)
        try:
            pics = _wait(comfy, graph, nodes, 900, cancelled)[0]
            break
        except ComfyError as e:
            if "0 elements" in str(e):              # nothing found: ComfyUI fails on an empty mask batch
                return []
            if cpu or device == "gpu" or not OUT_OF_MEMORY.search(str(e)) or not cpu_ready(comfy):
                raise
            _cpu_only["why"] = str(e)[:200]
            print("[UnstableAI] SAM 3: no room on the graphics card - it runs on the processor from now on.")
            cpu = True
    pics = [p for p in pics if p.size == flat.size]
    if not packed:
        return [m for m in (np.asarray(p.convert("L")) > 127 for p in pics) if m.any()]
    masks = []
    for p in pics:
        a = np.asarray(p.convert("RGB"))
        masks += [m for m in (((a[..., j // 8] >> (j % 8)) & 1) > 0 for j in range(24)) if m.any()]
    return masks


def pack(masks):
    """[bool arrays] -> [PIL RGB], 24 masks per picture."""
    out = []
    for i in range(0, len(masks), 24):
        a = np.zeros(masks[0].shape + (3,), np.uint8)
        for j, m in enumerate(masks[i:i + 24]):
            a[..., j // 8] |= m.astype(np.uint8) << (j % 8)
        out.append(Image.fromarray(a, "RGB"))
    return out


def count_packed(pics):
    """How many masks the node's packed pictures hold (they are packed without gaps)."""
    n = 0
    for i, p in enumerate(pics):
        used = np.bitwise_or.reduce(np.asarray(p).reshape(-1, 3), 0)
        n = max([n] + [i * 24 + c * 8 + b + 1 for c in range(3) for b in range(8) if used[c] >> b & 1])
    return n


def _wait(comfy, graph, nodes, timeout=600, cancelled=None):
    """The pictures of each preview node."""
    # the image model in use stays in ComfyUI's memory while SAM works (and the other way round, see generate._with_keepalive)
    pid = comfy.queue(generate.keep_image_model(graph), uuid.uuid4().hex)
    t0 = time.time()
    while time.time() - t0 < timeout:
        if cancelled and cancelled():
            comfy.interrupt(pid)
            raise ComfyError("Generation terminated by user.")
        h = comfy.history(pid)
        st = (h or {}).get("status", {})
        if h and (h.get("outputs") or st.get("completed") or st.get("status_str") == "error"):
            generate._raise_history_error(h)
            return [[Image.open(io.BytesIO(comfy.view(f["filename"], f.get("subfolder", ""), f.get("type", "temp"))))
                     for f in (h.get("outputs", {}).get(n) or {}).get("images") or []] for n in nodes]
        time.sleep(0.2)
    comfy.interrupt(pid)
    raise ComfyError("Finding subjects took too long and was stopped.")


def run(comfy, img, mode, prompt="", threshold=0.5, sensitivity=65):
    """{"w", "h", "count", "masks": [PNG data URLs]}: w x h is the size the masks have. With a text also "matches": the first
    so many are the matches; their parts start with the next picture (some numbers in between are empty then)."""
    comfy.object_info()
    st = status(comfy)
    if not st["text"]:
        raise Setup("This ComfyUI has no SAM 3 nodes – update ComfyUI (Model Manager › Workflows › Update ComfyUI).", "workflows")
    if not st["model"]:
        raise Setup("The SAM 3.1 model is not installed yet – the Model Manager downloads it (Models › Select tool).", "models")
    if mode == "everything" and not st["everything"]:
        raise Setup("Finding all subjects needs the current UnstableAI nodes – update them in Model Manager › Node packs, then restart ComfyUI.", "packs")
    if mode != "everything" and not text_prompt(prompt):
        raise ComfyError("Write what to select first, for example: person, red car")
    flat = flatten(img)
    sensitivity = max(0, min(100, int(sensitivity)))
    threshold = max(0.05, min(0.95, float(threshold)))
    key = hashlib.sha1(flat.tobytes() + repr((flat.size, mode, text_prompt(prompt) if mode != "everything" else "", sensitivity, comfy.has(NODE_TEXT), round(threshold, 2), st["model"])).encode()).hexdigest()
    with _lock:
        if key in _cache:
            return _cache[key]
    name = comfy.upload_image(flat, f"seg_{uuid.uuid4().hex[:10]}.png")
    graph, nodes = build(comfy, name, mode, st["model"], prompt, threshold, sensitivity)
    try:
        groups = _wait(comfy, graph, nodes)
    except ComfyError as e:
        if mode != "everything" and "0 elements" in str(e):
            groups = [[]]                      # nothing found: some versions fail on an empty mask batch
        else:
            raise
    groups = [[p for p in pics if p.size == flat.size] for pics in groups]
    pics, matches, parts = groups[0], None, 0
    if mode == "everything" or len(groups) > 1:                # packed by the node already
        packed = [p.convert("RGB") for p in pics]
        count = count_packed(packed)
        packed = packed[:-(-count // 24)]
        if len(groups) > 1:
            matches, more = count, [p.convert("RGB") for p in groups[1]]
            parts = count_packed(more) if matches else 0
            if parts:
                count = len(packed) * 24 + parts
                packed += more[:-(-parts // 24)]
    else:
        masks = sorted((m for m in (np.asarray(p.convert("L")) > 127 for p in pics) if m.any()), key=lambda m: -int(m.sum()))
        packed, count = pack(masks) if masks else [], len(masks)
        matches = count
    urls = []
    for p in packed:
        b = io.BytesIO()
        p.save(b, "PNG", compress_level=1)
        urls.append("data:image/png;base64," + base64.b64encode(b.getvalue()).decode())
    res = {"w": flat.width, "h": flat.height, "count": count, "masks": urls, "matches": matches, "parts": parts, "simple": mode != "everything" and len(groups) < 2}
    with _lock:
        _cache[key] = res
        while len(_cache) > 6:
            _cache.pop(next(iter(_cache)))
    return res
