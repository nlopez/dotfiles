#!/usr/bin/env python3
"""Check source-tree conventions that chezmoi itself doesn't enforce.

  scripts/chezmoi-lint.py [<repo-root>]   print each problem; exit 1 if any

Checks:
  modify-template   a modify_ file with chezmoi:modify-template has no .tmpl
                    suffix; any other modify_ file is a script with a shebang
  script-shebang    .chezmoiscripts shell and Python scripts start with #!
  script-chezmoi    .chezmoiscripts never run chezmoi (scripts run inside apply)
  op-account        onepasswordRead names its account
  op-vault-uuid     op:// references name the vault by UUID, not by name
  private-data-key  every $p.<key> read from includeTemplate "private-data" has
                    a default in .chezmoitemplates/private-data
  doc-path          repo paths cited in agent docs exist
"""

import re
import sys
from pathlib import Path

TEMPLATE_ACTION = re.compile(r"\{\{.*?\}\}", re.S)
SCRIPT_SUFFIXES = (".sh", ".sh.tmpl", ".py", ".py.tmpl", ".bash", ".bash.tmpl", ".zsh", ".zsh.tmpl")
# chezmoi in command position: line start, after a pipe/;/&&, or in $( ).
CHEZMOI_CALL = re.compile(r"(?:^|[|;&]|\$\()\s*(?:exec\s+|command\s+)?(?:\S*/)?chezmoi(?:-fast)?\s+[a-z].*", re.M)
OP_READ = re.compile(r"onepasswordRead\s+((?:\"[^\"]*\"|\S+)(?:\s+(?:\"[^\"]*\"|[^\s}|)]+))?)")
OP_REF = re.compile(r"op://([^/\"'\s]+)/")
VAULT_UUID = re.compile(r"[a-z0-9]{26}")
PRIVATE_VAR = re.compile(r"\$(\w+)\s*:?=\s*includeTemplate\s+\"private-data\"")
DOC_REF = re.compile(r"(?<![\w/.-])docs/[\w.-]+\.md\b")
DOC_PATH = re.compile(r"`((?:home|scripts|docs|\.agents|\.claude|\.chezmoi(?:data|templates|scripts))/[^`\s]*)`")


def strip_template(text: str) -> str:
    """The text with every {{ }} action removed, so the first line shows what the script starts with."""
    return TEMPLATE_ACTION.sub("", text)


def line_of(text: str, index: int) -> int:
    return text.count("\n", 0, index) + 1


def check_modify(path: Path, rel: str, text: str) -> list[str]:
    if "chezmoi:modify-template" in text:
        if path.name.endswith(".tmpl"):
            return [f"{rel}: modify-template: a chezmoi:modify-template file must not end in .tmpl"]
        return []
    if not strip_template(text).lstrip().startswith("#!"):
        return [f"{rel}: modify-template: a modify_ script needs a shebang (or chezmoi:modify-template)"]
    return []


def check_script(rel: str, text: str) -> list[str]:
    problems = []
    body = strip_template(text)
    if rel.endswith(SCRIPT_SUFFIXES) and body.strip() and not body.lstrip().startswith("#!"):
        problems.append(f"{rel}: script-shebang: the first line after template actions must be #!")
    code = "\n".join(line for line in body.splitlines() if not line.lstrip().startswith("#"))
    for m in CHEZMOI_CALL.finditer(code):
        problems.append(
            f"{rel}: script-chezmoi: scripts run inside chezmoi apply; never call chezmoi: {m.group(0).strip()}"
        )
    return problems


def check_secrets(rel: str, text: str) -> list[str]:
    problems = []
    for m in OP_READ.finditer(text):
        args = m.group(1).split()
        if len(args) < 2 or args[1] in ("}}", "-}}"):
            problems.append(
                f"{rel}:{line_of(text, m.start())}: op-account: onepasswordRead without an account runs `op signin`;"
                " name the account"
            )
    for m in OP_REF.finditer(text):
        vault = m.group(1)
        if not VAULT_UUID.fullmatch(vault) and "{{" not in vault and "<" not in vault:
            problems.append(f"{rel}:{line_of(text, m.start())}: op-vault-uuid: name vault {vault!r} by its UUID")
    return problems


def private_defaults(repo: Path, root: Path) -> dict:
    """The key tree of the defaults YAML in .chezmoitemplates/private-data (mappings only)."""
    text = (root / ".chezmoitemplates/private-data").read_text()
    block = text.split("`", 2)[1]
    tree: dict = {}
    stack: list[tuple[int, dict]] = [(-1, tree)]
    for line in block.splitlines():
        m = re.match(r"^( *)([\w-]+):", line)
        if not m:
            continue
        indent = len(m.group(1))
        while stack[-1][0] >= indent:
            stack.pop()
        node: dict = {}
        stack[-1][1][m.group(2)] = node
        stack.append((indent, node))
    return tree


def check_private_keys(rel: str, text: str, defaults: dict) -> list[str]:
    problems = []
    for var in set(PRIVATE_VAR.findall(text)):
        for m in re.finditer(r"\$" + var + r"((?:\.\w+)+)", text):
            node = defaults
            for key in m.group(1).split(".")[1:]:
                if not node:  # a free-form map or a scalar: anything below it is data
                    break
                if key not in node:
                    problems.append(
                        f"{rel}:{line_of(text, m.start())}: private-data-key: ${var}{m.group(1)} has no default"
                        " in .chezmoitemplates/private-data"
                    )
                    break
                node = node[key]
    return problems


def check_doc_paths(repo: Path, root: Path, rel: str, text: str) -> list[str]:
    problems = []
    for m in DOC_PATH.finditer(text):
        cited = m.group(1).rstrip(".,:;")
        if any(c in cited for c in "<*${"):
            continue
        base = root if cited.startswith(".chezmoi") else repo
        if not (base / cited).exists():
            problems.append(f"{rel}:{line_of(text, m.start())}: doc-path: {cited} does not exist")
    return problems


def check_doc_refs(repo: Path, rel: str, text: str) -> list[str]:
    return [
        f"{rel}:{line_of(text, m.start())}: doc-ref: {m.group(0)} does not exist"
        for m in DOC_REF.finditer(text)
        if not (repo / m.group(0)).is_file()
    ]


def doc_files(repo: Path) -> list[Path]:
    files = [repo / "AGENTS.md"]
    files += sorted((repo / ".agents").rglob("*.md")) if (repo / ".agents").exists() else []
    files += sorted((repo / "docs").glob("*.md")) if (repo / "docs").exists() else []
    return [f for f in files if f.is_file()]


def lint(repo: Path) -> list[str]:
    root = repo / (repo / ".chezmoiroot").read_text().strip()
    defaults = private_defaults(repo, root)
    problems: list[str] = []
    for path in sorted(root.rglob("*")):
        if not path.is_file() or path.suffix == ".age":
            continue
        rel = path.relative_to(repo).as_posix()
        try:
            text = path.read_text()
        except UnicodeDecodeError:
            continue
        if path.name.startswith("modify_"):
            problems += check_modify(path, rel, text)
        if ".chezmoiscripts" in path.parts:
            problems += check_script(rel, text)
        problems += check_secrets(rel, text)
        problems += check_private_keys(rel, text, defaults)
        if path.name.endswith(".tmpl") or path.parts[len(root.parts)].startswith(".chezmoi"):
            problems += check_doc_refs(repo, rel, text)
    for path in sorted((repo / "scripts").glob("*")):
        if path.is_file() and not path.name.startswith("test-"):
            problems += check_doc_refs(repo, path.relative_to(repo).as_posix(), path.read_text())
    for path in doc_files(repo):
        problems += check_doc_paths(repo, root, path.relative_to(repo).as_posix(), path.read_text())
    return problems


def main() -> int:
    repo = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent
    problems = lint(repo)
    for p in problems:
        print(p, file=sys.stderr)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
