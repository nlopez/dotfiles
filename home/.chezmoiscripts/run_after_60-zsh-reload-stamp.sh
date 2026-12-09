#!/bin/sh
# Writes a checksum of the rendered zsh config to ~/.cache/zsh/config-stamp
# when it changes. Open interactive shells compare it at each prompt and
# re-exec themselves when it differs (see "Auto-reload" in .zshrc).
set -eu
cfg="${XDG_CONFIG_HOME:-$HOME/.config}"
cache="${XDG_CACHE_HOME:-$HOME/.cache}/zsh"
stamp="$cache/config-stamp"
sum=$(cd "$cfg" && cat zsh/.zshenv zsh/.zprofile zsh/.zshrc zsh/defaults.zsh zsh/custom.zsh shell/env "$HOME/.zshrc_local" 2>/dev/null | cksum)
[ "$(cat "$stamp" 2>/dev/null)" = "$sum" ] && exit 0
mkdir -p "$cache"
printf '%s\n' "$sum" > "$stamp.tmp"
mv -f "$stamp.tmp" "$stamp"
