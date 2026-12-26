"""Splash screen: an HTML page of its own (web/splash/*.html + .css) floating on the desktop, no window frame,
see-through where the page is. The window takes the size of the page's <body>; the messages go into the elements
marked data-splash="status" / "detail" / "version". Which page: Preferences > Interface > Splash screen ("splash_screen").

Windows: Edge (or Chrome) without a window renders the page, and each picture of it goes into a per-pixel-alpha
layered window (ctypes) - WebView2 windows can't be see-through. Drawn anew for each message, so CSS animations
don't run there. Linux: the page itself in a transparent Qt WebEngine window, in a helper process.
When the page can't be rendered, its first <img> is shown with the messages drawn onto it. Without a display the
status is only printed.

    s = Splash.show()
    s.status("Starting ComfyUI backend…", "detail line")
    s.skipped        # True after the user double-clicked the splash
    s.close()
"""
import base64
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

from . import config

PAGES = config.RES / "web" / "splash"
IMG = config.RES / "web" / "img"
SCREENS = {"current": "splash_v02.html", "legacy": "splash_legacy_v01.html"}      # config "splash_screen" -> page
BASE_W, BASE_H = 1952, 1265                          # the legacy splash: the size of a page that sets none
CACHE = Path(tempfile.gettempdir()) / "UnstableAI_splash"
# only for the plain-picture fallback: where the text goes, as fractions of the artwork: two lines under
# "UnstableAI", right-aligned with the end of the "I"
RIGHT_X, STATUS_Y, DETAIL_Y = 1280 / 1952, 608 / 1265, 656 / 1265
STATUS_PX, DETAIL_PX = 38 / 1265, 30 / 1265          # font sizes, relative to the artwork height
TEXT_RGB = (255, 255, 255)
SHADOW = (0, 0, 0, 150)                              # soft shadow, offset down-right


def page_path(which=None):
    """The page picked in Preferences (the current one when the setting is unknown)."""
    return PAGES / SCREENS.get(str(which or config.load().get("splash_screen") or "current").lower(), SCREENS["current"])


def picture(page):
    """The page's first <img>, for when the page itself can't be rendered."""
    m = re.search(r'<img[^>]*?\ssrc="([^"]+)"', page.read_text(encoding="utf-8"))
    return (page.parent / m.group(1)).resolve() if m else None


def fit_scale(w, h, sw, sh, dpi=1.0):
    """The page at its own size (times Windows' display scale), smaller when it would take more than 55 % of the
    screen's width or 75 % of its height."""
    return max(0.2, min(dpi, 0.55 * sw / max(1, w), 0.75 * sh / max(1, h)))


SET_TEXT = """((s, d) => { for (const [k, t] of [['status', s], ['detail', d], ['version', %s]])
  for (const e of document.querySelectorAll(`[data-splash="${k}"]`)) e.textContent = t; })""" % json.dumps(f"Version {config.VERSION}")


class HtmlRenderer:
    """A splash page rendered to pictures (RGBA) by Edge / Chrome running without a window."""

    def __init__(self, page, exe):
        import requests
        import websocket
        self._ws, self._id = None, 0
        CACHE.mkdir(parents=True, exist_ok=True)
        self._dir = CACHE / f"profile-{os.getpid()}"
        shutil.rmtree(self._dir, ignore_errors=True)
        args = [exe, "--headless=new", "--remote-debugging-port=0", f"--user-data-dir={self._dir}", "--hide-scrollbars",
                "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-sync", "--mute-audio",
                "--disable-background-networking", "--force-color-profile=srgb", f"--window-size={BASE_W},{BASE_H}"]
        if hasattr(os, "geteuid") and os.geteuid() == 0:         # Chromium refuses its sandbox as root
            args.append("--no-sandbox")
        self._p = subprocess.Popen(args + ["about:blank"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,  # noqa: S603
                                   stderr=subprocess.DEVNULL, **config.NO_WINDOW)
        try:
            end, port_file = time.time() + 15, self._dir / "DevToolsActivePort"
            http = requests.Session()
            http.trust_env = False                               # never through a proxy: this is our own browser
            while self._ws is None:
                if time.time() > end or self._p.poll() is not None:
                    raise RuntimeError("the browser did not start")
                try:
                    port = int(port_file.read_text().split()[0])
                    tabs = http.get(f"http://127.0.0.1:{port}/json/list", timeout=5).json()
                    tab = next(t for t in tabs if t.get("type") == "page")
                    self._ws = websocket.create_connection(tab["webSocketDebuggerUrl"], timeout=15, suppress_origin=True,
                                                           http_no_proxy=["127.0.0.1"])
                except (OSError, ValueError, IndexError, StopIteration, requests.RequestException):
                    time.sleep(0.05)
            self._call("Page.enable")
            self._loaded = False
            self._call("Page.navigate", url=page.as_uri())
            while not self._loaded:                              # with its stylesheet and pictures
                self._event(json.loads(self._ws.recv()))
                self._loaded = self._loaded and self._js("location.protocol") == "file:"
            self._js("document.fonts.ready.then(() => 1)")
            self._call("Emulation.setDefaultBackgroundColorOverride", color={"r": 0, "g": 0, "b": 0, "a": 0})
            self.size = self._js("[document.body.offsetWidth, document.body.offsetHeight]")
            if min(self.size) < 1:
                raise RuntimeError("the page has no size (width / height of <body>)")
        except Exception:
            self.close()
            raise

    def _event(self, m):
        if m.get("method") == "Page.loadEventFired":
            self._loaded = True

    def _call(self, method, **params):
        self._id += 1
        self._ws.send(json.dumps({"id": self._id, "method": method, "params": params}))
        while True:
            m = json.loads(self._ws.recv())
            if m.get("id") == self._id:
                if "error" in m:
                    raise RuntimeError(f"{method}: {m['error'].get('message')}")
                return m["result"]
            self._event(m)

    def _js(self, code):
        r = self._call("Runtime.evaluate", expression=code, awaitPromise=True, returnByValue=True)
        if r.get("exceptionDetails"):
            raise RuntimeError(r["exceptionDetails"].get("text"))
        return r["result"].get("value")

    def scale(self, k):
        self._call("Emulation.setDeviceMetricsOverride", width=int(self.size[0]), height=int(self.size[1]),
                   deviceScaleFactor=k, mobile=False)

    def shot(self, text, detail):
        self._js(f"{SET_TEXT}({json.dumps(text or '')}, {json.dumps(detail or '')})")
        r = self._call("Page.captureScreenshot", format="png", optimizeForSpeed=True)
        return Image.open(io.BytesIO(base64.b64decode(r["data"]))).convert("RGBA")

    def close(self):
        try:
            if self._ws:
                self._ws.send(json.dumps({"id": 0, "method": "Browser.close"}))
                self._ws.close()
            self._p.wait(3)
        except Exception:  # noqa: BLE001
            pass
        self.kill()
        shutil.rmtree(self._dir, ignore_errors=True)

    def kill(self):
        if self._p.poll() is None:
            self._p.kill()


def _cache_file(page, sw, sh, dpi):
    """The page without messages as it looked last time, so the splash is there at once while the browser starts.
    A changed page, stylesheet, picture or screen size gives another name."""
    h = hashlib.sha1(f"{page.name} {sw}x{sh} {dpi} {config.VERSION}".encode())
    for f in sorted(p for d in (PAGES, IMG) for p in d.rglob("*") if p.is_file() and p.suffix.lower() != ".psd"):
        h.update(f.name.encode() + hashlib.sha1(f.read_bytes()).digest())      # not dates: the exe unpacks anew each start
    return CACHE / f"{h.hexdigest()[:16]}.png"


def _font(names, size):
    for n in names:
        try:
            return ImageFont.truetype(n, size)
        except OSError:
            continue
    try:
        return ImageFont.load_default(size)
    except TypeError:            # Pillow < 10.1
        return ImageFont.load_default()


def _premultiplied_bgra(im):
    """RGBA image -> premultiplied BGRA bytes (what UpdateLayeredWindow wants)."""
    arr = np.asarray(im.convert("RGBA"), np.uint16)
    a = arr[..., 3:4]
    rgb = (arr[..., :3] * a + 127) // 255
    return np.dstack([rgb[..., 2], rgb[..., 1], rgb[..., 0], arr[..., 3]]).astype(np.uint8).tobytes()


def _fit(text, font, max_w):
    if font.getlength(text) <= max_w:
        return text
    while text and font.getlength(text + "…") > max_w:
        text = text[:-1]
    return text + "…"


def _compose(img, text, detail, f1, f2):
    """Both lines right-aligned under the title, white with a soft shadow."""
    from PIL import ImageFilter
    W, H = img.size
    right = int(RIGHT_X * W)
    layer = Image.new("RGBA", img.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    for t, f, y in ((text, f1, STATUS_Y), (detail, f2, DETAIL_Y)):
        if t:
            t = _fit(t, f, right - int(0.05 * W))
            d.text((right, int(y * H)), t, font=f, fill=TEXT_RGB + (255,), anchor="ra")
    a = layer.getchannel("A")
    off = max(2, H // 400)
    sh = Image.new("RGBA", img.size, SHADOW[:3] + (0,))
    sh.putalpha(a.point(lambda v: v * SHADOW[3] // 255).filter(ImageFilter.GaussianBlur(max(2, H // 300))))
    out = Image.alpha_composite(img, Image.new("RGBA", img.size, (0, 0, 0, 0)))
    out.alpha_composite(sh, (off, off))
    out.alpha_composite(layer)
    return out


def _fonts(height=1265):
    return (_font(["segoeui.ttf", "arial.ttf", "DejaVuSans.ttf"], int(STATUS_PX * height)),
            _font(["segoeui.ttf", "arial.ttf", "DejaVuSans.ttf"], int(DETAIL_PX * height)))


class _Base:
    skipped = False

    def __init__(self):
        self._last = None

    def status(self, text, detail=""):
        if (text, detail) != self._last:
            self._last = (text, detail)
            self._draw(text, detail)

    def _draw(self, text, detail):
        key = re.sub(r"\d+", "#", text or "")
        if text and key != getattr(self, "_printed", None):
            self._printed = key
            print(f"[UnstableAI] {text}" + (f"  ({detail})" if detail else ""))

    def close(self):
        pass


class _Null(_Base):
    pass


class _Painter:
    """Turns messages into pictures of the page, always the newest one, in a thread of its own.
    show(picture) is called for each; cached() is the page of last time, ready at once."""

    def __init__(self, page, sw, sh, dpi, show):
        self._page, self._screen, self._show = page, (sw, sh, dpi), show
        self._want, self._stop, self._html = ("", ""), False, None
        self._new = threading.Condition()
        self._cache = _cache_file(page, sw, sh, dpi)

    def cached(self):
        try:
            with Image.open(self._cache) as im:
                return im.convert("RGBA")
        except Exception:  # noqa: BLE001  (first start, or something changed)
            return None

    def start(self):
        import atexit
        atexit.register(self._kill)
        threading.Thread(target=self._run, name="splash-page", daemon=True).start()

    def draw(self, text, detail):
        with self._new:
            self._want = (text or "", detail or "")
            self._new.notify()

    def stop(self):
        with self._new:
            self._stop = True
            self._new.notify()

    def _kill(self):
        if self._html:
            self._html.kill()

    def _open(self):
        """-> a function (text, detail) -> picture: the page, or its picture when no browser can render it."""
        try:
            exe = config.find_chromium()
            if not exe:
                raise RuntimeError("Edge / Chrome not found")
            self._html = HtmlRenderer(self._page, exe)
            self._html.scale(fit_scale(*self._html.size, *self._screen))
            return self._html.shot
        except Exception as e:  # noqa: BLE001
            print(f"[UnstableAI] splash page not rendered ({e.__class__.__name__}: {e}); showing its picture")
            if self._html:
                self._html.close()
                self._html = None
            return self._plain()

    def _plain(self):
        img = Image.open(picture(self._page)).convert("RGBA")
        k = fit_scale(*img.size, *self._screen)
        img = img.resize((max(1, int(img.width * k)), max(1, int(img.height * k))), Image.LANCZOS)
        fonts = _fonts(img.height)
        return lambda text, detail: _compose(img, text, detail, *fonts)

    def _run(self):
        done, paint = None, None
        try:
            paint = self._open()
            while not self._stop:
                with self._new:
                    if self._want == done:
                        self._new.wait(1)
                    want = self._want
                if self._stop or want == done:
                    continue
                try:
                    im = paint(*want)
                except Exception as e:  # noqa: BLE001  (the browser is gone)
                    if self._stop or not self._html:
                        break
                    print(f"[UnstableAI] splash page: {e.__class__.__name__}: {e}; showing its picture")
                    paint = self._plain()
                    im = paint(*want)
                self._show(im)
                if done is None and self._html and not self._cache.exists():
                    for f in CACHE.glob("*.png"):
                        f.unlink(missing_ok=True)
                    paint("", "").save(self._cache, compress_level=1)
                done = want
        except Exception as e:  # noqa: BLE001
            print(f"[UnstableAI] splash screen: {e.__class__.__name__}: {e}")
        finally:
            if self._html:
                self._html.close()


class _WinSplash(_Base):
    def __init__(self, page):
        super().__init__()
        self._page = page
        self._frame = None
        self._first = threading.Event()          # a picture to show is there
        self._painter = None
        self._hwnd = None
        self._ready = threading.Event()
        self._closed = threading.Event()
        threading.Thread(target=self._run, name="splash", daemon=True).start()
        self._ready.wait(25)

    # ---------------------------------------------------------------- drawing
    def _draw(self, text, detail):
        super()._draw(text, detail)
        if self._painter:
            self._painter.draw(text, detail)

    def _painted(self, im):
        self._frame = im
        self._first.set()
        if self._hwnd:
            self._u.PostMessageW(self._hwnd, 0x8001, 0, 0)      # WM_APP+1: redraw on the splash thread

    def close(self, fade=True):
        if self._painter:
            self._painter.stop()
        if self._hwnd and not self._closed.is_set():
            self._u.PostMessageW(self._hwnd, 0x8002, 1 if fade else 0, 0)
            self._closed.wait(2)

    # ---------------------------------------------------------------- win32
    def _run(self):
        import ctypes
        from ctypes import wintypes as W
        u = ctypes.WinDLL("user32", use_last_error=True)
        g = ctypes.WinDLL("gdi32")
        k = ctypes.WinDLL("kernel32")
        self._u = u
        LRESULT = ctypes.c_ssize_t
        WNDPROC = ctypes.WINFUNCTYPE(LRESULT, W.HWND, W.UINT, W.WPARAM, W.LPARAM)

        class WNDCLASSEXW(ctypes.Structure):
            _fields_ = [("cbSize", W.UINT), ("style", W.UINT), ("lpfnWndProc", WNDPROC), ("cbClsExtra", ctypes.c_int),
                        ("cbWndExtra", ctypes.c_int), ("hInstance", W.HINSTANCE), ("hIcon", W.HICON),
                        ("hCursor", W.HANDLE), ("hbrBackground", W.HBRUSH), ("lpszMenuName", W.LPCWSTR),
                        ("lpszClassName", W.LPCWSTR), ("hIconSm", W.HICON)]

        class BITMAPINFOHEADER(ctypes.Structure):
            _fields_ = [("biSize", W.DWORD), ("biWidth", W.LONG), ("biHeight", W.LONG), ("biPlanes", W.WORD),
                        ("biBitCount", W.WORD), ("biCompression", W.DWORD), ("biSizeImage", W.DWORD),
                        ("biXPelsPerMeter", W.LONG), ("biYPelsPerMeter", W.LONG), ("biClrUsed", W.DWORD),
                        ("biClrImportant", W.DWORD)]

        class BLENDFUNCTION(ctypes.Structure):
            _fields_ = [("BlendOp", ctypes.c_ubyte), ("BlendFlags", ctypes.c_ubyte),
                        ("SourceConstantAlpha", ctypes.c_ubyte), ("AlphaFormat", ctypes.c_ubyte)]

        u.DefWindowProcW.argtypes = [W.HWND, W.UINT, W.WPARAM, W.LPARAM]
        u.DefWindowProcW.restype = LRESULT
        u.RegisterClassExW.argtypes = [ctypes.POINTER(WNDCLASSEXW)]
        u.RegisterClassExW.restype = W.ATOM
        u.CreateWindowExW.argtypes = [W.DWORD, W.LPCWSTR, W.LPCWSTR, W.DWORD, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                      ctypes.c_int, W.HWND, W.HMENU, W.HINSTANCE, W.LPVOID]
        u.CreateWindowExW.restype = W.HWND
        u.LoadCursorW.argtypes = [W.HINSTANCE, ctypes.c_void_p]
        u.LoadCursorW.restype = W.HANDLE
        u.GetDC.argtypes = [W.HWND]
        u.GetDC.restype = W.HDC
        u.ReleaseDC.argtypes = [W.HWND, W.HDC]
        u.UpdateLayeredWindow.argtypes = [W.HWND, W.HDC, ctypes.POINTER(W.POINT), ctypes.POINTER(W.SIZE), W.HDC,
                                          ctypes.POINTER(W.POINT), W.DWORD, ctypes.POINTER(BLENDFUNCTION), W.DWORD]
        u.PostMessageW.argtypes = [W.HWND, W.UINT, W.WPARAM, W.LPARAM]
        u.ShowWindow.argtypes = [W.HWND, ctypes.c_int]
        u.SetForegroundWindow.argtypes = [W.HWND]
        u.DestroyWindow.argtypes = [W.HWND]
        u.GetMessageW.argtypes = [ctypes.POINTER(W.MSG), W.HWND, W.UINT, W.UINT]
        u.TranslateMessage.argtypes = [ctypes.POINTER(W.MSG)]
        u.DispatchMessageW.argtypes = [ctypes.POINTER(W.MSG)]
        u.SystemParametersInfoW.argtypes = [W.UINT, W.UINT, ctypes.c_void_p, W.UINT]
        g.CreateCompatibleDC.argtypes = [W.HDC]
        g.CreateCompatibleDC.restype = W.HDC
        g.CreateDIBSection.argtypes = [W.HDC, ctypes.c_void_p, W.UINT, ctypes.POINTER(ctypes.c_void_p), W.HANDLE, W.DWORD]
        g.CreateDIBSection.restype = W.HBITMAP
        g.SelectObject.argtypes = [W.HDC, W.HGDIOBJ]
        g.SelectObject.restype = W.HGDIOBJ
        g.DeleteObject.argtypes = [W.HGDIOBJ]
        g.DeleteDC.argtypes = [W.HDC]
        k.GetModuleHandleW.argtypes = [W.LPCWSTR]
        k.GetModuleHandleW.restype = W.HMODULE
        try:        # sharp on high-DPI screens (this thread only; pywebview sets its own awareness later)
            u.SetThreadDpiAwarenessContext.argtypes = [ctypes.c_void_p]
            u.SetThreadDpiAwarenessContext.restype = ctypes.c_void_p
            u.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))
        except Exception:  # noqa: BLE001
            pass

        wa = W.RECT()
        u.SystemParametersInfoW(0x30, 0, ctypes.byref(wa), 0)          # SPI_GETWORKAREA
        sw, sh = wa.right - wa.left, wa.bottom - wa.top
        try:
            dpi = max(1.0, u.GetDpiForSystem() / 96)                  # 1.5 at Windows' 150 %
        except Exception:  # noqa: BLE001  (before Windows 10 1607)
            dpi = 1.0
        try:
            self._painter = _Painter(self._page, sw, sh, dpi, self._painted)
            cached = self._painter.cached()
            self._painter.start()
            if cached is None:
                self._first.wait(20)
            elif self._frame is None:
                self._frame = cached
        except Exception as e:  # noqa: BLE001
            print(f"[UnstableAI] splash screen: {e.__class__.__name__}: {e}")
        if self._frame is None:                                       # nothing to show: only the console messages
            self._ready.set()
            self._closed.set()
            return
        W_, H_ = self._frame.size                                     # the page's own size, scaled
        pos = W.POINT(wa.left + (sw - W_) // 2, wa.top + (sh - H_) // 2)
        size = W.SIZE(W_, H_)

        def push(alpha=255):
            fr = self._frame
            if fr.size != (W_, H_):
                fr = fr.resize((W_, H_), Image.LANCZOS)
            data = _premultiplied_bgra(fr)
            bmi = BITMAPINFOHEADER(ctypes.sizeof(BITMAPINFOHEADER), W_, -H_, 1, 32, 0, 0, 0, 0, 0, 0)
            screen = u.GetDC(None)
            mem = g.CreateCompatibleDC(screen)
            bits = ctypes.c_void_p()
            hbm = g.CreateDIBSection(screen, ctypes.byref(bmi), 0, ctypes.byref(bits), None, 0)
            ctypes.memmove(bits, data, len(data))
            old = g.SelectObject(mem, hbm)
            blend = BLENDFUNCTION(0, 0, alpha, 1)                        # AC_SRC_OVER, AC_SRC_ALPHA
            src = W.POINT(0, 0)
            u.UpdateLayeredWindow(self._hwnd, screen, ctypes.byref(pos), ctypes.byref(size), mem, ctypes.byref(src),
                                  0, ctypes.byref(blend), 2)              # ULW_ALPHA
            g.SelectObject(mem, old)
            g.DeleteObject(hbm)
            g.DeleteDC(mem)
            u.ReleaseDC(None, screen)

        def wndproc(hwnd, msg, wp, lp):
            # the splash stays where it is: no caption / drag area, so it cannot be moved by accident
            if msg == 0x0203:                    # WM_LBUTTONDBLCLK: skip waiting
                self.skipped = True
                return 0
            if msg in (0x0112,) and (wp & 0xFFF0) == 0xF010:   # WM_SYSCOMMAND SC_MOVE (Alt+Space menu)
                return 0
            if msg == 0x8001:
                push()
                return 0
            if msg == 0x8002:
                if wp:
                    for i in range(8, -1, -1):
                        push(int(255 * i / 8))
                        time.sleep(0.02)
                u.DestroyWindow(hwnd)
                return 0
            if msg == 0x0002:                    # WM_DESTROY
                u.PostQuitMessage(0)
                return 0
            return u.DefWindowProcW(hwnd, msg, wp, lp)

        self._proc_ref = WNDPROC(wndproc)        # keep the callback alive
        hinst = k.GetModuleHandleW(None)
        wc = WNDCLASSEXW()
        wc.cbSize = ctypes.sizeof(WNDCLASSEXW)
        wc.style = 0x0008                                             # CS_DBLCLKS
        wc.lpfnWndProc = self._proc_ref
        wc.hInstance = hinst
        wc.hCursor = u.LoadCursorW(None, ctypes.c_void_p(32650))     # IDC_APPSTARTING: arrow + busy
        wc.lpszClassName = "UnstableAISplash"
        u.RegisterClassExW(ctypes.byref(wc))
        # WS_EX_LAYERED | WS_EX_APPWINDOW (taskbar button while ComfyUI loads), WS_POPUP: no frame
        self._hwnd = u.CreateWindowExW(0x00080000 | 0x00040000, "UnstableAISplash", "UnstableAI", 0x80000000,
                                       pos.x, pos.y, W_, H_, None, None, hinst, None)
        if not self._hwnd:
            self._ready.set()
            self._closed.set()
            return
        push()
        from . import win32
        win32.set_icon(self._hwnd)                                    # taskbar button with the app icon
        u.ShowWindow(self._hwnd, 5)                                   # SW_SHOW
        u.SetForegroundWindow(self._hwnd)
        self._ready.set()
        msg = W.MSG()
        while u.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
            u.TranslateMessage(ctypes.byref(msg))
            u.DispatchMessageW(ctypes.byref(msg))
        self._hwnd = None
        self._closed.set()


_QT_SPLASH = r"""
import sys, threading
sys.path.insert(0, ROOT)
import json, os
from pathlib import Path
from PyQt6.QtCore import QEvent, QObject, Qt, QTimer, QUrl, pyqtSignal
from PyQt6.QtGui import QIcon, QImage, QPixmap
from PyQt6.QtWidgets import QApplication, QLabel
if hasattr(os, "geteuid") and os.geteuid() == 0:
    os.environ["QTWEBENGINE_CHROMIUM_FLAGS"] = (os.environ.get("QTWEBENGINE_CHROMIUM_FLAGS", "") + " --no-sandbox").strip()
try:
    from PyQt6.QtWebEngineWidgets import QWebEngineView
except ImportError:
    QWebEngineView = None
from PIL import Image
from app import splash as S

app = QApplication(sys.argv[:1])
app.setApplicationName("UnstableAI"); app.setDesktopFileName("unstableai")
page = Path(PAGE)
geo = app.primaryScreen().availableGeometry()
last = ["", ""]
for ico in ("uai_icon.png", "uai_icon.ico"):
    if (S.IMG / ico).is_file():
        app.setWindowIcon(QIcon(str(S.IMG / ico))); break

class DblClick(QObject):                         # double-click: stop waiting for ComfyUI
    def eventFilter(self, o, e):
        if e.type() == QEvent.Type.MouseButtonDblClick:
            print("skip", flush=True)
        return False

lab = QWebEngineView() if QWebEngineView else QLabel()
lab.setWindowFlags(Qt.WindowType.FramelessWindowHint | Qt.WindowType.WindowStaysOnTopHint)
lab.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground)
lab.setWindowTitle("UnstableAI")
lab.setCursor(Qt.CursorShape.BusyCursor)
dbl = DblClick(); app.installEventFilter(dbl)

def place(w, h):                                 # the page's own size, scaled, in the middle of the screen
    k = S.fit_scale(w, h, geo.width(), geo.height())
    W, H = max(1, int(w * k)), max(1, int(h * k))
    lab.resize(W, H)
    lab.move(geo.x() + (geo.width() - W) // 2, geo.y() + (geo.height() - H) // 2)
    return k, W, H

if QWebEngineView:
    ready = []
    def draw(text, detail):
        last[:] = [text, detail]
        if ready:
            lab.page().runJavaScript(f"{S.SET_TEXT}({json.dumps(text)}, {json.dumps(detail)})")
    def sized(wh):
        k, W, H = place(*(wh or (S.BASE_W, S.BASE_H)))
        lab.setZoomFactor(max(0.25, k))
        ready.append(1); draw(*last); lab.show()
    lab.setContextMenuPolicy(Qt.ContextMenuPolicy.NoContextMenu)
    lab.page().setBackgroundColor(Qt.GlobalColor.transparent)
    lab.resize(S.BASE_W, S.BASE_H)
    lab.loadFinished.connect(lambda ok: lab.page().runJavaScript("[document.body.offsetWidth, document.body.offsetHeight]", sized))
    lab.load(QUrl.fromLocalFile(str(page)))
else:
    base = Image.open(S.picture(page)).convert("RGBA")
    k, W, H = place(*base.size)
    base = base.resize((W, H), Image.LANCZOS)
    f1, f2 = S._fonts(H)
    def draw(text, detail):
        im = S._compose(base, text, detail, f1, f2)
        q = QImage(im.tobytes("raw", "RGBA"), W, H, QImage.Format.Format_RGBA8888).copy()
        lab.setPixmap(QPixmap.fromImage(q))
    lab.show()

def close(fade):
    if not fade:
        app.quit(); return
    steps = [8]
    def tick():
        steps[0] -= 1
        lab.setWindowOpacity(max(0.0, steps[0] / 8))
        if steps[0] <= 0:
            app.quit()
        else:
            QTimer.singleShot(20, tick)
    tick()

class Bridge(QObject):
    line = pyqtSignal(str)
br = Bridge()
def on_line(s):
    parts = s.split("\t")
    if parts[0] == "S":
        draw(parts[1] if len(parts) > 1 else "", parts[2] if len(parts) > 2 else "")
    elif parts[0] == "C":
        close(len(parts) > 1 and parts[1] == "1")
    elif parts[0] == "Q":
        app.quit()
br.line.connect(on_line)

def reader():
    for s in sys.stdin:
        br.line.emit(s.rstrip("\n"))
    br.line.emit("Q")
threading.Thread(target=reader, daemon=True).start()
draw("", "")
app.exec()
"""


class _QtSplash(_Base):
    """Linux: the same splash in a small Qt helper process (transparent, frameless, on top)."""
    def __init__(self, page):
        super().__init__()
        code = f"ROOT = {str(config.ROOT if not config.FROZEN else config.RES)!r}\nPAGE = {str(page)!r}\n" + _QT_SPLASH
        self._p = subprocess.Popen(config.python_code_command(code), stdin=subprocess.PIPE, stdout=subprocess.PIPE,  # noqa: S603
                                   stderr=subprocess.DEVNULL, text=True, bufsize=1, cwd=str(config.ROOT))
        threading.Thread(target=self._read, name="splash", daemon=True).start()

    def _read(self):
        try:
            for line in self._p.stdout:
                if line.strip() == "skip":
                    self.skipped = True
        except Exception:  # noqa: BLE001
            pass

    def _send(self, *parts):
        try:
            self._p.stdin.write("\t".join(str(x).replace("\t", " ").replace("\n", " ") for x in parts) + "\n")
            self._p.stdin.flush()
        except Exception:  # noqa: BLE001  (the helper is gone: no splash, nothing else changes)
            pass

    def _draw(self, text, detail):
        super()._draw(text, detail)
        self._send("S", text or "", detail or "")

    def close(self, fade=True):
        if self._p.poll() is not None:
            return
        self._send("C", 1 if fade else 0)
        try:
            self._p.wait(2)
        except Exception:  # noqa: BLE001
            self._p.kill()


class Splash:
    @staticmethod
    def show(enabled=True, which=None):
        page = page_path(which)
        if not (enabled and page.is_file()):
            return _Null()
        try:
            if os.name == "nt":
                return _WinSplash(page)
            if os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"):
                return _QtSplash(page)
        except Exception as e:  # noqa: BLE001
            print(f"[UnstableAI] no splash screen ({e.__class__.__name__}: {e})")
        return _Null()
