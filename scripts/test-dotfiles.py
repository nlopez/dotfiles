#!/usr/bin/env python3
"""Run scripts/dotfiles.sh against a throwaway origin, with chezmoi, chezmoi-fast, and pre-commit stubbed on PATH."""

import os
import shutil
import subprocess
import sys
import tempfile
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

DOTFILES = Path(__file__).resolve().parent / "dotfiles.sh"
STUBS = ("chezmoi", "chezmoi-fast", "pre-commit")
# The fixture repos are throwaway: keep the user's git config (signing, push hooks) out of them.
# Drop GIT_DIR, GIT_INDEX_FILE, and the like, which git sets when this runs as a hook.
ISOLATED = {
    # BASH_ENV and ENV would re-source shell/env in each bash, which sets an agent's GIT_CONFIG_GLOBAL.
    **{k: v for k, v in os.environ.items() if not k.startswith("GIT_") and k not in ("BASH_ENV", "ENV")},
    "GIT_CONFIG_GLOBAL": os.devnull,
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_AUTHOR_NAME": "t",
    "GIT_AUTHOR_EMAIL": "t@example.com",
    "GIT_COMMITTER_NAME": "t",
    "GIT_COMMITTER_EMAIL": "t@example.com",
}

# Each stub logs its arguments. chezmoi source-path prints $CHEZMOI_SOURCE (or fails with
# $CHEZMOI_SOURCE_FAILS); target-path maps the fixture's modify_ source to /h/.claude.json;
# status prints the status file. apply fails with $APPLY_FAILS, pre-commit with $PRE_COMMIT_FAILS.
STUB = """#!/bin/sh
echo "{name} $*" >> {log}
case "$*" in
source-path) [ -n "$CHEZMOI_SOURCE_FAILS" ] && exit 1; echo "$CHEZMOI_SOURCE" ;;
*target-path*) for a; do case "$a" in */modify_private_dot_claude.json.tmpl) echo /h/.claude.json ;; esac; done ;;
*status*) [ -f {status} ] && cat {status} ;;
run*) [ -n "$PRE_COMMIT_FAILS" ] && exit 1 ;;
*apply*) [ -n "$APPLY_FAILS" ] && exit 1 ;;
esac
exit 0
"""
# A status line for a target chezmoi would write that nobody changed since chezmoi last wrote it.
PENDING = " A /h/.new\n"
VERIFY_STUB = '#!/bin/sh\necho "verify-dotfiles $*" >> {log}\n'


def sh(path) -> str:
    """A path as bash prints it and as the stubs read it: forward slashes on Windows too."""
    return Path(path).as_posix()


def git(*args, cwd):
    return subprocess.run(
        ["git", *args], cwd=cwd, env=ISOLATED, check=True, capture_output=True, text=True
    ).stdout.strip()


class Fixture:
    """origin.git, its clone main/ (chezmoi's source is main/home unless source names another),
    and a linked worktree wt/ on branch feat; scripts/dotfiles.sh is committed in both.
    tree is the worktree dotfiles.sh checks the merged applies out in."""

    def __init__(self, tmp: Path, source: Path | None = None):
        self.tmp = tmp
        self.origin, self.main, self.wt = tmp / "origin.git", tmp / "main", tmp / "wt"
        self.log, self.status, self.wts = tmp / "calls.log", tmp / "status", tmp / "wts"
        self.tree, self.lock = self.main / ".git/dotfiles-tree", self.main / ".git/dotfiles.lock"
        git("init", "--quiet", "--bare", "-b", "main", str(self.origin), cwd=tmp)
        git("clone", "--quiet", str(self.origin), sh(self.main), cwd=tmp)
        scripts = self.main / "scripts"
        scripts.mkdir()
        shutil.copy(DOTFILES, scripts / "dotfiles.sh")
        verify = scripts / "verify-dotfiles.sh"
        # The stubs are sh scripts: on Windows, backslashes in their paths would read as escapes.
        verify.write_text(VERIFY_STUB.format(log=self.log.as_posix()))
        verify.chmod(0o755)
        (self.main / "home").mkdir()
        (self.main / "home/dot_zshrc").write_text("z\n")
        (self.main / "home/modify_private_dot_claude.json.tmpl").write_text("m\n")
        git("add", ".", cwd=self.main)
        git("commit", "--quiet", "-m", "a", cwd=self.main)
        git("push", "--quiet", "origin", "HEAD:main", cwd=self.main)
        git("worktree", "add", "--quiet", "-b", "feat", sh(self.wt), cwd=self.main)
        bin_dir = tmp / "bin"
        bin_dir.mkdir()
        for name in STUBS:
            stub = bin_dir / name
            stub.write_text(
                STUB.format(
                    name=name, log=self.log.as_posix(), status=self.status.as_posix(), main=self.main.as_posix()
                )
            )
            stub.chmod(0o755)
        key = tmp / "key"
        subprocess.run(
            ["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(key)], check=True, stdin=subprocess.DEVNULL
        )
        jj_config = tmp / "jj.toml"
        jj_config.write_text(
            '[user]\nname = "t"\nemail = "t@example.com"\n'
            f'[signing]\nbehavior = "drop"\nbackend = "ssh"\nkey = "{sh(key)}.pub"\n'
        )
        self.env = {
            **ISOLATED,
            "JJ_CONFIG": sh(jj_config),
            "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}",
            "CHEZMOI_SOURCE": sh(source or self.main / "home"),
            "DOTFILES_WORKSPACE_DIR": sh(self.wts),
        }

    def run(self, *args: str, cwd: Path | None = None, **env: str) -> subprocess.CompletedProcess:
        return subprocess.run(
            ["bash", str(self.main / "scripts/dotfiles.sh"), *args],
            cwd=cwd or self.tmp,
            env={**self.env, **env},
            capture_output=True,
            text=True,
        )

    def calls(self) -> str:
        return self.log.read_text() if self.log.exists() else ""

    def reset_calls(self):
        if self.log.exists():
            self.log.unlink()

    def upstream_commit(self, name: str, text: str = "x\n"):
        """Land a commit on origin/main from a separate clone, leaving main/ behind."""
        other = self.tmp / "upstream"
        if not other.exists():
            git("clone", "--quiet", str(self.origin), str(other), cwd=self.tmp)
        git("pull", "--quiet", cwd=other)
        commit(other, name, text)
        git("push", "--quiet", "origin", "HEAD:main", cwd=other)

    def origin_head(self) -> str:
        return git("log", "-1", "--format=%s", "main", cwd=self.origin)

    def has_branch(self, branch: str) -> bool:
        return git("branch", "--list", branch, cwd=self.main) != ""

    def jj(self, *args: str, cwd: Path) -> str:
        return subprocess.run(
            ["jj", "--quiet", *args], cwd=cwd, env=self.env, check=True, capture_output=True, text=True
        ).stdout.strip()

    def add_workspace(self, slot: str) -> Path:
        r = self.run("start", slot)
        if r.returncode:
            raise AssertionError(f"start {slot} failed: {r.stderr}")
        return self.wts / f"main-ws-agent-{slot}"

    def add_worktree(self, name: str) -> Path:
        wt = self.tmp / name
        git("worktree", "add", "--quiet", "-b", name, sh(wt), cwd=self.main)
        return wt

    def applied(self) -> list[str]:
        """The branches whose applies ~ holds."""
        refs = git("for-each-ref", "--format=%(refname:lstrip=3)", "refs/dotfiles/applied/", cwd=self.main)
        return refs.splitlines()

    def tree_file(self, name: str) -> str | None:
        path = self.tree / name
        return path.read_text() if path.exists() else None


def commit(repo: Path, name: str, text: str = "x\n"):
    path = repo / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    git("add", name, cwd=repo)
    git("commit", "--quiet", "-m", name, cwd=repo)


def scenario(fn):
    """Run fn(fixture, expect) in its own temp dir; return its failures."""

    def run() -> list[str]:
        failures: list[str] = []

        def expect(cond, msg):
            if not cond:
                failures.append(f"{fn.__name__}: {msg}")

        with tempfile.TemporaryDirectory() as t:
            fn(Fixture(Path(t).resolve()), expect)
        return failures

    run.__name__ = fn.__name__
    return run


def index(log: str, needle: str) -> int:
    return log.find(needle) if needle in log else sys.maxsize


# --- start and sync -------------------------------------------------------------


@scenario
def start_up_to_date(f: Fixture, expect):
    r = f.run("start", "new")
    wt = f.wts / "main-ws-agent-new"
    expect(r.returncode == 0, f"start should succeed: {r.stderr}")
    expect((wt / ".jj/repo").is_file(), "should create a jj workspace")
    expect(
        git("status", "-sb", cwd=f.main) == "## main...origin/main", "should leave the main checkout on a clean main"
    )
    expect(git("rev-parse", "HEAD", cwd=wt) == git("rev-parse", "main", cwd=f.origin), "should base it on origin/main")
    expect(sh(wt) in r.stdout and "new" in r.stdout, f"should print the workspace: {r.stdout}")
    log = f.calls()
    expect("update" not in log and " apply" not in log, f"nothing to pull or apply: {log}")
    r = f.run("start", "new")
    expect(r.returncode == 1 and "already exists" in r.stderr, f"an existing workspace should stop: {r.stderr}")
    f.wts.joinpath("main-ws-agent-other").mkdir(parents=True)
    r = f.run("start", "other")
    expect(r.returncode == 1 and "already exists" in r.stderr, f"an existing directory should stop: {r.stderr}")
    for args in (("start",), ("start", "main"), ("start", "a/b")):
        r = f.run(*args)
        expect(r.returncode == 1 and "not main" in r.stderr, f"{args} should stop: {r.stderr}")


@scenario
def start_pulls_origin_main(f: Fixture, expect):
    f.upstream_commit("home/dot_new")
    f.status.write_text(PENDING, newline="\n")
    r = f.run("start", "new")
    expect(r.returncode == 0, f"start should succeed: {r.stderr}")
    log = f.calls()
    expect("chezmoi-fast apply --no-tty" in log, f"should apply with chezmoi-fast: {log}")
    expect(git("rev-parse", "main", cwd=f.main) == git("rev-parse", "main", cwd=f.origin), "main should match origin")
    expect(
        git("rev-parse", "HEAD", cwd=f.wts / "main-ws-agent-new") == git("rev-parse", "main", cwd=f.origin), "new base"
    )


@scenario
def start_secrets_use_plain_chezmoi(f: Fixture, expect):
    f.status.write_text(PENDING, newline="\n")
    f.upstream_commit("home/secret.age")
    r = f.run("start", "a")
    expect(r.returncode == 0 and "chezmoi apply --no-tty" in f.calls(), f"a .age file: {f.calls()}")
    f.reset_calls()
    f.upstream_commit("home/dot_netrc.tmpl", '{{ onepasswordRead "op://v/i/f" }}\n')
    r = f.run("start", "b")
    expect(r.returncode == 0 and "chezmoi apply --no-tty" in f.calls(), f"a 1Password read: {f.calls()}")


@scenario
def start_refuses_dirty_main(f: Fixture, expect):
    (f.main / "home/dot_zshrc").write_text("changed\n")
    r = f.run("start", "new")
    expect(r.returncode == 1 and "uncommitted" in r.stderr, f"a dirty main should stop: {r.stderr}")
    expect(not f.wts.exists() and not f.has_branch("new"), "no workspace")


@scenario
def start_refuses_main_ahead(f: Fixture, expect):
    commit(f.main, "home/dot_local")
    r = f.run("start", "new")
    expect(r.returncode == 1 and "not on origin/main" in r.stderr, f"local commits on main should stop: {r.stderr}")
    expect(not f.wts.exists(), "no workspace")


@scenario
def start_drift(f: Fixture, expect):
    f.upstream_commit("home/dot_new")
    f.status.write_text("MM /h/.claude.json\nMM /h/.zshrc\n", newline="\n")
    r = f.run("start", "new")
    expect(
        r.returncode == 1 and "MM /h/.zshrc" in r.stderr and ".claude.json" not in r.stderr,
        f"only the changed plain target should stop: {r.stderr}",
    )
    expect("update" not in f.calls() and not f.wts.exists(), f"nothing pulled: {f.calls()}")
    # A modify_ target alone doesn't stop it; ~ differing from an up-to-date main gets applied.
    f.status.write_text("MM /h/.claude.json\n M /h/.gitconfig\n", newline="\n")
    r = f.run("start", "new")
    expect(r.returncode == 0 and (f.wts / "main-ws-agent-new").is_dir(), f"start should succeed: {r.stderr}")
    f.reset_calls()
    f.status.write_text(" M /h/.gitconfig\n", newline="\n")
    git("fetch", "--quiet", cwd=f.main)
    r = f.run("sync")
    expect(r.returncode == 0, f"sync should succeed: {r.stderr}")
    log = f.calls()
    expect("chezmoi-fast apply --no-tty" in log and "update" not in log, f"current main: apply only: {log}")


@scenario
def sync_without_workspace(f: Fixture, expect):
    f.upstream_commit("home/dot_new")
    f.status.write_text(PENDING, newline="\n")
    r = f.run("sync")
    expect(r.returncode == 0, f"sync should succeed: {r.stderr}")
    expect("chezmoi-fast apply --no-tty" in f.calls(), f"should apply: {f.calls()}")
    expect(git("rev-parse", "main", cwd=f.main) == git("rev-parse", "main", cwd=f.origin), "main should match origin")
    expect(not f.wts.exists(), "sync creates no workspace")
    expect(git("worktree", "list", "--porcelain", cwd=f.main).count("worktree ") == 2, "still main and wt only")


# --- apply ----------------------------------------------------------------------


@scenario
def apply_uncommitted(f: Fixture, expect):
    (f.wt / "home/dot_zshrc").write_text("edited\n")
    (f.wt / "home/dot_new").write_text("new\n")
    git("add", "home/dot_zshrc", cwd=f.wt)
    (f.wt / "home/dot_zshrc").write_text("edited again\n")
    r = f.run("apply", sh(f.wt))
    expect(r.returncode == 0, f"apply should succeed with staged, unstaged, and untracked edits: {r.stderr}")
    log = f.calls()
    want = f"chezmoi-fast -S {sh(f.tree)} apply --no-tty"
    expect(want in log, f"should apply the merge with chezmoi-fast: {log}")
    hooks = "pre-commit run --files home/dot_zshrc home/dot_new\n"
    expect(index(log, hooks) < index(log, want), f"pre-commit checks the changed files, first: {log}")
    expect("verify-dotfiles" not in log, f"no nix build: {log}")
    expect(git("log", "-1", "--format=%s", "main", cwd=f.origin) == "a", "apply must not push")
    expect(
        f.tree_file("home/dot_zshrc") == "edited again\n" and f.tree_file("home/dot_new") == "new\n",
        "the merge should hold the working tree's files",
    )
    expect(
        git("show", ":home/dot_zshrc", cwd=f.wt) == "edited"
        and git("status", "--porcelain", cwd=f.wt).splitlines() == ["MM home/dot_zshrc", "?? home/dot_new"],
        "the snapshot must leave the worktree's index and files alone",
    )
    expect(f.applied() == ["feat"] and not f.lock.exists(), f"records the apply, releases the lock: {f.applied()}")
    # Defaults to the checkout holding the script.
    f.reset_calls()
    r = subprocess.run(
        ["bash", str(f.wt / "scripts/dotfiles.sh"), "apply"], cwd=f.tmp, env=f.env, text=True, capture_output=True
    )
    expect(r.returncode == 0 and want in f.calls(), f"apply with no argument applies its own checkout: {r.stderr}")


@scenario
def apply_secrets_use_plain_chezmoi(f: Fixture, expect):
    (f.wt / "home/dot_netrc.tmpl").write_text('{{ onepasswordRead "op://v/i/f" }}\n')
    r = f.run("apply", sh(f.wt))
    expect(
        r.returncode == 0 and f"chezmoi -S {sh(f.tree)} apply --no-tty" in f.calls(),
        f"untracked 1Password: {f.calls()}",
    )
    (f.wt / "home/dot_netrc.tmpl").unlink()
    f.reset_calls()
    (f.wt / "home/dot_zshrc").write_text('{{ onepasswordRead "op://v/i/f" }}\n')
    r = f.run("apply", sh(f.wt))
    expect(
        r.returncode == 0 and f"chezmoi -S {sh(f.tree)} apply --no-tty" in f.calls(), f"tracked 1Password: {f.calls()}"
    )
    git("checkout", "--", "home/dot_zshrc", cwd=f.wt)
    f.reset_calls()
    (f.wt / "home/key.age").write_text("x\n")
    r = f.run("apply", sh(f.wt))
    expect(r.returncode == 0 and f"chezmoi -S {sh(f.tree)} apply --no-tty" in f.calls(), f"untracked .age: {f.calls()}")
    f.reset_calls()
    r = f.run("apply", sh(f.wt))
    expect(
        r.returncode == 0 and f"chezmoi-fast -S {sh(f.tree)} apply --no-tty" in f.calls(),
        f"re-applying unchanged secrets needs no 1Password: {f.calls()}",
    )


@scenario
def apply_init_for_config_template(f: Fixture, expect):
    r = f.run("apply", sh(f.wt))
    expect(r.returncode == 0 and "--init" not in f.calls(), f"no --init without a config change: {f.calls()}")
    f.reset_calls()
    (f.wt / "home/.chezmoi.toml.tmpl").write_text("[data]\n")
    r = f.run("apply", sh(f.wt))
    expect(r.returncode == 0, f"apply should succeed: {r.stderr}")
    expect(
        f"chezmoi -S {sh(f.tree)} apply --init --no-tty" in f.calls(),
        f"config change: --init, plain chezmoi: {f.calls()}",
    )
    expect("chezmoi.toml" in r.stdout and "returns to main's" in r.stdout, f"should note chezmoi.toml: {r.stdout}")
    f.reset_calls()
    r = f.run("abort", sh(f.wt))
    expect(
        r.returncode == 0 and "chezmoi apply --init --no-tty" in f.calls() and not f.tree.exists(),
        f"abort re-inits from main, then removes the merge's worktree: {f.calls()} {r.stderr}",
    )


@scenario
def apply_nix_builds(f: Fixture, expect):
    (f.wt / "home/.chezmoidata").mkdir()
    (f.wt / "home/.chezmoidata/nix.yaml").write_text("x: 1\n")
    r = f.run("apply", sh(f.wt))
    expect(r.returncode == 0 and "verify-dotfiles nix-build" in f.calls(), f"nix changes build: {f.calls()}")


@scenario
def apply_refusals(f: Fixture, expect):
    r = f.run("apply", sh(f.main))
    expect(
        r.returncode == 1 and "not a jj workspace or linked worktree" in r.stderr,
        f"main checkout should stop: {r.stderr}",
    )
    # A conflict fails chezmoi apply; the status render runs only then, to name it.
    f.status.write_text("MM /h/.claude.json\nMM /h/.zshrc\n", newline="\n")
    r = f.run("apply", sh(f.wt), APPLY_FAILS="1")
    expect(
        r.returncode == 1 and "MM /h/.zshrc" in r.stderr and ".claude.json" not in r.stderr,
        f"only the changed plain target should be named: {r.stderr}",
    )
    expect(f"{sh(f.tree)} status" in f.calls(), f"a failed apply checks for conflicts: {f.calls()}")
    expect(f.applied() == [] and not f.lock.exists(), f"a failed apply records nothing: {f.applied()}")
    f.status.write_text("MM /h/.claude.json\n", newline="\n")
    r = f.run("apply", sh(f.wt), APPLY_FAILS="1")
    expect(r.returncode == 1 and "apply failed" in r.stderr, f"a failure without a conflict says so: {r.stderr}")
    f.reset_calls()
    r = f.run("apply", sh(f.wt))
    expect(r.returncode == 0, f"a changed modify_ target should not stop apply: {r.stderr}")
    expect(" status" not in f.calls(), f"a successful apply renders once: {f.calls()}")
    f.reset_calls()
    r = f.run("apply", sh(f.wt), PRE_COMMIT_FAILS="1")
    expect(r.returncode == 1 and "pre-commit failed" in r.stderr, f"failed pre-commit should stop: {r.stderr}")
    expect(" apply" not in f.calls(), f"nothing applied: {f.calls()}")


# --- check, land, abort -----------------------------------------------------------


@scenario
def check_validates_only(f: Fixture, expect):
    commit(f.wt, "home/dot_b")
    git("rm", "--quiet", "home/modify_private_dot_claude.json.tmpl", cwd=f.wt)
    git("commit", "--quiet", "-m", "rm", cwd=f.wt)
    r = f.run("check", sh(f.wt))
    expect(r.returncode == 0 and "not pushed" in r.stdout, f"check should pass: {r.stderr}")
    expect(f.origin_head() == "a", "check must not push")
    log = f.calls()
    expect("pre-commit run --files home/dot_b\n" in log, f"pre-commit checks the branch's files that exist: {log}")
    expect(f"chezmoi-fast -S {sh(f.wt)} diff --no-pager" in log, f"should render a diff: {log}")
    expect("update" not in log and "apply --no-tty" not in log, f"check must not apply: {log}")
    (f.wt / "dirty").write_text("x")
    r = f.run("check", sh(f.wt))
    expect(r.returncode == 1 and "commit or drop" in r.stderr, f"a dirty tree should stop: {r.stderr}")


@scenario
def land_rebases_and_folds_fixups(f: Fixture, expect):
    commit(f.wt, "home/dot_b")
    commit(f.wt, "home/dot_d")
    (f.wt / "home/dot_b").write_text("y\n")
    git("commit", "--quiet", "--all", "--fixup", "HEAD~1", cwd=f.wt)
    (f.wt / "dirty").write_text("x")
    r = f.run("land", sh(f.wt))
    expect(r.returncode == 1 and "commit or drop" in r.stderr, f"a dirty tree should stop: {r.stderr}")
    (f.wt / "dirty").unlink()
    f.upstream_commit("home/dot_c")
    f.status.write_text(PENDING, newline="\n")
    r = f.run("land", sh(f.wt))
    expect(r.returncode == 0, f"land should succeed: {r.stderr}")
    subjects = git("log", "--format=%s", "main", cwd=f.origin).splitlines()
    expect(subjects == ["home/dot_d", "home/dot_b", "home/dot_c", "a"], f"rebased, fixup folded: {subjects}")
    expect(git("show", "main~1:home/dot_b", cwd=f.origin) == "y", "the fixup's change should land in dot_b")
    expect("chezmoi-fast apply --no-tty" in f.calls(), f"should apply with chezmoi-fast: {f.calls()}")
    expect(git("rev-parse", "main", cwd=f.main) == git("rev-parse", "main", cwd=f.origin), "main pulled")
    expect(not f.wt.exists() and not f.has_branch("feat"), "should remove the worktree and branch")


@scenario
def land_secrets_from_inside_worktree(f: Fixture, expect):
    commit(f.wt, "home/secret.age")
    f.status.write_text(PENDING, newline="\n")
    r = f.run("land", sh(f.wt), cwd=f.wt)
    expect(r.returncode == 0, f"land should succeed: {r.stderr}")
    expect("chezmoi apply --no-tty" in f.calls(), f"secret changes use plain chezmoi: {f.calls()}")
    expect(
        f.wt.exists() and f"git -C {sh(f.main)} worktree remove {sh(f.wt)}" in r.stdout,
        f"cwd inside the worktree: print, don't remove: {r.stdout}",
    )


@scenario
def land_leaves_launcher_worktree(f: Fixture, expect):
    commit(f.wt, "home/dot_b")
    for reason in ("claude session wt (pid 1 start 2)",):
        git("worktree", "lock", "--reason", reason, sh(f.wt), cwd=f.main)
        for cwd in (f.tmp, f.wt):
            r = f.run("land", sh(f.wt), cwd=cwd)
            expect(r.returncode == 0, f"land from {cwd} should succeed: {r.stderr}")
            expect(
                f.wt.exists() and "launcher cleans up" in r.stdout and "worktree remove" not in r.stdout,
                f"a session launcher's worktree is the launcher's to clean up ({reason}, cwd {cwd}): {r.stdout}",
            )
            commit(f.wt, f"home/dot_{len(reason)}_{cwd.name}")
        git("worktree", "unlock", sh(f.wt), cwd=f.main)
    expect(f.has_branch("feat"), "should keep the branch")


@scenario
def apply_merges_sessions(f: Fixture, expect):
    wt2 = f.add_worktree("feat2")
    (f.wt / "home/dot_a").write_text("a\n")
    commit(wt2, "home/dot_b", "b\n")
    expect(f.run("apply", sh(f.wt)).returncode == 0, "apply wt should succeed")
    r = f.run("apply", sh(wt2))
    expect(r.returncode == 0, f"apply wt2 should succeed alongside wt's: {r.stderr}")
    expect(f.tree_file("home/dot_a") == "a\n" and f.tree_file("home/dot_b") == "b\n", "~ should hold both applies")
    expect(f"feat ({sh(f.wt)})" in r.stdout and f"feat2 ({sh(wt2)})" in r.stdout, f"should list both: {r.stdout}")
    # Re-applying replaces only that worktree's apply.
    (f.wt / "home/dot_a").write_text("a2\n")
    (f.wt / "home/dot_zshrc").write_text("mine\n")
    expect(f.run("apply", sh(f.wt)).returncode == 0, "re-apply wt should succeed")
    expect(f.tree_file("home/dot_a") == "a2\n" and f.tree_file("home/dot_b") == "b\n", "wt's new edit, wt2's apply")
    # wt2's unapplied edits stay out of ~.
    (wt2 / "home/dot_wip").write_text("wip\n")
    expect(f.run("apply", sh(f.wt)).returncode == 0, "re-apply wt should succeed")
    expect(f.tree_file("home/dot_wip") is None, "another worktree's unapplied edits must stay out of ~")
    # Overlapping changes stop before writing ~ and keep wt2's last apply.
    (wt2 / "home/dot_zshrc").write_text("theirs\n")
    f.reset_calls()
    r = f.run("apply", sh(wt2))
    expect(
        r.returncode == 1 and "home/dot_zshrc" in r.stderr and f"feat ({sh(f.wt)})" in r.stderr,
        f"a conflict should name the file and the other apply: {r.stderr}",
    )
    expect(" apply" not in f.calls(), f"a conflicting apply writes nothing: {f.calls()}")
    expect(f.applied() == ["feat", "feat2"] and not f.lock.exists(), f"keeps both applies: {f.applied()}")
    expect(f.tree_file("home/dot_zshrc") == "mine\n", "the merge ~ holds stays")
    # The apply of a branch no worktree has checked out drops out.
    git("worktree", "remove", "--force", sh(wt2), cwd=f.main)
    r = f.run("apply", sh(f.wt))
    expect(r.returncode == 0 and "dropped the apply of feat2" in r.stdout, f"should drop feat2: {r.stdout} {r.stderr}")
    expect(f.applied() == ["feat"] and f.tree_file("home/dot_b") is None, f"only wt's apply remains: {f.applied()}")


@scenario
def land_and_abort_keep_other_applies(f: Fixture, expect):
    wt2 = f.add_worktree("feat2")
    commit(f.wt, "home/dot_b")
    (wt2 / "home/dot_c").write_text("c\n")
    expect(f.run("apply", sh(f.wt)).returncode == 0, "apply wt should succeed")
    expect(f.run("apply", sh(wt2)).returncode == 0, "apply wt2 should succeed")
    r = f.run("land", sh(f.wt))
    expect(r.returncode == 0, f"land should succeed while another worktree is applied: {r.stderr}")
    expect(f.applied() == ["feat2"], f"land drops only its own apply: {f.applied()}")
    expect(f.tree_file("home/dot_b") == "x\n" and f.tree_file("home/dot_c") == "c\n", "landed main plus wt2's apply")
    expect(git("rev-parse", "main", cwd=f.main) == git("rev-parse", "main", cwd=f.origin), "main follows the push")
    f.reset_calls()
    r = f.run("abort", sh(wt2))
    expect(r.returncode == 0, f"abort should succeed: {r.stderr}")
    expect("chezmoi-fast apply --init --no-tty" in f.calls(), f"~ goes back to main: {f.calls()}")
    expect(f.applied() == [] and not f.tree.exists(), f"nothing left applied: {f.applied()}")
    wt3 = f.add_worktree("feat3")
    expect(f.run("apply", sh(wt3)).returncode == 0, "after abort, an apply starts afresh")


@scenario
def sync_keeps_applies(f: Fixture, expect):
    (f.wt / "home/dot_mine").write_text("m\n")
    expect(f.run("apply", sh(f.wt)).returncode == 0, "apply should succeed")
    f.upstream_commit("home/dot_up")
    f.reset_calls()
    r = f.run("sync")
    expect(r.returncode == 0, f"sync should succeed: {r.stderr}")
    expect(f"chezmoi-fast -S {sh(f.tree)} apply --no-tty" in f.calls(), f"sync applies the merge: {f.calls()}")
    expect(f.tree_file("home/dot_up") == "x\n" and f.tree_file("home/dot_mine") == "m\n", "new main plus wt's apply")
    expect(
        git("rev-parse", "main", cwd=f.main) == git("rev-parse", "origin/main", cwd=f.main),
        "sync should bring main up to origin/main",
    )


@scenario
def apply_waits_for_the_lock(f: Fixture, expect):
    # bash prints the pid that kill -0 knows it by, which on Windows is not Popen's.
    holder = subprocess.Popen(["bash", "-c", "echo $$; exec sleep 2"], stdout=subprocess.PIPE, text=True)
    pid = holder.stdout.readline().strip()
    # Reap it once it exits, so its pid stops answering kill -0.
    threading.Thread(target=holder.wait, daemon=True).start()
    f.lock.mkdir()
    (f.lock / "pid").write_text(f"{pid}\n", newline="\n")
    r = f.run("apply", sh(f.wt))
    expect(r.returncode == 0, f"apply should succeed once the holder exits: {r.stderr}")
    expect(f"waiting for another dotfiles.sh run (pid {pid})" in r.stderr, f"should say it waits: {r.stderr}")
    expect(not f.lock.exists(), "should release the lock")


@scenario
def abort_dirty_worktree(f: Fixture, expect):
    commit(f.wt, "home/dot_added")
    (f.wt / "home/dot_untracked").write_text("x\n")
    (f.wt / "home/dot_zshrc").write_text("edited\n")
    expect(f.run("apply", sh(f.wt)).returncode == 0, "apply should succeed")
    f.reset_calls()
    r = f.run("abort", sh(f.wt))
    expect(r.returncode == 0, f"abort should succeed on a dirty tree: {r.stderr}")
    log = f.calls()
    expect("chezmoi-fast apply --init --no-tty" in log, f"should restore ~ from main: {log}")
    expect(f.applied() == [] and not f.tree.exists(), f"should drop the apply: {f.applied()}")
    expect(not f.wt.exists() and not f.has_branch("feat"), "should remove the worktree and branch")
    expect("home/dot_added" in r.stdout and "home/dot_untracked" in r.stdout, f"should list added sources: {r.stdout}")
    expect("dot_zshrc" not in r.stdout, f"a modified source isn't new: {r.stdout}")
    expect(f.origin_head() == "a", "abort must not push")


@scenario
def abort_keeps_claude_and_cwd_worktree(f: Fixture, expect):
    r = f.run("abort", sh(f.wt), cwd=f.wt)
    expect(r.returncode == 0, f"abort should succeed: {r.stderr}")
    expect(
        f.wt.exists() and f"worktree remove --force {sh(f.wt)} && git -C {sh(f.main)} branch -D feat" in r.stdout,
        f"cwd inside the worktree: print, don't remove: {r.stdout}",
    )
    expect("added these sources" not in r.stdout, f"nothing new to list: {r.stdout}")
    git("worktree", "lock", "--reason", "claude session wt (pid 1 start 2)", sh(f.wt), cwd=f.main)
    r = f.run("abort", sh(f.wt))
    expect(
        r.returncode == 0 and f.wt.exists() and "launcher cleans up" in r.stdout,
        f"a claude -w worktree is Claude Code's to clean up: {r.stdout} {r.stderr}",
    )
    expect(f.has_branch("feat"), "should keep the branch")


# --- jj workspaces ----------------------------------------------------------------


@scenario
def jj_apply_and_land(f: Fixture, expect):
    ws = f.add_workspace("t1")
    (f.wt / "home/dot_a").write_text("a\n")
    expect(f.run("apply", sh(f.wt)).returncode == 0, "a git worktree's apply should succeed")
    (ws / "home/dot_b").write_text("b\n")
    r = f.run("apply", sh(ws))
    expect(r.returncode == 0, f"apply should succeed: {r.stderr}")
    expect(f.tree_file("home/dot_a") == "a\n" and f.tree_file("home/dot_b") == "b\n", "~ should hold both applies")
    r = f.run("land", sh(ws))
    expect(r.returncode == 1 and "describe these changes" in r.stderr, f"no description should stop: {r.stderr}")
    f.jj("commit", "-m", "add b", cwd=ws)
    f.upstream_commit("home/dot_c")
    r = f.run("check", sh(ws))
    expect(r.returncode == 0 and f.origin_head() == "home/dot_c", f"check should pass without pushing: {r.stderr}")
    r = f.run("land", sh(ws))
    expect(r.returncode == 0, f"land should succeed: {r.stderr}")
    subjects = git("log", "--format=%s", "main", cwd=f.origin).splitlines()
    expect(subjects == ["add b", "home/dot_c", "a"], f"should land without the empty @: {subjects}")
    expect("gpgsig" in git("cat-file", "commit", "main", cwd=f.origin), "should sign the landed commit")
    expect(f.applied() == ["feat"], f"should keep the worktree's apply only: {f.applied()}")
    expect(git("status", "-sb", cwd=f.main) == "## main...origin/main", "main should follow origin/main")
    expect(not ws.exists() and "main-ws-agent-t1" not in f.jj("workspace", "list", cwd=f.main), "should remove it")


@scenario
def jj_conflicts_stop(f: Fixture, expect):
    ws = f.add_workspace("t1")
    (ws / "home/dot_zshrc").write_text("mine\n")
    f.jj("describe", "-m", "mine", cwd=ws)
    f.upstream_commit("home/dot_zshrc", "theirs\n")
    for command in ("land", "apply"):
        r = f.run(command, sh(ws))
        expect(r.returncode == 1 and "have conflicts" in r.stderr, f"{command} should stop: {r.stderr}")
    expect(f.origin_head() == "home/dot_zshrc" and f.applied() == [], "nothing pushed or applied")
    (ws / "home/dot_zshrc").write_text("both\n")
    r = f.run("land", sh(ws))
    expect(r.returncode == 0 and f.origin_head() == "mine", f"land should succeed once resolved: {r.stderr}")


@scenario
def jj_detached_main(f: Fixture, expect):
    ws = f.add_workspace("t1")
    f.upstream_commit("home/secret.age")
    f.status.write_text(PENDING, newline="\n")
    f.jj("git", "fetch", cwd=ws)
    expect(git("branch", "--show-current", cwd=f.main) == "", "a fetch that moves main should detach the main checkout")
    f.reset_calls()
    r = f.run("sync")
    expect(r.returncode == 0, f"sync should succeed: {r.stderr}")
    expect("chezmoi apply --no-tty" in f.calls(), f"should see the fetched secret change: {f.calls()}")
    expect(git("status", "-sb", cwd=f.main) == "## main...origin/main", "should return to main")


@scenario
def jj_abort(f: Fixture, expect):
    ws = f.add_workspace("t1")
    r = f.run("land", sh(ws))
    expect(r.returncode == 1 and "nothing to land" in r.stderr, f"an empty workspace should stop: {r.stderr}")
    (ws / "home/dot_b").write_text("b\n")
    expect(f.run("apply", sh(ws)).returncode == 0, "apply should succeed")
    r = f.run("abort", sh(ws), cwd=ws)
    expect(r.returncode == 0 and ws.exists(), f"cwd inside the workspace: keep it: {r.stderr}")
    expect("workspace forget main-ws-agent-t1" in r.stdout, f"should print the removal: {r.stdout}")
    r = f.run("abort", sh(ws))
    expect(r.returncode == 0 and not ws.exists(), f"abort should remove the workspace: {r.stderr}")
    expect("home/dot_b" in r.stdout and f.applied() == [], f"should list added sources: {r.stdout}")
    expect(f.origin_head() == "a", "abort must not push")


# --- the chezmoi source ---------------------------------------------------------------


@scenario
def stops_when_source_path_fails(f: Fixture, expect):
    commit(f.wt, "home/dot_b")
    for args in (("start", "new"), ("sync",), ("apply", sh(f.wt)), ("land", sh(f.wt)), ("abort", sh(f.wt))):
        r = f.run(*args, CHEZMOI_SOURCE_FAILS="1")
        expect(r.returncode == 1 and "source-path failed" in r.stderr, f"{args[0]} should stop: {r.stderr}")
    expect(f.origin_head() == "a" and f.wt.exists() and not f.wts.exists(), "nothing pushed, removed, or created")
    expect(" apply" not in f.calls() and "update" not in f.calls(), f"nothing applied: {f.calls()}")


@scenario
def stops_for_another_source(f: Fixture, expect):
    other = f.tmp / "other"
    git("init", "--quiet", str(other), cwd=f.tmp)
    plain = f.tmp / "plain"
    plain.mkdir()
    commit(f.wt, "home/dot_b")
    for source, want in ((other, "belongs to"), (plain, "not in a git checkout")):
        for args in (("start", "new"), ("apply", sh(f.wt)), ("check", sh(f.wt)), ("land", sh(f.wt))):
            r = f.run(*args, CHEZMOI_SOURCE=str(source))
            expect(r.returncode == 1 and want in r.stderr, f"{args[0]} with source {source.name}: {r.stderr}")
    expect(f.origin_head() == "a" and not f.wts.exists(), "nothing pushed or created")
    expect(" apply" not in f.calls() and "update" not in f.calls(), f"nothing applied: {f.calls()}")


@scenario
def usage(f: Fixture, expect):
    for args in ((), ("ship",), ("--check",)):
        r = f.run(*args)
        expect(r.returncode == 2 and "dotfiles.sh start" in r.stderr, f"{args} should print usage: {r.stderr}")


SCENARIOS = (
    start_up_to_date,
    start_pulls_origin_main,
    start_secrets_use_plain_chezmoi,
    start_refuses_dirty_main,
    start_refuses_main_ahead,
    start_drift,
    sync_without_workspace,
    apply_uncommitted,
    apply_secrets_use_plain_chezmoi,
    apply_init_for_config_template,
    apply_nix_builds,
    apply_refusals,
    check_validates_only,
    land_rebases_and_folds_fixups,
    land_secrets_from_inside_worktree,
    land_leaves_launcher_worktree,
    apply_merges_sessions,
    land_and_abort_keep_other_applies,
    sync_keeps_applies,
    apply_waits_for_the_lock,
    abort_dirty_worktree,
    abort_keeps_claude_and_cwd_worktree,
    jj_apply_and_land,
    jj_conflicts_stop,
    jj_detached_main,
    jj_abort,
    stops_when_source_path_fails,
    stops_for_another_source,
    usage,
)


def main() -> int:
    # Each scenario has its own repos and stubs, so they run side by side.
    with ThreadPoolExecutor(max_workers=min(8, max(1, os.cpu_count() or 1))) as pool:
        results = list(pool.map(lambda run: run(), SCENARIOS))
    failures = [f for result in results for f in result]
    for f in failures:
        print(f, file=sys.stderr)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
