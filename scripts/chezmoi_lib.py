import json
import subprocess
from pathlib import Path

UNIX_OSES = ["darwin", "linux"]

# The checkout this file lives in, so a linked worktree checks its own source
# rather than the configured one (~/.local/share/chezmoi).
REPO = Path(__file__).resolve().parent.parent


def chezmoi_root() -> Path:
    return REPO / (REPO / ".chezmoiroot").read_text().strip()


def load_kinds() -> dict[str, dict]:
    """The machine kinds in .chezmoidata/kinds.yaml, as chezmoi loads them."""
    result = subprocess.run(
        ["chezmoi", "--source", str(REPO), "execute-template", "{{ .kinds | toJson }}"],
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(result.stdout)


def build_data(kind_name: str, kind: dict) -> dict:
    """Override data for rendering templates as a machine of one kind, mirroring
    what .chezmoi.toml.tmpl writes for it."""
    return {
        "chezmoi": {
            "os": kind["os"],
            "osRelease": {
                "id": "ubuntu",
                "ubuntuCodename": "noble",
            },
        },
        "kind": kind_name,
        "headless": kind["headless"],
        # Render private-data from its plaintext defaults: lint output should not
        # contain private values.
        "encryption": False,
    }


def render_template(tmpl: Path, data: dict) -> tuple[str | None, str | None]:
    """Render a chezmoi template file, returning (output, error)."""
    result = subprocess.run(
        [
            "chezmoi",
            "--source",
            str(REPO),
            "execute-template",
            "--file",
            "--override-data",
            json.dumps(data),
            str(tmpl),
        ],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        return None, result.stderr.strip()
    return result.stdout, None


def print_verbose(label: str, os_name: str, user_data: dict) -> None:
    """Print verbose output with OS and user configuration."""
    vars_str = " ".join(
        f"{k}={json.dumps(v)}"
        for k, v in {
            "chezmoi.os": os_name,
            **{k: v for k, v in user_data.items() if k not in ("chezmoi", "packages")},
        }.items()
    )
    print(f"{label} [{vars_str}]")
