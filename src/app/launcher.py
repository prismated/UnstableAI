"""Find, start and stop a local ComfyUI.

config.json:
  "comfyui_path"          the ComfyUI folder (the one with main.py), the portable folder (with
                          python_embeded and ComfyUI inside), or a .bat / .cmd / .exe (.sh on Linux) that starts it
  "comfyui_args"          extra command-line arguments, e.g. "--lowvram --use-sage-attention"
  "comfyui_autostart"     start it when UnstableAI starts and ComfyUI is not reachable (default on)
  "comfyui_console"       show ComfyUI's own console window (default off: its output goes to
                          logs/comfyui.log and the last line shows on the splash screen)
  "comfyui_keep_running"  leave a ComfyUI that UnstableAI started running after UnstableAI closes
"""
import json
import os
import re
import time
import uuid
import shlex
import subprocess
import sys
import threading
from pathlib import Path
from urllib.parse import urlparse

import requests

from . import config

LOG_PATH = config.ROOT / "logs" / "comfyui.log"
_ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
_lock = threading.Lock()
_proc = None          # the ComfyUI process this UnstableAI started (if any)
_job = None           # Windows job object: ComfyUI ends with UnstableAI unless kept running


def alive(url, timeout=1.5):
    try:
        r = requests.get(url.rstrip("/") + "/system_stats", timeout=timeout)
        return r.status_code == 200
    except Exception:  # noqa: BLE001
        return False


def foreign(url, timeout=2.0):
    """A ComfyUI that answers but runs on another system than this UnstableAI - on Windows: the Linux ComfyUI
    of WSL, whose ports WSL forwards to Windows' 127.0.0.1. Returns its system ("posix" / "nt") or None."""
    try:
        sysos = (requests.get(url.rstrip("/") + "/system_stats", timeout=timeout).json().get("system") or {}).get("os")
    except Exception:  # noqa: BLE001
        return None
    return sysos if sysos and sysos != os.name else None


def detect_path(url, timeout=3.0):
    """Ask a running ComfyUI where it lives: the folder with main.py (from /system_stats argv, or the
    parent of its custom_nodes folder from /internal/folder_paths). None if unknown or not on this PC."""
    base = url.rstrip("/")
    cands = []
    try:
        st = requests.get(base + "/system_stats", timeout=timeout).json().get("system") or {}
        argv = st.get("argv") or []
        if argv and str(argv[0]).lower().endswith("main.py"):
            cands.append(Path(argv[0]).parent)
    except Exception:  # noqa: BLE001
        pass
    try:
        fp = requests.get(base + "/internal/folder_paths", timeout=timeout).json() or {}
        for key in ("custom_nodes", "checkpoints", "loras"):
            v = fp.get(key)
            while isinstance(v, (list, tuple)) and v:
                v = v[0]
            if isinstance(v, str) and v:
                d = Path(v)
                cands.append(d.parent if key == "custom_nodes" else d.parent.parent)
    except Exception:  # noqa: BLE001
        pass
    for c in cands:
        try:
            if c.is_absolute() and (c / "main.py").is_file():
                return str(c)
        except OSError:
            continue
    return None


# flags UnstableAI sets itself when it starts ComfyUI (value = how many values follow the flag)
_OWN_FLAGS = {"--port": 1, "--disable-auto-launch": 0, "--auto-launch": 0, "--windows-standalone-build": 0}


def _join_args(args):
    if os.name == "nt":
        return subprocess.list2cmdline(args)
    return " ".join(shlex.quote(a) for a in args)


def split_args(text):
    """config "comfyui_args" -> list (quotes around paths with spaces are removed)."""
    out = []
    for t in shlex.split(text or "", posix=os.name != "nt"):
        if len(t) >= 2 and t[0] == t[-1] == '"':
            t = t[1:-1]
        out.append(t)
    return out


def detect_args(url, timeout=3.0):
    """The launch arguments of a running ComfyUI (from /system_stats argv), without main.py and the
    flags UnstableAI adds itself. None if ComfyUI does not report them."""
    try:
        st = requests.get(url.rstrip("/") + "/system_stats", timeout=timeout).json().get("system") or {}
    except Exception:  # noqa: BLE001
        return None
    argv = st.get("argv")
    if not isinstance(argv, list):
        return None
    argv = [str(a) for a in argv]
    if argv and argv[0].lower().endswith(".py"):
        argv = argv[1:]
    keep, i = [], 0
    while i < len(argv):
        a = argv[i]
        flag = a.split("=", 1)[0]
        if flag in _OWN_FLAGS:
            i += 1 + (_OWN_FLAGS[flag] if "=" not in a else 0)
            continue
        keep.append(a)
        i += 1
    return _join_args(keep)


def remember_path(url):
    """When ComfyUI is reachable: store its folder ("comfyui_path") and its launch arguments
    ("comfyui_args") in config.json, so UnstableAI can start it the same way next time.
    A path you set yourself (that still exists) is never replaced; arguments are refreshed only while
    they are the ones detected last time ("comfyui_args_detected"), so your own edits stay."""
    cfg = config.load()
    changed = False
    cur = config.comfy_path(cfg)
    if not (cur and Path(os.path.expandvars(os.path.expanduser(cur))).exists()):
        found = detect_path(url)
        if found and found != cur:
            cfg["comfyui_path"] = cur = found
            changed = True
            print(f"[ComfyUI] found at {found} - saved as comfyui_path in config.json")
    args = None if cfg.get("comfyui_args_detected") == "(chosen in setup)" else detect_args(url)      # chosen by you: not touched
    now = (cfg.get("comfyui_args") or "").strip()
    if args is not None and now in ("", (cfg.get("comfyui_args_detected") or "").strip()) and args != now:
        cfg["comfyui_args"] = cfg["comfyui_args_detected"] = args
        changed = True
        print(f"[ComfyUI] launch arguments: {args or '(none)'} - saved as comfyui_args in config.json")
    elif args is not None and not now and not cfg.get("comfyui_args_detected"):
        cfg["comfyui_args_detected"] = args or " "
        changed = True
    if changed:
        config.save(cfg)
    return cur or None


def _port(url):
    try:
        return urlparse(url).port or 8188
    except Exception:  # noqa: BLE001
        return 8188


def _python_for(root):
    """The Python that has ComfyUI's packages: its venv, the portable build's embedded one, or PATH."""
    win = os.name == "nt"
    cands = []
    for v in ("venv", ".venv", "env"):
        cands.append(root / v / ("Scripts/python.exe" if win else "bin/python"))
    cands += [root.parent / "python_embeded" / "python.exe", root.parent / "python_embedded" / "python.exe",
              root / "python_embeded" / "python.exe"]
    for c in cands:
        if c.is_file():
            return str(c), "embeded" in str(c) or "embedded" in str(c)
    for name in (["python"] if win else ["python3", "python"]):
        from shutil import which
        p = which(name)
        if p and "WindowsApps" not in p:
            return p, False
    raise RuntimeError(f"No Python found for ComfyUI in {root} (looked for venv, .venv and python_embeded).")


def _extra_paths_args(cfg):
    """Models from another ComfyUI / your own folders (File › Model Manager › Folders)."""
    if not (cfg.get("extra_model_roots") or cfg.get("extra_model_dirs")):
        return []
    try:
        from . import manager
        f = manager.write_extra_yaml(cfg)
    except Exception as e:  # noqa: BLE001
        print(f"[ComfyUI] extra model folders skipped ({e})")
        return []
    return ["--extra-model-paths-config", str(f)] if f else []


def command(cfg):
    """-> (argv, cwd, description) for starting ComfyUI as configured."""
    raw = config.comfy_path(cfg)
    if not raw:
        raise RuntimeError("No ComfyUI folder set (Preferences › ComfyUI, or \"comfyui_path\" in config.json).")
    p = Path(os.path.expandvars(os.path.expanduser(raw)))
    extra = split_args(cfg.get("comfyui_args")) + _extra_paths_args(cfg)
    port = _port(cfg.get("comfy_url", ""))
    if p.is_file():
        ext = p.suffix.lower()
        if ext in (".bat", ".cmd"):
            return ["cmd", "/c", str(p)] + extra, str(p.parent), p.name
        if ext == ".sh":                                    # Linux: a start script
            return ["bash", str(p)] + extra, str(p.parent), p.name
        if ext == ".py":
            py, emb = _python_for(p.parent)
            return [py, "-s", str(p), "--port", str(port), "--disable-auto-launch"] + extra, str(p.parent), p.name
        return [str(p)] + extra, str(p.parent), p.name
    if not p.is_dir():
        raise RuntimeError(f"ComfyUI path not found: {p}")
    root = p if (p / "main.py").is_file() else p / "ComfyUI" if (p / "ComfyUI" / "main.py").is_file() else None
    if root is None:
        raise RuntimeError(f"No ComfyUI main.py in {p} or {p / 'ComfyUI'}.")
    py, embedded = _python_for(root)
    argv = [py, "-s", str(root / "main.py"), "--port", str(port), "--disable-auto-launch"]
    if embedded:                      # what the portable build's run_*.bat passes
        argv.append("--windows-standalone-build")
    return argv + extra, str(root), f"{root} ({Path(py).name})"


def _kill_with_us(proc):
    """Windows: put ComfyUI in a job object that is closed (and its processes ended) when UnstableAI exits."""
    global _job
    if os.name != "nt":
        return
    try:
        import ctypes
        from ctypes import wintypes as W

        class IO_COUNTERS(ctypes.Structure):
            _fields_ = [(n, ctypes.c_ulonglong) for n in ("r", "w", "o", "rb", "wb", "ob")]

        class BASIC(ctypes.Structure):
            _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                        ("LimitFlags", W.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                        ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", W.DWORD),
                        ("Affinity", ctypes.c_size_t), ("PriorityClass", W.DWORD), ("SchedulingClass", W.DWORD)]

        class EXTENDED(ctypes.Structure):
            _fields_ = [("Basic", BASIC), ("Io", IO_COUNTERS), ("ProcessMemoryLimit", ctypes.c_size_t),
                        ("JobMemoryLimit", ctypes.c_size_t), ("PeakProcessMemoryUsed", ctypes.c_size_t),
                        ("PeakJobMemoryUsed", ctypes.c_size_t)]

        k = ctypes.WinDLL("kernel32", use_last_error=True)
        k.CreateJobObjectW.restype = W.HANDLE
        k.CreateJobObjectW.argtypes = [ctypes.c_void_p, W.LPCWSTR]
        k.SetInformationJobObject.argtypes = [W.HANDLE, ctypes.c_int, ctypes.c_void_p, W.DWORD]
        k.AssignProcessToJobObject.argtypes = [W.HANDLE, W.HANDLE]
        job = k.CreateJobObjectW(None, None)
        info = EXTENDED()
        info.Basic.LimitFlags = 0x2000              # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        k.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info))
        if k.AssignProcessToJobObject(job, W.HANDLE(int(proc._handle))):
            _job = job                               # keep the handle open for our lifetime
    except Exception as e:  # noqa: BLE001
        print(f"[ComfyUI] could not tie ComfyUI to this window ({e}); it is stopped on a normal exit")


def sync_local_packs(cfg):
    """UnstableAI's own node pack, when it is installed in ComfyUI but older than the one UnstableAI ships:
    refreshed before ComfyUI starts (a file copy), so a fix in UnstableAI reaches ComfyUI by itself."""
    try:
        import shutil
        from . import manager
        root = manager.comfy_root(cfg)
        if not root:
            return
        for p in manager.NODE_PACKS:
            if not p.get("local"):
                continue
            src, dest = manager.LOCAL_NODES / p["local"], root / "custom_nodes" / p["local"]
            ship = manager.local_pack_version(src)
            if dest.is_dir() and ship and manager.local_pack_version(dest) != ship:
                shutil.copytree(src, dest, dirs_exist_ok=True, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
                print(f"[ComfyUI] {p['label']} updated to {ship}")
    except Exception as e:  # noqa: BLE001
        print(f"[ComfyUI] could not update UnstableAI's node pack: {e}")


def start(cfg):
    """Start ComfyUI (once). Returns the process; raises RuntimeError with a readable message."""
    global _proc
    with _lock:
        if _proc and _proc.poll() is None:
            return _proc
        sync_local_packs(cfg)
        argv, cwd, what = command(cfg)
        env = dict(os.environ, PYTHONUNBUFFERED="1", PYTHONIOENCODING="utf-8",
                   # its output goes through a pipe: ask the libraries that check for a terminal to keep their colours
                   FORCE_COLOR="1", PY_COLORS="1", CLICOLOR_FORCE="1", TERM=os.environ.get("TERM", "xterm-256color"))
        # ComfyUI has its own Python: don't hand it UnstableAI's virtual environment
        for k in ("VIRTUAL_ENV", "__PYVENV_LAUNCHER__", "PYTHONHOME", "PYTHONPATH", "PYTHONSTARTUP", "UAI_CHILD"):
            env.pop(k, None)
        kw = {"cwd": cwd, "env": env}
        console = bool(cfg.get("comfyui_console"))
        if os.name == "nt":
            kw["creationflags"] = 0x00000010 if console else 0x08000000 | 0x00000200   # NEW_CONSOLE / NO_WINDOW+NEW_GROUP
        else:
            kw["start_new_session"] = True
        keep = bool(cfg.get("comfyui_keep_running"))
        if not console and not keep:
            # its output comes to us: shown in UnstableAI's console as it is (colours, progress bars) and
            # written to logs/comfyui.log without the colour codes
            kw.update(stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, bufsize=0)
        elif not console:
            # it outlives UnstableAI: a pipe would break when we close, so it writes to the log file itself
            # and the console follows that file
            LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
            log = open(LOG_PATH, "wb")              # noqa: SIM115  (handed to the child)
            kw.update(stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
        print(f"[ComfyUI] starting {what}: {' '.join(argv)}")
        try:
            _proc = subprocess.Popen(argv, **kw)    # noqa: S603
        except OSError as e:
            raise RuntimeError(f"Could not start ComfyUI: {e}") from e
        show = bool(cfg.get("comfyui_output_in_console", True))
        if not console and not keep:
            _start_pump(_proc, show)
        elif not console and show:
            threading.Thread(target=_follow_file, args=(_proc,), name="comfyui-console", daemon=True).start()
        if not cfg.get("comfyui_keep_running"):
            _kill_with_us(_proc)
        return _proc


def running():
    return _proc is not None and _proc.poll() is None


def restart(cfg):
    """Restart the ComfyUI that UnstableAI started (new node packs load at start)."""
    global _proc
    if not running():
        raise RuntimeError("UnstableAI did not start this ComfyUI – restart it yourself.")
    p = _proc
    try:
        if os.name == "nt":
            subprocess.run(["taskkill", "/PID", str(p.pid), "/T", "/F"], capture_output=True, timeout=15)  # noqa: S603,S607
        else:
            os.killpg(p.pid, 15)
        p.wait(timeout=15)
    except Exception:  # noqa: BLE001
        pass
    _proc = None
    return start(cfg)


def exit_code():
    return None if _proc is None else _proc.poll()


def last_line(max_len=110):
    """The newest line ComfyUI printed (progress bars use \\r), for the splash screen."""
    try:
        with open(LOG_PATH, "rb") as f:
            f.seek(0, 2)
            n = f.tell()
            f.seek(max(0, n - 4096))
            text = f.read().decode("utf-8", "replace")
    except OSError:
        return ""
    lines = [ln.strip() for ln in re.split(r"[\r\n]+", _ANSI.sub("", text)) if ln.strip()]
    if not lines:
        return ""
    s = lines[-1]
    return s if len(s) <= max_len else s[:max_len - 1] + "…"


# ---------------------------------------------------------------------- ComfyUI output in our console
def _out(text):
    try:
        sys.stdout.write(text)
        sys.stdout.flush()
    except Exception:  # noqa: BLE001  (no console, or characters the console cannot show)
        try:
            sys.stdout.write(text.encode("ascii", "replace").decode("ascii"))
            sys.stdout.flush()
        except Exception:  # noqa: BLE001
            pass


_vt_done = []


def _enable_vt():
    """Let the Windows console show ANSI colours (Windows 10+; Windows Terminal does it anyway)."""
    if _vt_done or os.name != "nt":
        return
    _vt_done.append(1)
    try:
        import ctypes
        k = ctypes.windll.kernel32
        h = k.GetStdHandle(-11)
        mode = ctypes.c_uint32()
        if k.GetConsoleMode(h, ctypes.byref(mode)):
            k.SetConsoleMode(h, mode.value | 0x0004 | 0x0001)   # VIRTUAL_TERMINAL_PROCESSING | PROCESSED_OUTPUT
    except Exception:  # noqa: BLE001
        pass


def _follow_file(proc):
    """Console view of a ComfyUI that writes its own log file (kept running after UnstableAI closes)."""
    _enable_vt()
    _out("\n----- ComfyUI output -----\n")
    pos = 0
    while proc.poll() is None:
        try:
            with open(LOG_PATH, "rb") as f:
                f.seek(0, 2)
                if f.tell() < pos:          # the file was started over
                    pos = 0
                f.seek(pos)
                chunk = f.read()
                pos = f.tell()
        except OSError:
            chunk = b""
        if chunk:
            _out(chunk.decode("utf-8", "replace"))
        time.sleep(0.2)


def _start_pump(proc, show):
    """Read ComfyUI's output as it comes. The log file is written at once; the console gets it through a
    queue on its own thread, so a paused console (text selected in it) can never stall ComfyUI."""
    import codecs
    import queue
    LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    q = queue.Queue(maxsize=5000)

    def reader():
        dec = codecs.getincrementaldecoder("utf-8")("replace")
        with open(LOG_PATH, "w", encoding="utf-8", errors="replace", newline="") as log:
            if show:
                q.put("\n----- ComfyUI output -----\n")
            while True:
                try:
                    chunk = proc.stdout.read(65536)       # unbuffered pipe: returns whatever is there
                except (OSError, ValueError):
                    break
                if not chunk:
                    break
                text = dec.decode(chunk)
                log.write(_ANSI.sub("", text))
                log.flush()
                if show:
                    try:
                        q.put_nowait(text)
                    except queue.Full:            # console paused for ages: drop, the log has it all
                        pass
        if show:
            q.put(None)

    def writer():
        _enable_vt()
        while True:
            text = q.get()
            if text is None:
                break
            _out(text)
    threading.Thread(target=reader, name="comfyui-reader", daemon=True).start()
    if show:
        threading.Thread(target=writer, name="comfyui-console", daemon=True).start()


def _follow_api(url, stop_evt):
    """ComfyUI running on its own: its live log feed (the one ComfyUI's own terminal panel uses)."""
    first = True
    while not stop_evt.is_set():
        if running() or not alive(url, timeout=1.0):
            time.sleep(3)
            continue
        ws = None
        try:
            import websocket
            cid = "uai-console-" + uuid.uuid4().hex[:8]
            ws = websocket.create_connection(url.replace("http", "ws", 1).rstrip("/") + f"/ws?clientId={cid}", timeout=5)
            if first:          # the last lines it printed before UnstableAI connected
                try:
                    ents = (requests.get(url.rstrip("/") + "/internal/logs/raw", timeout=3).json() or {}).get("entries") or []
                    _out("\n----- ComfyUI output (recent) -----\n" + "".join(e.get("m", "") for e in ents[-40:]))
                except Exception:  # noqa: BLE001
                    _out("\n----- ComfyUI output -----\n")
                first = False
            requests.patch(url.rstrip("/") + "/internal/logs/subscribe", json={"clientId": cid, "enabled": True}, timeout=3)
            ws.settimeout(1.0)
            while not stop_evt.is_set():
                try:
                    msg = ws.recv()
                except Exception as e:  # noqa: BLE001
                    if e.__class__.__name__ == "WebSocketTimeoutException":
                        continue
                    break
                if isinstance(msg, str) and '"logs"' in msg[:40]:
                    try:
                        d = json.loads(msg).get("data") or {}
                        _out("".join(e.get("m", "") for e in d.get("entries") or []))
                    except ValueError:
                        pass
        except Exception:  # noqa: BLE001  (older ComfyUI without the log feed, or it went away)
            time.sleep(5)
        finally:
            if ws is not None:
                try:
                    ws.close()
                except Exception:  # noqa: BLE001
                    pass
        time.sleep(2)


_mirror = {}


def mirror_output(cfg):
    """Show ComfyUI's console output in UnstableAI's own console ("comfyui_output_in_console")."""
    if not cfg.get("comfyui_output_in_console", True) or _mirror.get("thread"):
        return
    stop_evt = threading.Event()
    _mirror["stop"] = stop_evt

    def work():
        # a ComfyUI started by UnstableAI shows its output through its pipe (see start); this only follows
        # a ComfyUI that runs on its own, through its live log feed
        _enable_vt()
        _follow_api(cfg.get("comfy_url", "http://127.0.0.1:8188"), stop_evt)
    _mirror["thread"] = threading.Thread(target=work, name="comfyui-output", daemon=True)
    _mirror["thread"].start()


def stop(cfg, force=False):
    """Called when UnstableAI exits: end the ComfyUI it started, unless it should keep running
    (force: always – a restart of UnstableAI restarts its ComfyUI too)."""
    global _proc
    if _proc is None or _proc.poll() is not None or (cfg.get("comfyui_keep_running") and not force):
        return
    print("[ComfyUI] stopping the ComfyUI started by UnstableAI")
    try:
        if os.name == "nt":
            subprocess.run(["taskkill", "/PID", str(_proc.pid), "/T", "/F"], capture_output=True, timeout=15)  # noqa: S603,S607
        else:
            os.killpg(_proc.pid, 15)
        _proc.wait(timeout=10)
    except Exception:  # noqa: BLE001
        try:
            _proc.kill()
        except Exception:  # noqa: BLE001
            pass
    _proc = None


if __name__ == "__main__":       # python -m app.launcher : show what would be started
    c = config.load()
    print(command(c))
    sys.exit(0)
