#!/usr/bin/env python3
"""Render chezmoi shell templates as every Unix machine kind and shellcheck them,
along with the static shell scripts.

  shellcheck.py [-v] [FILE...]

With FILEs (as pre-commit passes them), check only those that are shell
targets, unless one is a dependency every render shares, which checks all.
"""

import argparse
import json
import os
import subprocess
import sys
import tempfile
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
# Importing chezmoi_lib writes no bytecode: __pycache__ would leave the worktree dirty.
sys.dont_write_bytecode = True

from chezmoi_lib import (  # noqa: E402
    REPO,
    UNIX_OSES,
    build_data,
    chezmoi_root,
    load_kinds,
    print_verbose,
    render_template,
)

# Templates run scripts/package-plan.py and scripts/macos-plan.py at render
# time; this makes them report a pending change instead of probing the host,
# so every install and configure script renders its body for shellcheck.
os.environ["CHEZMOI_LINT"] = "1"

HOST_OS = "darwin" if sys.platform == "darwin" else "linux"

# Every machine kind, grouped by OS (.chezmoidata/kinds.yaml).
KINDS = load_kinds()

# One worker per core: ThreadPoolExecutor's default (cores + 4) oversubscribes small machines.
CPU_WORKERS = max(1, os.cpu_count() or 1)

# Paths, relative to the repo, that every render or check depends on.
SHARED_PREFIXES = ("home/.chezmoidata/", "home/.chezmoitemplates/")
SHARED_FILES = {
    "scripts/shellcheck.py",
    "scripts/chezmoi_lib.py",
    "scripts/package-plan.py",
    "scripts/macos-plan.py",
}


@dataclass
class Template:
    path: Path
    label: str
    os_names: list[str]
    require_shell_shebang: bool = False
    extra_args: list[str] = field(default_factory=list)


@dataclass
class Check:
    """One line of the report: a file to shellcheck, a render failure, or a skip notice."""

    label: str
    path: Path | None = None
    data: dict | None = None
    extra_args: list[str] = field(default_factory=list)
    temp: bool = False
    render_error: str | None = None
    skipped: bool = False


def is_shell_text(text: str) -> bool:
    first = text.lstrip().splitlines()[0].strip() if text.strip() else ""
    if not first.startswith("#!"):
        return False
    tokens = first[2:].strip().split()
    prog = Path(tokens[0]).name if tokens else ""
    if prog == "env" and len(tokens) > 1:
        prog = Path(tokens[1]).name
    return prog in ("sh", "bash", "dash")


def is_shell_file(path: Path) -> bool:
    try:
        with open(path) as f:
            return is_shell_text(f.readline())
    except OSError:
        return False


def collect(root: Path) -> list[Template | tuple[Path, str]]:
    """Every shell target, in report order: Templates to render, (path, label) for static scripts."""
    targets: list[Template | tuple[Path, str]] = []

    # 1. Cross-OS and OS-specific .chezmoiscripts
    top_scripts = root / ".chezmoiscripts"
    for tmpl in sorted(top_scripts.glob("*.sh.tmpl")):
        targets.append(Template(tmpl, tmpl.stem, UNIX_OSES))
    for sh in sorted(top_scripts.glob("*.sh")):
        targets.append((sh, sh.name))

    for os_name in UNIX_OSES:
        scripts_dir = top_scripts / os_name
        if not scripts_dir.exists():
            continue
        for tmpl in sorted(scripts_dir.glob("*.sh.tmpl")):
            targets.append(Template(tmpl, f"{os_name}/{tmpl.stem}", [os_name]))
        for sh in sorted(scripts_dir.glob("*.sh")):
            targets.append((sh, f"{os_name}/{sh.name}"))

    # 2. Shell env, shims, bin/libexec shell scripts, and repo scripts
    targets.append(
        Template(root / "dot_config/shell/env.tmpl", "dot_config/shell/env", UNIX_OSES, extra_args=["--shell=sh"])
    )

    for tmpl in sorted((root / "dot_local/bin/shims").glob("*.tmpl")):
        targets.append(Template(tmpl, f"shims/{tmpl.stem}", UNIX_OSES, require_shell_shebang=True))

    for base_dir in (root / "dot_local/bin", root / "dot_local/libexec"):
        for path in sorted(base_dir.rglob("executable_*")):
            if path.parent.name == "shims":
                continue
            if path.suffix == ".tmpl":
                targets.append(Template(path, str(path.relative_to(root)), UNIX_OSES, require_shell_shebang=True))
            elif is_shell_file(path):
                targets.append((path, str(path.relative_to(root))))

    for sh in sorted((REPO / "scripts").glob("*.sh")):
        if sh.exists():
            targets.append((sh, str(sh.relative_to(REPO))))
    return targets


def selection(files: list[str]) -> set[Path] | None:
    """The passed files to check, or None to check everything."""
    if not files:
        return None
    selected = set()
    for f in files:
        path = (REPO / f).resolve()
        try:
            rel = path.relative_to(REPO).as_posix()
        except ValueError:
            rel = ""
        if rel in SHARED_FILES or rel.startswith(SHARED_PREFIXES):
            return None
        selected.add(path)
    return selected


def target_path(target: Template | tuple[Path, str]) -> Path:
    return target.path if isinstance(target, Template) else target[0]


def render_kind(kind_name: str, templates: list[Path], sentinel: Path) -> dict[Path, tuple[str | None, str | None]]:
    """Render templates as one kind in one chezmoi call, split on the sentinel file
    rendered after each. If the batch fails, render each alone to report its error."""
    data = build_data(kind_name, KINDS[kind_name])
    args = [str(p) for t in templates for p in (t, sentinel)]
    result = subprocess.run(
        ["chezmoi", "--source", str(REPO), "execute-template", "--file", "--override-data", json.dumps(data), *args],
        capture_output=True,
        text=True,
    )
    if result.returncode == 0:
        parts = result.stdout.split(sentinel.read_text())
        if len(parts) == len(templates) + 1 and parts[-1] == "":
            return {t: (out, None) for t, out in zip(templates, parts, strict=False)}
    return {t: render_template(t, data) for t in templates}


def render_all(templates: list[Template]) -> dict[tuple[Path, str], tuple[str | None, str | None]]:
    """(template, kind) -> (output, error) for every Unix kind of each template's OSes."""
    per_kind: dict[str, list[Path]] = {}
    for kind_name, kind in sorted(KINDS.items()):
        if kind["os"] not in UNIX_OSES:
            continue
        wanted = [t.path for t in templates if kind["os"] in t.os_names]
        if wanted:
            per_kind[kind_name] = wanted
    if not per_kind:
        return {}

    with tempfile.NamedTemporaryFile(mode="w", suffix=".sentinel", delete=False, newline="\n") as f:
        f.write(f"\n@@shellcheck-batch-{uuid.uuid4().hex}@@\n")
        sentinel = Path(f.name)
    try:
        with ThreadPoolExecutor(max_workers=min(len(per_kind), CPU_WORKERS)) as pool:
            futures = {k: pool.submit(render_kind, k, ts, sentinel) for k, ts in per_kind.items()}
            return {(t, k): r for k, fut in futures.items() for t, r in fut.result().items()}
    finally:
        sentinel.unlink()


def plan(targets: list[Template | tuple[Path, str]]) -> list[Check]:
    """Render the templates and list the checks in report order, deduplicating
    identical renders of a template across kinds."""
    renders = render_all([t for t in targets if isinstance(t, Template)])
    checks: list[Check] = []
    for target in targets:
        if not isinstance(target, Template):
            checks.append(Check(target[1], path=target[0]))
            continue
        seen: set[str] = set()
        for os_name in target.os_names:
            for kind_name, kind in sorted(KINDS.items()):
                if kind["os"] != os_name:
                    continue
                output, error = renders[(target.path, kind_name)]
                label = f"{target.label} [{kind_name}]"
                if error is not None or output is None:
                    if os_name != HOST_OS:
                        checks.append(Check(f"{label} (cannot render on {HOST_OS}, skipped)", skipped=True))
                    else:
                        checks.append(Check(label, render_error=error))
                    continue
                if not output.strip():
                    continue
                if target.require_shell_shebang and not is_shell_text(output):
                    continue
                if output in seen:
                    continue
                seen.add(output)
                # newline="\n": text mode on Windows would write CRLF, which shellcheck rejects (SC1017).
                with tempfile.NamedTemporaryFile(mode="w", suffix=".sh", delete=False, newline="\n") as f:
                    f.write(output)
                checks.append(
                    Check(
                        label,
                        path=Path(f.name),
                        data=build_data(kind_name, kind),
                        extra_args=target.extra_args,
                        temp=True,
                    )
                )
    return checks


# Windows shellcheck writes in the ANSI code page and aborts on a source line it
# can't encode (the default tty format echoes each flagged line); gcc format
# prints only the location and message.
FORMAT_ARGS = ["--format=gcc"] if os.name == "nt" else []


def shellcheck(check: Check) -> subprocess.CompletedProcess[str]:
    result = subprocess.run(
        ["shellcheck", *FORMAT_ARGS, *check.extra_args, str(check.path)], capture_output=True, text=True
    )
    if check.temp and result.returncode == 0:
        os.unlink(check.path)
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description="Render chezmoi templates and shellcheck shell scripts")
    parser.add_argument(
        "-v",
        "--verbose",
        action="store_true",
        help="Print filename and variable inputs for each check",
    )
    parser.add_argument("files", nargs="*", help="Check only these files (default: every shell target)")
    args = parser.parse_args()

    targets = collect(chezmoi_root())
    selected = selection(args.files)
    if selected is not None:
        targets = [t for t in targets if target_path(t).resolve() in selected]
        if not targets:
            print("shellcheck: no shell targets among the given files")
            return

    checks = plan(targets)
    runnable = [c for c in checks if c.path is not None]
    with ThreadPoolExecutor(max_workers=CPU_WORKERS) as pool:
        results = dict(zip(map(id, runnable), pool.map(shellcheck, runnable), strict=True))

    errors = 0
    checked = 0
    for check in checks:
        if check.skipped:
            print(f"shellcheck: {check.label}")
            continue
        checked += 1
        if check.render_error is not None or check.path is None:
            print(f"RENDER FAILED: {check.label}\n{check.render_error}", file=sys.stderr)
            errors += 1
            continue
        if args.verbose and check.data is not None:
            print_verbose(check.label, check.data["chezmoi"]["os"], check.data)
        else:
            print(f"shellcheck: {check.label}")
        result = results[id(check)]
        sys.stdout.write(result.stdout)
        sys.stdout.flush()
        sys.stderr.write(result.stderr)
        sys.stderr.flush()
        if result.returncode != 0:
            errors += 1

    print(f"shellcheck: checked {checked} files", file=sys.stderr)

    if errors:
        print(f"\n{errors} error(s)", file=sys.stderr)
        sys.exit(1)
    print("\nAll checks passed.")


if __name__ == "__main__":
    main()
