"""Splash screen: the transparent PNG (web/img/splash.png) floating on the desktop, no window frame,
with a status line drawn onto it. Windows: a per-pixel-alpha layered window (ctypes, no extra
packages). Linux: a transparent frameless Qt window in a helper process. Without a display the status is only printed.

    s = Splash.show()
    s.status("Starting ComfyUI backend…", "detail line")
    s.skipped        # True after the user double-clicked the splash
    s.close()
"""
import os
import re
import threading
import time

import numpy as np
from PIL import Image, ImageDraw, ImageFont

from . import config

IMAGE = config.RES / "web" / "img" / "splash.png"
# where the text goes, as fractions of the artwork (1952 x 1265): two lines under "UnstableAI",
# right-aligned with the end of the "I"
RIGHT_X, STATUS_Y, DETAIL_Y = 1280 / 1952, 608 / 1265, 656 / 1265
STATUS_PX, DETAIL_PX = 38 / 1265, 30 / 1265          # font sizes, relative to the artwork height
TEXT_RGB = (255, 255, 255)
SHADOW = (0, 0, 0, 150)                              # soft shadow, offset down-right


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


class _WinSplash(_Base):
    def __init__(self, img):
        super().__init__()
        self._img = img
        self._frame = None
        self._hwnd = None
        self._ready = threading.Event()
        self._closed = threading.Event()
        self._f1, self._f2 = _fonts(img.height)
        threading.Thread(target=self._run, name="splash", daemon=True).start()
        self._ready.wait(5)

    # ---------------------------------------------------------------- drawing
    def _draw(self, text, detail):
        super()._draw(text, detail)
        self._frame = _compose(self._img, text, detail, self._f1, self._f2)
        if self._hwnd:
            self._u.PostMessageW(self._hwnd, 0x8001, 0, 0)      # WM_APP+1: redraw on the splash thread

    def close(self, fade=True):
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

        # size: about 55 % of the work area's width (and at most 75 % of its height), never above 1:1
        wa = W.RECT()
        u.SystemParametersInfoW(0x30, 0, ctypes.byref(wa), 0)          # SPI_GETWORKAREA
        sw, sh = wa.right - wa.left, wa.bottom - wa.top
        scale = max(0.2, min(1.0, 0.55 * sw / self._img.width, 0.75 * sh / self._img.height))
        self._scale = scale
        W_, H_ = int(self._img.width * scale), int(self._img.height * scale)
        pos = W.POINT(wa.left + (sw - W_) // 2, wa.top + (sh - H_) // 2)
        size = W.SIZE(W_, H_)

        def push(alpha=255):
            fr = self._frame or self._img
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
from PyQt6.QtCore import QObject, Qt, QTimer, pyqtSignal
from PyQt6.QtGui import QIcon, QImage, QPixmap
from PyQt6.QtWidgets import QApplication, QLabel
from PIL import Image
from app import splash as S

app = QApplication(sys.argv[:1])
app.setApplicationName("UnstableAI"); app.setDesktopFileName("unstableai")
base = Image.open(S.IMAGE).convert("RGBA")
geo = app.primaryScreen().availableGeometry()
k = max(0.2, min(1.0, 0.55 * geo.width() / base.width, 0.75 * geo.height() / base.height))
W, H = int(base.width * k), int(base.height * k)
base = base.resize((W, H), Image.LANCZOS)
f1, f2 = S._fonts(H)

class Label(QLabel):
    def mouseDoubleClickEvent(self, e):          # double-click: stop waiting for ComfyUI
        print("skip", flush=True)

lab = Label()
lab.setWindowFlags(Qt.WindowType.FramelessWindowHint | Qt.WindowType.WindowStaysOnTopHint)
lab.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground)
lab.setWindowTitle("UnstableAI")
for ico in ("uai_icon.png", "uai_icon.ico"):
    p = S.IMAGE.parent / ico
    if p.is_file():
        app.setWindowIcon(QIcon(str(p))); break
lab.setCursor(Qt.CursorShape.BusyCursor)
lab.resize(W, H)
lab.move(geo.x() + (geo.width() - W) // 2, geo.y() + (geo.height() - H) // 2)

def draw(text, detail):
    im = S._compose(base, text, detail, f1, f2)
    q = QImage(im.tobytes("raw", "RGBA"), W, H, QImage.Format.Format_RGBA8888).copy()
    lab.setPixmap(QPixmap.fromImage(q))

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
lab.show()
app.exec()
"""


class _QtSplash(_Base):
    """Linux: the same splash in a small Qt helper process (transparent, frameless, on top)."""
    def __init__(self):
        super().__init__()
        import subprocess
        code = f"ROOT = {str(config.ROOT if not config.FROZEN else config.RES)!r}\n" + _QT_SPLASH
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
    def show(enabled=True):
        if not (enabled and IMAGE.is_file()):
            return _Null()
        try:
            if os.name == "nt":
                return _WinSplash(Image.open(IMAGE).convert("RGBA"))
            if os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"):
                return _QtSplash()
        except Exception as e:  # noqa: BLE001
            print(f"[UnstableAI] no splash screen ({e.__class__.__name__}: {e})")
        return _Null()


def render(text, detail="", path=None):
    """The splash as it would look (for checking the layout): returns an RGBA image."""
    base = Image.open(IMAGE).convert("RGBA")
    img = _compose(base, text, detail, *_fonts(base.height))
    if path:
        img.save(path)
    return img
