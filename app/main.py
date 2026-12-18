"""Entry point:  venv\\Scripts\\python -m app.main [--browser|--webview|--app|--no-ui] [--port N]"""
import argparse
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
import webbrowser

import uvicorn

from . import config, launcher, win32
from .server import create_app
from .splash import Splash


def free_port(host, port):
    for p in ([port] if port else []) + [0]:
        with socket.socket() as s:
            if os.name != "nt":      # ignore sockets lingering after a restart (TIME_WAIT); Windows semantics differ
                s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                s.bind((host, p))
                return s.getsockname()[1]
            except OSError:
                continue
    return 0


def find_chromium():
    cands = []
    for env in ("PROGRAMFILES(X86)", "PROGRAMFILES", "LOCALAPPDATA"):
        base = os.environ.get(env)
        if base:
            cands += [os.path.join(base, "Microsoft", "Edge", "Application", "msedge.exe"),
                      os.path.join(base, "Google", "Chrome", "Application", "chrome.exe"),
                      os.path.join(base, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")]
    for c in cands:
        if os.path.isfile(c):
            return c
    for name in ("msedge", "google-chrome", "chromium", "chromium-browser", "chrome"):
        p = shutil.which(name)
        if p:
            return p
    return None


def open_browser(url, cfg):
    path = (cfg.get("browser_path") or "").strip()
    if path and os.path.isfile(path):
        subprocess.Popen([path, url])
    else:
        webbrowser.open(url)


def open_app_window(url, cfg):
    exe = find_chromium()
    if not exe:
        return False
    w = cfg.get("window", {})
    extra = ["--start-maximized"] if cfg.get("start_maximized", True) else []
    subprocess.Popen([exe, f"--app={url}", f"--window-size={w.get('width', 1600)},{w.get('height', 1000)}"] + extra)
    return True


WORKSPACES = {}      # id -> WindowApi of each open "Additional Workspace" window
MAIN_API = None      # WindowApi of the main window
_WS_CTX = {}         # url, frameless - set when the main window is created


def _webview_start(webview):
    """webview.start with this platform's settings. Linux: Qt WebEngine (Chromium, like WebView2 on Windows;
    "webview_gui" in config.json can pick "gtk" or "auto" instead) and the app icon on the window."""
    kw = dict(private_mode=False, storage_path=str(config.CFG_DIR / "webview" if config.FROZEN else config.ROOT / "webview_data"))
    if os.name != "nt":
        gui = str(config.load().get("webview_gui") or "qt").lower()
        if gui != "auto":
            kw["gui"] = gui
        icon = next((p for p in (config.RES / "web" / "img" / "uai_icon.png", config.RES / "web" / "img" / "uai_icon.ico")
                     if p.is_file()), None)
        if icon:
            kw["icon"] = str(icon)
        if hasattr(os, "geteuid") and os.geteuid() == 0:     # Chromium refuses its sandbox as root
            os.environ["QTWEBENGINE_CHROMIUM_FLAGS"] = (os.environ.get("QTWEBENGINE_CHROMIUM_FLAGS", "") + " --no-sandbox").strip()
    try:
        webview.start(**kw)
    except TypeError:                                    # older pywebview: no icon argument
        kw.pop("icon", None)
        webview.start(**kw)


def _qt_check():
    """Linux: can Qt open a window here? (Qt ends the whole process when it can't - missing libxcb-cursor0,
    no display - so it is tried in a helper process first.) Returns None when it can, else the reason."""
    if os.name == "nt" or str(config.load().get("webview_gui") or "qt").lower() != "qt":
        return None
    if not (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")):
        return "no graphical display (DISPLAY / WAYLAND_DISPLAY not set)"
    code = ("import sys\nfrom PyQt6.QtWidgets import QApplication\nfrom PyQt6 import QtWebEngineWidgets\n"
            "a=QApplication(sys.argv[:1])\nprint('qt-ok')")
    try:
        r = subprocess.run(config.python_code_command(code), capture_output=True, text=True, timeout=30)  # noqa: S603
    except Exception as e:  # noqa: BLE001
        return str(e)
    if "qt-ok" in r.stdout:
        return None
    lines = [x for x in (r.stderr or "").splitlines() if x.strip()]
    hint = next((x for x in lines if "needed" in x or "Error" in x or "error" in x), lines[-1] if lines else "Qt failed")
    if "xcb-cursor" in (r.stderr or ""):
        hint += "  ->  sudo apt install libxcb-cursor0  (Fedora: sudo dnf install xcb-util-cursor)"
    return hint.strip()


def _frameless(cfg):
    """Our own title bar and window buttons (a frameless window) - on Linux too, where the window manager moves
    and resizes it for us (app/qtwin.py). "frameless": false in config.json: the desktop's own title bar."""
    return bool(cfg.get("frameless", True))


def _native_drag(win):
    """Linux / Qt: the title bar and edges hand the drag to the window manager (works on Wayland as well)."""
    if os.name == "nt" or win is None:
        return False
    try:
        from . import qtwin
        return qtwin.available(win)
    except Exception:  # noqa: BLE001
        return False


class WindowApi:
    """Window controls for the frameless stand-alone window (called from the page as window.pywebview.api.*).
    The window is kept in a private attribute: pywebview exposes public attributes to JavaScript.
    kind "main" = the UnstableAI window; "workspace" = an extra window holding tabs dragged out of a bar."""

    def __init__(self, kind="main", wid="main"):
        self._win = None
        self._max = False
        self._quit_ok = False
        self._kind = kind
        self._id = wid
        self._hwnd = None
        self._normal = None       # window rect before "maximize" (Windows)
        self._fitting = False
        self._full = None         # full screen: what to go back to ({"max": bool, "rect": (x, y, w, h)})

    # ---- native window (Windows): icon + exact maximize ------------------------------------
    def _attach(self, title):
        """Find this window's handle (the first one with this title not taken by another window)."""
        if self._hwnd or not win32.IS_WIN:
            return self._hwnd
        taken = {a._hwnd for a in [MAIN_API] + list(WORKSPACES.values()) if a is not None and a is not self}
        for h in win32.find_windows(title):
            if h not in taken:
                self._hwnd = h
                win32.set_icon(h)
                break
        return self._hwnd

    def _fit(self):
        """Maximized = exactly the work area of the window's screen, corner to corner."""
        if not self._hwnd:
            return False
        self._fitting = True
        try:
            if self._normal is None and not self._max:
                self._normal = win32.window_rect(self._hwnd)
            ok = win32.fit_to_work_area(self._hwnd) is not None
        finally:
            time.sleep(0.3)         # let the window's own move/restore events pass first
            self._fitting = False
        if ok:
            self._max = True
            self._sync_page()
        return ok

    def _sync_page(self):
        try:
            self._win.evaluate_js("window.App && App.syncMax && App.syncMax()")
        except Exception:  # noqa: BLE001
            pass

    def _unfit(self):
        self._fitting = True
        try:
            r = self._normal
            if not r or r[2] < 640:
                wa = win32.work_area(self._hwnd)
                r = (wa[0] + wa[2] // 8, wa[1] + wa[3] // 8, wa[2] * 3 // 4, wa[3] * 3 // 4) if wa else (100, 100, 1400, 900)
            win32.set_rect(self._hwnd, *r, framed=True)
            self._max = False
            self._sync_page()
        finally:
            time.sleep(0.3)         # let the window's own move/restore events pass first
            self._fitting = False
        self._max = False

    # ---- additional workspaces ------------------------------------------------------
    def open_workspace(self, key, x=None, y=None):
        """A tab was dragged out: open a new window that takes it (tab data waits on the server under key)."""
        import uuid
        import webview
        wid = "ws" + uuid.uuid4().hex[:6]
        api = WindowApi("workspace", wid)
        kw = {}
        if x is not None and y is not None:
            kw.update(x=max(0, int(x) - 160), y=max(0, int(y) - 20))
        win = webview.create_window("UnstableAI - Additional Workspace", f"{_WS_CTX['url']}/?ws={wid}&take={key}",
                                    width=1400, height=900, background_color="#2c2c2c",
                                    frameless=_WS_CTX.get("frameless", True), easy_drag=False, js_api=api,
                                    min_size=(640, 420), **kw)
        api._win = win
        WORKSPACES[wid] = api

        def on_closing():
            if api._quit_ok:
                return True
            threading.Thread(target=lambda: win.evaluate_js("window.App && App.requestQuit()"), daemon=True).start()
            return False

        def on_closed():
            WORKSPACES.pop(wid, None)
        try:
            win.events.closing += on_closing
            win.events.closed += on_closed
            win.events.shown += lambda: api._attach("UnstableAI - Additional Workspace")
            win.events.loaded += lambda: api._attach("UnstableAI - Additional Workspace")
            win.events.maximized += lambda: _native_max(api)
            win.events.restored += lambda: None if api._fitting else setattr(api, "_max", False)
        except Exception:  # noqa: BLE001
            pass
        return wid

    def workspace_count(self):
        return len(WORKSPACES)

    def close_workspaces(self):
        """Before the main window quits: each workspace asks about its own unsaved work and closes.
        Returns how many are still open (the user cancelled there) after waiting for them."""
        for api in list(WORKSPACES.values()):
            try:
                api._win.evaluate_js("window.App && App.requestQuit()")
            except Exception:  # noqa: BLE001
                WORKSPACES.pop(api._id, None)
        end = time.time() + 600
        while WORKSPACES and time.time() < end:
            time.sleep(0.3)
            if all(getattr(a, "_asked_cancel", False) for a in WORKSPACES.values()):
                break
        for a in WORKSPACES.values():
            a._asked_cancel = False
        return len(WORKSPACES)

    def quit_cancelled(self):
        """A workspace's close prompt was cancelled (so the main window stays open too)."""
        self._asked_cancel = True

    def window_kind(self):
        return self._kind

    def is_frameless(self):
        """False: the desktop draws the title bar ("frameless": false), so the page keeps its own window buttons hidden."""
        return bool(_WS_CTX.get("frameless", True))

    def native_drag(self):
        return _native_drag(self._win)

    def start_move(self):
        """Linux: mouse-down on the title bar - the window manager moves the window from here."""
        from . import qtwin
        return qtwin.start_move(self._win)

    def start_resize(self, edge):
        """Linux: mouse-down on an edge grip ("n", "se", ...) - the window manager resizes from here."""
        from . import qtwin
        return qtwin.start_resize(self._win, edge)

    def minimize(self):
        self._win.minimize()

    def toggle_fullscreen(self):
        """F10 / F11 / F12: the whole screen, taskbar included, no title bar; again to go back."""
        if self._hwnd:
            self._fitting = True
            try:
                if self._full is None:
                    self._full = {"max": self._max, "rect": self._normal if self._max else win32.window_rect(self._hwnd)}
                    if win32.full_screen(self._hwnd) is None:
                        self._full = None
                else:
                    back, self._full = self._full, None
                    if back["max"]:
                        self._max = False
                        win32.fit_to_work_area(self._hwnd)
                        self._max = True
                    else:
                        win32.set_rect(self._hwnd, *back["rect"], framed=True)
            finally:
                time.sleep(0.3)
                self._fitting = False
            return self._full is not None
        try:
            self._win.toggle_fullscreen()
            self._full = None if self._full else {"max": self._max}
        except Exception:  # noqa: BLE001
            pass
        return self._full is not None

    def is_fullscreen(self):
        return self._full is not None

    def toggle_maximize(self):
        if self._full is not None:           # leave full screen first
            self.toggle_fullscreen()
            return self._max
        if self._hwnd:                       # Windows: our own exact maximize
            if self._max:
                self._unfit()
            else:
                self._fit()
            return self._max
        if self._max:
            self._win.restore()
        else:
            self._win.maximize()
        self._max = not self._max
        return self._max

    def is_maximized(self):
        return self._max

    def bounds(self):
        w = self._win
        return {"x": w.x, "y": w.y, "width": w.width, "height": w.height}

    def set_bounds(self, x, y, width, height):
        w = self._win
        if self._max:
            return
        if (int(x), int(y)) != (w.x, w.y):
            w.move(int(x), int(y))
        if (int(width), int(height)) != (w.width, w.height):
            w.resize(max(640, int(width)), max(420, int(height)))

    def close(self):
        """The page asked (after its own save / quit prompt): really close. The main window takes any
        workspace still open with it (they were asked first, see close_workspaces)."""
        self._quit_ok = True
        if self._kind == "main":
            for a in list(WORKSPACES.values()):
                a._quit_ok = True
                try:
                    a._win.destroy()
                except Exception:  # noqa: BLE001
                    pass
            WORKSPACES.clear()
        else:
            WORKSPACES.pop(self._id, None)
        self._win.destroy()


def _native_max(api):
    """Windows maximized the window itself (Win+Up, double-click, dragging to the top): replace that with
    the exact fit, so a frameless window never overhangs the screen or covers the taskbar."""
    if api._fitting or api._full is not None:
        return
    if api._hwnd:
        threading.Thread(target=api._fit, daemon=True).start()
    else:
        api._max = True


def _console(show):
    """The launcher's console window. show=False: hidden (not even on the taskbar) while the splash shows;
    "min": back on the taskbar, minimized, without taking the focus; True: open (something failed)."""
    if os.name != "nt":
        return
    try:
        import ctypes
        h = ctypes.windll.kernel32.GetConsoleWindow()
        if h:
            # SW_RESTORE / SW_SHOWMINNOACTIVE / SW_HIDE
            ctypes.windll.user32.ShowWindow(h, 9 if show is True else 7 if show == "min" else 0)
    except Exception:  # noqa: BLE001
        pass


def _remember(url, cfg):
    try:
        p = launcher.remember_path(url)
        fresh = config.load()
        for k in ("comfyui_path", "comfyui_args", "comfyui_args_detected"):
            cfg[k] = fresh.get(k, cfg.get(k))
    except Exception as e:  # noqa: BLE001
        print(f"[ComfyUI] could not read its folder: {e}")


def wait_for_comfy(cfg, splash):
    """Splash for at least splash_seconds when ComfyUI is already up; otherwise start it (if a ComfyUI
    folder is set) and keep the splash until it answers. Double-clicking the splash stops waiting."""
    url = cfg["comfy_url"]
    from urllib.parse import urlparse
    addr = urlparse(url).netloc or url          # "127.0.0.1:8188" - the second splash line
    t0 = time.time()
    min_s = float(cfg.get("splash_seconds", 5))
    splash.status("Hooking into ComfyUI...", addr)

    def hold(seconds, text, detail=""):
        end = time.time() + seconds
        while time.time() < end and not splash.skipped:
            splash.status(text, detail)
            time.sleep(0.1)

    if launcher.alive(url):
        other = launcher.foreign(url)
        if other:          # e.g. the Linux ComfyUI of WSL on the same port: not this PC's ComfyUI, don't learn from it
            where = "Linux (WSL)" if other == "posix" else other
            print(f"[UnstableAI] WARNING: the ComfyUI at {addr} runs on {where}, not on this Windows - it has none of "
                  f"your Windows node packs. Stop it (wsl --terminate UnstableAI-Ubuntu, or exec\\linux\\ubuntu_stop.bat) "
                  f"and restart UnstableAI to use your own ComfyUI.")
            hold(10, f"Port {urlparse(url).port or 8188} is taken by a {where} ComfyUI", "stop it: exec\\linux\\ubuntu_stop.bat")
            return True
        threading.Thread(target=_remember, args=(url, cfg), daemon=True).start()
        hold(max(0.0, min_s - (time.time() - t0)), "Hooking into ComfyUI...", addr)
        return True
    if not cfg.get("comfyui_autostart", True) or not config.comfy_path(cfg):
        hold(max(4.0, min_s - (time.time() - t0)), "ComfyUI is not running", f"{addr}  ·  set its folder in Preferences")
        return False
    try:
        launcher.start(cfg)
    except RuntimeError as e:
        print(f"[UnstableAI] {e}")
        hold(7, "Could not start ComfyUI", f"{addr}  ·  see the console")
        return False
    limit = float(cfg.get("comfyui_start_timeout", 900))
    last_check = 0.0
    while not splash.skipped:
        el = time.time() - t0
        if launcher.exit_code() is not None:
            _console(True)
            hold(8, f"ComfyUI stopped (exit code {launcher.exit_code()})",
                 f"{addr}  ·  " + (("see logs\\comfyui.log" if os.name == "nt" else "see logs/comfyui.log")
                                   if not cfg.get("comfyui_console") else "see its console window"))
            return False
        if el - last_check >= 1.0:
            last_check = el
            if launcher.alive(url, timeout=1.0):
                threading.Thread(target=_remember, args=(url, cfg), daemon=True).start()
                hold(max(0.6, min_s - el), "Hooking into ComfyUI...", addr)
                return True
        if el > limit:
            hold(6, "ComfyUI did not answer in time", f"{addr}  ·  opening UnstableAI anyway")
            return False
        splash.status(f"Starting ComfyUI...  {int(el)} s", addr)
        time.sleep(0.25)
    return launcher.alive(url)


class SetupApi:
    """js_api of the small ComfyUI setup window."""
    def __init__(self):
        self._win = None
        self.saved = False

    def minimize(self):
        self._win.minimize()

    def native_drag(self):
        return _native_drag(self._win)

    def start_move(self):
        from . import qtwin
        return qtwin.start_move(self._win)

    def done(self, saved=False):
        self.saved = bool(saved)
        threading.Thread(target=self._win.destroy, daemon=True).start()


def _merge_runtime(new, old):
    """Re-read config after setup, keeping what came from the command line for this run."""
    new["comfy_url"] = old.get("comfy_url", new.get("comfy_url"))
    return new


def setup_window(url):
    """Child process: only the setup window (pywebview starts once per process, the main window comes later)."""
    import webview
    win32.set_app_id()
    api = SetupApi()
    win = webview.create_window("UnstableAI", url.rstrip("/") + "/setup.html", width=780, height=760,
                                background_color="#2a2a2a", frameless=_frameless(config.load()), easy_drag=False,
                                js_api=api, min_size=(560, 480), on_top=False)
    api._win = win

    def on_shown():
        try:
            for h in win32.find_windows("UnstableAI"):
                win32.set_icon(h)
        except Exception:  # noqa: BLE001
            pass
    try:
        win.events.shown += on_shown
    except Exception:  # noqa: BLE001
        pass
    _webview_start(webview)
    return 0 if api.saved else 3


def run_setup(url):
    """Show the setup window and wait for it (True when a ComfyUI folder was saved)."""
    try:
        p = subprocess.run(config.self_command("--setup-window", url), cwd=str(config.ROOT), **config.NO_WINDOW)  # noqa: S603
        return p.returncode == 0
    except Exception as e:  # noqa: BLE001
        print(f"[UnstableAI] setup window unavailable ({e}); set the ComfyUI folder in Preferences")
        return False


def _wait_pid(pid, timeout=60.0):
    """A restarted UnstableAI waits until the one before it has exited (its port and ComfyUI are free)."""
    t0 = time.time()
    if os.name == "nt":
        try:
            import ctypes
            k = ctypes.WinDLL("kernel32", use_last_error=True)
            h = k.OpenProcess(0x00100000, False, int(pid))          # SYNCHRONIZE
            if h:
                k.WaitForSingleObject(h, int(timeout * 1000))
                k.CloseHandle(h)
        except Exception:  # noqa: BLE001
            time.sleep(2)
        return
    while time.time() - t0 < timeout:
        try:
            os.kill(int(pid), 0)
        except OSError:
            return
        time.sleep(0.2)


def _restart_self(cfg):
    """After the window closed for File › Restart: stop our ComfyUI (even with "keep running"), then start
    UnstableAI again in this console; the new one waits for this process to end and starts ComfyUI itself."""
    print("[UnstableAI] restarting...")
    try:
        launcher.stop(cfg, force=True)
    except Exception as e:  # noqa: BLE001
        print(f"[UnstableAI] could not stop ComfyUI ({e})")
    args, skip = [], False
    for x in sys.argv[1:]:
        if skip:
            skip = False
            continue
        if x == "--wait-pid":
            skip = True
            continue
        if x in ("--setup", "--reinstall"):
            continue
        args.append(x)
    env = dict(os.environ)
    if config.FROZEN:
        # a fresh one-file instance (own unpacked files), not a helper child of this one
        for k in list(env):
            if k.startswith("_PYI_") or k in ("_MEIPASS2", "_PYI_ONEDIR_MODE"):
                env.pop(k, None)
        env["PYINSTALLER_RESET_ENVIRONMENT"] = "1"
    argv = config.self_command("--wait-pid", str(os.getpid()), *args)
    try:
        subprocess.Popen(argv, cwd=str(config.ROOT), env=env)    # noqa: S603  (same console: it stays open)
        print("[UnstableAI] started again - this one exits")
    except OSError as e:
        print(f"[UnstableAI] could not start again ({e}) - start it yourself")
        _console(True)


def main():
    # helper modes of the same program (the exe has no python.exe next to it)
    if len(sys.argv) > 2 and sys.argv[1] == "--run-code":
        exec(compile(sys.argv[2], "<run-code>", "exec"), {"__name__": "__main__"})   # noqa: S102  (our own snippets)
        return 0
    if len(sys.argv) > 2 and sys.argv[1] == "--setup-window":
        return setup_window(sys.argv[2])
    if config.FROZEN:
        config.ensure_user_dirs()
    win32.set_app_id()
    ap = argparse.ArgumentParser(prog="UnstableAI")
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--browser", action="store_const", const="browser", dest="mode")
    g.add_argument("--webview", action="store_const", const="webview", dest="mode")
    g.add_argument("--app", action="store_const", const="app", dest="mode")
    g.add_argument("--no-ui", action="store_const", const="none", dest="mode")
    ap.add_argument("--port", type=int)
    ap.add_argument("--comfy", help="ComfyUI address, e.g. http://127.0.0.1:8188")
    ap.add_argument("--reinstall", action="store_true", help=argparse.SUPPRESS)
    ap.add_argument("--setup", action="store_true", help="ask for the ComfyUI folder and launch flags again")
    ap.add_argument("--wait-pid", type=int, help=argparse.SUPPRESS)
    a = ap.parse_args()
    if a.wait_pid:
        print("[UnstableAI] waiting for the previous UnstableAI to close...")
        _wait_pid(a.wait_pid)

    cfg = config.load()
    if a.comfy:
        cfg["comfy_url"] = a.comfy
    mode = a.mode or cfg.get("ui_mode", "webview")
    host = cfg.get("host", "127.0.0.1")
    port = free_port(host, a.port if a.port is not None else cfg.get("port", 7801))
    url = f"http://{'127.0.0.1' if host in ('0.0.0.0', '') else host}:{port}/"

    if mode != "none":
        _console(False)
    web_app = create_app(cfg)
    web_app.state.port = port
    server = uvicorn.Server(uvicorn.Config(web_app, host=host, port=port, log_level="warning"))
    web_app.state.on_quit = lambda: setattr(server, "should_exit", True)
    t = threading.Thread(target=server.run, daemon=True)
    t.start()
    for _ in range(100):
        if server.started:
            break
        time.sleep(0.05)
    print(f"[UnstableAI] running at {url}   (ComfyUI: {cfg['comfy_url']})")

    # no ComfyUI folder yet ("PATH HERE" in a new config): ask for it, and for its launch flags, first
    if mode != "none" and (a.setup or not config.comfy_path_ok(cfg)):
        print("[UnstableAI] ComfyUI folder not set - opening the setup window")
        run_setup(url)
        cfg = _merge_runtime(config.load(), cfg)

    splash = Splash.show(mode != "none" and cfg.get("splash", True))
    splash.status("Hooking into ComfyUI...", "")
    import atexit
    atexit.register(lambda: launcher.stop(config.load()))
    try:
        wait_for_comfy(cfg, splash)
    except Exception as e:  # noqa: BLE001
        print(f"[UnstableAI] ComfyUI check failed: {e}")
    launcher.mirror_output(cfg)
    splash.status("Opening UnstableAI...", "")

    if mode == "webview":
        bad = _qt_check()
        if bad:
            print(f"[UnstableAI] stand-alone window unavailable: {bad}")
            mode = "app"
    if mode == "webview":
        try:
            import webview
            try:
                webview.settings["ALLOW_DOWNLOADS"] = True
            except Exception:  # noqa: BLE001  (older pywebview)
                pass
            w = cfg.get("window", {})
            api = WindowApi()
            frameless = _frameless(cfg)
            start_max = bool(cfg.get("start_maximized", True) or w.get("maximized"))
            # on Windows the window is "maximized" by fitting it exactly to its screen once it is shown
            win = webview.create_window("UnstableAI", url, width=w.get("width", 1680), height=w.get("height", 1020),
                                        maximized=start_max and not win32.IS_WIN, background_color="#2c2c2c",
                                        frameless=frameless, easy_drag=False, js_api=api, min_size=(640, 420))
            api._win = win
            api._max = start_max and not win32.IS_WIN
            global MAIN_API
            MAIN_API = api
            _WS_CTX.update(url=url.rstrip("/"), frameless=frameless)

            def on_shown():
                if api._attach("UnstableAI") and start_max and not api._max:
                    api._fit()

            def on_closing():
                # Alt+F4 / taskbar close: let the page ask about unsaved projects first
                if api._quit_ok:
                    return True
                threading.Thread(target=lambda: win.evaluate_js("window.App && App.requestQuit()"), daemon=True).start()
                return False

            def on_max():
                _native_max(api)

            def on_restore():
                if not api._fitting:
                    api._max = False
            def on_loaded():
                on_shown()                      # (in case "shown" came before the page)
                splash.close()
                threading.Timer(1.5, lambda: _console("min")).start()   # console back, minimized
            threading.Timer(20, splash.close).start()        # in case "loaded" never comes
            try:
                win.events.shown += on_shown
                win.events.loaded += on_loaded
                win.events.closing += on_closing
                win.events.maximized += on_max
                win.events.restored += on_restore
            except Exception:  # noqa: BLE001  (older pywebview: no events)
                pass
            _webview_start(webview)
            server.should_exit = True
            splash.close(fade=False)
            if getattr(web_app.state, "restart", False):
                _restart_self(config.load())
                return 0
            launcher.stop(config.load())
            return 0
        except Exception as e:  # noqa: BLE001
            print(f"[UnstableAI] stand-alone window unavailable ({e.__class__.__name__}: {e}); trying app window")
            mode = "app"
    if mode == "app" and not open_app_window(url, cfg):
        print("[UnstableAI] Edge/Chrome not found; opening the default browser")
        mode = "browser"
    if mode == "browser":
        open_browser(url, cfg)
    if mode != "none":
        threading.Timer(3, splash.close).start()
        threading.Timer(4.5, lambda: _console("min")).start()
    print("[UnstableAI] close this window or press Ctrl+C to stop")
    try:
        while t.is_alive():
            time.sleep(0.5)
    except KeyboardInterrupt:
        server.should_exit = True
    if getattr(web_app.state, "restart", False):
        _restart_self(config.load())
        return 0
    launcher.stop(config.load())
    return 0


def run():
    """Entry point (python -m app.main, and UnstableAI.exe)."""
    helper = len(sys.argv) > 1 and sys.argv[1] in ("--run-code", "--setup-window")
    try:
        code = main()
    except BaseException:
        if not helper:
            _console(True)
        raise
    if code and not helper:
        _console(True)
    sys.exit(code)


if __name__ == "__main__":
    run()
