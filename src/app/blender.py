"""3D View › Blender: the splat as a plain .blend (no add-ons), edited in Blender and read back when it is saved.

Blender itself writes and reads the file, run in the background with app/data/blender_splat.py
(blender -b --factory-startup --python blender_splat.py -- args.json)."""
import glob
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

from . import config

SCRIPT = Path(__file__).resolve().parent / "data" / "blender_splat.py"


def find(cfg):
    """blender.exe: the configured one, else on PATH, else the usual install places (newest version first)."""
    p = (cfg.get("blender_path") or os.environ.get("UAI_BLENDER") or "").strip().strip('"')
    if p and Path(p).is_file():
        return p
    w = shutil.which("blender")
    if w:
        return w
    cands = []
    if os.name == "nt":
        for base in (os.environ.get("ProgramFiles", r"C:\Program Files"), os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"),
                     os.environ.get("LOCALAPPDATA", "")):
            if base:
                cands += glob.glob(os.path.join(base, "Blender Foundation", "Blender*", "blender.exe"))
                cands += glob.glob(os.path.join(base, "Steam", "steamapps", "common", "Blender", "blender.exe"))
                cands += glob.glob(os.path.join(base, "Programs", "Blender Foundation", "Blender*", "blender.exe"))
    elif os.uname().sysname == "Darwin":
        cands += glob.glob("/Applications/Blender*.app/Contents/MacOS/Blender")
    else:
        cands += glob.glob("/usr/bin/blender") + glob.glob("/snap/bin/blender") + glob.glob(os.path.expanduser("~/blender*/blender"))

    def ver(c):
        import re
        m = re.search(r"(\d+)\.(\d+)", c)
        return (int(m.group(1)), int(m.group(2))) if m else (0, 0)
    cands = [c for c in cands if Path(c).is_file()]
    return max(cands, key=ver) if cands else ""


def _run(cfg, args, timeout=600):
    exe = find(cfg)
    if not exe:
        raise RuntimeError("Blender was not found. Install Blender (blender.org) or set its blender.exe in 3D View › Blender.")
    with tempfile.TemporaryDirectory(prefix="uai_blender_") as d:
        a, r = Path(d) / "args.json", Path(d) / "result.json"
        args = dict(args, result=str(r))
        a.write_text(json.dumps(args), encoding="utf-8")
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        p = subprocess.run([exe, "-b", "--factory-startup", "--python", str(SCRIPT), "--", str(a)],
                           capture_output=True, text=True, timeout=timeout, creationflags=flags)
        if not r.is_file():
            tail = "\n".join((p.stderr or p.stdout or "").strip().splitlines()[-6:])
            raise RuntimeError(f"Blender stopped without an answer (exit {p.returncode}). {tail}")
        res = json.loads(r.read_text(encoding="utf-8"))
    if not res.get("ok"):
        raise RuntimeError("Blender: " + (res.get("error") or "failed"))
    return res


def in_outputs(cfg, path):
    root = config.output_dir(cfg).resolve()
    f = Path(path).resolve()
    f.relative_to(root)                     # ValueError outside the outputs folder
    return f


def export(cfg, b):
    """The tab's splat as a .blend next to it (<splat>.blend; an existing one is replaced)."""
    splat = in_outputs(cfg, b["splat"])
    out = splat.with_suffix(".blend")
    res = _run(cfg, {"mode": "export", "splat": str(splat), "flip": bool(b.get("flip")), "center": b["center"],
                     "xf": b.get("xf") or {}, "cam": b["cam"], "fov": float(b.get("fov", 35)), "size": b.get("size") or [1024, 1024],
                     "out": str(out)})
    return {"blend": str(out), "mtime": out.stat().st_mtime, "n": res.get("n")}


def import_(cfg, b):
    """Read the (saved) .blend back: a new .ksplat with the points left in it, the object's pose, the camera."""
    blend = in_outputs(cfg, b["blend"])
    if not blend.is_file():
        raise RuntimeError(f"{blend} is gone (moved or deleted).")
    mtime = blend.stat().st_mtime
    out = blend.with_name(blend.stem + "_blender.ksplat")
    res = _run(cfg, {"mode": "import", "blend": str(blend), "out": str(out), "flip": bool(b.get("flip")), "center": b.get("center")})
    res.update(file=str(out), mtime=mtime)
    return res


def open_gui(cfg, path):
    exe = find(cfg)
    if not exe:
        raise RuntimeError("Blender was not found.")
    f = in_outputs(cfg, path)
    subprocess.Popen([exe, str(f)], creationflags=getattr(subprocess, "DETACHED_PROCESS", 0) if os.name == "nt" else 0)
    return {"ok": True}
