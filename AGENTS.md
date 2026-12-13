# Agent Guidelines — chezmoi dotfiles

This repo configures home machines. **No PRs** on nlopez/dotfiles: changes land directly on
`main`, after the user confirms they work.

`~` is rendered from `home/` by chezmoi: always edit the source in a linked worktree, never `~`.

1. **Start**: `scripts/dotfiles.sh start <branch>` full-syncs `~/.local/share/chezmoi` and `~` with
   `origin/main` and creates `~/src/.worktrees/nlopez/chezmoi.<branch>`. If the session is already in
   a linked worktree (`claude-freehand` starts sessions in one), work there: run `scripts/dotfiles.sh sync` and rebase onto
   `origin/main` instead of creating another worktree.
2. **Iterate**: run every command from the worktree. `scripts/dotfiles.sh apply <worktree>` applies
   its changes, committed or not, to `~`: it runs `pre-commit` on the changed files and a Nix profile build
   when Nix packages or kinds change first, and names the target when a local change stops chezmoi.
   Don't run raw `chezmoi apply` from a worktree. `~` holds
   `main` merged with every session's last apply, so applies don't undo each other; an apply whose
   changes overlap another session's stops before writing `~`: rebase onto that branch or wait for it to
   land or abort. Use `scripts/verify-dotfiles.sh` for sandbox renders and fleet checks.
3. **Confirm and land**: commit on the worktree branch (`scripts/dotfiles.sh check <worktree>`
   validates it without pushing), then **wait for the user to confirm the changes work as
   intended**. Once they do, `scripts/dotfiles.sh land <worktree>` rebases onto `origin/main`,
   validates, fast-forward pushes `HEAD:main`, re-applies `~` (the new `main` plus the other
   sessions' applies), and removes the worktree.
4. **Abort**: `scripts/dotfiles.sh abort <worktree>` abandons a worktree: it drops the worktree's apply
   from `~`, keeping the other sessions' applies, then deletes the worktree and its branch.

Ask first: `.chezmoiroot`, `.chezmoiignore`, age recipients or keys, removing config deployed to
several machines, a new `.chezmoiexternal.toml` dependency.
