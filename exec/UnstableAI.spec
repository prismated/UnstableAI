# PyInstaller recipe for UnstableAI.exe - run build_exe.bat, not this file directly.
#   default: one file, exec\UnstableAI.exe - Python, WebView and every package inside the exe (it unpacks them
#            to a temporary folder while it runs; started again by itself it reuses that folder)
#   build_exe.bat folder: exec\UnstableAI\UnstableAI.exe + runtime\ beside it (no unpacking, starts a bit faster)
# Next to the exe UnstableAI creates only your data: config\ (config.json, panels.json …), outputs\, session\.
import os
from PyInstaller.utils.hooks import collect_all, collect_submodules

ROOT = os.path.abspath(os.path.join(SPECPATH, ".."))
ONEFILE = os.environ.get("UAI_FOLDER") != "1"
ICON = os.path.join(ROOT, "web", "img", "uai_icon.ico")

datas = [(os.path.join(ROOT, "web"), "web"),
         # Danbooru tag list (Dream Machine), bundled ComfyUI workflows (Manager › Workflows)
         (os.path.join(ROOT, "app", "data"), os.path.join("app", "data")),
         # UnstableAI's own ComfyUI nodes (Manager › Node packs copies them into ComfyUI)
         (os.path.join(ROOT, "comfy_nodes"), "comfy_nodes")]
binaries = []
hidden = (collect_submodules("app") + collect_submodules("uvicorn")
          + ["tkinter", "tkinter.filedialog", "websocket", "multipart", "anyio._backends._asyncio"])
# the stand-alone window: pywebview + its WebView2 bridge (pythonnet / clr_loader) with their DLLs and scripts
for pkg in ("webview", "clr_loader", "pythonnet", "clr", "proxy_tools", "bottle"):
    try:
        d, b, h = collect_all(pkg)
        datas += d; binaries += b; hidden += h
    except Exception as e:  # noqa: BLE001
        print(f"[spec] {pkg}: {e}")

a = Analysis(
    [os.path.join(SPECPATH, "unstableai.py")],
    pathex=[ROOT],
    datas=datas,
    binaries=binaries,
    hiddenimports=hidden,
    excludes=["matplotlib", "IPython", "pytest", "scipy", "pandas", "torch", "PyQt5", "PyQt6", "PySide2", "PySide6"],
    noarchive=False,
)
pyz = PYZ(a.pure)

common = dict(
    name="UnstableAI",
    icon=ICON,
    console=True,                 # UnstableAI hides its console at start and keeps it minimized (ComfyUI's output)
    hide_console="hide-early",    # no console flash when it starts
    upx=False,
    disable_windowed_traceback=False,
)

if ONEFILE:
    exe = EXE(pyz, a.scripts, a.binaries, a.datas, [], runtime_tmpdir=None, **common)
else:
    exe = EXE(pyz, a.scripts, [], exclude_binaries=True, contents_directory="runtime", **common)
    coll = COLLECT(exe, a.binaries, a.datas, name="UnstableAI", upx=False)
