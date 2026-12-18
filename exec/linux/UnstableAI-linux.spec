# PyInstaller recipe for the Linux build of UnstableAI - run build_linux.sh, not this file directly.
#   default:          out/UnstableAI/UnstableAI + runtime/ beside it (starts quickly; copy the whole folder)
#   build_linux.sh --onefile:  out/UnstableAI-onefile - one file (unpacks Qt to a temporary folder at every start)
# The window is pywebview on Qt WebEngine (Chromium, like WebView2 on Windows), bundled - nothing to install
# on the PC that runs it except the usual desktop libraries (X11 / Wayland, OpenGL, fonts).
# Next to the program UnstableAI creates only your data: config/ (config.json, panels.json ...), outputs/, session/.
import os
from PyInstaller.utils.hooks import collect_data_files, collect_submodules

ROOT = os.path.abspath(os.path.join(SPECPATH, "..", ".."))
ONEFILE = os.environ.get("UAI_ONEFILE") == "1"

datas = [(os.path.join(ROOT, "web"), "web"),
         # Danbooru tag list (Dream Machine), bundled ComfyUI workflows (Manager > Workflows), prompt files
         (os.path.join(ROOT, "app", "data"), os.path.join("app", "data")),
         # UnstableAI's own ComfyUI nodes (Manager > Node packs copies them into ComfyUI)
         (os.path.join(ROOT, "comfy_nodes"), "comfy_nodes")]
datas += collect_data_files("webview")          # pywebview's JavaScript bridge

# pywebview: only its Qt backend (the Windows / macOS / Android ones would pull in .NET, Cocoa ...)
webview_mods = [m for m in collect_submodules("webview")
                if not any(x in m for x in ("winforms", "edgechromium", "mshtml", "cocoa", "android", "cef", "win32", "gtk"))]
hidden = (collect_submodules("app") + collect_submodules("uvicorn") + webview_mods
          + ["websocket", "multipart", "anyio._backends._asyncio", "qtpy", "proxy_tools", "bottle",
             "PyQt6.QtWebEngineWidgets", "PyQt6.QtWebEngineCore", "PyQt6.QtWebChannel", "PyQt6.QtNetwork",
             "PyQt6.QtPrintSupport"])
try:                                            # Tk: only the last fallback for file dialogs (zenity / kdialog / Qt first)
    import tkinter  # noqa: F401
    hidden += ["tkinter", "tkinter.filedialog"]
except ImportError:
    pass

a = Analysis(
    [os.path.join(SPECPATH, "..", "unstableai.py")],
    pathex=[ROOT],
    datas=datas,
    binaries=[],
    hiddenimports=hidden,
    excludes=["matplotlib", "IPython", "pytest", "scipy", "pandas", "torch", "PyQt5", "PySide2", "PySide6",
              "clr", "clr_loader", "pythonnet", "gi", "webview.platforms.winforms", "webview.platforms.edgechromium",
              "webview.platforms.mshtml", "webview.platforms.cocoa", "webview.platforms.cef", "webview.platforms.gtk"],
    noarchive=False,
)

# --- slimmer: the web view needs only part of Qt ----------------------------------------------------------
# (PyQt6 ships Quick 3D, Multimedia, Quick Controls ...; their libraries and QML files would add ~250 MB)
QT_KEEP = {"Core", "DBus", "EglFSDeviceIntegration", "Gui", "Network", "OpenGL", "OpenGLWidgets", "Positioning",
           "PrintSupport", "Qml", "QmlMeta", "QmlModels", "QmlWorkerScript", "Quick", "QuickWidgets", "SerialPort",
           "Svg", "WaylandClient", "WaylandEglClientHwIntegration", "WebChannel", "WebEngineCore",
           "WebEngineWidgets", "Widgets", "WlShellIntegration", "XcbQpa"}
LOCALES = {"en-US", "en-GB", "pl", "de", "fr", "es", "it", "pt-BR", "ru", "uk", "cs", "ja", "ko", "zh-CN", "zh-TW"}


def _keep(dest):
    d = dest.replace("\\", "/")
    if "/Qt6/qml/" in d:                                    # QML modules: the widget-based web view loads none
        return False
    if "/qtwebengine_locales/" in d:                        # Chromium's UI strings: a few languages
        return os.path.splitext(os.path.basename(d))[0] in LOCALES
    if "/Qt6/translations/" in d:
        return False
    base = os.path.basename(d)
    if base.startswith("libQt6") and ".so" in base:
        return base[len("libQt6"):].split(".so")[0] in QT_KEEP
    if "/PyQt6/" in d and base.startswith("Qt") and base.endswith(".so"):   # PyQt6 modules nobody imports
        return base.split(".")[0] in {"Qt" + k for k in QT_KEEP} | {"QtCore", "QtGui", "QtWidgets"}
    return True


a.binaries = [x for x in a.binaries if _keep(x[0])]
a.datas = [x for x in a.datas if _keep(x[0])]
pyz = PYZ(a.pure)

common = dict(
    name="UnstableAI-onefile" if ONEFILE else "UnstableAI",
    console=True,                 # from a terminal its output shows there; from the desktop shortcut nothing shows
    upx=False,
    strip=False,
)

if ONEFILE:
    exe = EXE(pyz, a.scripts, a.binaries, a.datas, [], runtime_tmpdir=None, **common)
else:
    exe = EXE(pyz, a.scripts, [], exclude_binaries=True, contents_directory="runtime", **common)
    coll = COLLECT(exe, a.binaries, a.datas, name="UnstableAI", upx=False, strip=False)
