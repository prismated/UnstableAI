"""3D View tab: one picture -> a 3D gaussian splat with TripoSplat (built into ComfyUI), viewed in the browser.

TripoSplat reads only the picture, so the tab's shape description becomes a "shape hint" (UnstableAI's
UAI_TripoSplatShapeGuide node; the same shapecue.py draws the hint's preview here). Kinds of run:
  view3d      the picture (cut out by its transparency, or by BiRefNet) -> .ksplat (+ an export file)
  view3d_cut  only the cut-out: BiRefNet removes the background, the picture comes back with transparency"""
import importlib.util
import io
import json
import re
import time
from datetime import datetime

import numpy as np
from PIL import Image

from . import config
from .comfy import ComfyError
from .workflows import Graph, out

NODES = ("TripoSplatPreprocessImage", "TripoSplatConditioning", "VAEDecodeTripoSplat", "SplatToFile3D", "SaveGLB")
GUIDE = "UAI_TripoSplatShapeGuide"
EXPORTS = ("spz", "ply", "ksplat")
# file name patterns of the models (the Manager's 3D View slots download them)
# two models on the same nodes: TripoSplat (VAST-AI) and Idol (its fine-tune, sharper on stylized characters and props)
ENGINES = {"triposplat": "TripoSplat", "idol": "Idol"}
ENGINE_PICK = {
    "triposplat": {"unet": [r"triposplat(?!.*(vae|decoder))"], "splat_vae": [r"triposplat.*(vae|decoder)"]},
    "idol": {"unet": [r"(^|[^a-z])idol(?!.*(vae|decoder))"], "splat_vae": [r"(^|[^a-z])idol.*(decoder|vae)"]},
}
PICK = {
    "unet": ("UNETLoader", "unet_name", [r"triposplat(?!.*vae)"]),
    "dino": ("CLIPVisionLoader", "clip_name", [r"dino_?v3.*vit_?h", r"dino_?v3(?!.*naf)", r"dino_?v3"]),   # ViT-H/16+ (fp16 or bf16)   # ViT-H/16+ is what TripoSplat uses
    "splat_vae": ("VAELoader", "vae_name", [r"triposplat.*vae|triposplat_vae"]),
    # only the encoder is used: FLUX.2's own VAE, or BFL's full-encoder / small-decoder file (same encoder)
    "flux2_vae": ("VAELoader", "vae_name", [r"^(?!.*small)(flux2[-_]?vae|flux\.?2.*vae)", r"full_encoder", r"flux2|flux\.?2"]),
    "birefnet": ("LoadBackgroundRemovalModel", "bg_removal_name", [r"birefnet", r"."]),
}
LABELS = {"unet": "Model", "dino": "DINOv3 image encoder", "splat_vae": "VAE decoder",
          "flux2_vae": "FLUX.2 VAE", "birefnet": "BiRefNet (background removal)"}

_cue_mod = None


def shapecue():
    """UnstableAI's node pack's shapecue.py (numpy + Pillow): the same code draws the hint in ComfyUI."""
    global _cue_mod
    if _cue_mod is None:
        from . import manager
        f = manager.LOCAL_NODES / "comfyui-unstableai" / "shapecue.py"
        spec = importlib.util.spec_from_file_location("uai_shapecue", f)
        _cue_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(_cue_mod)
    return _cue_mod


def pick_models(comfy, chosen=None, engine="triposplat"):
    """{role: file} for the models found in ComfyUI (an explicit choice wins), and the roles missing."""
    found, missing = {}, []
    for role, (node, name, rxs) in PICK.items():
        rxs = ENGINE_PICK.get(engine, ENGINE_PICK["triposplat"]).get(role, rxs)
        opts = comfy.options(node, name) if comfy.has(node) else []
        want = (chosen or {}).get(role)
        if want and want in opts:
            found[role] = want
            continue
        hit = None
        for rx in rxs:
            hit = next((o for o in opts if re.search(rx, o.split("/")[-1].split("\\")[-1], re.I)), None)
            if hit:
                break
        if hit:
            found[role] = hit
        else:
            missing.append(role)
    return found, missing


def status(comfy):
    """For /api/models: can this ComfyUI make splats, which files it would use, the model lists."""
    nodes = [n for n in NODES if not comfy.has(n)]
    engines = {}
    for e in ENGINES:
        found, missing = pick_models(comfy, engine=e)
        engines[e] = {"label": ENGINES[e], "ok": not nodes and not [m for m in missing if m != "birefnet"],
                      "models": found, "missing": missing}
    first = next((e for e in ENGINES if engines[e]["ok"]), "triposplat")
    found, missing = engines[first]["models"], engines[first]["missing"]
    return {"ok": any(x["ok"] for x in engines.values()), "missing_nodes": nodes, "engines": engines, "default": first,
            "models": found, "missing": missing, "labels": LABELS, "guide": comfy.has(GUIDE),
            "bg_removal": comfy.has("RemoveBackground") and "birefnet" in found}


def _decode(data_url):
    raw = data_url.split(",", 1)[1] if "," in data_url else data_url
    import base64
    return Image.open(io.BytesIO(base64.b64decode(raw)))


def has_alpha(img):
    """Does the picture carry a cut-out (some clearly transparent pixels)?"""
    if img.mode != "RGBA":
        return False
    a = np.asarray(img.getchannel("A"))
    return bool((a < 128).mean() > 0.005 and (a >= 128).mean() > 0.005)


def cue_preview(data_url, description, shape, size=384):
    """The shape hint the run would use, drawn from the picture's transparency (data URL PNG)."""
    sc = shapecue()
    key, word = sc.resolve(description, shape)
    img = _decode(data_url).convert("RGBA") if data_url else None
    if img is None:
        return {"shape": key, "word": word, "image": None, "alpha": False}
    k = min(1.0, size / max(img.size))
    small = img.resize((max(1, round(img.width * k)), max(1, round(img.height * k))), Image.LANCZOS)
    cut = has_alpha(small)
    a = np.asarray(small.getchannel("A"), np.float32) / 255 if cut else np.ones((small.height, small.width), np.float32)
    pic = None
    if key:
        c = sc.cue(a, key)
        rgba = np.concatenate([c, a[..., None]], -1)
        buf = io.BytesIO()
        Image.fromarray((rgba * 255).astype(np.uint8), "RGBA").save(buf, "PNG")
        import base64
        pic = "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()
    return {"shape": key, "word": word, "image": pic, "alpha": bool(cut)}


# ---------------------------------------------------------------------------------------------------------------
def run(job, comfy, cfg, req, queue_and_wait):
    """kind view3d / view3d_cut (generate._run_inner hands them here)."""
    v = req.get("view3d") or {}
    comfy.object_info()
    lack = [n for n in NODES if not comfy.has(n)]
    if lack:
        raise ComfyError("This ComfyUI has no TripoSplat nodes (" + ", ".join(lack) + ") – update ComfyUI "
                         "(Manager › Workflows › Update ComfyUI).")
    engine = v.get("engine") if v.get("engine") in ENGINES else "triposplat"
    found, missing = pick_models(comfy, v.get("models"), engine)
    if not v.get("image"):
        raise ComfyError("Choose a picture first (drop it on the view, paste it, or send one from a Canvas tab).")
    src = _decode(v["image"]).convert("RGBA")
    cut = has_alpha(src)
    tag = job.id[:6]
    name = comfy.upload_image(src, f"{tag}_3d_src.png")
    g = Graph(comfy)
    li = g.add("LoadImage", image=name)

    def birefnet():
        if "birefnet" in missing or not comfy.has("RemoveBackground"):
            raise ComfyError("Background removal needs BiRefNet: Manager › Models › 3D View (TripoSplat) downloads it "
                             "(models/background_removal).")
        bm = g.add("LoadBackgroundRemovalModel", bg_removal_name=found["birefnet"])
        return out(g.add("RemoveBackground", bg_removal_model=out(bm), image=out(li)))

    if req.get("kind") == "view3d_cut":
        job.total, job.status = 1, "running"
        m = birefnet()
        rgba = g.add("JoinImageWithAlpha", image=out(li), alpha=out(g.add("InvertMask", mask=m)))
        sv = g.add("SaveImage", images=out(rgba), filename_prefix="UnstableAI/3d_cutout")
        job.graph = g.nodes
        if job.dry:                            # the Workflow button: show the graph, do not run it
            job.status = "built"
            return
        files = queue_and_wait(job, comfy, g.nodes, sv)
        if files is None:
            return
        raw = comfy.view(files[0]["filename"], files[0].get("subfolder", ""), files[0].get("type", "output"))
        im = Image.open(io.BytesIO(raw)).convert("RGBA")
        buf = io.BytesIO()
        im.save(buf, "PNG", compress_level=1)
        job.images.append(buf.getvalue())
        job.meta.append({"kind": "view3d_cut", "w": im.width, "h": im.height})
        job.status = "done"
        return

    need = [r for r in ("unet", "dino", "splat_vae", "flux2_vae") if r in missing]
    if need:
        raise ComfyError(f"Missing for the 3D View ({ENGINES[engine]}): " + ", ".join(LABELS[r] for r in need)
                         + " – Manager › Models › 3D View (TripoSplat / Idol) downloads them"
                         + (" (or tools\\get_idol_models.bat)." if engine == "idol" else "."))
    # what is the object: its transparency, BiRefNet, or the whole picture
    bg = v.get("background", "auto")
    if cut and bg != "birefnet":
        mask = out(g.add("InvertMask", mask=out(li, 1)))
        how = "the picture's transparency"
    elif bg in ("auto", "birefnet") and "birefnet" not in missing and comfy.has("RemoveBackground"):
        mask = birefnet()
        how = "BiRefNet"
    else:
        mask = out(g.add("InvertMask", mask=out(li, 1)))      # no transparency: the whole picture is the object
        how = "the whole picture"
        job.warnings.append("The picture has no transparency and the background is not removed, so the whole "
                            "rectangle becomes the object. Use Remove background (BiRefNet) for a cut-out.")
    size = 1024
    erode = int(v.get("erode", 1))
    pre = g.add("TripoSplatPreprocessImage", image=out(li), mask=mask, erode_radius=erode, size=size)
    unet = g.add("UNETLoader", unet_name=found["unet"])
    cv = g.add("CLIPVisionLoader", clip_name=found["dino"])
    svae = g.add("VAELoader", vae_name=found["splat_vae"])
    fvae = g.add("VAELoader", vae_name=found["flux2_vae"])
    cond = g.add("TripoSplatConditioning", clip_vision=out(cv), vae=out(fvae), image=out(pre))
    pos = out(cond, 0)
    sc = shapecue()
    desc, shape = (v.get("description") or "").strip(), v.get("shape") or "auto"
    strength = max(0.0, min(1.0, float(v.get("strength", 0.3) or 0)))
    key, word = sc.resolve(desc, shape)
    used = "none"
    if key and strength > 0:
        if comfy.has(GUIDE):
            opt = next((o for o in comfy.options(GUIDE, "shape") if o.split(" ")[0] == key), key)
            gd = g.add(GUIDE, positive=pos, clip_vision=out(cv), image=out(li), mask=mask, description=desc,
                       shape=opt, strength=strength, erode_radius=erode, size=size)
            pos = out(gd, 0)
            used = f"{key} ({strength:.2f})"
        else:
            job.warnings.append("The shape hint needs UnstableAI's nodes in ComfyUI (Manager › Node packs › UnstableAI "
                                "nodes, then restart ComfyUI) – generated without it.")
    elif desc and not key and strength > 0:
        job.warnings.append(f"No shape word found in \"{desc[:60]}\" – generated without a shape hint. Use words like "
                            "round, tubular, ring, cubic, flat, or an object (head, headband, car, bottle …), or choose the shape.")
    model = out(unet)
    if v.get("live_preview", True) and comfy.has("TripoSplatSamplingPreview"):
        model = out(g.add("TripoSplatSamplingPreview", model=model, vae=out(svae), num_gaussians=16384, point_size=2))
    seed = int(v.get("seed", 0)) if not v.get("random_seed", True) else int(time.time() * 1000) % 2 ** 31
    steps = max(1, min(100, int(v.get("steps", 20) or 20)))
    cfg_v = float(v.get("cfg", 3.0) or 3.0)
    ks = g.add("KSampler", model=model, seed=seed, steps=steps, cfg=cfg_v, sampler_name="dpmpp_2m", scheduler="simple",
               positive=pos, negative=out(cond, 1), latent_image=out(cond, 2), denoise=1.0)
    n = max(32768, min(1048576, int(v.get("gaussians", 262144) or 262144)))
    dec = g.add("VAEDecodeTripoSplat", samples=out(ks), vae=out(svae), num_gaussians=n, seed=seed)
    f3 = g.add("SplatToFile3D", splat=out(dec), format="ksplat")
    sv = g.add("SaveGLB", mesh=out(f3), filename_prefix="3d/UnstableAI_splat")
    exp = v.get("export") if v.get("export") in EXPORTS and v.get("export") != "ksplat" else None
    if exp:
        fe = g.add("SplatToFile3D", splat=out(dec), format=exp)
        g.add("SaveGLB", mesh=out(fe), filename_prefix="3d/UnstableAI_splat")
    job.graph = g.nodes
    job.total, job.max = 1, steps
    if job.dry:
        job.status = "built"
        return
    for w in g.warnings:
        job.warnings.append(w)
    files = queue_and_wait(job, comfy, g.nodes, sv, want="3d")
    if files is None:
        return
    f = files[0]
    data = comfy.view(f["filename"], f.get("subfolder", ""), f.get("type", "output"))
    hist = comfy.history(job.pid) or {}
    exp_data = None
    if exp:
        for nid, o in (hist.get("outputs") or {}).items():
            for e in o.get("3d") or []:
                if str(e.get("filename", "")).lower().endswith("." + exp):
                    exp_data = (e, comfy.view(e["filename"], e.get("subfolder", ""), e.get("type", "output")))
    meta = {"app": "UnstableAI", "tab": "view3d", "engine": engine, "seed": seed, "steps": steps, "cfg": cfg_v, "gaussians": n,
            "description": desc, "shape": used, "shape_word": word, "object_from": how, "models": found,
            "comfy_file": f.get("subfolder", "") + "/" + f["filename"]}
    stamp = datetime.now()
    out_dir = config.output_dir(cfg) / stamp.strftime("%Y-%m-%d")
    out_dir.mkdir(parents=True, exist_ok=True)
    base = f"{stamp.strftime('%H%M%S')}_{seed}_{job.id[:4]}_3d"
    (out_dir / f"{base}.ksplat").write_bytes(data)
    src.save(out_dir / f"{base}_source.png")
    meta["file"] = str(out_dir / f"{base}.ksplat")
    if exp_data:
        (out_dir / f"{base}.{exp}").write_bytes(exp_data[1])
        meta["export_file"] = str(out_dir / f"{base}.{exp}")
    (out_dir / f"{base}.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    job.splat = meta
    job.meta.append(meta)
    job.status = "done"
