"""First-start ComfyUI setup: find ComfyUI, read the launch flags it is already used with, and suggest others.

detect(path, url) -> {
  ok, error, path (the folder with main.py), python, gpu {name, vram_gb}, packages {sageattention: True …},
  sources [where the current flags were read],
  groups [{id, title, exclusive, note, flags: [{flag, label, help, on, suggested, recommended, preselect, reason, value, takes_value}]}],
  other [flags in use that are not in the list above – kept as they are]
}
Each flag also has: conflicts [flags ComfyUI does not start with together], amount {what the value is}, adv (only in the
Launch arguments window), missing (why it can't be used on this PC).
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
    ("attention", "Attention", True, "One at a time. Nothing ticked: ComfyUI chooses by itself (xformers when installed, else PyTorch).", [
        ("--use-ck-attention", "Comfy Kitchen attention (CK)", None, "ComfyUI's own fast attention. Needs an RTX 20 card or newer (AMD: RX 7000 or newer) and a current ComfyUI."),
        ("--use-sage-attention", "SageAttention", None, "Fast quantized attention – needs the sageattention package (and Triton) in ComfyUI's Python."),
        ("--use-flash-attention", "FlashAttention", None, "Needs the flash-attn package in ComfyUI's Python."),
        ("--use-pytorch-cross-attention", "PyTorch attention", None, "PyTorch's built-in scaled-dot-product attention – the safe choice."),
        ("--use-split-cross-attention", "Split attention", None, "Low-memory attention, slower – for small GPUs."),
        ("--use-quad-cross-attention", "Sub-quadratic attention", None, "Low-memory attention, slower."),
        ("--disable-xformers", "Disable xformers", None, "Don't use xformers even if it is installed."),
    ]),
    ("ram", "RAM", True, "How finished results and models are kept in the PC's memory. One at a time; nothing ticked: like RAM limit, with ComfyUI's own amounts.", [
        ("--cache-ram", "RAM limit", "8", "Results are dropped when less RAM than this is free. A larger amount leaves more for other programs."),
        ("--high-ram", "High RAM", None, "Keeps as much as possible in RAM – for PCs with a lot of it (64 GB and more)."),
        ("--cache-classic", "Classic cache", None, "The old way: only the last run's results are kept."),
        ("--cache-lru", "Keep the last results", "10", "Keeps this many results. More RAM and VRAM, less repeated work."),
        ("--cache-none", "Keep nothing", None, "Every step runs again every time – least RAM, slowest."),
    ]),
    ("loading", "Loading models", False, "", [
        ("--disable-pinned-memory", "No pinned memory", None, "RAM isn't locked for fast transfers. Slower loading, but more RAM stays free for Windows."),
        ("--disable-mmap", "Read files whole", None, "Model files are read into RAM instead of mapped from the disk. Can help with network and slow drives."),
        ("--fast-disk", "Load from a fast SSD", None, "Model parts come from the disk when needed instead of waiting in RAM – for fast NVMe drives."),
        ("--disable-fast-disk", "Never load from disk while working", None, "Turns the above off where ComfyUI uses it by itself."),
        ("--disable-smart-memory", "Disable smart memory", None, "Unload models to RAM as soon as possible instead of keeping them on the GPU."),
    ]),
    ("vram", "VRAM mode", True, "One at a time. Nothing ticked: ComfyUI decides from the GPU's memory.", [
        ("--gpu-only", "GPU only", None, "Keep everything (text encoders, VAE too) on the GPU – very large GPUs only."),
        ("--highvram", "High VRAM", None, "Keep models in GPU memory instead of unloading them after use."),
        ("--normalvram", "Normal VRAM", None, "Force normal mode if ComfyUI picks low-VRAM mode on its own."),
        ("--lowvram", "Low VRAM", None, "Split the model to fit small GPUs (slower)."),
        ("--novram", "No VRAM", None, "When even Low VRAM does not fit."),
        ("--cpu", "CPU only", None, "Run everything on the CPU (very slow)."),
    ]),
    ("memory", "VRAM amounts", False, "", [
        ("--reserve-vram", "Reserve VRAM", "1", "Leave this much GPU memory free for the desktop and other apps – helps against out-of-memory slow-downs on Windows."),
        ("--vram-headroom", "Extra free VRAM", "1", "With dynamic VRAM: keeps this much more completely free, counting what other programs use."),
        ("--disable-dynamic-vram", "Disable dynamic VRAM", None, "Models are loaded by an estimate, as before, instead of piece by piece as they fit."),
        ("--enable-dynamic-vram", "Enable dynamic VRAM", None, "Where ComfyUI doesn't use it by itself."),
        ("--async-offload", "Async offload", "2", "Moves model weights in the background while sampling; the number of transfers at once. On by itself on NVIDIA."),
        ("--disable-async-offload", "Disable async offload", None, "Turns background transfers off – if generating stutters or crashes."),
    ]),
    ("speed", "Speed and precision", False, "", [
        ("--fast", "Fast mode", None, "Faster but less exact maths, experimental. Pictures can change."),
        ("--bf16-unet", "BF16 diffusion model", None, "Run the diffusion model in bf16."),
        ("--fp16-unet", "FP16 diffusion model", None, "Run the diffusion model in fp16."),
        ("--fp8_e4m3fn-unet", "FP8 diffusion model", None, "Store the diffusion model in fp8 – half the memory, a little less exact."),
        ("--fp8_e4m3fn-text-enc", "FP8 text encoder", None, "Store text encoders in fp8 – saves memory."),
        ("--fp16-text-enc", "FP16 text encoder", None, "Store text encoders in fp16."),
        ("--fp16-vae", "FP16 VAE", None, "Less memory; black pictures with some VAEs (SDXL)."),
        ("--bf16-vae", "BF16 VAE", None, "Less memory than fp32 without fp16's black pictures."),
        ("--fp32-vae", "FP32 VAE", None, "The exact VAE – against black pictures. More memory."),
        ("--cpu-vae", "VAE on the CPU", None, "Frees the GPU while decoding; much slower."),
        ("--force-fp16", "Force fp16", None, "Force fp16 everywhere."),
        ("--force-fp32", "Force fp32", None, "Force fp32 everywhere – slow, for cards that make black pictures otherwise."),
        ("--force-channels-last", "Channels last", None, "Another memory layout; a little faster with SDXL-type models on some cards."),
        ("--preview-method", "Preview method", "auto", "Live previews while sampling."),
    ]),
    ("network", "Network and nodes", False, "", [
        ("--listen", "Listen on the network", None, "Let other computers reach this ComfyUI (by default only this PC)."),
        ("--enable-manager", "ComfyUI-Manager", None, "Turns on the Manager that comes with ComfyUI."),
        ("--disable-all-custom-nodes", "No custom nodes", None, "To find out whether a node pack causes a problem. UnstableAI's features that need packs stop working."),
        ("--disable-api-nodes", "No API nodes", None, "Without the nodes that call paid online services."),
    ]),
]
# shown in the small setup window too; the rest only in Launch arguments (and where it is in use)
SETUP_TOO = {f[0] for g in CATALOG if g[0] in ("attention", "vram") for f in g[4]} | {
    "--reserve-vram", "--disable-smart-memory", "--disable-dynamic-vram", "--cache-ram", "--cache-lru", "--cache-none", "--fast", "--bf16-unet", "--fp16-unet",
    "--fp8_e4m3fn-text-enc", "--force-fp16", "--preview-method", "--listen"}
# what a value is: numbers (max: "ram" / "vram" = as much as the PC has), or a choice
AMOUNT = {
    "--cache-ram": {"unit": "GB", "min": 0.5, "max": "ram", "step": 0.5, "second": "for results not in use"},
    "--cache-lru": {"unit": "results", "min": 1, "max": 100, "step": 1},
    "--reserve-vram": {"unit": "GB", "min": 0, "max": "vram", "step": 0.1},
    "--vram-headroom": {"unit": "GB", "min": 0, "max": "vram", "step": 0.1},
    "--async-offload": {"unit": "streams", "min": 1, "max": 8, "step": 1},
    "--preview-method": {"choices": ["auto", "taesd", "latent2rgb", "none"]},
}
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


def exclusive_sets(root):
    """[{flags}] ComfyUI refuses to start with together (argparse's mutually exclusive groups in cli_args.py)."""
    try:
        src = (root / "comfy" / "cli_args.py").read_text(encoding="utf-8", errors="replace")
    except OSError:
        return []
    out = []
    for name in re.findall(r"^(\w+)\s*=\s*parser\.add_mutually_exclusive_group", src, re.M):
        flags = {f for m in re.finditer(rf"^{name}\.add_argument\(\s*((?:[\"']--?[\w-]+[\"']\s*,\s*)+)", src, re.M) for f in re.findall(r"[\"'](--[\w-]+)[\"']", m.group(1))}
        if len(flags) > 1:
            out.append(flags)
    return out


def ram_gb():
    """The PC's memory, or None."""
    try:
        if os.name == "nt":
            import ctypes

            class MS(ctypes.Structure):
                _fields_ = [("n", ctypes.c_ulong), ("load", ctypes.c_ulong)] + [(k, ctypes.c_ulonglong) for k in ("total", "avail", "tp", "ap", "tv", "av", "ae")]
            m = MS()
            m.n = ctypes.sizeof(MS)
            ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m))
            return round(m.total / 2**30)
        return round(os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 2**30)
    except Exception:  # noqa: BLE001
        return None


_ck = {}            # (python, the package's date) -> True / False


def ck_available(py, dirs, running_with=()):
    """Can this ComfyUI use Comfy Kitchen attention here? True / False / None (could not tell). It matters: started with
    --use-ck-attention where it can't be used, ComfyUI closes again at once. Its own Python is asked, as ComfyUI does."""
    if RECOMMENDED in running_with:
        return True
    pk = next((Path(d) / "comfy_kitchen" for d in dirs if (Path(d) / "comfy_kitchen").is_dir()), None)
    if not py or (dirs and pk is None):
        return False if dirs else None
    key = (py, pk.stat().st_mtime if pk else 0)
    if key not in _ck:
        try:
            r = subprocess.run([py, "-s", "-c", "import comfy_kitchen as k; print('CK', bool(k.int8_attention_is_available()))"],
                               capture_output=True, text=True, timeout=60, **_no_window())
        except Exception:  # noqa: BLE001
            return None
        # no such function: an older comfy-kitchen, without it
        _ck[key] = "CK True" in r.stdout
    return _ck[key]


def check_args(root, args):
    """What ComfyUI itself says about these arguments: None = fine, else its message. (Only its argument parser runs.)"""
    try:
        py, _ = launcher._python_for(root)
        r = subprocess.run([py, "-s", "-c", "import comfy.options as o; o.enable_args_parsing(); import comfy.cli_args", *args],
                           cwd=str(root), capture_output=True, text=True, timeout=30, **_no_window())
    except Exception:  # noqa: BLE001
        return None
    if r.returncode != 2:          # 2 = argparse refused them; anything else says nothing about the arguments
        return None
    lines = [ln.strip() for ln in r.stderr.splitlines() if ln.strip()]
    return re.sub(r"^.*?error:\s*", "", lines[-1]) if lines else "ComfyUI does not accept these arguments."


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
                        try:
                            args = launcher.split_args(tail)
                        except ValueError:        # an odd quote in somebody's .bat
                            continue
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
            else:                      # everything up to the next flag, e.g. --cache-ram 8 32
                vals = []
                while i + 1 < len(args) and not args[i + 1].startswith("--"):
                    vals.append(args[i + 1]); i += 1
                v = launcher._join_args(vals) if vals else None
                out[a] = f"{out[a]} {v}" if out.get(a) and v else v
        i += 1
    return out


RECOMMENDED = "--use-ck-attention"      # ticked by itself on a fresh start, unless another attention is in use


def detect(raw_path, url, current_args=None, fresh=False, only_config=False):
    root = find_root(raw_path)
    if root is None:
        return {"ok": False, "error": "No ComfyUI here – pick the folder with main.py, or the portable folder (with python_embeded and ComfyUI inside)."}
    known = supported_flags(root)
    py, pk = packages(root)
    g = gpu(url)

    # the flags it is used with now: a running ComfyUI, then the .bat files, then UnstableAI's config
    sources, current = [], {}
    running_here = False
    if only_config:                # Launch arguments: what is set in UnstableAI, not what is running
        current = _parse(launcher.split_args(current_args or ""))
        sources.append("UnstableAI's config")
    elif launcher.alive(url, timeout=1.0):
        here = launcher.detect_path(url)
        if here and Path(here).resolve() == root.resolve():
            a = launcher.detect_args(url)
            if a is not None:
                current = _parse(launcher.split_args(a)); running_here = True
                sources.append("the running ComfyUI")
    if not running_here and not only_config:
        for name, a in _args_from_bats(root):
            for k, v in _parse(_strip_own(a)).items():
                current.setdefault(k, v)
            sources.append(name)
    if current_args and not only_config:
        for k, v in _parse(launcher.split_args(current_args)).items():
            current.setdefault(k, v)
        sources.append("UnstableAI's config")

    vram, ram = (g or {}).get("vram_gb"), ram_gb()
    ck = ck_available(py, _site_packages(root)[1], current if running_here else ()) if RECOMMENDED in known else None
    sets = exclusive_sets(root) + [{f[0] for f in g_[4] if f[0] != "--disable-xformers"} for g_ in CATALOG if g_[2]]
    missing = {RECOMMENDED: "Not available on this PC: ComfyUI would not start with it" if ck is False else "",
               "--use-sage-attention": "" if pk.get("sageattention") else "The sageattention package is not installed: ComfyUI would not start with it",
               "--use-flash-attention": "" if pk.get("flash_attn") else "The flash-attn package is not installed: ComfyUI would not start with it"} if py else {}
    groups = []
    for gid, title, exclusive, note, flags in CATALOG:
        items = []
        for flag, label, val, help_ in flags:
            if known and flag not in known and flag not in current:
                continue          # this ComfyUI version doesn't have it
            on = flag in current
            if "dynamic vram" in known.get(flag, "").lower() and flag == "--lowvram":        # it changed its meaning
                help_ = "Text encoders run on the CPU. Does nothing while dynamic VRAM is on (the default on current ComfyUI)."
            am = dict(AMOUNT.get(flag) or {})
            if am.get("max") in ("ram", "vram"):
                am["max"] = {"ram": ram, "vram": vram and round(vram)}[am["max"]] or 64
            items.append({"flag": flag, "label": label, "help": help_, "on": on, "suggested": False, "reason": "",
                          "recommended": flag == RECOMMENDED and ck is not False, "preselect": False,
                          "adv": flag not in SETUP_TOO, "missing": missing.get(flag, ""), "amount": am or None,
                          "conflicts": sorted({f for st in sets if flag in st for f in st} - {flag}),
                          "takes_value": val is not None, "value": (current.get(flag) if on and current.get(flag) else val) or ""})
        if not items:
            continue
        by = {i["flag"]: i for i in items}
        any_on = any(i["on"] for i in items)

        def suggest(flag, reason):
            if flag in by and not by[flag]["on"]:
                by[flag]["suggested"] = True; by[flag]["reason"] = reason
        if gid == "attention" and not any(by[f]["on"] for f in by if f != "--disable-xformers"):
            if RECOMMENDED in by and ck is True:       # only where it surely works
                by[RECOMMENDED]["preselect"] = bool(fresh)
            elif pk.get("sageattention"):
                suggest("--use-sage-attention", "SageAttention is installed in ComfyUI's Python")
            elif pk.get("flash_attn"):
                suggest("--use-flash-attention", "flash-attn is installed in ComfyUI's Python")
        if gid == "vram" and not any_on and vram:
            if vram < 6 and "dynamic vram" not in known.get("--lowvram", "").lower():
                suggest("--lowvram", f"your GPU has {vram:g} GB")
        if gid == "memory" and vram and os.name == "nt" and not by.get("--reserve-vram", {}).get("on"):
            if vram <= 16:
                suggest("--reserve-vram", f"{vram:g} GB GPU shared with Windows' desktop")
        groups.append({"id": gid, "title": title, "exclusive": exclusive, "note": note, "flags": items})

    listed = {f["flag"] for gr in groups for f in gr["flags"]}
    other = [{"flag": k, "value": v or "", "help": known.get(k, "")} for k, v in current.items() if k not in listed]
    return {"ok": True, "path": str(root), "python": py, "gpu": g, "ram_gb": ram, "xformers": bool(pk.get("xformers")), "packages": pk, "sources": sources,
            "running": running_here, "groups": groups, "other": other, "known": len(known)}


def args_text(flags):
    """[{flag, value}] -> the comfyui_args string."""
    out = []
    for f in flags:
        out.append(f["flag"])
        if f.get("value") not in (None, ""):
            out += launcher.split_args(str(f["value"]))          # one value, or several: "8 32"
    return launcher._join_args(out)
