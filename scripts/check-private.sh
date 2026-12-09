#!/usr/bin/env bash
# Pre-commit hook: reject files whose plaintext matches a private pattern.
# Patterns (extended regexes, case-insensitive, one per line) are rendered from
# the private data to ~/.config/dotfiles/private-patterns.txt. Encrypted *.age
# files are skipped, and so are lines that carry the marker
# `private-patterns: allow` (public names, such as an open-source tool's repo,
# that happen to match a pattern).
set -euo pipefail

patterns="${XDG_CONFIG_HOME:-$HOME/.config}/dotfiles/private-patterns.txt"
if [[ ! -s "$patterns" ]]; then
  echo "private-patterns: $patterns not found; skipping (chezmoi apply renders it from scan_patterns in the private data)" >&2
  exit 0
fi

files=()
for f in "$@"; do
  [[ "$f" == *.age || ! -f "$f" ]] || files+=("$f")
done
[[ ${#files[@]} -gt 0 ]] || exit 0

rc=0
hits=$(grep -I -n -i -E -f <(grep -v '^[[:space:]]*$' "$patterns") -- "${files[@]}") || rc=$?
((rc <= 1)) || exit "$rc"
hits=$(printf '%s\n' "$hits" | grep -v -F 'private-patterns: allow' | grep -v '^$' || true)
if [[ -n "$hits" ]]; then
  printf '%s\n' "$hits"
  echo "private-patterns: move these values into the private data (.chezmoitemplates/private-data)" >&2
  exit 1
fi
