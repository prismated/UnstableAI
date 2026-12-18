#!/usr/bin/env bash
# Runs as root inside UnstableAI-Ubuntu (from ubuntu_desktop.bat, once): a light desktop - Xfce (the desktop of
# Xubuntu) in Ubuntu's own look (Yaru theme and icons, Ubuntu font, the 24.04 wallpaper), shown in a window on
# Windows through Xephyr. About 450 MB. GNOME's full Ubuntu desktop needs systemd
# and several GB, Xfce does the same job here: desktop, file manager, terminal, double-click to run.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
echo "[desktop] installing the Xfce desktop ..."
apt-get update -q
apt-get install -y -q --no-install-recommends \
  xserver-xephyr xauth x11-xserver-utils dbus-x11 at-spi2-core \
  xfce4-session xfwm4 xfce4-panel xfdesktop4 xfce4-settings xfconf thunar thunar-volman xfce4-terminal \
  xfce4-appfinder mousepad ristretto xdg-utils inotify-tools \
  adwaita-icon-theme elementary-xfce-icon-theme gnome-themes-extra librsvg2-common \
  fonts-noto-core \
  yaru-theme-gtk yaru-theme-icon fonts-ubuntu ubuntu-wallpapers-noble
apt-get clean
echo "[desktop] desktop installed"
