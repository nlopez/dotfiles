#!/usr/bin/env python3
"""Test wait-files end to end on this host and its inotify path with a fake libc."""

import ctypes
import errno
import importlib.machinery
import importlib.util
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

WAIT_FILES = Path(__file__).resolve().parent.parent / "home/dot_local/bin/executable_wait-files"
TIMEOUT = 10
SETTLE = 0.3


def load_module():
    # No bytecode cache: it would land in home/dot_local/bin/__pycache__ inside the chezmoi source.
    loader = importlib.machinery.SourceFileLoader("wait_files", str(WAIT_FILES))
    spec = importlib.util.spec_from_loader("wait_files", loader)
    module = importlib.util.module_from_spec(spec)
    dont_write = sys.dont_write_bytecode
    sys.dont_write_bytecode = True
    try:
        loader.exec_module(module)
    finally:
        sys.dont_write_bytecode = dont_write
    return module


wf = load_module()


# wait-files watches with kqueue or inotify, and is deployed to macOS and Linux only.
@unittest.skipIf(os.name == "nt", "wait-files runs on macOS and Linux")
class EndToEnd(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def start(self, *names, directory=None):
        proc = subprocess.Popen(
            [str(WAIT_FILES), str(directory or self.dir), *names],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )

        def cleanup():
            if proc.poll() is None:
                proc.kill()
            proc.wait(timeout=TIMEOUT)

        self.addCleanup(cleanup)
        return proc

    def assert_running(self, proc):
        time.sleep(SETTLE)
        if proc.poll() is not None:
            self.fail(f"exited early ({proc.returncode}): {proc.communicate(timeout=TIMEOUT)}")

    def finish(self, proc):
        out, err = proc.communicate(timeout=TIMEOUT)
        return proc.returncode, out, err

    def test_existing_files_return_immediately(self):
        (self.dir / "done-a").touch()
        (self.dir / "done-b").touch()
        code, out, err = self.finish(self.start("done-a", "done-b"))
        self.assertEqual((code, out, err), (0, "done: done-a done-b\n", ""))

    def test_single_file_written_later(self):
        proc = self.start("done-x")
        self.assert_running(proc)
        (self.dir / "done-x").write_text("report\n")
        self.assertEqual(self.finish(proc)[:2], (0, "done: done-x\n"))

    def test_single_file_touched_later(self):
        proc = self.start("done-x")
        self.assert_running(proc)
        (self.dir / "done-x").touch()
        self.assertEqual(self.finish(proc)[:2], (0, "done: done-x\n"))

    def test_multiple_files_wait_for_all(self):
        proc = self.start("done-a", "done-b")
        self.assert_running(proc)
        (self.dir / "unrelated").write_text("x")
        self.assert_running(proc)
        (self.dir / "done-a").touch()
        self.assert_running(proc)
        tmp = self.dir / ".done-b.tmp"
        tmp.write_text("b")
        self.assert_running(proc)
        os.replace(tmp, self.dir / "done-b")
        self.assertEqual(self.finish(proc)[:2], (0, "done: done-a done-b\n"))

    def test_missing_args(self):
        for args in ([], [str(self.dir)]):
            with self.subTest(args=args):
                result = subprocess.run([str(WAIT_FILES), *args], capture_output=True, text=True, timeout=TIMEOUT)
                self.assertEqual(result.returncode, 2)
                self.assertIn("usage", result.stderr)

    def test_missing_directory(self):
        result = subprocess.run(
            [str(WAIT_FILES), str(self.dir / "nope"), "done-a"], capture_output=True, text=True, timeout=TIMEOUT
        )
        self.assertEqual(result.returncode, 2)
        self.assertIn("not a directory", result.stderr)

    def test_bad_names(self):
        (self.dir / "sub").mkdir()
        (self.dir / "sub/done-a").touch()
        for name in ("sub/done-a", ".", "..", "", "/etc/passwd"):
            with self.subTest(name=name):
                result = subprocess.run(
                    [str(WAIT_FILES), str(self.dir), name], capture_output=True, text=True, timeout=TIMEOUT
                )
                self.assertEqual(result.returncode, 2)
                self.assertIn("plain file name", result.stderr)

    def test_directory_deleted_while_waiting(self):
        watched = self.dir / "watched"
        watched.mkdir()
        proc = self.start("done-a", directory=watched)
        self.assert_running(proc)
        watched.rmdir()
        code, out, err = self.finish(proc)
        self.assertNotEqual(code, 0)
        self.assertEqual(out, "")
        self.assertIn("disappeared", err)


class FakeLibc:
    """Stands in for libc.so.6: inotify_init returns a pipe's read end."""

    def __init__(self, log, init_errno=0, watch_errno=0, on_watch=None):
        self.read_fd, self.write_fd = os.pipe()
        self.log = log
        self.watched = []

        def inotify_init():
            log.append("init")
            if init_errno:
                ctypes.set_errno(init_errno)
                return -1
            return self.read_fd

        def inotify_add_watch(fd, path, mask):
            log.append("watch")
            self.watched.append((fd, path, mask))
            if watch_errno:
                ctypes.set_errno(watch_errno)
                return -1
            if on_watch:
                on_watch()
            return 1

        self.inotify_init = inotify_init
        self.inotify_add_watch = inotify_add_watch

    def fd_closed(self, fd):
        try:
            os.fstat(fd)
        except OSError:
            return True
        return False


class InotifyUnit(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.log = []
        real_ready = wf.ready

        def logged_ready(directory, names):
            self.log.append("check")
            return real_ready(directory, names)

        patcher = mock.patch.object(wf, "ready", logged_ready)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self._tmp.cleanup)

    def run_with(self, libc, names):
        self.addCleanup(lambda: libc.fd_closed(libc.write_fd) or os.close(libc.write_fd))
        self.addCleanup(lambda: libc.fd_closed(libc.read_fd) or os.close(libc.read_fd))
        with mock.patch.object(wf.ctypes, "CDLL", lambda name, use_errno=False: libc):
            return wf.wait_inotify(self.dir, names)

    def test_watch_before_check_and_no_read_when_present(self):
        target = self.dir / "done-a"
        libc = FakeLibc(self.log, on_watch=target.touch)
        os.set_blocking(libc.read_fd, False)  # a read would raise BlockingIOError
        self.run_with(libc, ["done-a"])
        self.assertEqual(self.log, ["init", "watch", "check"])
        self.assertEqual(libc.watched, [(libc.read_fd, os.fsencode(self.dir), wf.INOTIFY_MASK)])
        self.assertTrue(libc.fd_closed(libc.read_fd))

    def test_preexisting_files_skip_read(self):
        (self.dir / "done-a").touch()
        (self.dir / "done-b").touch()
        libc = FakeLibc(self.log)
        os.set_blocking(libc.read_fd, False)
        self.run_with(libc, ["done-a", "done-b"])
        self.assertEqual(self.log, ["init", "watch", "check"])

    def test_event_wakes_wait(self):
        libc = FakeLibc(self.log)
        result = {}

        def target():
            try:
                with mock.patch.object(wf.ctypes, "CDLL", lambda name, use_errno=False: libc):
                    wf.wait_inotify(self.dir, ["done-a"])
                result["ok"] = True
            except BaseException as e:
                result["error"] = e

        thread = threading.Thread(target=target, daemon=True)
        thread.start()
        time.sleep(SETTLE)
        self.assertTrue(thread.is_alive())
        (self.dir / "done-a").touch()
        os.write(libc.write_fd, b"event")
        thread.join(TIMEOUT)
        self.assertFalse(thread.is_alive(), "wait_inotify did not wake")
        self.assertEqual(result, {"ok": True})
        self.assertEqual(self.log[:3], ["init", "watch", "check"])
        self.assertTrue(libc.fd_closed(libc.read_fd))
        os.close(libc.write_fd)

    def test_directory_removed_raises(self):
        watched = self.dir / "watched"
        watched.mkdir()
        libc = FakeLibc(self.log, on_watch=watched.rmdir)
        os.set_blocking(libc.read_fd, False)
        self.addCleanup(lambda: libc.fd_closed(libc.write_fd) or os.close(libc.write_fd))
        with (
            mock.patch.object(wf.ctypes, "CDLL", lambda name, use_errno=False: libc),
            self.assertRaisesRegex(wf.WaitError, "disappeared"),
        ):
            wf.wait_inotify(watched, ["done-a"])
        self.assertTrue(libc.fd_closed(libc.read_fd))

    def test_init_error(self):
        libc = FakeLibc(self.log, init_errno=errno.EMFILE)
        with self.assertRaisesRegex(wf.WaitError, "inotify_init: " + os.strerror(errno.EMFILE)):
            self.run_with(libc, ["done-a"])
        self.assertEqual(self.log, ["init"])

    def test_add_watch_error_closes_fd(self):
        libc = FakeLibc(self.log, watch_errno=errno.ENOSPC)
        with self.assertRaisesRegex(wf.WaitError, "inotify_add_watch .*" + os.strerror(errno.ENOSPC)):
            self.run_with(libc, ["done-a"])
        self.assertEqual(self.log, ["init", "watch"])
        self.assertTrue(libc.fd_closed(libc.read_fd))

    def test_main_reports_error_exit_1(self):
        libc = FakeLibc(self.log, init_errno=errno.EMFILE)
        self.addCleanup(lambda: libc.fd_closed(libc.write_fd) or os.close(libc.write_fd))
        self.addCleanup(lambda: libc.fd_closed(libc.read_fd) or os.close(libc.read_fd))
        with (
            mock.patch.object(wf.ctypes, "CDLL", lambda name, use_errno=False: libc),
            mock.patch.object(wf, "wait_files", lambda d, n: wf.wait_inotify(d, n)),
            mock.patch("sys.stderr"),
        ):
            self.assertEqual(wf.main([str(self.dir), "done-a"]), 1)


if __name__ == "__main__":
    unittest.main(verbosity=1)
