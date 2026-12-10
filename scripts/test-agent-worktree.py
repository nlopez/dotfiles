#!/usr/bin/env python3
"""Run agent-worktree against a throwaway origin, with worktrunk's user config emptied so worktrees
land beside the repo (wt's default path template)."""

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "home/dot_local/bin/executable_agent-worktree"
# The fixture repos are throwaway: keep the user's git config (signing, push hooks) out of them.
ISOLATED = {
    **{k: v for k, v in os.environ.items() if not k.startswith("GIT_") and k not in ("BASH_ENV", "ENV")},
    "GIT_CONFIG_GLOBAL": os.devnull,
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_AUTHOR_NAME": "t",
    "GIT_AUTHOR_EMAIL": "t@example.com",
    "GIT_COMMITTER_NAME": "t",
    "GIT_COMMITTER_EMAIL": "t@example.com",
}


def run(args, cwd, stdin=None, check=True):
    return subprocess.run(args, cwd=cwd, env=ISOLATED, input=stdin, check=check, capture_output=True, text=True)


def git(*args, cwd):
    return run(["git", *args], cwd).stdout.strip()


def worktrees(repo):
    return [
        line[9:]
        for line in git("worktree", "list", "--porcelain", cwd=repo).splitlines()
        if line.startswith("worktree ")
    ]


def main() -> int:
    # agent-worktree is deployed to macOS and Linux only, and needs worktrunk's wt;
    # on Windows `wt` is Windows Terminal.
    if os.name == "nt":
        print("agent-worktree-tests: skipped on Windows (agent-worktree runs on macOS and Linux)")
        return 0
    failures = []

    def expect(ok, what):
        if not ok:
            failures.append(what)

    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d).resolve()
        ISOLATED["XDG_CONFIG_HOME"] = str(tmp / "xdg")
        (tmp / "xdg").mkdir()
        git("init", "-q", "--bare", "-b", "main", str(tmp / "origin.git"), cwd=tmp)
        git("clone", "-q", str(tmp / "origin.git"), "repo", cwd=tmp)
        repo = tmp / "repo"
        git("commit", "-q", "--allow-empty", "-m", "init", cwd=repo)
        git("push", "-q", "origin", "main", cwd=repo)
        git("remote", "set-head", "origin", "-a", cwd=repo)
        # origin moves on after the clone: create must start from the fetched tip, not local main.
        git("clone", "-q", str(tmp / "origin.git"), "other", cwd=tmp)
        git("commit", "-q", "--allow-empty", "-m", "newer", cwd=tmp / "other")
        git("push", "-q", "origin", "main", cwd=tmp / "other")
        tip = git("rev-parse", "HEAD", cwd=tmp / "other")

        # create: prints only the path, on a branch from the fetched origin tip.
        out = run([str(SCRIPT), "create", "t1"], repo).stdout.strip()
        t1 = Path(out)
        expect(t1.is_dir() and len(out.splitlines()) == 1, f"create printed {out!r}")
        expect(git("rev-parse", "HEAD", cwd=t1) == tip, "create should branch from the fetched origin/main")
        expect(git("branch", "--show-current", cwd=t1) == "t1", "create should check out branch t1")

        # create on an existing branch switches to its worktree instead of failing.
        expect(
            run([str(SCRIPT), "create", "t1"], repo).stdout.strip() == out, "create t1 twice should print the same path"
        )

        # hook-create: reads {"cwd", "name"}; the last stdout line is the path.
        r = run([str(SCRIPT), "hook-create"], tmp, stdin=json.dumps({"cwd": str(repo), "name": "t2"}))
        t2 = Path(r.stdout.strip().splitlines()[-1])
        expect(t2.is_dir() and git("branch", "--show-current", cwd=t2) == "t2", f"hook-create gave {r.stdout!r}")

        # finish removes an empty worktree and its branch, even when locked by a launcher.
        git("worktree", "lock", "--reason", "agent session t1 (pid 1)", str(t1), cwd=repo)
        run([str(SCRIPT), "finish", str(t1)], repo)
        expect(not t1.exists(), "finish should remove a worktree with nothing in it")
        expect(git("branch", "--list", "t1", cwd=repo) == "", "finish should delete the empty branch")

        # finish (and hook-remove) keep a worktree with untracked files.
        (t2 / "f").write_text("x\n")
        run([str(SCRIPT), "hook-remove"], tmp, stdin=json.dumps({"worktree_path": str(t2)}))
        expect(t2.is_dir(), "hook-remove should keep a worktree with untracked files")

        # ...and one whose branch has commits not on origin/main.
        git("add", "f", cwd=t2)
        git("commit", "-q", "-m", "f", cwd=t2)
        r = run([str(SCRIPT), "finish", str(t2)], repo)
        expect(t2.is_dir() and "commits not on" in r.stderr, f"finish should keep unmerged work: {r.stderr!r}")

        # once origin has the commit, finish removes it.
        git("push", "-q", "origin", "t2:main", cwd=t2)
        git("fetch", "-q", "origin", cwd=repo)
        run([str(SCRIPT), "finish", str(t2)], repo)
        expect(not t2.exists(), "finish should remove a worktree whose commits reached origin/main")
        expect(worktrees(repo) == [str(repo)], f"left worktrees: {worktrees(repo)}")

    for f in failures:
        print(f"FAIL: {f}", file=sys.stderr)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
