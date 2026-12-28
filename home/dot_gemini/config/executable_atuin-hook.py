#!/usr/bin/env -S python3 -I -S
"""Antigravity PreToolUse/PostToolUse hook that records shell commands in Atuin."""

import contextlib
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

STALE_SECONDS = 86400
SWEEP_INTERVAL_SECONDS = 3600
EXIT_RE = re.compile(r"exit (?:status|code) (\d+)")


def respond(event: str) -> None:
    print(json.dumps({"decision": "allow"} if event == "PreToolUse" else {}))


def find_atuin() -> str | None:
    for candidate in ("~/.local/bin/shims/atuin", "~/.local/bin/atuin"):
        path = os.path.expanduser(candidate)
        if os.path.isfile(path) and os.access(path, os.X_OK):
            return path
    return shutil.which("atuin")


def state_dir() -> Path:
    base = os.environ.get("XDG_CACHE_HOME") or str(Path.home() / ".cache")
    return Path(base) / "atuin" / "agy-hooks"


def state_file(call_id: str) -> Path:
    digest = hashlib.sha256(call_id.encode("utf-8")).hexdigest()[:16]
    return state_dir() / digest


def sweep_stale(directory: Path) -> None:
    stamp = directory / ".swept"
    now = time.time()
    try:
        if now - stamp.stat().st_mtime < SWEEP_INTERVAL_SECONDS:
            return
    except OSError:
        pass
    cutoff = now - STALE_SECONDS
    try:
        for entry in directory.iterdir():
            if entry == stamp:
                continue
            try:
                if entry.is_file() and entry.stat().st_mtime < cutoff:
                    entry.unlink(missing_ok=True)
            except OSError:
                pass
    except OSError:
        pass
    with contextlib.suppress(OSError):
        stamp.touch()


def parse_exit_code(error: str) -> int:
    if not error:
        return 0
    match = EXIT_RE.search(error)
    return int(match.group(1)) if match else 1


def handle_pre(atuin: str, call_id: str, cmd: str, cwd: str) -> None:
    if not (call_id and cmd):
        return
    run_cwd = cwd if os.path.isdir(cwd) else None
    result = subprocess.run(
        [atuin, "history", "start", "--author", "antigravity", "--author-kind", "agent", "--", cmd],
        cwd=run_cwd,
        timeout=5,
        capture_output=True,
        text=True,
    )
    history_id = result.stdout.strip()
    if result.returncode == 0 and history_id:
        directory = state_dir()
        directory.mkdir(parents=True, exist_ok=True)
        state_file(call_id).write_text(history_id, encoding="utf-8")
        sweep_stale(directory)


def handle_post(atuin: str, call_id: str, error: str, cwd: str) -> None:
    if not call_id:
        return
    path = state_file(call_id)
    try:
        history_id = path.read_text(encoding="utf-8").strip()
    except OSError:
        return
    finally:
        with contextlib.suppress(OSError):
            path.unlink(missing_ok=True)
    if not history_id:
        return
    exit_code = parse_exit_code(error)
    run_cwd = cwd if os.path.isdir(cwd) else None
    subprocess.run(
        [atuin, "history", "end", history_id, "--exit", str(exit_code)],
        cwd=run_cwd,
        timeout=5,
        capture_output=True,
        text=True,
    )


def main() -> None:
    event = ""
    try:
        data = json.load(sys.stdin)
        if not isinstance(data, dict):
            respond(event)
            return
        event = data.get("hookEventName") or ""
        atuin = find_atuin()
        if not atuin:
            respond(event)
            return
        tc = data.get("toolCall") or {}
        if not isinstance(tc, dict):
            respond(event)
            return
        call_id = tc.get("id") or ""
        args = tc.get("args") or {}
        if not isinstance(args, dict):
            args = {}
        cmd = args.get("CommandLine") or ""
        cwd = args.get("Cwd") or data.get("cwd") or os.getcwd()

        if event == "PreToolUse":
            handle_pre(atuin, call_id, cmd, cwd)
        elif event == "PostToolUse":
            error = data.get("error") or ""
            handle_post(atuin, call_id, error, cwd)
    except Exception:
        pass
    respond(event)


if __name__ == "__main__":
    main()
