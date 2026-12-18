"""Installing things into ComfyUI, or ComfyUI itself.

- Workflows: official ComfyUI templates saved into ComfyUI's Workflows list with your model files filled in.
- Updating ComfyUI: git pull (or the portable build's updater), then its requirements.txt.

- Node packs: `git clone` when git is on the PC, otherwise the GitHub zip; then their requirements.txt
  with ComfyUI's own Python (pip). ComfyUI loads new packs at its next start.
- A separate ComfyUI for UnstableAI: the official Windows portable build for NVIDIA GPUs (7-Zip archive,
  unpacked with 7-Zip's small stand-alone 7zr.exe), then the basic node packs.

Each runs as a background task: {id, title, state, step, progress (0..1 or None), log[], result, error}."""
import json
import os
import re
import shutil
import subprocess
import threading
import time
import uuid
import zipfile
from pathlib import Path
from urllib.parse import quote

import requests

from . import config, launcher, manager

PORTABLE_URL = os.environ.get("UAI_COMFY_PORTABLE",
                              "https://github.com/comfyanonymous/ComfyUI/releases/latest/download/ComfyUI_windows_portable_nvidia.7z")
SEVENZR_URL = os.environ.get("UAI_7ZR", "https://www.7-zip.org/a/7zr.exe")
GITHUB = os.environ.get("UAI_GITHUB", "https://github.com").rstrip("/")

TASKS = {}


def _new(title):
    t = {"id": uuid.uuid4().hex[:10], "title": title, "state": "running", "step": "", "progress": None,
         "log": [], "result": None, "error": None, "started": time.time()}
    TASKS[t["id"]] = t
    return t


def _log(t, line):
    line = str(line).rstrip()
    if line:
        t["log"].append(line)
        del t["log"][:-200]
        print(f"[install] {line}")


def task(tid):
    t = TASKS.get(tid)
    return dict(t, log=t["log"][-60:]) if t else None


def _run_bg(t, fn):
    def go():
        try:
            t["result"] = fn(t)
            t["state"] = "done"
            t["step"] = "Done"
            t["progress"] = 1.0
        except Exception as e:  # noqa: BLE001
            t["state"], t["error"] = "failed", str(e)
            _log(t, f"Error: {e}")
    threading.Thread(target=go, daemon=True).start()
    return t


def _download(t, url, dest, label):
    dest = Path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".part")
    have = part.stat().st_size if part.exists() else 0
    hdr = dict(manager.UA)
    if have:
        hdr["Range"] = f"bytes={have}-"
    r = requests.get(url, headers=hdr, stream=True, timeout=60, allow_redirects=True)
    if r.status_code == 416:
        r.close()
    else:
        r.raise_for_status()
        if have and r.status_code != 206:
            have = 0
        total = int(r.headers.get("Content-Length") or 0) + have
        done, t0 = have, time.time()
        with open(part, "ab" if have else "wb") as fh:
            for chunk in r.iter_content(chunk_size=1 << 20):
                if t.get("cancel"):
                    raise RuntimeError("cancelled")
                fh.write(chunk)
                done += len(chunk)
                if total:
                    t["progress"] = done / total
                rate = (done - have) / max(0.1, time.time() - t0)
                t["step"] = f"{label}: {done / 2**30:.2f}" + (f" / {total / 2**30:.2f} GB" if total else " GB") + f" · {rate / 2**20:.0f} MB/s"
    os.replace(part, dest)
    return dest


def _run(t, argv, cwd=None):
    _log(t, "> " + " ".join(str(a) for a in argv))
    p = subprocess.Popen([str(a) for a in argv], cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                         encoding="utf-8", errors="replace", **config.NO_WINDOW)
    for line in p.stdout:
        _log(t, line)
    if p.wait():
        raise RuntimeError(f"{Path(str(argv[0])).name} failed (exit code {p.returncode}) – see the log.")


# ---------------------------------------------------------------------------------------------- node packs
def _pack_folder(cn, pack):
    """The pack's folder in custom_nodes, whatever it was named when installed."""
    name = manager.pack_folder_name(pack)
    rx = re.compile(pack.get("match") or re.escape(name.lower()), re.I)
    try:
        for d in cn.iterdir():
            if d.is_dir() and (d.name.lower() == name.lower() or rx.search(d.name)):
                return d
    except OSError:
        pass
    return cn / name


def _ref(pack):
    """The zip to download: the pack's branch (refs/heads/<branch>), else the default branch."""
    return f"refs/heads/{pack['branch']}" if pack.get("branch") else "HEAD"


def _force_remove(func, path, _exc):
    """rmtree on Windows: git's read-only object files."""
    try:
        os.chmod(path, 0o666)
        func(path)
    except OSError:
        pass


def _install_subdir(t, cn, dest, pack):
    """A pack that is one sub-folder of a repository (SnapRef Moss): the repository's zip, that folder copied to
    custom_nodes/<folder> (installing and updating are the same; the pack's own downloads in it stay)."""
    t["step"] = f"Getting {pack['label']}"
    sub = pack["subdir"].strip("/")
    tmp = cn / f".{dest.name}.new"
    shutil.rmtree(tmp, ignore_errors=True)
    git = shutil.which("git")
    if git:                                   # only that folder: a sparse, shallow clone
        try:
            _run(t, [git, "clone", "--depth", "1", "--filter=blob:none", "--sparse", f"{GITHUB}/{pack['repo']}.git", str(tmp)])
            _run(t, [git, "-C", str(tmp), "sparse-checkout", "set", sub])
            if not (tmp / sub).is_dir():
                raise RuntimeError(f"{pack['label']}: {sub} is not in {pack['repo']} any more.")
            shutil.copytree(tmp / sub, dest, dirs_exist_ok=True, ignore=shutil.ignore_patterns("tests", "__pycache__"))
            _log(t, f"{pack['label']} copied to {dest} – ComfyUI loads it at its next start.")
            return
        except RuntimeError as e:
            _log(t, f"git did not work ({e}); downloading the zip instead.")
        finally:
            shutil.rmtree(tmp, ignore_errors=True, onerror=_force_remove)
    z = cn / f".{dest.name}.zip"
    _download(t, f"{GITHUB}/{pack['repo']}/archive/{_ref(pack)}.zip", z, pack["label"])
    try:
        with zipfile.ZipFile(z) as zf:
            top = zf.namelist()[0].split("/")[0]
            want = f"{top}/{pack['subdir'].strip('/')}/"
            members = [m for m in zf.namelist() if m.startswith(want)]
            if not members:
                raise RuntimeError(f"{pack['label']}: {pack['subdir']} is not in {pack['repo']} any more.")
            zf.extractall(tmp, members)
        shutil.copytree(tmp / top / pack["subdir"].strip("/"), dest, dirs_exist_ok=True,
                        ignore=shutil.ignore_patterns("tests", "__pycache__"))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
        z.unlink(missing_ok=True)
    _log(t, f"{pack['label']} copied to {dest} – ComfyUI loads it at its next start.")


def _update_pack(t, cn, dest, pack):
    """Bring an installed pack up to date: git pull for a git checkout, else a fresh download over it."""
    if pack.get("subdir"):
        return _install_subdir(t, cn, dest, pack)
    git = shutil.which("git")
    t["step"] = f"Updating {pack['label']}"
    if (dest / ".git").exists() and git:
        _run(t, [git, "-C", str(dest), "pull", "--ff-only"])
    else:
        z = cn / f"{dest.name}.zip"
        _download(t, f"{GITHUB}/{pack['repo']}/archive/{_ref(pack)}.zip", z, pack["label"])
        tmp = cn / f".{dest.name}.new"
        shutil.rmtree(tmp, ignore_errors=True)
        with zipfile.ZipFile(z) as zf:
            top = zf.namelist()[0].split("/")[0]
            zf.extractall(tmp)
        shutil.copytree(tmp / top, dest, dirs_exist_ok=True)      # over the old files (its own downloads stay)
        shutil.rmtree(tmp, ignore_errors=True)
        z.unlink(missing_ok=True)
    _log(t, f"{pack['label']} updated.")


def _install_local(t, cn, pack):
    """UnstableAI's own pack: copied from its comfy_nodes folder (installing and updating are the same)."""
    src = manager.LOCAL_NODES / pack["local"]
    if not (src / "__init__.py").is_file():
        raise RuntimeError(f"{pack['label']}: {src} is missing from the UnstableAI folder.")
    dest = cn / pack["local"]
    t["step"] = f"Copying {pack['label']}"
    shutil.copytree(src, dest, dirs_exist_ok=True, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    _log(t, f"{pack['label']} {manager.local_pack_version(src)} copied to {dest} – ComfyUI loads it at its next start.")


def _install_pack(t, root, pack, update=False):
    cn = Path(root) / "custom_nodes"
    cn.mkdir(parents=True, exist_ok=True)
    if pack.get("local"):
        return _install_local(t, cn, pack)
    name = manager.pack_folder_name(pack)
    dest = _pack_folder(cn, pack)
    if pack.get("subdir") and not dest.exists():
        _install_subdir(t, cn, dest, pack)
    elif dest.exists():
        if update:
            _update_pack(t, cn, dest, pack)
        else:
            _log(t, f"{dest.name} is already in custom_nodes.")
    else:
        git = shutil.which("git")
        t["step"] = f"Getting {pack['label']}"
        if git:
            _run(t, [git, "clone", "--depth", "1"] + (["-b", pack["branch"]] if pack.get("branch") else [])
                 + [f"{GITHUB}/{pack['repo']}.git", str(dest)])
        else:
            z = cn / f"{name}.zip"
            _download(t, f"{GITHUB}/{pack['repo']}/archive/{_ref(pack)}.zip", z, pack["label"])
            with zipfile.ZipFile(z) as zf:
                top = zf.namelist()[0].split("/")[0]
                zf.extractall(cn)
            os.replace(cn / top, dest)
            z.unlink(missing_ok=True)
    req = dest / "requirements.txt"
    if req.is_file():
        t["step"] = f"Installing {pack['label']}'s Python packages"
        py, embedded = launcher._python_for(Path(root))
        argv = [py] + (["-s"] if embedded else []) + ["-m", "pip", "install", "--disable-pip-version-check", "-r", str(req)]
        _run(t, argv, cwd=str(dest))
    _log(t, f"{pack['label']} installed – ComfyUI loads it at its next start.")


def install_packs(cfg, ids, update=False):
    root = manager.comfy_root(cfg)
    if not root:
        raise RuntimeError("Set the ComfyUI folder first.")
    packs = [p for p in manager.NODE_PACKS if p["id"] in ids]
    t = _new(("Updating" if update else "Installing") + " node packs: " + ", ".join(p["label"] for p in packs))

    def go(t):
        for i, p in enumerate(packs):
            t["progress"] = i / max(1, len(packs))
            _install_pack(t, root, p, update)
        return {"restart": True}
    return _run_bg(t, go)


# ---------------------------------------------------------------------------------------------- ComfyUI itself
def free_gb(path):
    p = Path(path)
    while not p.exists() and p.parent != p:
        p = p.parent
    try:
        return shutil.disk_usage(p).free / 2**30
    except OSError:
        return None


BASIC_PACKS = ("ipadapter", "cnaux", "uainodes")


def _find_comfy(target):
    target = Path(target)
    for p in [target / "ComfyUI_windows_portable" / "ComfyUI", target / "ComfyUI", target]:
        if (p / "main.py").is_file():
            return p
    hits = list(target.glob("*/ComfyUI/main.py")) if target.is_dir() else []
    return hits[0].parent if hits else None


def check_comfy(target, packs=BASIC_PACKS):
    """Is there already a ComfyUI for UnstableAI in `target`, and is it complete?
    -> {found, path, complete, core_ok, missing: [{id, label, part}]}  (part: core / python / pack)"""
    out = {"found": False, "path": "", "complete": False, "core_ok": False, "missing": []}
    comfy = _find_comfy(target) if target else None
    if not comfy:
        return out
    out.update(found=True, path=str(comfy))
    miss = out["missing"]
    for rel, label in (("comfy", "ComfyUI program files"), ("nodes.py", "ComfyUI program files"), ("comfy_extras", "ComfyUI program files")):
        if not (comfy / rel).exists() and not any(m["label"] == label for m in miss):
            miss.append({"id": "core", "label": label, "part": "core"})
    try:
        py, embedded = launcher._python_for(comfy)
    except RuntimeError:
        py, embedded = None, False
    portable = comfy.parent.name.lower().startswith("comfyui_windows_portable") or any(comfy.parent.glob("run_*gpu*.bat"))
    if not py or (portable and not embedded):
        miss.append({"id": "python", "label": "Python (python_embeded)", "part": "core"})
    else:
        site = Path(py).parent / "Lib" / "site-packages" if os.name == "nt" or embedded else None
        if site and site.is_dir():
            for mod in ("torch", "safetensors", "aiohttp"):
                if not (site / mod).is_dir():
                    miss.append({"id": "py." + mod, "label": f"Python package {mod}", "part": "python"})
    cn = comfy / "custom_nodes"
    names = [d.name.lower() for d in cn.iterdir() if d.is_dir()] if cn.is_dir() else []
    for pid in packs:
        pack = next((p for p in manager.NODE_PACKS if p["id"] == pid), None)
        if not pack:
            continue
        folder = manager.pack_folder_name(pack).lower()
        rx = re.compile(pack.get("match") or re.escape(folder), re.I)
        hit = next((n for n in names if n == folder or rx.search(n)), None)
        real = next((d for d in cn.iterdir() if d.name.lower() == hit), None) if hit else None
        if not real or not any(real.glob("*.py")):             # missing, or an empty / broken download
            miss.append({"id": pid, "label": pack["label"], "part": "pack"})
    out["core_ok"] = not any(m["part"] in ("core", "python") for m in miss)
    out["complete"] = not miss
    return out


def install_comfy(target, packs=BASIC_PACKS):
    """ComfyUI portable (NVIDIA) in `target`: kept when it is already there and complete, repaired when
    something basic is missing (missing node packs only: just those; missing program files / Python:
    unpacked again over it – models, outputs and custom nodes stay). Returns {path} of its ComfyUI folder."""
    target = Path(target)
    t = _new(f"Installing ComfyUI into {target}")

    def go(t):
        have = check_comfy(target, packs)
        if have["found"] and have["core_ok"]:
            comfy = Path(have["path"])
            todo = [m["id"] for m in have["missing"] if m["part"] == "pack"]
            if not todo:
                _log(t, f"ComfyUI is already installed in {comfy} with everything basic – nothing to download.")
                return {"path": str(comfy), "reused": True}
            t["title"] = f"Repairing ComfyUI in {comfy}"
            _log(t, f"ComfyUI found in {comfy}; adding what is missing: " + ", ".join(m["label"] for m in have["missing"]))
            for i, pid in enumerate(todo):
                t["progress"] = i / len(todo)
                _install_pack(t, comfy, next(p for p in manager.NODE_PACKS if p["id"] == pid))
            _log(t, f"ComfyUI is ready in {comfy}")
            return {"path": str(comfy), "repaired": True}
        if have["found"]:
            _log(t, f"ComfyUI in {have['path']} is incomplete (" + ", ".join(m["label"] for m in have["missing"])
                 + ") – unpacking it again over the old one (models, outputs and custom nodes stay).")
        if os.name != "nt" and not os.environ.get("UAI_INSTALL_ANY_OS"):
            raise RuntimeError("The ComfyUI portable build is for Windows.")
        target.mkdir(parents=True, exist_ok=True)
        free = free_gb(target)
        if free is not None and free < 12:
            raise RuntimeError(f"Only {free:.0f} GB free on that drive – ComfyUI needs about 12 GB (models come on top).")
        dl = target / "_download"
        seven = dl / "7zr.exe"
        if not seven.exists():
            t["step"] = "Getting 7-Zip (to unpack ComfyUI)"
            _download(t, SEVENZR_URL, seven, "7-Zip")
        arc = dl / "ComfyUI_windows_portable_nvidia.7z"
        if not arc.exists():
            _download(t, PORTABLE_URL, arc, "ComfyUI portable")
        t["step"], t["progress"] = "Unpacking ComfyUI (a few minutes)", None
        _run(t, [seven, "x", "-y", f"-o{target}", arc])
        comfy = next((p for p in [target / "ComfyUI_windows_portable" / "ComfyUI", target / "ComfyUI"]
                      if (p / "main.py").is_file()), None)
        if not comfy:
            hits = list(target.glob("*/ComfyUI/main.py"))
            if not hits:
                raise RuntimeError("Unpacked, but no ComfyUI/main.py found.")
            comfy = hits[0].parent
        for pid in packs:
            pack = next(p for p in manager.NODE_PACKS if p["id"] == pid)
            _install_pack(t, comfy, pack)
        shutil.rmtree(dl, ignore_errors=True)
        left = check_comfy(target, packs)
        if not left["complete"]:
            _log(t, "Still missing: " + ", ".join(m["label"] for m in left["missing"]))
        _log(t, f"ComfyUI is ready in {comfy}")
        return {"path": str(comfy)}
    return _run_bg(t, go)


def switch_gguf_fork(cfg):
    """ComfyUI-GGUF -> molbal's maintained fork (it loads Gemma 4 and Qwen3.5 GGUF text encoders). The installed
    folder is renamed to '<name>.disabled' (ComfyUI skips it; rename it back to undo); ComfyUI needs a restart."""
    root = manager.comfy_root(cfg)
    if not root:
        raise RuntimeError("Set the ComfyUI folder first.")
    pack = {"id": "gguf", "label": "ComfyUI-GGUF (molbal's fork)", "repo": "molbal/ComfyUI-GGUF", "match": r"^comfyui[-_]gguf$"}
    t = _new("Switching ComfyUI-GGUF to molbal's fork")

    def go(t):
        cn = Path(root) / "custom_nodes"
        old = next((d for d in cn.iterdir() if d.is_dir() and d.name.lower().replace("_", "-") == "comfyui-gguf"), None) if cn.is_dir() else None
        if old is not None:
            txt = (old / "loader.py").read_text(encoding="utf-8", errors="replace") if (old / "loader.py").is_file() else ""
            if "gemma4" in txt:
                _log(t, "ComfyUI-GGUF there already loads Gemma 4 – nothing to switch.")
                return {"switched": False}
            bak = cn / (old.name + ".city96.disabled")
            n = 2
            while bak.exists():
                bak = cn / f"{old.name}.city96.{n}.disabled"
                n += 1
            os.replace(old, bak)
            _log(t, f"The old ComfyUI-GGUF is kept as {bak.name} (ComfyUI skips it).")
        _install_pack(t, root, dict(pack, repo="molbal/ComfyUI-GGUF"))
        _log(t, "Restart ComfyUI to load it.")
        return {"switched": True}
    return _run_bg(t, go)


# ---------------------------------------------------------------------------------------------- workflows
def _template(t, w):
    """The newest template from Comfy-Org/workflow_templates, or the bundled copy when GitHub can't be reached."""
    try:
        r = requests.get(f"{manager.TEMPLATES_RAW}/{w['template']}", headers=manager.UA, timeout=20)
        r.raise_for_status()
        wf = r.json()
        if not isinstance(wf, dict) or not wf.get("nodes"):
            raise ValueError("not a workflow")
        _log(t, f"{w['label']}: newest version from GitHub.")
        return wf
    except Exception as e:  # noqa: BLE001
        _log(t, f"{w['label']}: GitHub not reachable ({e}) – using the copy that comes with UnstableAI.")
        return manager.bundled_workflow(w)


def _save_workflow(cfg, t, w, wf):
    """Into the running ComfyUI's user folder through its API (whatever --user-directory it uses), else on disk."""
    data = json.dumps(wf, ensure_ascii=False, indent=2).encode("utf-8")
    path = "workflows/" + w["save"]
    try:
        url = cfg["comfy_url"].rstrip("/") + "/api/userdata/" + quote(path, safe="") + "?overwrite=true&full_info=true"
        r = requests.post(url, data=data, headers={"Content-Type": "application/json"}, timeout=10)
        if r.status_code < 300:
            _log(t, f"Saved in ComfyUI: Workflows › {w['save'][:-5]}")
            return
        _log(t, f"ComfyUI did not take it (HTTP {r.status_code}) – writing the file directly.")
    except Exception:  # noqa: BLE001
        pass
    wd = manager.workflows_dir(cfg)
    if not wd:
        raise RuntimeError("Set the ComfyUI folder first.")
    dest = wd / w["save"]
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(data)
    _log(t, f"Saved: {dest}")


def install_workflows(cfg, ids):
    """Save the chosen workflows into ComfyUI's Workflows list, with your own model files filled in."""
    ws = [w for w in manager.WORKFLOWS if w["id"] in ids]
    if not ws:
        raise RuntimeError("No workflow chosen.")
    t = _new("Installing workflows: " + ", ".join(w["label"] for w in ws))

    def go(t):
        st = manager.status(cfg)
        slots = {s["id"]: s for g in st["groups"] for s in g["slots"]}
        for i, w in enumerate(ws):
            t["progress"], t["step"] = i / len(ws), w["label"]
            wf = _template(t, w)
            mapping = {tf: manager._model_name(slots[sid]["have"]["name"])
                       for tf, sid in w["models"].items() if sid in slots and slots[sid].get("have")}
            for pid in w.get("packs") or []:            # UnstableAI's own nodes travel with the workflow
                pk = next((p for p in manager.NODE_PACKS if p["id"] == pid), None)
                root = manager.comfy_root(cfg)
                if pk and pk.get("local") and root:
                    _install_local(t, Path(root) / "custom_nodes", pk)
            links = {}
            for tf, sid in w["models"].items():
                # not on this PC yet: the slot's default file (the smallest one for MiniMax H3), with its download link
                if tf not in mapping and (w.get("minimal") or w.get("bypass")):
                    name, url = manager.default_file(sid)
                    if name and name != tf:
                        mapping[tf] = name
                        links[tf] = (name, url)
            n = manager.fill_models(wf, mapping)
            manager.fill_links(wf, links)
            used = {sid: mapping.get(tf, tf) for tf, sid in w["models"].items()}
            b = manager.bypass_nodes(wf, w.get("bypass"), used)
            if b:
                _log(t, f"  {b} node(s) bypassed (the one-file model has the LoRA built in).")
            for tf, sid in w["models"].items():
                if tf in links:
                    _log(t, f"  {tf} → {links[tf][0]} (smallest; not on this PC yet – the workflow's \"Get models\" button downloads it)")
                elif sid not in mapping and tf not in mapping:
                    _log(t, f"  {tf} is not on this PC yet – the workflow's \"Get models\" button downloads it.")
                elif mapping.get(tf) != tf:
                    _log(t, f"  {tf} → your {mapping[tf]}")
            if n:
                _log(t, f"  {n} model setting(s) set to your files.")
            _save_workflow(cfg, t, w, wf)
        return {"workflows": True}
    return _run_bg(t, go)


# ---------------------------------------------------------------------------------------------- update ComfyUI
def update_comfy(cfg):
    """Bring ComfyUI itself up to date (new built-in nodes come with it): git pull for a git checkout (a checked-out
    release tag moves to the newest release), the portable build's own updater otherwise; then its requirements.txt
    (the new frontend among them) with ComfyUI's Python. The ComfyUI that UnstableAI started is stopped first and
    started again afterwards; one started some other way has to be closed first (its files are in use)."""
    root = manager.comfy_root(cfg)
    if not root:
        raise RuntimeError("Set the ComfyUI folder first.")
    root = Path(root)
    git = shutil.which("git")
    is_git = (root / ".git").exists()
    upd = root.parent / "update" / "update.py"
    if not (is_git and git) and not upd.is_file():
        if is_git:
            raise RuntimeError("This ComfyUI is a git checkout, but git is not installed – install Git for Windows, or update ComfyUI yourself.")
        raise RuntimeError("This ComfyUI is neither a git checkout nor the portable build (ComfyUI Desktop updates itself: "
                           "use its own update) – update it the way you installed it.")
    ours = launcher.running()
    if not ours and launcher.alive(cfg.get("comfy_url", "")):
        raise RuntimeError("ComfyUI is running and UnstableAI did not start it – close it first (its files are in use), "
                           "then press Update again.")
    t = _new("Updating ComfyUI")

    def go(t):
        old = manager.comfy_version(cfg) if ours else None
        if ours:
            t["step"] = "Stopping ComfyUI"
            launcher.stop(cfg, force=True)
            time.sleep(1.5)
        try:
            t["step"] = "Getting the newest ComfyUI"
            if is_git and git:
                br = subprocess.run([git, "-C", str(root), "rev-parse", "--abbrev-ref", "HEAD"], capture_output=True,
                                    text=True, **config.NO_WINDOW).stdout.strip()
                if br and br != "HEAD":
                    _run(t, [git, "-C", str(root), "pull", "--ff-only"])
                else:                        # on a release tag (as ComfyUI-Manager's "update to stable" leaves it)
                    _run(t, [git, "-C", str(root), "fetch", "--tags", "origin"])
                    tags = subprocess.run([git, "-C", str(root), "tag", "-l", "v*", "--sort=-v:refname"], capture_output=True,
                                          text=True, **config.NO_WINDOW).stdout.split()
                    if not tags:
                        raise RuntimeError("No release tags found.")
                    _log(t, f"On a release tag – moving to the newest release, {tags[0]}.")
                    _run(t, [git, "-C", str(root), "checkout", tags[0]])
            else:
                py, _emb = launcher._python_for(root)
                _run(t, [py, str(upd), str(root) + os.sep], cwd=str(upd.parent))
            req = root / "requirements.txt"
            if req.is_file():
                t["step"] = "Installing ComfyUI's Python packages"
                py, embedded = launcher._python_for(root)
                _run(t, [py] + (["-s"] if embedded else []) + ["-m", "pip", "install", "--disable-pip-version-check", "-r", str(req)],
                     cwd=str(root))
            new = ""
            vf = root / "comfyui_version.py"
            if vf.is_file():
                m = re.search(r"__version__\s*=\s*['\"]([^'\"]+)", vf.read_text(encoding="utf-8", errors="replace"))
                new = m.group(1) if m else ""
            _log(t, f"ComfyUI updated{f' from {old}' if old else ''}{f' to {new}' if new else ''}.")
        finally:
            if ours:
                t["step"] = "Starting ComfyUI again"
                try:
                    launcher.start(cfg)
                    _log(t, "ComfyUI is starting again.")
                except Exception as e:  # noqa: BLE001
                    _log(t, f"Could not start ComfyUI again: {e}")
        return {"updated": True, "restarted": ours, "version": new}
    return _run_bg(t, go)
