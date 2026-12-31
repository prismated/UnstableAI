"""FastAPI application: static front end + JSON API."""
import threading
import base64
import glob
import io
import hashlib
import json
import mimetypes
import os
import shutil
import re
import subprocess
import sys
import time
import webbrowser
from datetime import datetime
from pathlib import Path

import requests
from fastapi import Body, FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool
from PIL import Image

from . import config, enhance, generate, launcher, llm, profiles, psd_io, segment, vision, workflows
from .comfy import Comfy, ComfyError

# Windows registries sometimes map .js to text/plain, which browsers refuse to run.
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("text/css", ".css")

WEB = config.RES / "web"


def _png_b64(img):
    buf = io.BytesIO()
    img.save(buf, "PNG", compress_level=1)
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()


def _to_bin(files):
    """Delete files: into the Recycle Bin on Windows, for good elsewhere (or when the bin refuses). -> True = in the bin"""
    files = [str(p) for p in files if os.path.isfile(p)]
    if os.name == "nt" and files:
        import ctypes
        from ctypes import wintypes

        class Op(ctypes.Structure):
            _fields_ = [("hwnd", wintypes.HWND), ("func", wintypes.UINT), ("src", wintypes.LPCWSTR), ("dst", wintypes.LPCWSTR),
                        ("flags", ctypes.c_ushort), ("aborted", wintypes.BOOL), ("maps", ctypes.c_void_p), ("title", wintypes.LPCWSTR)]
        try:
            names = ctypes.create_unicode_buffer("\0".join(files) + "\0")         # (the buffer adds the second closing zero)
            op = Op(None, 3, ctypes.cast(names, wintypes.LPCWSTR), None, 0x0040 | 0x0010 | 0x0400 | 0x0004, False, None, None)
            ctypes.windll.shell32.SHFileOperationW(ctypes.byref(op))      # FO_DELETE: allow undo, no questions, no error or progress window
        except Exception:  # noqa: BLE001
            pass
        if not any(os.path.isfile(p) for p in files):
            return True
    for p in files:
        if os.path.isfile(p):
            os.remove(p)
    return False


def _err(msg, code=400):
    return JSONResponse({"error": str(msg)}, status_code=code)


def _pick(names, hints):
    low = [(n, n.lower()) for n in names]
    for h in hints or []:
        for n, l in low:
            if h.lower() in l:
                return n
    return None


SECRET_KEYS = ("hf_token", "civitai_key")


def _public(c):
    """config for the page: API keys only as 'set / not set'."""
    return {k: (bool(v) if k in SECRET_KEYS else v) for k, v in c.items()}


def create_app(cfg):
    app = FastAPI(title="UnstableAI", docs_url=None, redoc_url=None)
    comfy = Comfy(cfg["comfy_url"])
    families = profiles.load()
    app.state.cfg = cfg
    generate.configure_ram_keep(cfg)

    @app.middleware("http")
    async def no_cache(request, call_next):
        resp = await call_next(request)
        if not request.url.path.startswith("/api/result"):
            resp.headers["Cache-Control"] = "no-store"
        return resp

    @app.get("/")
    def index():
        return FileResponse(WEB / "index.html")

    # ---- config / state ----------------------------------------------
    @app.get("/api/fonts")
    def get_fonts(refresh: int = 0):
        from . import fonts
        return {"fonts": fonts.families(bool(refresh))}

    @app.get("/api/config")
    def get_config():
        # developer flags ("dream", "dreamdebug", "mascot"): read fresh, so editing config.json + reloading the page is enough
        return {"config": _public({k: v for k, v in cfg.items() if k not in config.DEV_FLAGS}),
                "dev": {k: config.dev_flag(k) for k in config.DEV_FLAGS}, "output_dir": str(config.output_dir(cfg)),
                "version": config.VERSION}

    @app.post("/api/config")
    async def set_config(request: Request):
        body = await request.json()
        for k in ("comfy_url", "ui_mode", "browser_path", "output_dir", "save_generations", "save_init_and_mask", "preview_method", "show_other_controlnets",
                  "external_editor", "session_autosave_seconds", "keep_models_in_ram", "keep_models_count",
                  "comfyui_path", "comfyui_args", "comfyui_autostart", "comfyui_console", "comfyui_keep_running",
                  "ui_scale", "start_maximized", "comfyui_output_in_console", "mascot_output_in_console", "splash_screen", "nodes_updated"):
            if k in body:
                cfg[k] = dict(cfg.get(k) or {}, **body[k]) if k == "nodes_updated" else body[k]
        # keep what the Manager / setup window wrote to config.json meanwhile (keys, located files, ComfyUI path …)
        disk = config.load()
        for k in ("hf_token", "civitai_key", "manager_located", "manager_skip_families", "manager_reminders",
                  "extra_model_roots", "extra_model_dirs"):
            cfg[k] = disk.get(k, cfg.get(k))
        if "comfyui_path" not in body and disk.get("comfyui_path") != cfg.get("comfyui_path"):
            cfg["comfyui_path"], cfg["comfyui_args"] = disk.get("comfyui_path"), disk.get("comfyui_args")
        config.save(cfg)
        generate.configure_ram_keep(cfg)
        comfy.set_url(cfg["comfy_url"])
        return {"config": _public(cfg)}

    # ---- starting ComfyUI from here (Preferences › ComfyUI) ----------------------------
    @app.get("/api/comfy/launch_info")
    def comfy_launch_info():
        if launcher.alive(cfg["comfy_url"], timeout=1.0):
            launcher.remember_path(cfg["comfy_url"])
            fresh = config.load()
            for k in ("comfyui_path", "comfyui_args", "comfyui_args_detected"):
                cfg[k] = fresh.get(k, cfg.get(k))
        info = {"running_here": launcher.running(), "reachable": launcher.alive(cfg["comfy_url"], timeout=1.0),
                "log": str(launcher.LOG_PATH), "last_line": launcher.last_line(200)}
        try:
            argv, cwd, what = launcher.command(cfg)
            info.update(ok=True, what=what, command=" ".join(argv))
        except RuntimeError as e:
            info.update(ok=False, error=str(e))
        return info

    @app.post("/api/comfy/start")
    def comfy_start():
        if launcher.alive(cfg["comfy_url"], timeout=1.0):
            return {"ok": True, "already": True}
        try:
            launcher.start(cfg)
        except RuntimeError as e:
            return _err(e)
        return {"ok": True}

    # prompt history (the clock button in the prompt boxes): {kind of box: [{text, t, tab, family}, ...]}
    HIST_PATH = config.CFG_DIR / "prompt_history.json"

    @app.get("/api/prompt_history")
    def get_prompt_history():
        try:
            return {"history": json.loads(HIST_PATH.read_text(encoding="utf-8"))}
        except (OSError, ValueError):
            return {"history": {}}

    @app.post("/api/prompt_history")
    async def set_prompt_history(request: Request):
        h = (await request.json()).get("history")
        if not isinstance(h, dict):
            return _err("history must be an object")
        HIST_PATH.parent.mkdir(parents=True, exist_ok=True)
        tmp = HIST_PATH.with_suffix(".tmp")
        tmp.write_text(json.dumps(h, ensure_ascii=False, indent=1), encoding="utf-8")
        tmp.replace(HIST_PATH)
        return {"ok": True}

    @app.get("/api/state")
    def get_state():
        return config.load_state()

    @app.post("/api/state")
    async def set_state(request: Request):
        config.save_state(await request.json())
        return {"ok": True}

    # ---- models ---------------------------------------------------------
    def _gguf_meta(clips=None):  # Dream Machine: every GGUF language model, and which engine can run it
        try:
            from . import ggufmeta
            return ggufmeta.describe(cfg)
        except Exception:  # noqa: BLE001
            return {}

    def _gguf_engines():
        out = {}
        try:
            from . import ggufmeta
            p = ggufmeta.comfy_pack(cfg)
            out["pack"] = {"installed": p["installed"], "archs": sorted(p["archs"]), "vision": sorted(p["vision"]), "fork": p["fork"]}
        except Exception:  # noqa: BLE001
            out["pack"] = {}
        try:
            from . import dream_llama
            out["llama"] = dream_llama.state()
        except Exception:  # noqa: BLE001
            out["llama"] = {}
        return out

    @app.get("/api/dream/engines")
    def dream_engines():
        return _gguf_engines()

    @app.post("/api/dream/llama/install")
    async def dream_llama_install(request: Request):
        from . import dream_llama
        b = await request.json() or {}
        return dream_llama.install(bool(b.get("cuda")))

    @app.post("/api/dream/mmproj")
    async def dream_mmproj(request: Request):
        from . import dream_llama
        b = await request.json() or {}
        name = str(b.get("name") or "")
        m = _gguf_meta().get(name)
        if not m:
            return JSONResponse({"error": "That GGUF isn't in ComfyUI's text_encoders folders."}, status_code=400)
        return dream_llama.get_mmproj(m["path"])

    @app.get("/api/dream/mmproj")
    def dream_mmproj_state():
        from . import dream_llama
        return dream_llama.mmproj_state()

    # ---- Dream Debug tab ("dreamdebug": true in config.json) --------------------------------------
    @app.get("/api/dream/debug")
    def dream_debug_info(style: str = "natural", creativity: float = 0.5):
        from . import dream_debug
        return dict(dream_debug.defaults(style, creativity), enabled=config.dev_flag("dreamdebug"),
                    progress=dream_debug.progress())

    @app.post("/api/dream/debug")
    def dream_debug_run(b: dict):
        from . import dream_debug
        if not config.dev_flag("dreamdebug"):
            return _err('The Dream Debug tab is off - set "dreamdebug": true in config.json.')
        try:
            return dream_debug.run(comfy, families, cfg, b)
        except Exception as e:  # noqa: BLE001
            return _err(str(e))

    @app.post("/api/dream/debug/cancel")
    def dream_debug_cancel():
        from . import dream_debug
        return dream_debug.cancel(comfy)

    @app.post("/api/dream/gguf_fork")
    async def dream_gguf_fork():
        """Replace ComfyUI-GGUF with molbal's maintained fork (Gemma 4, Qwen3.5); the old one is kept, disabled."""
        try:
            from . import installer as _inst_mod
            t = _inst_mod.switch_gguf_fork(config.load())
            return {"task": t["id"]}
        except Exception as e:  # noqa: BLE001
            return _err(str(e))

    def _view3d_status():
        try:
            from . import view3d
            return view3d.status(comfy)
        except Exception as e:  # noqa: BLE001
            return {"ok": False, "error": str(e), "missing_nodes": [], "models": {}, "missing": [], "lists": {}}

    @app.get("/api/models")
    def models(refresh: int = 0):
        scanned = []
        if True:          # remember where ComfyUI lives and how it was started (background, cheap)
            def _rem():
                try:
                    launcher.remember_path(cfg["comfy_url"])
                    fresh = config.load()
                    for k in ("comfyui_path", "comfyui_args", "comfyui_args_detected"):
                        cfg[k] = fresh.get(k, cfg.get(k))
                except Exception:  # noqa: BLE001
                    pass
            threading.Thread(target=_rem, daemon=True).start()
        try:
            if refresh:
                scanned = comfy.rescan_models()
            else:
                comfy.object_info()
        except ComfyError as e:
            return {"connected": False, "error": str(e), "families": _families_public({}, [], [], [], [])}
        ckpts = [n for n in comfy.options("CheckpointLoaderSimple", "ckpt_name") if not segment.is_sam3(n)]      # SAM 3 makes no pictures
        unets = comfy.options("UNETLoader", "unet_name")
        for n in comfy.options("UnetLoaderGGUF", "unet_name"):
            if n not in unets:
                unets.append(n)
        clips = comfy.options("CLIPLoader", "clip_name")
        for n in comfy.options("CLIPLoaderGGUF", "clip_name"):
            if n not in clips:
                clips.append(n)
        vaes = comfy.options("VAELoader", "vae_name")
        clip_types = comfy.options("CLIPLoader", "type")
        pre = workflows.preprocessors(comfy)
        lists = {"checkpoints": ckpts, "unets": unets, "clips": clips, "vaes": vaes,
                 "loras": comfy.options("LoraLoader", "lora_name"),
                 "controlnets": comfy.options("ControlNetLoader", "control_net_name"),
                 "upscale_models": comfy.options("UpscaleModelLoader", "model_name"),
                 "model_patches": comfy.options("ModelPatchLoader", "name")}
        prev = getattr(app.state, "model_lists", None)
        new_models = []
        if refresh and prev:
            for k, v in lists.items():
                new_models += [f"{k}: {n}" for n in v if n not in set(prev.get(k) or [])]
        app.state.model_lists = lists
        return {
            "connected": True, "rescanned": scanned, "new_models": new_models,
            "checkpoints": ckpts, "unets": unets, "clips": clips, "vaes": vaes, "clip_types": clip_types,
            "gguf_meta": _gguf_meta(), "gguf_engines": _gguf_engines(),
            "loras": comfy.options("LoraLoader", "lora_name"),
            "controlnets": lists["controlnets"], "cn_facts": manager.cn_facts(cfg, lists["controlnets"]),
            "upscale_models": comfy.options("UpscaleModelLoader", "model_name"),
            "ipadapter_models": comfy.files_for(["ipadapter"], {"ipadapter_file", "ipadapter_name", "ipadapter"}),
            "clip_vision_models": sorted(set(comfy.list_folder("clip_vision")) | set(comfy.options("CLIPVisionLoader", "clip_name")), key=str.lower),
            "ipadapter_file_loader": comfy.has("IPAdapterModelLoader") and comfy.has("CLIPVisionLoader"),
            "tiling": comfy.has("SplitImageToTileList") and comfy.has("ImageMergeTileList"),
            "color_transfer": comfy.has("ColorTransfer"),
            "model_patches": comfy.options("ModelPatchLoader", "name"),
            "samplers": comfy.options("KSampler", "sampler_name"),
            "schedulers": comfy.options("KSampler", "scheduler"),
            "preprocessors": pre, "lineart": workflows.has_lineart(comfy),
            "union_types": comfy.options("SetUnionControlNetType", "type"),
            "ipadapter": comfy.has("IPAdapterUnifiedLoader") and (comfy.has("IPAdapterAdvanced") or comfy.has("IPAdapter")),
            "ipadapter_modes": comfy.has("IPAdapterAdvanced"),
            "anima_ref": workflows.find_anima_ref(comfy) is not None or workflows.find_snapref(comfy) is not None,
            "anima_ref_adapter": workflows.find_anima_ref(comfy) is not None,
            "snapref": workflows.find_snapref(comfy) is not None,
            "seedvr2": workflows.seedvr2_status(comfy),
            "enhance": dict(enhance.status(comfy), comfy_version=manager.comfy_version(cfg) or "", updatable=bool(manager.comfy_updatable(cfg))),
            "snapref_mix": workflows.snapref_mix(comfy),
            "snapref_two": workflows.snapref_two(comfy),
            "snapref_moss_v4": workflows.moss_v4_node(comfy),
            "moss_edit": comfy.has(workflows.MOSS_EDIT),
            "moss_edit_loras": workflows.moss_edit_loras(comfy),
            "moss_edit_formats": comfy.options(workflows.MOSS_EDIT, "edit_format"),
            "region_attention": all(comfy.has(n) for n in ("ETN_AttentionMask", "ETN_DefineRegion", "ETN_BackgroundRegion")),
            "krea2edit": comfy.has("Krea2EditModelPatch") and comfy.has("Krea2EditGroundedEncode"),
            "krea2control": all(comfy.has(n) for n in ("Krea2ControlLoRALoader", "Krea2ControlApply", "Krea2ControlImageEncode")),
            "region_attention_dit": {k: comfy.has(n) and comfy.has("UAI_RegionalPrompt") for k, n in workflows.DIT_REGION_FAMILIES.items()},
            "view3d": _view3d_status(),
            "snapref_moss": comfy.has(workflows.SNAPREF_MOSS),
            "h3_pe": {k: workflows.h3_pe_file(comfy, k) for k in ("full", "fast")},
            "h3_lora": workflows.h3_fast_lora(comfy),
            "acn_anima": comfy.has("ACN_ControlNetLoaderAdvanced") and comfy.has("ACN_AdvancedControlNetApply_v2"),
            "snapref_moss_files": workflows.snapref_moss_files(comfy),
            "snapref_files": workflows.snapref_files(comfy)
                             or [f for f in (comfy.options("AnimaRefAdapter", "lora_name") or []) if "snapref" in f.lower() and "moss" not in f.lower()],
            "anima_restyle": workflows.find_anima_restyle(comfy) is not None,
            "anima_lllite": comfy.has("AnimaLLLiteApply"),
            "anima_lllite_sdscripts": comfy.options("AnimaLLLiteApply_sdscripts", "lllite_name"),
            "soft_inpaint": comfy.has("DifferentialDiffusion"),
            "degrid": comfy.has("VAEDeGrid"),
            "degrid_families": sorted(workflows.DEGRID_FAMILIES),
            "families": _families_public(comfy, unets, clips, vaes, clip_types),
        }

    def _families_public(c, unets, clips, vaes, clip_types):
        outp = {}
        for key, f in families.items():
            h = f.get("hints", {})
            ctype = next((t for t in f.get("clip_types", []) if t in clip_types), None)
            notes = []
            if f["loader"] == "unet" and c:
                if not ctype:
                    notes.append("This ComfyUI build has no text-encoder type for this family - update ComfyUI.")
                enc = f.get("encoder")
                if enc and not c.has(enc):
                    notes.append(f"Node {enc} is missing - update ComfyUI.")
            outp[key] = {
                "label": f["label"], "loader": f["loader"], "native": f.get("native", 1024),
                "multiple": f.get("multiple", 8), "defaults": f.get("defaults", {}),
                "features": f.get("features", {}), "vpred": bool(f.get("vpred")),
                "has_shift": bool(f.get("shift_nodes")), "clip_type": ctype,
                "suggest": {"model": _pick(unets, h.get("model")), "clip": _pick(clips, h.get("clip")),
                            "vae": _pick(vaes, h.get("vae"))},
                "notes": notes,
                "encoder_size": f.get("encoder_size"),
                "encoder_size_by_model": f.get("encoder_size_by_model"),
                "h3": f.get("h3"), "min_mp": f.get("min_mp"),
            }
        return outp

    # ---- generation --------------------------------------------------------
    @app.post("/api/generate")
    async def gen(request: Request):
        body = await request.json()
        if body.get("settings", {}).get("family") not in families:
            return _err("Unknown model family")
        job = generate.start(comfy, cfg, families, body)
        return {"job": job.id}

    @app.get("/api/jobs/{jid}")
    def job_status(jid: str):
        job = generate.JOBS.get(jid)
        return job.public() if job else _err("Unknown job", 404)

    @app.post("/api/jobs/{jid}/cancel")
    def job_cancel(jid: str):
        job = generate.JOBS.get(jid)
        if job:
            job.cancel = True
            if job.pid:
                comfy.interrupt(job.pid)
        return {"ok": True}

    @app.get("/api/result/{jid}/{idx}")
    def job_result(jid: str, idx: int):
        job = generate.JOBS.get(jid)
        if not job or idx >= len(job.images):
            return _err("Not found", 404)
        return Response(job.images[idx], media_type="image/png")

    @app.get("/api/ram_models")
    def ram_models():
        return {"enabled": generate.RAM_KEEP["enabled"], "count": generate.RAM_KEEP["count"], "kept": generate.recent_models()}

    @app.post("/api/free_vram")
    def free_vram():
        try:
            return comfy.free_vram()
        except ComfyError as e:
            return _err(e)

    # ---- panel layout (order / open state of the side-panel sections) -------------------
    PANELS = config.CFG_DIR / "panels.json"

    @app.get("/api/panels")
    def panels_get():
        try:
            return json.loads(PANELS.read_text(encoding="utf-8")) if PANELS.is_file() else {}
        except (OSError, ValueError):
            return {}

    @app.post("/api/panels")
    async def panels_set(request: Request):
        PANELS.write_text(json.dumps(await request.json(), indent=2), encoding="utf-8")
        return {"ok": True}

    @app.get("/api/job_tile/{jid}/{n}")
    def job_tile(jid: str, n: int):
        job = generate.JOBS.get(jid)
        if not job or n < 0 or n >= len(job.tile_pngs):
            return _err("No such tile.", 404)
        return Response(job.tile_pngs[n], media_type="image/png")

    # ---- restart: the page closes the window next; main() then starts UnstableAI again ------
    @app.get("/api/app/restart_info")
    def restart_info():
        return {"comfy_ours": launcher.running()}

    @app.post("/api/app/restart")
    def restart_app():
        app.state.restart = True
        return {"ok": True, "comfy_ours": launcher.running()}

    # ---- quit (browser / app-window modes: stops the server) -------------------------
    @app.post("/api/quit")
    def quit_app():
        cb = getattr(app.state, "on_quit", None)
        if cb:
            import threading
            threading.Timer(0.4, cb).start()
        return {"ok": True, "stopping": bool(cb)}

    # ---- one layer -> PNG in the outputs folder (with its recorded prompt / settings) ----
    @app.post("/api/save_layer")
    async def save_layer(request: Request):
        b = await request.json()
        img = generate.decode_data_url(b.get("image"))
        if img is None:
            return _err("The layer is empty.")
        stamp = datetime.now()
        d = config.day_dir(cfg, "canvas", stamp)
        safe = "".join(ch if ch.isalnum() or ch in "-_ " else "_" for ch in (b.get("name") or "layer"))[:40].strip() or "layer"
        f = d / f"{stamp.strftime('%H%M%S')}_layer_{safe}.png"
        meta = dict(b.get("meta") or {}, app="UnstableAI", layer=b.get("name"))
        from PIL.PngImagePlugin import PngInfo
        info = PngInfo()
        pub = generate.public_meta(meta, f"{d.parent.name}/{d.name}/{f.stem}.json")    # no paths / picture names in the PNG
        info.add_text(generate.META_KEY, json.dumps(pub))
        if meta.get("positive") is not None and meta.get("seed") is not None:
            try:
                info.add_text("parameters", generate.a1111_text(dict({"loras": [], "negative": "", "steps": "", "sampler": "",
                                                                       "scheduler": "", "cfg": "", "model": "", "denoise": "",
                                                                       "generation_size": {"w": img.width, "h": img.height}}, **pub)))
            except Exception:  # noqa: BLE001
                pass
        img.save(f, pnginfo=info)
        f.with_suffix(".json").write_text(json.dumps(meta, indent=2), encoding="utf-8")     # the full record
        return {"file": str(f)}

    # ---- Save picture (web/js/savepic.js): a part of the canvas to a file of your choice ----
    PIC_FORMATS = {"png": ("PNG picture", "*.png"), "jpg": ("JPEG picture", "*.jpg *.jpeg"), "webp": ("WebP picture", "*.webp")}

    @app.post("/api/save_picture")
    async def save_picture(request: Request):
        """{image, path, format, quality, meta}: meta = a layer's recorded prompt and settings (written without paths and file
        names), or nothing: then the file holds the picture only. Without a path the file itself is the answer."""
        b = await request.json()
        img = generate.decode_data_url(b.get("image"))
        if img is None:
            return _err("The area is empty.")
        fmt = b.get("format") if b.get("format") in PIC_FORMATS else "png"
        path = Path(str(b["path"])) if b.get("path") else None
        if path:
            typed = path.suffix.lower().lstrip(".").replace("jpeg", "jpg")
            if typed in PIC_FORMATS:
                fmt = typed
            else:
                path = path.with_name(path.name + "." + fmt)
        meta, q = b.get("meta"), max(1, min(100, int(b.get("quality") or 95)))

        def write():
            out = io.BytesIO()
            if fmt == "png":
                info = None
                if isinstance(meta, dict) and meta:
                    full = dict({"loras": [], "negative": "", "steps": "", "sampler": "", "scheduler": "", "cfg": "", "model": "", "denoise": "",
                                 "generation_size": {"w": img.width, "h": img.height}}, **meta) if meta.get("positive") is not None else meta
                    info = generate.png_info(dict(full, app="UnstableAI"), None, None)
                img.save(out, "PNG", pnginfo=info)
            elif fmt == "jpg":
                flat = Image.new("RGB", img.size, (255, 255, 255))
                rgba = img.convert("RGBA")
                flat.paste(rgba, mask=rgba.getchannel("A"))
                flat.save(out, "JPEG", quality=q, subsampling=0, optimize=True)
            else:
                img.save(out, "WEBP", quality=q, method=5)
            if path:
                tmp = path.with_name(path.name + ".tmp")
                tmp.write_bytes(out.getvalue())
                os.replace(tmp, path)
            return out.getvalue()
        try:
            data = await run_in_threadpool(write)
        except (OSError, ValueError) as e:
            return _err(f"Could not save the picture: {e}")
        if not path:
            return Response(data, media_type={"jpg": "image/jpeg"}.get(fmt, "image/" + fmt))
        return {"file": str(path), "dir": str(path.parent), "w": img.width, "h": img.height}

    # ---- the first session format: everything in one file (still read; the same file name is the tab list now, see SESS_INDEX) ----
    SESSION = config.ROOT / "session" / "session.uai"

    @app.get("/api/session/load")
    def session_load():
        if not SESSION.is_file() or _is_tab_list(SESSION):
            return {"session": None}
        try:
            return Response(SESSION.read_bytes(), media_type="application/json")
        except OSError as e:
            return _err(str(e))

    # ---- interface font: Bahnschrift comes with Windows (and may not be redistributed); where it is missing
    # the interface can use Barlow instead - a free (SIL Open Font License) DIN-style font with the same look,
    # downloaded once from the Google Fonts repository into fonts/ next to config.json
    FONT_DIR = config.CFG_DIR / "fonts"
    FONT_FILES = ["Barlow-Regular.ttf", "Barlow-Medium.ttf", "Barlow-SemiBold.ttf", "Barlow-Bold.ttf", "OFL.txt"]
    FONT_SOURCES = ["https://raw.githubusercontent.com/google/fonts/main/ofl/barlow/{}",
                    "https://cdn.jsdelivr.net/gh/google/fonts@main/ofl/barlow/{}"]

    def _fonts_have():
        return [f for f in FONT_FILES if f.endswith(".ttf") and (FONT_DIR / f).is_file()]

    @app.get("/api/fonts/status")
    def fonts_status():
        return {"barlow": len(_fonts_have()) == 4, "files": _fonts_have()}

    @app.post("/api/fonts/download")
    async def fonts_download():
        def get():
            FONT_DIR.mkdir(parents=True, exist_ok=True)
            for name in FONT_FILES:
                if (FONT_DIR / name).is_file():
                    continue
                last = None
                for src in FONT_SOURCES:                  # the repository, else its mirror
                    try:
                        r = requests.get(src.format(name), timeout=30)
                        r.raise_for_status()
                        data = r.content
                        if name.endswith(".ttf") and data[:4] not in (b"\x00\x01\x00\x00", b"true", b"OTTO"):
                            raise ValueError("not a font file")
                        _write_atomic(FONT_DIR / name, data)
                        last = None
                        break
                    except Exception as e:  # noqa: BLE001
                        last = e
                if last is not None:
                    raise RuntimeError(f"Couldn't download {name}: {last}")
        try:
            await run_in_threadpool(get)
        except Exception as e:  # noqa: BLE001
            return _err(str(e))
        return fonts_status()

    @app.get("/api/fonts/file/{name}")
    def fonts_file(name: str):
        if name not in FONT_FILES or not (FONT_DIR / name).is_file():
            return _err("No such font file.")
        return FileResponse(FONT_DIR / name, media_type="font/ttf" if name.endswith(".ttf") else "text/plain",
                            headers={"Cache-Control": "max-age=31536000"})

    # ---- session v2: a folder per tab, saved one tab / one file at a time ------------------------------
    #   session/session.uai          the tabs (order, names, which is active) and where each one lives
    #   session/tabs/<tab id>/       tab.uai (settings, layer properties, bbox ...) + its own image files
    # (all JSON inside. Up to 0.2 they were session.json and tab.json: still read, and renamed at the next save)
    # A tab that is closed, or that is a saved project with no unsaved changes, has no folder here.
    SESS_DIR = config.ROOT / "session"
    SESS_TABS = SESS_DIR / "tabs"
    SESS_INDEX, OLD_INDEX = SESSION, SESS_DIR / "session.json"
    TAB_FILE, OLD_TAB_FILE = "tab.uai", "tab.json"

    def _is_tab_list(f):
        """session.uai as written now? (the first format has the tabs' contents in it)"""
        try:
            d = json.loads(f.read_text(encoding="utf-8"))
            return d.get("kind") == "session" and not any("data" in t for t in d.get("tabs") or [])
        except (OSError, ValueError, AttributeError, TypeError):
            return False

    _SAFE = re.compile(r"^[A-Za-z0-9_.-]{1,96}$")

    def _sess_path(tab, name=None):
        if not _SAFE.match(tab or "") or (name is not None and (not _SAFE.match(name) or name.startswith("."))):
            raise ValueError("bad name")
        d = SESS_TABS / tab
        return d if name is None else d / name

    def _write_atomic(f, data):
        f.parent.mkdir(parents=True, exist_ok=True)
        tmp = f.with_name(f.name + ".tmp")
        tmp.write_bytes(data)
        os.replace(tmp, f)

    @app.post("/api/session2/file")
    async def session2_file(request: Request, tab: str, name: str):
        try:
            f = _sess_path(tab, name)
        except ValueError:
            return _err("Bad session file name.")
        raw = await request.body()
        await run_in_threadpool(_write_atomic, f, raw)
        return {"ok": True, "bytes": len(raw)}

    @app.post("/api/session2/tab")
    async def session2_tab(request: Request):
        b = await request.json()
        try:
            d = _sess_path(b.get("tab"))
        except ValueError:
            return _err("Bad tab id.")
        keep = {x for x in (b.get("files") or []) if isinstance(x, str)}

        def write():
            _write_atomic(d / TAB_FILE, json.dumps(b.get("data") or {}).encode("utf-8"))
            for f in d.iterdir():                 # files this tab no longer uses (old layer versions, removed refs)
                if f.is_file() and f.name != TAB_FILE and f.name not in keep:
                    try:
                        f.unlink()
                    except OSError:
                        pass
        await run_in_threadpool(write)
        return {"ok": True}

    @app.post("/api/session2/index")
    async def session2_index(request: Request):
        b = await request.json()
        tabs = b.get("tabs") or []
        folders = {t.get("id") for t in tabs if t.get("folder")}

        def write():
            _write_atomic(SESS_INDEX, json.dumps(b).encode("utf-8"))
            if SESS_TABS.is_dir():                # closed tabs, and project tabs without changes: their folders go
                for d in SESS_TABS.iterdir():
                    if d.is_dir() and d.name not in folders:
                        shutil.rmtree(d, ignore_errors=True)
                    elif (d / OLD_TAB_FILE).is_file() and not (d / TAB_FILE).exists():       # a tab nobody changed since
                        try:
                            os.replace(d / OLD_TAB_FILE, d / TAB_FILE)
                        except OSError:
                            pass
            try:
                OLD_INDEX.unlink(missing_ok=True)
            except OSError:
                pass
        await run_in_threadpool(write)
        return {"ok": True}

    @app.get("/api/session2/index")
    def session2_index_get():
        f = SESS_INDEX if SESS_INDEX.is_file() and _is_tab_list(SESS_INDEX) else OLD_INDEX
        if not f.is_file():
            return {"session": None}
        return Response(f.read_bytes(), media_type="application/json")

    @app.get("/api/session2/tab")
    def session2_tab_get(tab: str):
        try:
            f = _sess_path(tab, TAB_FILE)
            if not f.is_file():
                f = _sess_path(tab, OLD_TAB_FILE)
        except ValueError:
            return _err("Bad tab id.")
        if not f.is_file():
            return _err("That tab isn't in the session.")
        return Response(f.read_bytes(), media_type="application/json")

    @app.get("/api/session2/file")
    def session2_file_get(tab: str, name: str):
        try:
            f = _sess_path(tab, name)
        except ValueError:
            return _err("Bad session file name.")
        if not f.is_file():
            return _err("Missing session file.")
        return FileResponse(f, media_type=mimetypes.guess_type(f.name)[0] or "application/octet-stream",
                            headers={"Cache-Control": "no-store"})

    # ---- External edit: open the PSD in Photoshop / Affinity / Krita / GIMP ... ---------
    @app.post("/api/open_external")
    async def open_external(request: Request):
        b = await request.json()
        path = b.get("path") or ""
        if not os.path.isfile(path):
            return _err("The PSD file does not exist yet.")
        exe = (cfg.get("external_editor") or "").strip().strip('"')
        try:
            if exe:
                if not os.path.isfile(exe):
                    return _err(f"External editor not found: {exe} (File > Settings).")
                subprocess.Popen([exe, path])
            elif os.name == "nt":
                os.startfile(path)  # noqa: S606  (the program Windows associates with .psd)
            else:
                subprocess.Popen(["xdg-open" if sys.platform != "darwin" else "open", path])
        except OSError as e:
            return _err(f"Could not start the editor: {e}")
        return {"ok": True, "editor": exe or "default program"}

    # ---- projects: a tab with its layers, settings and results (.uai = JSON) -----------
    def _proj_dir():
        p = config.output_dir(cfg) / "projects"
        p.mkdir(parents=True, exist_ok=True)
        return p

    def _proj_file(path):
        root = _proj_dir().resolve()
        f = Path(path).resolve()
        f.relative_to(root)
        return f

    @app.post("/api/project/save")
    async def project_save(request: Request):
        b = await request.json()
        name = "".join(ch if ch.isalnum() or ch in "-_ ." else "_" for ch in (b.get("name") or "project")).strip(" .")[:80] or "project"
        try:
            f = _proj_file(b["path"]) if b.get("path") else _proj_dir() / f"{name}.uai"
        except (ValueError, OSError):
            f = _proj_dir() / f"{name}.uai"
        if f.suffix.lower() != ".uai":
            f = f.with_suffix(".uai")
        tmp = f.with_suffix(".tmp")
        tmp.write_text(json.dumps(b.get("data") or {}), encoding="utf-8")
        os.replace(tmp, f)
        return {"path": str(f), "name": f.stem}

    @app.get("/api/project/list")
    def project_list():
        out = []
        for f in sorted(_proj_dir().glob("*.uai"), key=lambda x: x.stat().st_mtime, reverse=True):
            if f.name.lower().endswith(".psd.uai"):       # what goes with a PSD kept in this folder
                with open(f, "rb") as fh:
                    if b'"kind": "psd"' in fh.read(200):
                        continue
            st = f.stat()
            out.append({"name": f.stem, "path": str(f), "mtime": st.st_mtime, "size": st.st_size})
        return {"projects": out, "folder": str(_proj_dir())}

    @app.get("/api/project/load")
    def project_load(path: str):
        try:
            f = _proj_file(path)
        except (ValueError, OSError):
            return _err("Projects are opened from the projects folder.", 403)
        if not f.is_file():
            return _err("Project not found.", 404)
        return {"path": str(f), "name": f.stem, "data": json.loads(f.read_text(encoding="utf-8"))}

    @app.post("/api/project/delete")
    async def project_delete(request: Request):
        b = await request.json()
        try:
            f = _proj_file(b.get("path", ""))
        except (ValueError, OSError):
            return _err("Not a project file.", 403)
        if f.is_file():
            f.unlink()
        return {"ok": True}

    # ---- saved results (Generate / Upscale galleries reopen them) -------------------
    @app.get("/api/output_file")
    def output_file(path: str):
        root = config.output_dir(cfg).resolve()
        try:
            f = Path(path).resolve()
            f.relative_to(root)
        except (ValueError, OSError):
            return _err("Only files in the output folder can be opened.", 403)
        if not f.is_file():
            return _err("File not found (moved or deleted?)", 404)
        ext = f.suffix.lower()
        mt = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
              ".json": "application/json"}.get(ext, "application/octet-stream")
        return Response(f.read_bytes(), media_type=mt)

    @app.post("/api/output/delete")
    async def output_delete(request: Request):
        """A result removed from a gallery: its picture and the files saved with it (settings, mask, source) leave the outputs folder."""
        root = config.output_dir(cfg).resolve()
        try:
            f = Path((await request.json()).get("path") or "").resolve()
            f.relative_to(root)
        except (ValueError, OSError):
            return _err("Only files in the output folder can be deleted.", 403)
        if f.suffix.lower() not in (".png", ".jpg", ".jpeg", ".webp"):
            return _err("Not a picture.", 403)
        files = [p for p in (f, f.with_suffix(".json"), f.with_name(f.stem + "_mask.png"), f.with_name(f.stem + "_init.png"),
                             f.with_name(f.stem + "_detailed.png"), *f.parent.glob(glob.escape(f.stem) + "_face*.png")) if p.is_file()]
        try:
            return {"deleted": len(files), "bin": _to_bin(files)}
        except OSError as e:
            return _err(f"Could not delete {f.name}: {e.strerror or e}")

    @app.post("/api/output/detailed")
    async def output_detailed(request: Request):
        """Face Detailer: the picture with its redrawn faces, saved beside it as <name>_detailed.png."""
        from . import faces
        b = await request.json()
        try:
            return {"file": await run_in_threadpool(faces.merge, cfg, b.get("path"), b.get("faces"), b.get("every"))}
        except (ValueError, OSError, KeyError, TypeError):
            return _err("The picture with its faces could not be saved.")

    # ---- 3D View tab ----
    @app.post("/api/view3d/cue")
    async def view3d_cue(request: Request):
        """The shape hint for the picture and description (the same drawing the ComfyUI node makes)."""
        from . import view3d
        b = await request.json()
        try:
            return view3d.cue_preview(b.get("image"), b.get("description", ""), b.get("shape", "auto"))
        except Exception as e:  # noqa: BLE001
            return _err(f"Shape hint: {e}")

    # Blender: the splat as a .blend, read back whenever it is saved
    @app.get("/api/view3d/blender")
    def v3_blender_info():
        from . import blender
        return {"path": blender.find(cfg), "configured": cfg.get("blender_path", "")}

    @app.post("/api/view3d/blender/path")
    async def v3_blender_path(request: Request):
        from . import blender
        b = await request.json()
        p = (b.get("path") or "").strip().strip('"')
        if p and not os.path.isfile(p):
            return _err(f"No such file: {p}")
        cfg["blender_path"] = p
        config.save(cfg)
        return {"path": blender.find(cfg)}

    @app.post("/api/view3d/blender/export")
    def v3_blender_export(b: dict = Body(...)):
        from . import blender
        try:
            return blender.export(cfg, b)
        except (RuntimeError, ValueError, OSError, subprocess.SubprocessError) as e:
            return _err(e)

    @app.post("/api/view3d/blender/import")
    def v3_blender_import(b: dict = Body(...)):
        from . import blender
        try:
            return blender.import_(cfg, b)
        except (RuntimeError, ValueError, OSError, subprocess.SubprocessError) as e:
            return _err(e)

    @app.post("/api/view3d/blender/open")
    def v3_blender_open(b: dict = Body(...)):
        from . import blender
        try:
            return blender.open_gui(cfg, b.get("blend", ""))
        except (RuntimeError, ValueError, OSError) as e:
            return _err(e)

    @app.get("/api/view3d/blender/stat")
    def v3_blender_stat(path: str):
        try:
            return {"mtime": os.path.getmtime(path), "exists": True}
        except OSError:
            return {"mtime": 0, "exists": False}

    @app.get("/api/view3d/shapes")
    def view3d_shapes():
        from . import view3d
        sc = view3d.shapecue()
        return {"shapes": [{"key": k, "label": v[0], "tip": v[1], "group": getattr(sc, "GROUPS", {}).get(k, "Volume")}
                           for k, v in sc.SHAPES.items()]}

    @app.post("/api/png_meta")
    async def png_meta(request: Request):
        """Settings in a picture: this app's (PNG text chunk 'UnstableAI', older: 'aiui'), else what WebUI / Forge, InvokeAI or
        ComfyUI left in it (picimport.py; also JPEG and WebP); also says whether a ComfyUI workflow is inside."""
        raw = await request.body()
        try:
            im = Image.open(io.BytesIO(raw))
            text = dict(getattr(im, "text", {}) or {})
        except Exception:  # noqa: BLE001
            return _err("Not an image this app can read.")
        meta, src = None, None
        if generate.read_meta_text(text):
            try:
                meta, src = json.loads(generate.read_meta_text(text)), "png"
            except ValueError:
                meta = None
        full = _sidecar(meta)              # the full record (.json) when the picture is one of the outputs here
        if full is not None:
            meta, src = full, "json"
        if meta is None:
            meta = await run_in_threadpool(_foreign, im)
            src = "import" if meta else None
        return {"meta": meta, "meta_from": src, "has_workflow": "workflow" in text or "prompt" in text, "size": list(im.size)}

    def _foreign(im):
        from . import picimport
        try:
            lists = {"models": comfy.options("CheckpointLoaderSimple", "ckpt_name"), "vaes": comfy.options("VAELoader", "vae_name"),
                     "unets": comfy.options("UNETLoader", "unet_name") + comfy.options("UnetLoaderGGUF", "unet_name"),
                     "clips": comfy.options("CLIPLoader", "clip_name") + comfy.options("CLIPLoaderGGUF", "clip_name"),
                     "loras": comfy.options("LoraLoader", "lora_name"), "samplers": comfy.options("KSampler", "sampler_name"), "schedulers": comfy.options("KSampler", "scheduler")}
        except ComfyError:
            lists = {k: [] for k in ("models", "vaes", "unets", "clips", "loras", "samplers", "schedulers")}
        return picimport.read(im, dict(lists, families=families, kind=lambda name: manager.checkpoint_kind(cfg, name)))

    IMG_EXT = (".png", ".jpg", ".jpeg", ".webp")

    def _is_meta(d):
        return isinstance(d, dict) and any(k in d for k in ("settings", "model", "positive", "family"))

    def _sidecar(meta):
        """A picture's own record names its full .json relative to the outputs folder ("sidecar"); read it when
        it is still there (and really inside the outputs folder)."""
        rel = (meta or {}).get("sidecar") if isinstance(meta, dict) else None
        if not rel or not isinstance(rel, str):
            return None
        root = config.output_dir(cfg).resolve()
        try:
            p = (root / rel).resolve()
            p.relative_to(root)
        except (ValueError, OSError):
            return None
        if p.suffix.lower() != ".json" or not p.is_file():
            return None
        try:
            d = json.loads(p.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        return d if _is_meta(d) else None

    @app.post("/api/open_output")
    async def open_output(request: Request):
        """A generated picture and/or the settings saved next to it (same name, .json), from a path:
        -> {image: data URL | None, name, meta | None, meta_from: 'json' | 'png' | None, image_path, json_path}.
        A .json picks up the picture of the same name; a picture picks up its .json, else the settings inside the PNG."""
        b = await request.json()
        p = Path(str(b.get("path") or "").strip().strip('"'))
        if not p.is_file():
            return _err(f"File not found: {p}")
        img_p = json_p = None
        if p.suffix.lower() == ".json":
            json_p = p
            img_p = next((p.with_suffix(e) for e in IMG_EXT if p.with_suffix(e).is_file()), None)
        elif p.suffix.lower() in IMG_EXT:
            img_p = p
            j = p.with_suffix(".json")
            json_p = j if j.is_file() else None
        else:
            return _err("Choose a picture (.png, .jpg, .webp) or the .json saved next to it.")
        meta, src = None, None
        if json_p:
            try:
                d = json.loads(json_p.read_text(encoding="utf-8"))
                if _is_meta(d):
                    meta, src = d, "json"
                elif img_p is None:
                    return _err(f"{json_p.name} has no settings from this app.")
            except (OSError, ValueError) as e:
                if img_p is None:
                    return _err(f"Could not read {json_p.name}: {e}")
        image, size = None, None
        if img_p:
            raw = img_p.read_bytes()
            try:
                im = Image.open(io.BytesIO(raw))
                size = list(im.size)
                if meta is None:
                    t = dict(getattr(im, "text", {}) or {})
                    if generate.read_meta_text(t):
                        try:
                            d = json.loads(generate.read_meta_text(t))
                            if _is_meta(d):
                                meta, src = d, "png"
                                full = _sidecar(d)    # moved away from its .json: the one in the outputs folder
                                if full is not None:
                                    meta, src = full, "json"
                        except ValueError:
                            pass
            except Exception:  # noqa: BLE001
                return _err(f"{img_p.name} is not a picture this app can read.")
            mime = mimetypes.guess_type(img_p.name)[0] or "image/png"
            image = f"data:{mime};base64," + base64.b64encode(raw).decode("ascii")
        return {"image": image, "size": size, "name": (img_p or json_p).stem, "meta": meta, "meta_from": src,
                "image_path": str(img_p) if img_p else None, "json_path": str(json_p) if json_p else None}

    @app.post("/api/upscale/detail")
    async def upscale_detail(request: Request):
        """How many times larger than its real detail the picture is (1 to 4), for the AI upscaler's Auto setting."""
        img = generate.decode_data_url((await request.json()).get("source"))
        return {"detail": await run_in_threadpool(enhance.real_detail, img) if img is not None else 1}

    # The picture each upscale / restoration was made from, kept for its before / after view: one file per picture
    # (named by its content), the oldest ones go when there are many.
    SOURCES = config.ROOT / "session" / "sources"

    @app.post("/api/upscale/source")
    def upscale_source(body: dict):
        m = re.match(r"data:image/(png|jpe?g|webp);base64,", str(body.get("source") or "")[:40])
        if not m:
            return _err("Not a picture.")
        raw = base64.b64decode(body["source"][m.end():])
        name = hashlib.sha256(raw).hexdigest()[:24] + "." + m.group(1).replace("jpeg", "jpg")
        SOURCES.mkdir(parents=True, exist_ok=True)
        f = SOURCES / name
        if f.is_file():
            os.utime(f)                       # used again: counts as new
        else:
            tmp = f.with_suffix(".part")
            tmp.write_bytes(raw)
            tmp.replace(f)
            files = sorted((p for p in SOURCES.iterdir() if p.is_file()), key=lambda p: p.stat().st_mtime, reverse=True)
            total = 0
            for i, p in enumerate(files):
                total += p.stat().st_size
                if i and (i >= 400 or total > 3e9):
                    p.unlink(missing_ok=True)
        return {"url": "/api/upscale/source/" + name}

    @app.get("/api/upscale/source/{name}")
    def upscale_source_get(name: str):
        f = SOURCES / name
        if not re.fullmatch(r"[0-9a-f]{24}\.(png|jpg|webp)", name) or not f.is_file():
            return JSONResponse({"error": "That picture isn't kept any more."}, status_code=404)
        return FileResponse(f, headers={"Cache-Control": "max-age=31536000, immutable"})

    @app.post("/api/upscale/plan")
    async def upscale_plan(request: Request):
        b = await request.json()
        a, h = int(b.get("w") or 0), int(b.get("h") or 0)
        if a <= 0 or h <= 0:
            return {"plan": None}
        u, fam = b.get("upscale") or {}, families.get(b.get("family") or "sdxl") or {}
        import math
        m = u.get("method") or "tiled"
        ov = int(u.get("overlap", 128))
        if m == "qwen_restore" and u.get("rs_mode", "tiled") == "tiled":
            pl = generate.plan_restore_tiled(a, h, float(u.get("rs_scale", 1.0)), float(u.get("rs_tile_mp", 2.0)), ov)
            if u.get("keep_size", True):
                pl.update(final_w=a, final_h=h)
            else:
                pl.update(final_w=pl["w"], final_h=pl["h"])
            return {"plan": pl}
        if m == "qwen_restore":
            w2, h2 = generate.plan_restore(a, h, float(u.get("work_mp", 2.0)))
            fw, fh = (a, h) if u.get("keep_size", True) else (w2, h2)
            return {"plan": {"final_w": fw, "final_h": fh, "w": w2, "h": h2, "cols": 1, "rows": 1, "tile_w": w2, "tile_h": h2}}
        if m in ("aiup", "repair"):
            return {"plan": enhance.plan(a, h, u, b.get("detail") or 1)}
        if m == "seedvr2":
            w2, h2, _s = generate.plan_seedvr2(a, h, u)
            return {"plan": {"final_w": w2, "final_h": h2, "w": w2, "h": h2, "cols": 1, "rows": 1, "tile_w": w2, "tile_h": h2}}
        if m == "h3_tiled":
            return {"plan": generate.tile_up(generate.plan_h3_tiled(a, h, float(u.get("mp", 20.0)), float(u.get("tile_mp", 4.0)), ov), u)}
        if m == "h3_x":
            w2, h2 = generate.plan_h3_x(a, h, float(u.get("mp", 20.0)))
            return {"plan": {"final_w": w2, "final_h": h2, "w": w2, "h": h2, "cols": 1, "rows": 1, "tile_w": w2, "tile_h": h2}}
        if m == "qwen_2k":
            w2, h2 = generate.plan_qwen_2k(a, h, float(u.get("mp", 4.0)))
            return {"plan": {"final_w": w2, "final_h": h2, "w": w2, "h": h2, "cols": 1, "rows": 1, "tile_w": w2, "tile_h": h2}}
        if m in ("qwen_tiled", "qwen_tiled_llm"):
            return {"plan": generate.tile_up(generate.plan_qwen_tiled(a, h, float(u.get("mp", 4.0)), float(u.get("tile_mp", 2.0)), ov), u)}
        k = math.sqrt(float(u.get("mp", 4.0)) * generate.MP / (a * h)) if u.get("target") == "mp" else float(u.get("scale", 2.0))
        mult = int(fam.get("multiple", 8))
        return {"plan": generate.tile_up(generate.plan_tiled(a, h, a * k, h * k, int(u.get("tile", fam.get("native", 1024))), ov, mult), u, mult)}

    # ---- snapshot: canvas image + mask + prompts/settings --------------------
    @app.post("/api/snapshot")
    async def snapshot(request: Request):
        body = await request.json()
        stamp = datetime.now()
        d = config.day_dir(cfg, "canvas", stamp)
        base = f"{stamp.strftime('%H%M%S')}_canvas"
        saved = []
        for key, suffix in (("image", ""), ("mask", "_mask")):
            img = generate.decode_data_url(body.get(key))
            if img is None:
                continue
            if key == "mask":
                img = img.convert("RGBA").getchannel("A")
            p = d / f"{base}{suffix}.png"
            img.save(p)
            saved.append(str(p))
        s = body.get("settings", {})
        meta = {k: s.get(k) for k in ("family", "model", "clip", "vae", "positive", "negative", "cfg", "steps",
                                      "sampler", "scheduler", "seed", "denoise", "clip_skip", "rescale_cfg", "shift")}
        meta["loras"] = [{"name": l.get("name"), "weight": l.get("weight")} for l in s.get("loras", [])
                         if l.get("enabled", True) and l.get("name")]
        meta["regions"] = body.get("regions", [])
        p = d / f"{base}.json"
        p.write_text(json.dumps(meta, indent=2), encoding="utf-8")
        saved.append(str(p))
        return {"saved": saved}

    @app.post("/api/open_outputs")
    async def open_outputs(request: Request):
        d = str(config.output_dir(cfg))
        try:
            b = await request.json()
        except Exception:  # noqa: BLE001
            b = {}
        sel = (b or {}).get("select") or ""
        try:                                   # a file in the outputs folder: shown selected in Explorer
            if sel and Path(sel).resolve().is_relative_to(Path(d).resolve()) and Path(sel).is_file():
                if os.name == "nt":
                    subprocess.Popen(["explorer", "/select,", str(Path(sel).resolve())])
                    return {"path": d}
                d = str(Path(sel).resolve().parent)
        except (OSError, ValueError):
            pass
        try:
            if os.name == "nt":
                os.startfile(d)  # noqa: S606
            else:
                subprocess.Popen(["open" if sys.platform == "darwin" else "xdg-open", d])
        except Exception as e:  # noqa: BLE001
            return _err(e)
        return {"path": d}

    # ---- PSD -------------------------------------------------------------------
    def _psd_payload(data, path=None):
        doc = psd_io.read_psd(data)
        def base(L):
            g = L.get("groups") or []
            pre = "/".join(g) + "/" if g else ""
            return L["name"][len(pre):] if L["name"].startswith(pre) else L["name"]
        def mask(m):
            return m and {"png": _png_b64(m["image"]), "left": m["rect"][1], "top": m["rect"][0], "outside": m["outside"],
                          "off": m["off"], "unlinked": m["unlinked"]}
        layers = [{"name": L["name"], "base_name": base(L), "groups": L.get("groups") or [], "visible": L["visible"],
                   "group_visible": L.get("group_visible") or [], "own_visible": L.get("own_visible", L["visible"]),
                   "opacity": L["opacity"], "blend": L.get("blend", "normal"),
                   "left": L["left"], "top": L["top"], "png": _png_b64(L["image"]), "mask": mask(L.get("mask"))} for L in doc["layers"]]
        out = {"width": doc["width"], "height": doc["height"], "layers": layers, "path": path, "sidecar": None}
        if path:
            out["mtime"] = os.path.getmtime(path)
            # <file>.psd.uai; older versions: .UnstableAI.json, before that .aiui.json
            side = next((f for f in (Path(str(path) + x) for x in (".uai", ".UnstableAI.json", ".aiui.json")) if f.is_file()), None)
            if side:
                try:
                    out["sidecar"] = json.loads(side.read_text(encoding="utf-8"))
                except Exception:  # noqa: BLE001
                    pass
        return out

    @app.post("/api/psd/import")
    async def psd_import(request: Request):
        body = await request.json()
        path = (body.get("path") or "").strip().strip('"')
        if not path or not os.path.isfile(path):
            return _err(f"File not found: {path}")
        try:
            return _psd_payload(Path(path).read_bytes(), path)
        except psd_io.PSDError as e:
            return _err(e)

    @app.post("/api/psd/upload")
    async def psd_upload(request: Request):
        try:
            return _psd_payload(await request.body())
        except psd_io.PSDError as e:
            return _err(e)

    @app.get("/api/psd/stat")
    def psd_stat(path: str):
        path = path.strip().strip('"')
        return {"exists": os.path.isfile(path), "mtime": os.path.getmtime(path) if os.path.isfile(path) else 0}

    @app.post("/api/psd/export")
    async def psd_export(request: Request):
        body = await request.json()
        layers = []
        for L in body.get("layers", []):
            img = generate.decode_data_url(L.get("png"))
            if img is None:
                img = Image.new("RGBA", (1, 1), (0, 0, 0, 0))
            layers.append({"name": L.get("name", "Layer"), "image": img, "visible": L.get("visible", True),
                           "opacity": L.get("opacity", 1.0), "left": int(L.get("left", 0)), "top": int(L.get("top", 0)),
                           "blend": L.get("blend", "normal"), "group": L.get("group") or None})
            m = L.get("mask") or {}
            mimg = generate.decode_data_url(m.get("png"))
            if mimg is not None:
                layers[-1]["mask"] = dict(m, image=mimg)
        buf = io.BytesIO()
        psd_io.write_psd(buf, int(body["width"]), int(body["height"]), layers)
        path = (body.get("path") or "").strip().strip('"')
        if not path:
            return Response(buf.getvalue(), media_type="application/octet-stream",
                            headers={"Content-Disposition": 'attachment; filename="canvas.psd"'})
        if not path.lower().endswith(".psd"):
            path += ".psd"
        try:
            Path(path).parent.mkdir(parents=True, exist_ok=True)
            Path(path).write_bytes(buf.getvalue())
            if body.get("sidecar") is not None:
                _write_atomic(Path(path + ".uai"), json.dumps(dict({"app": "UnstableAI", "kind": "psd"}, **body["sidecar"]), indent=1).encode("utf-8"))
        except OSError as e:
            return _err(e)
        return {"path": path, "mtime": os.path.getmtime(path)}

    # ---- ControlNet preprocessing preview ----------------------------------------
    # ---- tabs moving between windows (main window + "Additional Workspace" windows) ----------
    xfers = {}          # key -> {"data": tab data or None, "claimed": False, "t": time}
    wins = {}           # window id -> {"bar": screen rect of its tab bar, "seen": time, "inbox": [messages]}
    xfer_cv = threading.Condition()

    def _gc():
        now = time.time()
        for k in [k for k, v in xfers.items() if now - v["t"] > 600]:
            xfers.pop(k, None)
        for k in [k for k, v in wins.items() if now - v["seen"] > 30]:
            wins.pop(k, None)

    @app.post("/api/xfer/{key}")
    async def xfer_put(key: str, request: Request):
        data = await request.json()
        with xfer_cv:
            _gc()
            e = xfers.setdefault(key, {"data": None, "claimed": False, "t": time.time()})
            e["data"] = data
            xfer_cv.notify_all()
        return {"ok": True}

    @app.get("/api/xfer/{key}")
    def xfer_take(key: str):
        """The receiving window takes the tab (waits up to 60 s for the upload to finish)."""
        with xfer_cv:
            e = xfers.setdefault(key, {"data": None, "claimed": False, "t": time.time()})
            if e["claimed"]:
                return _err("This tab was already taken by another window.")
            e["claimed"] = True
            end = time.time() + 60
            while e["data"] is None and time.time() < end:
                xfer_cv.wait(0.5)
            if e["data"] is None:
                e["claimed"] = False
                return _err("The tab did not arrive.")
            return {"data": e["data"]}

    @app.get("/api/xfer/{key}/status")
    def xfer_status(key: str):
        e = xfers.get(key) or {}
        return {"claimed": bool(e.get("claimed")), "uploaded": e.get("data") is not None}

    @app.post("/api/win/hello")
    def win_hello(body: dict):
        wid = str(body.get("id") or "")
        w = wins.setdefault(wid, {"bar": None, "seen": 0, "inbox": []})
        w["seen"] = time.time()
        if body.get("bar"):
            w["bar"] = body["bar"]
        inbox, w["inbox"] = w["inbox"], []
        return {"inbox": inbox, "windows": len(wins)}

    @app.post("/api/tab/drop")
    def tab_drop(body: dict):
        """A tab was dropped outside its own tab bar at screen point (sx, sy): if that is over another
        window's tab bar, that window takes it; otherwise the caller opens a new workspace."""
        _gc()
        sx, sy, src = float(body.get("sx", -1e9)), float(body.get("sy", -1e9)), str(body.get("from") or "")
        for wid, w in wins.items():
            b = w.get("bar")
            if wid == src or not b or time.time() - w["seen"] > 10:
                continue
            if b["x"] - 12 <= sx <= b["x"] + b["w"] + 12 and b["y"] - 16 <= sy <= b["y"] + b["h"] + 16:
                w["inbox"].append({"type": "take", "key": body.get("key")})
                return {"target": wid}
        return {"target": None}

    @app.post("/api/llm")
    def llm_helper(body: dict):
        """Prompt helper: describe an image or edit the prompt with a small (vision) language model.
        Starts a background run ({id}) - or answers at once for exact local edits ({text})."""
        try:
            return llm.start(comfy, families, body, cfg)
        except (ComfyError, workflows.BuildError) as e:
            return _err(e)

    @app.get("/api/vision/models")
    def vision_models():
        """Every model that can describe a picture (Prompt helper), and what is missing for the captioning tools."""
        from . import dream_llama
        ms = vision.models(cfg, comfy)
        a = vision.auto(ms)
        return {"models": [{k: v for k, v in m.items() if k not in ("path", "mmproj")} for m in ms], "auto": a["id"] if a else "",
                "wd_node": comfy.has("UAI_WDTagger"), "llama": dream_llama.state(), "mmproj": dream_llama.mmproj_state()}

    @app.post("/api/vision/mmproj")
    def vision_mmproj(body: dict):
        """Download the vision part of a GGUF model from its Hugging Face page, next to the model."""
        from . import dream_llama
        m = vision.find(cfg, comfy, str(body.get("id") or ""))
        if not m or not m.get("path"):
            return _err("That model isn't there any more.")
        return dream_llama.get_mmproj(m["path"])

    @app.get("/api/llm/{rid}")
    def llm_status(rid: str):
        return llm.status(rid)

    @app.post("/api/llm/{rid}/cancel")
    def llm_cancel(rid: str):
        return llm.cancel(rid)

    @app.post("/api/preprocess")
    def preprocess(body: dict):
        img = generate.decode_data_url(body.get("image"))
        pre = body.get("preprocessor") or "none"
        if img is None or pre == "none":
            return _err("Nothing to preprocess")
        try:
            return {"image": _png_b64(generate.preprocess(comfy, img, pre))}
        except (ComfyError, workflows.BuildError) as e:
            return _err(e)

    # ---- Select tool: subjects in a picture (SAM 3) ------------------------------------
    @app.post("/api/segment")
    def segment_picture(body: dict):
        img = generate.decode_data_url(body.get("image"))
        if img is None:
            return _err("Nothing to look at")
        mode = "everything" if body.get("mode") == "everything" else "prompt"
        try:
            return segment.run(comfy, img, mode, body.get("prompt") or "", body.get("threshold") or 0.5, (65 if mode == "everything" else 98) if body.get("sensitivity") is None else body["sensitivity"])
        except segment.Setup as e:
            return {"setup": str(e), "tab": e.tab}
        except (ComfyError, workflows.BuildError) as e:
            return _err(e)

    # ---- regional prompting: final non-overlapping masks ------------------------------
    @app.post("/api/regions/preview")
    def regions_preview(body: dict):
        try:
            img, stats, size = generate.resolve_regions_preview(body, families)
        except Exception as e:  # noqa: BLE001
            return _err(e)
        return {"image": _png_b64(img), "regions": stats, "size": size}

    # ---- ComfyUI workflow preview ----------------------------------------------------
    def _open_url(url):
        path = (cfg.get("browser_path") or "").strip()
        if path and os.path.isfile(path):
            subprocess.Popen([path, url])
        else:
            webbrowser.open(url)

    @app.post("/api/workflow/build")
    def workflow_build(body: dict):
        if body.get("settings", {}).get("family") not in families:
            return _err("Unknown model family")
        try:
            graph, warns = generate.build_only(comfy, cfg, families, body)
        except (ComfyError, workflows.BuildError) as e:
            return _err(e)
        return {"graph": graph, "warnings": warns}

    @app.get("/api/workflow/last")
    def workflow_last():
        if not generate.LAST.get("graph"):
            return _err("Nothing has been generated in this session yet.", 200)
        return {"graph": generate.LAST["graph"], "time": generate.LAST["time"]}

    def _wf_file(kind, data):
        d = config.output_dir(cfg) / "workflows"
        d.mkdir(parents=True, exist_ok=True)
        p = d / f"{datetime.now().strftime('%Y%m%d_%H%M%S')}_{kind}.json"
        p.write_text(json.dumps(data, indent=1), encoding="utf-8")
        return p

    @app.post("/api/workflow/save")
    def workflow_save(body: dict):
        graph = body.get("graph") or {}
        try:
            data = graph if body.get("format") == "api" else workflows.to_ui(graph, comfy)
        except ComfyError as e:
            return _err(e)
        return {"path": str(_wf_file("api" if body.get("format") == "api" else "workflow", data))}

    # ---- Workflow tab (node editor) ----------------------------------------------------
    @app.get("/api/wf/info")
    def wf_info():
        try:
            return {"nodes": comfy.object_info()}
        except ComfyError as e:
            return _err(e)

    @app.post("/api/wf/export")
    def wf_export(body: dict):
        """Save the Workflow tab's graph as a ComfyUI workflow (or API JSON) - to `path`, else outputs/workflows."""
        graph, layout = body.get("graph") or {}, body.get("layout") or {}
        try:
            data = graph if body.get("format") == "api" else workflows.to_ui(graph, comfy, layout)
        except ComfyError as e:
            return _err(e)
        path = (body.get("path") or "").strip()
        if path:
            p = Path(path)
            if p.suffix.lower() != ".json":
                p = p.with_suffix(".json")
            try:
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(json.dumps(data, indent=1), encoding="utf-8")
            except OSError as e:
                return _err(f"Could not save: {e}")
        else:
            p = _wf_file("api" if body.get("format") == "api" else "workflow", data)
        return {"path": str(p)}

    @app.post("/api/wf/import")
    def wf_import(body: dict):
        """A workflow file (ComfyUI UI format, or API JSON) -> graph + layout for the Workflow tab."""
        data = body.get("data")
        if data is None and body.get("path"):
            try:
                data = json.loads(Path(body["path"]).read_text(encoding="utf-8"))
            except (OSError, ValueError) as e:
                return _err(f"Could not read the workflow: {e}")
        if isinstance(data, dict) and "workflow" in data and isinstance(data["workflow"], dict):
            data = data["workflow"]
        try:
            graph, layout, warns = workflows.ui_to_api(data or {}, comfy)
        except ComfyError as e:
            return _err(e)
        except Exception as e:  # noqa: BLE001
            return _err(f"Not a ComfyUI workflow ({e}).")
        return {"graph": graph, "layout": layout, "warnings": warns}

    @app.post("/api/workflow/open")
    def workflow_open(body: dict):
        graph = body.get("graph") or {}
        name = "UnstableAI/" + {"last": "last generation", "tab": (body.get("name") or "workflow tab")}.get(body.get("source"), "current settings") + ".json"
        try:
            ui = workflows.to_ui(graph, comfy, body.get("layout"))
            local = _wf_file("workflow", ui)
            saved, note = None, ""
            try:
                comfy.save_userdata("workflows/" + name, json.dumps(ui).encode("utf-8"))
                saved = name[:-5]
            except ComfyError as e:
                note = str(e)
        except ComfyError as e:
            return _err(e)
        _open_url(comfy.url + "/")
        return {"saved_as": saved, "file": str(local), "note": note, "url": comfy.url}

    # ---- native file dialog (runs in a helper process so it cannot block the server) --
    @app.post("/api/dialog")
    async def dialog(request: Request):
        body = await request.json()
        mode, title = body.get("mode"), body.get("title")
        MODELS = [("Model files", "*.safetensors *.gguf *.sft *.ckpt *.pt *.pth *.bin"), ("Safetensors", "*.safetensors *.sft"),
                  ("GGUF (quantized)", "*.gguf"), ("Older formats", "*.ckpt *.pt *.pth *.bin")]
        if mode == "folder":
            spec = dict(kind="folder", title=title or "Choose a folder")
        elif mode in ("model", "models"):
            # model files only (the type is read from the file afterwards); "models" = several at once
            spec = dict(kind="many" if mode == "models" else "open", title=title or "Choose a model file", types=MODELS)
        elif mode in ("savejson", "openjson"):
            spec = dict(kind="save" if mode == "savejson" else "open", title=title or "Workflow",
                        initialdir=str(config.output_dir(cfg) / "workflows"),
                        initialfile=(body.get("name") or "workflow") + ".json" if mode == "savejson" else None,
                        defext=".json", types=[("ComfyUI workflow", "*.json"), ("All files", "*")])
        elif mode == "output":
            # a picture this app made, or the settings file saved next to it
            init = str(Path(body.get("dir") or "") if body.get("dir") and Path(body["dir"]).is_dir() else config.output_dir(cfg))
            spec = dict(kind="open", title=title or "Open a generated picture or its settings", initialdir=init,
                        types=[("Generated picture or its settings", "*.png *.json *.jpg *.jpeg *.webp"),
                               ("Pictures", "*.png *.jpg *.jpeg *.webp"), ("Settings (.json)", "*.json"), ("All files", "*")])
        elif mode == "any":
            progs = "*.bat *.cmd *.exe *.py" if os.name == "nt" else "*.sh *.py"
            spec = dict(kind="open", title=title or "Choose a program", types=[("Programs", progs), ("All files", "*")])
        elif mode == "savepic":
            # Save picture: the format was chosen in the window; another known ending typed here wins (see save_picture)
            fmt = body.get("format") if body.get("format") in PIC_FORMATS else "png"
            order = [fmt] + [k for k in PIC_FORMATS if k != fmt]
            last = body.get("dir")
            spec = dict(kind="save", title=title or "Save picture", initialfile=f"{body.get('name') or 'picture'}.{fmt}", defext="." + fmt,
                        initialdir=str(last) if last and Path(last).is_dir() else str(config.output_dir(cfg)),
                        types=[(PIC_FORMATS[k][0], PIC_FORMATS[k][1]) for k in order])
        else:
            save = mode == "save"
            spec = dict(kind="save" if save else "open", title=title or ("Save as" if save else "Open"),
                        defext=".psd" if save else None, types=[("Photoshop", "*.psd"), ("All files", "*")])
        try:
            from . import filedialog
            lines = await run_in_threadpool(filedialog.ask, **spec)
            if mode == "models":
                return {"paths": lines, "path": lines[0] if lines else ""}
            return {"path": lines[-1] if lines else ""}
        except Exception as e:  # noqa: BLE001
            return _err(f"File dialog unavailable ({e}). Type the path instead.")

    # ---- first-start ComfyUI setup (web/setup.html, in its own small window) ----
    @app.get("/api/setup/info")
    def setup_info():
        from . import comfysetup
        c = config.load()
        cands = []
        if launcher.alive(c["comfy_url"], timeout=1.0):
            here = launcher.detect_path(c["comfy_url"])
            if here:
                cands.append(here)
        for p in comfysetup.candidates():
            if p.lower() not in [x.lower() for x in cands]:
                cands.append(p)
        own = installer.check_comfy(config.ROOT / "ComfyUI")      # UnstableAI's own ComfyUI from an earlier install
        if own["found"]:
            cands = [x for x in cands if os.path.normcase(x) != os.path.normcase(own["path"])]
        return {"path": config.comfy_path(c), "candidates": cands[:6], "autostart": c.get("comfyui_autostart", True), "own": own,
                "windows": os.name == "nt", "frameless": bool(c.get("frameless", True))}

    @app.post("/api/setup/detect")
    async def setup_detect(request: Request):
        from . import comfysetup
        body = await request.json()
        c = config.load()
        return await run_in_threadpool(comfysetup.detect, body.get("path", ""), c["comfy_url"], c.get("comfyui_args"),
                                       c.get("comfyui_args_detected") != "(chosen in setup)")

    # ---- Settings › Launch arguments: ComfyUI's flags with checkboxes and amounts (web/js/launchargs.js)
    @app.get("/api/launch/info")
    def launch_info():
        from . import comfysetup
        c = config.load()
        path = config.comfy_path(c)
        if not path:
            return {"ok": False, "error": "No ComfyUI folder is set yet."}
        args = c.get("comfyui_args") or ""
        r = comfysetup.detect(path, c["comfy_url"], args, only_config=bool(args.strip()) or c.get("comfyui_args_detected") == "(chosen in setup)")
        run = launcher.detect_args(c["comfy_url"], timeout=1.5)
        return dict(r, args=args, running_args=run, ours=launcher.running())

    @app.post("/api/launch/save")
    async def launch_save(request: Request):
        from . import comfysetup
        body = await request.json()
        c = config.load()
        try:
            extra = launcher.split_args(body.get("extra") or "")
        except ValueError:
            return _err("There is a quote without its partner in Other arguments.")
        args = launcher.split_args(comfysetup.args_text(body.get("flags") or [])) + extra
        root = comfysetup.find_root(config.comfy_path(c))
        bad = await run_in_threadpool(comfysetup.check_args, root, args) if root and args else None
        if bad:
            return _err(f"ComfyUI would not start with these: {bad}")
        c["comfyui_args"], c["comfyui_args_detected"] = launcher._join_args(args), "(chosen in setup)"
        config.save(c)
        cfg.update({k: c[k] for k in ("comfyui_args", "comfyui_args_detected")})
        print(f"[ComfyUI] launch arguments set: {c['comfyui_args'] or '(none)'}")
        return {"ok": True, "args": c["comfyui_args"], "ours": launcher.running()}

    @app.post("/api/setup/save")
    async def setup_save(request: Request):
        from . import comfysetup
        body = await request.json()
        root = comfysetup.find_root(body.get("path", ""))
        if root is None:
            return _err("That folder has no ComfyUI.")
        c = config.load()
        args = comfysetup.args_text(body.get("flags") or [])
        c["comfyui_path"] = str(root)
        c["comfyui_args"] = args
        c["comfyui_args_detected"] = "(chosen in setup)"      # your choice: not replaced by detection later
        c["comfyui_autostart"] = bool(body.get("autostart", True))
        other = (body.get("model_root") or "").strip()
        if other:
            try:
                manager.change_paths(c, {"add_root": other})      # saves config + the model-paths file
                c = config.load() | {k: c[k] for k in ("comfyui_path", "comfyui_args", "comfyui_args_detected", "comfyui_autostart")}
            except Exception as e:  # noqa: BLE001
                print(f"[setup] other ComfyUI's models not added: {e}")
        config.save(c)
        cfg.update({k: c.get(k) for k in ("extra_model_roots", "extra_model_dirs")})
        cfg.update({k: c[k] for k in ("comfyui_path", "comfyui_args", "comfyui_args_detected", "comfyui_autostart")})
        print(f"[setup] ComfyUI: {root}   flags: {args or '(none)'}")
        return {"ok": True}

    @app.post("/api/setup/open")
    async def setup_open():
        """Preferences › ComfyUI › Setup…: the same window, while UnstableAI runs."""
        argv = config.self_command("--setup-window", str(request_base_url()))
        try:
            p = subprocess.Popen(argv, cwd=str(config.ROOT), **config.NO_WINDOW)   # noqa: S603
        except Exception as e:  # noqa: BLE001
            return _err(f"Could not open the setup window ({e}).")
        await run_in_threadpool(p.wait)
        return {"ok": True}

    def request_base_url():
        return f"http://127.0.0.1:{app.state.port}/" if getattr(app.state, "port", None) else "http://127.0.0.1:7801/"

    # ---- Manager: models / node packs / downloads (File > Manager) ----
    from . import installer, manager

    @app.get("/api/manager/status")
    def mgr_status():
        c = config.load()
        st = manager.status(c)
        st["missing"] = manager.missing_basics(c, st)
        st["downloads"] = manager.DOWNLOADS.list()
        st["comfy_running_here"] = launcher.running()
        return st

    @app.get("/api/manager/startup")
    def mgr_startup():
        """Open the Manager by itself on the first starts while basic models are missing."""
        c = config.load()
        left = int(c.get("manager_reminders", 2) or 0)
        if left <= 0 or not config.comfy_path_ok(c):
            return {"open": False}
        try:
            miss = manager.missing_basics(c)
        except Exception:  # noqa: BLE001
            return {"open": False}
        c["manager_reminders"] = left - 1
        config.save(c)
        cfg["manager_reminders"] = left - 1
        return {"open": bool(miss), "missing": len(miss), "left": left - 1}

    @app.get("/api/manager/nodes_check")
    def mgr_nodes_check():
        """Node packs in ComfyUI that are older than what this UnstableAI needs (looked at on every start)."""
        c = config.load()
        if not config.comfy_path_ok(c):
            return {"packs": []}
        return {"packs": manager.old_packs(c), "comfy_ours": launcher.running()}

    @app.post("/api/manager/download")
    async def mgr_download(request: Request):
        body = await request.json()
        c = config.load()
        out, errors = [], []
        for it in body.get("items") or [body]:
            try:
                if it.get("slot"):
                    out.append(await run_in_threadpool(manager.queue_slot, c, it["slot"], it.get("option", 0), bool(it.get("accepted"))))
                else:
                    out.append(manager.DOWNLOADS.add(c, name=it["name"], url=it["url"], kind=it["kind"], auth=it.get("auth"),
                                                     size=it.get("size"), label=it.get("label")))
            except Exception as e:  # noqa: BLE001
                errors.append(f"{it.get('slot') or it.get('name')}: {e}")
        return {"queued": len(out), "errors": errors}

    @app.get("/api/manager/downloads")
    def mgr_downloads():
        return {"downloads": manager.DOWNLOADS.list()}

    @app.post("/api/manager/downloads/{did}/{action}")
    def mgr_dl_action(did: str, action: str):
        if action == "cancel":
            manager.DOWNLOADS.cancel(did)
        elif action == "retry":
            for x in manager.DOWNLOADS.items:
                if x["id"] == did and x["state"] in ("failed", "cancelled"):
                    x.update(state="queued", error=None)
            manager.DOWNLOADS._run()
        elif action == "clear":
            manager.DOWNLOADS.clear()
        return {"downloads": manager.DOWNLOADS.list()}

    @app.post("/api/manager/detect")
    async def mgr_detect(request: Request):
        body = await request.json()
        try:
            return await run_in_threadpool(manager.detect_link, config.load(), body.get("link", ""))
        except Exception as e:  # noqa: BLE001
            return _err(e)

    @app.post("/api/manager/sniff")
    async def mgr_sniff(request: Request):
        return await run_in_threadpool(manager.sniff_remote, config.load(), await request.json())

    @app.post("/api/manager/locate")
    async def mgr_locate(request: Request):
        body = await request.json()
        c = config.load()
        try:
            if body.get("remove"):
                manager.unlocate(c, body["slot"])
                return {"ok": True}
            r = await run_in_threadpool(manager.locate, c, body["slot"], body["path"])
        except Exception as e:  # noqa: BLE001
            return _err(e)
        cfg["manager_located"] = c.get("manager_located")
        return r

    @app.get("/api/manager/paths")
    async def mgr_paths():
        c = config.load()
        r = await run_in_threadpool(manager.paths_status, c)
        r["comfy_ours"] = launcher.running()
        return r

    @app.post("/api/manager/paths")
    async def mgr_paths_change(request: Request):
        body = await request.json()
        c = config.load()
        try:
            r = await run_in_threadpool(manager.change_paths, c, body)
        except Exception as e:  # noqa: BLE001
            return _err(e)
        cfg["extra_model_roots"], cfg["extra_model_dirs"] = c.get("extra_model_roots") or [], c.get("extra_model_dirs") or {}
        cfg["model_store"] = c.get("model_store") or ""
        r["comfy_ours"] = launcher.running()
        return r

    @app.post("/api/manager/classify")
    async def mgr_classify(request: Request):
        body = await request.json()
        out = []
        for pth in (body.get("paths") or [])[:200]:
            pth = str(pth).strip().strip('"')
            try:
                out.append(await run_in_threadpool(manager.classify_file, pth))
            except Exception as e:  # noqa: BLE001
                out.append({"path": pth, "name": pth.replace("\\", "/").rsplit("/", 1)[-1], "error": str(e)})
        return {"files": out}

    @app.post("/api/manager/add_files")
    async def mgr_add_files(request: Request):
        body = await request.json()
        c = config.load()
        res = []
        for it in body.get("items") or []:
            try:
                r = await run_in_threadpool(manager.add_file, c, it.get("path"), it.get("kind"))
                res.append(dict(r, ok=True, name=it.get("path")))
            except Exception as e:  # noqa: BLE001
                res.append({"ok": False, "name": it.get("path"), "error": str(e)})
        return {"results": res}

    @app.post("/api/manager/keys")
    async def mgr_keys(request: Request):
        body = await request.json()
        c = config.load()
        for k in SECRET_KEYS:
            if k in body:
                c[k] = (body[k] or "").strip()
                cfg[k] = c[k]
        config.save(c)
        return {"keys": {"hf": bool(c.get("hf_token")), "civitai": bool(c.get("civitai_key"))}}

    @app.post("/api/manager/skip")
    async def mgr_skip(request: Request):
        body = await request.json()
        c = config.load()
        s = set(c.get("manager_skip_families") or [])
        (s.add if body.get("skip") else s.discard)(body.get("family"))
        c["manager_skip_families"] = sorted(x for x in s if x)
        cfg["manager_skip_families"] = c["manager_skip_families"]
        config.save(c)
        return {"skipped": c["manager_skip_families"]}

    @app.post("/api/manager/rescan")
    async def mgr_rescan():
        try:
            await run_in_threadpool(comfy.rescan_models)
        except Exception as e:  # noqa: BLE001
            return _err(e)
        return {"ok": True}

    @app.post("/api/manager/packs")
    async def mgr_packs(request: Request):
        try:
            b = await request.json()
            t = installer.install_packs(config.load(), b.get("ids") or [], bool(b.get("update")))
        except Exception as e:  # noqa: BLE001
            return _err(e)
        return {"task": t["id"]}

    @app.get("/api/manager/workflows")
    def mgr_workflows():
        c = config.load()
        r = manager.workflows_status(c)
        r["comfy_running_here"] = launcher.running()
        return r

    @app.post("/api/manager/workflows")
    async def mgr_workflows_install(request: Request):
        try:
            b = await request.json()
            t = installer.install_workflows(config.load(), b.get("ids") or [])
        except Exception as e:  # noqa: BLE001
            return _err(e)
        return {"task": t["id"]}

    @app.post("/api/manager/update_comfy")
    async def mgr_update_comfy():
        try:
            t = await run_in_threadpool(installer.update_comfy, config.load())
        except Exception as e:  # noqa: BLE001
            return _err(e)
        return {"task": t["id"]}

    @app.post("/api/install/comfy")
    async def install_comfy(request: Request):
        body = await request.json()
        target = (body.get("target") or "").strip()
        if not target:
            return _err("Choose a folder for ComfyUI.")
        return {"task": installer.install_comfy(target)["id"]}

    @app.get("/api/install/defaults")
    def install_defaults():
        d = config.ROOT / "ComfyUI"
        return {"target": str(d), "free_gb": installer.free_gb(d), "windows": os.name == "nt", "existing": installer.check_comfy(d)}

    @app.post("/api/install/check")
    async def install_check(request: Request):
        """Is there already a ComfyUI for UnstableAI in that folder (and is it complete)?"""
        target = ((await request.json()).get("target") or "").strip()
        return await run_in_threadpool(installer.check_comfy, target) if target else {"found": False, "missing": []}

    @app.get("/api/install/{tid}")
    def install_task(tid: str):
        return installer.task(tid) or _err("unknown task")

    @app.post("/api/comfy/restart")
    async def comfy_restart():
        try:
            await run_in_threadpool(launcher.restart, config.load())
        except Exception as e:  # noqa: BLE001
            return _err(e)
        return {"ok": True}

    if config.dev_flag("mascot"):          # mascot (experimental), only with "mascot": true in config.json
        try:                               # - delete these lines with app/mascot.py
            from . import mascot; mascot.register(app)
        except Exception as e:  # noqa: BLE001
            print(f"[UnstableAI] mascot disabled: {e}")
    app.mount("/", StaticFiles(directory=str(WEB)), name="web")
    return app
