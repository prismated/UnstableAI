#!/usr/bin/env bash
# Runs as "uai" inside UnstableAI-Ubuntu (from ubuntu_run.bat): puts the newest Linux build from out/ into
# ~/UnstableAI (your config/, outputs/ and session/ there stay) and starts it. Its window opens on the Windows desktop.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP="$HOME/UnstableAI"
OUT="$HERE/out"

src="$(ls -t "$OUT"/UnstableAI-linux-*.tar.gz 2>/dev/null | head -n1 || true)"
if [ -z "$src" ] && ls "$OUT"/parts/UnstableAI-linux-*.part* >/dev/null 2>&1; then     # only the copied parts
  src="$HOME/.cache/UnstableAI-linux.tar.gz"; mkdir -p "$HOME/.cache"
  [ "$src" -nt "$(ls -t "$OUT"/parts/* | head -n1)" ] || cat "$OUT"/parts/UnstableAI-linux-*.part* > "$src"
fi
if [ -z "$src" ] && [ ! -x "$APP/UnstableAI" ]; then
  echo "[run] no Linux build in $OUT - run build_linux_wsl.bat first"; exit 1
fi

if [ -n "$src" ] && { [ ! -f "$APP/.build" ] || [ "$src" -nt "$APP/.build" ]; }; then
  echo "[run] installing $(basename "$src") into $APP ..."
  rm -rf "$APP/runtime" "$APP/UnstableAI"
  mkdir -p "$APP"
  tar -xzf "$src" -C "$HOME"
  touch "$APP/.build"
fi

# first start: point it at the Linux ComfyUI (the setup window is still in Preferences > ComfyUI > Setup...)
if [ ! -f "$APP/config/config.json" ] && [ -f "$HOME/ComfyUI/main.py" ]; then
  mkdir -p "$APP/config"
  printf '{\n  "comfyui_path": "%s"\n}\n' "$HOME/ComfyUI" > "$APP/config/config.json"
fi

cd "$APP"
exec ./UnstableAI "$@"
