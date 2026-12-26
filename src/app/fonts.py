"""The fonts installed on this computer, by family name, for the Text tool. Only names leave this module, never paths."""
import os
import shutil
import subprocess
import sys
import threading
from pathlib import Path

_lock = threading.Lock()
_names = None


def _folders():
    if sys.platform == "win32":
        out = [Path(os.environ.get("WINDIR", r"C:\Windows")) / "Fonts"]
        if os.environ.get("LOCALAPPDATA"):
            out.append(Path(os.environ["LOCALAPPDATA"]) / "Microsoft" / "Windows" / "Fonts")
        return out
    if sys.platform == "darwin":
        return [Path("/System/Library/Fonts"), Path("/Library/Fonts"), Path.home() / "Library" / "Fonts"]
    return [Path("/usr/share/fonts"), Path("/usr/local/share/fonts"), Path.home() / ".local/share/fonts", Path.home() / ".fonts"]


def _scan():
    if sys.platform.startswith("linux") and shutil.which("fc-list"):
        try:
            r = subprocess.run(["fc-list", "--format", "%{family[0]}\n"], capture_output=True, text=True, timeout=20)
            found = {n.strip() for n in r.stdout.splitlines() if n.strip()}
            if found:
                return found
        except (OSError, subprocess.SubprocessError):
            pass
    from PIL import ImageFont
    found = set()
    for d in _folders():
        if not d.is_dir():
            continue
        for p in d.rglob("*"):
            ext = p.suffix.lower()
            if ext not in (".ttf", ".otf", ".ttc", ".otc"):
                continue
            for i in range(16 if ext in (".ttc", ".otc") else 1):
                try:
                    found.add(ImageFont.truetype(str(p), 12, index=i).getname()[0])
                except Exception:  # noqa: BLE001 - a broken font file, or the end of a collection
                    break
    return {n.strip() for n in found if n and n.strip()}


def families(refresh=False):
    global _names
    with _lock:
        if _names is None or refresh:
            _names = sorted((n for n in _scan() if not n.startswith((".", "@"))), key=str.casefold)
        return _names
