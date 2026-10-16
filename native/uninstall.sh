#!/bin/sh
# Remove the Send to Claude native helper: the two files install.sh wrote.
# ~/claude-inbox/ and your captures are left alone.
#
#   native/uninstall.sh [--yes] [--manifest-dir DIR]
set -eu

yes=0
manifest_dir=""
while [ $# -gt 0 ]; do
  case "$1" in
    --yes|-y) yes=1 ;;
    --manifest-dir) shift; manifest_dir=${1:?--manifest-dir needs a folder} ;;
    -h|--help) sed -n '2,5p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

host_dir="$HOME/.local/share/send-to-claude"
files="$host_dir/send_to_claude_host.py"
if [ -n "$manifest_dir" ]; then
  files="$files $manifest_dir/send_to_claude.json"
else
  for d in "$HOME/.mozilla/native-messaging-hosts" "${XDG_CONFIG_HOME:-$HOME/.config}/mozilla/native-messaging-hosts"; do
    files="$files $d/send_to_claude.json"
  done
fi

found=""
for f in $files; do [ -e "$f" ] && found="$found $f"; done
if [ -z "$found" ]; then
  echo "Nothing to remove."
  exit 0
fi
echo "This will delete:"
for f in $found; do echo "  $f"; done
[ -d "$host_dir" ] && echo "  and the folder $host_dir if it is then empty"
echo "~/claude-inbox/ and its files stay."

if [ "$yes" -ne 1 ]; then
  printf "Remove? [y/N] "
  read -r answer || answer=""
  case "$answer" in
    y|Y|yes|YES) ;;
    *) echo "Cancelled; nothing removed."; exit 1 ;;
  esac
fi
for f in $found; do rm -f "$f"; done
rmdir "$host_dir" 2>/dev/null || true
echo "Removed. The extension falls back to saving through Firefox downloads."
