#!/usr/bin/env python3
"""Plan and apply declared macOS defaults and default-app handlers.

Templates call `plan` at render time and embed its output in the configure
scripts, so `chezmoi diff` lists settings that drifted from
.chezmoidata/darwin/{defaults,handlers}.yaml. Empty output means the host
matches, and the script renders empty.

  macos-plan.py defaults plan  <declared-json>
  macos-plan.py defaults apply                  (declared JSON on stdin)
  macos-plan.py handlers plan  <declared-json>  (needs duti on PATH)
  macos-plan.py handlers apply                  (declared JSON on stdin)

`apply` changes only the entries that differ. Domains under the declared
`currentHost` key are per-host (`defaults -currentHost`).
"""

from __future__ import annotations

import json
import os
import plistlib
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from typing import Any

# Processes that must restart to pick up a domain's changes.
RESTART = {
    "NSGlobalDomain": ["Finder", "SystemUIServer"],
    "com.apple.finder": ["Finder"],
    "com.apple.desktopservices": ["Finder"],
    "com.apple.dock": ["Dock"],
    "com.apple.spaces": ["Dock"],
    "com.apple.WindowManager": ["Dock"],
    "com.apple.menuextra.clock": ["SystemUIServer"],
    "com.apple.screencapture": ["SystemUIServer"],
    "com.apple.AppleMultitouchTrackpad": ["Dock"],
    "com.apple.driver.AppleBluetoothMultitouch.trackpad": ["Dock"],
}

# Trackpad domains reach the trackpad driver at login, or when activateSettings reloads them.
ACTIVATE_SETTINGS = "/System/Library/PrivateFrameworks/SystemAdministration.framework/Resources/activateSettings"
TRACKPAD_DOMAINS = {"com.apple.AppleMultitouchTrackpad", "com.apple.driver.AppleBluetoothMultitouch.trackpad"}

CURRENT_HOST = "currentHost"


def run(args: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(args, capture_output=True, text=True, check=False)


def typed(value: Any) -> Any:
    """Turn declared JSON into the Python values plistlib reads back."""
    if isinstance(value, dict):
        if set(value) == {"float"}:
            return float(value["float"])
        return {k: typed(v) for k, v in value.items()}
    if isinstance(value, list):
        return [typed(v) for v in value]
    return value


def same(a: Any, b: Any) -> bool:
    # Strict on type: True == 1 in Python, but -bool and -int are different plist types.
    if type(a) is not type(b):
        return False
    if isinstance(a, dict):
        return a.keys() == b.keys() and all(same(a[k], b[k]) for k in a)
    if isinstance(a, list):
        return len(a) == len(b) and all(same(x, y) for x, y in zip(a, b, strict=False))
    return a == b


def show(value: Any) -> str:
    if value is None:
        return "unset"
    if isinstance(value, bool):
        return str(value).lower()
    return json.dumps(value, separators=(",", ":")) if isinstance(value, dict | list) else str(value)


def declared_domains(declared: dict[str, dict[str, Any]]) -> list[tuple[list[str], str, dict[str, Any]]]:
    """(`defaults` host flags, domain, keys) for each declared domain."""
    domains = []
    for domain, keys in declared.items():
        if domain == CURRENT_HOST:
            domains.extend((["-currentHost"], d, k) for d, k in keys.items())
        else:
            domains.append(([], domain, keys))
    return domains


def defaults_drift(declared: dict[str, dict[str, Any]]) -> list[tuple[list[str], str, str, Any, Any]]:
    drift = []
    for host, domain, keys in declared_domains(declared):
        proc = subprocess.run(["defaults", *host, "export", domain, "-"], capture_output=True, check=False)
        live = plistlib.loads(proc.stdout) if proc.returncode == 0 else {}
        for key, want in keys.items():
            want = typed(want)
            have = live.get(key)
            if not same(have, want):
                drift.append((host, domain, key, have, want))
    return drift


def plist_fragment(value: Any) -> str:
    """The XML for one value, which `defaults write` accepts in place of a -type flag."""
    xml = plistlib.dumps(value, fmt=plistlib.FMT_XML).decode()
    return xml.split('<plist version="1.0">', 1)[1].rsplit("</plist>", 1)[0].strip()


def defaults_cmd(mode: str, declared: dict[str, dict[str, Any]]) -> int:
    drift = defaults_drift(declared)
    if mode == "plan":
        for host, domain, key, have, want in drift:
            print(f"~ {' '.join([*host, domain])} {key}: {show(have)} → {show(want)}")
        return 0
    restart: set[str] = set()
    for host, domain, key, _, want in drift:
        proc = run(["defaults", *host, "write", domain, key, plist_fragment(want)])
        if proc.returncode != 0:
            print(f"defaults {' '.join(host)} write {domain} {key} failed: {proc.stderr.strip()}", file=sys.stderr)
            return 1
        restart.update(RESTART.get(domain, []))
    if any(domain in TRACKPAD_DOMAINS for _, domain, *_ in drift):
        run([ACTIVATE_SETTINGS, "-u"])
    for proc_name in sorted(restart):
        run(["killall", proc_name])
    return 0


def current_handler(target: str) -> str | None:
    proc = run(["duti", "-d", target])
    out = proc.stdout.strip()
    return out if proc.returncode == 0 and out else None


INSTALLED_JXA = """
ObjC.import("AppKit");
function run(ids) {
  const ws = $.NSWorkspace.sharedWorkspace;
  return ids.filter(i => !ws.URLForApplicationWithBundleIdentifier(i).isNil()).join("\\n");
}
"""


def installed_apps(bundle_ids: set[str]) -> set[str]:
    # NSWorkspace lookup: unlike AppleScript `application id`, it never shows a "Where is …?" dialog.
    proc = run(["osascript", "-l", "JavaScript", "-e", INSTALLED_JXA, *sorted(bundle_ids)])
    return set(proc.stdout.split()) if proc.returncode == 0 else set(bundle_ids)


def handlers_drift(declared: dict[str, dict[str, str]]) -> list[tuple[str, str, str | None, str]]:
    entries = [
        (kind, target, want) for kind in ("types", "schemes") for target, want in (declared.get(kind) or {}).items()
    ]
    # One duti process per target: run them, and the installed-app lookup, side by side.
    with ThreadPoolExecutor(max_workers=16) as pool:
        lookup = pool.submit(installed_apps, {want for _, _, want in entries})
        haves = list(pool.map(current_handler, [target for _, target, _ in entries]))
        installed = lookup.result()
    drift = []
    for (kind, target, want), have in zip(entries, haves, strict=True):
        # Apps a host does not install (e.g. home-only casks) cannot be set there.
        if want not in installed:
            continue
        # LaunchServices stores bundle IDs lowercased.
        if (have or "").lower() != want.lower():
            drift.append((kind, target, have, want))
    return drift


def handlers_cmd(mode: str, declared: dict[str, dict[str, str]]) -> int:
    drift = handlers_drift(declared)
    if mode == "plan":
        for kind, target, have, want in drift:
            label = f"{target}:" if kind == "schemes" else target
            print(f"~ {label} {have or 'unset'} → {want}")
        return 0
    status = 0
    for kind, target, _, want in drift:
        # duti treats a target as a URL scheme when no role is given.
        args = ["duti", "-s", want, target] + (["all"] if kind == "types" else [])
        proc = run(args)
        if proc.returncode != 0:
            # No installed app declares this UTI on this host; nothing to set yet.
            if "does not conform to any UTI hierarchy" in proc.stderr:
                print(f"skipping {target}: no app on this Mac registers it", file=sys.stderr)
                continue
            print(f"{' '.join(args)} failed: {proc.stderr.strip()}", file=sys.stderr)
            status = 1
    return status


def main() -> int:
    if len(sys.argv) < 3 or sys.argv[1] not in ("defaults", "handlers") or sys.argv[2] not in ("plan", "apply"):
        print(__doc__, file=sys.stderr)
        return 2
    # scripts/shellcheck.py renders the configure scripts to lint them: report
    # drift so every branch of the script body renders, without reading this
    # host's defaults or handlers. The Firefox key renders the restart notice too.
    if os.environ.get("CHEZMOI_LINT") == "1" and sys.argv[2] == "plan":
        if sys.argv[1] == "defaults":
            print("~ org.mozilla.firefox EnterprisePoliciesEnabled: unset → true")
        else:
            print("~ lint unset → lint")
        return 0
    declared = json.loads(sys.argv[3] if len(sys.argv) > 3 else sys.stdin.read())
    cmd = defaults_cmd if sys.argv[1] == "defaults" else handlers_cmd
    return cmd(sys.argv[2], declared)


if __name__ == "__main__":
    sys.exit(main())
