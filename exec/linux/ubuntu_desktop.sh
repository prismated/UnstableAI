#!/usr/bin/env bash
# Runs as "uai" inside UnstableAI-Ubuntu (from ubuntu_desktop.bat): the desktop (Xfce in Ubuntu's look - menu,
# panels, taskbar, wallpaper, file manager, terminal) in a window on Windows.
#  - the newest out/*.run (build_linux_wsl.bat --onefile) is put on the desktop, ready to double-click
#  - anything you drop on the desktop that is a .run gets "executable" right away
#  - closing the window (or Log Out in the menu) ends the desktop
# UAI_DESKTOP_SIZE=1920x1080 ubuntu_desktop.bat  sets the starting size (the window can be resized).
# Logs: exec\linux\logs\desktop-xephyr.log and desktop-xfce.log
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DESK="$HOME/Desktop"

if ! command -v Xephyr >/dev/null || ! command -v startxfce4 >/dev/null || [ ! -d /usr/share/themes/Yaru-dark ]; then
  sudo bash "$HERE/ubuntu_desktop_install.sh"
fi

mkdir -p "$DESK"
src="$(ls -t "$HERE"/out/*.run 2>/dev/null | head -n1 || true)"
if [ -n "$src" ]; then
  dst="$DESK/$(basename "$src")"
  if [ ! -f "$dst" ] || [ "$src" -nt "$dst" ]; then
    echo "[desktop] putting $(basename "$src") on the desktop ..."
    cp "$src" "$dst"; chmod +x "$dst"
  fi
else
  echo "[desktop] no .run in out\\ yet - build_linux_wsl.bat --onefile makes one (or drop yours on the desktop)"
fi

# .run files dropped on the desktop (e.g. from Windows Explorer: \\wsl.localhost\UnstableAI-Ubuntu\home\uai\Desktop)
# arrive without the "executable" flag - give it to them
chmod +x "$DESK"/*.run 2>/dev/null || true
( inotifywait -m -q -e close_write -e moved_to --format '%f' "$DESK" 2>/dev/null | while read -r f; do
    case "$f" in *.run|*.AppImage) chmod +x "$DESK/$f" 2>/dev/null || true ;; esac
  done ) &
WATCH=$!

# Thunar / the desktop: double-click runs executables (instead of asking)
mkdir -p "$HOME/.config/xfce4/xfconf/xfce-perchannel-xml"
T="$HOME/.config/xfce4/xfconf/xfce-perchannel-xml/thunar.xml"
[ -f "$T" ] || cat > "$T" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<channel name="thunar" version="1.0">
  <property name="misc-exec-shell-scripts-by-default" type="bool" value="true"/>
</channel>
EOF

# Ubuntu's look, set once on the first start (change it later in Settings > Appearance / Desktop)
mkdir -p "$HOME/.config/autostart" "$HOME/.local/bin"
LOOK="$HOME/.local/bin/uai-ubuntu-look"
cat > "$LOOK" <<'EOS'
#!/usr/bin/env bash
[ -f "$HOME/.config/uai-ubuntu-look.done" ] && exit 0
sleep 3
q() { xfconf-query -c "$1" -p "$2" -n -t "$3" -s "$4" 2>/dev/null || xfconf-query -c "$1" -p "$2" -s "$4"; }
q xsettings /Net/ThemeName string Yaru-dark
q xsettings /Net/IconThemeName string Yaru
q xsettings /Gtk/FontName string "Ubuntu 11"
q xsettings /Gtk/MonospaceFontName string "Ubuntu Mono 13"
q xfwm4 /general/theme string Yaru-dark
q xfwm4 /general/title_font string "Ubuntu Bold 11"
WP=/usr/share/backgrounds/Numbat_wallpaper_dimmed_3480x2160.png
[ -f "$WP" ] || WP="$(ls /usr/share/backgrounds/*.png 2>/dev/null | head -n1)"
for p in $(xfconf-query -c xfce4-desktop -l 2>/dev/null | grep '/last-image$'); do
  xfconf-query -c xfce4-desktop -p "$p" -s "$WP"
  xfconf-query -c xfce4-desktop -p "${p%/last-image}/image-style" -n -t int -s 5 2>/dev/null || true
done
touch "$HOME/.config/uai-ubuntu-look.done"
EOS
chmod +x "$LOOK"
cat > "$HOME/.config/autostart/uai-ubuntu-look.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Ubuntu look (first start)
Exec=$LOOK
NoDisplay=true
EOF

LOGS="$HERE/logs"; mkdir -p "$LOGS" 2>/dev/null || LOGS=/tmp
# a free display number (WSLg's own is :0; /tmp/.X11-unix may be read-only there, so ask the servers themselves)
n=5; while DISPLAY=":$n" xset q >/dev/null 2>&1 && [ "$n" -lt 30 ]; do n=$((n + 1)); done
D=":$n"
# XEPHYR_NO_SHM: WSLg's X server runs in a separate system VM and can't see this Linux's shared memory - with it,
# Xephyr's picture never arrives and the window stays black
XEPHYR_NO_SHM=1 Xephyr "$D" -screen "${UAI_DESKTOP_SIZE:-1600x900}" -resizeable -title "UnstableAI-Ubuntu" -ac -br \
  -no-host-grab -noreset -nolisten tcp >"$LOGS/desktop-xephyr.log" 2>&1 &
XP=$!
up=0; for _ in $(seq 100); do DISPLAY="$D" xset q >/dev/null 2>&1 && { up=1; break; }; kill -0 "$XP" 2>/dev/null || break; sleep 0.1; done
if [ "$up" != 1 ]; then
  echo "[desktop] the desktop window (Xephyr) did not start:"; tail -n 15 "$LOGS/desktop-xephyr.log"; exit 1
fi

cleanup() { kill "$WATCH" "$XP" 2>/dev/null || true; pkill -P "$WATCH" 2>/dev/null || true; }
trap cleanup EXIT

export DISPLAY="$D"
# keep the desktop away from WSLg's own Wayland display: GTK finds "wayland-0" in WSLg's runtime folder even
# without WAYLAND_DISPLAY, and Xfce then hands "wayland-0" to all its programs instead of this window
unset WAYLAND_DISPLAY
export GDK_BACKEND=x11 QT_QPA_PLATFORM=xcb
export XDG_RUNTIME_DIR="/tmp/uai-runtime-$(id -u)"
mkdir -p "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR"
export XDG_SESSION_TYPE=x11 XDG_CURRENT_DESKTOP=XFCE XDG_SESSION_DESKTOP=xfce
# the window inside the desktop draws without the GPU (Xephyr has none); ComfyUI still uses CUDA
export QTWEBENGINE_CHROMIUM_FLAGS="${QTWEBENGINE_CHROMIUM_FLAGS:---disable-gpu}" LIBGL_ALWAYS_SOFTWARE=1
echo "[desktop] desktop started in a window - close it to end"
t0=$SECONDS
dbus-launch --exit-with-session startxfce4 >"$LOGS/desktop-xfce.log" 2>&1 || true
if [ $((SECONDS - t0)) -lt 15 ]; then         # ended right away: show why
  echo "[desktop] the desktop ended after $((SECONDS - t0)) s - last lines of $LOGS/desktop-xfce.log:"
  tail -n 25 "$LOGS/desktop-xfce.log"; exit 1
fi
