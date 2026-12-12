#!/bin/bash

# Creates ~/Screenshots, where screenshots save (com.apple.screencapture
# location, set in run_after_configure-defaults.sh.tmpl), and badges its folder
# icon with the camera.viewfinder SF Symbol, as Finder's Customize Folder does
# (macOS 26+): the symbol lives in com.apple.icon.folder#S, and Finder draws it
# only while the kHasCustomIcon bit (0x0400) of the FinderInfo flags is set.

set -eufo pipefail

dir="$HOME/Screenshots"
symbol='{"sym":"camera.viewfinder"}'

mkdir -p "$dir"

if [[ "$(/usr/bin/xattr -p 'com.apple.icon.folder#S' "$dir" 2>/dev/null)" != "$symbol" ]]; then
  /usr/bin/xattr -w 'com.apple.icon.folder#S' "$symbol" "$dir"
fi

# FinderInfo is 32 bytes; the Finder flags are bytes 8-9, big-endian.
info="$(/usr/bin/xattr -px com.apple.FinderInfo "$dir" 2>/dev/null | tr -d ' \n')" || info=
if [[ ${#info} -ne 64 ]]; then
  info="$(printf '0%.0s' {1..64})"
fi
flags=$((16#${info:16:2}))
if ((!(flags & 0x04))); then
  /usr/bin/xattr -wx com.apple.FinderInfo "${info:0:16}$(printf '%02x' $((flags | 0x04)))${info:18}" "$dir"
fi
