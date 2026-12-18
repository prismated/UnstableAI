"""Linux (Qt): move and resize a frameless window the way the desktop does it.

The page's own title bar and edge grips call start_move / start_resize on mouse-down; Qt hands the drag to the
window manager (startSystemMove / startSystemResize), so it works on X11 and on Wayland - where a program is not
allowed to place its own window - and snaps / tiles like a native title bar would.
Calls come from pywebview's JS-API thread; Qt wants them on its GUI thread, so they are passed over by a signal.
"""
_bridge = None


def _gui(fn):
    """Run fn on Qt's GUI thread (soon, while the mouse button is still down)."""
    global _bridge
    from PyQt6.QtCore import QCoreApplication, QObject, pyqtSignal, pyqtSlot

    app = QCoreApplication.instance()
    if app is None:
        return False
    if _bridge is None:
        class _Bridge(QObject):
            go = pyqtSignal(object)

            @pyqtSlot(object)
            def run(self, f):
                try:
                    f()
                except Exception as e:  # noqa: BLE001
                    print(f"[UnstableAI] window move/resize: {e}")

        b = _Bridge()
        b.moveToThread(app.thread())
        b.go.connect(b.run)
        _bridge = b
    _bridge.go.emit(fn)
    return True


def _qwindow(win):
    """pywebview Window -> its Qt QWindow (None when not on Qt)."""
    try:
        from webview.platforms.qt import BrowserView
        view = BrowserView.instances.get(win.uid)
        return view.windowHandle() if view is not None else None
    except Exception:  # noqa: BLE001
        return None


def available(win):
    return _qwindow(win) is not None


def start_move(win):
    def go():
        h = _qwindow(win)
        if h is not None:
            h.startSystemMove()
    return _gui(go)


_EDGES = {"n": "TopEdge", "s": "BottomEdge", "e": "RightEdge", "w": "LeftEdge"}


def start_resize(win, edge):
    from PyQt6.QtCore import Qt

    flags = Qt.Edge(0)
    for ch in str(edge or ""):
        if ch in _EDGES:
            flags |= getattr(Qt.Edge, _EDGES[ch])
    if not flags:
        return False

    def go():
        h = _qwindow(win)
        if h is not None:
            h.startSystemResize(flags)
    return _gui(go)
