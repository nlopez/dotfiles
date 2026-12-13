---
name: delegate-claude
description: >-
  Delegates non-trivial implementation work (multi-file changes, new features, tests, refactors,
  parallel workstreams, fixes for diagnosed bugs) to claude-freehand sessions, each in its own git
  worktree, then verifies, lands, and cleans up their results. Use when a planned change needs code
  or config edits beyond a trivial one-file tweak.
---

# Delegate implementation to claude-freehand

`<scratch>` is this conversation's scratch dir, `<appDataDir>/brain/<conversation-id>/scratch`; `<name>` is a
short slug per delegate.

## 1. Isolate

1. Create one linked worktree per delegate, never touching a main checkout:
   `(cd <repo> && agent-worktree create <branch>)` (equivalent to `wt -C <repo> switch --create --no-cd --yes --base origin/main <branch>`),
   so worktrunk's repo hooks (`direnv allow`, `pre-commit install`, `copy-ignored`) run automatically.
   Record which worktrees existed before; never remove those.
2. For parallel delegates, partition owned file globs so no two delegates edit the same file. Run
   work that depends on another delegate's result after it, on top of its branch.

## 2. Write the prompt (`<scratch>/prompt-<name>.md`)

Include, each explicitly:

- Worktree path and branch; "work ONLY in this worktree".
- Exact owned files/globs; everything else is read-only.
- Your diagnosis, the plan, and the reference files to read first.
- Verification commands to run and pass: tests, linters, mutation checks, and scoped pre-commit hooks
  (`pre-commit run --files <changed>` or rely on the commit hook rather than `--all-files` unless global config
  changed; run commit-range checks like `scripts/pre-push --all` after committing, not before).
- Landing: **commit only** (default when coordinating several branches or owner-gated changes) or push
  directly. Commits signed, hooks run, no AI attribution.
- "Do NOT delegate, spawn subagents, or run claude/claude-freehand/agy yourself."
- Write a concise markdown report to `<scratch>/report-<name>.md`: status, signed commit SHA(s), changed
  files, exact verification commands and results, cross-component interfaces, caveats/blockers.
- Interactive Rex mode only: "after writing the report, run `touch <scratch>/done-<name>`".

## 3. Pick model and effort

`delegate-claude` defaults to `--model claude-opus-5-5` and `--effort high`. Pass `--effort medium` for scoped
or mechanical changes, `high` for multi-file, infra, or root-cause work, `xhigh` for deep or gnarly
debugging.

## 4. Run

### Default: headless background

Run `delegate-claude --effort <level> <worktree> <scratch>/prompt-<name>.md` with `run_command` in the
background, with `BypassSandbox: true`, `WaitMsBeforeAsync: 500`, and `NotificationTimeoutSeconds: 1200`.
`delegate-claude` is allowlisted in Antigravity's settings and handles the `cd`, the model, and `-p`.
Print mode skips the trust and Code Mode dialogs, wakes you when the run ends, keeps its log in the
command output, and leaves no tab behind. Start parallel delegates the same way, one command each.
Don't poll; wait for the completion notifications, then read each report. A missing report or non-zero exit means the delegate failed: read
its output and `git -C <worktree> log/status` before re-running.

### Interactive Rex: only when the user asks to watch or steer live

1. `delegate-claude --rex <name> --effort <level> <worktree> <scratch>/prompt-<name>.md` opens the
   session in a background Rex window and prints the window's JSON; keep its window ID.
2. `rex capture` its block. If a first-run Bypass Permissions or Code Mode dialog shows, answer it with
   `rex send-key` (arrows/enter), then capture again to confirm the session started on the prompt.
3. Wait on the sentinel with `wait-files` (kernel `kqueue` on macOS, `inotify` on Linux; never a
   shell `sleep` loop), as a background `run_command`:

   ```bash
   wait-files <scratch> done-<name> [done-<other>...]
   ```

4. When it fires, `rex send '/exit'` and `rex send-key enter` to the block, then `rex window close <id>`.

## 5. Verify and land

1. Read every report. Check its SHAs exist on the branch (`git -C <worktree> log --show-signature`) and
   the tree is clean.
2. Verify independently: rerun hooks and tests on the combined tree, and check live state where the
   change deploys. Don't trust a report's "passed".
3. Land in dependency order, respecting owner sign-off and crown-jewel boundaries: stop and ask the user
   before anything owner-gated.

## 6. Clean up before the final reply

- `wt -C <repo> remove --foreground -D <branch>` (or `git -C <repo> worktree remove <worktree> && git -C <repo> branch -D <branch>`)
  for each finished delegate worktree you created; never one that predated the session or that you are running in.
- `rex window close` any delegate tab still open.
- Tell the user what landed, where, and what still needs them.
