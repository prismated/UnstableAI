#!/usr/bin/env bash
# Runs as root inside UnstableAI-Ubuntu (from ubuntu_setup.bat): user "uai", WSL settings, libraries.
set -euo pipefail
U=uai
export DEBIAN_FRONTEND=noninteractive

# WSL settings: log in as uai, keep Windows' PATH (and its Python) out, no systemd (lighter, starts faster)
cat > /etc/wsl.conf <<EOF
[user]
default=$U

[interop]
appendWindowsPath=false

[boot]
systemd=false
EOF
# no "create a user" questions on the first start
if [ -f /etc/wsl-distribution.conf ]; then sed -i '/^command *= *\/usr\/lib\/wsl\/wsl-setup/d' /etc/wsl-distribution.conf; fi

if ! id "$U" >/dev/null 2>&1; then
  if getent passwd 1000 >/dev/null; then useradd -m -s /bin/bash "$U"; else useradd -m -u 1000 -s /bin/bash "$U"; fi
fi
usermod -aG sudo,video,render "$U" 2>/dev/null || usermod -aG sudo,video "$U"
echo "$U ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/90-uai && chmod 440 /etc/sudoers.d/90-uai

echo "[ubuntu] installing libraries ..."
apt-get update -q
apt-get install -y -q --no-install-recommends \
  ca-certificates curl git tar gzip xz-utils sudo \
  python3 python3-venv python3-dev python3-pip build-essential \
  fonts-dejavu-core fonts-liberation fontconfig \
  libgl1 libegl1 libgbm1 libdrm2 libglib2.0-0 libnss3 libdbus-1-3 libfontconfig1 libasound2t64 \
  libxkbcommon0 libxkbcommon-x11-0 libxcomposite1 libxdamage1 libxrandr2 libxtst6 libxi6 libxshmfence1 libxkbfile1 \
  libxcb-cursor0 libxcb-icccm4 libxcb-keysyms1 libxcb-shape0 libxcb-xinerama0 libxcb-randr0 \
  libxcb-render-util0 libxcb-image0 libxcb-xkb1 \
  libwayland-client0 libwayland-cursor0 libwayland-egl1
apt-get clean
echo "[ubuntu] Linux ready (user $U)"
