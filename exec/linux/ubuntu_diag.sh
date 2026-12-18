#!/usr/bin/env bash
# Runs as "uai" inside UnstableAI-Ubuntu (from ubuntu_diag.bat): collects what is needed to see why ComfyUI or
# UnstableAI doesn't start, into exec\linux\logs\diag.txt (plus copies of UnstableAI's logs and config).
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="$HERE/logs"; mkdir -p "$OUT"
R="$OUT/diag.txt"
exec > >(tee "$R") 2>&1
echo "=== $(date) ==="
echo "--- system";  uname -a; cat /etc/os-release | head -2; echo "user $(id)"; free -g | head -2; df -h ~ | tail -1
echo "--- GPU";     (nvidia-smi || /usr/lib/wsl/lib/nvidia-smi) 2>&1 | head -15
echo "--- display"; echo "DISPLAY=$DISPLAY WAYLAND_DISPLAY=$WAYLAND_DISPLAY XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR"
C="$HOME/ComfyUI"
echo "--- ComfyUI at $C"; ls "$C" 2>&1 | head -40
if [ -x "$C/venv/bin/python" ]; then
  "$C/venv/bin/python" -V
  "$C/venv/bin/python" - <<'PY' 2>&1
import importlib
try:
    import torch
    print("torch", torch.__version__, "cuda build", torch.version.cuda, "available", torch.cuda.is_available())
    if torch.cuda.is_available(): print("gpu", torch.cuda.get_device_name(0))
except Exception as e:
    print("torch FAILED:", e)
for m in ("aiohttp", "safetensors", "transformers", "comfy_aimdo", "av", "yaml", "PIL"):
    try:
        importlib.import_module(m); print("ok", m)
    except Exception as e:
        print("MISSING", m, "-", e)
PY
  echo "--- ComfyUI test start (up to 3 min, exits by itself)"
  ( cd "$C" && timeout 180 venv/bin/python main.py --quick-test-for-ci 2>&1; echo "exit code: $?" ) | tail -n 60
else
  echo "NO venv/bin/python in $C - ubuntu_setup.bat did not finish the ComfyUI part"
fi
echo "--- UnstableAI installs"
for d in "$HOME/Apps/UnstableAI" "$HOME/UnstableAI" "$HOME/Desktop" "$HOME"; do
  [ -d "$d/config" ] || continue
  n="$(echo "$d" | tr '/' '_')"
  echo "* $d"; ls "$d" | head; echo "config.json:"; cat "$d/config/config.json" 2>/dev/null
  for f in "$d"/logs/*.log; do [ -f "$f" ] && tail -n 400 "$f" > "$OUT/uai$n-$(basename "$f")" && echo "copied $(basename "$f")"; done
done
echo "--- port 8188"; (curl -s -m 3 http://127.0.0.1:8188/system_stats | head -c 400) || echo "nothing answers on 8188"
echo; echo "=== written to exec\\linux\\logs ==="
