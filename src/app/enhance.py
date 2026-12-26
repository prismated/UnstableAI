"""AI upscaler (Upscale tab, method "aiup") and Repair tools (Restoration tab, method "repair").

Small fixed networks (Real-ESRGAN, DAT2, RealPLKSR, GFPGAN), Kandinsky ImageSR 2.0 and FLUX.2 Klein 4B, all run in
ComfyUI: its own nodes load and run the models, the UnstableAI node pack (comfy_nodes/comfyui-unstableai/enhance.py)
does what ComfyUI has no node for. Models, defaults and the order of the steps follow RePixel
(https://github.com/juansebsol/re-pixel, MIT or Apache-2.0).
"""
import math
import re
import time

import numpy as np
from PIL import Image

from . import workflows
from .comfy import ComfyError
from .workflows import Graph, _load_image, out

MP = 1_000_000
MAX_SIDE = 16384
MAX_PASSES = 3
MAX_PASS_MP = 100                       # what one pass of an upscaler may make; a larger picture goes in smaller
PACK = "File › Model Manager › Node packs › UnstableAI nodes › Install / Update, then restart ComfyUI"

# id, name in the list, file name in models/upscale_models, factor, Model Manager slot, what it is good at
UPSCALERS = [
    {"id": "general", "label": "Real-ESRGAN General v3", "match": r"^realesr-general-x4v3\.", "scale": 4, "slot": "ai.general",
     "note": "Most pictures, also slightly soft photos. Fast. Denoise can be set."},
    {"id": "dat2", "label": "4xBHI DAT2 real", "match": r"^4xbhi[_-]?dat2[_-]?real\.", "scale": 4, "slot": "ai.dat2",
     "note": "Fur, foliage, fabric and noisy photos. The best detail of the small models, slow."},
    {"id": "x4plus", "label": "RealESRGAN x4plus", "match": r"^realesrgan[_-]x4plus\.", "scale": 4, "slot": "up.esrgan",
     "note": "The classic one: clean and soft."},
    {"id": "nomosweb", "label": "4xNomosWebPhoto RealPLKSR", "match": r"^4xnomoswebphoto[_-]realplksr\.", "scale": 4, "slot": "ai.nomosweb",
     "note": "Photos from the web: resized, recompressed, a little noisy."},
    {"id": "anime", "label": "Real-ESRGAN Anime v3", "match": r"^realesr-animevideov3\.", "scale": 4, "slot": "ai.anime",
     "note": "Anime and cartoons with clean lines. Very fast."},
    {"id": "text2hd", "label": "2x Text2HD RealPLKSR", "match": r"^2x_text2hd.*realplksr\.", "scale": 2, "slot": "ai.text2hd",
     "note": "Screenshots, scans and documents: keeps letters readable."},
]
BY_ID = {m["id"]: m for m in UPSCALERS}
WDN = r"^realesr-general-wdn-x4v3\."
DEJPG = r"^1xdejpg[_-]realplksr"
FACES = r"^gfpganv?1\.4\."
KANDINSKY = r"^(?!.*flash).*kandinsky.*image.?sr"            # Flash is another network
KLEIN = r"klein.*4b"
AE = r"^ae\.(safetensors|sft)$"
KLEIN_VAE = r"flux2[-_]?vae|flux\.?2.*vae|full_encoder_small_decoder|flux\.?2.*small[-_]?decoder"
KLEIN_CLIP = r"qwen_?3_?4b(?!.*vl)"
# never in the list of other upscale models: made for something else
NOT_UPSCALERS = r"gfpgan|codeformer|restoreformer|latent|minimax|dejpg|" + WDN[1:]
KAND_TILES = (1024, 1280, 1536, 2048)     # its overlap is a quarter of the tile, as in its own pipeline
KLEIN_TILE, KLEIN_OVERLAP = 768, 192
DUST_PROMPT = "Remove the dust specks, hairs and scratches from this scanned photograph. Change nothing else."
COLOR_PROMPT = "Colorize this black and white photograph with natural, realistic colors. Change nothing else."


def _base(n):
    return n.replace("\\", "/").rsplit("/", 1)[-1]


def _find(files, rx):
    return [f for f in files if re.search(rx, _base(f), re.I)]


def status(comfy):
    """What of all this the connected ComfyUI has: file names (None = missing)."""
    up = comfy.options("UpscaleModelLoader", "model_name")
    first = lambda files, rx: (_find(files, rx) or [None])[0]  # noqa: E731
    known = {m["id"]: first(up, m["match"]) for m in UPSCALERS}
    others = [f for f in up if f not in known.values() and not re.search(NOT_UPSCALERS, _base(f), re.I)]
    unets = comfy.options("UNETLoader", "unet_name")
    klein = [f for f in _find(unets, KLEIN) if not f.lower().endswith(".gguf")]
    klein.sort(key=lambda f: ("base" in f.lower(), f.lower()))          # the distilled model needs 2 steps, the base one 20
    vaes = comfy.options("VAELoader", "vae_name")
    return {"nodes": all(comfy.has(n) for n in ("UAI_RestoreFaces", "UAI_KeepDamage", "UAI_TakeColors", "UAI_UpscaleModelMix", "UAI_FaceModelLoader")),
            "models": known, "others": others, "wdn": first(up, WDN), "dejpg": first(up, DEJPG), "faces": first(up, FACES),
            "kandinsky": sorted(_find(unets, KANDINSKY), key=lambda f: ("int8" not in f.lower(), f.lower())),
            "kand_nodes": comfy.has("KandinskyImageSRScheduler") and comfy.has("SplitImageToTileList"), "ae": first(vaes, AE),
            "klein": klein, "klein_vae": first(vaes, KLEIN_VAE), "klein_clip": first(comfy.options("CLIPLoader", "clip_name"), KLEIN_CLIP),
            "list": [{k: m[k] for k in ("id", "label", "scale", "slot", "note")} for m in UPSCALERS]}


# ---------------------------------------------------------------------------------------------- sizes
def _num(v, lo, hi, default):
    try:
        v = float(v)
    except (TypeError, ValueError):
        return default
    return min(hi, max(lo, v)) if v == v else default


def other_scale(name):
    """The factor in a file name (4x-UltraSharp, OmniSR_X2 ...), 4 when there is none."""
    m = re.search(r"(?<![a-z0-9])x?([1-8])x(?![a-z0-9]*x\d)|x([1-8])(?!\d)", _base(name).lower())
    return int(m.group(1) or m.group(2)) if m else 4


def real_detail(img):
    """How many times larger than its real detail a picture is: 1 to 4. A blurry or enlarged picture loses nothing when
    it is shrunk 2, 3 or 4 times; the upscaler then sees detail at the size it knows and draws it anew."""
    w, h = img.size
    cw, ch = min(w, 1024), min(h, 1024)
    x, y = (w - cw) // 2, (h - ch) // 2
    a = np.asarray(img.convert("RGB").crop((x, y, x + cw, y + ch)), np.float32)
    luma = Image.fromarray(a @ np.array([0.299, 0.587, 0.114], np.float32), "F")
    best, m = 1, 8
    if min(cw, ch) < 64:
        return 1
    src = np.asarray(luma)[m:-m, m:-m]
    for k in (2, 3, 4):
        back = luma.resize((max(1, round(cw / k)), max(1, round(ch / k))), Image.LANCZOS).resize((cw, ch), Image.LANCZOS)
        if float(np.sqrt(np.mean((np.asarray(back)[m:-m, m:-m] - src) ** 2))) > 1.5:
            break
        best = k
    return best


def target_size(a, b, u):
    mode = u.get("ai_size") or "factor"
    if mode == "mp":
        k = math.sqrt(_num(u.get("ai_mp"), 0.1, 256, 16.0) * MP / (a * b))
        return max(1, round(a * k)), max(1, round(b * k))
    if mode == "exact":
        w, h = int(_num(u.get("ai_w"), 0, MAX_SIDE, 0)), int(_num(u.get("ai_h"), 0, MAX_SIDE, 0))
        if w > 0 and h > 0 and abs(w * b / (h * a) - 1) < 0.02:
            return w, h
        w = w or a * 2
        return w, max(1, round(w * b / a))
    k = _num(u.get("ai_factor"), 1, 8, 4.0)
    return max(1, round(a * k)), max(1, round(b * k))


def _passes(a, b, W, H, scale):
    """[(in w, in h, out w, out h)]: the model multiplies by `scale` each time, at most three times. A later pass starts no
    larger than it needs to reach W x H."""
    res, cw, ch = [], a, b
    for n in range(MAX_PASSES):
        k = 1.0
        if n:
            k = min(k, max(W / (cw * scale), H / (ch * scale)))
        most = max(W * H, MAX_PASS_MP * MP)
        k = min(k, math.sqrt(most / (cw * ch * scale * scale)), MAX_SIDE / (max(cw, ch) * scale))
        iw, ih = (cw, ch) if k > 0.999 else (max(1, math.ceil(cw * k)), max(1, math.ceil(ch * k)))
        res.append((iw, ih, iw * scale, ih * scale))
        cw, ch = iw * scale, ih * scale
        if scale < 2 or (cw >= W * 0.999 and ch >= H * 0.999):
            break
    return res


def _grid(w, h, tile, overlap):
    tw, th = min(w, tile), min(h, tile)
    n = lambda s, t: 1 if s <= t else math.ceil((s - overlap) / (t - overlap))  # noqa: E731
    return n(w, tw), n(h, th), tw, th


_up16 = lambda v: max(16, math.ceil(v / 16) * 16)  # noqa: E731


def _kand_passes(a, b, W, H):
    """[(w, h, scale)]: the size each run works at. One run covers up to 4x."""
    f = max(W / a, H / b, 1.0)
    first = min(4.0, f)
    res = [(_up16(a * first), _up16(b * first), first)] if f > 4.001 else [(_up16(W), _up16(H), first)]
    if f > 4.001:
        res.append((_up16(W), _up16(H), min(4.0, f / 4)))
    return res


def _kand_tile(u):
    t = int(_num(u.get("ai_tile"), 1024, 2048, 1024))
    return t if t in KAND_TILES else 1024


def _tools(u, repair):
    """The switches of either tab as numbers 0..1 and flags."""
    pct = lambda k, d: _num(u.get(k), 0, 100, d) / 100  # noqa: E731
    p = "rp_" if repair else "ai_"
    return {"dust": repair and bool(u.get("rp_dust")), "color": repair and bool(u.get("rp_color")), "color_strength": pct("rp_color_strength", 75),
            "decomp": pct(p + "decomp", 0), "sharpen": pct(p + "sharpen", 0), "faces": bool(u.get(p + "faces")),
            "face_strength": pct(p + "face_strength", 80), "denoise": pct(p + "denoise", 0 if repair else 100)}


def plan(a, b, u, detail=1):
    """Everything about sizes: the result, what the upscaler gets, its passes or tiles, and the work for the time estimate."""
    repair = u.get("method") == "repair"
    t = _tools(u, repair)
    model = "general" if repair else (u.get("ai_model") or "general")
    W, H = (a, b) if repair else target_size(a, b, u)
    work, tiles, key = 0.0, None, []
    k = 1
    if not repair:
        want = str(u.get("ai_detail") or "auto")
        k = int(want) if want in ("1", "2", "3", "4") else (1 if model == "kandinsky" else max(1, min(4, int(detail or 1))))
    sa, sb = max(1, round(a / k)), max(1, round(b / k))
    pl = {"final_w": W, "final_h": H, "w": W, "h": H, "cols": 1, "rows": 1, "tile_w": W, "tile_h": H, "detail": k, "in_w": sa, "in_h": sb}
    if model == "kandinsky":
        runs, tile = _kand_passes(sa, sb, W, H), _kand_tile(u)
        grids = [_grid(w, h, tile, tile // 4) for w, h, _s in runs]
        tiles = sum(c * r for c, r, _w, _h in grids)
        work += tiles
        key.append("kandinsky:" + _base(u.get("ai_kandinsky") or "") + ("" if tile == 1024 else f":{tile}"))
        pl["tile"] = tile
        pl["runs"] = runs
        if len(runs) == 1:
            (w, h, _s), (c, r, tw, th) = runs[0], grids[0]
            pl.update(w=w, h=h, cols=c, rows=r, tile_w=tw, tile_h=th)
    elif not repair or t["denoise"] > 0:
        scale = other_scale(u.get("ai_other") or "") if model == "other" else BY_ID.get(model, UPSCALERS[0])["scale"]
        pl["passes"] = _passes(sa, sb, W, H, scale) if not repair else _passes(a, b, a, b, 4)
        work += sum(p[0] * p[1] for p in pl["passes"]) / MP
        key.append(_base(u.get("ai_other") or "") if model == "other" else model)
    if t["dust"]:
        c, r, _tw, _th = _grid(_up16(a), _up16(b), KLEIN_TILE, KLEIN_OVERLAP)
        tiles = (tiles or 0) + c * r
        work += c * r
        key.append("dust")
        pl["dust_tiles"] = c * r
    if t["color"]:
        work += 1
        key.append("color")
    if t["decomp"] > 0:
        work += a * b / MP
        key.append("decomp")
    if t["faces"]:
        key.append("faces")
    if repair and (t["dust"] or t["color"]):
        key.append(_base(u.get("rp_klein") or ""))
    pl.update(tiles=tiles or 0, work=round(max(work, 0.05), 3), key="|".join(key) or "none")
    return pl


# ---------------------------------------------------------------------------------------------- graph
def _scale(g, image, w, h, method="lanczos"):
    return out(g.add("ImageScale", image=image, upscale_method=method, width=int(w), height=int(h), crop="disabled"))


def _loader(g, name):
    return out(g.add("UpscaleModelLoader", model_name=name))


def _general(g, p):
    m = _loader(g, p["general"])
    return m if p["denoise"] >= 0.999 else out(g.add("UAI_UpscaleModelMix", model_a=m, model_b=_loader(g, p["wdn"]), amount=round(p["denoise"], 3)))


def _run_passes(g, model, image, size, passes):
    for iw, ih, ow, oh in passes:
        if size != (iw, ih):
            image = _scale(g, image, iw, ih)
        image = out(g.add("ImageUpscaleWithModel", upscale_model=model, image=image))
        size = (ow, oh)
    return image, size


def _blend(g, a, b, amount):
    return b if amount >= 0.999 else out(g.add("ImageBlend", image1=a, image2=b, blend_factor=round(amount, 3), blend_mode="normal"))


def _klein(g, p, image, w, h, prompt, models):
    """One FLUX.2 Klein edit of `image` (a picture or a list of tiles, w x h, multiples of 16)."""
    model, clip, vae = models
    base = "base" in _base(p["klein"]).lower()
    pos = out(g.add("CLIPTextEncode", clip=clip, text=prompt))
    neg = out(g.add("CLIPTextEncode", clip=clip, text="")) if base else out(g.add("ConditioningZeroOut", conditioning=pos))
    lat = out(g.add("VAEEncode", pixels=image, vae=vae))
    pos, neg = (out(g.add("ReferenceLatent", conditioning=c, latent=lat)) for c in (pos, neg))
    guider = out(g.add("CFGGuider", model=model, positive=pos, negative=neg, cfg=4.0 if base else 1.0))
    s = g.add("SamplerCustomAdvanced", noise=out(g.add("RandomNoise", noise_seed=0)), guider=guider,
              sampler=out(g.add("KSamplerSelect", sampler_name="euler")),
              sigmas=out(g.add("Flux2Scheduler", steps=20 if base else 2, width=w, height=h)),
              latent_image=out(g.add("EmptyFlux2LatentImage", width=w, height=h, batch_size=1)))
    return out(g.add("VAEDecode", samples=out(s), vae=vae))


def build(comfy, p):
    """p: image, w, h (the picture), pad (w, h: its edges repeated up to multiples of 16, or None), W, H, plan, tools and
    file names. -> (nodes, output node, warnings)"""
    g = Graph(comfy)
    w, h, pl, t = p["w"], p["h"], p["plan"], p["tools"]
    W, H = pl["final_w"], pl["final_h"]
    img = _load_image(g, p["image"])
    if t["dust"] or t["color"]:
        models = (out(g.add("UNETLoader", unet_name=p["klein"], weight_dtype="default")),
                  out(g.add("CLIPLoader", clip_name=p["klein_clip"], type="flux2")), out(g.add("VAELoader", vae_name=p["klein_vae"])))
    if t["dust"]:
        pw, ph = p["pad"] or (w, h)
        _c, _r, tw, th = _grid(pw, ph, KLEIN_TILE, KLEIN_OVERLAP)
        tiles = out(g.add("SplitImageToTileList", image=img, tile_width=tw, tile_height=th, overlap=KLEIN_OVERLAP))
        drawn = _klein(g, p, tiles, tw, th, DUST_PROMPT, models)
        drawn = out(g.add("ImageMergeTileList", image_list=drawn, final_width=pw, final_height=ph, overlap=KLEIN_OVERLAP))
        img = out(g.add("UAI_KeepDamage", image=img, drawn=drawn))
    if p["pad"]:
        img = out(g.add("ImageCrop", image=img, width=w, height=h, x=0, y=0))
    if t["color"]:
        gray = _scale(g, out(g.add("UAI_Gray", image=img)), 768, 768)
        img = out(g.add("UAI_TakeColors", image=img, drawn=_klein(g, p, gray, 768, 768, COLOR_PROMPT, models), strength=round(t["color_strength"], 3)))
    if t["decomp"] > 0:
        clean = out(g.add("ImageUpscaleWithModel", upscale_model=_loader(g, p["dejpg"]), image=img))
        img = _blend(g, img, clean, t["decomp"])
    source, size, model = img, (w, h), None
    if p["repair"]:
        if t["denoise"] > 0:                                   # Real-ESRGAN General, its result brought back to the picture's size
            model = _general(g, dict(p, denoise=t["denoise"]))
            big, _s = _run_passes(g, model, img, size, pl["passes"])
            img = _blend(g, img, _scale(g, big, w, h), min(1.0, t["denoise"] * 2))
    elif p["model"] == "kandinsky":
        if (pl["in_w"], pl["in_h"]) != size:
            size = (pl["in_w"], pl["in_h"])
            img = _scale(g, img, *size)
        unet = out(g.add("UNETLoader", unet_name=p["kandinsky"], weight_dtype="default"))
        vae = out(g.add("VAELoader", vae_name=p["ae"]))
        guider = out(g.add("BasicGuider", model=unet, conditioning=out(g.add("ConditioningEmpty"))))
        noise, euler = out(g.add("DisableNoise")), out(g.add("KSamplerSelect", sampler_name="euler"))
        # Hann windows as in Kandinsky's own pipeline; without the current UnstableAI nodes, ComfyUI's sine ones
        merge = "UAI_MergeTilesHann" if comfy.has("UAI_MergeTilesHann") else "ImageMergeTileList"
        for rw, rh, s in pl["runs"]:
            ref = img = _scale(g, img, rw, rh, "bicubic") if size != (rw, rh) else img
            _c, _r, tw, th = _grid(rw, rh, pl["tile"], pl["tile"] // 4)
            lat = out(g.add("VAEEncode", pixels=out(g.add("SplitImageToTileList", image=img, tile_width=tw, tile_height=th, overlap=pl["tile"] // 4)), vae=vae))
            sig = out(g.add("KandinskyImageSRScheduler", scale=round(s, 2), creativity=p["creativity"]))
            smp = g.add("SamplerCustomAdvanced", noise=noise, guider=guider, sampler=euler, sigmas=sig, latent_image=lat)
            img = out(g.add(merge, image_list=out(g.add("VAEDecode", samples=out(smp), vae=vae)), final_width=rw, final_height=rh, overlap=pl["tile"] // 4))
            if comfy.has("ColorTransfer"):
                img = out(g.add("ColorTransfer", image_target=img, image_ref=ref, method="wavelet", source_stats="per_frame", strength=1.0))
            size = (rw, rh)
    else:
        model = _general(g, dict(p, denoise=t["denoise"])) if p["model"] == "general" else _loader(g, p["file"])
        img, size = _run_passes(g, model, img, size, pl["passes"])
    if size != (W, H):
        img = _scale(g, img, W, H)
    if t["sharpen"] > 0:                                       # before the faces: a restored face is sharp already
        img = out(g.add("ImageSharpen", image=img, sharpen_radius=3, sigma=1.0, alpha=round(0.15 * t["sharpen"], 4)))
    if t["faces"]:
        img = out(g.add("UAI_RestoreFaces", source=source, image=img, face_model=out(g.add("UAI_FaceModelLoader", model_name=p["faces"])),
                        strength=round(t["face_strength"], 3), upscale_model=model))
    return g.nodes, g.add("PreviewImage", images=img), g.warnings


# ---------------------------------------------------------------------------------------------- run
def _missing(what, where):
    return ComfyError(f"{what} is missing – download it here in the panel, or in File › Model Manager › Models › {where}.")


def run(job, comfy, cfg, req):
    from . import generate as G
    u = req.get("upscale") or {}
    repair = u.get("method") == "repair"
    st, t = status(comfy), _tools(u, repair)
    model = "general" if repair else (u.get("ai_model") or "general")
    if not (repair or model in BY_ID or model in ("kandinsky", "other")):
        raise ComfyError(f"Unknown upscaler '{model}'.")
    if repair and not (t["dust"] or t["color"] or t["faces"] or t["decomp"] or t["denoise"] or t["sharpen"]):
        raise ComfyError("Repair tools: switch at least one tool on.")
    p = {"repair": repair, "model": model, "tools": t, "pad": None, "creativity": _num(u.get("ai_creativity"), 0, 8, 4.0)}
    if (t["faces"] or t["dust"] or t["color"] or ((repair or model == "general") and 0 < t["denoise"] < 0.999) or (model == "general" and not repair and t["denoise"] < 0.999)) and not st["nodes"]:
        raise ComfyError(f"This needs the current UnstableAI nodes in ComfyUI: {PACK}.")
    use = model
    if repair or model == "general":
        if not repair or t["denoise"] > 0:
            p["general"], p["wdn"] = st["models"]["general"], st["wdn"]
            if not p["general"]:
                raise _missing("Real-ESRGAN General v3", "AI upscalers")
            if t["denoise"] < 0.999 and not p["wdn"]:
                raise _missing("The weak-denoise half of Real-ESRGAN General v3 (for Denoise below 100 %)", "AI upscalers")
    elif model == "kandinsky":
        if not st["kand_nodes"]:
            raise ComfyError("Kandinsky ImageSR 2.0 needs ComfyUI 0.50.0 or newer (December 2026). The Kandinsky 5 nodes of older versions are for video and can't run it.")
        if not st["kandinsky"]:
            raise _missing("Kandinsky ImageSR 2.0", "AI upscalers")
        if not st["ae"]:
            raise _missing("The FLUX.1 VAE (ae.safetensors) for Kandinsky ImageSR", "AI upscalers")
        p["kandinsky"] = u.get("ai_kandinsky") if u.get("ai_kandinsky") in st["kandinsky"] else st["kandinsky"][0]
        p["ae"] = st["ae"]
        use = p["kandinsky"]
    else:
        p["file"] = (u.get("ai_other") if u.get("ai_other") in st["others"] else None) if model == "other" else st["models"][model]
        if not p["file"]:
            raise ComfyError("Choose the upscale model file.") if model == "other" else _missing(BY_ID[model]["label"], "AI upscalers")
        use = p["file"]
    if t["decomp"] > 0:
        p["dejpg"] = st["dejpg"]
        if not p["dejpg"]:
            raise _missing("1xDeJPG (Compression repair)", "Repair tools")
    if t["faces"]:
        p["faces"] = st["faces"]
        if not p["faces"]:
            raise _missing("GFPGAN v1.4 (Restore faces)", "Repair tools")
    if t["dust"] or t["color"]:
        for key, name in (("klein", "FLUX.2 Klein 4B"), ("klein_clip", "The text encoder of FLUX.2 Klein 4B (qwen_3_4b)"), ("klein_vae", "The FLUX.2 VAE")):
            if not st[key]:
                raise _missing(name, "Repair tools" if key == "klein" else "FLUX.2 Klein")
        p.update(klein=u.get("rp_klein") if u.get("rp_klein") in st["klein"] else st["klein"][0], klein_clip=st["klein_clip"], klein_vae=st["klein_vae"])
        if "base" in _base(p["klein"]).lower():
            job.warnings.append(f"{_base(p['klein'])} is the base model: it needs 20 steps with CFG, the distilled FLUX.2 Klein 4B only 2 – about 20 times faster.")

    src = G.decode_data_url(req.get("source"))
    if src is None:
        raise ComfyError(f"Pick the picture to {'repair' if repair else 'upscale'} first.")
    rgba = src.convert("RGBA")
    alpha = rgba.getchannel("A")
    if alpha.getextrema()[0] >= 255:
        alpha = None
    pic = G.fill_holes(rgba).convert("RGB") if alpha is not None else rgba.convert("RGB")
    a, b = pic.size
    pl = plan(a, b, dict(u, ai_kandinsky=p.get("kandinsky", ""), rp_klein=p.get("klein", "")),
              real_detail(pic) if not repair and model != "kandinsky" and str(u.get("ai_detail") or "auto") == "auto" else 1)
    W, H = pl["final_w"], pl["final_h"]
    if max(W, H) > MAX_SIDE:
        raise ComfyError(f"{W} × {H} is too large (at most {MAX_SIDE} px per side) – choose a smaller size.")
    if not repair and model != "kandinsky" and pl["passes"][-1][2] < W * 0.98:
        job.warnings.append(f"The upscaler reached {pl['passes'][-1][2]} × {pl['passes'][-1][3]}; the rest up to {W} × {H} is plain enlargement.")
    if t["dust"] and (a % 16 or b % 16):
        pw, ph = _up16(a), _up16(b)
        pic = Image.fromarray(np.pad(np.asarray(pic), ((0, ph - b), (0, pw - a), (0, 0)), mode="edge"))
        p["pad"] = (pw, ph)
    p.update(image=comfy.upload_image(pic, f"{job.id}_upsrc.png"), w=a, h=b, plan=pl)
    job.plan = info = {"result": [W, H], "redraw": [pl["w"], pl["h"]], "tiles": [pl["cols"], pl["rows"]], "tile": [pl["tile_w"], pl["tile_h"]],
                       "no_preview": repair or len(pl.get("runs") or []) > 1}

    def build_for(_seed):
        return (*build(comfy, p), {})

    graph, _on, warns, _x = build_for(0)
    job.warnings += warns
    job.graph = graph
    if job.dry:
        job.status = "built"
        return
    name = "Repair tools" if repair else "Kandinsky ImageSR 2.0" if model == "kandinsky" else BY_ID[model]["label"] if model in BY_ID else _base(p["file"])
    keep = "rp_" if repair else "ai_"
    tab = "restore" if repair else "upscale"
    meta = {"app": "UnstableAI", "tab": tab, "mode": tab, "method": u.get("method"), "family": "upscaler", "family_label": name, "model": _base(use) if not repair else name,
            "clip": None, "vae": None, "positive": "", "negative": "", "loras": [], "cfg": 1, "steps": 1, "sampler": "", "scheduler": "", "denoise": 1.0, "deterministic": True,
            "source_size": {"w": a, "h": b}, "generation_size": {"w": W, "h": H}, "upscale": {k: v for k, v in u.items() if k.startswith(keep) or k == "method"},
            "plan": dict(info, passes=len(pl.get("passes") or pl.get("runs") or []), real_detail=pl["detail"])}
    if repair:
        meta["models_used"] = sorted({_base(p[k]) for k in ("general", "wdn", "dejpg", "faces", "klein") if p.get(k)})

    def post(full):
        full = full.convert("RGB")
        if alpha is not None:
            full = full if full.size == (W, H) else full.resize((W, H), Image.LANCZOS)
            full.putalpha(alpha if alpha.size == (W, H) else alpha.resize((W, H), Image.LANCZOS))
        return full

    t0 = time.time()
    # the same settings always give the same picture: one run, no seed
    G._run_series(job, comfy, cfg, build_for, meta, (W, H), 0, 1, post=post)
    heavy = {n for n, v in graph.items() if v["class_type"] in ("ImageUpscaleWithModel", "SamplerCustomAdvanced", "UAI_RestoreFaces")}
    if job.meta and not (heavy & (getattr(job, "cached", None) or set())):
        job.meta[-1]["timing"] = {"key": pl["key"], "work": pl["work"], "seconds": round(time.time() - t0, 1)}
