# Shared by agent-broker's clients gh-broker-token and bao-tailnet-token: the
# broker's address, the token cache under $XDG_RUNTIME_DIR (or $TMPDIR's when
# there is none), and the POST that asks the broker for a token. Each client
# defines die() to report failures under its own name and passes it to
# broker_json().
import json
import os
import pathlib
import time

BROKER = os.environ.get("AGENT_BROKER_URL", "https://agent-broker.macaroni-pirate.ts.net").rstrip("/")
BROKER_TIMEOUT = float(os.environ.get("AGENT_BROKER_TIMEOUT", "5"))


def cache_path(name):
    # $XDG_RUNTIME_DIR, or $TMPDIR's when there is none; without either there is
    # nowhere to cache, and this returns None.
    runtime = os.environ.get("XDG_RUNTIME_DIR") or os.environ.get("TMPDIR")
    if not runtime:
        return None
    return pathlib.Path(runtime) / "agent-broker" / f"{name}.json"


def read_cache_entry(path):
    # The cached entry while its "until" is still ahead, else None.
    try:
        entry = json.loads(path.read_text())
        if entry["until"] > time.time():
            return entry
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return None


def read_cache(path):
    # The cached token while its "until" is still ahead, else None.
    entry = read_cache_entry(path)
    return entry.get("token") if isinstance(entry, dict) else None


def write_cache_entry(path, entry):
    import tempfile

    path.parent.mkdir(mode=0o700, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent)
    with os.fdopen(fd, "w") as f:
        json.dump(entry, f)
    os.replace(tmp, path)


def write_cache(path, token, until):
    write_cache_entry(path, {"token": token, "until": until})


def broker_json(req, die):
    # POST req to the broker and return its JSON reply, which carries a token.
    import urllib.error
    import urllib.request

    try:
        with urllib.request.urlopen(req, timeout=BROKER_TIMEOUT) as resp:
            body = json.loads(resp.read())
    except urllib.error.HTTPError as e:
        detail = e.read(4096).decode(errors="replace").strip()
        try:
            detail = json.loads(detail).get("error") or detail
        except (ValueError, AttributeError):
            detail = detail[:300]
        die(f"agent-broker: HTTP {e.code}" + (f": {detail}" if detail else ""))
    except (urllib.error.URLError, OSError) as e:
        die(f"agent-broker: {getattr(e, 'reason', e)}")
    except ValueError:
        die("agent-broker: the reply isn't JSON")
    if not isinstance(body, dict) or not body.get("token"):
        die("agent-broker: the reply has no token")
    return body
