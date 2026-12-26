"""Dream Machine's llama.cpp engine for GGUF language models (the other engine is ComfyUI with ComfyUI-GGUF).
llama.cpp runs any architecture its build knows - Gemma 4, Qwen3.5, Qwen3-VL ... - and sees pictures through the
model's vision part (mmproj-….gguf next to it). This is Dream's own llama-server: its own port, settings and
lifetime; only the program files are shared with Unstable-chan (mascot_llm/bin, bin-cuda).

The server is started when a Dream run needs it and closed when the run's prompts are written, so its RAM / VRAM is
free again before the pictures are generated. Also here: downloading a GGUF's vision part from Hugging Face."""
import os
import re
import shutil
import subprocess
import threading
import time
import zipfile
from pathlib import Path

import requests

from . import config
from .comfy import ComfyError

PORT = 18091
CTX = 8192
LLM_DIR = config.CFG_DIR / "mascot_llm"
_srv = {"proc": None, "key": None, "fold_system": False, "pid": None}
_lock = threading.RLock()
_inst = {"running": False, "step": "", "done": 0, "total": 0, "error": None}


# ---- llama.cpp itself --------------------------------------------------------------------------------------------
def server_exe(gpu=False):
    name = "llama-server.exe" if os.name == "nt" else "llama-server"
    d = LLM_DIR / ("bin-cuda" if gpu else "bin")
    hits = list(d.rglob(name)) if d.is_dir() else []
    return hits[0] if hits else None


def state():
    return {"cpu": bool(server_exe()), "cuda": bool(server_exe(True)), "install": dict(_inst),
            "running": bool(_srv["proc"] and _srv["proc"].poll() is None)}


def install(cuda=False):
    """Download llama.cpp (the CPU build, and the CUDA build if asked) into mascot_llm/bin(-cuda)."""
    if _inst["running"]:
        return state()
    _inst.update(running=True, error=None, step="Starting", done=0, total=0)
    threading.Thread(target=_install, args=(cuda,), daemon=True).start()
    return state()


def _fetch(url, dest, label, st):
    st.update(step=label, done=0)
    tmp = dest.with_suffix(dest.suffix + ".part")
    with requests.get(url, stream=True, timeout=60, headers={"User-Agent": "UnstableAI"}) as r:
        r.raise_for_status()
        st["total"] = int(r.headers.get("content-length") or st.get("total") or 0)
        with open(tmp, "wb") as f:
            for chunk in r.iter_content(1 << 20):
                f.write(chunk)
                st["done"] += len(chunk)
    tmp.replace(dest)


def _install(cuda):
    from . import mascot           # only its GitHub release lookup
    try:
        if os.name != "nt":
            raise ComfyError("llama.cpp is downloaded for Windows only.")
        LLM_DIR.mkdir(parents=True, exist_ok=True)
        if not server_exe():
            _inst.update(step="Looking up llama.cpp")
            tag, name, url = mascot._find_llama()
            z = LLM_DIR / name
            _fetch(url, z, f"Downloading llama.cpp {tag}", _inst)
            shutil.rmtree(LLM_DIR / "bin", ignore_errors=True)
            with zipfile.ZipFile(z) as zf:
                zf.extractall(LLM_DIR / "bin")
            z.unlink(missing_ok=True)
        if cuda and not server_exe(True):
            _inst.update(step="Looking up llama.cpp (CUDA)")
            tag, files = mascot._find_llama_cuda()
            shutil.rmtree(LLM_DIR / "bin-cuda", ignore_errors=True)
            for name, url in files:
                z = LLM_DIR / name
                _fetch(url, z, f"Downloading {'llama.cpp ' + tag + ' (CUDA)' if name.startswith('llama') else 'the CUDA runtime'}", _inst)
                with zipfile.ZipFile(z) as zf:
                    zf.extractall(LLM_DIR / "bin-cuda")
                z.unlink(missing_ok=True)
            exe = server_exe(True)
            for dll in (LLM_DIR / "bin-cuda").rglob("*.dll"):
                if exe and dll.parent != exe.parent and not (exe.parent / dll.name).exists():
                    shutil.copy2(dll, exe.parent / dll.name)
        _inst.update(step="Ready", error=None)
    except Exception as e:  # noqa: BLE001
        _inst.update(error=str(e), step="Failed")
    finally:
        _inst["running"] = False


# ---- the server ----------------------------------------------------------------------------------------------------
def _keep(pid):
    """Tell Unstable-chan's leftover-server cleanup to leave Dream's server alone."""
    try:
        from . import mascot
        mascot.KEEP_PIDS.discard(_srv.get("pid"))
        if pid:
            mascot.KEEP_PIDS.add(pid)
    except Exception:  # noqa: BLE001
        pass
    _srv["pid"] = pid


def stop(why=""):
    with _lock:
        p = _srv["proc"]
        if p and p.poll() is None:
            try:
                p.terminate()
                p.wait(timeout=10)
            except Exception:  # noqa: BLE001
                try:
                    p.kill()
                except Exception:  # noqa: BLE001
                    pass
        _keep(None)
        _srv.update(proc=None, key=None)


def _free_comfy_vram(comfy_url):
    try:
        requests.post(comfy_url.rstrip("/") + "/free", json={"unload_models": True, "free_memory": True}, timeout=15)
        time.sleep(1.5)
    except Exception:  # noqa: BLE001
        pass


def start(path, mmproj="", gpu=False, comfy_url="", job=None):
    """Make sure Dream's llama-server runs this model (with its vision part). Returns its URL."""
    url = f"http://127.0.0.1:{PORT}"
    key = f"{path}|{mmproj}|{int(bool(gpu))}"
    with _lock:
        p = _srv["proc"]
        if p and p.poll() is None and _srv["key"] == key:
            return url
        stop()
        exe = server_exe(gpu) or (server_exe() if gpu else None)
        if not exe:
            raise ComfyError("The llama.cpp engine isn't installed yet – press \"Install llama.cpp\" under LLM in the "
                             "Dream Machine panel (or choose the ComfyUI engine).")
        on_gpu = gpu and exe == server_exe(True)
        if on_gpu and comfy_url:
            _free_comfy_vram(comfy_url)          # ComfyUI's models go to RAM while the LLM writes (they come back for the picture)
        threads = max(2, (os.cpu_count() or 4) - 2)
        args = [str(exe), "-m", str(path), "--host", "127.0.0.1", "--port", str(PORT), "-c", str(CTX), "-np", "1",
                "-ngl", "99" if on_gpu else "0", "-t", str(threads), "--jinja", "--poll", "0"]
        if mmproj:
            args += ["--mmproj", str(mmproj)]
        logf = LLM_DIR / "dream_server.log"
        if job is not None:
            job.node = f"Loading {Path(path).name}" + (" on the graphics card" if on_gpu else "")
        LLM_DIR.mkdir(parents=True, exist_ok=True)
        with open(logf, "w", encoding="utf-8", errors="replace") as log:
            proc = subprocess.Popen(args, cwd=str(exe.parent), stdout=log, stderr=subprocess.STDOUT,  # noqa: S603
                                    creationflags=(0x08000000 | 0x00004000) if os.name == "nt" else 0)
        try:
            from . import mascot
            mascot._jail(proc, None, 0x00004000)      # ends with UnstableAI, below-normal priority, no CPU cap
        except Exception:  # noqa: BLE001
            pass
        _srv.update(proc=proc, key=key, fold_system=False)
        _keep(proc.pid)
        t0 = time.time()
        while time.time() - t0 < 300:
            if job is not None and job.cancel:
                stop()
                raise ComfyError("Stopped.")
            if proc.poll() is not None:
                break
            try:
                if requests.get(url + "/health", timeout=2).status_code == 200:
                    return url
            except requests.RequestException:
                pass
            time.sleep(0.7)
        txt = logf.read_text(encoding="utf-8", errors="replace") if logf.is_file() else ""
        stop()
        m = re.search(r"unknown model architecture: '([^']+)'", txt)
        if m:
            raise ComfyError(f"The llama.cpp build in mascot_llm is too old for '{m.group(1)}' – update it (Unstable-chan's "
                             "settings › Update llama.cpp, or delete mascot_llm\\bin and press Install llama.cpp).")
        last = [ln.strip() for ln in txt.splitlines() if re.search(r"error|failed|out of memory", ln, re.I)][-2:]
        raise ComfyError(f"llama.cpp couldn't load {Path(path).name}" + (": " + " | ".join(last) if last else f" (see {logf})."))


# Only DRY (repeated stretches of 4+ tokens). No per-token penalties: a tag prompt repeats "," on purpose, and
# penalising it makes the model write ",,," or other comma tokens instead.
ANTI_LOOP = {"dry_multiplier": 0.8, "dry_base": 1.75, "dry_allowed_length": 4, "dry_penalty_last_n": 512}


def chat(url, system, user, image_b64=None, tokens=300, temperature=0.8, seed=0, top_p=0.95, schema=None, top_k=64, min_p=0.05):
    """One answer; thinking switched off; a template without a system role gets the system text in the user turn.
    schema: a JSON answer - grammar-constrained to that JSON schema (plain JSON mode if the build refuses it), and
    without the anti-repetition penalties (keys and quotes repeat in JSON by design)."""
    def msgs(fold):
        content = user if not image_b64 else [{"type": "text", "text": user},
                                              {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + image_b64}}]
        if fold:
            if isinstance(content, str):
                content = system + "\n\n" + content
            else:
                content[0]["text"] = system + "\n\n" + content[0]["text"]
            return [{"role": "user", "content": content}]
        return [{"role": "system", "content": system}, {"role": "user", "content": content}]

    def post(fold, max_tokens):
        body = {"messages": msgs(fold), "max_tokens": max_tokens, "temperature": max(0.0, temperature), "top_p": top_p,
                "seed": int(seed) % (2 ** 31), "top_k": int(top_k), "min_p": float(min_p), "repeat_penalty": 1.0,
                "chat_template_kwargs": {"enable_thinking": False}, "cache_prompt": True}
        if schema is not None:
            body["repeat_penalty"] = 1.0
            if _srv.get("schema_ok", True):
                body["response_format"] = {"type": "json_object", "schema": schema} if schema else {"type": "json_object"}
        elif _srv.get("anti_loop", True):         # small models fall into "moody moody moody" loops
            body.update(ANTI_LOOP)
        return requests.post(url + "/v1/chat/completions", json=body, timeout=900)

    fold = _srv.get("fold_system", False)
    r = post(fold, tokens)
    if not r.ok and schema is not None and _srv.get("schema_ok", True) and r.status_code in (400, 500) and re.search(
            r"schema|response_format|grammar|json", r.text, re.I):
        _srv["schema_ok"] = False                 # an older build: the brief is parsed from free text instead
        r = post(fold, tokens)
    if not r.ok and _srv.get("anti_loop", True) and r.status_code == 400 and re.search(
            r"penalty|dry_|repeat_last_n|field", r.text, re.I):
        _srv["anti_loop"] = False                 # this llama.cpp build refuses one of them: plain sampling from now on
        r = post(fold, tokens)
    if not r.ok and not fold and re.search(r"system|role|alternate|template|jinja", r.text, re.I):
        fold = _srv["fold_system"] = True
        r = post(fold, tokens)
    if not r.ok:
        raise ComfyError(f"llama.cpp error {r.status_code}: {r.text[:300]}")
    m = r.json()["choices"][0]["message"]
    txt = m.get("content") or ""
    if not txt.strip() and m.get("reasoning_content"):      # it thought anyway: room to finish
        r = post(fold, tokens + 900)
        if r.ok:
            txt = r.json()["choices"][0]["message"].get("content") or ""
    return re.sub(r"<think>.*?</think>", "", txt, flags=re.S).strip()


# ---- the vision part (mmproj) for a GGUF that has none: from the model's own Hugging Face repository ---------------
_mm = {"running": False, "step": "", "done": 0, "total": 0, "error": None, "file": "", "for": ""}
HF = "https://huggingface.co"


def _quant_free(stem):
    return re.sub(r"[-_.](i?q\d[\w]*|f16|bf16|f32|fp16|fp8)$", "", stem, flags=re.I)


def find_mmproj(model_path):
    """(repo, file, size) of the vision part for this GGUF: the Hugging Face repository holding this file (or the
    same model in another quantization), and its mmproj (BF16 / F16 first)."""
    name = Path(model_path).name
    base = _quant_free(Path(model_path).stem)
    hdr = {"User-Agent": "UnstableAI"}
    repos = []
    for q in (base, base.replace("-it-", "-"), re.sub(r"-(ultra-)?uncensored|-heretic|-abliterated", "", base, flags=re.I)):
        try:
            r = requests.get(f"{HF}/api/models", params={"search": q, "limit": 30}, headers=hdr, timeout=30)
            repos += [m["id"] for m in r.json() if m.get("id") and m["id"] not in repos]
        except Exception:  # noqa: BLE001
            pass
        if repos:
            break
    repos.sort(key=lambda rid: (not rid.lower().endswith("gguf"), base.lower() not in rid.lower()))
    for rid in repos[:12]:
        try:
            files = requests.get(f"{HF}/api/models/{rid}/tree/main", params={"recursive": "true"}, headers=hdr, timeout=30).json()
        except Exception:  # noqa: BLE001
            continue
        if not isinstance(files, list):
            continue
        paths = {f["path"]: f.get("size") or (f.get("lfs") or {}).get("size") or 0 for f in files if f.get("type") == "file"}
        same = any(p.split("/")[-1] == name for p in paths) or any(_quant_free(Path(p).stem).lower() == base.lower() for p in paths if p.endswith(".gguf"))
        mms = [p for p in paths if p.lower().endswith(".gguf") and "mmproj" in p.lower()]
        if same and mms:
            pick = next((p for pref in ("bf16", "f16", "q8", "f32") for p in mms if pref in p.lower()), mms[0])
            return rid, pick, paths[pick]
    raise ComfyError(f"No vision file (mmproj) found on Hugging Face for {name} – download its mmproj-….gguf from the "
                     "model's page and put it next to the model.")


def mmproj_name(model_path, remote):
    """A name both engines pair with the model: 'mmproj-<model name without quantization>-<precision>.gguf'
    (ComfyUI-GGUF needs the model's name inside it; llama.cpp's pairing looks for shared name parts)."""
    from .ggufmeta import strip_quant
    m = re.search(r"(bf16|f16|f32|q8_0)", remote, re.I)
    return f"mmproj-{strip_quant(Path(model_path).stem)}-{(m.group(1) if m else 'f16').upper()}.gguf"


def get_mmproj(model_path):
    """Download the vision part next to the model (in the background; mmproj_state() follows it)."""
    if _mm["running"]:
        return dict(_mm)
    _mm.update(running=True, step="Looking it up on Hugging Face", done=0, total=0, error=None, file="", **{"for": model_path})
    threading.Thread(target=_get_mmproj, args=(model_path,), daemon=True).start()
    return dict(_mm)


def mmproj_state():
    return dict(_mm)


def _get_mmproj(model_path):
    try:
        rid, f, size = find_mmproj(model_path)
        dest = Path(model_path).parent / mmproj_name(model_path, f.split("/")[-1])   # next to the model (also a link)
        if not dest.is_file():
            _mm.update(total=size)
            _fetch(f"{HF}/{rid}/resolve/main/{f}", dest, f"Downloading {f.split('/')[-1]} from {rid}", _mm)
        _mm.update(step="Ready", file=str(dest))
    except Exception as e:  # noqa: BLE001
        _mm.update(error=str(e), step="Failed")
    finally:
        _mm["running"] = False
