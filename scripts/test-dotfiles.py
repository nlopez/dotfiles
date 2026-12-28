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
*target-path*)
  for a; do
    case "$a" in
      */modify_private_dot_claude.json.tmpl) echo /h/.claude.json ;;
      */modify_private_settings.json.py.tmpl) echo /h/settings.json.py ;;
    esac
  done
  ;;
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
        (self.main / "home/modify_private_settings.json.py.tmpl").write_text("m\n")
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
def start_leaves_home_alone(f: Fixture, expect):
    f.upstream_commit("home/dot_new")
    r = f.run("start", "new")
    wt = f.wts / "main-ws-agent-new"
    expect(r.returncode == 0, f"start should succeed: {r.stderr}")
    expect((wt / ".jj/repo").is_file(), "should create a jj workspace")
    expect(git("rev-parse", "HEAD", cwd=wt) == git("rev-parse", "main", cwd=f.origin), "should base it on origin/main")
    expect(sh(wt) in r.stdout, f"should print the workspace: {r.stdout}")
    expect("chezmoi" not in f.calls(), f"start should not render or write ~: {f.calls()}")
    r = f.run("start", "new")
    expect(r.returncode == 1 and "already exists" in r.stderr, f"an existing workspace should stop: {r.stderr}")
    f.wts.joinpath("main-ws-agent-other").mkdir(parents=True)
    r = f.run("start", "other")
    expect(r.returncode == 1 and "already exists" in r.stderr, f"an existing directory should stop: {r.stderr}")
    for args in (("start",), ("start", "main"), ("start", "a/b")):
        r = f.run(*args)
        expect(r.returncode == 1 and "not main" in r.stderr, f"{args} should stop: {r.stderr}")


@scenario
def sync_secrets_use_plain_chezmoi(f: Fixture, expect):
    f.status.write_text(PENDING, newline="\n")
    f.upstream_commit("home/secret.age")
    r = f.run("sync")
    expect(r.returncode == 0 and "chezmoi apply --no-tty" in f.calls(), f"a .age file: {f.calls()}")
    f.reset_calls()
    f.upstream_commit("home/dot_netrc.tmpl", '{{ onepasswordRead "op://v/i/f" }}\n')
    r = f.run("sync")
    expect(r.returncode == 0 and "chezmoi apply --no-tty" in f.calls(), f"a 1Password read: {f.calls()}")


@scenario
def sync_refuses_dirty_or_ahead_main(f: Fixture, expect):
    (f.main / "home/dot_zshrc").write_text("changed\n")
    r = f.run("sync")
    expect(r.returncode == 1 and "uncommitted" in r.stderr, f"a dirty main should stop: {r.stderr}")
    git("checkout", "--", ".", cwd=f.main)
    commit(f.main, "home/dot_local")
    for args in (("sync",), ("preview", sh(f.wt))):
        r = f.run(*args)
        expect(r.returncode == 1 and "not pushed yet" in r.stderr, f"{args[0]} should stop: {r.stderr}")
    expect(" apply" not in f.calls(), f"nothing applied: {f.calls()}")


@scenario
def sync_drift(f: Fixture, expect):
    f.upstream_commit("home/dot_new")
    f.status.write_text("MM /h/.claude.json\nMM /h/.zshrc\n", newline="\n")
    r = f.run("sync")
    expect(
        r.returncode == 1 and "MM /h/.zshrc" in r.stderr and ".claude.json" not in r.stderr,
        f"only the changed plain target should stop: {r.stderr}",
    )
    expect(" apply" not in f.calls(), f"nothing applied: {f.calls()}")
    # A modify_ target alone doesn't stop it; ~ differing from an up-to-date main gets applied.
    f.status.write_text("MM /h/.claude.json\n M /h/.gitconfig\n", newline="\n")
    r = f.run("sync")
    expect(r.returncode == 0 and "chezmoi-fast apply --no-tty" in f.calls(), f"sync should apply: {r.stderr}")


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
    r = f.run("preview", sh(f.wt))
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
        ["bash", str(f.wt / "scripts/dotfiles.sh"), "preview"], cwd=f.tmp, env=f.env, text=True, capture_output=True
    )
    expect(r.returncode == 0 and want in f.calls(), f"apply with no argument applies its own checkout: {r.stderr}")


@scenario
def apply_secrets_use_plain_chezmoi(f: Fixture, expect):
    (f.wt / "home/dot_netrc.tmpl").write_text('{{ onepasswordRead "op://v/i/f" }}\n')
    r = f.run("preview", sh(f.wt))
    expect(
        r.returncode == 0 and f"chezmoi -S {sh(f.tree)} apply --no-tty" in f.calls(),
        f"untracked 1Password: {f.calls()}",
    )
    (f.wt / "home/dot_netrc.tmpl").unlink()
    f.reset_calls()
    (f.wt / "home/dot_zshrc").write_text('{{ onepasswordRead "op://v/i/f" }}\n')
    r = f.run("preview", sh(f.wt))
    expect(
        r.returncode == 0 and f"chezmoi -S {sh(f.tree)} apply --no-tty" in f.calls(), f"tracked 1Password: {f.calls()}"
    )
    git("checkout", "--", "home/dot_zshrc", cwd=f.wt)
    f.reset_calls()
    (f.wt / "home/key.age").write_text("x\n")
    r = f.run("preview", sh(f.wt))
    expect(r.returncode == 0 and f"chezmoi -S {sh(f.tree)} apply --no-tty" in f.calls(), f"untracked .age: {f.calls()}")
    f.reset_calls()
    r = f.run("preview", sh(f.wt))
    expect(
        r.returncode == 0 and f"chezmoi-fast -S {sh(f.tree)} apply --no-tty" in f.calls(),
        f"re-applying unchanged secrets needs no 1Password: {f.calls()}",
    )


@scenario
def apply_init_for_config_template(f: Fixture, expect):
    r = f.run("preview", sh(f.wt))
    expect(r.returncode == 0 and "--init" not in f.calls(), f"no --init without a config change: {f.calls()}")
    f.reset_calls()
    (f.wt / "home/.chezmoi.toml.tmpl").write_text("[data]\n")
    r = f.run("preview", sh(f.wt))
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
    r = f.run("preview", sh(f.wt))
    expect(r.returncode == 0 and "verify-dotfiles nix-build" in f.calls(), f"nix changes build: {f.calls()}")


@scenario
def apply_refusals(f: Fixture, expect):
    r = f.run("preview", sh(f.main))
    expect(
        r.returncode == 1 and "not a jj workspace or linked worktree" in r.stderr,
        f"main checkout should stop: {r.stderr}",
    )
    # A conflict fails chezmoi apply; the status render runs only then, to name it.
    f.status.write_text("MM /h/.claude.json\nMM /h/settings.json\nMM /h/.zshrc\n", newline="\n")
    r = f.run("preview", sh(f.wt), APPLY_FAILS="1")
    expect(
        r.returncode == 1
        and "MM /h/.zshrc" in r.stderr
        and ".claude.json" not in r.stderr
        and "settings.json" not in r.stderr,
        f"only the changed plain target should be named: {r.stderr}",
    )
    expect(f"{sh(f.tree)} status" in f.calls(), f"a failed apply checks for conflicts: {f.calls()}")
    expect(f.applied() == [] and not f.lock.exists(), f"a failed apply records nothing: {f.applied()}")
    f.status.write_text("MM /h/.claude.json\nMM /h/settings.json\n", newline="\n")
    r = f.run("preview", sh(f.wt), APPLY_FAILS="1")
    expect(r.returncode == 1 and "apply failed" in r.stderr, f"a failure without a conflict says so: {r.stderr}")
    f.reset_calls()
    r = f.run("preview", sh(f.wt))
    expect(r.returncode == 0, f"a changed modify_ target should not stop apply: {r.stderr}")
    expect(" status" not in f.calls(), f"a successful apply renders once: {f.calls()}")
    f.reset_calls()
    r = f.run("preview", sh(f.wt), PRE_COMMIT_FAILS="1")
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
def check_rebases_and_folds_fixups(f: Fixture, expect):
    commit(f.wt, "home/dot_b")
    commit(f.wt, "home/dot_d")
    (f.wt / "home/dot_b").write_text("y\n")
    git("commit", "--quiet", "--all", "--fixup", "HEAD~1", cwd=f.wt)
    f.upstream_commit("home/dot_c")
    expect(f.run("sync").returncode == 0, "sync should succeed")
    r = f.run("check", sh(f.wt))
    expect(r.returncode == 0, f"check should succeed: {r.stderr}")
    subjects = git("log", "--format=%s", "feat", cwd=f.main).splitlines()
    expect(subjects == ["home/dot_d", "home/dot_b", "home/dot_c", "a"], f"rebased, fixup folded: {subjects}")
    r = f.run("handoff", "task", sh(f.wt))
    expect(r.returncode == 1 and "not an agent's jj workspace" in r.stderr, f"a git worktree can't: {r.stderr}")


@scenario
def apply_merges_sessions(f: Fixture, expect):
    wt2 = f.add_worktree("feat2")
    (f.wt / "home/dot_a").write_text("a\n")
    commit(wt2, "home/dot_b", "b\n")
    expect(f.run("preview", sh(f.wt)).returncode == 0, "apply wt should succeed")
    r = f.run("preview", sh(wt2))
    expect(r.returncode == 0, f"apply wt2 should succeed alongside wt's: {r.stderr}")
    expect(f.tree_file("home/dot_a") == "a\n" and f.tree_file("home/dot_b") == "b\n", "~ should hold both applies")
    expect(f"feat ({sh(f.wt)})" in r.stdout and f"feat2 ({sh(wt2)})" in r.stdout, f"should list both: {r.stdout}")
    # Re-applying replaces only that worktree's apply.
    (f.wt / "home/dot_a").write_text("a2\n")
    (f.wt / "home/dot_zshrc").write_text("mine\n")
    expect(f.run("preview", sh(f.wt)).returncode == 0, "re-apply wt should succeed")
    expect(f.tree_file("home/dot_a") == "a2\n" and f.tree_file("home/dot_b") == "b\n", "wt's new edit, wt2's apply")
    # wt2's unapplied edits stay out of ~.
    (wt2 / "home/dot_wip").write_text("wip\n")
    expect(f.run("preview", sh(f.wt)).returncode == 0, "re-apply wt should succeed")
    expect(f.tree_file("home/dot_wip") is None, "another worktree's unapplied edits must stay out of ~")
    # Overlapping changes stop before writing ~ and keep wt2's last apply.
    (wt2 / "home/dot_zshrc").write_text("theirs\n")
    f.reset_calls()
    r = f.run("preview", sh(wt2))
    expect(
        r.returncode == 1 and "home/dot_zshrc" in r.stderr and f"feat ({sh(f.wt)})" in r.stderr,
        f"a conflict should name the file and the other apply: {r.stderr}",
    )
    expect(" apply" not in f.calls(), f"a conflicting apply writes nothing: {f.calls()}")
    expect(f.applied() == ["feat", "feat2"] and not f.lock.exists(), f"keeps both applies: {f.applied()}")
    expect(f.tree_file("home/dot_zshrc") == "mine\n", "the merge ~ holds stays")
    # The apply of a branch no worktree has checked out drops out.
    git("worktree", "remove", "--force", sh(wt2), cwd=f.main)
    r = f.run("preview", sh(f.wt))
    expect(
        r.returncode == 0 and "dropped the preview of feat2" in r.stdout, f"should drop feat2: {r.stdout} {r.stderr}"
    )
    expect(f.applied() == ["feat"] and f.tree_file("home/dot_b") is None, f"only wt's apply remains: {f.applied()}")


@scenario
def abort_keeps_other_previews(f: Fixture, expect):
    wt2 = f.add_worktree("feat2")
    (f.wt / "home/dot_b").write_text("b\n")
    (wt2 / "home/dot_c").write_text("c\n")
    expect(f.run("preview", sh(f.wt)).returncode == 0, "preview wt should succeed")
    expect(f.run("preview", sh(wt2)).returncode == 0, "preview wt2 should succeed")
    r = f.run("abort", sh(f.wt))
    expect(r.returncode == 0, f"abort should succeed while another worktree is previewed: {r.stderr}")
    expect(f.applied() == ["feat2"], f"abort drops only its own preview: {f.applied()}")
    expect(f.tree_file("home/dot_b") is None and f.tree_file("home/dot_c") == "c\n", "main plus wt2's preview")
    f.reset_calls()
    r = f.run("abort", sh(wt2))
    expect(r.returncode == 0, f"abort should succeed: {r.stderr}")
    expect("chezmoi-fast apply --init --no-tty" in f.calls(), f"~ goes back to main: {f.calls()}")
    expect(f.applied() == [] and not f.tree.exists(), f"nothing left previewed: {f.applied()}")
    wt3 = f.add_worktree("feat3")
    f.reset_calls()
    r = f.run("abort", sh(wt3))
    expect(r.returncode == 0 and "chezmoi-fast" not in f.calls(), f"never previewed: leave ~ alone: {f.calls()}")


@scenario
def sync_keeps_applies(f: Fixture, expect):
    (f.wt / "home/dot_mine").write_text("m\n")
    expect(f.run("preview", sh(f.wt)).returncode == 0, "apply should succeed")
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
    r = f.run("preview", sh(f.wt))
    expect(r.returncode == 0, f"apply should succeed once the holder exits: {r.stderr}")
    expect(f"waiting for another dotfiles.sh run (pid {pid})" in r.stderr, f"should say it waits: {r.stderr}")
    expect(not f.lock.exists(), "should release the lock")


@scenario
def abort_dirty_worktree(f: Fixture, expect):
    commit(f.wt, "home/dot_added")
    (f.wt / "home/dot_untracked").write_text("x\n")
    (f.wt / "home/dot_zshrc").write_text("edited\n")
    expect(f.run("preview", sh(f.wt)).returncode == 0, "apply should succeed")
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
def parallel_handoffs_to_push(f: Fixture, expect):
    one, two, three = (f.add_workspace(s) for s in ("one", "two", "three"))
    (one / "home/dot_b").write_text("b\n")
    r = f.run("handoff", "add-b", "one")
    expect(r.returncode == 1 and "describe these changes" in r.stderr, f"no description should stop: {r.stderr}")
    for ws, slot, name in ((one, "one", "b"), (two, "two", "c"), (three, "three", "wip")):
        (ws / f"home/dot_{name}").write_text(f"{name}\n")
        f.jj("describe", "-m", f"add {name}", cwd=ws)
        if slot != "three":
            r = f.run("handoff", f"add-{name}", slot)
            expect(r.returncode == 0, f"{slot} should hand off: {r.stderr}")
    expect(git("rev-parse", "main", cwd=f.main) == git("rev-parse", "main", cwd=f.origin), "handoff leaves main alone")
    r = f.run("status")
    expect("agent/one/add-b" in r.stdout and "agent/two/add-c" in r.stdout, f"should list both: {r.stdout}")
    # An edit made after the handoff survives integrate and stays out of it.
    (one / "home/dot_later").write_text("later\n")
    f.upstream_commit("home/dot_up")
    f.reset_calls()
    r = f.run("integrate")
    expect(r.returncode == 0, f"integrate should succeed: {r.stderr}")
    subjects = git("log", "--format=%s", "main", cwd=f.main).splitlines()
    expect(
        sorted(subjects[:2]) == ["add b", "add c"] and subjects[2:] == ["home/dot_up", "a"],
        f"both handoffs over origin/main, one line: {subjects}",
    )
    expect("gpgsig" in git("cat-file", "commit", "main", cwd=f.main), "should sign the commits")
    expect(git("status", "-sb", cwd=f.main) == "## main...origin/main [ahead 2]", "main checked out, clean")
    expect(f.origin_head() == "home/dot_up" and " apply" not in f.calls(), "integrate writes neither origin nor ~")
    expect((one / "home/dot_later").read_text() == "later\n", "should keep the later edit")
    # The push waits for the apply.
    r = f.run("push")
    expect(r.returncode == 1 and "does not hold this main" in r.stderr, f"push before apply should stop: {r.stderr}")
    r = f.run("apply", PRE_COMMIT_FAILS="1")
    expect(r.returncode == 1 and " apply" not in f.calls(), f"failed hooks stop before ~: {f.calls()}")
    r = f.run("apply", APPLY_FAILS="1")
    expect(r.returncode == 1 and f.run("push").returncode == 1, "a failed apply can't be pushed")
    f.reset_calls()
    r = f.run("apply")
    expect(r.returncode == 0 and "chezmoi-fast apply --no-tty" in f.calls(), f"apply: {r.stderr} {f.calls()}")
    expect(f.calls().count(" apply ") == 1, f"one apply for both: {f.calls()}")
    r = f.run("preview", "three")
    expect(r.returncode == 1 and "reserved" in r.stderr, f"a preview would disturb the apply: {r.stderr}")
    expect(f.run("start", "four").returncode == 0, "a new agent can start meanwhile")
    r = f.run("push")
    expect(r.returncode == 0, f"push should succeed: {r.stderr}")
    expect(git("rev-parse", "main", cwd=f.main) == git("rev-parse", "main", cwd=f.origin), "origin gets that main")
    expect(not two.exists(), f"push should remove the finished workspace: {r.stdout} {r.stderr}")
    expect(one.exists() and three.exists(), "keeps those with work not handed off")
    expect((one / "home/dot_later").read_text() == "later\n", "should keep the later edit")
    # The same workspace goes round again.
    f.jj("describe", "-m", "add later", cwd=one)
    r = f.run("handoff", "later", "one")
    expect(r.returncode == 0, f"a second handoff should succeed: {r.stderr}")
    for args in (("integrate", "one"), ("apply",)):
        r = f.run(*args)
        expect(r.returncode == 0, f"second round, {args[0]}: {r.stderr}")
    # A push from inside the workspace leaves it for a later clean.
    r = f.run("push", cwd=one)
    expect(r.returncode == 0 and one.exists() and "this shell is inside it" in r.stdout, f"{r.stdout} {r.stderr}")
    expect(f.origin_head() == "add later", "second round pushed")
    r = f.run("clean")
    expect(r.returncode == 0 and not one.exists(), f"clean should remove it: {r.stdout} {r.stderr}")


@scenario
def integrate_leaves_conflicts_out(f: Fixture, expect):
    one, two, three = (f.add_workspace(s) for s in ("one", "two", "three"))
    for ws, slot, name in ((one, "one", "zshrc"), (two, "two", "zshrc"), (three, "three", "c")):
        (ws / f"home/dot_{name}").write_text(f"{slot}\n")
        f.jj("describe", "-m", slot, cwd=ws)
        r = f.run("handoff", "t", slot)
        expect(r.returncode == 0, f"{slot} should hand off: {r.stderr}")
    r = f.run("integrate", "nobody")
    expect(r.returncode == 1 and "no handoff waiting" in r.stderr, f"an unknown slot should stop: {r.stderr}")
    r = f.run("integrate", "one")
    expect(r.returncode == 0, f"integrating one slot should succeed: {r.stderr}")
    r = f.run("integrate")
    expect(r.returncode == 1 and "agent/two/t: conflicts" in r.stderr, f"should name the conflict: {r.stderr}")
    subjects = git("log", "--format=%s", "main", cwd=f.main).splitlines()
    expect(subjects == ["three", "one", "a"], f"the others go in: {subjects}")
    expect(not f.lock.exists(), "should release the lock")
    # Resolved in its workspace, it goes in next time.
    r = f.run("handoff", "t", "two")
    expect(r.returncode == 1 and "have conflicts" in r.stderr, f"unresolved should stop: {r.stderr}")
    (two / "home/dot_zshrc").write_text("both\n")
    f.jj("squash", cwd=two)
    r = f.run("handoff", "t", "two")
    expect(r.returncode == 0, f"resolved should hand off: {r.stderr}")
    r = f.run("integrate")
    expect(r.returncode == 0, f"should integrate it: {r.stderr}")
    expect(git("show", "main:home/dot_zshrc", cwd=f.main) == "both", "main should hold the resolution")


@scenario
def push_needs_a_fresh_apply(f: Fixture, expect):
    ws = f.add_workspace("one")
    (ws / "home/secret.age").write_text("s\n")
    f.jj("describe", "-m", "one", cwd=ws)
    expect(f.run("preview", "one").returncode == 0, "preview should succeed")
    expect(f.run("handoff", "t", "one").returncode == 0, "handoff should succeed")
    expect(f.run("integrate").returncode == 0, "integrate should succeed")
    r = f.run("push")
    expect(r.returncode == 1 and "does not hold this main" in r.stderr, f"a preview isn't the apply: {r.stderr}")
    r = f.run("apply")
    expect(r.returncode == 0 and "dropped the preview of main-ws-agent-one" in r.stdout, f"{r.stdout} {r.stderr}")
    expect(f.applied() == [] and not f.tree.exists(), f"~ holds main alone: {f.applied()}")
    # origin/main moves between the apply and the push; another workspace's fetch sees it first.
    f.upstream_commit("home/dot_up")
    f.jj("git", "fetch", cwd=ws)
    r = f.run("push")
    expect(r.returncode == 1 and "origin/main moved" in r.stderr, f"should stop: {r.stderr}")
    r = f.run("integrate")
    expect(r.returncode == 0, f"integrate should rebase the unpushed main: {r.stderr}")
    subjects = git("log", "--format=%s", "main", cwd=f.main).splitlines()
    expect(subjects == ["one", "home/dot_up", "a"], f"rebased on origin/main: {subjects}")
    r = f.run("push")
    expect(r.returncode == 1 and "does not hold this main" in r.stderr, f"needs a new apply: {r.stderr}")
    expect(f.run("apply").returncode == 0 and f.run("push").returncode == 0, "then it pushes")
    expect(f.origin_head() == "one", "origin should get it")
    r = f.run("push")
    expect(r.returncode == 1 and "nothing to push" in r.stderr, f"nothing left: {r.stderr}")


@scenario
def integrated_secrets_use_plain_chezmoi(f: Fixture, expect):
    ws = f.add_workspace("one")
    (ws / "home/.chezmoi.toml.tmpl").write_text("[data]\n")
    f.jj("describe", "-m", "one", cwd=ws)
    for args in (("handoff", "t", "one"), ("integrate",), ("apply",)):
        r = f.run(*args)
        expect(r.returncode == 0, f"{args[0]} should succeed: {r.stderr}")
    expect("chezmoi apply --init --no-tty" in f.calls(), f"config change: --init, plain chezmoi: {f.calls()}")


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
    r = f.run("handoff", "t", sh(ws))
    expect(r.returncode == 1 and "nothing to hand off" in r.stderr, f"an empty workspace should stop: {r.stderr}")
    (ws / "home/dot_b").write_text("b\n")
    f.jj("describe", "-m", "b", cwd=ws)
    expect(f.run("preview", sh(ws)).returncode == 0, "preview should succeed")
    expect(f.run("handoff", "t", sh(ws)).returncode == 0, "handoff should succeed")
    r = f.run("abort", sh(ws), cwd=ws)
    expect(r.returncode == 0 and ws.exists(), f"cwd inside the workspace: keep it: {r.stderr}")
    expect("workspace forget main-ws-agent-t1" in r.stdout, f"should print the removal: {r.stdout}")
    expect("home/dot_b" in r.stdout and f.applied() == [], f"should list added sources: {r.stdout}")
    expect("agent/t1" not in f.run("status").stdout, "should drop its handoff")
    r = f.run("abort", sh(ws))
    expect(r.returncode == 0 and not ws.exists(), f"abort should remove the workspace: {r.stderr}")
    expect(f.origin_head() == "a", "abort must not push")


@scenario
def line_endings_are_not_changes(f: Fixture, expect):
    f.upstream_commit(".gitattributes", "* text=auto eol=lf\n*.ps1 text eol=crlf\n")
    ws = f.add_workspace("one")
    (ws / "home/run_a.ps1").write_text("a\n", newline="\n")
    f.jj("describe", "-m", "one", cwd=ws)
    for args in (("handoff", "t", "one"), ("integrate",), ("apply",), ("push",), ("sync",)):
        r = f.run(*args)
        expect(r.returncode == 0, f"{args[0]} should pass over jj's LF in a CRLF file: {r.stderr}")
    (f.main / "home/run_a.ps1").write_text("b\n", newline="\n")
    r = f.run("sync")
    expect(r.returncode == 1 and "uncommitted" in r.stderr, f"a real edit should stop: {r.stderr}")


# --- the chezmoi source ---------------------------------------------------------------


@scenario
def stops_when_source_path_fails(f: Fixture, expect):
    commit(f.wt, "home/dot_b")
    for args in (("sync",), ("preview", sh(f.wt)), ("apply",), ("abort", sh(f.wt))):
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
        for args in (("sync",), ("preview", sh(f.wt)), ("apply",)):
            r = f.run(*args, CHEZMOI_SOURCE=str(source))
            expect(r.returncode == 1 and want in r.stderr, f"{args[0]} with source {source.name}: {r.stderr}")
    expect(f.origin_head() == "a" and not f.wts.exists(), "nothing pushed or created")
    expect(" apply" not in f.calls() and "update" not in f.calls(), f"nothing applied: {f.calls()}")


@scenario
def usage(f: Fixture, expect):
    for args in ((), ("land",), ("--check",)):
        r = f.run(*args)
        expect(r.returncode == 2 and "dotfiles.sh start" in r.stderr, f"{args} should print usage: {r.stderr}")


SCENARIOS = (
    start_leaves_home_alone,
    sync_secrets_use_plain_chezmoi,
    sync_refuses_dirty_or_ahead_main,
    sync_drift,
    sync_without_workspace,
    apply_uncommitted,
    apply_secrets_use_plain_chezmoi,
    apply_init_for_config_template,
    apply_nix_builds,
    apply_refusals,
    check_validates_only,
    check_rebases_and_folds_fixups,
    apply_merges_sessions,
    abort_keeps_other_previews,
    sync_keeps_applies,
    apply_waits_for_the_lock,
    abort_dirty_worktree,
    abort_keeps_claude_and_cwd_worktree,
    parallel_handoffs_to_push,
    integrate_leaves_conflicts_out,
    push_needs_a_fresh_apply,
    integrated_secrets_use_plain_chezmoi,
    jj_detached_main,
    jj_abort,
    line_endings_are_not_changes,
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
