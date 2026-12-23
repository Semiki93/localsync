#!/bin/sh
# Installs LocalSync for the current user, without administrator rights. "./install.sh --remove" uninstalls it.
set -e
here=$(dirname "$(readlink -f "$0")")
app="$HOME/.local/opt/localsync"
menu="${XDG_DATA_HOME:-$HOME/.local/share}/applications/localsync.desktop"
link="$HOME/.local/bin/localsync"

pkill -f "^$app/node " || true
rm -rf "$app"
if [ "$1" = "--remove" ]; then
  rm -f "$menu" "$link"
  echo "LocalSync is removed. Your backups and settings are still there."
  exit 0
fi

mkdir -p "$app" "$(dirname "$menu")" "$(dirname "$link")"
cp -R "$here/app/." "$app/"
ln -sf "$app/localsync" "$link"
cat > "$menu" <<EOF
[Desktop Entry]
Type=Application
Name=LocalSync
Comment=Private phone-to-PC backup over your own network
Exec="$app/localsync"
Icon=$app/localsync.svg
Terminal=false
Categories=Utility;
EOF
echo "LocalSync is installed. Open it from your applications menu, or run $link"
