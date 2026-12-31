r"""Configuration and persisted UI state.

From source (run.bat): config.json, state.json, panels.json … sit next to run.bat.
As UnstableAI.exe: the app's own files are inside the exe's bundle (RES); next to the exe there is only
your data: config\ (config.json, panels.json, state.json, model_profiles.json, window storage), outputs\
and session\ (logs\ appears when ComfyUI's output is written to a file)."""
import json
import os
import shutil
import sys
from pathlib import Path

FROZEN = bool(getattr(sys, "frozen", False))
RES = Path(getattr(sys, "_MEIPASS", "")) if FROZEN else Path(__file__).resolve().parent.parent   # web/ etc.
ROOT = Path(sys.executable).resolve().parent if FROZEN else RES                                  # your data
CFG_DIR = ROOT / "config" if FROZEN else ROOT
CONFIG_PATH = CFG_DIR / "config.json"
STATE_PATH = CFG_DIR / "state.json"
PATH_PLACEHOLDER = "PATH HERE"      # comfyui_path in a new config: not set yet (UnstableAI asks for it)

DEFAULTS = {
    # Address of the running ComfyUI instance.
    "comfy_url": "http://127.0.0.1:8188",
    # Where this app listens. Port 0 = pick a free one.
    "host": "127.0.0.1",
    "port": 7801,
    # "webview"  stand-alone window (pywebview)
    # "app"      chromeless Edge/Chrome window (--app=)
    # "browser"  tab in the default browser (or "browser_path" if set)
    # "none"     server only; open the printed URL yourself
    "ui_mode": "webview",
    "browser_path": "",
    "window": {"width": 1680, "height": 1020, "maximized": False},
    "start_maximized": True,        # open the main window maximized after the splash screen
    "ui_scale": 1.0,                # interface scale (Preferences > Interface), e.g. 1.5 on 4K screens
    # Generated images, masks and metadata. Relative paths are inside the project folder.
    "output_dir": "outputs",
    "save_generations": True,
    "save_init_and_mask": True,
    # Live preview while sampling: "auto" (TAESD if installed, else latent2rgb), "taesd", "latent2rgb",
    # "default" (whatever ComfyUI was started with) or "none".
    "preview_method": "auto",
    # ControlNet lists: also the models that are not among the recommended ones
    "show_other_controlnets": False,
    # Program for File > Edit externally (Photoshop, Affinity Photo, Krita, GIMP...). Empty = the program
    # Windows opens .psd files with.
    "external_editor": "",
    "model_store": "",           # Manager › Folders: big models (MiniMax H3) are downloaded here and linked into ComfyUI
    "blender_path": "",          # 3D View › Blender: blender.exe (empty = found automatically)
    # Session: all tabs (with layers) are saved every few seconds of changes and on exit, and restored at start.
    "session_autosave_seconds": 60,
    # Preferences > Memory: keep the last N model sets loaded (in RAM) so switching back skips the disk
    "keep_models_in_ram": False,
    "keep_models_count": 2,
    # ComfyUI started by UnstableAI when it is not running (see app/launcher.py): the ComfyUI folder (with
    # main.py), the portable folder (with python_embeded), or a .bat / .exe that starts it.
    "comfyui_path": PATH_PLACEHOLDER if FROZEN else "",
    "comfyui_args": "",             # extra arguments, e.g. "--lowvram" (read from a running ComfyUI)
    "comfyui_args_detected": "",    # the arguments read last time (comfyui_args is kept in step while equal)
    "comfyui_autostart": True,
    "comfyui_console": False,       # False: output to logs/comfyui.log (last line on the splash screen)
    "comfyui_output_in_console": True,   # show ComfyUI's output in UnstableAI's own console window
    "comfyui_keep_running": False,  # False: the ComfyUI started here stops when UnstableAI closes
    "comfyui_start_timeout": 900,   # seconds the splash waits for it
    # Manager (File > Manager): models / node packs UnstableAI needs
    "hf_token": "",                 # Hugging Face access token (for repos whose licence you accepted)
    "civitai_key": "",              # Civitai API key (for files that need a login)
    "manager_reminders": 2,         # opens by itself on this many starts while basic models are missing
    "manager_skip_families": [],    # families marked "not needed" (no reminders for them)
    "manager_located": {},          # slot id -> a file you located for it
    "nodes_updated": {},            # node pack id -> why it was updated last (asked once per reason)
    "extra_model_roots": [],        # other ComfyUI folders whose models/ this ComfyUI also reads
    "extra_model_dirs": {},         # kind -> [your own folders] (diffusion_models, loras, text_encoders, vae, controlnet …)
    "splash": True,
    "splash_screen": "current",     # "current" or "legacy": the page in web/splash (Preferences > Interface)
    "splash_seconds": 5,            # splash time when ComfyUI is already running
    # Used by tools/bootstrap.py when the default package index fails.
    "pip_mirrors": [
        "https://pypi.org/simple",
        "https://mirrors.aliyun.com/pypi/simple/",
        "https://pypi.tuna.tsinghua.edu.cn/simple",
    ],
}


def _merge(base, over):
    out = dict(base)
    for k, v in (over or {}).items():
        out[k] = _merge(base[k], v) if isinstance(v, dict) and isinstance(base.get(k), dict) else v
    return out


# Developer flags: never written by the app; add them to config.json by hand to turn a tab type on.
#   "dream": true       - the Dream Machine tab
#   "dreamdebug": true  - the Dream Debug tab
#   "mascot": true      - Unstable-chan and everything of hers (File menu items, her console, her settings);
#                         read when UnstableAI starts. "mascot_output_in_console" is hers too and only kept with it.
DEV_FLAGS = ("dream", "dreamdebug", "mascot")


def truthy(v):
    return v is True or (isinstance(v, (int, float)) and v == 1) or (isinstance(v, str) and v.strip().lower() in ("true", "1", "yes", "on"))


def dev_flag(name):
    """A developer flag, read fresh from config.json (editing the file + reloading the page is enough)."""
    try:
        user = json.loads(CONFIG_PATH.read_text(encoding="utf-8")) if CONFIG_PATH.exists() else {}
    except Exception:  # noqa: BLE001
        return False
    return truthy(user.get(name))


def _version():
    """The version baked into a built program (exec\\build_exe.bat / exec/linux/build_linux.sh copy version.json
    from the project folder into it). Run from the source folder: "dev"."""
    if not FROZEN:
        return "dev"
    try:
        v = json.loads((RES / "version.json").read_text(encoding="utf-8")).get("version")
    except (OSError, ValueError, AttributeError):
        return "dev"
    return str(v).strip() or "dev"


VERSION = _version()


def _in_wsl():
    try:
        return os.name != "nt" and "microsoft" in Path("/proc/version").read_text().lower()
    except OSError:
        return False


IN_WSL = _in_wsl()
# In WSL the Linux side shares 127.0.0.1 with Windows (WSL forwards its ports). With the same ports the Windows
# UnstableAI would find the Linux ComfyUI on 8188 (without your Windows node packs) and use it - so the Linux
# side uses its own: ComfyUI 8189, UnstableAI 7802.
WSL_PORTS = {"comfy_url": "http://127.0.0.1:8189", "port": 7802}


def load():
    user = {}
    if CONFIG_PATH.exists():
        try:
            user = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
        except Exception as e:  # noqa: BLE001
            print(f"[config] config.json is not valid JSON ({e}); using defaults")
    stale = [k for k in DEV_FLAGS if k in user and not truthy(user[k])]   # "dreamdebug": false from older versions
    if "mascot_output_in_console" in user and not truthy(user.get("mascot")):   # written by older versions for everyone
        stale.append("mascot_output_in_console")
    for k in stale:
        user.pop(k)
    wsl_moved = False
    if IN_WSL:
        for k, v in WSL_PORTS.items():
            if user.get(k, DEFAULTS[k]) == DEFAULTS[k]:
                user[k] = v
                wsl_moved = True
    cfg = _merge(DEFAULTS, user)
    # write the file when it is new or lacks settings added in later versions (your values are kept),
    # so every option can be found and edited in config.json with a text editor
    if not CONFIG_PATH.exists() or stale or wsl_moved or (user and any(k not in user for k in DEFAULTS)):
        try:
            save(cfg)
        except OSError as e:
            print(f"[config] could not update config.json ({e})")
    return cfg


def comfy_path(cfg):
    """comfyui_path as set, or "" while it is empty / still the "PATH HERE" placeholder."""
    p = (cfg.get("comfyui_path") or "").strip().strip('"')
    return "" if p.upper() == PATH_PLACEHOLDER else p


def comfy_path_ok(cfg):
    """True when comfyui_path points at something that can start ComfyUI (a folder with main.py, the
    portable folder with ComfyUI inside, or a .bat / .cmd / .exe / .py)."""
    p = comfy_path(cfg)
    if not p:
        return False
    try:
        q = Path(os.path.expandvars(os.path.expanduser(p)))
        return q.is_file() or (q / "main.py").is_file() or (q / "ComfyUI" / "main.py").is_file()
    except OSError:
        return False


def self_command(*args):
    """argv that runs this program again with `args` (the exe itself, or python -m app.main)."""
    return [sys.executable, *args] if FROZEN else [sys.executable, "-m", "app.main", *args]


def python_code_command(code):
    """argv that runs a snippet of Python: python -c …, or the exe with --run-code … (no Python next to it)."""
    return [sys.executable, "--run-code", code] if FROZEN else [sys.executable, "-c", code]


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


NO_WINDOW = {"creationflags": 0x08000000} if os.name == "nt" else {}


def ensure_user_dirs():
    """The exe's first start: create the user-data folders and files next to it."""
    for d in (CFG_DIR, ROOT / "outputs", ROOT / "session"):
        d.mkdir(parents=True, exist_ok=True)
    panels = CFG_DIR / "panels.json"
    if not panels.exists():
        panels.write_text("{}", encoding="utf-8")


def save(cfg):
    cfg = {k: v for k, v in cfg.items() if k not in DEV_FLAGS}
    try:                                     # developer flags: kept as they are in the file (added by hand), only when on
        disk = json.loads(CONFIG_PATH.read_text(encoding="utf-8")) if CONFIG_PATH.exists() else {}
        cfg.update({k: disk[k] for k in DEV_FLAGS if k in disk and truthy(disk[k])})
    except Exception:  # noqa: BLE001
        pass
    CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    CONFIG_PATH.write_text(json.dumps(cfg, indent=2), encoding="utf-8")


def output_dir(cfg):
    p = Path(cfg.get("output_dir") or "outputs")
    if not p.is_absolute():
        p = ROOT / p
    p.mkdir(parents=True, exist_ok=True)
    return p


MODE_FOLDERS = {"canvas": "Canvas", "generate": "Generate", "upscale": "Upscale", "restore": "Restoration", "dream": "Dream", "view3d": "3D View"}


def day_dir(cfg, mode, stamp):
    """Where a new result goes: outputs/<day>/<mode>, e.g. outputs/2026-12-31/Canvas."""
    p = output_dir(cfg) / stamp.strftime("%Y-%m-%d") / MODE_FOLDERS.get(mode or "canvas", "Canvas")
    p.mkdir(parents=True, exist_ok=True)
    return p


def load_state():
    try:
        return json.loads(STATE_PATH.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return {}


def save_state(state):
    STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
    STATE_PATH.write_text(json.dumps(state, indent=1), encoding="utf-8")
