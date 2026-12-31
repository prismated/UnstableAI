"""Face Detailer: finds the faces in finished pictures (SAM 3 in ComfyUI) and redraws each one larger, through the normal
inpainting pipeline (generate._run_inner). Every face comes back as a layer: a cut-out with soft edges and its place.

request: {"kind": "faces", "settings": the tab's settings, "pictures": [{"image": data URL | "path": file in the outputs folder,
          "seed", "positive", "negative" (as that picture was made), "regions": [{"prompt", "mask"}]}]}
Each result's meta has "face": {"pic", "n", "x", "y", "w", "h"} (pixels of that picture)."""
import base64
import glob
import io
import json
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

from . import config, generate, segment
from .comfy import ComfyError

FOCUS = "face, face focus"
MOST_PIXELS = 2304 * 2304           # the largest size one face is redrawn at
SMALLEST = 20                       # px: under that there is nothing to find a face in


def target(side):
    """The face's longer side as it is redrawn: up to 512 px -> 512, up to 1024 -> 1024, larger ones 1.5 times."""
    return 512 if side <= 512 else 1024 if side <= 1024 else side * 1.5


def places(masks, size, most=8):
    """[(mask at the picture's size, (x0, y0, x1, y1))], the largest `most` faces, then left to right."""
    w, h = size
    found = []
    for m in masks:
        ys, xs = np.where(m)
        if not len(xs):
            continue
        kx, ky = w / m.shape[1], h / m.shape[0]
        b = (int(xs.min() * kx), int(ys.min() * ky), min(w, int(np.ceil((xs.max() + 1) * kx))), min(h, int(np.ceil((ys.max() + 1) * ky))))
        if max(b[2] - b[0], b[3] - b[1]) < SMALLEST:
            continue
        # the same face found twice (or a face inside a face): the larger one stays
        if any((m & o).sum() > 0.5 * min(m.sum(), o.sum()) for o, _b in found):
            continue
        found.append((m, b))
    found.sort(key=lambda f: -(f[1][2] - f[1][0]) * (f[1][3] - f[1][1]))
    out = []
    for m, b in sorted(found[:most], key=lambda f: f[1][0]):
        out.append((Image.fromarray((m * 255).astype(np.uint8)).resize((w, h), Image.BILINEAR), b))
    return out


def crop_of(b, size, native=1024, mult=8):
    """(box around the face with room for context, inside the picture; (width, height) it is generated at)."""
    w, h = size
    fw, fh = b[2] - b[0], b[3] - b[1]
    side = max(fw, fh)
    scale = target(side) / side
    room = min(2.0, max(1.5, native / target(side)))          # small faces: enough around them to fill the model's own size
    want = side * room
    cw, ch = min(w, int(round(want))), min(h, int(round(want)))
    x = min(max(0, int(round((b[0] + b[2]) / 2 - cw / 2))), w - cw)
    y = min(max(0, int(round((b[1] + b[3]) / 2 - ch / 2))), h - ch)
    if cw * ch * scale * scale > MOST_PIXELS:
        scale = max(1.0, (MOST_PIXELS / (cw * ch)) ** 0.5)
    r = lambda v: max(mult * 8, int(round(v * scale / mult)) * mult)  # noqa: E731
    return (x, y, cw, ch), (r(cw), r(ch))


def soft_mask(mask, box, side, grow):
    """The face mask inside the crop, without holes and a little larger (grow: % of the face), as the app sends masks: alpha."""
    x, y, w, h = box
    m = mask.crop((x, y, x + w, y + h))
    k = max(1, round(side / 160))                 # worked out small: quick, and the edge gets round
    s = m.resize((max(1, w // k), max(1, h // k)), Image.BOX).point(lambda v: 255 if v > 100 else 0)
    n = max(1, round(side * 0.06 / k)) * 2 + 1
    s = s.filter(ImageFilter.MaxFilter(n)).filter(ImageFilter.MinFilter(n))          # eyes, glasses, hair strands: closed
    g = max(0, round(side * grow / 100 / k))
    if g:
        s = s.filter(ImageFilter.MaxFilter(g * 2 + 1)).filter(ImageFilter.GaussianBlur(max(1, g / 2))).point(lambda v: 255 if v > 110 else 0)
    a = s.resize((w, h), Image.BILINEAR)
    out = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    out.putalpha(a)
    return out


def _url(img):
    b = io.BytesIO()
    img.save(b, "PNG", compress_level=1)
    return "data:image/png;base64," + base64.b64encode(b.getvalue()).decode()


def _open(p, root):
    if p.get("image"):
        return generate.decode_data_url(p["image"]).convert("RGBA"), None
    f = Path(p.get("path") or "").resolve()
    f.relative_to(root)                 # ValueError: not one of the outputs
    if not f.is_file():
        raise ComfyError(f"{f.name} is no longer in the outputs folder.")
    return Image.open(f).convert("RGBA"), f


def _near(regions, mask, size):
    """The prompt of the canvas region this face belongs to (the character's own prompt), else ''."""
    a = np.asarray(mask, np.float32) / 255.0
    best = (0.35, "")
    for r in regions or []:
        ra = generate.alpha_of(generate.decode_data_url(r.get("mask")), size)
        if ra is not None and (r.get("prompt") or "").strip():
            best = max(best, (float((a * ra).sum() / max(1.0, a.sum())), r["prompt"].strip()))
    return best[1]


def _share(mask, area):
    """How much of a face lies in an area (0..1)."""
    a = np.asarray(mask, np.float32)
    return float((a * (np.asarray(area.convert("L"), np.float32) / 255.0)).sum() / max(1.0, a.sum()))


def _seed(v, other):
    try:
        return int(v)
    except (TypeError, ValueError):
        return other


class Sub(generate.Job):
    """One face inside another job: what the page sees (progress, results, warnings, Cancel) is the outer job's, the rest its own."""
    SHARED = {"cancel", "pid", "images", "meta", "warnings", "step", "max", "preview", "preview_method", "keep_sam"}

    def __init__(self, outer):
        object.__setattr__(self, "outer", outer)
        super().__init__()

    def __setattr__(self, k, v):
        if k in Sub.SHARED or k == "status":
            # what Job.__init__ sets is not news for the outer job; a finished face doesn't finish it
            if "face" in self.__dict__ and v != "done":
                setattr(self.outer, k, v)
            return
        object.__setattr__(self, k, v)

    def __getattribute__(self, k):
        if k in Sub.SHARED or k == "status":
            return getattr(object.__getattribute__(self, "outer"), k, None)
        return object.__getattribute__(self, k)


def options(s):
    return {"find": (s.get("fd_find") or "face").strip() or "face", "own": (s.get("fd_prompt") or "").strip().strip(","),
            "most": max(1, min(20, int(s.get("fd_max") or 8))), "grow": max(0.0, min(40.0, float(10 if s.get("fd_grow") in (None, "") else s["fd_grow"]))),
            "denoise": max(0.05, min(1.0, float(s.get("fd_denoise") or 0.4))), "steps": max(1, min(150, int(float(s.get("fd_steps") or 12)))), "sure": float(s.get("fd_sure") or 0.65)}


def search(job, comfy, img, o, device, label="Looking for faces…"):
    job.status, job.node, job.step, job.max, job.preview, job.face_box = "running", label, 0, 0, None, None
    masks = segment.quick(comfy, img, o["find"], o["sure"], device or "auto", lambda: job.cancel)
    job.keep_sam = (segment.find_model(comfy), segment.on_cpu(comfy, device))         # stays in RAM while the faces and the next picture are drawn
    return places(masks, img.size, o["most"])


def draw(job, comfy, cfg, families, s, o, p, pic, found, count_text=""):
    """Every face of one picture. p: {"img", "file", "seed", "positive", "negative", "regions"}; pic: its number in the job."""
    fam, img, f = families[s.get("family")], p["img"], p.get("file")
    for n, (mask, b) in enumerate(found):
        if job.cancel:
            job.status = "cancelled"
            return
        side = max(b[2] - b[0], b[3] - b[1])
        box, gen = crop_of(b, img.size, int(fam.get("native", 1024)), int(fam.get("multiple", 8)))
        x, y, w, h = box
        m = soft_mask(mask, box, side, o["grow"])
        flat = Image.new("RGB", (w, h), (128, 128, 128))          # empty areas: grey, so they are not painted in
        part = img.crop((x, y, x + w, y + h)).convert("RGBA")
        flat.paste(part, (0, 0), part)
        who = _near(p.get("regions"), mask, img.size)
        focus = ", ".join(t for t in (FOCUS if o["find"].lower() == "face" else o["find"], o["own"], who) if t)
        st = dict(s, count=1, denoise=o["denoise"], steps=o["steps"], mask_blur=max(3, min(48, round(side * 0.04))), soft_inpaint=True, color_transfer=True, headswap=False,
                  region_root=True, anima_ref_use="adapter", moss_ref_on="", h3_box=False, fd_on=False,
                  seed=_seed(p.get("seed"), int(s.get("seed") or 0)) + n, random_seed=False if p.get("seed") is not None else s.get("random_seed", True),
                  positive=s.get("positive") if p.get("positive") is None else p["positive"], negative=s.get("negative") if p.get("negative") is None else p["negative"])
        sub = Sub(job)
        sub.face = {"pic": pic, "n": n + 1, "of": len(found), "x": x, "y": y, "w": w, "h": h, "base": str(f) if f else None, "alpha": part.getchannel("A")}
        job.step, job.max, job.preview = 0, 0, None
        k = min(1.0, 256 / max(w, h))           # where the live preview belongs, and its soft outline (small: the page asks often)
        job.face_box = {"pic": pic, "n": n + 1, "x": x, "y": y, "w": w, "h": h,
                        "mask": _url(m.resize((max(1, round(w * k)), max(1, round(h * k))), Image.BILINEAR).filter(ImageFilter.GaussianBlur(3)))}
        job.node = f"Face {n + 1} / {len(found)}{count_text}"
        generate._run_inner(sub, comfy, cfg, families, {
            "kind": "face", "settings": st, "bbox": {"x": x, "y": y, "w": w, "h": h}, "gen_w": gen[0], "gen_h": gen[1], "init": _url(flat), "mask": _url(m),
            "regions": [{"name": "Face", "prompt": focus, "negative": "", "strength": 1.0, "mask": _url(m)}], "controls": [], "refs": []})
        if job.cancel or job.status == "cancelled":
            job.status = "cancelled"
            return
        job.faces_done = getattr(job, "faces_done", 0) + 1
    job.face_box = job.preview = None


# ---- inside a run: after every picture, after every n pictures, or at its end ---------------------------------------------
def prepare(job, comfy, families, req):
    s = req["settings"]
    every = max(0, int(1 if s.get("fd_every") in (None, "") else s["fd_every"]))
    job.detail = {"s": s, "o": options(s), "every": every, "made": [], "done": 0, "families": families, "empty": 0,
                  "regions": [{"prompt": r.get("prompt"), "mask": r.get("mask")} for r in req.get("regions") or []], "device": req.get("sam_device")}
    job.keep_sam = (segment.find_model(comfy), segment.on_cpu(comfy, req.get("sam_device")))


def after_picture(job, comfy, cfg, i, count):
    """Picture i of the run is finished: its faces now, or when enough pictures wait."""
    d = job.detail
    last = i == count - 1
    if not last and (not d["every"] or (i + 1) % d["every"]):
        return
    group, first = d["made"], d["done"]
    d["made"], d["done"] = [], first + len(group)
    try:
        # first all are searched, then all drawn: the models change places once per group
        found = []
        for k, p in enumerate(group):
            if job.cancel:
                return
            found.append(search(job, comfy, p["img"], d["o"], d["device"], "Looking for faces…" + (f" picture {first + k + 1} / {count}" if count > 1 else "")))
            d["empty"] += not found[-1]
            if p.get("changed") is not None:            # inpainting: a face outside the redrawn area is not touched
                found[-1] = [x for x in found[-1] if _share(x[0], p["changed"]) > 0.25]
            job.faces = getattr(job, "faces", 0) + len(found[-1])
        for k, (p, fs) in enumerate(zip(group, found)):
            draw(job, comfy, cfg, d["families"], d["s"], d["o"], dict(p, regions=d["regions"]), first + k, fs, f" · picture {first + k + 1} / {count}" if count > 1 else "")
            if job.cancel:
                return
    except (ComfyError, generate.workflows.BuildError) as e:
        if job.cancel:
            return
        job.warnings.append(f"Face Detailer: {e} The rest of this run is made without it.")         # the pictures are worth more than their faces
        job.detail = None
        return
    if last and d["empty"]:
        job.warnings.append("Face Detailer: " + (NONE if count == 1 else f"no face found in {d['empty']} of {count} pictures.") + LOWER)


NONE, LOWER = "no face found in the picture.", " A lower Certainty finds more."


# ---- "Detail faces now" ------------------------------------------------------------------------------------------------------
def run(job, comfy, cfg, families, req):
    s = req["settings"]
    root, o = config.output_dir(cfg).resolve(), options(s)
    comfy.object_info()
    pics, todo = req.get("pictures") or [], []
    for k, p in enumerate(pics):
        try:
            img, f = _open(p, root)
        except (ValueError, OSError):
            raise ComfyError("The picture could not be opened.")
        todo.append((dict(p, img=img, file=f), search(job, comfy, img, o, req.get("sam_device"))))
        if job.cancel:
            job.status = "cancelled"
            return
    job.faces = sum(len(fs) for _p, fs in todo)
    job.total = max(1, job.faces)
    for k, (p, fs) in enumerate(todo):
        draw(job, comfy, cfg, families, s, o, p, k, fs)
        if job.cancel:
            job.status = "cancelled"
            return
    if not job.faces:
        job.warnings.append("Face Detailer: " + (NONE if o["find"].lower() == "face" else f'no "{o["find"]}" found in the picture.') + LOWER)
    job.node, job.status = "", "done"


def deliver(job, cfg, layer, meta, graph, comfy):
    """One finished face: saved beside its picture as <picture>_face1.png (when that is in the outputs folder)."""
    fc = dict(job.face)
    a = np.minimum(np.asarray(layer.convert("RGBA").getchannel("A"), np.uint8), np.asarray(fc.pop("alpha"), np.uint8))
    layer = layer.convert("RGBA")
    layer.putalpha(Image.fromarray(a, "L"))         # never outside the picture itself
    base = fc.pop("base")
    meta = dict(meta, face=fc)
    if base and cfg.get("save_generations", True):
        f = Path(base)
        f = f.with_name(f"{f.stem}_face{fc['n']}.png")
        layer.save(f, pnginfo=generate.png_info(meta, graph, comfy))
        meta["file"] = str(f)
    b = io.BytesIO()
    layer.save(b, "PNG", compress_level=1)
    job.images.append(b.getvalue())
    job.meta.append(meta)


def merge(cfg, path, faces, every=None):
    """<picture>_detailed.png: the picture with these faces, with the picture's own settings inside. -> its path
    every: the names of all its faces, also the hidden ones (files of an earlier run go)."""
    root = config.output_dir(cfg).resolve()
    f = Path(path or "").resolve()
    f.relative_to(root)
    im = Image.open(f)
    text = dict(getattr(im, "text", {}) or {})
    out = im.convert("RGBA")
    for fc in faces or []:
        p = Path(fc.get("file") or "").resolve()
        p.relative_to(root)
        top = Image.open(p).convert("RGBA")
        size = (int(fc["w"]), int(fc["h"]))
        out.alpha_composite(top if top.size == size else top.resize(size, Image.LANCZOS), (max(0, int(fc["x"])), max(0, int(fc["y"]))))
    keep = {Path(x or "").name for x in every or []}
    for old in () if every is None else f.parent.glob(glob.escape(f.stem) + "_face*.png"):           # an earlier run found more faces
        if old.name not in keep:
            old.unlink(missing_ok=True)
    from PIL import PngImagePlugin
    info = PngImagePlugin.PngInfo()
    for k, v in text.items():
        if k == generate.META_KEY:
            try:
                v = json.dumps(dict(json.loads(v), faces_detailed=len(faces or [])))
            except ValueError:
                pass
        info.add_text(k, v)
    dest = f.with_name(f.stem + "_detailed.png")
    (out if im.mode in ("RGBA", "LA") else out.convert("RGB")).save(dest, pnginfo=info)
    return str(dest)
