#!/usr/bin/env bash
# Runs as "uai" inside UnstableAI-Ubuntu (from ubuntu_setup.bat): a brand-new ComfyUI in ~/ComfyUI with its own
# venv and PyTorch for the GPU. Running it again keeps what is there and only adds what is missing.
# Models: UnstableAI's Manager downloads them into ~/ComfyUI/models (inside the Linux disk file).
set -euo pipefail
D="$HOME/ComfyUI"

if [ ! -f "$D/main.py" ]; then
  echo "[comfyui] downloading ComfyUI ..."
  git clone --depth 1 https://github.com/comfyanonymous/ComfyUI "$D"
fi
cd "$D"
[ -x venv/bin/python ] || python3 -m venv venv
PY="$D/venv/bin/python"
"$PY" -m pip install --disable-pip-version-check -q --upgrade pip

# PyTorch for the CUDA version the Windows NVIDIA driver offers. WSL passes the GPU through as /dev/dxg with the
# driver's libraries in /usr/lib/wsl/lib (nvidia-smi among them) - nothing NVIDIA is installed in Linux itself.
export PATH="$PATH:/usr/lib/wsl/lib"
SMI="$(command -v nvidia-smi || true)"
CUDA=""; [ -n "$SMI" ] && CUDA="$("$SMI" 2>/dev/null | sed -n 's/.*CUDA Version: *\([0-9]*\.[0-9]*\).*/\1/p' | head -n1)"
idx="cpu"
if [ -n "$CUDA" ]; then
  maj="${CUDA%%.*}"; min="${CUDA#*.}"; v=$((maj * 100 + min))
  if   [ "$v" -ge 1208 ]; then idx="cu128"
  elif [ "$v" -ge 1206 ]; then idx="cu126"
  elif [ "$v" -ge 1204 ]; then idx="cu124"
  else idx="cu121"; fi
  echo "[comfyui] GPU: $("$SMI" --query-gpu=name --format=csv,noheader 2>/dev/null | head -n1) - driver CUDA $CUDA -> PyTorch $idx"
elif [ -e /dev/dxg ] && ls /usr/lib/wsl/lib/libcuda.so* >/dev/null 2>&1; then
  idx="cu128"
  echo "[comfyui] WSL GPU found (nvidia-smi did not answer) - PyTorch $idx"
else
  echo "[comfyui] NO NVIDIA GPU visible in WSL (/dev/dxg: $([ -e /dev/dxg ] && echo yes || echo no), /usr/lib/wsl/lib: $(ls /usr/lib/wsl/lib 2>/dev/null | wc -l) files)."
  echo "[comfyui] Update the Windows NVIDIA driver, run  wsl --update  and  wsl --shutdown , then ubuntu_setup.bat again."
  echo "[comfyui] Installing PyTorch for the CPU for now (ComfyUI then needs --cpu)."
fi
have="$("$PY" -c 'import torch; print(torch.version.cuda or "cpu")' 2>/dev/null || echo none)"
if [ "$have" = none ] || { [ "$idx" != cpu ] && [ "$have" = cpu ]; }; then
  [ "$have" = cpu ] && echo "[comfyui] the installed PyTorch has no CUDA - replacing it"
  echo "[comfyui] installing PyTorch ($idx, a few GB) ..."
  "$PY" -m pip install --disable-pip-version-check --force-reinstall torch torchvision torchaudio --index-url "https://download.pytorch.org/whl/$idx"
else
  echo "[comfyui] PyTorch already there (CUDA: $have)"
fi
echo "[comfyui] installing ComfyUI's packages ..."
"$PY" -m pip install --disable-pip-version-check -q -r requirements.txt

"$PY" - <<'EOF'
import torch
ok = torch.cuda.is_available()
print("[comfyui] PyTorch", torch.__version__, "- CUDA:", ("yes, " + torch.cuda.get_device_name(0)) if ok else "no (CPU only)")
EOF
echo "[comfyui] ComfyUI ready in $D"
