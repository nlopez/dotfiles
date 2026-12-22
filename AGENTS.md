# Agent Guidelines — chezmoi dotfiles

This repo configures home machines. **No PRs** on nlopez/dotfiles: changes land directly on
`main`, after the user confirms they work.

`~` is rendered from `home/` by chezmoi: always edit the source in a jj workspace, never `~`.

The global `jj` rules apply, with `scripts/dotfiles.sh` as the integrator: it creates workspaces and is
the only thing that pushes `main`.

1. **Start**: `scripts/dotfiles.sh start <slot>` full-syncs `~/.local/share/chezmoi` and `~` with
   `origin/main` and creates the jj workspace `~/.local/share/chezmoi-wt-agent-<slot>`. If the session is
   already in a workspace, work there: run `scripts/dotfiles.sh sync`, then `jj new main`.
2. **Iterate**: run every command from the workspace. `scripts/dotfiles.sh apply <workspace>` applies
   its changes, described or not, to `~`: it runs `pre-commit` on the changed files and a Nix profile build
   when Nix packages or kinds change first, and names the target when a local change stops chezmoi.
   Don't run raw `chezmoi apply` from a workspace. `~` holds
   `main` merged with every session's last apply, so applies don't undo each other; an apply whose
   changes overlap another session's stops before writing `~`: rebase onto its changes or wait for it to
   land or abort. Use `scripts/verify-dotfiles.sh` for sandbox renders and fleet checks.
3. **Confirm and land**: describe every change (`jj describe`; `scripts/dotfiles.sh check <workspace>`
   validates them without pushing), then **wait for the user to confirm the changes work as
   intended**. Once they do, `scripts/dotfiles.sh land <workspace>` rebases onto `main@origin`,
   validates, signs, fast-forwards `main` on origin, re-applies `~` (the new `main` plus the other
   sessions' applies), and removes the workspace.
4. **Abort**: `scripts/dotfiles.sh abort <workspace>` abandons a workspace: it drops the workspace's apply
   from `~`, keeping the other sessions' applies, then deletes the workspace.

Ask first: `.chezmoiroot`, `.chezmoiignore`, age recipients or keys, removing config deployed to
several machines, a new `.chezmoiexternal.toml` dependency.
