"""Generation jobs: prepares images for the bounding box, queues the graph,
tracks progress, composites the result and writes files + metadata."""
import base64
import io
import json
import math
import random
import re
import struct
import threading
import time
import uuid
from datetime import datetime

import numpy as np
from PIL import Image, ImageFilter
from PIL.PngImagePlugin import PngInfo

from . import h3color
from . import config, enhance, workflows
from . import pboxes as pboxes_mod
from .comfy import ComfyError

JOBS = {}
MAX_JOBS = 6
LAST = {}          # last graph sent to ComfyUI: {"graph": ..., "time": ...}


# ---- colour transfer for inpainting (Bounding box › Color transfer) ---------------------------------------
# A model can redraw the inside of the box a little washed out, darker or with another colour cast (SDXL often
# does). The drift is measured where nothing should have changed - a ring of the box just around the mask, which
# the model redrew as context - and the regenerated area is corrected by it (mean and spread of L, a, b), so a
# deliberate change (a red shirt painted blue) survives while the overall tone matches the original again.
# (Lab: _srgb_to_lab / _lab_to_srgb further down, 0-1 RGB.)
def inpaint_color_match(full, init_rgb, comp_mask, ring_px=48):
    """full: the model's result (RGB, box size), init_rgb: the original box, comp_mask: where the result is used.
    -> (corrected RGB image, note) or (full, reason it wasn't done)."""
    m = np.asarray(comp_mask.convert("L"), np.float32) / 255.0
    inside = m > 0.02
    # the ring: the mask grown by ~ring_px (done at quarter size - a large max filter on the full box is slow)
    small = comp_mask.convert("L").reduce(4)
    small = small.filter(ImageFilter.MaxFilter(2 * max(1, ring_px // 8) + 1))
    grown = np.asarray(small.resize(comp_mask.size, Image.BILINEAR), np.float32) > 5
    ring = grown & ~inside
    if ring.sum() < 400:                            # mask fills the box: use everything outside it
        ring = ~inside
    if ring.sum() < 400:
        return full, "the mask covers the whole box - nothing unchanged to measure the colours against"
    a = _srgb_to_lab(np.asarray(full.convert("RGB"), np.float32) / 255.0)      # (the Lab helpers below: 0-1 RGB)
    b = _srgb_to_lab(np.asarray(init_rgb.convert("RGB"), np.float32) / 255.0)
    ra, rb = a[ring], b[ring]
    mu_a, mu_b = ra.mean(0), rb.mean(0)
    sd_a, sd_b = ra.std(0) + 1e-3, rb.std(0) + 1e-3
    k = sd_b / sd_a
    k = np.array([np.clip(k[0], 0.67, 1.5),         # lightness contrast: at most ±50 %
                  np.clip(k[1], 0.85, 1.18), np.clip(k[2], 0.85, 1.18)])   # colourfulness: gentler (saturated
                                                                            # new colours would clip otherwise)
    shift = np.clip(mu_b - mu_a * k, -40, 40)       # tone / cast: bounded too
    out = a * k + shift
    rgb = (np.clip(_lab_to_srgb(out), 0, 1) * 255.0 + 0.5).astype(np.uint8)
    drift = float(np.abs(mu_a - mu_b)[0]), float(np.hypot(*(mu_a - mu_b)[1:]))
    return Image.fromarray(rgb, "RGB"), f"lightness {drift[0]:.1f}, colour {drift[1]:.1f} (Lab units) corrected"


def decode_data_url(s):
    if not s:
        return None
    if "," in s[:64]:
        s = s.split(",", 1)[1]
    return Image.open(io.BytesIO(base64.b64decode(s)))


def _resize_f(a, size, method):
    """Resize a float HxWxC array with PIL."""
    chans = [np.asarray(Image.fromarray(a[..., i], "F").resize(size, method)) for i in range(a.shape[2])]
    return np.stack(chans, axis=-1)


def fill_holes(rgba):
    """Push-pull fill: transparent areas take smoothly extended colours from
    their surroundings so the sampler starts from something plausible."""
    w, h = rgba.size
    a = np.asarray(rgba, dtype=np.float32) / 255.0
    alpha = a[..., 3:4]
    acc = np.concatenate([a[..., :3] * alpha, alpha], axis=-1)
    cur, size = acc.copy(), (w, h)
    while max(size) > 1 and acc[..., 3].min() < 0.999:
        size = (max(1, size[0] // 2), max(1, size[1] // 2))
        cur = _resize_f(cur, size, Image.BOX)
        up = _resize_f(cur, (w, h), Image.BILINEAR)
        acc = acc + up * (1.0 - acc[..., 3:4])
    rgb = acc[..., :3] / np.maximum(acc[..., 3:4], 1e-4)
    return Image.fromarray((np.clip(rgb, 0, 1) * 255 + 0.5).astype(np.uint8), "RGB")


def alpha_of(img, size=None):
    """Alpha channel as float 0..1 (the app sends masks as alpha)."""
    if img is None:
        return None
    a = img.convert("RGBA").getchannel("A")
    if size and a.size != size:
        a = a.resize(size, Image.BILINEAR)
    return np.asarray(a, dtype=np.float32) / 255.0


def to_mask_img(m):
    return Image.fromarray((np.clip(m, 0, 1) * 255 + 0.5).astype(np.uint8), "L")


BRACES = re.compile(r"\{([^{}]*)\}")


def resolve_dynamic(text, seed, salt=""):
    """Dynamic prompts: every {a | b | c} group is replaced by one of its pieces, picked from the seed
    (same seed + same prompt = same picks). Groups may be nested; innermost groups are resolved first."""
    if not text or "{" not in text:
        return text
    rng = random.Random(f"{seed}:{salt}")
    while True:
        m = BRACES.search(text)
        if not m:
            return text
        choice = rng.choice(m.group(1).split("|")).strip()
        text = text[:m.start()] + choice + text[m.end():]


def region_order(cells):
    """Who gets the overlap: indexes from the lowest to the highest priority.

    The layer order (bottom -> top) counts, except for a region that lies mostly inside a larger one above it (a
    ribbon, the eyes under a whole character): it would vanish, so it goes above that one and is cut out of it.
    cells: bool arrays, bottom -> top."""
    area = [int(c.sum()) for c in cells]
    order = list(range(len(cells)))
    for i in sorted(range(len(cells)), key=lambda k: -area[k]):        # the smallest last: ends up on top
        if not area[i]:
            continue
        at = order.index(i)
        over = [p for p in range(at + 1, len(order)) if area[order[p]] > area[i]
                and int((cells[i] & cells[order[p]]).sum()) * 2 >= area[i]]
        if over:
            order.insert(over[-1] + 1, i)
            del order[at]
    return order


def exclusive_masks(alphas, size, cell):
    """Turn possibly overlapping region masks into hard, non-overlapping ones.

    The decision is made per grid cell of `cell` px (the model's size multiple, which is a multiple of
    its latent cell): a cell belongs to the topmost region covering at least half of it (a small region
    inside a larger one is cut out of it, whatever their order: see region_order). Masks are then
    blown back up with nearest-neighbour, so their edges sit exactly on latent-cell borders. ComfyUI
    shrinks masks to latent size with bilinear filtering; on cell-aligned masks that is exact, so not a
    single latent pixel ends up in two regions. alphas: bottom -> top, float 0..1 at `size`.
    Returns uint8 0/1 arrays at `size`, same order."""
    if not alphas:
        return []
    gw, gh = size
    cw, ch = max(1, gw // cell), max(1, gh // cell)
    owner = np.full((ch, cw), -1, np.int32)
    cells = []
    for a in alphas:
        cov = np.asarray(Image.fromarray((np.clip(a, 0, 1) * 255).astype(np.uint8)).resize((cw, ch), Image.BOX),
                         dtype=np.float32) / 255.0
        hit = cov >= 0.5
        if not hit.any() and cov.max() > 0.1:           # a line thinner than half a cell: the cells it covers best
            hit = cov >= cov.max() * 0.6
        cells.append(hit)
    for idx in region_order(cells):                     # later ones overwrite earlier ones
        owner[cells[idx]] = idx
    out = []
    for idx in range(len(alphas)):
        m = Image.fromarray((owner == idx).astype(np.uint8)).resize((gw, gh), Image.NEAREST)
        out.append(np.asarray(m, dtype=np.uint8))
    return out


def soft_exclusive_masks(hards, positive, feather):
    """Soft region masks for mask blending that still exclude each other.

    hards: the exclusive 0/1 masks (bottom -> top); positive: which regions have a positive prompt (only those
    get a prediction of their own). Each region keeps its whole hard area at 1 and is feathered only OUTWARD,
    into area that no region owns - never into another region (nor into a negative-only one). Where the soft
    edges of several regions reach the same free pixel they are scaled down so they add up to at most 1, and
    the main prompt gets the rest: region masks + background = exactly 1 at every pixel, so no pixel ever
    mixes two regions' predictions. Returns (soft masks as float32 0..1 for the positive regions, in order;
    background mask)."""
    if not hards:
        return [], None
    H = [np.asarray(h, np.float32) for h in hards]
    claimed = np.clip(np.sum(H, axis=0), 0, 1)
    free = 1.0 - claimed
    idx = [k for k, ok in enumerate(positive) if ok]
    spill = []
    for k in idx:
        if feather > 0:
            im = Image.fromarray((H[k] * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(max(0.5, feather / 2.5)))
            b = np.minimum(1.0, np.asarray(im, np.float32) / 255.0 * 2.0)       # 1 at the edge, fading outward
            spill.append(b * free)
        else:
            spill.append(np.zeros_like(free))
    if spill:
        tot = np.sum(spill, axis=0)
        over = np.maximum(tot, 1.0)
        spill = [sp / over for sp in spill]
    soft = [H[k] + sp for k, sp in zip(idx, spill)]
    bg = np.clip(1.0 - (np.sum(soft, axis=0) if soft else 0.0), 0.0, 1.0)
    return [np.clip(m, 0, 1) for m in soft], bg


def resolve_regions_preview(req, families):
    """Colour image of the final, non-overlapping region masks at generation size (for the canvas overlay)."""
    s = req.get("settings", {})
    fam = families.get(s.get("family", "sdxl")) or next(iter(families.values()))
    bbox = req["bbox"]
    bw, bh = int(bbox["w"]), int(bbox["h"])
    mult = int(fam.get("multiple", 8))
    gsize = (round_to(int(req.get("gen_w") or bw), mult), round_to(int(req.get("gen_h") or bh), mult))
    alphas, colors, names = [], [], []
    for r in req.get("regions", []):
        a = alpha_of(decode_data_url(r.get("mask")), gsize)
        if a is None or a.max() < 0.02:
            continue
        alphas.append(a)
        c = (r.get("color") or "#4fb3ff").lstrip("#")
        colors.append(tuple(int(c[i:i + 2], 16) for i in (0, 2, 4)))
        names.append(r.get("name") or "Region")
    masks = exclusive_masks(alphas, gsize, mult)
    rgba = np.zeros((gsize[1], gsize[0], 4), np.uint8)
    stats = []
    for m, col, name, a in zip(masks, colors, names, alphas):
        rgba[m.astype(bool)] = (*col, 255)
        painted = float((a >= 0.5).sum())        # same threshold the split uses
        stats.append({"name": name, "kept": round(float(m.sum()) / painted, 3) if painted else 0.0})
    # thin dark outlines on cell borders between different owners make the split easy to read
    own = np.full(gsize[::-1], -1, np.int32)
    for idx, m in enumerate(masks):
        own[m.astype(bool)] = idx
    edge = np.zeros(own.shape, bool)
    edge[:, 1:] |= own[:, 1:] != own[:, :-1]
    edge[1:, :] |= own[1:, :] != own[:-1, :]
    rgba[edge & (own >= 0)] = (20, 20, 20, 255)
    return Image.fromarray(rgba, "RGBA"), stats, {"w": gsize[0], "h": gsize[1], "cell": mult}


def blend_band(mask_bin, width):
    """1 inside mask_bin, falling linearly to 0 at `width` px outside it (fast: computed on a reduced grid)."""
    h, w = mask_bin.shape
    if width <= 0 or not mask_bin.any():
        return mask_bin.astype(np.float32)
    d = max(2, int(round(width / 16)))                    # reduced grid: the ramp needs <= ~16 dilation steps
    sw, sh = max(1, w // d), max(1, h // d)
    small = Image.fromarray((mask_bin * 255).astype(np.uint8)).resize((sw, sh), Image.BOX).point(lambda v: 255 if v > 2 else 0)
    n = max(1, int(round(width / d)))
    acc = np.zeros((sh, sw), np.float32)
    cur = small
    for _ in range(n):
        cur = cur.filter(ImageFilter.MaxFilter(3))
        acc += np.asarray(cur, np.float32) / 255.0
    ramp = Image.fromarray((acc / n * 255).astype(np.uint8)).resize((w, h), Image.BILINEAR)
    ramp = ramp.filter(ImageFilter.GaussianBlur(max(1.0, d / 2)))
    return np.maximum(np.asarray(ramp, np.float32) / 255.0, mask_bin.astype(np.float32))


def round_to(v, m):
    return max(m, int(round(v / m)) * m)


class Job:
    def __init__(self):
        self.id = uuid.uuid4().hex[:12]
        self.status = "preparing"
        self.step = 0
        self.max = 0
        self.node = ""
        self.preview = None
        self.images = []        # PNG bytes handed back to the canvas
        self.meta = []
        self.error = None
        self.warnings = []
        self.cancel = False
        self.pid = None
        self.created = time.time()
        self.dry = False        # build the graph (and upload its images) but do not queue it
        self.graph = None
        self.total = 1          # images in this series (one ComfyUI run each, consecutive seeds)
        self.index = 0          # image currently being generated
        self.plan = None        # upscale: sizes and tile grid
        self.tile = 0           # tiled runs: which tile the sampler is on (progress restarts per tile)
        self.preview_tile = 0   # the tile the latest preview frame belongs to
        self.tile_results = []  # Upscale tab: decoded tiles as they finish (before stitching)
        self.tile_grid = None   # [cols, rows] of those tiles
        self.tile_texts = None  # Upscale "AI descriptions": what the vision model said about each tile
        self.tile_pngs = []

    def public(self):
        return {"id": self.id, "status": self.status, "step": self.step, "max": self.max, "node": self.node,
                "preview": self.preview, "count": len(self.images), "meta": self.meta,
                "total": self.total, "index": self.index, "plan": self.plan, "tile": self.preview_tile,
                "tiles_done": self.tile_results, "tile_texts": self.tile_texts, "tile_grid": self.tile_grid,
                "faces": getattr(self, "faces", 0), "faces_done": getattr(self, "faces_done", 0), "face_box": getattr(self, "face_box", None), "error": self.error, "warnings": self.warnings, "dream": getattr(self, "dream", None),
                "splat": getattr(self, "splat", None)}


def start(comfy, cfg, families, req):
    job = Job()
    job.preview_method = cfg.get("preview_method", "auto")
    JOBS[job.id] = job
    for old in sorted(JOBS.values(), key=lambda j: j.created)[:-MAX_JOBS]:
        JOBS.pop(old.id, None)
    threading.Thread(target=_run, args=(job, comfy, cfg, families, req), daemon=True).start()
    return job


def _run(job, comfy, cfg, families, req):
    try:
        _run_inner(job, comfy, cfg, families, req)
    except (ComfyError, workflows.BuildError) as e:
        if job.cancel:              # stopped by the user: whatever ComfyUI said about it is no error
            job.status = "cancelled"
            return
        job.error, job.status = str(e), "error"
    except Exception as e:  # noqa: BLE001
        if job.cancel:
            job.status = "cancelled"
            return
        import traceback
        traceback.print_exc()
        job.error, job.status = f"{e.__class__.__name__}: {e}", "error"


def _anima_ref_warnings(job, s, mode, roles):
    """What usually makes an Anima reference drift: the prompt, the sampling, LoRAs, a start image.
    roles: what each picture gives (cs / char / style)."""
    only_style, takes_style = set(roles) == {"style"}, bool(set(roles) - {"char"})
    pos = s.get("positive", "") or ""
    tips = []
    if re.search(r"(^|[,\s])@\w|\bby [a-z]|\bartist:", pos, re.I) and takes_style:
        tips.append("artist tags in the prompt pull the drawing style away from the reference" + (
            " pictures (remove them – the style picture is the style)" if "style" in roles else
            " (remove them, or set the picture to 'Character' with SnapRef to take the style from the prompt)"))
    if float(s.get("cfg", 4.5) or 0) < 3:
        tips.append(f"CFG {s.get('cfg')} is low – the reference is pushed in through CFG; about 4–5 keeps it")
    active = [lo for lo in s.get("loras", []) or [] if lo.get("enabled", True) and lo.get("name")]
    if any("turbo" in lo["name"].lower() for lo in active):
        tips.append("a Turbo LoRA weakens the reference's style")
    elif active and takes_style:
        tips.append("style LoRAs change the drawing style away from the reference")
    if mode in ("img2img", "inpaint") and float(s.get("denoise", 1) or 1) < 0.9:
        tips.append("the picture in the box is kept at this Strength, so the reference can only change it a little "
                    "(Strength 1 for a new image of the character)")
    if tips:
        job.warnings.append("Anima reference: " + "; ".join(tips) + (
            ". Describe the character AND the scene in the prompt – the reference brings only the drawing style."
            if only_style else
            ". Describe only the scene in the prompt (pose, place, framing, expression) – the reference brings the character."))


def _run_inner(job, comfy, cfg, families, req):
    s = req["settings"]
    if req.get("kind") == "dream" and not config.dev_flag("dream"):
        raise ComfyError('The Dream Machine tab is off - add "dream": true to config.json.')
    if req.get("kind") == "dream":                  # Dream Machine: a language model writes the prompts first
        from . import dream
        return dream.run(job, comfy, cfg, families, req)
    if req.get("kind") == "faces":                  # Face Detailer: the faces in finished pictures
        from . import faces
        return faces.run(job, comfy, cfg, families, req)
    if req.get("kind") == "upscale":
        comfy.object_info()
        return _run_upscale(job, comfy, cfg, families, req)
    if req.get("kind") in ("view3d", "view3d_cut"):         # 3D View tab: TripoSplat
        from . import view3d
        return view3d.run(job, comfy, cfg, req, _queue_and_wait)
    if s.get("family") == "qwen21" and s.get("headswap") and req.get("kind", "canvas") == "canvas":
        comfy.object_info()
        return _run_headswap(job, comfy, cfg, families, req)
    fam_key = s.get("family", "sdxl")
    if fam_key == "anima" and s.get("anima_ref_use") == "restyle":
        comfy.object_info()
        return _run_anima_restyle(job, comfy, cfg, req)
    fam = families[fam_key]
    bbox = req["bbox"]
    bw, bh = int(bbox["w"]), int(bbox["h"])
    mult = int(fam.get("multiple", 8))
    gw, gh = round_to(int(req.get("gen_w") or bw), mult), round_to(int(req.get("gen_h") or bh), mult)
    min_mp = float(fam.get("min_mp") or 0)
    if min_mp and gw * gh < min_mp * 1e6 * 0.97:
        # MiniMax H3: weak below about 4 MP - generate larger (same shape), the result is fitted back into the box
        k = (min_mp * 1e6 / (gw * gh)) ** 0.5
        gw, gh = round_to(int(gw * k + 0.5), mult), round_to(int(gh * k + 0.5), mult)
    gsize = (gw, gh)
    nat = int(fam.get("native", 1024)) ** 2
    if gw * gh > 2.5 * nat:
        job.warnings.append(f"Generating at {gw} × {gh} ({gw * gh / 1e6:.1f} MP) – {gw * gh / nat:.1f}× this model's "
                            f"native area. That needs far more VRAM (the model may have to be streamed from RAM) and is "
                            f"many times slower. Check Advanced › Resize before generation (Scale).")
    tag = job.id
    comfy.object_info()  # fail early if ComfyUI is down
    has_dd = comfy.has("DifferentialDiffusion")

    # ---- what is inside the bounding box? ------------------------------
    init = decode_data_url(req.get("init"))
    mask_a = alpha_of(decode_data_url(req.get("mask")), (bw, bh))
    strength = float(s.get("denoise", 0.75))
    blur = float(s.get("mask_blur", 8))
    soft = bool(s.get("soft_inpaint", True)) and has_dd
    job.color_transfer = bool(s.get("color_transfer"))       # read in _deliver, when the result is composited
    p_init = p_mask = None
    comp_mask = None            # alpha used to composite the result back (bbox resolution)
    init_rgb = None
    mode = "txt2img"
    denoise = 1.0
    if init is not None:
        init = init.convert("RGBA")
        if init.size != (bw, bh):
            init = init.resize((bw, bh), Image.LANCZOS)
        alpha = np.asarray(init.getchannel("A"), dtype=np.float32) / 255.0
        # near-invisible pixels (eraser leftovers) are transparent; a box with almost nothing visible is empty
        # -> text-to-image from an empty latent, never the UI's "transparent" look
        alpha[alpha < 0.03] = 0.0
        if (alpha > 0.03).mean() < 0.002:
            alpha[:] = 0.0
        init.putalpha(Image.fromarray((alpha * 255 + 0.5).astype(np.uint8), "L"))
        if alpha.max() > 0.004:
            holes = 1.0 - alpha
            has_holes = holes.max() > 0.02
            has_mask = mask_a is not None and mask_a.max() > 0.02
            if has_holes or has_mask:
                mode = "inpaint" if has_mask else "outpaint"
                m = np.zeros_like(alpha) if not has_mask else mask_a
                band = None
                if has_holes:
                    # outpaint: the model sees the whole box (existing pixels are the context); a band of the
                    # existing image next to the empty area is partly regenerated too, falling off over
                    # `outpaint_blend` px, and the result is blended back with the same ramp - no hard seam
                    hole_bin = holes > 0.02
                    band = blend_band(hole_bin, float(s.get("outpaint_blend", 64)))
                    if soft:
                        # differential diffusion: mask level = how much may change
                        latent_mask = np.maximum(band, m * strength)
                        denoise = 1.0
                        hard = np.maximum(hole_bin.astype(np.float32), (m > 0.02).astype(np.float32))
                    else:
                        hard = np.maximum((band >= 0.5).astype(np.float32), (m > 0.02).astype(np.float32))
                        latent_mask, denoise = hard, strength
                        if strength < 0.95:
                            job.warnings.append("Empty areas in the box fill best at strength 1.0 "
                                                "(or enable soft inpainting).")
                else:
                    hard = (m > 0.02).astype(np.float32)
                    latent_mask, denoise = (m if soft else hard), strength
                mi = to_mask_img(latent_mask)
                ci = to_mask_img(hard if band is None else (m > 0.02).astype(np.float32))
                if blur > 0:
                    # grow slightly, then feather, so the seam sits outside the painted area
                    grow = max(3, int(blur) | 1)
                    ci = ci.filter(ImageFilter.MaxFilter(grow)).filter(ImageFilter.GaussianBlur(blur))
                    if band is None:
                        mi = mi.filter(ImageFilter.MaxFilter(grow)).filter(ImageFilter.GaussianBlur(blur / 2))
                if band is not None:      # composite: the outpainted area fades into the existing image
                    ci = to_mask_img(np.maximum(np.asarray(ci, np.float32) / 255.0, band))
                comp_mask = ci
                init_rgb = fill_holes(init) if has_holes else init.convert("RGB")
                job.init_rgba = init
                p_mask = comfy.upload_image(mi.resize(gsize, Image.BILINEAR).convert("RGB"), f"{tag}_mask.png")
                p_init = comfy.upload_image(init_rgb.resize(gsize, Image.LANCZOS), f"{tag}_init.png")
            elif strength < 0.999:
                mode, denoise = "img2img", strength
                init_rgb = init.convert("RGB")
                p_init = comfy.upload_image(init_rgb.resize(gsize, Image.LANCZOS), f"{tag}_init.png")
    # MiniMax H3: what is in the box is <Picture 1>, the picture to edit, also at strength 1 (an instruction edits it)
    p_source = None
    # MOSS Edit: the same, the picture in the box is image 1
    moss_mod = (s.get("moss_ref_on", "snapref") or "") if fam_key == "moss" else None
    moss_edit = moss_mod == "edit"
    if ((fam.get("h3") and s.get("h3_box", True) is not False) or (moss_edit and s.get("moss_edit_box", True) is not False)) and init is not None and p_init is None \
            and np.asarray(init.getchannel("A")).max() > 1:
        mode = "edit"
        source = init.convert("RGB")
        # MiniMax H3 shifts the colours (darker shadows, yellower skin): the opposite is done to what it gets, and what is
        # still different afterwards is taken out in _deliver (see h3color.py)
        if fam.get("h3") and s.get("h3_even", True) is not False:
            how, amount = s.get("h3_even_how") or "both", min(1.5, max(0.0, float(1 if s.get("h3_even_amount") in (None, "") else s["h3_even_amount"])))
            if how != "before" and amount:
                job.even_after = (source, min(1.0, amount), s.get("h3_even_keep", True) is not False)
            if how != "after" and amount:
                source = h3color.before(source, "fast" if fam["h3"] == "fast" else "full", amount)
        p_source = comfy.upload_image(source.resize(gsize, Image.LANCZOS), f"{tag}_source.png")

    # ---- regional prompts, control layers, references ---------------------
    # regional prompts: masks are made mutually exclusive first (see exclusive_masks)
    cands = []
    for i, r in enumerate(req.get("regions", [])):
        ra = alpha_of(decode_data_url(r.get("mask")), gsize)
        ref = decode_data_url(r.get("ref"))
        if ra is None or ra.max() < 0.02 or not ((r.get("prompt") or "").strip() or (r.get("negative") or "").strip() or ref is not None):
            continue
        cands.append((i, r, ra, ref))
    regions, hard_kept = [], []
    excl = exclusive_masks([c[2] for c in cands], gsize, mult)
    # regional attention (MOSS-Image, UnstableAI's node pack): one prediction, the painted masks as they are -
    # where regions overlap, that area reads both prompts
    dit_attn = workflows.dit_region_attention(comfy, fam_key, s.get("region_method") or "auto")
    for (i, r, ra, ref), m in zip(cands, excl):
        if dit_attn and (r.get("prompt") or "").strip():
            m = (ra >= 0.5).astype(np.uint8) if not m.any() else m        # covered by an upper region: still its own prompt
        if not m.any():
            job.warnings.append(f"Region \"{r.get('name') or i + 1}\" has no area of its own: other regions cover all of it, "
                                f"or it is too small for this model's {mult} px grid; skipped.")
            continue
        entry = {"name": r.get("name") or f"region {i + 1}", "prompt": r.get("prompt") or "", "negative": (r.get("negative") or "").strip(), "strength": r.get("strength", 1.0),
                 "mask": comfy.upload_image(Image.fromarray(m * 255).convert("RGB"), f"{tag}_region{i}.png")}
        if dit_attn:
            entry["attn_mask"] = comfy.upload_image(Image.fromarray((np.clip(ra, 0, 1) * 255 + 0.5).astype(np.uint8)).convert("RGB"),
                                                    f"{tag}_regionattn{i}.png")
        if ref is not None:
            ref = ref.convert("RGB")
            ref.thumbnail((2048, 2048), Image.LANCZOS)
            entry.update(ref=comfy.upload_image(ref, f"{tag}_regionref{i}.png"), ref_weight=r.get("ref_weight", 0.8),
                         ref_mode=r.get("ref_mode") or "full", ref_enc=r.get("ref_enc") or "vit_h_plus",
                         ref_ipa=r.get("ref_ipa") or None, ref_clipv=r.get("ref_clipv") or None,
                         ref_w_style=r.get("ref_w_style"), ref_w_comp=r.get("ref_w_comp"),
                         ref_start=r.get("ref_start", 0.0), ref_end=r.get("ref_end", 1.0))
        regions.append(entry)
        hard_kept.append(m)
    # mask blending: soft edges made on the server so they still exclude each other (see soft_exclusive_masks);
    # attention masking keeps using the hard masks above
    region_bg = None
    if regions:
        soft, bgm = soft_exclusive_masks(hard_kept, [bool((r.get("prompt") or "").strip()) for r in regions],
                                         max(0, min(64, int(s.get("region_feather", 16) or 0))))
        pos_entries = [r for r in regions if (r.get("prompt") or "").strip()]
        for k, (r, sm) in enumerate(zip(pos_entries, soft)):
            r["soft_mask"] = comfy.upload_image(Image.fromarray((sm * 255 + 0.5).astype(np.uint8)).convert("RGB"), f"{tag}_regionsoft{k}.png")
        if bgm is not None and pos_entries:
            region_bg = comfy.upload_image(Image.fromarray((bgm * 255 + 0.5).astype(np.uint8)).convert("RGB"), f"{tag}_regionbg.png")
    controls = []
    for i, c in enumerate(req.get("controls", [])):
        img = decode_data_url(c.get("image"))
        if img is None or not c.get("model"):
            continue
        img = img.convert("RGBA").resize(gsize, Image.LANCZOS)
        cov = np.asarray(img.getchannel("A"), dtype=np.float32) / 255.0
        if cov.max() < 0.02:
            continue
        flat = Image.new("RGB", gsize, (0, 0, 0))
        flat.paste(img, (0, 0), img)
        if raw_picture(c, flat) and fam_key in ("sd15", "sdxl", "sdxl_vpred", "illustrious"):
            job.warnings.append(f"ControlNet layer \"{c.get('name') or i + 1}\" sends the original colour picture, not a map: its Preprocessor is 'none'. "
                                "Pick a preprocessor in the layer's settings.")
        if fam_key in workflows.SDXL_KEYS:
            flat = clean_lines(flat, f"{c.get('union_type') or ''} {c.get('model') or ''}")
        entry = dict(c, image=comfy.upload_image(flat, f"{tag}_control{i}.png"))
        controls.append(entry)
    refs = []
    anima_ref = fam_key == "anima" and (fam.get("features") or {}).get("reference") == "anima_ref"
    keep_alpha = moss_mod == "snapref"          # SnapRef Moss: transparency = the character
    calm = calm_amount(s, "anima" if anima_ref else "moss" if keep_alpha else "ipa" if (fam.get("features") or {}).get("reference") == "ipadapter" else "")
    ref_pics = []
    for i, r in enumerate(req.get("refs", []) if moss_mod != "" else []):         # "": both MOSS modules are off
        img = decode_data_url(r.get("image"))
        if img is None:
            continue
        alpha = False
        if keep_alpha and img.mode in ("RGBA", "LA", "PA") or (keep_alpha and "transparency" in img.info):
            img = img.convert("RGBA")
            a = img.getchannel("A")
            alpha = a.getextrema()[0] < 250
            r = dict(r, alpha=alpha)
        elif moss_edit and img.mode in ("RGBA", "LA", "PA"):         # see-through parts are white, not whatever is under them
            img = img.convert("RGBA")
            flat = Image.new("RGB", img.size, (255, 255, 255))
            flat.paste(img, (0, 0), img)
            img = flat
        img = img.convert("RGBA") if alpha else img.convert("RGB")
        img.thumbnail((2048, 2048), Image.LANCZOS)
        ref_pics.append((weaken_vibrance(img, calm), r))
    if keep_alpha:          # MOSS-Image: a role per picture as well. Style reads the whole picture: no transparency
        for i, (im, r) in enumerate(ref_pics):
            role = workflows.ref_role(r, s.get("moss_ref_keep") or "char")
            if role == "style" and r.get("alpha"):
                flat = Image.new("RGB", im.size, (255, 255, 255))
                flat.paste(im, (0, 0), im)
                im, r = flat, dict(r, alpha=False)
            ref_pics[i] = (im, dict(r, keep=role))
    if anima_ref:           # what each picture gives (older projects: one setting for all)
        ref_pics = [(im, dict(r, keep=workflows.ref_role(r, s.get("anima_ref_keep")))) for im, r in ref_pics]
    chars = [x for x in ref_pics if anima_ref and x[1]["keep"] != "style"]
    two_native = bool(anima_ref and s.get("anima_ref_multi") == "two" and s.get("anima_ref_engine") != "adapter" and chars
                      and workflows.snapref_two(comfy))
    if two_native:          # SnapRef v3 reads one picture of each character: nothing to stitch, no left / right
        if not re.search(r"\b(2girls|2boys|1boy, 1girl|1girl, 1boy|two)\b", s.get("positive", ""), re.I):
            job.warnings.append("Two characters: write 2girls, 2boys or 1girl, 1boy in the prompt."
                                + (" With one picture, the other character's tags too." if len(chars) < 2 else ""))
    elif s.get("anima_ref_multi") == "two" and len(chars) >= 2:
        # two different characters: side by side in one reference (left / right), as the adapters were trained;
        # style pictures stay on their own
        (a_img, a_r), (b_img, b_r) = chars[0], chars[1]
        if a_r["keep"] != b_r["keep"]:
            job.warnings.append("Two characters are read as one picture: both use the left one's role.")
        h = min(a_img.height, b_img.height)
        a_img = a_img.resize((round(a_img.width * h / a_img.height), h), Image.LANCZOS)
        b_img = b_img.resize((round(b_img.width * h / b_img.height), h), Image.LANCZOS)
        both = Image.new("RGB", (a_img.width + b_img.width, h), (255, 255, 255))
        both.paste(a_img, (0, 0))
        both.paste(b_img, (a_img.width, 0))
        w = (float(a_r.get("weight", 1.0) or 0) + float(b_r.get("weight", 1.0) or 0)) / 2
        ref_pics = [(both, dict(a_r, weight=w))] + [x for x in ref_pics if x[1]["keep"] == "style"]
        if not re.search(r"\b(2girls|2boys|1boy, 1girl|1girl, 1boy|two)\b", s.get("positive", ""), re.I):
            job.warnings.append("Two characters: write 2girls (or 1boy, 1girl) and who is on the left and who is on the "
                                "right in the prompt, and use a landscape size.")
    for i, (img, r) in enumerate(ref_pics):
        refs.append({"image": comfy.upload_image(img, f"{tag}_ref{i}.png"), "weight": r.get("weight", 0.8), "alpha": bool(r.get("alpha")),
                     **({"keep": r["keep"]} if anima_ref or keep_alpha else {}),
                     "enc": r.get("enc") or "vit_h_plus", "mode": r.get("mode") or "full",
                     "ipa": r.get("ipa") or None, "clipv": r.get("clipv") or None,
                     "w_style": r.get("w_style"), "w_comp": r.get("w_comp"), "start": r.get("start", 0.0), "end": r.get("end", 1.0)})
    if anima_ref and refs:
        _anima_ref_warnings(job, s, mode, [r["keep"] for r in refs])

    seed = int(s.get("seed", 0))
    if s.get("random_seed", True) or seed < 0:
        seed = random.randint(0, 2**48)
    count = max(1, min(64, int(s.get("count", 1) or 1)))
    params = {
        "model": s.get("model"), "clip": s.get("clip"), "clip_type": s.get("clip_type") or None,
        "vae": s.get("vae") or None, "loras": s.get("loras", []),
        "positive": rgba_prompt(s, s.get("positive", "")), "negative": s.get("negative", ""),
        "steps": s.get("steps", 20), "cfg": s.get("cfg", 5), "sampler": s.get("sampler"),
        "scheduler": s.get("scheduler"), "seed": seed, "denoise": denoise, "batch": 1,
        "width": gw, "height": gh, "clip_skip": s.get("clip_skip", 0), "rescale_cfg": s.get("rescale_cfg", 0),
        "shift": s.get("shift", 0), "diffdiff": soft, "init": p_init, "mask": p_mask,
        "degrid": {"on": s.get("degrid", True) is not False, "mode": s.get("degrid_mode") or "auto",
                   "limit": s.get("degrid_limit"), "skip": s.get("degrid_skip", True) is not False},
        "regions": regions, "region_root": s.get("region_root", True), "region_method": s.get("region_method", "auto"),
        "region_feather": s.get("region_feather", 16), "region_bg": region_bg,
        "controls": controls, "cn_sampling": True, "refs": refs, "edit_source": p_source,
        "pboxes": pboxes_mod.clean(req.get("pboxes")),
        "h3_pe": bool(s.get("h3_pe", True)) if fam.get("h3") else False,
        "h3_box": s.get("h3_box", True) is not False,
        "h3_pe_tokens": s.get("h3_pe_tokens"), "h3_pe_think": s.get("h3_pe_think", True) is not False,
        "anima_ref": {"engine": s.get("anima_ref_engine"), "keep": s.get("anima_ref_keep"),
                      "likeness": s.get("anima_ref_likeness"), "caption": s.get("anima_ref_caption"),
                      "guidance": s.get("anima_ref_guidance"), "fidelity": s.get("anima_ref_fidelity"),
                      "end": s.get("anima_ref_end"), "mp": s.get("anima_ref_mp"), "two": two_native},
        "moss_ref": {"strength": s.get("moss_ref_strength", 1.0), "fidelity": s.get("moss_ref_fidelity", 1.0),
                     "background": s.get("moss_ref_bg") or "auto", "slg": s.get("moss_ref_slg", True) is not False,
                     "adapter": s.get("moss_ref_adapter") or None, "multi": s.get("moss_ref_multi") or "same",
                     "char": s.get("moss_ref_char", 1.0), "style": s.get("moss_ref_style", 1.0)},
        "moss_edit": {"box": s.get("moss_edit_box", True) is not False, "lora": s.get("moss_edit_lora") or None,
                      "strength": s.get("moss_edit_strength", 1.0), "format": s.get("moss_edit_format"),
                      "slg": s.get("moss_edit_slg", True) is not False} if moss_edit else None,
        "krea2_edit": {"use": s.get("krea2_ref_use") or "identity", "boost": s.get("krea2_ref_boost"),
                       "position": s.get("krea2_ref_pos") or "beside", "grounding": s.get("krea2_ref_ground"),
                       "lora": s.get("krea2_ref_lora", True) is not False},
    }
    def build_for(s_i):
        """Graph for one image of the series: seed s_i, dynamic prompts resolved with that seed."""
        p = dict(params, seed=s_i,
                 positive=resolve_dynamic(params["positive"], s_i, "positive"),
                 negative=resolve_dynamic(params["negative"], s_i, "negative"),
                 regions=[dict(r, prompt=resolve_dynamic(r["prompt"], s_i, f"region{k}"))
                          for k, r in enumerate(params["regions"])])
        extra = {}
        if p["pboxes"]:     # prompt boxes: Krea 2's JSON layout caption, or a placement sentence
            p["pboxes"] = [dict(b, text=resolve_dynamic(b["text"], s_i, f"pbox{k}")) for k, b in enumerate(p["pboxes"])]
            extra = {"prompt_boxes": p["pboxes"], "prompt_sent": pboxes_mod.apply(fam, p["positive"], p["pboxes"], s)}
        gr, on, wr = workflows.build(comfy, fam_key, fam, dict(p, positive=extra["prompt_sent"]) if extra else p)
        return gr, on, wr, dict(extra, positive=p["positive"], negative=p["negative"],
                                region_prompts=[r["prompt"] for r in p["regions"]])

    graph, out_node, warns, _ = build_for(seed)
    job.warnings += warns
    job.graph = graph
    if job.dry:
        job.status = "built"
        return
    if job.cancel:
        job.status = "cancelled"
        return

    # ---- results: back into the bounding box + on disk -----------------------
    meta_base = {
        "app": "UnstableAI", "family": fam_key, "family_label": fam["label"], "mode": mode,
        "model": params["model"], "clip": params["clip"], "vae": params["vae"],
        "positive": params["positive"], "negative": params["negative"],
        "positive_template": params["positive"] if "{" in (params["positive"] or "") else None,
        "loras": [{"name": l["name"], "weight": l.get("weight", 1.0)} for l in params["loras"]
                  if l.get("enabled", True) and l.get("name")],
        "cfg": params["cfg"], "steps": params["steps"], "sampler": params["sampler"],
        "scheduler": params["scheduler"], "denoise": denoise, "strength": strength,
        "clip_skip": params["clip_skip"], "rescale_cfg": params["rescale_cfg"], "shift": params["shift"],
        "bbox": {"x": int(bbox["x"]), "y": int(bbox["y"]), "w": bw, "h": bh},
        "generation_size": {"w": gw, "h": gh},
        "regions": [{"prompt": r["prompt"], "strength": r["strength"],
                     **({"reference": {"weight": r["ref_weight"], "influence": r["ref_mode"], "encoder": r["ref_enc"]}}
                        if r.get("ref") else {})} for r in regions],
        "controls": [{k: c.get(k) for k in ("model", "preprocessor", "strength", "start", "end", "union_type")}
                     for c in controls],
        **({"prompt_boxes": params["pboxes"]} if params["pboxes"] else {}),
        "references": [{"weight": r["weight"], "keep": r["keep"]} if r.get("keep") else
                       {"weight": r["weight"], "influence": r["mode"], "encoder": r["enc"],
                        **({"ip_adapter": r["ipa"], "clip_vision": r["clipv"]} if r.get("ipa") else {})} for r in refs],
        "tab": req.get("kind") or "canvas",
        "settings": editor_settings(s),
    }
    if s.get("fd_on") and req.get("kind", "canvas") in ("canvas", "generate"):        # Face Detailer: between the pictures of the run
        from . import faces
        faces.prepare(job, comfy, families, req)
    _run_series(job, comfy, cfg, build_for, meta_base, (bw, bh), seed, count, comp_mask, init_rgb)


# ---- keep recently used models in RAM (Preferences > Memory) -------------------------------------------
# ComfyUI caches node results only for nodes that are part of the CURRENT prompt; when you switch models
# the previous loaders' results are dropped and the files are read from disk again next time. So the
# loader nodes of the last N model sets are added to every prompt, unconnected: they never run, but
# their cached results (the loaded models, offloaded to RAM when VRAM is needed) stay alive. Going back
# to one of those models then skips the disk load. Free VRAM clears them like everything else.
RAM_KEEP = {"enabled": False, "count": 2}
_RECENT = []            # newest first: [[(class_type, inputs), ...], ...] one entry per model set
LOADERS = {"CheckpointLoaderSimple", "CheckpointLoader", "UNETLoader", "CLIPLoader", "DualCLIPLoader", "TripleCLIPLoader",
           "QuadrupleCLIPLoader", "VAELoader", "ModelPatchLoader", "ControlNetLoader", "IPAdapterModelLoader",
           "CLIPVisionLoader", "UpscaleModelLoader", "UnetLoaderGGUF", "CLIPLoaderGGUF", "DualCLIPLoaderGGUF"}


def configure_ram_keep(cfg):
    RAM_KEEP["enabled"] = bool(cfg.get("keep_models_in_ram", False))
    RAM_KEEP["count"] = max(1, min(8, int(cfg.get("keep_models_count", 2) or 2)))


def _loader_set(graph):
    out = []
    for n in graph.values():
        if n.get("class_type") in LOADERS and not any(_is_link_value(v) for v in n.get("inputs", {}).values()):
            out.append((n["class_type"], json.dumps(n["inputs"], sort_keys=True)))
    return sorted(set(out))


def _is_link_value(v):
    return isinstance(v, list) and len(v) == 2 and isinstance(v[0], str) and isinstance(v[1], int)


def _models_switch(graph):
    """True when this prompt uses other model files than the previous one."""
    cur = _loader_set(graph)
    return bool(cur) and bool(_RECENT) and cur != _RECENT[0]


def keep_image_model(graph):
    """A short SAM run between two generations: the loaders of the image model come along (unconnected, so they don't run) and
    ComfyUI keeps that model in RAM / VRAM instead of reading it from disk again."""
    g = dict(graph)
    for n, (cls, inp) in enumerate(_RECENT[0] if _RECENT else []):
        g[f"keepmodel_{n}"] = {"class_type": cls, "inputs": json.loads(inp), "_meta": {"title": "kept loaded (UnstableAI)"}}
    return g


def _with_keepalive(graph, sam=None):
    """Remember this prompt's models; add the loaders of the previous model sets (unconnected).
    sam: (the SAM checkpoint, does it run on the CPU?) when the Face Detailer needs it again right after this prompt."""
    cur = _loader_set(graph)
    if cur:
        if cur in _RECENT:
            _RECENT.remove(cur)
        _RECENT.insert(0, cur)
        del _RECENT[RAM_KEEP["count"] + 1:]
    g = dict(graph)
    if sam and sam[0]:
        g["keepsam"] = {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": sam[0]}, "_meta": {"title": "SAM kept in RAM (UnstableAI)"}}
        if sam[1]:                      # its copy for the CPU too
            g["keepsamcpu"] = {"class_type": "SelectModelDevice", "inputs": {"model": ["keepsam", 0], "device": "cpu"}, "_meta": {"title": "SAM kept in RAM (UnstableAI)"}}
    if not RAM_KEEP["enabled"]:
        return g
    have = set(cur)
    n = 0
    for model_set in _RECENT[1:RAM_KEEP["count"] + 1]:
        for cls, inp in model_set:
            if (cls, inp) in have:
                continue
            have.add((cls, inp))
            n += 1
            g[f"keepalive_{n}"] = {"class_type": cls, "inputs": json.loads(inp), "_meta": {"title": "kept in RAM (UnstableAI)"}}
    return g


def recent_models():
    """For Preferences: the model files currently kept (besides the ones in use)."""
    out = []
    for model_set in _RECENT[1:RAM_KEEP["count"] + 1]:
        names = []
        for cls, inp in model_set:
            d = json.loads(inp)
            v = next((d[k] for k in ("ckpt_name", "unet_name", "clip_name", "clip_name1", "vae_name", "name",
                                     "control_net_name", "ipadapter_file", "model_name") if k in d), None)
            if v:
                names.append(v)
        out.append(names)
    return out


def _queue_and_wait(job, comfy, graph, out_node, want="images", stop_when=None):
    """Queue the graph, follow progress, return the output entries (images, or e.g. "text"); None if cancelled.
    stop_when(text): for text generation - ComfyUI streams the text written so far; once stop_when says the answer
    is complete (a model that never emits its stop token runs on to the token limit, again and again), the
    generation is interrupted and the streamed text is the result."""
    # ---- queue + progress ----------------------------------------------------
    client_id = uuid.uuid4().hex
    LAST.update(graph=graph, time=time.time())
    ws = None
    try:
        import websocket
        ws = websocket.create_connection(f"{comfy.ws_url}?clientId={client_id}", timeout=5)
        ws.settimeout(1.0)
    except Exception:  # noqa: BLE001
        ws = None   # progress falls back to polling /history
    pm = getattr(job, "preview_method", "auto") or "auto"
    if _models_switch(graph):
        # other models than last time: move the previous ones out of VRAM first (kept in RAM by ComfyUI's
        # cache), so the new model loads fully onto the GPU instead of being streamed from RAM every step
        comfy.unload_models()
    job.pid = comfy.queue(_with_keepalive(graph, getattr(job, "keep_sam", None)), client_id, None if pm == "default" else {"preview_method": pm})
    job.status = "queued"
    hist, last_poll, finished = None, 0.0, False
    while True:
        if job.cancel:
            comfy.interrupt(job.pid)
            job.status = "cancelled"
            break
        if ws is not None:
            try:
                msg = ws.recv()
                if isinstance(msg, bytes):
                    if len(msg) > 8 and struct.unpack(">I", msg[:4])[0] == 3 and stop_when is not None:
                        n = struct.unpack(">I", msg[4:8])[0]
                        text = msg[8 + n:].decode("utf-8", "replace")
                        job.stream_text = text
                        if text and stop_when(text):
                            comfy.interrupt(job.pid)
                            job.stopped_early = True
                            break
                    elif len(msg) > 8 and struct.unpack(">I", msg[:4])[0] == 1:
                        fmt = "png" if struct.unpack(">I", msg[4:8])[0] == 2 else "jpeg"
                        job.preview = f"data:image/{fmt};base64," + base64.b64encode(msg[8:]).decode()
                        job.preview_tile = job.tile
                elif msg:
                    m = json.loads(msg)
                    d = m.get("data", {})
                    if d.get("prompt_id") in (None, job.pid):
                        t = m.get("type")
                        if t == "progress":
                            v = d.get("value", 0)
                            if job.node in ("KSampler", "KSamplerAdvanced", "SamplerCustomAdvanced", "SamplerCustom"):
                                last = getattr(job, "_sstep", 0)
                                if last and (v < last or d.get("max") == 1):      # the sampler started over: next tile of the list
                                    job.tile += 1
                                job._sstep = v
                            job.status, job.step, job.max = "running", v, d.get("max", 0)
                        elif t == "executing":
                            if d.get("node") is None and d.get("prompt_id") == job.pid:
                                finished = True
                            else:
                                job.status = "running"
                                job.node = graph.get(str(d.get("node")), {}).get("class_type", "")
                        elif t == "execution_cached":
                            job.cached = set(str(n) for n in (d.get("nodes") or []))
                        elif t in ("execution_success", "execution_error", "execution_interrupted"):
                            finished = True
            except Exception as e:  # noqa: BLE001
                if e.__class__.__name__ != "WebSocketTimeoutException":
                    ws = None
        else:
            time.sleep(0.5)
        now = time.time()
        if finished or now - last_poll > (3.0 if ws is not None else 0.7):
            last_poll = now
            hist = comfy.history(job.pid)
            if hist and (hist.get("outputs") or hist.get("status", {}).get("completed")
                         or hist.get("status", {}).get("status_str") == "error"):
                break
            if finished and not hist:
                time.sleep(0.2)
    if ws is not None:
        try:
            ws.close()
        except Exception:  # noqa: BLE001
            pass
    if job.cancel:                      # ComfyUI may have reported the interruption before the loop above noticed the Cancel
        job.status = "cancelled"
        return None
    if getattr(job, "stopped_early", False):
        job.stopped_early = False
        return [job.stream_text]
    if _interrupted(hist):              # stopped in ComfyUI itself (its own Cancel button)
        job.cancel, job.status = True, "cancelled"
        return None
    _raise_history_error(hist)
    files = (hist.get("outputs", {}).get(out_node) or {}).get(want) or []
    if not files:
        raise ComfyError("ComfyUI finished without returning an image." if want == "images" else f"ComfyUI returned no {want}.")
    return files


def _where(tb):
    """The most telling place in a ComfyUI traceback: the deepest frame in a custom node pack,
    otherwise the deepest frame of ComfyUI itself - as 'pack or file:line'."""
    frames = []
    for chunk in tb or []:
        for m in re.finditer(r'File "([^"]+)", line (\d+), in (\S+)', str(chunk)):
            frames.append((m.group(1).replace("\\", "/"), m.group(2), m.group(3)))
    if not frames:
        return ""
    custom = [f for f in frames if "/custom_nodes/" in f[0]]
    path, line, fn = (custom or frames)[-1]
    if "/custom_nodes/" in path:
        rest = path.split("/custom_nodes/", 1)[1]
        pack = rest.split("/", 1)[0]
        return f"custom node pack \"{pack}\" ({rest.split('/')[-1]}:{line}, {fn})"
    short = "/".join(path.split("/")[-2:])
    return f"{short}:{line} ({fn})"


def _save_failed(d):
    """Keep the graph of a failed run (outputs/workflows/failed_<time>.json) with ComfyUI's traceback."""
    try:
        g = LAST.get("graph")
        if not g:
            return None
        folder = config.output_dir(config.load()) / "workflows"
        folder.mkdir(parents=True, exist_ok=True)
        f = folder / f"failed_{time.strftime('%Y%m%d_%H%M%S')}.json"
        f.write_text(json.dumps({"error": {k: d.get(k) for k in ("node_id", "node_type", "exception_type", "exception_message")},
                                 "traceback": d.get("traceback"), "prompt": g}, indent=1), encoding="utf-8")
        return f
    except Exception:  # noqa: BLE001
        return None


def _interrupted(hist):
    return any(m and m[0] == "execution_interrupted" for m in (hist or {}).get("status", {}).get("messages", []))


def _raise_history_error(hist):
    st = hist.get("status", {})
    if st.get("status_str") == "error":
        msg = "Generation terminated by user." if _interrupted(hist) else "ComfyUI reported an error."
        for m in st.get("messages", []):
            if m and m[0] == "execution_error":
                d = m[1]
                msg = f"{d.get('node_type', 'node')}: {d.get('exception_message', '').strip()}"
                where = _where(d.get("traceback"))
                if where:
                    msg += f"  – raised in {where}"
                saved = _save_failed(d)
                print(f"[ComfyUI error] {msg}\n" + "".join(str(x) for x in (d.get("traceback") or [])))
                if saved:
                    print(f"[ComfyUI error] graph of this run saved to {saved}")
        raise ComfyError(msg)


def build_only(comfy, cfg, families, req):
    """Run the preparation and graph building synchronously without queueing (workflow preview)."""
    job = Job()
    job.dry = True
    _run(job, comfy, cfg, families, req)
    if job.error:
        raise ComfyError(job.error)
    return job.graph, job.warnings


def clean_lines(img, kind):
    """Almost black noise in a line map to pure black (below 12 of 255): SDXL ControlNets take it for lines. Other maps stay."""
    if not re.search(r"canny|line|scribble|sketch|contour", kind, re.I) or re.search(r"depth$", kind.strip().split(" ")[0], re.I):
        return img
    a = np.asarray(img.convert("RGB")).copy()
    a[a.max(axis=2) < 12] = 0
    return Image.fromarray(a)


def raw_picture(c, img):
    """A ControlNet for lines or depth that is about to get a coloured picture as it is? Those maps are black, white and grey."""
    if (c.get("preprocessor") or "none") != "none":
        return False
    kind = f"{c.get('union_type') or ''} {c.get('model') or ''}".lower()
    if (c.get("union_type") or "auto") != "auto":
        kind = c["union_type"].lower()
    if not re.search(r"canny|line|scribble|hed|depth|mlsd|contour|softedge", kind) or re.search(r"tile|inpaint|repaint", kind):
        return False
    a = np.asarray(img.resize((64, 64)), dtype=np.int16)
    return float((a.max(axis=2) - a.min(axis=2)).mean()) > 12


def preprocess(comfy, img, pre):
    """Run a ControlNet preprocessor in ComfyUI on one image. Returns RGBA with the source coverage as alpha."""
    img = img.convert("RGBA")
    cover = img.getchannel("A").point(lambda v: 255 if v > 8 else 0)
    flat = Image.new("RGB", img.size, (255, 255, 255))
    flat.paste(img, (0, 0), img)
    name = comfy.upload_image(flat, f"pre_{uuid.uuid4().hex[:10]}.png")
    g = workflows.Graph(comfy)
    src = workflows.out(g.add("LoadImage", image=name))
    # at the picture's own size: larger or smaller, lines get thinner or thicker
    res = workflows.add_preprocessor(g, comfy, src, pre, min(2048, max(64, min(img.size))))
    if res is None:
        raise ComfyError("This preprocessor needs the comfyui_controlnet_aux node pack.")
    out_node = g.add("PreviewImage", images=res)
    pid = comfy.queue(g.nodes, uuid.uuid4().hex)
    t0, hist = time.time(), None
    while time.time() - t0 < 300:
        hist = comfy.history(pid)
        st = (hist or {}).get("status", {})
        if hist and (hist.get("outputs") or st.get("completed") or st.get("status_str") == "error"):
            break
        time.sleep(0.25)
    else:
        raise ComfyError("Preprocessing timed out.")
    _raise_history_error(hist)
    files = (hist.get("outputs", {}).get(out_node) or {}).get("images") or []
    if not files:
        raise ComfyError("The preprocessor returned no image.")
    f = files[0]
    res_img = Image.open(io.BytesIO(comfy.view(f["filename"], f.get("subfolder", ""), f.get("type", "temp"))))
    res_img = res_img.convert("RGB").resize(img.size, Image.LANCZOS)
    if re.search(r"line_?art", pre, re.I):
        res_img = clean_lines(res_img, "lineart")
    res_img = res_img.convert("RGBA")
    res_img.putalpha(cover)
    return res_img


CALM_DEFAULT = {"anima": True, "moss": False, "ipa": False}


def calm_amount(s, kind):
    """How far the colours of the reference pictures are weakened (0 = not): References > Weaken reference colours."""
    if kind not in CALM_DEFAULT or not s.get(f"ref_calm_{kind}", CALM_DEFAULT[kind]):
        return 0.0
    v = s.get("ref_calm_amount")
    return min(0.8, max(0.0, float(0.3 if v in (None, "") else v)))


def weaken_vibrance(img, amount):
    """Reference adapters (SnapRef above all) return colours stronger than the picture they read - pale ones most (skin and
    white cloth about 1.4 times), strong ones least (red about 1.15 times). This is the opposite, done beforehand:
    pale colours are weakened by `amount`, fully saturated ones by a quarter of it. Brightness, greys and transparency stay."""
    if amount <= 0:
        return img
    alpha = img.getchannel("A") if img.mode == "RGBA" else None
    a = np.asarray(img.convert("RGB"), dtype=np.float32)
    hi = a.max(axis=2, keepdims=True)
    sat = (hi - a.min(axis=2, keepdims=True)) / np.maximum(hi, 1.0)
    y = a @ np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)[:, None]
    out = Image.fromarray(np.clip(y + (a - y) * (1 - amount * (1 - 0.75 * sat)) + 0.5, 0, 255).astype(np.uint8), "RGB")
    if alpha is not None:
        out.putalpha(alpha)
    return out


def editor_settings(s):
    """The tab's settings as stored in each PNG, so 'Reuse settings' / dropping the file restores them."""
    return {k: v for k, v in (s or {}).items() if not str(k).startswith("ast_")}


# ---- what goes INTO a shared picture ----------------------------------------------------------------------
# Pictures travel (forums, Discord, Civitai). The full record stays in the .json next to the picture; the PNG
# itself carries only what describes the generation - prompts, settings, model / LoRA names - and never a file
# path or a file name of another picture: those would show the Windows user name and private file names.
_TEXT_KEYS = {"positive", "negative", "prompt", "positive_template", "text", "desc", "description", "instruction"}
_PATH_KEYS = {"file", "files", "path", "paths", "export_file", "comfy_file", "image_path", "json_path", "psd_path",
              "project", "project_path", "source_file", "dir", "folder", "output_dir", "sidecar"}
_PATH_SUFFIXES = ("_path", "_paths", "_dir", "_file", "_files", "_folder")
_PICTURE_EXT = (".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff", ".psd", ".exr", ".heic", ".avif",
                ".mp4", ".webm", ".mov", ".glb", ".ply", ".obj", ".spz", ".splat", ".ksplat", ".uai")
_ABS_PATH = re.compile(r"^(?:[A-Za-z]:[\\/]|\\\\|/|~[\\/]|file:)", re.I)


META_KEY = "UnstableAI"          # the PNG text chunk with this app's settings
OLD_META_KEYS = ("aiui",)        # what older versions wrote - still read


def read_meta_text(text):
    """This app's settings block from a picture's text chunks (the current name or an older one), or None."""
    for k in (META_KEY,) + OLD_META_KEYS:
        if (text or {}).get(k):
            return text[k]
    return None


def _private(v):
    """A file path, a picture's file name or embedded picture data."""
    if not isinstance(v, str):
        return False
    t = v.strip()
    low = t.lower().replace("\\", "/")
    return bool(t) and (low.startswith("data:") or bool(_ABS_PATH.match(t)) or "/users/" in low or "/home/" in low
                        or low.endswith(_PICTURE_EXT))


def public_meta(meta, sidecar=None):
    """The settings record as written into the picture: everything but paths, picture names and picture data.
    sidecar: where the full record is, relative to the outputs folder (e.g. "2026-12-20/101530_42_ab12.json")."""
    def clean(v, key=""):
        if isinstance(v, dict):
            out = {}
            for k, x in v.items():
                k_ = str(k)
                if k_ in _PATH_KEYS or k_.endswith(_PATH_SUFFIXES):
                    continue
                if k_ not in _TEXT_KEYS and _private(x):
                    continue
                out[k] = clean(x, k_)
            return out
        if isinstance(v, list):
            return [clean(x, key) for x in v if key in _TEXT_KEYS or not _private(x)]
        return v
    out = clean(meta or {})
    if sidecar:
        out["sidecar"] = str(sidecar).replace("\\", "/")
    return out


def public_graph(graph):
    """The ComfyUI prompt as written into the picture: string inputs that are paths emptied. Picture names that
    UnstableAI itself uploaded to ComfyUI (input/UnstableAI/<job>_ref0.png ...) stay - they name nothing of yours."""
    out = {}
    for nid, node in (graph or {}).items():
        if not isinstance(node, dict):
            out[nid] = node
            continue
        ins = {}
        for k, v in (node.get("inputs") or {}).items():
            if isinstance(v, str) and _private(v) and not (v.startswith(("UnstableAI/", "aiui/")) and ".." not in v):
                v = ""
            ins[k] = v
        n = dict(node, inputs=ins)
        n.pop("_meta_path", None)
        out[nid] = n
    return out


def png_info(meta, graph, comfy, sidecar=None):
    """PNG text chunks: 'prompt' + 'workflow' as ComfyUI writes them (drag the file into ComfyUI to load the
    workflow), 'UnstableAI' with this app's settings, 'parameters' in A1111 style - all without file paths
    (public_meta / public_graph); the full record is the .json next to the picture ('sidecar' points to it)."""
    info = PngInfo()
    pub = public_meta(meta, sidecar)
    info.add_text(META_KEY, json.dumps(pub))
    try:
        info.add_text("parameters", a1111_text(pub))
    except Exception:  # noqa: BLE001  (upscale metadata has no full prompt set)
        pass
    if graph:
        g = public_graph(graph)
        info.add_text("prompt", json.dumps(g))
        try:
            info.add_text("workflow", json.dumps(workflows.to_ui(g, comfy)))
        except Exception:  # noqa: BLE001
            pass
    return info


RGBA_HEAD = "This is an RGBA image with transparency."
RGBA_TAIL = "The image has alpha channel and the background is transparent."


def rgba_prompt(s, text):
    """Qwen-Image 2.1 'Transparent background': the model card's trigger sentences around the prompt."""
    if s.get("family") != "qwen21" or not s.get("qwen_rgba"):
        return text
    body = (text or "").strip()
    if not body.startswith(RGBA_HEAD):
        body = f"{RGBA_HEAD} {body}".strip()
    if RGBA_TAIL not in body:
        body = f"{body}\n{RGBA_TAIL}"
    return body


def _open_result(raw):
    """A ComfyUI output as RGB, or RGBA when it really has transparency (e.g. Qwen-Image 2.1 decodes RGBA)."""
    im = Image.open(io.BytesIO(raw))
    if im.mode in ("RGBA", "LA", "PA") or (im.mode == "P" and "transparency" in im.info):
        im = im.convert("RGBA")
        if np.asarray(im.getchannel("A")).min() < 255:
            return im
    return im.convert("RGB")


def _deliver(job, comfy, cfg, files, meta_base, box, seed, comp_mask=None, init_rgb=None, post=None, graph=None):
    """Fetch results, fit them to the bounding box, save files + metadata, hand layers to the canvas."""
    bw, bh = box
    out_dir = None
    stamp = datetime.now()
    if cfg.get("save_generations", True):
        out_dir = config.day_dir(cfg, meta_base.get("tab"), stamp)
    for i, f in enumerate(files):
        raw = comfy.view(f["filename"], f.get("subfolder", ""), f.get("type", "temp"))
        try:
            full = _open_result(raw)
            if post:
                full = post(full)
            if full.size != (bw, bh):
                full = full.resize((bw, bh), Image.LANCZOS)
            even = getattr(job, "even_after", None)
            if even:
                try:
                    full, note = h3color.after(full, *even)
                except Exception as e:  # noqa: BLE001
                    note = None
                    job.warnings.append(f"Matching the original's colours failed ({e}); the picture is as MiniMax H3 made it.")
                if note:
                    meta_base["colors_kept"] = note
                else:
                    meta_base.pop("colors_kept", None)
            if getattr(job, "color_transfer", False) and comp_mask is not None and init_rgb is not None:
                alpha_ch = full.getchannel("A") if full.mode == "RGBA" else None
                try:
                    fixed, note = inpaint_color_match(full, init_rgb, comp_mask)
                except Exception as e:  # noqa: BLE001
                    fixed, note = full, f"it failed ({e})"
                if fixed is not full:
                    full = fixed
                    if alpha_ch is not None:
                        full.putalpha(alpha_ch)
                    meta_base["color_transfer"] = note
                elif i == 0:
                    job.warnings.append("Color transfer skipped: " + note + ".")
            if full.mode == "RGBA":
                # transparent output (Qwen-Image 2.1's VAE decodes RGBA): keep it - the layer and the saved
                # PNG stay transparent instead of showing the colours hidden under the alpha
                if comp_mask is not None and init_rgb is not None:
                    a = np.asarray(full.getchannel("A"), np.float32) * (np.asarray(comp_mask, np.float32) / 255.0)
                    layer = full.copy()
                    layer.putalpha(Image.fromarray((a + 0.5).astype(np.uint8), "L"))
                    # the saved picture goes over the real (transparent) start, not the hole-filled one the model saw
                    base = getattr(job, "init_rgba", None)
                    base = base if base is not None and base.size == layer.size else init_rgb.convert("RGBA")
                    merged = Image.alpha_composite(base, layer)
                else:
                    layer, merged = full, full
            elif comp_mask is not None and init_rgb is not None:
                layer = full.convert("RGBA")
                layer.putalpha(comp_mask)                       # only the regenerated area goes to the new layer
                merged = Image.composite(full, init_rgb, comp_mask)
            else:
                layer, merged = full, full
            meta = dict(meta_base, seed=seed)
            if getattr(job, "face", None):
                from . import faces
                faces.deliver(job, cfg, layer, meta, graph, comfy)
                continue
            made = {"img": merged, "seed": seed, "positive": meta.get("positive"), "negative": meta.get("negative"), "file": None,
                    "changed": comp_mask if init_rgb is not None else None}
            if getattr(job, "detail", None):
                job.detail["made"].append(made)
            if out_dir is not None:
                base = f"{stamp.strftime('%H%M%S')}_{seed}_{job.id[:4]}" + (f"_{i:02d}" if i else "")
                made["file"] = out_dir / f"{base}.png"
                merged.save(out_dir / f"{base}.png", pnginfo=png_info(meta, graph, comfy, f"{out_dir.parent.name}/{out_dir.name}/{base}.json"))
                (out_dir / f"{base}.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
                if cfg.get("save_init_and_mask", True) and i == 0 and not job.images:   # once per series
                    if comp_mask is not None:
                        comp_mask.save(out_dir / f"{base}_mask.png")
                    if init_rgb is not None:
                        init_rgb.save(out_dir / f"{base}_init.png")
                meta["file"] = str(out_dir / f"{base}.png")
            buf = io.BytesIO()
            layer.save(buf, "PNG", compress_level=1)
            job.images.append(buf.getvalue())
            job.meta.append(meta)
        except Exception as e:  # noqa: BLE001
            # anything after ComfyUI finished must never cost the picture: keep it as ComfyUI made it
            _rescue(job, out_dir, stamp, seed, i, raw, meta_base, e)


def _rescue(job, out_dir, stamp, seed, i, raw, meta_base, err):
    """A result could not be finished (an error after ComfyUI was done): save and show it as ComfyUI made it,
    with the error in the warnings, instead of losing it."""
    import traceback
    traceback.print_exc()
    meta = dict(meta_base, seed=seed, rescued=str(err))
    try:
        if out_dir is not None:
            base = f"{stamp.strftime('%H%M%S')}_{seed}_{job.id[:4]}" + (f"_{i:02d}" if i else "") + "_unprocessed"
            try:        # ComfyUI's own PNG carries its full prompt: write it again with the public record only
                Image.open(io.BytesIO(raw)).save(out_dir / f"{base}.png", pnginfo=png_info(meta, None, None, f"{out_dir.parent.name}/{out_dir.name}/{base}.json"))
            except Exception:  # noqa: BLE001
                (out_dir / f"{base}.png").write_bytes(raw)
            (out_dir / f"{base}.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
            meta["file"] = str(out_dir / f"{base}.png")
    except Exception:  # noqa: BLE001
        pass
    job.images.append(raw)
    job.meta.append(meta)
    job.warnings.append(f"Finishing the picture failed ({type(err).__name__}: {err}) – it was kept as ComfyUI made it"
                        + (f" ({meta['file'].replace(chr(92), '/').rsplit('/', 1)[-1]})" if meta.get("file") else "") + ".")


def _set_seed(graph, seed):
    for n in graph.values():
        for k in ("seed", "noise_seed"):
            if isinstance(n["inputs"].get(k), int):
                n["inputs"][k] = seed


def _run_series(job, comfy, cfg, build_for, meta_base, box, seed, count,
                comp_mask=None, init_rgb=None, post=None, seed_mod=None):
    """Run `count` images with seed, seed+1, ...; build_for(seed) returns (graph, output node, warnings,
    metadata overrides) - the graph is rebuilt per image because dynamic prompts depend on the seed.
    Each result is available as soon as it is done."""
    job.total = count
    for i in range(count):
        if job.cancel:
            job.status = "cancelled"
            return
        s_i = seed + i
        if seed_mod:
            s_i %= seed_mod
        graph, out_node, _w, extra = build_for(s_i)
        _set_seed(graph, s_i)
        job.index, job.step, job.max, job.tile, job.preview_tile, job._sstep = i, 0, 0, 0, 0, 0
        try:
            files = _queue_and_wait(job, comfy, graph, out_node)
        except ComfyError as e:
            # soft inpainting (DifferentialDiffusion) does not work with this model's sampling:
            # switch it off for this model family and run the image again without it
            dd = any(n.get("class_type") == "DifferentialDiffusion" for n in graph.values())
            if not (dd and "Boolean value of Tensor" in str(e) and "differential_diffusion" in str(e)):
                raise
            workflows.NO_SOFT_INPAINT.add(meta_base.get("family_label"))
            job.warnings.append(f"Soft inpaint edges do not work with {meta_base.get('family_label')}; "
                                "this image was made with a plain inpaint mask (soft edges stay off for this model).")
            graph, out_node, _w, extra = build_for(s_i)
            _set_seed(graph, s_i)
            files = _queue_and_wait(job, comfy, graph, out_node)
        if files is None:
            return      # cancelled; results so far stay available
        meta = dict(meta_base, index=i, first_seed=seed, count=count)
        for k, v in (extra or {}).items():
            if k == "region_prompts":
                meta["regions"] = [dict(r, prompt=v[j]) if j < len(v) else r for j, r in enumerate(meta.get("regions", []))]
            else:
                meta[k] = v
        _deliver(job, comfy, cfg, files, meta, box, s_i, comp_mask, init_rgb, post, graph=graph)
        if getattr(job, "detail", None):
            from . import faces
            faces.after_picture(job, comfy, cfg, i, count)
            if job.cancel:
                job.status = "cancelled"
                return
    job.step, job.status = job.max, "done"


def _run_anima_restyle(job, comfy, cfg, req):
    """Content = what is inside the box, style = first enabled reference. Output is fixed at 1024 x 1024
    by the node, so the box is letterboxed into a square and the result is cropped back."""
    s, bbox = req["settings"], req["bbox"]
    bw, bh = int(bbox["w"]), int(bbox["h"])
    init = decode_data_url(req.get("init"))
    if init is None or np.asarray(init.convert("RGBA").getchannel("A")).max() < 2:
        raise ComfyError("Restyle needs an image inside the bounding box (raster layer).")
    refs = [r for r in req.get("refs", []) if r.get("image")]
    if not refs:
        raise ComfyError("Restyle needs a style image: add one under Image references.")
    init = init.convert("RGBA").resize((bw, bh), Image.LANCZOS) if init.size != (bw, bh) else init.convert("RGBA")
    init_rgb = Image.new("RGB", (bw, bh), (128, 128, 128))
    init_rgb.paste(init, (0, 0), init)
    side = max(bw, bh)
    ox, oy = (side - bw) // 2, (side - bh) // 2
    square = Image.new("RGB", (side, side), (128, 128, 128))
    square.paste(init_rgb, (ox, oy))
    content = comfy.upload_image(square.resize((1024, 1024), Image.LANCZOS), f"{job.id}_content.png")
    style_img = decode_data_url(refs[0]["image"]).convert("RGB")
    style_img.thumbnail((2048, 2048), Image.LANCZOS)
    style = comfy.upload_image(style_img, f"{job.id}_style.png")
    seed = int(s.get("seed", 0))
    if s.get("random_seed", True) or seed < 0:
        seed = random.randint(0, 2 ** 31 - 1)
    paths = {"base_model": s.get("ast_base"), "vae_model": s.get("ast_vae"),
             "text_encoder": s.get("ast_te"), "lora_file": s.get("ast_lora")}
    graph, out_node, warns = workflows.build_anima_restyle(comfy, content, style, paths, seed, s.get("steps", 30))
    job.warnings += warns
    job.graph = graph
    if job.dry:
        job.status = "built"
        return
    # an inpaint mask limits the restyle to the painted area
    comp_mask = None
    mask_a = alpha_of(decode_data_url(req.get("mask")), (bw, bh))
    if mask_a is not None and mask_a.max() > 0.02:
        blur = float(s.get("mask_blur", 8))
        comp_mask = to_mask_img((mask_a > 0.02).astype(np.float32))
        if blur > 0:
            comp_mask = comp_mask.filter(ImageFilter.MaxFilter(max(3, int(blur) | 1))).filter(ImageFilter.GaussianBlur(blur))
    def crop_back(img):
        k = img.width / side
        return img.crop((round(ox * k), round(oy * k), round((ox + bw) * k), round((oy + bh) * k)))

    meta = {"app": "UnstableAI", "family": "anima", "family_label": "Anima 1.0", "mode": "restyle",
            "model": paths["base_model"], "clip": paths["text_encoder"], "vae": paths["vae_model"],
            "positive": "", "negative": "", "loras": [{"name": paths["lora_file"], "weight": 1.0}],
            "cfg": None, "steps": s.get("steps", 30), "sampler": "node default", "scheduler": "node default",
            "denoise": 1.0, "bbox": {"x": int(bbox["x"]), "y": int(bbox["y"]), "w": bw, "h": bh},
            "generation_size": {"w": 1024, "h": 1024}, "regions": [], "controls": [], "references": 1,
            "tab": req.get("kind") or "canvas", "settings": editor_settings(s)}
    count = max(1, min(64, int(s.get("count", 1) or 1)))
    _run_series(job, comfy, cfg, lambda s_i: (graph, out_node, [], {}), meta, (bw, bh), seed, count, comp_mask,
                init_rgb if comp_mask is not None else None, post=crop_back, seed_mod=2 ** 31)


def a1111_text(m):
    loras = "".join(f" <lora:{l['name'].rsplit('.', 1)[0]}:{l['weight']}>" for l in m["loras"])
    return (f"{m['positive']}{loras}\nNegative prompt: {m['negative']}\n"
            f"Steps: {m['steps']}, Sampler: {m['sampler']}, Schedule type: {m['scheduler']}, "
            f"CFG scale: {m['cfg']}, Seed: {m['seed']}, Size: {m['generation_size']['w']}x{m['generation_size']['h']}, "
            f"Model: {m['model']}, Denoising strength: {m['denoise']}")


# ---------------------------------------------------------------------------------------------------------
# Upscale tab
# ---------------------------------------------------------------------------------------------------------
MP = 1048576       # "megapixels" as the Qwen workflows count them (1024 x 1024)
QWEN_METHODS = ("qwen_2k", "qwen_tiled", "qwen_tiled_llm", "qwen_restore")
# The description only says WHAT a tile shows; the Request (main prompt) stays the instruction for every tile.
DESCRIBE_PROMPT = ("Describe what this image crop shows: the kind of image (photo, painting, illustration, 3D render ...), "
                   "the subjects and objects, materials and textures, colours, lighting and any readable text. Describe "
                   "only what is visible - no instructions, no quality words, no guessing about what lies outside the "
                   "crop. Factual and concise, one paragraph.")
# SDXL-family checkpoints understand Danbooru-style tags best
DESCRIBE_TAGS = ("List what is visible in this image crop as Danbooru-style tags: lowercase, comma-separated, "
                 "underscores replaced by spaces, most important first. Include subjects, hair, clothing, objects, "
                 "materials, background and lighting, e.g. '1girl, long hair, red dress, window, sunlight, wooden floor'. "
                 "Only tags - no sentences, no numbering, no explanation.")
# Anima's text encoder is a tiny Qwen3 0.6B: short, plain sentences work best
DESCRIBE_SIMPLE = ("Describe this image crop in very simple English: two or three short sentences with common words. "
                   "Say what is there, its colours and the light. No fancy words, no guessing beyond the crop.")
DESCRIBE_TOKENS = {"qwen": 160, "tags": 60, "simple": 80}


def _describe_style(fam_key, fam):
    if fam_key == "qwen21":
        return "qwen"
    return "tags" if (fam.get("features") or {}).get("clip_skip") else "simple"


def _pick_vision_clip(comfy):
    """A vision-language text encoder for TextGenerate: Qwen3-VL 8B first, then any other *vl* file."""
    names = comfy.options("CLIPLoader", "clip_name") or []
    for test in (lambda n: "qwen3vl_8b" in n or "qwen3-vl-8b" in n, lambda n: "qwen3vl" in n or "qwen3-vl" in n,
                 lambda n: "qwen2.5" in n and "vl" in n, lambda n: re.search(r"(^|[_\-.])vl([_\-.]|$)", n) or "_vl" in n):
        hit = next((n for n in names if test(n.lower().replace("\\", "/").split("/")[-1])), None)
        if hit:
            return hit
    return None


def _vision_type(clip):
    """CLIPLoader type for a vision model used with TextGenerate: Qwen3.5 / 3.8 (MiniMax H3's enhancers) load as
    'minimax' as in the official workflows, Qwen-VL files as 'qwen_image'."""
    low = (clip or "").lower().replace("\\", "/").rsplit("/", 1)[-1]
    return "minimax" if re.search(r"qwen_?3\.?[58]_?(9|27)b", low) else "qwen_image"


def describe_picture(job, comfy, clip, ctype, image_name, instruction, tokens):
    """One vision-model description of a picture already uploaded to ComfyUI; None when stopped."""
    req_in = ((comfy.object_info().get("PreviewAny") or {}).get("input") or {}).get("required") or {}
    preview_in = next(iter(req_in), "source")
    g = {"1": {"class_type": "CLIPLoader", "inputs": {"clip_name": clip, "type": ctype, "device": "default"}},
         "2": {"class_type": "LoadImage", "inputs": {"image": image_name}},
         "3": {"class_type": "TextGenerate", "inputs": {"clip": ["1", 0], "prompt": instruction, "image": ["2", 0],
                                                        "max_length": int(tokens), "sampling_mode": "off"}},
         "4": {"class_type": "PreviewAny", "inputs": {preview_in: ["3", 0]}}}
    txt = _queue_and_wait(job, comfy, g, "4", want="text")
    if txt is None:
        return None
    t = " ".join(str(x) for x in (txt if isinstance(txt, list) else [txt])).strip()
    return _unchat(re.sub(r"<think>.*?</think>", "", t, flags=re.S).strip())[0]


def _describe_cfg(comfy, u, params, style):
    if not (comfy.has("TextGenerate") and comfy.has("PreviewAny")):
        raise ComfyError("Describing tiles needs ComfyUI's built-in TextGenerate and Preview Any nodes – update ComfyUI.")
    clip = u.get("llm_clip") or (params["clip"] if style == "qwen" else _pick_vision_clip(comfy))
    if not clip:
        raise ComfyError("No vision-language text encoder found for the tile descriptions – put e.g. "
                         "qwen3vl_8b (Qwen-Image 2.1's encoder) in models/text_encoders, or pick one under Vision model.")
    tokens = int(u.get("llm_tokens") or 0) or DESCRIBE_TOKENS[style]
    reuse = u.get("reuse_descriptions")
    return {"clip": clip, "clip_type": u.get("llm_clip_type") or "qwen_image", "style": style,
            "tokens": max(16, min(2048, tokens)), "instruction": describe_instruction(style, u.get("llm_prompt")),
            "strict": describe_instruction(style, u.get("llm_prompt"), strict=True),
            # descriptions saved from an earlier run of the same picture and settings (used if the tile grid matches)
            "reuse": [str(t) for t in reuse] if isinstance(reuse, list) else None,
            "reuse_grid": u.get("reuse_grid")}


def _clean_tags(t):
    t = re.sub(r"^\s*(tags?\s*:)\s*", "", t, flags=re.I)
    parts = re.split(r"[,\n;]+", t)
    out, seen = [], set()
    for p in parts:
        p = re.sub(r"^[\s\-*•]*(\d+[.)]\s+)?", "", p).strip().strip(".").replace("_", " ").lower()
        if p and len(p) < 60 and p not in seen:
            seen.add(p); out.append(p)
    return ", ".join(out)


def describe_instruction(style, prefs, strict=False):
    """The instruction for the vision model. What you type in the panel is NOT the instruction itself - it is
    added to the built-in one as your preferences (what to focus on, what to leave out). Typed on its own it
    read like a message, and the model answered it ("You're right ...") instead of describing the picture."""
    base = {"qwen": DESCRIBE_PROMPT, "tags": DESCRIBE_TAGS, "simple": DESCRIBE_SIMPLE}[style]
    prefs = (prefs or "").strip()
    if prefs and prefs.strip(" .").lower() != base.strip(" .").lower():
        base += ("\n\nThe user's preferences for these descriptions - follow them while describing (they are "
                 "settings, not a message: do not reply to them, do not confirm or comment on them):\n" + prefs)
    out = "only the tags" if style == "tags" else "only the description"
    base += (f"\n\nNow look at the image and write {out}. Do not address the user, do not say what you will do, "
             "do not agree or apologise - start directly with what is in the picture.")
    if strict:
        base += " Your previous answer talked to the user instead of describing the picture. Describe the picture."
    return base


# a reply that talks to the user instead of describing ("You're right, ...", "Sure! Here is ...")
_CHATTY = re.compile(r"^\s*(you'?re (absolutely |totally |quite )?(right|correct)|you are (right|correct)|sure\b|certainly|"
                     r"of course|okay\b|ok\b|got it|understood|i understand|noted|absolutely|great\b|thanks?\b|thank you|"
                     r"yes\b|alright|i('| wi)ll\b|i will\b|i can\b|as (you )?requested|here('s| is| are)\b|let me\b|"
                     r"i('m| am) (sorry|happy|glad)|apolog)", re.I)


def _unchat(t):
    """Drop leading chat sentences from a description; returns (text, was_chatty)."""
    t = (t or "").strip()
    if not _CHATTY.match(t):
        return t, False
    parts = re.split(r"(?<=[.!?:])\s+|\n+", t)
    while parts and (_CHATTY.match(parts[0]) or len(parts[0].split()) <= 3):
        parts.pop(0)
    rest = " ".join(parts).strip()
    rest = re.sub(r"^(here('s| is) (the |a |my )?(description|tags)\s*[:\-]\s*)", "", rest, flags=re.I)
    return rest, True


def _join_description(base, t, style):
    if not t:
        return base
    if style == "tags":
        return f"{base.rstrip().rstrip(',')}, {t}" if base.strip() else t
    if style == "simple":
        return f"{base.rstrip()}\n{t}" if base.strip() else t
    # the Request first (what to do), then what this tile contains (the subject)
    t = re.sub(r"^(this|the) (image )?(crop|image|picture|tile) (shows|depicts|contains)\s*:?\s*", "", t.strip(), flags=re.I)
    return f"{base.rstrip()}\n\nThis part of the picture shows: {t}" if base.strip() else t


def _r32(v):
    return max(32, int(round(v / 32)) * 32)


def plan_h3_x(a, b, mp=20.0):
    """MiniMax H3 Image one-pass upscale: the whole picture redrawn at about `mp` MP (the community 20 MP
    workflow), at most 8x the source side."""
    mp = max(1.0, min(32.0, float(mp or 20.0)))
    k = min(8.0, math.sqrt(mp * MP / (a * b)))
    return _r32(a * k), _r32(b * k)


H3X_PROMPT = ("Enhance <Picture 1> to high resolution: recover sharp, natural fine detail and clean textures while keeping "
              "the composition, people, faces, poses, text, colors, lighting and style of <Picture 1> exactly.")


def plan_h3_tiled(a, b, mp=20.0, tile_mp=4.0, overlap=128):
    """MiniMax H3 Image tiled upscale: the whole result (`mp` MP, at most 8x the source side) is redrawn, in
    tiles of at least `tile_mp` MP (MiniMax H3 is weak below about 4 MP: fewer, larger tiles rather than more)."""
    mp, tile_mp = max(1.0, min(64.0, float(mp or 20.0))), max(1.0, float(tile_mp or 4.0))
    k = min(8.0, math.sqrt(mp * MP / (a * b)))
    dw, dh = _r32(a * k), _r32(b * k)
    n = max(1, math.floor(dw * dh / (tile_mp * MP)))
    cols = max(1, min(n, round(math.sqrt(n * dw / dh))))
    rows = max(1, n // cols)
    tw = min(dw, math.ceil((dw + (cols - 1) * overlap) / cols / 32) * 32)
    th = min(dh, math.ceil((dh + (rows - 1) * overlap) / rows / 32) * 32)
    return {"w": dw, "h": dh, "tile_w": tw, "tile_h": th, "final_w": dw, "final_h": dh, "cols": cols, "rows": rows}


def plan_qwen_2k(a, b, mp=4.0):
    """Qwen-Image 2.1 2K upscale: one pass at about `mp` MP (2048 x 2048 area by default), at most 4x the
    source side - same maths as the 2K Upscale workflow."""
    k = min(4.0, math.sqrt(mp * MP / (a * b)))
    return _r32(a * k), _r32(b * k)


RESTORE_PROMPT = ("Restore image_1: remove noise, grain, blur, scratches and compression artifacts and recover clean, "
                  "sharp, natural detail. Keep the composition, people, faces, poses, text and colors of image_1 exactly.")


def plan_restore(a, b, mp=2.0):
    """Restoration: one Qwen-Image 2.1 pass with the picture as image_1, at about `mp` MP (a small picture is
    worked on larger, at most 4x its side; a big one smaller)."""
    k = min(4.0, math.sqrt(mp * MP / (a * b)))
    return _r32(a * k), _r32(b * k)


def plan_restore_tiled(a, b, scale=1.0, tile_mp=2.0, overlap=128):
    """Tiled restoration: the picture is refined at `scale` x its size (1 = as it is), tile by tile."""
    scale = max(1.0, min(2.0, float(scale or 1.0)))
    return plan_qwen_tiled(a, b, a * b * scale * scale / MP, tile_mp, overlap)


def plan_qwen_tiled(a, b, mp=4.0, tile_mp=2.0, overlap=128):
    """Qwen-Image 2.1 tiled upscale, same maths as the Tiled Upscale (core nodes) workflow: the result has
    `mp` MP; the redraw happens at up to 8x the source MP (a small picture is enlarged the plain way after
    that), in tiles of about `tile_mp` MP."""
    k = math.sqrt(mp * MP / (a * b))
    rw, rh = _r32(a * k), _r32(b * k)                                    # result
    kr = math.sqrt(min(mp * MP, 8 * a * b) / (a * b))
    dw, dh = _r32(a * kr), _r32(b * kr)                                  # redraw
    n = max(1, math.ceil(dw * dh / (tile_mp * MP) - 0.1))
    cols = max(1, min(n, round(math.sqrt(n * dw / dh))))
    rows = math.ceil(n / cols)
    tw = min(dw, math.ceil((dw + (cols - 1) * overlap) / cols / 32) * 32)
    th = min(dh, math.ceil((dh + (rows - 1) * overlap) / rows / 32) * 32)
    return {"w": dw, "h": dh, "tile_w": tw, "tile_h": th, "final_w": rw, "final_h": rh, "cols": cols, "rows": rows}


def plan_tiled(a, b, target_w, target_h, tile, overlap, mult=8):
    """Tiled redraw with an SDXL-type model: tiles of about `tile` px with `overlap` px overlap."""
    w, h = max(mult, int(round(target_w / mult)) * mult), max(mult, int(round(target_h / mult)) * mult)
    tile = max(256, int(tile))
    overlap = max(0, min(int(overlap), tile // 2))
    cols = max(1, math.ceil((w - overlap) / (tile - overlap))) if w > tile else 1
    rows = max(1, math.ceil((h - overlap) / (tile - overlap))) if h > tile else 1
    tw = min(w, math.ceil((w + (cols - 1) * overlap) / cols / mult) * mult)
    th = min(h, math.ceil((h + (rows - 1) * overlap) / rows / mult) * mult)
    return {"w": w, "h": h, "tile_w": tw, "tile_h": th, "final_w": w, "final_h": h, "cols": cols, "rows": rows,
            "overlap": overlap}


TILE_UP_METHODS = ("tiled", "qwen_tiled", "qwen_tiled_llm", "h3_tiled")


def tile_up(plan, u, mult=32):
    """"Tile upscale": the size every tile is redrawn at (draw_w x draw_h), 1-2x its own; the result is scaled back to the tile."""
    k = _clampf(u.get("tile_up"), 1.0, 2.0, 1.0)
    fit = lambda v: v if k <= 1.001 else max(v, int(round(v * k / mult)) * mult)  # noqa: E731
    plan.update(tile_up=round(k, 2) if k > 1.001 else 1, draw_w=fit(plan["tile_w"]), draw_h=fit(plan["tile_h"]))
    return plan


def _pick_union_type(comfy, want):
    for o in comfy.options("SetUnionControlNetType", "type"):
        if want in str(o).lower():
            return o
    return None


def plan_seedvr2(a, b, u):
    """SeedVR2 sizes the picture by its shortest side and trims to even numbers -> (w, h, shortest side)."""
    if u.get("target") == "mp":
        k = math.sqrt(float(u.get("mp") or 4.0) * MP / (a * b))
    else:
        k = float(u.get("scale") or 2.0)
    short = max(16, int(round(min(a, b) * k / 2)) * 2)
    long = int(short * max(a, b) / min(a, b)) // 2 * 2
    return (short, long, short) if a <= b else (long, short, short)


def _clampf(v, lo, hi, default):
    try:
        v = float(v)
    except (TypeError, ValueError):
        return default
    return min(hi, max(lo, v)) if v == v else default


def _run_seedvr2(job, comfy, cfg, req):
    """Upscale with SeedVR2 (its own node pack and models; the tab's model, prompt and LoRAs are not used)."""
    s, u = req["settings"], req.get("upscale") or {}
    st = workflows.seedvr2_status(comfy)
    if not st["nodes"]:
        raise ComfyError("SeedVR2 needs its node pack: File › Model Manager › Node packs › SeedVR2 › Install, then restart ComfyUI.")
    if not st["dit"] or not st["vae"]:
        what = " and ".join(([] if st["dit"] else ["a SeedVR2 model"]) + ([] if st["vae"] else ["the SeedVR2 VAE"]))
        raise ComfyError(f"SeedVR2: {what} missing in ComfyUI's models/SEEDVR2 – File › Model Manager › Models › SeedVR2.")
    dit = u.get("sv_model") or st["dit"][0]
    if dit not in st["dit"]:
        raise ComfyError(f"SeedVR2: {dit} is not in ComfyUI's models/SEEDVR2 – pick another model in the Upscale panel.")
    src = decode_data_url(req.get("source"))
    rgba = src.convert("RGBA")
    alpha = np.asarray(rgba.getchannel("A")).min() < 255
    if alpha:         # colours continue under the transparent parts, so no dark fringes; the alpha is upscaled too
        pic = fill_holes(rgba).convert("RGB")
        pic.putalpha(rgba.getchannel("A"))
    else:
        pic = rgba.convert("RGB")
    a, b = pic.size
    w, h, short = plan_seedvr2(a, b, u)
    if max(w, h) > 16384:
        raise ComfyError(f"SeedVR2: {w} × {h} is too large (at most 16384 px per side) – lower the scale.")
    try:
        seed = int(u.get("seed", 0) or 0)
    except (TypeError, ValueError):
        seed = -1
    seed = random.randint(0, 2 ** 32 - 1) if u.get("random_seed", True) or seed < 0 else seed % 2 ** 32
    count = max(1, min(16, int(s.get("count", 1) or 1)))
    tile = int(_clampf(u.get("sv_tile"), 256, 4096, 1024)) // 32 * 32
    att = u.get("sv_attention") or "sdpa"
    color = u.get("sv_color") if u.get("sv_color") in workflows.SEEDVR2_COLORS else "lab"
    p = {"image": comfy.upload_image(pic, f"{job.id}_upsrc.png"), "alpha": alpha, "blur": u.get("sv_blur", True) is not False,
         "dit": dit, "swap": int(_clampf(u.get("sv_swap"), 0, 36, 36)), "attention": att if att in st["attention"] else "sdpa",
         "compile": bool(u.get("sv_compile")), "tile": tile,
         "overlap": min(tile // 2, int(_clampf(u.get("sv_overlap"), 0, 1024, 256))) // 32 * 32, "resolution": short, "color": color,
         "input_noise": _clampf(u.get("sv_input_noise"), 0, 1, 0.0), "latent_noise": _clampf(u.get("sv_latent_noise"), 0, 1, 0.0)}
    job.plan = info = {"result": [w, h], "redraw": [w, h], "tiles": [1, 1], "tile": [w, h]}

    def build_for(s_i):
        gr, on, wr = workflows.build_seedvr2(comfy, dict(p, seed=s_i))
        return gr, on, wr, {}

    graph, _on, warns, _x = build_for(seed)
    job.warnings += warns
    job.graph = graph
    if job.dry:
        job.status = "built"
        return
    sv = {k: v for k, v in u.items() if k.startswith("sv_") or k in ("method", "target", "scale", "mp")}
    meta = {"app": "UnstableAI", "tab": "upscale", "mode": "upscale", "method": "seedvr2", "family": "seedvr2",
            "family_label": "SeedVR2", "model": dit, "clip": None, "vae": workflows.SEEDVR2_VAE, "positive": "", "negative": "",
            "loras": [], "cfg": 1, "steps": 1, "sampler": "", "scheduler": "", "denoise": 1.0,
            "source_size": {"w": a, "h": b}, "generation_size": {"w": w, "h": h}, "upscale": dict(sv, sv_model=dit), "plan": info}
    # SeedVR2 loads its models itself, outside ComfyUI's memory management: give it the whole GPU first
    comfy.unload_models()
    _run_series(job, comfy, cfg, build_for, meta, (w, h), seed, count, seed_mod=2 ** 32)


def _run_upscale(job, comfy, cfg, families, req):
    s, u = req["settings"], req.get("upscale") or {}
    src = decode_data_url(req.get("source"))
    if src is None:
        raise ComfyError("Pick the picture to upscale first.")
    method = u.get("method") or "tiled"
    if method == "seedvr2":
        return _run_seedvr2(job, comfy, cfg, req)
    if method in ("aiup", "repair"):
        return enhance.run(job, comfy, cfg, req)
    # transparency: the model always sees an opaque picture (transparent areas take the colours around them,
    # so no dark fringes); with "Transparent background" on (Qwen-Image 2.1) the result is RGBA again
    src_rgba = src.convert("RGBA")
    src_alpha = src_rgba.getchannel("A")
    if np.asarray(src_alpha).min() >= 255:
        src_alpha = None
    src = fill_holes(src_rgba) if src_alpha is not None else src_rgba.convert("RGB")
    rgba_on = method in QWEN_METHODS and s.get("family") == "qwen21" and bool(s.get("qwen_rgba"))
    a, b = src.size
    fam_key = "qwen21" if method in QWEN_METHODS else s.get("family", "sdxl")
    if fam_key not in families:
        raise ComfyError(f"Unknown model family '{fam_key}'.")
    fam = families[fam_key]
    if method in ("h3_x", "h3_tiled") and fam.get("h3") != "full":
        raise ComfyError("MiniMax H3 Image upscaling: choose the MiniMax H3 family under Model.")
    if method in QWEN_METHODS and s.get("family") != "qwen21":
        raise ComfyError(("Restoration" if method == "qwen_restore" else "Qwen-Image 2.1 upscaling")
                         + ": choose the Qwen-Image 2.1 family under Model.")
    post = None
    tag = job.id
    src_name = comfy.upload_image(src, f"{tag}_upsrc.png")
    # the Qwen methods (and Restoration) carry their own Seed / CFG in their panel; the tiled SDXL-type
    # redraw uses the tab's Sampling section
    sd_src = u if (method in QWEN_METHODS or method in ("h3_x", "h3_tiled")) and ("seed" in u or "random_seed" in u) else s
    try:
        seed = int(sd_src.get("seed", 0) or 0)
    except (TypeError, ValueError):
        seed = -1
    if sd_src.get("random_seed", True) or seed < 0:
        seed = random.randint(0, 2 ** 48)
    count = max(1, min(16, int(s.get("count", 1) or 1)))
    loras = [l for l in s.get("loras", []) if l.get("enabled", True) and l.get("name")]
    base = {"model": s.get("model"), "clip": s.get("clip"), "clip_type": s.get("clip_type") or None,
            "vae": s.get("vae") or None, "clip_skip": s.get("clip_skip", 0), "rescale_cfg": s.get("rescale_cfg", 0),
            "shift": s.get("shift", 0), "batch": 1, "regions": [], "controls": [], "refs": [], "mask": None,
            "init": None}
    overlap = int(u.get("overlap", 128))
    info, local = {}, None
    if method in QWEN_METHODS:
        turbo = bool(u.get("turbo", True))
        steps = int(u.get("steps") or 0) or (8 if turbo else 25)
        extra = []
        if u.get("restore_lora") and float(u.get("restore_weight", 1.0)) > 0:
            extra.append({"name": u["restore_lora"], "weight": float(u.get("restore_weight", 1.0))})
        if turbo:
            if not u.get("turbo_lora"):
                raise ComfyError("Turbo is on: pick the Turbo LoRA (e.g. Qwen-Image-2.1-viggle-turbo) in the "
                                 + ("Restoration" if method == "qwen_restore" else "Upscale") + " panel, or switch Turbo off.")
            extra.append({"name": u["turbo_lora"], "weight": float(u.get("turbo_weight", 1.0))})
        prompt = (u.get("prompt") or "").strip() or (RESTORE_PROMPT if method == "qwen_restore" else "Restore the photo: remove blur, noise and compression artifacts "
                                                     "and recover sharp, natural detail, keeping the same composition, "
                                                     "people and colors.")
        if rgba_on:
            prompt = rgba_prompt(s, prompt)       # the model card's trigger sentences around the Request
            if src_alpha is None:
                job.warnings.append("Transparent background is on but the source picture has no transparency – "
                                    "the result is transparent only where Qwen-Image makes it so.")
        qd = min(1.0, max(0.01, float(u.get("qdenoise", 1.0) or 1.0)))
        try:
            qcfg = min(10.0, max(1.0, float(u.get("cfg", 1.0) or 1.0)))
        except (TypeError, ValueError):
            qcfg = 1.0
        if qcfg > 1.0 and turbo:
            job.warnings.append(f"CFG {qcfg:g} with the Turbo LoRA: Turbo is made for CFG 1 and may burn the picture.")
        params = dict(base, loras=extra + loras, positive=prompt, negative="", steps=steps, cfg=qcfg,
                      sampler="euler", scheduler="simple", denoise=qd)
        if method == "qwen_restore" and u.get("rs_mode", "tiled") == "tiled":
            # tiled: every tile is image_1 in turn (your references stay image_2 ...); the tiles are blended
            refs = [{"image": "@tile"}]
            for i, r in enumerate([r for r in (u.get("rs_refs") or []) if r.get("src") and r.get("on", True)][:15]):
                im = decode_data_url(r["src"])
                if im is not None:
                    refs.append({"image": comfy.upload_image(im.convert("RGB"), f"{tag}_rsref{i + 2}.png")})
            plan = plan_restore_tiled(a, b, float(u.get("rs_scale", 1.0)), float(u.get("rs_tile_mp", 2.0)), overlap)
            params.update(width=plan["tile_w"], height=plan["tile_h"], refs=refs, encoder_extra={"resolution": 0},
                          model_cache=True, init="@tile" if qd < 0.999 else None)
            if len(refs) > 1 and plan["cols"] * plan["rows"] > 1:
                # every tile sees the whole reference pictures: say so, so a tile only takes what belongs in it
                params["positive"] = (prompt.rstrip() + "\n\nimage_1 is one part of a larger picture; image_2"
                                      + (f" to image_{len(refs)} show" if len(refs) > 2 else " shows")
                                      + " the whole subject. Use from them only what appears in this part.")
            local = dict(plan, overlap=overlap, keep=float(u.get("rs_keep_colors", 0.0) or 0.0), upscale_model=None,
                         rgba=rgba_on, src_alpha=src_alpha)
            if u.get("rs_describe"):
                local["describe"] = _describe_cfg(comfy, u, params, "qwen")
            final = (a, b) if u.get("keep_size", True) else (plan["w"], plan["h"])
            info = {"result": list(final), "redraw": [plan["w"], plan["h"]], "tiles": [plan["cols"], plan["rows"]],
                    "tile": [plan["tile_w"], plan["tile_h"]], "refs": len(refs) - 1}
        elif method == "qwen_restore":
            # image_1 = the picture, image_2 ... = your reference pictures (faces, colours, the undamaged original …)
            w, h = plan_restore(a, b, float(u.get("work_mp", 2.0)))
            refs = [{"image": src_name}]
            for i, r in enumerate([r for r in (u.get("rs_refs") or []) if r.get("src") and r.get("on", True)][:15]):
                im = decode_data_url(r["src"])
                if im is not None:
                    refs.append({"image": comfy.upload_image(im.convert("RGB"), f"{tag}_rsref{i + 2}.png")})
            params.update(width=w, height=h, refs=refs)
            if qd < 0.999:      # start from the picture itself: changes less, keeps more of it
                params["init"] = comfy.upload_image(src.resize((w, h), Image.LANCZOS), f"{tag}_restore_init.png")
            final = (a, b) if u.get("keep_size", True) else (w, h)
            keep = float(u.get("rs_keep_colors", 0.0) or 0.0)

            def post(im, _src=src, _keep=keep):
                out = im.convert("RGB")
                if _keep > 0:
                    out = color_match(out, _src, _keep)
                return _with_alpha(out, im, src_alpha) if rgba_on else out
            info = {"result": list(final), "redraw": [w, h], "tiles": [1, 1], "tile": [w, h], "refs": len(refs) - 1}
        elif method == "qwen_2k":
            w, h = plan_qwen_2k(a, b, float(u.get("mp", 4.0)))
            params.update(width=w, height=h, refs=[{"image": src_name}])
            if qd < 0.999:      # start from the enlarged picture instead of an empty latent
                params["init"] = comfy.upload_image(src.resize((w, h), Image.LANCZOS), f"{tag}_upscale_init.png")
            final = (w, h)
            if rgba_on:
                def post(im):
                    return _with_alpha(im.convert("RGB"), im, src_alpha)
            info = {"result": [w, h], "redraw": [w, h], "tiles": [1, 1], "tile": [w, h]}
        else:       # qwen_tiled / qwen_tiled_llm
            plan = tile_up(plan_qwen_tiled(a, b, float(u.get("mp", 4.0)), float(u.get("tile_mp", 2.0)), overlap), u)
            # each tile is its own reference (image_1); denoise < 1 also starts from the tile itself
            params.update(width=plan["draw_w"], height=plan["draw_h"], refs=[{"image": "@tile"}],
                          encoder_extra={"resolution": 0}, model_cache=True, init="@tile" if qd < 0.999 else None)
            local = dict(plan, overlap=overlap, keep=float(u.get("keep_colors", 1.0)), upscale_model=None,
                         rgba=rgba_on, src_alpha=src_alpha)
            if method == "qwen_tiled_llm":
                local["describe"] = _describe_cfg(comfy, u, params, "qwen")
            final = (plan["final_w"], plan["final_h"])
            info = {"result": list(final), "redraw": [plan["w"], plan["h"]], "tiles": [plan["cols"], plan["rows"]],
                    "tile": [plan["tile_w"], plan["tile_h"]]}
    elif method == "h3_tiled":
        # tile by tile: every tile is <Picture 1> in turn, redrawn as in the 20 MP workflow, then blended
        plan = tile_up(plan_h3_tiled(a, b, float(u.get("mp", 20.0)), float(u.get("tile_mp", 4.0)), overlap), u)
        qd = min(1.0, max(0.01, float(u.get("qdenoise", 1.0) or 1.0)))
        try:
            qcfg = min(10.0, max(1.0, float(u.get("cfg", 1.0) or 1.0)))
        except (TypeError, ValueError):
            qcfg = 1.0
        prompt = (u.get("prompt") or "").strip() or H3X_PROMPT
        if plan["cols"] * plan["rows"] > 1:
            prompt += ("\n\n<Picture 1> is one part of a larger picture: redraw only what it shows, at its framing, "
                       "without adding new objects at its edges.")
        params = dict(base, loras=loras, positive=prompt, negative="", steps=int(u.get("steps") or 0) or 6, cfg=qcfg,
                      sampler="lcm", scheduler="simple", denoise=qd, width=plan["draw_w"], height=plan["draw_h"],
                      # Strength 1: the tile is only <Picture 1>; below 1 the tile is also where sampling starts
                      refs=[] if qd < 0.999 else [{"image": "@tile"}], init="@tile" if qd < 0.999 else None,
                      h3_box=True, h3_lcm=True, h3_pe=s.get("h3_pe", True) is not False, h3_pe_variant="x",
                      h3_pe_tokens=s.get("h3_pe_tokens") or 8096, h3_pe_think=False)
        local = dict(plan, overlap=overlap, keep=float(u.get("h3_keep", 0.75) or 0.0),
                     keep_method=u.get("h3_keep_method") or "wavelet", upscale_model=None)
        if u.get("llm_describe"):
            # a vision model describes every tile first; its description is added to that tile's Request (and goes
            # through the prompt enhancer with it). Default: the enhancer's Qwen3.5 / 3.8 (sees pictures), else Qwen3-VL
            vclip = u.get("llm_clip") or workflows.h3_pe_file(comfy, "full") or _pick_vision_clip(comfy)
            if not vclip:
                raise ComfyError("No vision model for the tile descriptions – Qwen3.5 9B (Model Manager › MiniMax H3 › "
                                 "Prompt enhancer) or a Qwen3-VL file in models/text_encoders.")
            vtype = _vision_type(vclip)
            local["describe"] = _describe_cfg(comfy, dict(u, llm_clip=vclip, llm_clip_type=vtype), params, "qwen")
        if plan["draw_w"] * plan["draw_h"] < 3.5e6:
            job.warnings.append(f"Tiles of {plan['draw_w']} × {plan['draw_h']}: MiniMax H3 is weak below about 4 MP – raise Tile MP or Tile upscale.")
        final = (plan["final_w"], plan["final_h"])
        info = {"result": list(final), "redraw": [plan["w"], plan["h"]], "tiles": [plan["cols"], plan["rows"]],
                "tile": [plan["tile_w"], plan["tile_h"]]}
    elif method == "h3_x":
        # one pass, as in the community "MiniMax H3 Image 20 MP" workflow: the picture is <Picture 1> at the target
        # size, LCM sampler with per-step noise, 6 steps; your Request (and the prompt enhancer, optional)
        w, h = plan_h3_x(a, b, float(u.get("mp", 20.0)))
        qd = min(1.0, max(0.01, float(u.get("qdenoise", 1.0) or 1.0)))
        try:
            qcfg = min(10.0, max(1.0, float(u.get("cfg", 1.0) or 1.0)))
        except (TypeError, ValueError):
            qcfg = 1.0
        prompt = (u.get("prompt") or "").strip() or H3X_PROMPT
        desc = None
        if u.get("h3_describe"):
            # a vision model describes the whole picture first; its description is added to the Request
            vclip = u.get("llm_clip") or workflows.h3_pe_file(comfy, "full") or _pick_vision_clip(comfy)
            if not vclip:
                raise ComfyError("No vision model for the picture description – Qwen3.5 9B (Model Manager › MiniMax H3 › "
                                 "Prompt enhancer) or a Qwen3-VL file in models/text_encoders.")
            if not job.dry:
                instr = describe_instruction("qwen", u.get("llm_prompt")).replace("image crop", "image").replace(
                    ", no guessing about what lies outside the crop", "")
                job.node = "describing"
                desc = describe_picture(job, comfy, vclip, _vision_type(vclip), src_name, instr,
                                        max(16, min(2048, int(u.get("llm_tokens") or 0) or 300)))
                if desc is None:
                    job.status = "cancelled" if job.cancel else job.status
                    return
                job.tile_texts = None
                if desc:
                    prompt = f"{prompt.rstrip()}\n\nThe picture shows: {desc}"
        params = dict(base, loras=loras, positive=prompt, negative="", steps=int(u.get("steps") or 0) or 6, cfg=qcfg,
                      sampler="lcm", scheduler="simple", denoise=qd, width=w, height=h, edit_source=src_name,
                      h3_box=True, h3_lcm=True, h3_pe=s.get("h3_pe", True) is not False, h3_pe_variant="x",
                      h3_pe_tokens=s.get("h3_pe_tokens") or 8096, h3_pe_think=False)
        if qd < 0.999:      # start from the enlarged picture: changes less, adds less detail
            params["init"] = comfy.upload_image(src.resize((w, h), Image.LANCZOS), f"{tag}_h3x_init.png")
        if w * h > 24e6:
            job.warnings.append(f"{w} × {h} is {w * h / 1e6:.0f} MP – very slow and VRAM-hungry; the 20 MP workflow is the tested top.")
        keep, kmethod = float(u.get("h3_keep", 0.75) or 0.0), u.get("h3_keep_method") or "wavelet"
        if keep > 0:
            def post(im, _src=src, _keep=keep, _m=kmethod):
                return color_match(im.convert("RGB"), _src, _keep, _m)
        final = (w, h)
        info = {"result": [w, h], "redraw": [w, h], "tiles": [1, 1], "tile": [w, h]}
    else:
        mult = int(fam.get("multiple", 8))
        if u.get("target") == "mp":
            k = math.sqrt(float(u.get("mp", 4.0)) * MP / (a * b))
        else:
            k = float(u.get("scale", 2.0))
        plan = tile_up(plan_tiled(a, b, a * k, b * k, int(u.get("tile", fam.get("native", 1024))), overlap, mult), u, mult)
        if plan["cols"] * plan["rows"] > 64:
            raise ComfyError(f"That would be {plan['cols'] * plan['rows']} tiles - use a larger tile size or a smaller target.")
        controls = []
        ct, cmodel = u.get("cn_type") or "none", u.get("cn_model") or ""
        if ct != "none":
            if not cmodel:
                raise ComfyError("Pick the ControlNet model for the upscale (or set ControlNet to None).")
            c0 = {"model": cmodel, "image": "@tile", "strength": float(u.get("cn_strength", 0.3)),
                  "start": 0.0, "end": float(u.get("cn_end", 0.75))}
            if ct in ("tile", "canny", "lineart"):      # a ControlNet for one thing (a Union model gets the matching type)
                if ct == "lineart" and not workflows.has_lineart(comfy):
                    raise ComfyError("Line art needs comfyui_controlnet_aux (File › Model Manager › Node packs).")
                t = _pick_union_type(comfy, ct) if re.search(r"union|multi-guidance", cmodel, re.I) else None
                controls.append(dict(c0, preprocessor={"tile": "none", "canny": "canny"}.get(ct, workflows.LINEART), union_type=t or "auto"))
            elif ct in ("anytest", "union"):       # one model, several guidances: the tile itself, its edges, its line art
                pres = {"tile": "none", "canny": "canny", "lineart": workflows.LINEART}
                modes = [m for m in (u.get("any_modes" if ct == "anytest" else "union_modes") or ["tile"]) if m in pres] or ["tile"]
                if "lineart" in modes and not workflows.has_lineart(comfy):
                    job.warnings.append("Line art needs comfyui_controlnet_aux (File › Model Manager › Node packs); that guidance is skipped.")
                    modes = [m for m in modes if m != "lineart"]
                share = {1: 1, 2: 1.25}.get(len(modes), 1.5)
                for m in modes:
                    if ct == "anytest":
                        controls.append(dict(c0, preprocessor=pres[m], strength=c0["strength"] / share))
                        continue
                    t = _pick_union_type(comfy, m)
                    if not t:
                        job.warnings.append(f"This ComfyUI's SetUnionControlNetType has no '{m}' type; that guidance is skipped.")
                        continue
                    controls.append(dict(c0, preprocessor=pres[m], union_type=t, strength=c0["strength"] / share))
        params = dict(base, loras=loras, positive=s.get("positive", ""), negative=s.get("negative", ""),
                      steps=s.get("steps", 20), cfg=s.get("cfg", 5), sampler=s.get("sampler"),
                      scheduler=s.get("scheduler"), denoise=float(u.get("denoise", 0.35)), controls=controls, cn_sampling=True,
                      width=plan["draw_w"], height=plan["draw_h"], init="@tile")
        local = dict(plan, overlap=plan["overlap"], keep=float(u.get("keep_colors", 0.0)),
                     upscale_model=u.get("upscale_model") or None)
        if u.get("llm_describe"):
            local["describe"] = _describe_cfg(comfy, u, params, _describe_style(fam_key, fam))
        final = (plan["w"], plan["h"])
        info = {"result": list(final), "redraw": [plan["w"], plan["h"]], "tiles": [plan["cols"], plan["rows"]],
                "tile": [plan["tile_w"], plan["tile_h"]]}

    if local and local.get("tile_up", 1) > 1:
        info["tile_draw"] = [local["draw_w"], local["draw_h"]]
    job.plan = info
    meta_base = {
        "app": "UnstableAI", "tab": "restore" if method == "qwen_restore" else "upscale",
        "mode": "restore" if method == "qwen_restore" else "upscale", "method": method,
        "family": fam_key, "family_label": fam["label"], "model": params["model"], "clip": params["clip"],
        "vae": params["vae"], "positive": params["positive"], "negative": params["negative"],
        "loras": [{"name": l["name"], "weight": l.get("weight", 1.0)} for l in params["loras"]],
        "cfg": params["cfg"], "steps": params["steps"], "sampler": params["sampler"], "scheduler": params["scheduler"],
        "denoise": params["denoise"], "source_size": {"w": a, "h": b}, "generation_size": {"w": final[0], "h": final[1]},
        "upscale": {k: v for k, v in u.items() if k != "rs_refs"}, "plan": info, "settings": editor_settings(s),
    }
    if local:
        return _run_tiles(job, comfy, cfg, fam_key, fam, params, local, src, src_name, seed, count, meta_base, final)

    def build_for(s_i):
        p = dict(params, seed=s_i)
        gr, on, wr = workflows.build(comfy, fam_key, fam, p)
        return gr, on, wr, {}

    graph, out_node, warns, _ = build_for(seed)
    job.warnings += warns
    job.graph = graph
    if job.dry:
        job.status = "built"
        return
    _run_series(job, comfy, cfg, build_for, meta_base, final, seed, count, post=post)


# ---- tiled upscale, one ComfyUI run per tile ----------------------------------------------------------
# Every tile is its own run, so each tile comes back decoded as soon as it is done (the Upscale view shows
# it in place) and nothing depends on list-processing nodes. Colour matching (Reinhard in Lab, like the
# workflow's ColorTransfer) and the feathered stitching happen here after the last tile.
def tile_positions(W, H, tw, th, cols, rows):
    xs = [0] if cols <= 1 else [round((W - tw) * c / (cols - 1)) for c in range(cols)]
    ys = [0] if rows <= 1 else [round((H - th) * r / (rows - 1)) for r in range(rows)]
    return xs, ys


def _ramp(n, lo_ov, hi_ov):
    w = np.ones(n, np.float32)
    if lo_ov > 0:
        w[:lo_ov] = np.linspace(0, 1, lo_ov + 2, dtype=np.float32)[1:-1]
    if hi_ov > 0:
        w[n - hi_ov:] = np.minimum(w[n - hi_ov:], np.linspace(1, 0, hi_ov + 2, dtype=np.float32)[1:-1])
    return w


def _srgb_to_lab(a):
    c = np.where(a <= 0.04045, a / 12.92, ((a + 0.055) / 1.055) ** 2.4)
    m = np.array([[0.4124564, 0.3575761, 0.1804375], [0.2126729, 0.7151522, 0.0721750], [0.0193339, 0.1191920, 0.9503041]], np.float32)
    xyz = (c @ m.T) / np.array([0.95047, 1.0, 1.08883], np.float32)
    f = np.where(xyz > 0.008856, np.cbrt(xyz), 7.787 * xyz + 16 / 116)
    return np.stack([116 * f[..., 1] - 16, 500 * (f[..., 0] - f[..., 1]), 200 * (f[..., 1] - f[..., 2])], -1)


def _lab_to_srgb(lab):
    fy = (lab[..., 0] + 16) / 116
    f = np.stack([fy + lab[..., 1] / 500, fy, fy - lab[..., 2] / 200], -1)
    xyz = np.where(f > 0.206893, f ** 3, (f - 16 / 116) / 7.787) * np.array([0.95047, 1.0, 1.08883], np.float32)
    m = np.array([[3.2404542, -1.5371385, -0.4985314], [-0.9692660, 1.8760108, 0.0415560], [0.0556434, -0.2040259, 1.0572252]], np.float32)
    c = np.clip(xyz @ m.T, 0, 1)
    return np.where(c <= 0.0031308, c * 12.92, 1.055 * np.power(c, 1 / 2.4) - 0.055)


COLOR_METHODS = ("reinhard", "wavelet", "histogram")


def color_match(img, ref, strength, method="reinhard"):
    """Colour transfer from ref onto img; strength blends (0 = img as it is, 1 = fully matched).
    reinhard: Lab mean / spread of the whole picture. wavelet: the low frequencies (colour, light, shading) come
    from ref, the fine detail stays img's - best when ref is the same picture (an upscale). histogram: per RGB
    channel histograms."""
    a = np.asarray(img.convert("RGB"), np.float32) / 255
    rim = ref.convert("RGB").resize(img.size, Image.LANCZOS)
    r = np.asarray(rim, np.float32) / 255
    if method == "wavelet":
        rad = max(2.0, max(img.size) / 96.0)
        blur = lambda x: np.asarray(Image.fromarray(np.clip(x * 255 + 0.5, 0, 255).astype(np.uint8)).filter(  # noqa: E731
            ImageFilter.GaussianBlur(rad)), np.float32) / 255
        out = a - blur(a) + blur(r)
    elif method == "histogram":
        out = np.empty_like(a)
        for c in range(3):
            src, tgt = a[..., c].ravel(), np.sort(r[..., c].ravel())
            order = np.argsort(src, kind="stable")
            vals = np.empty_like(src)
            vals[order] = np.interp(np.linspace(0, 1, src.size), np.linspace(0, 1, tgt.size), tgt)
            out[..., c] = vals.reshape(a.shape[:2])
    else:
        la, lr = _srgb_to_lab(a), _srgb_to_lab(r)
        ma, sa = la.reshape(-1, 3).mean(0), la.reshape(-1, 3).std(0) + 1e-5
        mr, sr = lr.reshape(-1, 3).mean(0), lr.reshape(-1, 3).std(0)
        out = _lab_to_srgb((la - ma) / sa * sr + mr)
    out = a + (out - a) * float(strength)
    return Image.fromarray(np.clip(out * 255 + 0.5, 0, 255).astype(np.uint8))


def _with_alpha(rgb, model_out, src_alpha):
    """RGBA result: Qwen-Image's own alpha where it made one, otherwise the source picture's (enlarged)."""
    out = rgb.convert("RGBA")
    if model_out.mode == "RGBA":
        a = model_out.getchannel("A")
        out.putalpha(a if a.size == out.size else a.resize(out.size, Image.LANCZOS))
    elif src_alpha is not None:
        out.putalpha(src_alpha.resize(out.size, Image.LANCZOS))
    else:
        return rgb
    return out


def _save_pil(job, comfy, cfg, img, meta, seed, graph):
    stamp = datetime.now()
    if cfg.get("save_generations", True):
        out_dir = config.day_dir(cfg, meta.get("tab"), stamp)
        base = f"{stamp.strftime('%H%M%S')}_{seed}_{job.id[:4]}"
        img.save(out_dir / f"{base}.png", pnginfo=png_info(meta, graph, comfy, f"{out_dir.parent.name}/{out_dir.name}/{base}.json"))
        (out_dir / f"{base}.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
        meta["file"] = str(out_dir / f"{base}.png")
    buf = io.BytesIO()
    img.save(buf, "PNG", compress_level=1)
    job.images.append(buf.getvalue())
    job.meta.append(meta)


def _run_tiles(job, comfy, cfg, fam_key, fam, params, local, src, src_name, seed, count, meta_base, final):
    W, H, tw, th = int(local["w"]), int(local["h"]), int(local["tile_w"]), int(local["tile_h"])
    xs, ys = tile_positions(W, H, tw, th, int(local["cols"]), int(local["rows"]))
    tag = job.id
    # "Tile upscale": tiles are redrawn larger (dw x dh) and scaled back afterwards. Their pixels come from the picture enlarged that
    # far (as much of an upscale model's detail as possible), not from the finished tile
    dw, dh = int(local.get("draw_w") or tw), int(local.get("draw_h") or th)
    larger = (dw, dh) != (tw, th)
    big = src
    # 1. enlarge to the redraw size: an upscale model (one ComfyUI run) or lanczos
    if local.get("upscale_model") and comfy.has("UpscaleModelLoader") and not job.dry:
        k = min(max(dw / tw, dh / th), max(1.0, math.sqrt(80e6 / (W * H))))
        BW, BH = int(round(W * k)), int(round(H * k))
        g = {"1": {"class_type": "LoadImage", "inputs": {"image": src_name}},
             "2": {"class_type": "UpscaleModelLoader", "inputs": {"model_name": local["upscale_model"]}},
             "3": {"class_type": "ImageUpscaleWithModel", "inputs": {"upscale_model": ["2", 0], "image": ["1", 0]}},
             "4": {"class_type": "ImageScale", "inputs": {"image": ["3", 0], "upscale_method": "lanczos", "width": BW,
                                                          "height": BH, "crop": "disabled"}},
             "5": {"class_type": "PreviewImage", "inputs": {"images": ["4", 0]}}}
        files = _queue_and_wait(job, comfy, g, "5")
        if files is None:
            return
        f = files[0]
        redraw = big = Image.open(io.BytesIO(comfy.view(f["filename"], f.get("subfolder", ""), f.get("type", "temp")))).convert("RGB")
        if redraw.size != (W, H):
            redraw = redraw.resize((W, H), Image.LANCZOS)
    else:
        redraw = src.resize((W, H), Image.LANCZOS)
    tiles = [(x, y) for y in ys for x in xs]
    crops = [redraw.crop((x, y, x + tw, y + th)) for x, y in tiles]
    rgba = bool(local.get("rgba"))
    sa = local.get("src_alpha") if rgba else None
    alpha_crops = None
    if sa is not None:
        sa = sa.resize((W, H), Image.LANCZOS)
        alpha_crops = [sa.crop((x, y, x + tw, y + th)) for x, y in tiles]
    names, seen = {}, {}

    def tile_name(i):
        if i not in names:
            im = crops[i]
            if larger:
                (x, y), fx, fy = tiles[i], big.width / W, big.height / H
                im = big.resize((dw, dh), Image.LANCZOS, box=(x * fx, y * fy, min(big.width, (x + tw) * fx), min(big.height, (y + th) * fy)))
            names[i] = comfy.upload_image(im, f"{tag}_tile{i:02d}.png")
        return names[i]

    def look_name(i):        # what the vision model gets: the tile at its own size
        if not larger:
            return tile_name(i)
        if i not in seen:
            seen[i] = comfy.upload_image(crops[i], f"{tag}_look{i:02d}.png")
        return seen[i]

    def sub(v, name):
        return name if v == "@tile" else v

    def build(i, s_i):
        nm = tile_name(i)
        prompts = params.get("_prompts")
        p = dict(params, seed=s_i, init=sub(params.get("init"), nm),
                 positive=prompts[i] if prompts else params.get("positive", ""),
                 refs=[dict(r, image=sub(r["image"], nm)) for r in params.get("refs") or []],
                 controls=[dict(c, image=sub(c["image"], nm)) for c in params.get("controls") or []])
        gr, on, wr = workflows.build(comfy, fam_key, fam, p)
        _set_seed(gr, s_i)
        return gr, on, wr

    # 0. optional: a vision LLM describes every tile first; each tile is then redrawn with
    #    "<request>\n\nThis part of the picture shows: <its description>"
    descriptions = None
    grid = [len(xs), len(ys)]
    d = local.get("describe")
    if d and d.get("reuse") and len(d["reuse"]) == len(tiles) and list(d.get("reuse_grid") or grid) == grid:
        descriptions = list(d["reuse"])            # re-used: no vision-model pass
        job.tile_texts = descriptions
        job.tile_grid = grid
        job.warnings.append(f"Re-used the {len(descriptions)} saved tile descriptions (no vision-model pass).")
        params = dict(params)
        params["_prompts"] = [_join_description(params.get("positive", ""), t, d["style"]) for t in descriptions]
    elif d and not job.dry:
        descriptions = []
        job.tile_texts = descriptions
        job.tile_grid = grid
        req_in = ((comfy.object_info().get("PreviewAny") or {}).get("input") or {}).get("required") or {}
        preview_in = next(iter(req_in), "source")
        for i in range(len(tiles)):
            if job.cancel:
                job.status = "cancelled"
                return
            job.node, job.tile, job.preview_tile = "describing", i, i
            job.step, job.max = i, len(tiles)
            def ask(instruction):
                g = {"1": {"class_type": "CLIPLoader", "inputs": {"clip_name": d["clip"], "type": d["clip_type"], "device": "default"}},
                     "2": {"class_type": "LoadImage", "inputs": {"image": look_name(i)}},
                     "3": {"class_type": "TextGenerate", "inputs": {"clip": ["1", 0], "prompt": instruction, "image": ["2", 0],
                                                                    "max_length": d["tokens"], "sampling_mode": "off"}},
                     "4": {"class_type": "PreviewAny", "inputs": {preview_in: ["3", 0]}}}
                txt = _queue_and_wait(job, comfy, g, "4", want="text")
                if txt is None:
                    return None
                t = " ".join(str(x) for x in (txt if isinstance(txt, list) else [txt])).strip()
                return re.sub(r"<think>.*?</think>", "", t, flags=re.S).strip()
            t = ask(d["instruction"])
            if t is None:
                return
            t, chatty = _unchat(t)
            if chatty and len(t.split()) < 6:          # it only talked: ask once more, more firmly
                t2 = ask(d.get("strict") or d["instruction"])
                if t2 is None:
                    return
                t = _unchat(t2)[0] or t
            if d["style"] == "tags":
                t = _clean_tags(t)
            descriptions.append(t)
        job.node = None
        base_prompt = params.get("positive", "")
        params = dict(params)
        params["_prompts"] = [_join_description(base_prompt, t, d["style"]) for t in descriptions]

    graph0, _on, warns = build(0, seed)
    job.warnings += warns
    job.graph = graph0
    if job.dry:
        job.status = "built"
        return
    # feathering: each tile fades in over its overlap with the neighbour on that side
    wx = [_ramp(tw, (xs[c - 1] + tw - xs[c]) if c else 0, (xs[c] + tw - xs[c + 1]) if c + 1 < len(xs) else 0) for c in range(len(xs))]
    wy = [_ramp(th, (ys[r - 1] + th - ys[r]) if r else 0, (ys[r] + th - ys[r + 1]) if r + 1 < len(ys) else 0) for r in range(len(ys))]
    keep = float(local.get("keep") or 0)
    job.total = count
    for k in range(count):
        s_k = seed + k
        job.index = k
        acc = np.zeros((H, W, 3), np.float32)
        wsum = np.zeros((H, W, 1), np.float32)
        aacc = np.zeros((H, W, 1), np.float32) if rgba else None     # transparent run: alpha-weighted colours
        first_graph = None
        for i, (x, y) in enumerate(tiles):
            if job.cancel:
                job.status = "cancelled"
                return
            job.tile = job.preview_tile = i
            job.step, job.max, job._sstep = 0, 0, 0
            gr, out_node, _w = build(i, s_k)
            first_graph = first_graph or gr
            files = _queue_and_wait(job, comfy, gr, out_node)
            if files is None:
                return
            f = files[0]
            raw_im = _open_result(comfy.view(f["filename"], f.get("subfolder", ""), f.get("type", "temp")))
            if raw_im.size != (tw, th):
                raw_im = raw_im.resize((tw, th), Image.LANCZOS)
            im = raw_im.convert("RGB")
            if keep > 0:
                im = color_match(im, crops[i], keep, local.get("keep_method") or "reinhard")
            ta = None
            if rgba:      # the tile's alpha: Qwen's own, else the source's for this tile, else opaque
                ta = (raw_im.getchannel("A") if raw_im.mode == "RGBA"
                      else alpha_crops[i] if alpha_crops is not None else None)
            buf = io.BytesIO()
            if ta is not None:
                shown = im.copy(); shown.putalpha(ta); shown.save(buf, "PNG", compress_level=1)
            else:
                im.save(buf, "PNG", compress_level=1)
            job.tile_pngs.append(buf.getvalue())
            job.tile_results.append({"index": k, "i": i, "x": x, "y": y, "w": tw, "h": th, "n": len(job.tile_pngs) - 1})
            c, r = xs.index(x), ys.index(y)
            wgt = (wy[r][:, None] * wx[c][None, :])[..., None]
            if rgba:
                av = (np.asarray(ta, np.float32)[..., None] / 255.0) if ta is not None else np.ones((th, tw, 1), np.float32)
                acc[y:y + th, x:x + tw] += np.asarray(im, np.float32) * wgt * av
                aacc[y:y + th, x:x + tw] += wgt * av
            else:
                acc[y:y + th, x:x + tw] += np.asarray(im, np.float32) * wgt
            wsum[y:y + th, x:x + tw] += wgt
        job.status, job.node = "running", "stitching"
        if rgba:
            alpha = aacc / np.maximum(wsum, 1e-6)
            rgb = np.clip(acc / np.maximum(aacc, 1e-6) + 0.5, 0, 255).astype(np.uint8)
            out = Image.fromarray(rgb)
            if alpha.min() < 0.998:
                out.putalpha(Image.fromarray(np.clip(alpha[..., 0] * 255 + 0.5, 0, 255).astype(np.uint8), "L"))
        else:
            out = Image.fromarray(np.clip(acc / np.maximum(wsum, 1e-6) + 0.5, 0, 255).astype(np.uint8))
        if out.size != tuple(final):
            out = out.resize(tuple(final), Image.LANCZOS)
        meta = dict(meta_base, index=k, first_seed=seed, count=count, seed=s_k)
        if descriptions is not None:
            meta["tile_descriptions"] = descriptions
            meta["tile_grid"] = grid
            # where each tile sat (in redraw pixels) so the Upscale view can label every chunk later
            meta["tile_layout"] = {"redraw": [W, H], "tile": [tw, th], "tiles": grid, "xs": list(xs), "ys": list(ys)}
        _save_pil(job, comfy, cfg, out, meta, s_k, first_graph)
    job.step, job.status = job.max, "done"


# ---------------------------------------------------------------------------------------------------------
# Head swap (Canvas, Qwen-Image 2.1): image_1 = what is inside the box (the body / scene to keep),
# image_2 = the first enabled reference (the head). Same graph as the IDSwap workflow: head-swap LoRA +
# optional fast LoRA, empty latent at the box picture's size (~2 MP, multiple of 32), resolution 0, CFG 1.
# The result is blended back through the inpaint mask, if one is painted, so the rest of the picture keeps
# its original pixels (Qwen 2.1 tends to shift colours and soften the whole image).
# ---------------------------------------------------------------------------------------------------------
HEADSWAP_PROMPT = ("head_swap: start with <image1> as the base image, keeping its lighting, environment, and background. "
                   "remove the head from <image1> completely and replace it with the head from <image2>, preserving the "
                   "hair, eye color, nose structure from <image2>. copy the direction of the eye, head rotation, micro "
                   "expressions from <image1>, high quality, sharp details, 4k")


def _fit_mp(size, mp, mult=32):
    a, b = size
    k = math.sqrt(mp * MP / (a * b))
    return max(mult, int(round(a * k / mult)) * mult), max(mult, int(round(b * k / mult)) * mult)


def _run_headswap(job, comfy, cfg, families, req):
    s, bbox = req["settings"], req["bbox"]
    fam = families["qwen21"]
    bw, bh = int(bbox["w"]), int(bbox["h"])
    init = decode_data_url(req.get("init"))
    if init is None or np.asarray(init.convert("RGBA").getchannel("A")).max() < 2:
        raise ComfyError("Head swap needs a picture inside the bounding box (image_1 – the body / scene).")
    refs = [r for r in req.get("refs", []) if r.get("image")]
    if not refs:
        raise ComfyError("Head swap needs the head picture: add it under Image references (it becomes image_2).")
    init = init.convert("RGBA")
    if init.size != (bw, bh):
        init = init.resize((bw, bh), Image.LANCZOS)
    init_rgb = fill_holes(init) if np.asarray(init.getchannel("A")).min() < 250 else init.convert("RGB")
    job.init_rgba = init
    gw, gh = _fit_mp((bw, bh), float(s.get("hs_mp") or 2.0))
    tag = job.id
    body = comfy.upload_image(init_rgb.resize((gw, gh), Image.LANCZOS), f"{tag}_hs_body.png")
    head = decode_data_url(refs[0]["image"]).convert("RGB")
    head = head.resize(_fit_mp(head.size, float(s.get("hs_mp") or 2.0)), Image.LANCZOS)
    head_name = comfy.upload_image(head, f"{tag}_hs_head.png")
    extra = [r for r in refs[1:]]
    ref_list = [{"image": body}, {"image": head_name}]
    for i, r in enumerate(extra[:8]):
        im = decode_data_url(r["image"]).convert("RGB")
        im.thumbnail((2048, 2048), Image.LANCZOS)
        ref_list.append({"image": comfy.upload_image(im, f"{tag}_hs_ref{i}.png")})
    loras = []
    avail = comfy.options("LoraLoaderModelOnly", "lora_name") or comfy.options("LoraLoader", "lora_name")
    def by_name(f):
        return next((n for n in avail if n.replace("\\", "/").rsplit("/", 1)[-1].lower() == f.lower()), "")
    if not s.get("hs_lora"):
        s = dict(s, hs_lora=by_name("bfs_head_v1.1_qwen_2.1.safetensors"))
    if s.get("hs_fast_lora") is None:
        s = dict(s, hs_fast_lora=by_name("p_qwen_image_2.1_8step_v0.1.safetensors"))
    if s.get("hs_lora"):
        loras.append({"name": s["hs_lora"], "weight": float(s.get("hs_lora_w", 1.0))})
    else:
        job.warnings.append("No head-swap LoRA picked (e.g. bfs_head_v1.1_qwen_2.1) – results are usually much weaker without it.")
    if s.get("hs_fast_lora"):
        loras.append({"name": s["hs_fast_lora"], "weight": 1.0})
    loras += [l for l in s.get("loras", []) if l.get("enabled", True) and l.get("name")]
    steps = int(s.get("hs_steps") or 0) or (8 if s.get("hs_fast_lora") else 25)
    prompt = (s.get("hs_prompt") or "").strip() or HEADSWAP_PROMPT
    # inpaint mask = where the result may change; without one the whole box is replaced
    comp_mask = None
    mask_a = alpha_of(decode_data_url(req.get("mask")), (bw, bh))
    if mask_a is not None and mask_a.max() > 0.02:
        blur = float(s.get("mask_blur", 8))
        comp_mask = to_mask_img((mask_a > 0.02).astype(np.float32))
        if blur > 0:
            comp_mask = comp_mask.filter(ImageFilter.MaxFilter(max(3, int(blur) | 1))).filter(ImageFilter.GaussianBlur(blur))
    seed = int(s.get("seed", 0))
    if s.get("random_seed", True) or seed < 0:
        seed = random.randint(0, 2 ** 48)
    params = {"model": s.get("model"), "clip": s.get("clip"), "clip_type": s.get("clip_type") or None,
              "vae": s.get("vae") or None, "loras": loras, "positive": prompt, "negative": s.get("negative", ""),
              "steps": steps, "cfg": 1.0, "sampler": "euler", "scheduler": "simple", "denoise": 1.0, "batch": 1,
              "width": gw, "height": gh, "refs": ref_list, "regions": [], "controls": [], "init": None, "mask": None,
              "encoder_extra": {"resolution": 0}, "model_cache": True, "seed": seed}

    def build_for(s_i):
        p = dict(params, seed=s_i, positive=resolve_dynamic(prompt, s_i, "positive"))
        gr, on, wr = workflows.build(comfy, "qwen21", fam, p)
        return gr, on, wr, {"positive": p["positive"]}

    graph, out_node, warns, _ = build_for(seed)
    job.warnings += warns
    job.graph = graph
    if job.dry:
        job.status = "built"
        return
    meta = {"app": "UnstableAI", "family": "qwen21", "family_label": fam["label"], "mode": "headswap",
            "model": params["model"], "clip": params["clip"], "vae": params["vae"], "positive": prompt, "negative": "",
            "loras": [{"name": l["name"], "weight": l.get("weight", 1.0)} for l in loras], "cfg": 1.0, "steps": steps,
            "sampler": "euler", "scheduler": "simple", "denoise": 1.0,
            "bbox": {"x": int(bbox["x"]), "y": int(bbox["y"]), "w": bw, "h": bh}, "generation_size": {"w": gw, "h": gh},
            "regions": [], "controls": [], "references": [{"slot": "image_2", "role": "head"}],
            "tab": "canvas", "settings": editor_settings(s)}
    count = max(1, min(64, int(s.get("count", 1) or 1)))
    _run_series(job, comfy, cfg, build_for, meta, (bw, bh), seed, count, comp_mask,
                init_rgb if comp_mask is not None else None)
