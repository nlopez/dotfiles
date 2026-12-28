# AGENTS.md

Guidelines for AI coding agents working in this `chezmoi` dotfiles repository.

## Repository Purpose & Mental Model

- This repo is the **source state** for `chezmoi`, not the live `$HOME` directory.
- Edit files here (or via `chezmoi` source conventions), then verify with dry runs and diffs before applying.
- Keep configurations portable across machines unless explicitly scoped by OS, architecture, or machine role.

## Chezmoi Naming & Attribute Conventions

- Prefixes & suffixes (order matters):
  - `dot_` -> `.` (e.g., `dot_zshrc` -> `~/.zshrc`)
  - `private_` -> `0600` (files) or `0700` (directories)
  - `readonly_` -> read-only permissions
  - `executable_` -> `+x`
  - `exact_` -> directory manages exact contents (removes unlisted entries on apply)
  - `.tmpl` -> Go `text/template` evaluated by `chezmoi`
  - `run_once_` / `run_onchange_` -> scripts executed on first run or when content/hash changes
- Prefer `run_onchange_` with explicit content or checksum comments when package lists or tool configs change.
- Update `.chezmoiignore` when adding OS-specific or host-specific templates that should be skipped elsewhere.

## Safety & Secrets Rules

- **Never** commit plaintext API keys, tokens, SSH private keys, cookies, or `.env` files.
- Keep secrets behind template helpers (e.g., `onepasswordRead`, `bitwardenFields`, `pass`, or age/GPG-encrypted files) and document any new required secret keys.
- Do not hardcode personal emails, hostnames, or local usernames when template data (`chezmoi.os`, `chezmoi.arch`, `.chezmoidata.*`) can express them.
- Preserve existing permissions (`private_`, `executable_`) when modifying or creating files.

## Editing & Formatting Standards

- Match existing shell conventions (`zsh` vs `bash` vs `fish`); quote variables and guard tool lookups with `command -v`.
- Keep changes modular: split aliases, exports, completions, and OS-specific snippets rather than dumping everything into one profile file.
- Validate syntax for edited formats where available:
  - Shell scripts: `shellcheck` / `sh -n` / `zsh -n`
  - JSON/YAML/TOML: native parser or linter
  - Templates: `chezmoi execute-template < <file.tmpl>`

## Verification Workflow

Run these checks before finishing a task:

1. Check source & template validity:
   `chezmoi doctor`
2. Preview rendered changes without touching `$HOME`:
   `chezmoi diff`
3. Verify target state safely:
   `chezmoi apply --dry-run --verbose`
4. Inspect git status for unintended generated artifacts or leaked secrets.

Do **not** run `chezmoi apply` (without `--dry-run`) or mutate external accounts/vaults unless explicitly asked.

## What Not to Touch

- `.chezmoiroot` / `.chezmoiversion` / bootstrap scripts unless the task specifically targets setup.
- Generated lockfiles, caches, or local machine overrides outside the repo.
