#!/usr/bin/env python3
"""Run scripts/chezmoi-lint.py on a fixture tree: each check flags its bad file and passes its good one."""

import subprocess
import sys
import tempfile
from pathlib import Path

LINT = Path(__file__).resolve().parent / "chezmoi-lint.py"

DEFAULTS = """{{- $defaults := `
onepassword_account: ""
mcp_servers: {}
pi:
  packages: []
` | fromYaml -}}
"""

GOOD = {
    "docs/real.md": "# Real\n",
    "scripts/ok.sh": "#!/bin/sh\n# See docs/real.md.\n",
    "home/.chezmoitemplates/private-data": DEFAULTS,
    "home/modify_dot_profile": "{{- /* chezmoi:modify-template */ -}}\n{{ .chezmoi.stdin }}",
    "home/dot_claude/modify_settings.json.tmpl": "{{/* comment */}}\n#!/usr/bin/env python3\nprint(1)\n",
    "home/.chezmoiscripts/run_after_ok.sh.tmpl": (
        "{{- if .headless -}}\n#!/bin/bash\n# re-run chezmoi apply later\necho 'run chezmoi apply'\n{{ end -}}\n"
    ),
    "home/.chezmoiscripts/run_after_empty.sh.tmpl": "{{- if false -}}\n#!/bin/bash\n{{- end -}}\n",
    "home/.chezmoiscripts/windows/run_once_x.ps1": "# PowerShell needs no shebang\nWrite-Host hi\n",
    "home/dot_env.tmpl": (
        '{{ onepasswordRead "op://evjh25ux2mnoufaut6qhvm2pdi/item/f" $p.onepassword_account }}\n'
        '{{ $p := includeTemplate "private-data" . | fromYaml }}{{ $p.pi.packages }}{{ $p.mcp_servers.anything }}\n'
    ),
    "AGENTS.md": "Edit `home/dot_env.tmpl` and `.chezmoitemplates/private-data`; ignore `home/<placeholder>`.\n",
}

# file -> (contents, check name the lint must report)
BAD = {
    "home/modify_dot_bashrc.tmpl": ("{{/* chezmoi:modify-template */}}\n", "modify-template"),
    "home/modify_dot_zshrc": ("echo no shebang\n", "modify-template"),
    "home/.chezmoiscripts/run_after_noshebang.sh.tmpl": ("{{/* doc */}}\necho hi\n", "script-shebang"),
    "home/.chezmoiscripts/run_after_apply.sh": ("#!/bin/bash\nchezmoi apply\n", "script-chezmoi"),
    "home/.chezmoiscripts/run_after_sub.sh": ('#!/bin/bash\nx="$(chezmoi data)"\n', "script-chezmoi"),
    "home/dot_netrc.tmpl": ('{{ onepasswordRead "op://evjh25ux2mnoufaut6qhvm2pdi/i/f" }}\n', "op-account"),
    "home/dot_npmrc.tmpl": ('{{ output "op" "read" "op://homelab-cluster/i/f" }}\n', "op-vault-uuid"),
    "home/dot_gitconfig.tmpl": (
        '{{ $p := includeTemplate "private-data" . | fromYaml }}{{ $p.missing }}\n',
        "private-data-key",
    ),
    "docs/x.md": ("See `scripts/gone.sh`.\n", "doc-path"),
    "home/.chezmoidata/x.yaml": ("# See docs/gone.md.\nx: 1\n", "doc-ref"),
    "scripts/x.sh": ("#!/bin/sh\n# See docs/gone.md.\n", "doc-ref"),
}


def run(repo: Path) -> tuple[int, str]:
    r = subprocess.run([sys.executable, str(LINT), str(repo)], capture_output=True, text=True)
    return r.returncode, r.stderr


def write(repo: Path, files: dict[str, str]) -> None:
    for rel, text in files.items():
        path = repo / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)


def main() -> int:
    failures = []
    with tempfile.TemporaryDirectory() as tmp:
        repo = Path(tmp)
        (repo / ".chezmoiroot").write_text("home\n")
        write(repo, GOOD)
        code, err = run(repo)
        if code != 0:
            failures.append(f"good tree should pass, got:\n{err}")
        for rel, (text, check) in BAD.items():
            write(repo, {rel: text})
            code, err = run(repo)
            if code == 0 or f"{rel}" not in err or check not in err:
                failures.append(f"{rel} should fail {check}, got exit {code}:\n{err}")
            (repo / rel).unlink()
    for f in failures:
        print(f, file=sys.stderr)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
