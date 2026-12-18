#!/usr/bin/env bash
# ---------------------------------------------------------------
#  UnstableAI launcher for Linux (from the source folder; the built program is exec/linux/build_linux.sh)
#    ./run.sh                 start with the mode from config.json
#    ./run.sh --browser       open in the default browser
#    ./run.sh --webview       open in a stand-alone window (Qt WebEngine)
#    ./run.sh --app           open as a chromeless Chrome/Chromium window
#    ./run.sh --no-ui         server only
#    ./run.sh --reinstall     rebuild the venv packages
#  Its packages go to venv-linux/ (venv/ is the Windows one when the folder is shared).
# ---------------------------------------------------------------
set -e
cd "$(dirname "${BASH_SOURCE[0]}")"
VENV="venv-linux"

PY=""
for c in python3.12 python3.11 python3.13 python3.10 python3; do
  if command -v "$c" >/dev/null 2>&1 && "$c" -c 'import sys; sys.exit(0 if sys.version_info[:2] >= (3, 10) else 1)' 2>/dev/null; then
    PY="$(command -v "$c")"; break
  fi
done
if [ -z "$PY" ]; then
  echo "[setup] Python 3.10+ not found. Ubuntu/Debian: sudo apt install python3 python3-venv   Fedora: sudo dnf install python3"
  exit 1
fi

FRESH=0
if [ ! -x "$VENV/bin/python" ]; then
  echo "[setup] creating $VENV with $PY ..."
  "$PY" -m venv "$VENV" || { echo "[setup] venv failed. Ubuntu/Debian: sudo apt install python3-venv"; exit 1; }
  FRESH=1
fi
case " $* " in *" --reinstall "*) FRESH=1 ;; esac
if [ "$FRESH" = 1 ]; then
  echo "[setup] installing packages ..."
  "$VENV/bin/python" -m pip install --disable-pip-version-check -q --upgrade pip
  "$VENV/bin/python" -m pip install --disable-pip-version-check -q -r requirements.txt
  # the stand-alone window: Qt WebEngine. Not fatal - without it UnstableAI opens in the browser.
  "$VENV/bin/python" -m pip install --disable-pip-version-check -q "pywebview[qt]>=5.0" \
    || echo "[setup] the stand-alone window could not be installed - UnstableAI will open in the browser"
fi

ARGS=()
for a in "$@"; do [ "$a" = "--reinstall" ] || ARGS+=("$a"); done
exec "$VENV/bin/python" -m app.main "${ARGS[@]}"
