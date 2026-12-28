#!/usr/bin/env -S python3 -I -S
"""Antigravity hook that tells Rex how to resume the conversation (Program Resume).

Rex has no built-in rule for agy, and agy doesn't report itself. This hook runs
at SessionStart and at each turn's first PreInvocation (so a conversation
switched to inside agy is reported too) and writes an OSC 7577 report naming
`agy --conversation <id>` to the terminal. The resume.trust.agy rule in Rex's
init.lua (.chezmoitemplates/rex-resume-agy.lua) trusts that command, so a Rex
server restart starts agy again on the same conversation.

It prints {} (valid output for both events) and fails silent: outside Rex
(no OSC7577_TOKEN), or when it can't find agy or the terminal, it reports nothing.
Protocol: https://www.superlogical.com/rex/docs/build/program-resume
"""

import base64
import contextlib
import hashlib
import json
import os
import re
import subprocess
import sys
import time

UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
# Names agy runs under: agy (mise's rename_exe, scoop's shim), and the
# release binaries' own names. resume.trust.agy names the same three.
AGY_NAMES = {"agy", "antigravity", "antigravity-cli"}
MAX_DEPTH = 8


def stem(path: str) -> str:
    name = os.path.basename(path.replace("\\", "/"))
    return name[:-4] if name.lower().endswith(".exe") else name


def windows_processes() -> dict[int, tuple[int, str]]:
    """pid -> (parent pid, exe name), from a Toolhelp32 snapshot."""
    import ctypes
    from ctypes import wintypes

    class PROCESSENTRY32W(ctypes.Structure):
        _fields_ = [
            ("dwSize", wintypes.DWORD),
            ("cntUsage", wintypes.DWORD),
            ("th32ProcessID", wintypes.DWORD),
            ("th32DefaultHeapID", ctypes.c_size_t),
            ("th32ModuleID", wintypes.DWORD),
            ("cntThreads", wintypes.DWORD),
            ("th32ParentProcessID", wintypes.DWORD),
            ("pcPriClassBase", ctypes.c_long),
            ("dwFlags", wintypes.DWORD),
            ("szExeFile", ctypes.c_wchar * 260),
        ]

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    snapshot = kernel32.CreateToolhelp32Snapshot(0x2, 0)  # TH32CS_SNAPPROCESS
    if snapshot in (None, wintypes.HANDLE(-1).value):
        return {}
    processes = {}
    try:
        entry = PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(entry)
        ok = kernel32.Process32FirstW(snapshot, ctypes.byref(entry))
        while ok:
            processes[entry.th32ProcessID] = (entry.th32ParentProcessID, entry.szExeFile)
            ok = kernel32.Process32NextW(snapshot, ctypes.byref(entry))
    finally:
        kernel32.CloseHandle(snapshot)
    return processes


def windows_exe_path(pid: int) -> str | None:
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.restype = wintypes.HANDLE
    handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return None
    try:
        size = wintypes.DWORD(32768)
        buffer = ctypes.create_unicode_buffer(size.value)
        if kernel32.QueryFullProcessImageNameW(handle, 0, buffer, ctypes.byref(size)):
            return buffer.value
        return None
    finally:
        kernel32.CloseHandle(handle)


def posix_process(pid: int) -> tuple[int, str] | None:
    """(parent pid, executable path) of pid; ps's comm is the full path on macOS."""
    try:
        out = subprocess.run(
            ["ps", "-o", "ppid=", "-o", "comm=", "-p", str(pid)],
            capture_output=True,
            text=True,
            timeout=2,
        ).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None
    if not out:
        return None
    ppid, _, comm = out.partition(" ")
    comm = comm.strip()
    with contextlib.suppress(OSError):
        comm = os.readlink(f"/proc/{pid}/exe")  # Linux: comm is cut to 15 bytes
    return (int(ppid), comm) if ppid.isdigit() else None


def find_agy() -> tuple[int, str] | None:
    """The nearest agy process above this hook: (pid, executable path).

    The hook runs under agy, maybe through a shell. On Windows that's
    antigravity-cli.exe, which the agy function in the PowerShell profile runs
    without Scoop's 32-bit agy.exe shim.
    """
    if os.name == "nt":
        table = windows_processes()
        lookup = lambda pid: table.get(pid)  # noqa: E731
    else:
        lookup = posix_process
    found = None
    pid = os.getppid()
    for _ in range(MAX_DEPTH):
        entry = lookup(pid)
        if not entry or pid <= 1:
            break
        ppid, exe = entry
        if stem(exe) in AGY_NAMES:
            found = (pid, exe)
            break
        pid = ppid
    if found and os.name == "nt":
        found = (found[0], windows_exe_path(found[0]) or found[1])
    return found


def same_file(a: str, b: str) -> bool:
    with contextlib.suppress(OSError):
        return os.path.samefile(a, b)
    return False


def on_path(name: str, exe: str) -> bool:
    """Whether some PATH entry holds this very binary under name.

    Rex looks the same way: any entry of the PATH the process started with,
    not only the first match, which on macOS is mise's shim (a link to mise).
    """
    suffixes = [""]
    if os.name == "nt":
        suffixes = [s.lower() for s in os.environ.get("PATHEXT", ".EXE").split(";") if s]
    for entry in os.environ.get("PATH", "").split(os.pathsep):
        if not entry or not os.path.isabs(entry):
            continue
        for suffix in suffixes:
            if same_file(os.path.join(entry, name + suffix), exe):
                return True
    return False


def command_name(exe: str) -> str:
    """The bare name when PATH holds this agy, else its absolute path.

    On Windows always the path Windows gives for the process, through the
    version directory (scoop\\apps\\antigravity-cli\\<version>). Rex resolves a
    bare name by name alone, to Scoop's 32-bit shim, and doesn't follow
    Scoop's current junction, so neither would resume the running binary.
    """
    name = stem(exe)
    if not os.path.isabs(exe):
        return name
    if os.name != "nt" and on_path(name, exe):
        return name
    return exe


def b64(text: str) -> str:
    return base64.b64encode(text.encode("utf-8")).decode("ascii").rstrip("=")


def write_terminal(data: bytes) -> None:
    """Write to the terminal agy runs in, not to stdout, which agy reads."""
    if os.name == "nt":
        with open("CONOUT$", "wb", buffering=0) as console:
            console.write(data)
    else:
        with open("/dev/tty", "wb", buffering=0) as tty:
            tty.write(data)


def report(payload: dict) -> None:
    token = os.environ.get("OSC7577_TOKEN")
    if not token:
        return
    if payload.get("hookEventName") == "PreInvocation" and payload.get("invocationNum", 0) != 0:
        return
    conversation = str(payload.get("conversationId") or "")
    if not UUID_RE.match(conversation):
        return
    agy = find_agy()
    if not agy:
        return
    pid, exe = agy
    argv = [command_name(exe), "--conversation", conversation]
    body = f"pid={pid}:time={int(time.time())}:argv=" + ",".join(b64(a) for a in argv)
    cwd = payload.get("cwd") or next(iter(payload.get("workspacePaths") or []), "") or os.getcwd()
    if cwd and os.path.isabs(cwd):
        body += ":cwd=" + b64(cwd)
    mac = hashlib.sha256(f"{body}:{token}".encode()).hexdigest()
    write_terminal(f"\x1b]7577;{body}:mac={mac}\x1b\\".encode("ascii"))


def main() -> None:
    payload = {}
    with contextlib.suppress(Exception):
        payload = json.loads(sys.stdin.read() or "{}")
    with contextlib.suppress(Exception):
        report(payload)
    print("{}")


if __name__ == "__main__":
    main()
