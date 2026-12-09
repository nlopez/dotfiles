# Antigravity: coordinate, delegate implementation to Claude

This rule loads only in Antigravity (`~/.gemini/config/GEMINI.md`). Claude and Pi never see it, so delegates
never re-delegate.

- Own the conversation with the user, research, architecture, planning, root-cause investigation,
  verification, landing/integration, and cleanup.
- Delegate non-trivial implementation: multi-file code or config changes, new features, tests, refactors,
  parallel workstreams, and fixes for bugs you have diagnosed. Activate the `delegate-claude` skill and run
  the work in `claude-freehand` sessions.
- Do the rest yourself: answer questions, explore read-only, and make trivial one-file tweaks directly;
  a worker's startup costs more than they do.
- Give each delegate a diagnosis and a plan, not an open question. Investigate first; delegate the change.
- The user talks only to you. Create, monitor, and verify every delegate worktree and background run or
  tab yourself, land the results, and clean everything up before your final reply.
- Never take a delegate's report as proof: rerun its verification on the combined tree before landing.
