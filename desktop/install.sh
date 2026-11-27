#!/usr/bin/env bash
# Make Local Video Player the default video app (GNOME / any XDG desktop).
#   ./install.sh            install and set as default for video files
#   ./install.sh --uninstall  remove and restore the previous default apps
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
APPS="$HOME/.local/share/applications"
BIN="$HOME/.local/bin"
ICON_DIR="$HOME/.local/share/icons/hicolor/128x128/apps"
CONF="$HOME/.config/local-video-player"
DESKTOP="local-video-player.desktop"
MIMES="video/mp4 video/x-matroska video/webm video/quicktime video/x-m4v video/ogg video/mp2t video/x-msvideo video/3gpp video/mpeg"

if [ "${1:-}" = "--uninstall" ]; then
  if [ -f "$CONF/previous-defaults" ]; then
    while read -r mime app; do [ -n "$app" ] && xdg-mime default "$app" "$mime"; done < "$CONF/previous-defaults"
    echo "Restored previous default apps."
  fi
  rm -f "$APPS/$DESKTOP" "$BIN/lvp-open" "$ICON_DIR/local-video-player.png"
  update-desktop-database "$APPS" 2>/dev/null || true
  echo "Local Video Player desktop integration removed."
  exit 0
fi

mkdir -p "$APPS" "$BIN" "$ICON_DIR" "$CONF"
install -m 755 "$HERE/lvp-open" "$BIN/lvp-open"
install -m 644 "$HERE/../icons/icon128.png" "$ICON_DIR/local-video-player.png"
EXT_ID="$(grep -o 'EXT_ID="[a-p]*"' "$HERE/lvp-open" | cut -d'"' -f2)"

cat > "$APPS/$DESKTOP" <<DESK
[Desktop Entry]
Type=Application
Name=Local Video Player
GenericName=Video Player
Comment=Play videos with subtitles, dual audio and auto subtitle sync (Brave)
Exec=$BIN/lvp-open %U
Icon=local-video-player
Terminal=false
Categories=AudioVideo;Video;Player;
MimeType=$(echo $MIMES | tr ' ' ';');
StartupWMClass=crx_$EXT_ID
DESK

# Remember current defaults once, so --uninstall can restore them
if [ ! -f "$CONF/previous-defaults" ]; then
  for m in $MIMES; do echo "$m $(xdg-mime query default "$m" 2>/dev/null)"; done > "$CONF/previous-defaults"
fi
for m in $MIMES; do xdg-mime default "$DESKTOP" "$m"; done
update-desktop-database "$APPS" 2>/dev/null || true

echo "Installed. Video files now open in Local Video Player."
echo
echo "One-time Brave setup (if not done yet):"
echo "  1. brave://extensions -> Local Video Player -> Details -> enable 'Allow access to file URLs'"
echo "  2. For dual audio: brave://flags/#enable-experimental-web-platform-features -> Enabled, relaunch"
echo
echo "Undo any time with: $HERE/install.sh --uninstall"
