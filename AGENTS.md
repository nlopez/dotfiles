# AGENTS.md

Guidelines for AI coding agents working in this `chezmoi` dotfiles repository.

## Repository Purpose & Mental Model

- This repo is the **source state** for `chezmoi`, not the live `$HOME` directory.
- Edit files here (or via `chezmoi` source conventions), then verify with dry runs and diffs before applying.
- Keep configurations portable across machines unless explicitly scoped by OS, architecture, or machine role.

## Workflow: Parallel Workspaces, One Integration

Agents work at the same time in separate `jj` workspaces. Finished work meets on the local `main`, is
applied to `~` once as a whole, and is pushed only after the user confirms it works. No PRs.

`just` lists the commands. Without `just`, run `scripts/dotfiles.sh <command>` with the same arguments.

**Each agent, in its own workspace:**

1. `just start <slot>` creates `../chezmoi-ws-agent-<slot>` from `main` (this repo's name for the
   workspace). Already in a workspace? Work there. Run every later command from inside it.
2. Edit, then `jj describe -m "<msg>"`. `just check` rebases onto `main` and validates.
3. `just handoff <task>` checks again and sets the bookmark `agent/<slot>/<task>`. **Stop here** and report.

**The integrator, one session, only when the user asks:**

1. `just integrate [<slot>...]` stacks the handoffs on the local `main`. Conflicting ones stay out and are named.
2. `just apply` validates `main` and writes it, alone, to `~`. (`just try` runs steps 1 and 2.)
3. **Wait for the user to confirm `~` works**, then `just push`. It refuses any `main` that `~` doesn't hold.
   It prompts; use `just --yes push` only after that confirmation. It then removes the workspaces whose
   handoffs are all pushed, except any with work not handed off or that you run it from; `just clean`
   removes those later.

**Rules:**

- Only `integrate` moves `main` and only `push` pushes it. Never use `jj git push` or `jj bookmark set main`.
- Fix an integrated change with a new change and handoff; don't rewrite commits already on `main`.
- Left out for conflicts: resolve in your workspace (edit, `jj squash`), then hand off again.
- `just preview` tries one workspace in `~` early. It is optional, refused while `main` waits for its push,
  and dropped by the next `just apply`.
- If `jj` calls your workspace stale, copy unsaved edits elsewhere **before** `jj workspace update-stale`,
  which takes them out of your files.
- Never edit, abort, or run `jj` in another session's workspace. `just status` shows who has what.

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

`just check` runs these on your workspace: `pre-commit` on the changed files, a Nix profile build when
packages change, and `chezmoi diff`, which renders every template.

By hand, pass `-S <workspace>` to `chezmoi`; without it, `chezmoi` reads the main checkout.
Check `jj status` for unintended generated artifacts or leaked secrets.

Do **not** run raw `chezmoi apply` (without `--dry-run`) or mutate external accounts/vaults unless explicitly
asked. `~` is written through `just apply` and `just preview`.

## What Not to Touch

- `.chezmoiroot` / `.chezmoiversion` / bootstrap scripts unless the task specifically targets setup.
- Generated lockfiles, caches, or local machine overrides outside the repo.
