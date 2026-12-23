#!/usr/bin/env python3
"""Run each agent guard hook on sample commands and check which ones it blocks."""

import importlib.machinery
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

HOME = Path(__file__).resolve().parent.parent / "home"
GUARD = HOME / "dot_local/bin/executable_agent-guard"

# Load the guard once and call its main() per case: a fresh interpreter per case
# costs more than the cases. Writing no bytecode keeps __pycache__ out of the source.
sys.dont_write_bytecode = True
_loader = importlib.machinery.SourceFileLoader("agent_guard", str(GUARD))
guard_mod = importlib.util.module_from_spec(importlib.util.spec_from_loader(_loader.name, _loader))
_loader.exec_module(guard_mod)
# The fixtures are repos in a temp directory, which the guard exempts; scratch_and_ask_cases covers that.
SCRATCH_ROOTS, guard_mod.SCRATCH_ROOTS = guard_mod.SCRATCH_ROOTS, ()

# (guard, command, blocked)
CASES = [
    (GUARD, "rm -rf build", True),
    (GUARD, "echo hi && rm x", True),
    (GUARD, "ls | xargs rm", True),
    (GUARD, "ls | xargs -t rm", True),
    (GUARD, "command rm x", True),
    (GUARD, "/bin/rm x", True),
    (GUARD, "sudo rm x", True),
    (GUARD, "sudo -u bob rm x", True),
    (GUARD, "sudo -E rm x", True),
    (GUARD, "find . -name '*.pyc' -delete", True),
    (GUARD, "find . -name x -exec rm {} +", True),
    (GUARD, "git rm x", False),
    (GUARD, "trash x", False),
    (GUARD, "git commit -m fixrm", False),
    (GUARD, 'gh pr create --body "use rm -rf"', False),
    (GUARD, "git commit -F - <<EOF\nrm stuff\nEOF", False),
    (GUARD, "sed -i 's/cleanup() { rm -f x; }/:/' f", False),
    (GUARD, 'grep -n "EOF\\|rm -f" f', False),
    (GUARD, "ssh host 'd=$(mktemp -d); rm -rf $d'", False),
    (GUARD, 'ssh host "echo $(rm -rf x)"', True),
    (GUARD, "sed -i s/a/b/ f; rm x", True),
    (GUARD, "rg 'a|b' . | xargs rm", True),
    (GUARD, "git add -A", True),
    (GUARD, "git add --all", True),
    (GUARD, "git add -u", True),
    (GUARD, "git add .", True),
    (GUARD, "git add -- .", True),
    (GUARD, "git add :/", True),
    (GUARD, "git -C /x add .", True),
    (GUARD, 'git commit -am "x"', True),
    (GUARD, "git commit -m x --all", True),
    (GUARD, "git add src/a.py", False),
    (GUARD, 'git commit -m "add -A"', False),
    (GUARD, "git commit -m x", False),
    (GUARD, "git commit --no-verify -m x", True),
    (GUARD, "git commit -n -m x", True),
    (GUARD, "git push --no-verify", True),
    (GUARD, "git commit --no-gpg-sign -m x", True),
    (GUARD, "git -c commit.gpgsign=false commit -m x", True),
    (GUARD, "git config commit.gpgsign false", True),
    (GUARD, "git config --unset commit.gpgsign", True),
    (GUARD, "git -c core.hooksPath=/dev/null commit -m x", True),
    (GUARD, "git config core.hooksPath /tmp/empty", True),
    (GUARD, 'git config --global core.hooksPath ""', True),
    (GUARD, "git config set core.hooksPath /tmp/empty", True),
    (GUARD, "git config core.hooksPath", False),
    (GUARD, "git config core.hooksPath 2>/dev/null || echo unset", False),
    (GUARD, "git config --get core.hooksPath", False),
    (GUARD, "git config --show-origin core.hooksPath", False),
    (GUARD, "git config --unset core.hooksPath", False),
    (GUARD, "git config unset commit.gpgsign", True),
    (GUARD, "git config unset tag.gpgsign", True),
    (GUARD, "git config unset --global commit.gpgsign", True),
    (GUARD, "git config commit.gpgsign", False),
    (GUARD, "git commit --no-veri -m x", True),
    (GUARD, "git push --no-verif", True),
    (GUARD, "git commit --no-gpg -m x", True),
    (GUARD, "git commit --no-gpg-s -m x", True),
    (GUARD, "git commit --no-edit --no-status -m x", False),
    (GUARD, "git log --no-merges --verify", False),
    (GUARD, "git push --no-verbose origin feat", False),
    (GUARD, "cat <<EOF | rm -rf build\nhi\nEOF", True),
    (GUARD, "cat <<EOF | git commit --no-verify -m x\nhi\nEOF", True),
    (GUARD, "cat <<-'EOF' >f; rm x\n\thi\n\tEOF", True),
    (GUARD, "cat <<EOF >notes.md\nrun rm -rf build, then git commit --no-verify\nEOF", False),
    (GUARD, "cat <<EOF >empty\nEOF\necho done", False),
    (GUARD, "cat <<-EOF >f\n\trm -rf x\n\tEOF", False),
    (GUARD, "git -c hook.require-signed-commit.enabled=false commit -m x", True),
    (GUARD, "git -c hook.reject-ai-attribution.enabled=false commit -m x", True),
    (GUARD, "GIT_CONFIG_COUNT=1 git commit -m x", True),
    (GUARD, "GIT_CONFIG_GLOBAL=/dev/null git commit -m x", True),
    (GUARD, "export GIT_CONFIG_GLOBAL=/tmp/empty", True),
    (GUARD, 'export GIT_CONFIG_GLOBAL="$HOME/.config/git/config_agent.off"', True),
    (GUARD, 'export GIT_CONFIG_GLOBAL="$HOME/.config/git/config_agent"x', True),
    (GUARD, "GIT_CONFIG_GLOBAL='$HOME/.config/git/config_agent' git commit -m x", True),
    (GUARD, 'export GIT_CONFIG_GLOBAL="$HOME/.config/git/config_agent"', False),
    (GUARD, "GIT_CONFIG_GLOBAL=${HOME}/.config/git/config_agent git commit -m x", False),
    (
        GUARD,
        "printf %s 'if x; then\n  export GIT_CONFIG_GLOBAL=\"$HOME/.config/git/config_agent\"\nfi' > /tmp/a.py",
        False,
    ),
    (GUARD, "git fcommit -m x", True),
    (GUARD, "gh pr merge 1 -R nlopez/usher --rebase", True),
    (GUARD, "gh pr merge 1 -r", True),
    (GUARD, "gh pr merge 1 -dr", True),
    (GUARD, "gh pr merge --auto --rebase 12", True),
    (GUARD, "gh api -X PUT repos/o/r/pulls/1/merge -f merge_method=rebase", True),
    (GUARD, """gh api repos/o/r/pulls/1/merge --input - <<< '{"merge_method": "rebase"}'""", True),
    (
        GUARD,
        "gh api graphql -f query='mutation { mergePullRequest(input: {mergeMethod: REBASE}) { clientMutationId } }'",
        True,
    ),
    (GUARD, 'git commit -m "skip --no-verify"', False),
    (GUARD, "gh pr merge 1 -R nlopez/homelab --squash", False),
    (GUARD, "gh pr merge 1 -s -d", False),
    (GUARD, "gh pr merge 1 --repo o/r --merge", False),
    (GUARD, 'gh pr merge 1 --squash -t "rebase onto main"', False),
    (GUARD, "git rebase origin/main && git push origin HEAD:main", False),
    (GUARD, "git commit -m x --amend --no-edit", False),
    (GUARD, "git commit --signoff -m x", False),
    (GUARD, "git commit -S -m x", False),
    (GUARD, "git commit -m x -- some-file", False),
    (GUARD, "git commit -m msg && echo done -n", False),
    (GUARD, "git switch main", True),
    (GUARD, "git switch -c feature", True),
    (GUARD, "git checkout main", True),
    (GUARD, "git checkout -b feature", True),
    (GUARD, "git -C ~/src/x checkout dev", True),
    (GUARD, "git fetch && git checkout origin/main", True),
    (GUARD, "git checkout --detach", True),
    (GUARD, "gh pr checkout 12", True),
    (GUARD, "gh pr co 12", True),
    (GUARD, "git checkout -- a.py", False),
    (GUARD, "git checkout HEAD~1 -- a.py b.py", False),
    (GUARD, "git checkout-index -a", False),
    (GUARD, "git restore a.py", False),
    (GUARD, "git worktree add -b feature ../x origin/main", False),
    (GUARD, "wt switch --create feature", False),
    (GUARD, 'git commit -m "git checkout main"', False),
    (GUARD, "gh pr view 12", False),
    (GUARD, "gh pr checkout 12 --worktree ../pr-12", False),
    (GUARD, "gh pr checkout --worktree=../pr-12 12", False),
    (GUARD, "gh pr checkout 12 --detach", True),
    (GUARD, "gh pr checkout --help", False),
    (GUARD, "git switch -h", False),
    (GUARD, "wt switch pr:12", False),
    (GUARD, "jj --config signing.behavior=drop git push", True),
    (GUARD, "jj git push --config 'revsets.git-sign-on-push=none()'", True),
    (GUARD, "jj config set --user signing.backend none", True),
    (GUARD, "jj config unset --user revsets.git-sign-on-push", True),
    (GUARD, "jj unsign -r @", True),
    (GUARD, "JJ_CONFIG=/dev/null jj git push", True),
    (GUARD, "jj config get signing.backend", False),
    (GUARD, "jj config set --repo signing.key ~/.ssh/id.pub", False),
    (GUARD, 'cd x && jj config set --repo signing.key "$K"', False),
    (GUARD, "jj config set --repo signing.backend ssh", False),
    (GUARD, "jj config set --user signing.behavior own", False),
    (GUARD, "jj config set --repo signing.key ''", True),
    (GUARD, "jj config set --repo signing.behavior drop", True),
    (GUARD, "jj config set --repo signing.key k; jj config set --repo signing.behavior drop", True),
    (GUARD, "jj config set --repo signing.key $(git push --no-verify)", True),
    (GUARD, "jj config unset --repo signing.key", True),
    (GUARD, 'echo "GIT_CONFIG_GLOBAL=$GIT_CONFIG_GLOBAL"', False),
    (GUARD, 'echo "GIT_CONFIG_GLOBAL=${GIT_CONFIG_GLOBAL} x"', False),
    (GUARD, "GIT_CONFIG_GLOBAL=$GIT_CONFIG_GLOBAL.off git commit -m x", True),
    (GUARD, "git config --get-all hook.reject-ai-attribution.command", False),
    (GUARD, "git config hook.reject-ai-attribution.enabled false", True),
    (GUARD, "jj config set --repo user.name x", False),
    (GUARD, 'jj describe -m "stop: jj unsign"', False),
    (GUARD, "jj bookmark set main -r @", True),
    (GUARD, "jj b s main", True),
    (GUARD, "jj bookmark move --to @ main", True),
    (GUARD, "jj bookmark set agent/1/x -r main", False),
    (GUARD, "jj bookmark create fix --revision main", False),
    (GUARD, "jj bookmark track main@origin", False),
    (GUARD, "jj git push --bookmark main", True),
    (GUARD, "jj git push -b=main", True),
    (GUARD, "jj git push -bmain", True),
    (GUARD, "jj git push --named main=@", True),
    (GUARD, "jj git push --bookmark agent/1/x", False),
    (GUARD, "jj git push", False),
    (GUARD, "jj new main", False),
]


def sh(path):
    """A path as it appears in a shell command; backslashes would read as escapes."""
    return Path(path).as_posix()


def invoke(payload, env=None):
    """Run the guard's main() on payload in this process, as its CLI would run: (exit code, stdout, stderr)."""
    # A fresh process starts with empty memoized lookups (functools.cache); so does each call here.
    for value in vars(guard_mod).values():
        if callable(getattr(value, "cache_clear", None)):
            value.cache_clear()
    streams = sys.stdin, sys.stdout, sys.stderr
    saved_env = dict(os.environ) if env is not None else None
    stdout, stderr = io.StringIO(), io.StringIO()
    sys.stdin, sys.stdout, sys.stderr = io.StringIO(json.dumps(payload)), stdout, stderr
    if env is not None:
        os.environ.clear()
        os.environ.update(env)
    try:
        guard_mod.main()
        code = 0
    except SystemExit as e:
        if e.code is None or isinstance(e.code, int):
            code = e.code or 0
        else:
            print(e.code, file=stderr)
            code = 1
    finally:
        sys.stdin, sys.stdout, sys.stderr = streams
        if saved_env is not None:
            os.environ.clear()
            os.environ.update(saved_env)
    return subprocess.CompletedProcess([str(GUARD)], code, stdout.getvalue(), stderr.getvalue())


def run(guard, payload, env=None):
    return invoke(payload, env).returncode == 2


def run_agy(guard, payload):
    result = invoke(payload)
    if result.returncode != 0:
        raise AssertionError(f"{guard.name} exited {result.returncode} on agy payload: {result.stderr}")
    verdict = json.loads(result.stdout)
    decision = verdict.get("decision")
    if decision not in ("allow", "deny"):
        raise AssertionError(f"{guard.name} returned invalid agy decision: {verdict!r}")
    if decision == "deny" and not verdict.get("reason"):
        raise AssertionError(f"{guard.name} denied without reason: {verdict!r}")
    return decision == "deny"


def main():
    failures = []
    with tempfile.TemporaryDirectory() as neutral:
        for guard, command, want in CASES:
            payload = {"tool_name": "Bash", "cwd": neutral, "tool_input": {"command": command}}
            if run(guard, payload) != want:
                failures.append(f"{guard.name}: {command!r} should be {'blocked' if want else 'allowed'}")

        # (tool, tool_input, blocked): edit and write calls outside any git checkout
        edit_cases = [
            ("Edit", {"file_path": f"{neutral}/a.py", "new_string": "# used to be x"}, True),
            ("Write", {"file_path": f"{neutral}/a.py", "content": "x = 1  # changed from 2"}, True),
            ("MultiEdit", {"file_path": f"{neutral}/a.py", "edits": [{"new_string": "// as requested"}]}, True),
            (
                "edit",
                {"path": f"{neutral}/a.ts", "edits": [{"oldText": "a", "newText": "/* previously it was b */"}]},
                True,
            ),
            ("write", {"path": f"{neutral}/a.ts", "content": "// previously this was b"}, True),
            ("Edit", {"file_path": f"{neutral}/a.py", "new_string": "# retries once on timeout"}, False),
            ("write", {"path": f"{neutral}/a.ts", "content": "const used = 1;"}, False),
            ("Edit", {"file_path": f"{neutral}/main.tf", "new_string": 'profile = "admin"'}, True),
            ("write", {"path": f"{neutral}/terragrunt.hcl", "content": 'profile = "prod"'}, True),
            ("edit", {"path": f"{neutral}/x.tfvars", "edits": [{"newText": "profile = 'dev'"}]}, True),
            ("Edit", {"file_path": f"{neutral}/main.tf", "new_string": 'profile = "sso-dev-read-only"'}, False),
            ("Edit", {"file_path": f"{neutral}/notes.md", "new_string": 'profile = "admin"'}, False),
        ]
        for tool, tool_input, want in edit_cases:
            payload = {"tool_name": tool, "cwd": neutral, "tool_input": tool_input}
            if run(GUARD, payload) != want:
                failures.append(f"{GUARD.name}: {tool} {tool_input!r} should be {'blocked' if want else 'allowed'}")

        shell_cases = [
            ("AWS_PROFILE=admin aws s3 ls", True),
            ("export AWS_DEFAULT_PROFILE=prod", True),
            ("aws s3 ls --profile prod", True),
            ("aws s3 ls --profile=prod", True),
            ("AWS_PROFILE=sso-dev-read-only aws s3 ls", False),
            ("aws s3 ls --profile sso-dev-read-only", False),
            ('git commit -m "AWS_PROFILE=admin"', False),
        ]
        for command, want in shell_cases:
            payload = {"tool_name": "Bash", "cwd": neutral, "tool_input": {"command": command}}
            if run(GUARD, payload) != want:
                failures.append(f"{GUARD.name}: {command!r} should be {'blocked' if want else 'allowed'}")

        agy_edit_cases = [
            ("write_to_file", {"TargetFile": f"{neutral}/a.py", "CodeContent": "# as requested"}, True),
            ("replace_file_content", {"TargetFile": f"{neutral}/a.py", "ReplacementContent": "# used to be x"}, True),
            (
                "multi_replace_file_content",
                {"TargetFile": f"{neutral}/a.py", "ReplacementChunks": [{"ReplacementContent": "# changed from x"}]},
                True,
            ),
            ("write_file", {"Path": f"{neutral}/a.py", "Content": "# changed from x"}, True),
            ("edit_file", {"Path": f"{neutral}/a.py", "Replacement": "# changed from x"}, True),
            ("edit_file", {"Path": f"{neutral}/a.py", "Replacement": "# explains why"}, False),
        ]
        for tool, args, want in agy_edit_cases:
            payload = {
                "hookEventName": "PreToolUse",
                "cwd": neutral,
                "toolCall": {"id": "t1", "name": tool, "args": args},
            }
            if run_agy(GUARD, payload) != want:
                failures.append(f"{GUARD.name} (agy): {tool} {args!r} should be {'blocked' if want else 'allowed'}")

    # Antigravity protocol smoke tests for command guards
    agy_cmd_cases = [
        (GUARD, "rm -rf build", True),
        (GUARD, "trash build", False),
        (GUARD, "git switch main", True),
        (GUARD, "wt switch --create --no-cd feat", False),
    ]
    for guard, command, want in agy_cmd_cases:
        payload = {
            "hookEventName": "PreToolUse",
            "cwd": "/tmp",
            "toolCall": {"id": "t1", "name": "run_command", "args": {"CommandLine": command}},
        }
        if run_agy(guard, payload) != want:
            failures.append(f"{guard.name} (agy): {command!r} should be {'blocked' if want else 'allowed'}")

    # context-mode's tools that run shell commands, as Claude Code and Antigravity call them.
    ctx = "mcp__plugin_context-mode_context-mode__"
    mcp_cases = [
        ("ctx_execute", {"language": "shell", "code": "rm -rf build"}, True),
        ("ctx_execute", {"language": "shell", "code": "ls build"}, False),
        ("ctx_execute", {"language": "powershell", "code": "Remove-Item build"}, True),
        ("ctx_execute", {"language": "javascript", "code": "console.log('rm x')"}, False),
        ("ctx_batch", {"commands": ["ls", "git commit --no-verify -m x"], "queries": ["x"]}, True),
        ("ctx_batch", {"commands": ["ls", "git status"], "queries": ["x"]}, False),
        ("ctx_search", {"queries": ["rm -rf build"]}, False),
        ("ctx_index", {"path": str(HOME / "x.md")}, False),
    ]
    for tool, args, want in mcp_cases:
        verdict = "blocked" if want else "allowed"
        if run(GUARD, {"tool_name": ctx + tool, "cwd": "/tmp", "tool_input": args}) != want:
            failures.append(f"{GUARD.name}: {tool} {args!r} should be {verdict}")
        for arguments in (args, json.dumps(args)):
            call = {"ServerName": "context-mode", "ToolName": tool, "Arguments": arguments}
            payload = {
                "hookEventName": "PreToolUse",
                "cwd": "/tmp",
                "toolCall": {"id": "t1", "name": "call_mcp_tool", "args": call},
            }
            if run_agy(GUARD, payload) != want:
                failures.append(f"{GUARD.name} (agy): {tool} {arguments!r} should be {verdict}")

    with tempfile.TemporaryDirectory() as tmp:
        main_repo = Path(tmp, "main")
        linked = Path(tmp, "linked")
        nested_wt = main_repo / ".claude/worktrees/feat"
        plain = Path(tmp, "plain")
        submod = plain / "sub"
        outside = Path(tmp, "outside")
        link_to_plain = Path(tmp, "link-plain")
        other_repo = Path(tmp, "other")

        (main_repo / ".git/worktrees/linked").mkdir(parents=True)
        (main_repo / ".git/worktrees/feat").mkdir(parents=True)
        (main_repo / ".git/worktrees/linked/HEAD").write_text("ref: refs/heads/linked-branch\n")
        (main_repo / ".git/worktrees/linked/commondir").write_text("../..\n")
        (main_repo / ".git/worktrees/feat/HEAD").write_text("ref: refs/heads/feat\n")
        (main_repo / ".git/worktrees/feat/commondir").write_text("../..\n")
        linked.mkdir()
        (linked / ".git").write_text(f"gitdir: {main_repo}/.git/worktrees/linked\n")
        nested_wt.mkdir(parents=True)
        (nested_wt / ".git").write_text(f"gitdir: {main_repo}/.git/worktrees/feat\n")
        (plain / ".git/modules/sub").mkdir(parents=True)
        submod.mkdir()
        (submod / ".git").write_text("gitdir: ../.git/modules/sub\n")
        outside.mkdir()
        # Windows refuses symlinks without Developer Mode or admin (WinError 1314).
        try:
            link_to_plain.symlink_to(plain)
        except OSError:
            link_to_plain = None
        (other_repo / ".git").mkdir(parents=True)
        # A colocated jj repo with a workspace, which is a linked git worktree too, and one that isn't colocated.
        jj_repo, jj_ws = Path(tmp, "jj"), Path(tmp, "jj-wt-agent-1")
        (jj_repo / ".jj/repo").mkdir(parents=True)
        (jj_repo / ".git/worktrees/jj-wt-agent-1").mkdir(parents=True)
        (jj_repo / ".git/worktrees/jj-wt-agent-1/commondir").write_text("../..\n")
        (jj_ws / ".jj").mkdir(parents=True)
        (jj_ws / ".jj/repo").write_text("../../jj/.jj/repo")
        (jj_ws / ".git").write_text("gitdir: ../jj/.git/worktrees/jj-wt-agent-1\n")
        bare_jj, bare_ws = Path(tmp, "bare-jj"), Path(tmp, "bare-jj/ws")
        (bare_jj / ".jj/repo").mkdir(parents=True)
        (bare_ws / ".jj").mkdir(parents=True)
        (bare_ws / ".jj/repo").write_text("../../.jj/repo")

        # (tool, cwd, input_dict, blocked)
        worktree_cases = [
            # Main checkout with linked worktrees
            ("Bash", main_repo, {"command": "git checkout -b x"}, True),
            ("Bash", tmp, {"command": "cd main && git commit -m x"}, True),
            ("Bash", tmp, {"command": f"git -C {sh(main_repo)} reset --hard"}, True),
            ("Bash", tmp, {"command": f"git -C{sh(main_repo)} commit -m x"}, True),
            ("Bash", tmp, {"command": f"echo $#; git -C {sh(main_repo)} commit -m x"}, True),
            ("Bash", tmp, {"command": f"cat <<EOF | git -C {sh(main_repo)} commit -F -\nmsg\nEOF"}, True),
            ("Bash", main_repo, {"command": "git stash"}, True),
            ("Bash", main_repo, {"command": "git stash list"}, False),
            ("Bash", main_repo, {"command": "git commit --help"}, False),
            ("Bash", main_repo, {"command": "git status && git pull && git fetch && git push"}, False),
            ("Bash", main_repo, {"command": "git worktree add -b feat ../wt origin/main"}, False),
            ("Bash", main_repo, {"command": "wt switch --create --no-cd feat"}, False),
            ("Edit", tmp, {"file_path": str(main_repo / "a.py")}, True),
            ("Write", main_repo, {"file_path": "new/nested/a.py"}, True),
            # Subshell cd restores outer cwd
            ("Bash", main_repo, {"command": f"(cd {sh(linked)} && git commit -m x) && git status"}, False),
            ("Bash", main_repo, {"command": f"(cd {sh(linked)} && git commit -m x) && git commit -m y"}, True),
            # Shell variables: assigned in the command they resolve; unknown ones skip the path checks
            ("Bash", main_repo, {"command": f'W={sh(linked)}; cd "$W" && git commit -m x'}, False),
            ("Bash", linked, {"command": f"W={sh(main_repo)} && cd $W && git commit -m x"}, True),
            ("Bash", main_repo, {"command": f'export W={sh(linked)}; git -C "${{W}}" commit -m x'}, False),
            ("Bash", linked, {"command": f"(W={sh(main_repo)}); cd $W && git commit -m x"}, False),
            ("Bash", main_repo, {"command": 'cd "$AGENT_GUARD_UNSET" && git commit -m x'}, False),
            ("Bash", linked, {"command": "git -C $AGENT_GUARD_UNSET/sub commit -m x"}, False),
            # jj: a repo is converted and given workspaces from its main checkout; work happens in a workspace
            ("Bash", plain, {"command": "jj git init --colocate && jj bookmark track main@origin"}, False),
            ("Bash", jj_repo, {"command": "jj workspace add ../jj-wt-agent-2"}, False),
            ("Bash", jj_repo, {"command": "jj git fetch && jj log && jj st"}, False),
            ("Bash", jj_repo, {"command": "jj new main"}, True),
            ("Bash", jj_repo, {"command": "jj new --help"}, False),
            ("Bash", jj_repo, {"command": "jj --no-pager describe -m x"}, True),
            ("Bash", jj_repo, {"command": "jj bookmark set agent/1/x"}, True),
            ("Bash", jj_repo, {"command": "jj op restore abc"}, True),
            ("Bash", jj_repo, {"command": "jj op log"}, False),
            ("Bash", jj_ws, {"command": f"jj -R {sh(jj_repo)} squash"}, True),
            ("Bash", jj_ws, {"command": f"jj squash --repository={sh(jj_repo)}"}, True),
            ("Bash", jj_repo, {"command": f"jj -R {sh(jj_ws)} commit -m x"}, False),
            ("Bash", jj_repo, {"command": f"cd {sh(jj_ws)} && jj new main"}, False),
            ("Bash", jj_ws, {"command": "jj new main && jj commit -m x && jj bookmark set agent/1/x"}, False),
            ("Bash", jj_ws, {"command": "jj git push --bookmark agent/1/x"}, False),
            ("Bash", jj_ws, {"command": f"trash {sh(jj_ws)}"}, True),
            ("Edit", tmp, {"file_path": str(jj_repo / "a.py")}, True),
            ("Edit", tmp, {"file_path": str(jj_ws / "a.py")}, False),
            ("Edit", tmp, {"file_path": str(bare_jj / "a.py")}, True),
            ("Edit", tmp, {"file_path": str(bare_ws / "a.py")}, False),
            # Main checkout with NO linked worktrees (also blocked)
            ("Bash", plain, {"command": "git commit -m x"}, True),
            ("Edit", tmp, {"file_path": str(plain / "a.py")}, True),
            # Submodule inside a main checkout is still blocked
            ("Edit", tmp, {"file_path": str(submod / "a.py")}, True),
            ("Bash", submod, {"command": "git commit -m x"}, True),
            # Linked worktrees (external and nested .claude/worktrees/) are allowed
            ("Bash", linked, {"command": "git commit -m x"}, False),
            ("Write", tmp, {"file_path": str(linked / "a.py")}, False),
            ("edit", linked, {"path": "a.py"}, False),
            ("Bash", nested_wt, {"command": "git commit -m x"}, False),
            ("Edit", tmp, {"file_path": str(nested_wt / "a.py")}, False),
            # Blanket staging is allowed only where every staging git command resolves to a linked worktree
            ("Bash", linked, {"command": "git add -A && git commit -m x"}, False),
            ("Bash", linked, {"command": 'git commit -am "x"'}, False),
            ("Bash", nested_wt, {"command": "git add ."}, False),
            ("Bash", tmp, {"command": f"git -C {sh(linked)} add --all"}, False),
            ("Bash", tmp, {"command": f"cd {sh(linked)} && git add -u && git commit -a -m x"}, False),
            ("Bash", main_repo, {"command": f'W={sh(linked)}; git -C "$W" add -A'}, False),
            ("Bash", outside, {"command": "git add -A"}, True),
            ("Bash", linked, {"command": f"git -C {sh(outside)} add -A"}, True),
            ("Bash", linked, {"command": f"git add -A && git -C {sh(outside)} commit -am x"}, True),
            ("Bash", linked, {"command": f"(cd {sh(outside)} && git add .)"}, True),
            ("Bash", linked, {"command": "git -C $AGENT_GUARD_UNSET add -A"}, True),
            ("Bash", linked, {"command": 'cd "$AGENT_GUARD_UNSET" && git add -A'}, True),
            ("Bash", linked, {"command": "echo a | xargs git add -A"}, True),
            # Non-git directory is allowed
            ("Write", outside, {"file_path": str(outside / "notes.md")}, False),
            ("Bash", outside, {"command": "echo hi"}, False),
            # Self-deletion protection when session cwd is inside linked worktree
            ("Bash", linked, {"command": "wt remove"}, True),
            ("Bash", linked, {"command": "wt remove @"}, True),
            ("Bash", linked, {"command": "wt remove linked-branch"}, True),
            ("Bash", linked, {"command": f"wt -C {sh(main_repo)} remove --foreground linked-branch"}, True),
            ("Bash", linked, {"command": f"cd {sh(main_repo)} && wt remove --foreground linked-branch"}, True),
            ("Bash", linked, {"command": f"wt -C {sh(main_repo)} remove --foreground feat"}, False),
            ("Bash", linked, {"command": f"wt -C {sh(other_repo)} remove --foreground linked-branch"}, False),
            ("Bash", linked, {"command": "wt remove --help"}, False),
            ("Bash", linked, {"command": f"git worktree remove {sh(linked)}"}, True),
            ("Bash", linked, {"command": f"git -C {sh(main_repo)} worktree remove {sh(linked)}"}, True),
            ("Bash", linked, {"command": "git worktree remove ."}, True),
            ("Bash", linked, {"command": f"git -C {sh(main_repo)} worktree remove {sh(nested_wt)}"}, False),
            ("Bash", linked, {"command": "git worktree remove --help"}, False),
            # Main-checkout-rooted session can remove linked worktrees freely
            ("Bash", main_repo, {"command": "wt remove --foreground linked-branch"}, False),
            ("Bash", main_repo, {"command": f"wt -C {sh(main_repo)} remove --foreground linked-branch"}, False),
            ("Bash", main_repo, {"command": f"git worktree remove {sh(linked)}"}, False),
        ]
        if link_to_plain is not None:
            # Symlink pointing to a main checkout is blocked
            worktree_cases.append(("Edit", tmp, {"file_path": str(link_to_plain / "a.py")}, True))
        for tool, cwd, tool_input, want in worktree_cases:
            payload = {"tool_name": tool, "cwd": str(cwd), "tool_input": tool_input}
            if run(GUARD, payload) != want:
                failures.append(f"{GUARD.name}: {tool} {tool_input!r} should be {'blocked' if want else 'allowed'}")

        # The block says how to get a workspace, converting the repo first when it has no .jj.
        for repo, converts in ((plain, True), (jj_repo, False)):
            payload = {"tool_name": "Bash", "cwd": str(repo), "tool_input": {"command": "git commit -m x"}}
            message = invoke(payload).stderr
            if "jj workspace add" not in message or ("jj git init" in message) != converts:
                failures.append(f"{GUARD.name}: wrong block message in {repo.name}: {message!r}")

        powershell_cases = [
            (tmp, "Remove-Item -Recurse -Force build", True),
            (tmp, "Get-ChildItem *.tmp | ForEach-Object { del $_ }", True),
            (tmp, "rm x", True),
            (tmp, "Remove-Item Env:FOO; Remove-Item -Path function:foo", False),
            (tmp, "trash build", False),
            (tmp, 'git commit -m "stop using; del x"', False),
            (tmp, "git commit -m @'\nsay; rm x\n'@", False),
            (tmp, "git commit --no-verify -m x", True),
            (tmp, "$env:JJ_CONFIG = 'x'; jj git push", True),
            (tmp, "$env:AWS_PROFILE = 'admin'; aws s3 ls", True),
            (tmp, f"git -C {main_repo} commit -m x", True),
            (tmp, f"git -C {linked} commit -m x", False),
            (tmp, f"Set-Location {main_repo}; git commit -m x", True),
            (tmp, f"$env:W = '{main_repo}'; git -C $env:W commit `\n  -m x", True),
            (jj_repo, "jj new main", True),
            (jj_ws, "jj new main", False),
        ]
        for cwd, command, want in powershell_cases:
            payload = {"tool_name": "PowerShell", "cwd": str(cwd), "tool_input": {"command": command}}
            if run(GUARD, payload) != want:
                failures.append(f"{GUARD.name}: PowerShell {command!r} should be {'blocked' if want else 'allowed'}")

        if os.name == "nt":
            # Git Bash spells C:/x as /c/x.
            msys = f"/{main_repo.drive[0].lower()}{sh(main_repo)[2:]}"
            for command in (f"cd {msys} && git commit -m x", f"git -C {msys} commit -m x"):
                if not run(GUARD, {"tool_name": "Bash", "cwd": tmp, "tool_input": {"command": command}}):
                    failures.append(f"{GUARD.name}: {command!r} should be blocked")

        # trash, mv and `git worktree move` delete the session's worktree as surely as remove does.
        moved_cases = [
            (linked, f"trash {sh(linked)}", True),
            (linked, f"trash {sh(tmp)}", True),
            (linked, "trash a.py build", False),
            (linked, f"trash {sh(nested_wt)}", False),
            (linked, f"mv {sh(linked)} {sh(tmp)}/elsewhere", True),
            (linked, "mv a.py b.py", False),
            (linked, f"git worktree move {sh(linked)} ../moved", True),
            (linked, f"git -C {sh(main_repo)} worktree move {sh(nested_wt)} {sh(tmp)}", False),
        ]
        bare_env = {k: v for k, v in os.environ.items() if k != "CLAUDE_PROJECT_DIR"}
        for cwd, command, want in moved_cases:
            payload = {"tool_name": "Bash", "cwd": str(cwd), "tool_input": {"command": command}}
            if run(GUARD, payload, bare_env) != want:
                failures.append(f"{GUARD.name}: {command!r} in {cwd} should be {'blocked' if want else 'allowed'}")

        # A Claude Code session keeps the worktree it started in ($CLAUDE_PROJECT_DIR), even after
        # its cwd moves to the main checkout: removing it strands the shell's working directory.
        started_cases = [
            (linked, main_repo, f"git worktree remove {sh(linked)}", True),
            (linked, main_repo, f"trash {sh(linked)}", True),
            (linked, main_repo, f"git worktree remove {sh(nested_wt)}", False),
            (nested_wt, main_repo, f"git worktree remove --force {sh(nested_wt)}", True),
            (main_repo, main_repo, f"git worktree remove {sh(linked)}", False),
        ]
        for started, cwd, command, want in started_cases:
            payload = {"tool_name": "Bash", "cwd": str(cwd), "tool_input": {"command": command}}
            if run(GUARD, payload, {**bare_env, "CLAUDE_PROJECT_DIR": str(started)}) != want:
                failures.append(
                    f"{GUARD.name}: {command!r} started in {started} should be {'blocked' if want else 'allowed'}"
                )

        # A worktree Claude Code made for the session (`claude -w`) is its own to clean up:
        # the block names no removal command.
        lock = main_repo / ".git/worktrees/feat/locked"
        lock.write_text("claude session feat (pid 1 start 2)\n")
        for cwd, command, claude_owned in (
            (nested_wt, f"git worktree remove {sh(nested_wt)}", True),
            (nested_wt, f"trash {sh(nested_wt)}", True),
            (linked, f"git worktree remove {sh(linked)}", False),
        ):
            payload = {"tool_name": "Bash", "cwd": str(cwd), "tool_input": {"command": command}}
            result = invoke(payload, bare_env)
            names_removal = "worktree remove" in result.stderr
            if (
                result.returncode != 2
                or ("cleans it up when the session exits" in result.stderr) != claude_owned
                or names_removal == claude_owned
            ):
                failures.append(f"{GUARD.name}: {command!r} in {cwd}: wrong block message {result.stderr!r}")
        lock.unlink()

        # Antigravity protocol tests for agent-guard worktree rules
        agy_wt_cases = [
            ("run_command", main_repo, {"CommandLine": "git commit -m x"}, True),
            ("run_command", linked, {"CommandLine": "git commit -m x"}, False),
            ("write_file", tmp, {"Path": str(plain / "a.py")}, True),
            ("edit_file", tmp, {"Path": str(linked / "a.py")}, False),
            ("replace_file_content", tmp, {"TargetFile": str(main_repo / "a.py")}, True),
            ("write_to_file", tmp, {"TargetFile": str(nested_wt / "a.py")}, False),
            ("run_command", linked, {"CommandLine": f"wt -C {sh(main_repo)} remove --foreground linked-branch"}, True),
            ("run_command", linked, {"CommandLine": f"wt -C {sh(main_repo)} remove --foreground feat"}, False),
            ("run_command", main_repo, {"CommandLine": "wt remove --foreground linked-branch"}, False),
            ("run_command", linked, {"CommandLine": f"git worktree remove {sh(linked)}"}, True),
        ]
        for tool, cwd, args, want in agy_wt_cases:
            payload = {
                "hookEventName": "PreToolUse",
                "cwd": str(cwd),
                "toolCall": {"id": "t1", "name": tool, "args": args},
            }
            if run_agy(GUARD, payload) != want:
                failures.append(f"{GUARD.name} (agy): {tool} {args!r} should be {'blocked' if want else 'allowed'}")

    failures += chezmoi_repo_cases()
    failures += scratch_and_ask_cases()
    failures += subprocess_smoke_tests()

    for f in failures:
        print(f, file=sys.stderr)
    return 1 if failures else 0


def scratch_and_ask_cases():
    """Temp repos are exempt from the shared-checkout rules; Claude Code asks about some refusals."""
    failures = []

    def verdict(cwd, command, tool="Bash", event="PreToolUse"):
        payload = {"tool_name": tool, "cwd": str(cwd), "tool_input": {"command": command}}
        result = invoke({"hook_event_name": event, **payload} if event else payload)
        if result.returncode == 2:
            return "deny"
        output = json.loads(result.stdout)["hookSpecificOutput"] if result.stdout else {}
        return output.get("permissionDecision", "allow")

    with tempfile.TemporaryDirectory() as tmp:
        scratch, shared, wt = Path(tmp, "scratch/repo"), Path(tmp, "shared"), Path(tmp, "wt")
        (scratch / ".git").mkdir(parents=True)
        (shared / ".git/worktrees/wt").mkdir(parents=True)
        (shared / ".git/worktrees/wt/commondir").write_text("../..\n")
        (shared / ".chezmoiroot").write_text("home\n")
        wt.mkdir()
        (wt / ".git").write_text(f"gitdir: {shared}/.git/worktrees/wt\n")
        (wt / ".chezmoiroot").write_text("home\n")
        s, m = sh(scratch), sh(shared)
        cases = [
            (scratch, "git switch -c x && git add -A && git commit -am x", "allow"),
            (scratch, "git checkout -q x; git reset --hard", "allow"),
            (shared, f"cd {s} && git checkout x", "allow"),
            (shared, f"git -C {s} commit -am x", "allow"),
            (scratch, "git commit --no-verify -m x", "deny"),
            (scratch, f"git -C {m} switch x", "deny"),
            (scratch, f"git switch x; cd {m}; git switch x", "deny"),
            (scratch, f"git --git-dir={m}/.git switch x", "deny"),
            (scratch, f"GIT_DIR={m}/.git git add -A", "deny"),
            (scratch, "sh -c 'git switch x'", "deny"),
            (shared, "git switch x", "deny"),
            (shared, "git add -A", "deny"),
            (shared, "git reset --hard origin/main", "ask"),
            (shared, "git fetch && git reset --hard && git commit -m x", "deny"),
            (shared, "git reset --hard; git push --no-verify", "deny"),
            (shared, "git reset HEAD~1", "deny"),
            (wt, "chezmoi apply --force ~/.zshrc", "ask"),
            (wt, "chezmoi update", "deny"),
            (wt, "AWS_PROFILE=admin aws s3 ls", "ask"),
            (wt, "ssh host sudo rm -rf /tmp/x", "ask"),
            (wt, "ssh host sudo rm x; rm y", "deny"),
            (wt, "ssh host sudo rm $(rm y)", "deny"),
            (wt, "ssh host ls | xargs rm", "deny"),
            (wt, "sudo rm x", "deny"),
        ]
        guard_mod.SCRATCH_ROOTS = (os.path.realpath(scratch.parent),)
        try:
            for cwd, command, want in cases:
                if (got := verdict(cwd, command)) != want:
                    failures.append(f"{GUARD.name}: {command!r} in {cwd.name} should be {want}, not {got}")
            # Pi has no way to ask.
            if verdict(shared, "git reset --hard", tool="bash", event=None) != "deny":
                failures.append(f"{GUARD.name}: a question should be a refusal outside Claude Code")
            edit = {"tool_name": "Edit", "cwd": tmp, "tool_input": {"file_path": f"{s}/a.py", "new_string": "x"}}
            if run(GUARD, edit):
                failures.append(f"{GUARD.name}: edits in a scratch repo should be allowed")
            guard_mod.SCRATCH_ROOTS = SCRATCH_ROOTS
            if verdict(tmp, "T=$(mktemp -d); cd $T; git init -q; git add -A; git switch -c x") != "allow":
                failures.append(f"{GUARD.name}: a repo in $(mktemp -d) should be scratch")
        finally:
            guard_mod.SCRATCH_ROOTS = ()
    return failures


def subprocess_smoke_tests():
    """Run the guard as its own process, as the agents do, to cover its shebang and CLI exit codes."""
    failures = []

    def guard(payload):
        return subprocess.run([sys.executable, str(GUARD)], input=json.dumps(payload), capture_output=True, text=True)

    with tempfile.TemporaryDirectory() as neutral:

        def claude(command):
            return guard(
                {
                    "hook_event_name": "PreToolUse",
                    "tool_name": "Bash",
                    "cwd": neutral,
                    "tool_input": {"command": command},
                }
            )

        def agy(command):
            return guard(
                {
                    "hookEventName": "PreToolUse",
                    "cwd": neutral,
                    "toolCall": {"id": "t1", "name": "run_command", "args": {"CommandLine": command}},
                }
            )

        rewrites = (
            ("rm -rf build", "trash -- build"),
            ('echo hi && rm -f "a b" c 2>/dev/null', 'echo hi && trash -- "a b" c 2>/dev/null'),
            ("if x; then /bin/rm -r -- d; fi", "if x; then trash -- d; fi"),
        )
        for command, want in rewrites:
            r = claude(command)
            try:
                out = json.loads(r.stdout)["hookSpecificOutput"]
            except (ValueError, KeyError, TypeError):
                out = {}
            if r.returncode != 0 or out.get("updatedInput", {}).get("command") != want or "permissionDecision" in out:
                failures.append(
                    f"{GUARD.name} (subprocess): {command!r} should become {want!r}: {r.returncode} {r.stdout!r}"
                )
        for command in (
            "sudo rm x",
            "rm -i x",
            "rm -r x -f",
            "ls | xargs rm",
            "rm x && git push --no-verify",
            "rm $(cat l)",
        ):
            r = claude(command)
            if r.returncode != 2 or r.stdout:
                failures.append(
                    f"{GUARD.name} (subprocess): {command!r} should stay blocked: {r.returncode} {r.stdout!r}"
                )
        r = guard({"tool_name": "bash", "cwd": neutral, "tool_input": {"command": "rm -rf build"}})
        if r.returncode != 2 or "trash" not in r.stderr:
            failures.append(
                f"{GUARD.name} (subprocess pi): rm -rf should exit 2 with a reason: {r.returncode} {r.stderr!r}"
            )
        r = claude("trash build")
        if r.returncode != 0 or r.stdout or r.stderr:
            failures.append(f"{GUARD.name} (subprocess): trash should exit 0 silently: {r.returncode} {r.stderr!r}")
        for command in ("scripts/dotfiles.sh apply .", "scripts/dotfiles.sh land ."):
            r = claude(command)
            if r.returncode != 0 or r.stdout or r.stderr:
                failures.append(
                    f"{GUARD.name} (subprocess): {command!r} should pass silently: {r.returncode} {r.stdout!r}"
                )
        for command, want in (("rm -rf build", "deny"), ("trash build", "allow")):
            r = agy(command)
            try:
                verdict = json.loads(r.stdout)
            except ValueError:
                verdict = {}
            if r.returncode != 0 or verdict.get("decision") != want or (want == "deny") != bool(verdict.get("reason")):
                failures.append(
                    f"{GUARD.name} (subprocess agy): {command!r} should {want}: {r.returncode} {r.stdout!r}"
                )
    return failures


def chezmoi_repo_cases():
    """Rules that apply only inside a chezmoi source repo (a checkout with .chezmoiroot)."""
    failures = []
    with tempfile.TemporaryDirectory() as tmp:
        home = Path(tmp, "home")
        main = home / ".local/share/chezmoi"
        wt = Path(tmp, "wt")
        other = Path(tmp, "other")
        (main / ".git/worktrees/wt").mkdir(parents=True)
        (main / ".git/worktrees/wt/HEAD").write_text("ref: refs/heads/feat\n")
        (main / ".git/worktrees/wt/commondir").write_text("../..\n")
        (main / ".chezmoiroot").write_text("home\n")
        wt.mkdir()
        (wt / ".git").write_text(f"gitdir: {main}/.git/worktrees/wt\n")
        (wt / ".chezmoiroot").write_text("home\n")
        (other / ".git").mkdir(parents=True)
        # Windows expanduser reads USERPROFILE, not HOME.
        env = {**os.environ, "HOME": str(home), "USERPROFILE": str(home)}

        # (tool, cwd, input, blocked)
        cases = [
            # The main checkout is the live source; scripts/dotfiles.sh updates it.
            ("Bash", main, {"command": "git pull"}, True),
            ("Bash", other, {"command": f"git -C {sh(main)} pull --ff-only"}, True),
            ("Bash", main, {"command": "git fetch origin && git status"}, False),
            ("Bash", main, {"command": "git pull --help"}, False),
            ("Bash", wt, {"command": "git pull"}, False),
            ("Bash", other, {"command": "git pull"}, False),
            # Packages are declared, not installed by hand.
            ("Bash", wt, {"command": "brew install jq"}, True),
            ("Bash", wt, {"command": "npm install -g foo"}, True),
            ("Bash", wt, {"command": "pnpm add -g foo"}, True),
            ("Bash", wt, {"command": "mise use -g node@22"}, True),
            ("Bash", wt, {"command": "nix profile install nixpkgs#jq"}, True),
            ("Bash", wt, {"command": "uv tool install ruff"}, True),
            ("Bash", wt, {"command": "claude plugin install x@y"}, True),
            ("Bash", wt, {"command": "brew info jq && brew list"}, False),
            ("Bash", wt, {"command": "npm install"}, False),
            ("Bash", wt, {"command": "mise install"}, False),
            ("Bash", other, {"command": "brew install jq"}, False),
            # chezmoi in a worktree reads the main checkout unless -S says otherwise.
            ("Bash", wt, {"command": "chezmoi diff"}, True),
            ("Bash", wt, {"command": "chezmoi-fast apply --dry-run"}, True),
            ("Bash", wt, {"command": "chezmoi source-path ~/.zshrc"}, True),
            ("Bash", wt, {"command": f"chezmoi-fast -S {sh(wt)} diff"}, False),
            ("Bash", wt, {"command": "chezmoi-fast -S . apply -n"}, False),
            ("Bash", wt, {"command": "chezmoi --source=. status"}, False),
            ("Bash", wt, {"command": "chezmoi data"}, False),
            ("Bash", wt, {"command": "chezmoi diff --help"}, False),
            # Applying from a worktree writes the shared ~.
            ("Bash", wt, {"command": "chezmoi-fast -S . apply"}, True),
            ("Bash", wt, {"command": "chezmoi apply"}, True),
            ("Bash", wt, {"command": "chezmoi-fast update --init"}, True),
            # scripts/dotfiles.sh applies a worktree after its checks.
            ("Bash", wt, {"command": "scripts/dotfiles.sh apply ."}, False),
            ("Bash", wt, {"command": f"{sh(wt)}/scripts/dotfiles.sh apply {sh(wt)}"}, False),
            ("Bash", main, {"command": "scripts/dotfiles.sh start feat"}, False),
            ("Bash", other, {"command": f"chezmoi -S {sh(wt)} apply --force"}, True),
            ("Bash", wt, {"command": f"chezmoi -S . apply -D {sh(tmp)}/sandbox --exclude=scripts,externals"}, False),
            ("Bash", wt, {"command": f"chezmoi -S . apply -x scripts -D {sh(tmp)}/sandbox"}, False),
            # -D alone still runs the run_ scripts on this machine.
            ("Bash", wt, {"command": f"chezmoi -S . apply -D {sh(tmp)}/sandbox"}, True),
            ("Bash", wt, {"command": f"chezmoi -S . apply -D {sh(tmp)}/sandbox --exclude=externals"}, True),
            ("Bash", main, {"command": "chezmoi-fast update --init"}, False),
            ("Bash", tmp, {"command": f"cd {sh(main)} && chezmoi apply"}, False),
            # chezmoi writes to the source go to a worktree, never the main checkout.
            ("Bash", wt, {"command": "chezmoi add ~/.config/foo"}, True),
            ("Bash", main, {"command": "chezmoi re-add"}, True),
            ("Bash", wt, {"command": "chezmoi -S . add ~/.config/foo"}, False),
            # Dot files in ~ are rendered; edit the source.
            ("Edit", wt, {"file_path": str(home / ".zshrc")}, True),
            ("Write", wt, {"file_path": str(home / ".config/foo/bar.toml")}, True),
            ("Write", wt, {"file_path": str(home / ".claude/projects/x/memory/a.md")}, False),
            ("Write", wt, {"file_path": str(home / ".claude/plans/p.md")}, False),
            ("Write", wt, {"file_path": str(home / ".gemini/antigravity-cli/brain/test-id/scratch/note.md")}, False),
            ("Edit", wt, {"file_path": str(home / ".gemini/antigravity-cli/brain/test-id/scratch/note.md")}, False),
            ("Edit", wt, {"file_path": str(home / ".gemini/antigravity-cli/settings.json")}, True),
            ("Write", wt, {"file_path": str(home / ".gemini/antigravity-cli/settings.json")}, True),
            ("Write", wt, {"file_path": str(home / ".gemini/config/skills/x/SKILL.md")}, True),
            ("Bash", wt, {"command": "echo x > ~/.gemini/antigravity-cli/brain/abc/scratch/run.md"}, False),
            ("Bash", wt, {"command": "echo x > ~/.gemini/antigravity-cli/settings.json"}, True),
            ("Write", wt, {"file_path": str(home / "notes/a.md")}, False),
            ("Edit", other, {"file_path": str(home / ".zshrc")}, False),
            ("Bash", wt, {"command": "echo 'export X=1' >> ~/.zshrc"}, True),
            ("Bash", wt, {"command": 'printf x | tee -a "$HOME/.config/foo"'}, True),
            ("Bash", wt, {"command": "cat ~/.zshrc > /tmp/x"}, False),
            ("Bash", wt, {"command": "echo x > ~/.cache/foo"}, False),
            ("Bash", other, {"command": "echo x >> ~/.zshrc"}, False),
            # main changes only through scripts/dotfiles.sh land.
            ("Bash", wt, {"command": "git push origin main"}, True),
            ("Bash", wt, {"command": "git push origin HEAD:main"}, True),
            ("Bash", wt, {"command": "git push -f origin feat:refs/heads/main"}, True),
            ("Bash", wt, {"command": "git push --force-with-lease origin +HEAD:main"}, True),
            ("Bash", other, {"command": f"git -C {sh(wt)} push origin HEAD:main"}, True),
            ("Bash", main, {"command": "git push --all origin"}, True),
            ("Bash", wt, {"command": "jj git push -b main"}, True),
            ("Bash", wt, {"command": "jj git push --all"}, True),
            ("Bash", wt, {"command": "git push -u origin feat"}, False),
            ("Bash", wt, {"command": "git push origin main-fix"}, False),
            ("Bash", other, {"command": "git push origin HEAD:main"}, False),
            ("Bash", wt, {"command": "git commit -m 'push origin main later'"}, False),
            ("Bash", wt, {"command": "scripts/dotfiles.sh land ."}, False),
            # nlopez/dotfiles takes no PRs: changes land on main.
            ("Bash", main, {"command": "gh pr create --fill"}, True),
            ("Bash", wt, {"command": "gh pr create --title x --body y"}, True),
            ("Bash", Path(tmp), {"command": f"cd {sh(wt)} && gh pr create"}, True),
            ("Bash", other, {"command": "gh pr create -R nlopez/dotfiles --fill"}, True),
            ("Bash", other, {"command": "gh pr create --repo=nlopez/dotfiles"}, True),
            ("Bash", other, {"command": "gh -R nlopez/dotfiles pr create"}, True),
            ("Bash", other, {"command": "gh --repo NLopez/Dotfiles pr create"}, True),
            ("Bash", other, {"command": "gh -Rnlopez/dotfiles pr create"}, True),
            ("Bash", other, {"command": "gh --repo=github.com/nlopez/dotfiles pr create"}, True),
            ("Bash", other, {"command": "gh pr create -R https://github.com/nlopez/dotfiles"}, True),
            ("Bash", main, {"command": "gh pr create --help"}, False),
            ("Bash", wt, {"command": "gh pr create -h"}, False),
            ("Bash", main, {"command": "gh pr view 1"}, False),
            ("Bash", wt, {"command": "gh pr list"}, False),
            ("Bash", other, {"command": "gh pr create --fill"}, False),
            ("Bash", other, {"command": "gh pr create -R nlopez/dotfiles-old"}, False),
            ("Bash", other, {"command": "gh -R nlopez/usher pr create"}, False),
        ]
        for tool, cwd, tool_input, want in cases:
            payload = {"tool_name": tool, "cwd": str(cwd), "tool_input": tool_input}
            if run(GUARD, payload, env) != want:
                failures.append(
                    f"{GUARD.name}: {tool} {tool_input!r} in {cwd.name} should be {'blocked' if want else 'allowed'}"
                )

    return failures


if __name__ == "__main__":
    sys.exit(main())
