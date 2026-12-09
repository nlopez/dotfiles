#!/usr/bin/env python3
"""Find template conditions that describe a machine by combining identity facts.

Every machine is one kind (home/.chezmoidata/kinds.yaml). A template condition may
test one fact (.headless or the OS) or one kind (eq .kind "home-mac"), optionally
with a runtime probe (stat, lookPath, a variable). It may not combine two identity
facts (`and (eq .chezmoi.os "darwin") (not .headless)` is `eq .kind "home-mac"`).
.chezmoi.toml.tmpl derives the facts from the kind and is exempt.

  scripts/machine-guards.py           print a count; exit 0
  scripts/machine-guards.py --list    print each condition with its file and line
  scripts/machine-guards.py --strict  exit 1 when any condition is found
"""

import argparse
import re
import sys
from pathlib import Path

HOME = Path(__file__).resolve().parent.parent / "home"
EXEMPT = {HOME / ".chezmoi.toml.tmpl"}

# The condition of an if, else if, or with action, up to the closing delimiter.
ACTION = re.compile(r"\{\{-?\s*(?:if|else\s+if|with)\s+(.*?)\s*-?\}\}", re.DOTALL)
FACT = re.compile(r"\$?\.headless\b|\b(?:eq|ne)\s+\$?\.chezmoi\.os\b")


def findings(path: Path) -> list[tuple[int, str]]:
    try:
        text = path.read_text()
    except (UnicodeDecodeError, OSError):
        return []
    out = []
    for m in ACTION.finditer(text):
        cond = m.group(1)
        if len(FACT.findall(cond)) >= 2:
            out.append((text.count("\n", 0, m.start()) + 1, " ".join(cond.split())))
    return out


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--list", action="store_true", help="print each condition")
    parser.add_argument("--strict", action="store_true", help="exit 1 on any condition")
    args = parser.parse_args()

    total = 0
    files = 0
    for path in sorted(p for p in HOME.rglob("*") if p.is_file()):
        if path in EXEMPT or path.suffix == ".age" or ".chezmoidata" in path.parts:
            continue
        found = findings(path)
        if not found:
            continue
        files += 1
        total += len(found)
        if args.list:
            for line, cond in found:
                print(f"{path.relative_to(HOME.parent)}:{line}: {cond}")

    print(f"machine-guards: {total} conditions in {files} files combine identity facts", file=sys.stderr)
    if total and not args.list:
        print("machine-guards: run scripts/machine-guards.py --list to see them", file=sys.stderr)
    sys.exit(1 if args.strict and total else 0)


if __name__ == "__main__":
    main()
