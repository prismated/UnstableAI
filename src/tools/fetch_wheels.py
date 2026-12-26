"""curl fallback for pip: resolve requirements against the PyPI JSON API and
download matching wheels with curl (resumable, retried), so pip can then
install them offline:  pip install --no-index --find-links wheels -r requirements.txt

Usage: python fetch_wheels.py requirements.txt wheels_dir
Run with the venv interpreter (uses the 'packaging' copy vendored in pip).
"""
import hashlib
import json
import shutil
import subprocess
import sys
import urllib.request
import zipfile
from pathlib import Path

from pip._vendor.packaging.markers import default_environment
from pip._vendor.packaging.requirements import Requirement
from pip._vendor.packaging.tags import sys_tags
from pip._vendor.packaging.utils import canonicalize_name, parse_wheel_filename
from pip._vendor.packaging.version import InvalidVersion, Version

CURL = shutil.which("curl")
TAGS = {t: i for i, t in enumerate(sys_tags())}
ENV = default_environment()
done = {}


def fetch(url, dest=None):
    """Download with curl; urllib only if curl is missing."""
    if CURL:
        cmd = [CURL, "-L", "--fail", "--silent", "--show-error", "--retry", "5", "--retry-delay", "2", "--retry-all-errors"]
        if dest:
            r = subprocess.run(cmd + ["-C", "-", "-o", str(dest), url])
            if r.returncode != 0:  # resume can fail on some servers; start clean once
                Path(dest).unlink(missing_ok=True)
                r = subprocess.run(cmd + ["-o", str(dest), url])
            return r.returncode == 0
        r = subprocess.run(cmd + [url], capture_output=True)
        return r.stdout if r.returncode == 0 else None
    try:
        with urllib.request.urlopen(url, timeout=60) as resp:
            data = resp.read()
    except Exception:  # noqa: BLE001
        return False if dest else None
    if dest:
        Path(dest).write_bytes(data)
        return True
    return data


def best_wheel(files):
    best = None
    for f in files:
        if f.get("packagetype") != "bdist_wheel" or f.get("yanked"):
            continue
        try:
            _, _, _, tags = parse_wheel_filename(f["filename"])
        except Exception:  # noqa: BLE001
            continue
        ranks = [TAGS[t] for t in tags if t in TAGS]
        if ranks and (best is None or min(ranks) < best[0]):
            best = (min(ranks), f)
    return best[1] if best else None


def resolve(req: Requirement, out: Path):
    name = canonicalize_name(req.name)
    if name in done:
        return True
    raw = fetch(f"https://pypi.org/pypi/{name}/json")
    if not raw:
        print(f"[curl] cannot query PyPI for {name}")
        return False
    meta = json.loads(raw)
    versions = []
    for v in meta.get("releases", {}):
        try:
            pv = Version(v)
        except InvalidVersion:
            continue
        if pv.is_prerelease or not req.specifier.contains(pv, prereleases=False):
            continue
        versions.append(pv)
    for pv in sorted(versions, reverse=True):
        wheel = best_wheel(meta["releases"][str(pv)])
        if not wheel:
            continue
        dest = out / wheel["filename"]
        sha = wheel.get("digests", {}).get("sha256")
        ok = dest.exists() and sha and hashlib.sha256(dest.read_bytes()).hexdigest() == sha
        if not ok:
            print(f"[curl] {wheel['filename']}")
            if not fetch(wheel["url"], dest):
                return False
            if sha and hashlib.sha256(dest.read_bytes()).hexdigest() != sha:
                dest.unlink(missing_ok=True)
                print(f"[curl] checksum mismatch for {wheel['filename']}")
                return False
        done[name] = str(pv)
        return deps(dest, req.extras, out)
    print(f"[curl] no compatible wheel found for {req}")
    return False


def deps(wheel: Path, extras, out: Path):
    with zipfile.ZipFile(wheel) as z:
        mname = next((n for n in z.namelist() if n.endswith(".dist-info/METADATA")), None)
        text = z.read(mname).decode("utf-8", "replace") if mname else ""
    ok = True
    for line in text.splitlines():
        if not line:
            break  # end of headers
        if not line.startswith("Requires-Dist:"):
            continue
        r = Requirement(line.split(":", 1)[1].strip())
        if r.marker:
            envs = [dict(ENV, extra=e) for e in (extras or [""])]
            if not any(r.marker.evaluate(e) for e in envs):
                continue
        ok = resolve(r, out) and ok
    return ok


def main():
    req_file, out = Path(sys.argv[1]), Path(sys.argv[2])
    out.mkdir(parents=True, exist_ok=True)
    ok = True
    for line in req_file.read_text(encoding="utf-8").splitlines():
        line = line.split("#", 1)[0].strip()
        if line:
            ok = resolve(Requirement(line), out) and ok
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
