"""First-start ComfyUI setup: find ComfyUI, read the launch flags it is already used with, and suggest others.

detect(path, url) -> {
  ok, error, path (the folder with main.py), python, gpu {name, vram_gb}, packages {sageattention: True …},
  sources [where the current flags were read],
  groups [{id, title, exclusive, note, flags: [{flag, label, help, on, suggested, reason, value, takes_value}]}],
  other [flags in use that are not in the list above – kept as they are]
}
Flags are offered only when this ComfyUI version knows them (read from comfy/cli_args.py)."""
import glob
import json
import os
import re
import subprocess
from pathlib import Path

from . import config, launcher

# (flag, label, takes a value: default value or None, help)
CATALOG = [
    ("attention", "Attention", True, "Pick at most one. Without one ComfyUI chooses by itself (PyTorch attention on current builds).", [
        ("--use-sage-attention", "SageAttention", None, "Fast quantized attention – needs the sageattention package (and Triton) in ComfyUI's Python."),
        ("--use-flash-attention", "FlashAttention", None, "Needs the flash-attn package in ComfyUI's Python."),
        ("--use-pytorch-cross-attention", "PyTorch attention", None, "PyTorch's built-in scaled-dot-product attention – the safe default."),
        ("--use-ck-attention", "CK attention", None, "Composable-Kernel attention (in ComfyUI builds that have it)."),
        ("--use-split-cross-attention", "Split attention", None, "Low-memory attention, slower – for small GPUs."),
        ("--use-quad-cross-attention", "Sub-quadratic attention", None, "Low-memory attention, slower."),
        ("--disable-xformers", "Disable xformers", None, "Don't use xformers even if it is installed."),
    ]),
    ("vram", "VRAM mode", True, "Pick at most one. Without one ComfyUI decides from the GPU's memory.", [
        ("--gpu-only", "GPU only", None, "Keep everything (text encoders, VAE too) on the GPU – very large GPUs only."),
        ("--highvram", "High VRAM", None, "Keep models in GPU memory instead of unloading them after use."),
        ("--normalvram", "Normal VRAM", None, "Force normal mode if ComfyUI picks low-VRAM mode on its own."),
        ("--lowvram", "Low VRAM", None, "Split the model to fit small GPUs (slower)."),
        ("--novram", "No VRAM", None, "When even Low VRAM does not fit."),
        ("--cpu", "CPU only", None, "Run everything on the CPU (very slow)."),
    ]),
    ("memory", "Memory", False, "", [
        ("--reserve-vram", "Reserve VRAM (GB)", "1", "Leave this much GPU memory free for the desktop and other apps – helps against out-of-memory slow-downs on Windows."),
        ("--disable-smart-memory", "Disable smart memory", None, "Unload models to RAM as soon as possible instead of keeping them on the GPU."),
        ("--disable-dynamic-vram", "Disable dynamic VRAM", None, "Turn off dynamic VRAM management (newer ComfyUI builds)."),
        ("--async-offload", "Async offload", None, "Move model weights in the background while sampling (newer builds)."),
        ("--cache-lru", "LRU cache (results)", "10", "Keep this many node results cached instead of only the last run."),
        ("--cache-none", "No cache", None, "Re-run every node every time – saves RAM, slower."),
    ]),
    ("speed", "Speed and precision", False, "", [
        ("--fast", "Fast mode", None, "Faster but less exact maths (fp8 matrix multiply, fp16 accumulation) on supported GPUs."),
        ("--bf16-unet", "BF16 diffusion model", None, "Run the diffusion model in bf16."),
        ("--fp16-unet", "FP16 diffusion model", None, "Run the diffusion model in fp16."),
        ("--fp8_e4m3fn-text-enc", "FP8 text encoder", None, "Store text encoders in fp8 – saves memory."),
        ("--force-fp16", "Force fp16", None, "Force fp16 everywhere."),
        ("--preview-method", "Preview method", "auto", "Live previews while sampling: auto, taesd, latent2rgb, none."),
    ]),
    ("network", "Network", False, "", [
        ("--listen", "Listen on the network", None, "Let other computers reach this ComfyUI (by default only this PC)."),
    ]),
]
_GROUP_OF = {f[0]: g[0] for g in CATALOG for f in g[4]}
_VALUE_OF = {f[0]: f[2] for g in CATALOG for f in g[4]}


def _no_window():
    return {"creationflags": 0x08000000} if os.name == "nt" else {}


def find_root(raw):
    """The folder with main.py for what the user picked (that folder, the portable folder, or a .bat in it)."""
    if not raw:
        return None
    p = Path(os.path.expandvars(os.path.expanduser(raw.strip().strip('"'))))
    if p.is_file():
        p = p.parent
    for c in (p, p / "ComfyUI", p.parent):
        if (c / "main.py").is_file() and (c / "comfy").is_dir():
            return c
    return None


def candidates():
    """Places ComfyUI is often installed in (that exist on this PC)."""
    out, seen = [], set()
    home = Path.home()
    pats = [str(home / "ComfyUI*"), str(home / "Documents" / "ComfyUI*"), str(home / "Desktop" / "ComfyUI*")]
    if os.name == "nt":
        for d in "CDEFGH":
            pats += [f"{d}:\\ComfyUI*", f"{d}:\\AI*\\ComfyUI*", f"{d}:\\*\\ComfyUI*", f"{d}:\\*\\ComfyUI_windows_portable*\\ComfyUI"]
    else:            # Linux: the home folder and its subfolders, /opt, mounted drives
        pats += [str(home / "*" / "ComfyUI*"), str(home / "AI*" / "*" / "ComfyUI*"), "/opt/ComfyUI*", "/opt/*/ComfyUI*",
                 "/mnt/*/ComfyUI*", "/mnt/*/*/ComfyUI*", f"/media/{home.name}/*/ComfyUI*", f"/media/{home.name}/*/*/ComfyUI*"]
    appdata = os.environ.get("APPDATA")
    if appdata:          # ComfyUI Desktop keeps its base folder in its config
        try:
            base = json.loads(Path(appdata, "ComfyUI", "config.json").read_text(encoding="utf-8")).get("basePath")
            if base:
                pats.insert(0, base)
        except Exception:  # noqa: BLE001
            pass
    for pat in pats:
        try:
            hits = glob.glob(pat)
        except Exception:  # noqa: BLE001
            continue
        for h in sorted(hits):
            r = find_root(h)
            if r and str(r).lower() not in seen:
                seen.add(str(r).lower())
                out.append(str(r))
        if len(out) >= 6:
            break
    return out


def supported_flags(root):
    """{flag: help} that this ComfyUI version knows (from comfy/cli_args.py)."""
    try:
        src = (root / "comfy" / "cli_args.py").read_text(encoding="utf-8", errors="replace")
    except OSError:
        return {}
    out = {}
    for m in re.finditer(r"add_argument\(\s*((?:[\"']--?[\w-]+[\"']\s*,\s*)+)(.*?)\)\s*$", src, re.M | re.S):
        names = re.findall(r"[\"'](--[\w-]+)[\"']", m.group(1))
        h = re.search(r"help\s*=\s*[\"'](.*?)[\"']\s*[,)]", m.group(2), re.S)
        for n in names:
            out[n] = h.group(1) if h else ""
    if not out:          # unusual formatting: at least the flag names
        out = {n: "" for n in re.findall(r"[\"'](--[a-z][\w-]+)[\"']", src)}
    return out


def _site_packages(root):
    py = None
    try:
        py, _ = launcher._python_for(root)
    except Exception:  # noqa: BLE001
        pass
    dirs = []
    if py:
        b = Path(py).parent
        for c in (b / "Lib" / "site-packages", b.parent / "Lib" / "site-packages"):
            if c.is_dir():
                dirs.append(c)
        dirs += [Path(x) for x in glob.glob(str(b.parent / "lib" / "python3*" / "site-packages"))]
    return py, dirs


def packages(root):
    py, dirs = _site_packages(root)
    found = {}
    for name, pats in (("sageattention", ["sageattention*"]), ("flash_attn", ["flash_attn*"]),
                       ("xformers", ["xformers*"]), ("triton", ["triton*", "triton_windows*"])):
        found[name] = any(glob.glob(str(d / p)) for d in dirs for p in pats)
    return py, found


def gpu(url):
    """{name, vram_gb} from a running ComfyUI or nvidia-smi."""
    try:
        import requests
        st = requests.get(url.rstrip("/") + "/system_stats", timeout=1.5).json()
        d = (st.get("devices") or [{}])[0]
        if d.get("vram_total"):
            return {"name": re.sub(r"^cuda:\d+\s*", "", d.get("name", "")).split(" : ")[0], "vram_gb": round(d["vram_total"] / 2**30, 1)}
    except Exception:  # noqa: BLE001
        pass
    try:
        r = subprocess.run(["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
                           capture_output=True, text=True, timeout=6, **_no_window())
        line = r.stdout.strip().splitlines()[0]
        name, mem = [x.strip() for x in line.rsplit(",", 1)]
        return {"name": name, "vram_gb": round(float(mem) / 1024, 1)}
    except Exception:  # noqa: BLE001
        return None


def _args_from_bats(root):
    """Launch flags in the .bat files next to ComfyUI (the portable build's run_nvidia_gpu.bat …)."""
    out = []
    for folder in (root, root.parent):
        for bat in sorted(folder.glob("*.bat"))[:12]:
            try:
                for line in bat.read_text(encoding="utf-8", errors="replace").splitlines():
                    if "main.py" in line and not line.strip().lower().startswith(("rem", "::")):
                        tail = line.split("main.py", 1)[1]
                        tail = tail.split("&")[0].split("|")[0].replace("%*", "")
                        args = launcher.split_args(tail)
                        if args:
                            out.append((bat.name, args))
            except OSError:
                continue
    return out


def _strip_own(args):
    keep, i = [], 0
    while i < len(args):
        a = args[i]; f = a.split("=", 1)[0]
        if f in launcher._OWN_FLAGS:
            i += 1 + (launcher._OWN_FLAGS[f] if "=" not in a else 0)
            continue
        keep.append(a); i += 1
    return keep


def _parse(args):
    """['--a', '--b', 'v'] -> {'--a': None, '--b': 'v'} (keeps unknown flags with their values)."""
    out, i = {}, 0
    while i < len(args):
        a = args[i]
        if a.startswith("--"):
            if "=" in a:
                k, v = a.split("=", 1); out[k] = v
            elif i + 1 < len(args) and not args[i + 1].startswith("--"):
                out[a] = args[i + 1]; i += 1
            else:
                out[a] = None
        i += 1
    return out


def detect(raw_path, url, current_args=None):
    root = find_root(raw_path)
    if root is None:
        return {"ok": False, "error": "No ComfyUI here – pick the folder with main.py, or the portable folder (with python_embeded and ComfyUI inside)."}
    known = supported_flags(root)
    py, pk = packages(root)
    g = gpu(url)

    # the flags it is used with now: a running ComfyUI, then the .bat files, then UnstableAI's config
    sources, current = [], {}
    running_here = False
    if launcher.alive(url, timeout=1.0):
        here = launcher.detect_path(url)
        if here and Path(here).resolve() == root.resolve():
            a = launcher.detect_args(url)
            if a is not None:
                current = _parse(launcher.split_args(a)); running_here = True
                sources.append("the running ComfyUI")
    if not running_here:
        for name, a in _args_from_bats(root):
            for k, v in _parse(_strip_own(a)).items():
                current.setdefault(k, v)
            sources.append(name)
    if current_args:
        for k, v in _parse(launcher.split_args(current_args)).items():
            current.setdefault(k, v)
        sources.append("UnstableAI's config")

    vram = (g or {}).get("vram_gb")
    groups = []
    for gid, title, exclusive, note, flags in CATALOG:
        items = []
        for flag, label, val, help_ in flags:
            if known and flag not in known and flag not in current:
                continue          # this ComfyUI version doesn't have it
            on = flag in current
            items.append({"flag": flag, "label": label, "help": help_, "on": on, "suggested": False, "reason": "",
                          "takes_value": val is not None, "value": (current.get(flag) if on and current.get(flag) else val) or ""})
        if not items:
            continue
        by = {i["flag"]: i for i in items}
        any_on = any(i["on"] for i in items)

        def suggest(flag, reason):
            if flag in by and not by[flag]["on"]:
                by[flag]["suggested"] = True; by[flag]["reason"] = reason
        if gid == "attention" and not any(by[f]["on"] for f in by if f != "--disable-xformers"):
            if pk.get("sageattention"):
                suggest("--use-sage-attention", "SageAttention is installed in ComfyUI's Python")
            elif pk.get("flash_attn"):
                suggest("--use-flash-attention", "flash-attn is installed in ComfyUI's Python")
        if gid == "vram" and not any_on and vram:
            if vram < 6:
                suggest("--lowvram", f"your GPU has {vram:g} GB")
        if gid == "memory" and vram and os.name == "nt" and not by.get("--reserve-vram", {}).get("on"):
            if vram <= 16:
                suggest("--reserve-vram", f"{vram:g} GB GPU shared with Windows' desktop")
        groups.append({"id": gid, "title": title, "exclusive": exclusive, "note": note, "flags": items})

    listed = {f["flag"] for gr in groups for f in gr["flags"]}
    other = [{"flag": k, "value": v or "", "help": known.get(k, "")} for k, v in current.items() if k not in listed]
    return {"ok": True, "path": str(root), "python": py, "gpu": g, "packages": pk, "sources": sources,
            "running": running_here, "groups": groups, "other": other, "known": len(known)}


def args_text(flags):
    """[{flag, value}] -> the comfyui_args string."""
    out = []
    for f in flags:
        out.append(f["flag"])
        if f.get("value") not in (None, ""):
            out.append(str(f["value"]))
    return launcher._join_args(out)
