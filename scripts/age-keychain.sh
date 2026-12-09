#!/usr/bin/env bash
# age-keychain.sh — chezmoi's [age] command on macOS. Runs the real age, and for
# decryption reads the identity from the Keychain and hands it to age as an
# anonymous pipe, so the key never touches the disk.
set -euo pipefail

real_age="$(command -v age)" || real_age="${HOME}/.local/state/nix/profiles/dotfiles/bin/age"

decrypt=false
for arg in "$@"; do
    case "${arg}" in -d | --decrypt) decrypt=true ;; esac
done
if ! ${decrypt}; then
    exec "${real_age}" "$@"
fi

identity="$(security find-generic-password -s chezmoi-age-identity -w)"
exec "${real_age}" "$@" --identity <(printf '%s\n' "${identity}")
