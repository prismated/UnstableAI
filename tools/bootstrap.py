"""Prepare the virtual environment for UnstableAI.  Standard library only.

Order of attempts for packages:
  1. pip from the configured index (with retries)
  2. pip from each mirror in config.json -> "pip_mirrors"
  3. curl fallback: tools/fetch_wheels.py downloads the wheels with curl.exe,
     then pip installs them offline from .\\wheels
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
VENV = ROOT / "venv"
WHEELS = ROOT / "wheels"
REQ = ROOT / "requirements.txt"
REQ_OPT = ROOT / "requirements-optional.txt"
STAMP = VENV / ".requirements.sha1"
GET_PIP = "https://bootstrap.pypa.io/get-pip.py"
DEFAULT_MIRRORS = [
    "https://pypi.org/simple",
    "https://mirrors.aliyun.com/pypi/simple/",
    "https://pypi.tuna.tsinghua.edu.cn/simple",
]


def log(msg):
    print(f"[setup] {msg}", flush=True)


def venv_python():
    if os.name == "nt":
        return VENV / "Scripts" / "python.exe"
    return VENV / "bin" / "python"


def run(cmd, **kw):
    return subprocess.run([str(c) for c in cmd], cwd=str(ROOT), **kw).returncode


def download(url, dest):
    """urllib first, curl as the fallback."""
    dest = Path(dest)
    try:
        with urllib.request.urlopen(url, timeout=30) as r, open(dest, "wb") as f:
            shutil.copyfileobj(r, f)
        return True
    except Exception as e:  # noqa: BLE001
        log(f"download failed ({e}); falling back to curl")
    curl = shutil.which("curl")
    if not curl:
        log("curl was not found on PATH")
        return False
    return run([curl, "-L", "--fail", "--retry", "5", "--retry-delay", "2", "-o", dest, url]) == 0


def read_config():
    try:
        return json.loads((ROOT / "config.json").read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return {}


def create_venv():
    py = venv_python()
    if py.exists() and run([py, "-m", "pip", "--version"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) == 0:
        return True
    log(f"creating virtual environment in {VENV}")
    if run([sys.executable, "-m", "venv", VENV]) == 0 and py.exists():
        if run([py, "-m", "pip", "--version"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) == 0:
            return True
    log("venv with bundled pip failed; retrying without pip and fetching get-pip.py")
    shutil.rmtree(VENV, ignore_errors=True)
    if run([sys.executable, "-m", "venv", "--without-pip", VENV]) != 0 or not py.exists():
        return False
    gp = VENV / "get-pip.py"
    if not download(GET_PIP, gp):
        return False
    return run([py, gp]) == 0


def req_hash():
    h = hashlib.sha1()
    for p in (REQ, REQ_OPT):
        if p.exists():
            h.update(p.read_bytes())
    h.update(sys.version.encode())
    h.update(str(read_config().get("ui_mode", "webview")).encode())
    return h.hexdigest()


def pip_install(req_file, extra=()):
    py = venv_python()
    base = [py, "-m", "pip", "install", "--disable-pip-version-check", "--retries", "5", "--timeout", "30", "-r", req_file]
    return run(base + list(extra)) == 0


def install(req_file, mirrors, required=True):
    if pip_install(req_file):
        return True
    for m in mirrors:
        log(f"retrying with index {m}")
        host = m.split("/")[2]
        if pip_install(req_file, ["--index-url", m, "--trusted-host", host]):
            return True
    log("pip could not download the packages; falling back to curl")
    WHEELS.mkdir(exist_ok=True)
    py = venv_python()
    if run([py, ROOT / "tools" / "fetch_wheels.py", req_file, WHEELS]) == 0:
        if pip_install(req_file, ["--no-index", "--find-links", WHEELS]):
            return True
    if required:
        log("all download methods failed. Check your connection / proxy and run again.")
    return False


def main():
    if sys.version_info < (3, 10):
        log(f"Python 3.10+ is required (found {sys.version.split()[0]})")
        return 1
    force = "--reinstall" in sys.argv
    if not create_venv():
        log("could not create the virtual environment")
        return 1
    want = req_hash()
    if not force and STAMP.exists() and STAMP.read_text().strip() == want:
        return 0
    cfg = read_config()
    mirrors = cfg.get("pip_mirrors") or DEFAULT_MIRRORS
    log("installing packages (first start only)")
    if not install(REQ, mirrors):
        return 1
    ui_mode = cfg.get("ui_mode", "webview")
    if REQ_OPT.exists() and (ui_mode == "webview" or "--webview" in sys.argv):
        if not install(REQ_OPT, mirrors, required=False):
            log("pywebview is unavailable - the app will open in a browser window instead")
    STAMP.write_text(want)
    log("environment ready")
    return 0


if __name__ == "__main__":
    sys.exit(main())
