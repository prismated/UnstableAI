"""Small Windows helpers (ctypes, no extra packages): the app icon on our windows and in the taskbar,
and maximizing a frameless window exactly onto its screen's work area. Everything is a no-op
elsewhere or when a call fails."""
import ctypes
import os

from . import config

ICON = config.RES / "web" / "img" / "uai_icon.ico"
IS_WIN = os.name == "nt"

if IS_WIN:
    from ctypes import wintypes as W
    _u = ctypes.WinDLL("user32", use_last_error=True)
    _u.LoadImageW.argtypes = [W.HINSTANCE, W.LPCWSTR, W.UINT, ctypes.c_int, ctypes.c_int, W.UINT]
    _u.LoadImageW.restype = W.HANDLE
    _u.SendMessageW.argtypes = [W.HWND, W.UINT, W.WPARAM, W.LPARAM]
    _u.SendMessageW.restype = ctypes.c_ssize_t
    _u.GetWindowTextW.argtypes = [W.HWND, W.LPWSTR, ctypes.c_int]
    _u.GetClassNameW.argtypes = [W.HWND, W.LPWSTR, ctypes.c_int]
    _u.GetWindowThreadProcessId.argtypes = [W.HWND, ctypes.POINTER(W.DWORD)]
    _u.IsWindowVisible.argtypes = [W.HWND]
    _u.MonitorFromWindow.argtypes = [W.HWND, W.DWORD]
    _u.MonitorFromWindow.restype = W.HANDLE
    _u.SetWindowPos.argtypes = [W.HWND, W.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, W.UINT]
    _u.GetWindowRect.argtypes = [W.HWND, ctypes.POINTER(W.RECT)]
    _u.ShowWindow.argtypes = [W.HWND, ctypes.c_int]
    _u.IsZoomed.argtypes = [W.HWND]

    class MONITORINFO(ctypes.Structure):
        _fields_ = [("cbSize", W.DWORD), ("rcMonitor", W.RECT), ("rcWork", W.RECT), ("dwFlags", W.DWORD)]

    _u.GetMonitorInfoW.argtypes = [W.HANDLE, ctypes.POINTER(MONITORINFO)]


def set_app_id(app_id="UnstableAI.App"):
    """Own taskbar identity: UnstableAI groups under its own button and icon, not Python's."""
    if not IS_WIN:
        return
    try:
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID(ctypes.c_wchar_p(app_id))
    except Exception:  # noqa: BLE001
        pass


_icons = {}


def _load_icon(size):
    if size not in _icons:
        # IMAGE_ICON = 1, LR_LOADFROMFILE = 0x10
        _icons[size] = _u.LoadImageW(None, str(ICON), 1, size, size, 0x10)
    return _icons[size]


def set_icon(hwnd):
    """The UnstableAI icon on one window (title bar, Alt+Tab, taskbar)."""
    if not (IS_WIN and hwnd and ICON.is_file()):
        return
    try:
        big, small = _load_icon(256), _load_icon(16)
        if big:
            _u.SendMessageW(hwnd, 0x0080, 1, big)      # WM_SETICON, ICON_BIG
        if small:
            _u.SendMessageW(hwnd, 0x0080, 0, small)    # ICON_SMALL
    except Exception:  # noqa: BLE001
        pass


def find_windows(title, exclude_class=("UnstableAISplash",)):
    """Top-level windows of this process with exactly this title."""
    if not IS_WIN:
        return []
    found, pid = [], os.getpid()
    PROC = ctypes.WINFUNCTYPE(W.BOOL, W.HWND, W.LPARAM)

    def cb(hwnd, _lp):
        p = W.DWORD()
        _u.GetWindowThreadProcessId(hwnd, ctypes.byref(p))
        if p.value != pid:
            return True
        buf = ctypes.create_unicode_buffer(256)
        _u.GetWindowTextW(hwnd, buf, 256)
        if buf.value != title:
            return True
        cls = ctypes.create_unicode_buffer(128)
        _u.GetClassNameW(hwnd, cls, 128)
        if cls.value not in exclude_class:
            found.append(hwnd)
        return True
    try:
        _u.EnumWindows(PROC(cb), 0)
    except Exception:  # noqa: BLE001
        pass
    return found


def icon_for_title(title):
    for h in find_windows(title):
        set_icon(h)


def work_area(hwnd):
    """The work area (screen minus taskbar) of the monitor the window is on, in physical pixels."""
    mi = MONITORINFO()
    mi.cbSize = ctypes.sizeof(MONITORINFO)
    mon = _u.MonitorFromWindow(hwnd, 2)                  # MONITOR_DEFAULTTONEAREST
    if not _u.GetMonitorInfoW(mon, ctypes.byref(mi)):
        return None
    r = mi.rcWork
    return r.left, r.top, r.right - r.left, r.bottom - r.top


def window_rect(hwnd):
    r = W.RECT()
    _u.GetWindowRect(hwnd, ctypes.byref(r))
    return r.left, r.top, r.right - r.left, r.bottom - r.top


def fit_to_work_area(hwnd):
    """'Maximize' a frameless window precisely: exactly the monitor's work area, corner to corner
    (a frameless window maximized by Windows can overhang the screen edges or cover the taskbar)."""
    if not (IS_WIN and hwnd):
        return None
    try:
        if _u.IsZoomed(hwnd):
            _u.ShowWindow(hwnd, 9)                       # SW_RESTORE: leave Windows' own maximized state
        wa = work_area(hwnd)
        if not wa:
            return None
        x, y, w, h = wa
        flat_frame(hwnd, True)                           # no Windows 11 border line along the screen edges
        _u.SetWindowPos(hwnd, None, x, y, w, h, 0x0004 | 0x0010 | 0x0020)   # NOZORDER | NOACTIVATE | FRAMECHANGED
        return wa
    except Exception:  # noqa: BLE001
        return None


def flat_frame(hwnd, flat):
    """Windows 11 draws a 1 px border and rounded corners around every window (pywebview also extends the frame
    1 px into the page, for the shadow). A maximized / full-screen window has neither, so it meets the screen
    edges exactly; flat=False brings them back for a normal window. No-op on Windows 10 and elsewhere."""
    if not (IS_WIN and hwnd):
        return
    try:
        dwm = ctypes.WinDLL("dwmapi")
        corner = ctypes.c_uint(1 if flat else 0)                        # DWMWCP_DONOTROUND / DWMWCP_DEFAULT
        border = ctypes.c_uint(0xFFFFFFFE if flat else 0xFFFFFFFF)     # DWMWA_COLOR_NONE / DWMWA_COLOR_DEFAULT
        dwm.DwmSetWindowAttribute(W.HWND(hwnd), 33, ctypes.byref(corner), 4)    # DWMWA_WINDOW_CORNER_PREFERENCE
        dwm.DwmSetWindowAttribute(W.HWND(hwnd), 34, ctypes.byref(border), 4)    # DWMWA_BORDER_COLOR
    except Exception:  # noqa: BLE001
        pass


def monitor_rect(hwnd):
    """The whole monitor the window is on (taskbar included), in physical pixels."""
    mi = MONITORINFO()
    mi.cbSize = ctypes.sizeof(MONITORINFO)
    mon = _u.MonitorFromWindow(hwnd, 2)
    if not _u.GetMonitorInfoW(mon, ctypes.byref(mi)):
        return None
    r = mi.rcMonitor
    return r.left, r.top, r.right - r.left, r.bottom - r.top


def full_screen(hwnd):
    """Cover the whole monitor, taskbar included, above other windows (not 'always on top')."""
    if not (IS_WIN and hwnd):
        return None
    try:
        if _u.IsZoomed(hwnd):
            _u.ShowWindow(hwnd, 9)
        mr = monitor_rect(hwnd)
        if not mr:
            return None
        flat_frame(hwnd, True)
        x, y, w, h = mr
        _u.SetWindowPos(hwnd, W.HWND(0), x, y, w, h, 0x0040 | 0x0020)           # SHOWWINDOW | FRAMECHANGED, HWND_TOP
        return mr
    except Exception:  # noqa: BLE001
        return None


def set_rect(hwnd, x, y, w, h, framed=False):
    if IS_WIN and hwnd:
        if framed:
            flat_frame(hwnd, False)
        try:
            _u.SetWindowPos(hwnd, None, int(x), int(y), int(w), int(h), 0x0004 | 0x0010)
        except Exception:  # noqa: BLE001
            pass
