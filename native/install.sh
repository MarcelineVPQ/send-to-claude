#!/bin/sh
# Install the Send to Claude native helper for your user (no root needed).
#
#   native/install.sh           show what will be written, then ask y/N
#   native/install.sh --yes     same, without asking
#   native/install.sh --manifest-dir DIR   put the Firefox manifest in DIR
#
# It writes two files and nothing else:
#   ~/.local/share/send-to-claude/send_to_claude_host.py   the helper
#   <Mozilla dir>/native-messaging-hosts/send_to_claude.json the manifest
# <Mozilla dir> is ~/.mozilla if that folder exists, else the XDG location
# ${XDG_CONFIG_HOME:-~/.config}/mozilla (newer Firefox profiles). It never
# creates ~/.mozilla: on an XDG setup that folder could make Firefox look
# for profiles there. ~/claude-inbox/ is created by the helper on first use.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
yes=0
manifest_dir=""
while [ $# -gt 0 ]; do
  case "$1" in
    --yes|-y) yes=1 ;;
    --manifest-dir) shift; manifest_dir=${1:?--manifest-dir needs a folder} ;;
    -h|--help) sed -n '2,15p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

if [ -z "$manifest_dir" ]; then
  xdg_moz="${XDG_CONFIG_HOME:-$HOME/.config}/mozilla"
  if [ -d "$HOME/.mozilla" ]; then
    manifest_dir="$HOME/.mozilla/native-messaging-hosts"
  elif [ -d "$xdg_moz" ]; then
    manifest_dir="$xdg_moz/native-messaging-hosts"
  else
    echo "No ~/.mozilla or $xdg_moz folder found. Start Firefox once, or pass --manifest-dir." >&2
    exit 1
  fi
fi

host_dir="$HOME/.local/share/send-to-claude"
host="$host_dir/send_to_claude_host.py"
manifest="$manifest_dir/send_to_claude.json"

python=$(command -v python3 || true)
if [ -z "$python" ]; then
  echo "python3 not found; the helper needs Python 3 (standard library only)." >&2
  exit 1
fi

echo "Send to Claude helper - this will write:"
echo "  $host"
echo "      copy of native/send_to_claude_host.py, mode 755 (runs with $python)"
echo "  $manifest"
echo "      Firefox native messaging manifest: name send_to_claude, path above,"
echo "      allowed_extensions send-to-claude@42pixelstudios.com"
[ -e "$host" ] && echo "  (replaces the existing $host)"
[ -e "$manifest" ] && echo "  (replaces the existing $manifest)"
[ -d "$host_dir" ] || echo "  creates folder $host_dir"
[ -d "$manifest_dir" ] || echo "  creates folder $manifest_dir"
echo "Nothing else is changed. Captures will go to $HOME/claude-inbox/."

if [ "$yes" -ne 1 ]; then
  printf "Install? [y/N] "
  read -r answer || answer=""
  case "$answer" in
    y|Y|yes|YES) ;;
    *) echo "Cancelled; nothing written."; exit 1 ;;
  esac
fi

mkdir -p "$host_dir" "$manifest_dir"
install -m 755 "$here/send_to_claude_host.py" "$host"
# JSON-escape the path (backslashes and quotes) for the manifest.
esc=$(printf '%s' "$host" | sed 's/\\/\\\\/g; s/"/\\"/g')
tmp="$manifest.tmp.$$"
sed "s|@HOST_PATH@|$esc|" "$here/send_to_claude.json" > "$tmp"
chmod 644 "$tmp"
mv "$tmp" "$manifest"

echo "Installed. Restart is not needed; the next capture uses the helper"
echo "(the badge tooltip and the front matter say saved_via: helper)."
