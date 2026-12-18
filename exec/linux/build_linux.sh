#!/usr/bin/env bash
# ---------------------------------------------------------------------------------------------------
#  Builds the Linux version of UnstableAI: Python, the Qt WebEngine window (pywebview) and every
#  package inside - nothing to install where it runs.
#
#    ./build_linux.sh             out/UnstableAI/UnstableAI + runtime/ beside it, and
#                                 out/UnstableAI-linux-<arch>.tar.gz of that folder
#    ./build_linux.sh --onefile   also out/UnstableAI-linux-<arch>.run (one file to double-click; slower start:
#                                 it unpacks Qt each time)
#    ./build_linux.sh --clean     start over: a fresh build venv
#
#  Run it on Linux (or in WSL on Windows: build_linux_wsl.bat). It builds for the CPU and the glibc of
#  the system it runs on - build on the oldest distro you want to support (e.g. Ubuntu 22.04) and it runs
#  on newer ones too. The build venv and PyInstaller's work files go to ~/.cache/unstableai-build
#  (UAI_BUILD_DIR=... to change), so a Windows drive in WSL is only read from and written to at the end.
# ---------------------------------------------------------------------------------------------------
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
WORK="${UAI_BUILD_DIR:-$HOME/.cache/unstableai-build}"
VENV="$WORK/venv"
OUT="$HERE/out"
ONEFILE=0
for a in "$@"; do
  case "$a" in
    --onefile) ONEFILE=1 ;;
    --clean)   rm -rf "$WORK" ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "[build] unknown option: $a (see --help)"; exit 1 ;;
  esac
done

say()  { printf '\033[1;36m[build]\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31m[build]\033[0m %s\n' "$*" >&2; exit 1; }

# --- Python 3.10+ with venv ---------------------------------------------------------------------------
PY="${PYTHON:-}"
if [ -z "$PY" ]; then
  for c in python3.12 python3.11 python3.13 python3.10 python3; do
    if command -v "$c" >/dev/null 2>&1 && "$c" -c 'import sys; sys.exit(0 if sys.version_info[:2] >= (3, 10) else 1)' 2>/dev/null; then
      PY="$(command -v "$c")"; break
    fi
  done
fi
[ -n "$PY" ] || fail "Python 3.10 or newer not found. Ubuntu/Debian: sudo apt install python3 python3-venv"
say "Python: $PY ($("$PY" -c 'import platform; print(platform.python_version())'))"

mkdir -p "$WORK"
if [ ! -x "$VENV/bin/python" ]; then
  say "creating the build venv in $VENV ..."
  "$PY" -m venv "$VENV" || fail "could not create a venv. Ubuntu/Debian: sudo apt install python3-venv  (Fedora: it is built in)"
fi
VPY="$VENV/bin/python"

say "installing / updating packages (PyInstaller, Qt WebEngine, UnstableAI's requirements) ..."
"$VPY" -m pip install --disable-pip-version-check -q --upgrade pip
"$VPY" -m pip install --disable-pip-version-check -q --upgrade "pyinstaller>=6.6" pyinstaller-hooks-contrib
"$VPY" -m pip install --disable-pip-version-check -q -r "$ROOT/requirements.txt" "pywebview[qt]>=5.0"

# --- Qt WebEngine must load here, or PyInstaller can't collect it ---------------------------------------
if ! "$VPY" -c 'from PyQt6 import QtWebEngineWidgets, QtWebEngineCore' 2>/tmp/uai_qt_check.txt; then
  tail -n 3 /tmp/uai_qt_check.txt >&2
  fail "Qt WebEngine does not load - desktop libraries are missing. Ubuntu/Debian:
  sudo apt install libgl1 libegl1 libxkbcommon0 libxkbcommon-x11-0 libnss3 libxcomposite1 libxdamage1 \\
       libxrandr2 libxtst6 libxi6 libfontconfig1 libdbus-1-3 libxcb-cursor0 libxcb-icccm4 libxcb-keysyms1 \\
       libxcb-shape0 libxcb-xinerama0 libxshmfence1 libxkbfile1 libasound2t64   (libasound2 on Ubuntu 22.04)
Fedora: sudo dnf install mesa-libGL mesa-libEGL libxkbcommon-x11 nss libXcomposite libXdamage libXtst \\
       xcb-util-cursor xcb-util-wm xcb-util-keysyms alsa-lib"
fi

# --- build ----------------------------------------------------------------------------------------------
say "building - this takes a few minutes ..."
export UAI_ONEFILE=0
"$VPY" -m PyInstaller --noconfirm --clean --log-level WARN \
  --distpath "$WORK/dist" --workpath "$WORK/work" "$HERE/UnstableAI-linux.spec"
if [ "$ONEFILE" = 1 ]; then
  say "building the one-file version ..."
  UAI_ONEFILE=1 "$VPY" -m PyInstaller --noconfirm --log-level WARN \
    --distpath "$WORK/dist" --workpath "$WORK/work1" "$HERE/UnstableAI-linux.spec"
fi

DIST="$WORK/dist/UnstableAI"
[ -x "$DIST/UnstableAI" ] || fail "PyInstaller produced no $DIST/UnstableAI - see the messages above"

# desktop integration: icon + a script that adds UnstableAI to the applications menu
if [ -f "$ROOT/web/img/uai_icon.png" ]; then
  cp "$ROOT/web/img/uai_icon.png" "$DIST/unstableai.png"
else        # only the .ico: its largest picture
  "$VPY" -c 'import sys; from PIL import Image; im = Image.open(sys.argv[1]); im.size = max(im.info.get("sizes") or [im.size]); im.load(); im.save(sys.argv[2])' \
    "$ROOT/web/img/uai_icon.ico" "$DIST/unstableai.png" || echo "[build] no icon for the shortcut"
fi
cat > "$DIST/install_shortcut.sh" <<'EOS'
#!/usr/bin/env bash
# Adds UnstableAI to your applications menu (and, with --desktop, to the desktop). Run it again after
# moving this folder. ./install_shortcut.sh --remove takes the shortcut away again.
set -e
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APPS="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
FILE="$APPS/unstableai.desktop"
if [ "${1:-}" = "--remove" ]; then rm -f "$FILE" "$HOME/Desktop/unstableai.desktop"; echo "removed"; exit 0; fi
mkdir -p "$APPS"
cat > "$FILE" <<EOF
[Desktop Entry]
Type=Application
Name=UnstableAI
Comment=Image generation and editing on ComfyUI
Exec="$HERE/UnstableAI"
Path=$HERE
Icon=$HERE/unstableai.png
Terminal=false
Categories=Graphics;2DGraphics;RasterGraphics;
StartupWMClass=UnstableAI
EOF
chmod +x "$FILE"
if [ "${1:-}" = "--desktop" ] && [ -d "$HOME/Desktop" ]; then
  cp "$FILE" "$HOME/Desktop/"; chmod +x "$HOME/Desktop/unstableai.desktop"
  command -v gio >/dev/null && gio set "$HOME/Desktop/unstableai.desktop" metadata::trusted true 2>/dev/null || true
fi
command -v update-desktop-database >/dev/null && update-desktop-database "$APPS" 2>/dev/null || true
echo "UnstableAI added to the applications menu ($FILE)"
EOS
chmod +x "$DIST/install_shortcut.sh" "$DIST/UnstableAI"

# --- copy out --------------------------------------------------------------------------------------------
ARCH="$(uname -m)"
say "copying to $OUT ..."
mkdir -p "$OUT"
rm -rf "$OUT/UnstableAI"
cp -a "$DIST" "$OUT/UnstableAI"
tar -C "$WORK/dist" -czf "$WORK/UnstableAI-linux-$ARCH.tar.gz" UnstableAI
cp "$WORK/UnstableAI-linux-$ARCH.tar.gz" "$OUT/"
if [ "$ONEFILE" = 1 ] && [ -f "$WORK/dist/UnstableAI-onefile" ]; then
  cp "$WORK/dist/UnstableAI-onefile" "$OUT/UnstableAI-linux-$ARCH.run"; chmod +x "$OUT/UnstableAI-linux-$ARCH.run"
fi

echo
say "done:"
echo "   $OUT/UnstableAI/UnstableAI          (keep the runtime folder next to it)"
echo "   $OUT/UnstableAI-linux-$ARCH.tar.gz  (the same folder, to hand out)"
[ "$ONEFILE" = 1 ] && echo "   $OUT/UnstableAI-linux-$ARCH.run   (one file: double-click it; config/, outputs/, session/ appear beside it)"
echo "   On its first start it creates config/, outputs/ and session/ next to the program and asks where"
echo "   ComfyUI is. ./install_shortcut.sh in that folder adds it to the applications menu."
