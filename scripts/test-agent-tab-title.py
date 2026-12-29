#!/usr/bin/env python3
"""Test agent-tab-title: its naming rule, and the hooks against a fake Rex and model."""

import importlib.machinery
import importlib.util
import json
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parent.parent / "home/dot_local/bin/executable_agent-tab-title"
DEFAULT = "Window 0123abcd"

FAKE_REX = """#!/usr/bin/env python3
import json, os, sys
path = os.environ["FAKE_REX_WINDOW"]
window = json.load(open(path))
if sys.argv[1:3] == ["window", "inspect"]:
    print(json.dumps(window))
elif sys.argv[1:4] == ["window", "rename", "--"]:
    window["label"] = sys.argv[5] or "Window 0123abcd"
    json.dump(window, open(path, "w"))
"""


def load_module():
    # No bytecode cache: it would land in home/ inside the chezmoi source.
    loader = importlib.machinery.SourceFileLoader("agent_tab_title", str(SCRIPT))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader("agent_tab_title", loader))
    with mock.patch.object(sys, "dont_write_bytecode", True):
        loader.exec_module(module)
    return module


tt = load_module()


class Rule(unittest.TestCase):
    def test_approvals_state_no_task(self):
        for prompt in ("yes, land it", "looks good, go ahead", "ok", "lgtm push it to main"):
            self.assertFalse(tt.states_task(prompt), prompt)
        self.assertTrue(tt.states_task("fix the login redirect"))

    def test_harness_prompts_are_ignored(self):
        self.assertEqual(tt.clean_prompt("<task-notification>\nagent finished its long job"), "")
        self.assertEqual(tt.clean_prompt("[Image #2] why is /Users/a/b/c/nav.ts slow"), "why is  nav.ts slow")

    def test_same_subject_keeps_the_title(self):
        result = tt.decide("Inventory cleanup", "Old", 1, "Inventory preview")
        self.assertEqual(result, {"title": "Inventory cleanup", "pending": "", "misses": 0})

    def test_two_agreeing_candidates_rename(self):
        first = tt.decide("Inventory cleanup", "", 0, "AutoRetainer removal")
        self.assertEqual(first, {"title": "Inventory cleanup", "pending": "AutoRetainer removal", "misses": 1})
        second = tt.decide(first["title"], first["pending"], first["misses"], "Removing AutoRetainer guard")
        self.assertEqual(second["title"], "Removing AutoRetainer guard")

    def test_three_misses_rename(self):
        state = {"title": "Inventory cleanup", "pending": "", "misses": 0}
        for candidate in ("Login redirect", "Nix flake", "Tailscale ports"):
            state = tt.decide(state["title"], state["pending"], state["misses"], candidate)
        self.assertEqual(state, {"title": "Tailscale ports", "pending": "", "misses": 0})

    def test_titles_are_cleaned(self):
        self.assertEqual(tt.clean_title('**"Fix\x1b login"**.\nmore'), "Fix login")
        self.assertLessEqual(len(tt.clean_title("word " * 30)), tt.MAX_TITLE)


class Hooks(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        rex = self.dir / "rex"
        rex.write_text(FAKE_REX)
        rex.chmod(rex.stat().st_mode | stat.S_IXUSR)
        self.window = self.dir / "window.json"
        blocks = [{"block_id": "block:a"}, {"block_id": "block:b"}]
        self.window.write_text(json.dumps({"window_id": "window:1", "label": DEFAULT, "layers": [{"blocks": blocks}]}))
        self.titles = []
        env = {"FAKE_REX_WINDOW": str(self.window), "REX_BLOCK": "block:a"}
        for patch in (
            mock.patch.dict(os.environ, env),
            mock.patch.object(tt, "find_rex", lambda: str(rex)),
            mock.patch.object(tt, "STATE_DIR", str(self.dir / "state")),
            mock.patch.object(tt, "ask_model", lambda *_: self.titles.pop(0)),
            mock.patch.object(tt.time, "sleep", lambda _: None),
        ):
            patch.start()
            self.addCleanup(patch.stop)

    def label(self):
        return json.loads(self.window.read_text())["label"]

    def rename(self, label):
        self.window.write_text(json.dumps(json.loads(self.window.read_text()) | {"label": label}))

    def claude(self, event, session="s1", **fields):
        tt.handle({}, "claude", {"hook_event_name": event, "session_id": session, **fields})

    def test_claude_names_refines_and_follows_the_work(self):
        self.titles = ["Session pointer", "Login redirect", "Api keys", "Rotate api keys"]
        self.claude("UserPromptSubmit", prompt="pick up items from that session")
        self.assertEqual(self.label(), "Session pointer")
        self.claude("Stop", last_assistant_message="Fixed the login redirect.")
        self.assertEqual(self.label(), "Login redirect")
        self.claude("UserPromptSubmit", prompt="yes, land it")
        self.claude("UserPromptSubmit", prompt="now look at our api keys")
        self.assertEqual(self.label(), "Login redirect")
        self.claude("UserPromptSubmit", prompt="rotate the api keys every month")
        self.assertEqual(self.label(), "Rotate api keys")
        self.claude("SessionEnd", reason="prompt_input_exit")
        self.assertEqual(self.label(), DEFAULT)

    def test_manual_name_sticks(self):
        self.titles = ["Login redirect", "Login cookies", "Login page"]
        self.rename("mine")
        self.claude("UserPromptSubmit", prompt="fix the login redirect")
        self.assertEqual(self.label(), "mine")
        self.rename(DEFAULT)
        self.claude("UserPromptSubmit", prompt="and the login cookies too")
        self.assertEqual(self.label(), "Login redirect")
        self.rename("mine")
        self.claude("UserPromptSubmit", prompt="restyle the login page")
        self.claude("SessionEnd")
        self.assertEqual(self.label(), "mine")

    def test_second_pane_leaves_the_tab_alone(self):
        self.titles = ["Login redirect", "Api keys"]
        self.claude("UserPromptSubmit", prompt="fix the login redirect")
        with mock.patch.dict(os.environ, REX_BLOCK="block:b"):
            self.claude("UserPromptSubmit", session="s2", prompt="rotate the api keys")
        self.assertEqual(self.label(), "Login redirect")

    def test_agy_reads_its_transcript(self):
        self.titles = ["Raid checklist", "Party checklist", "Shop claim"]
        transcript = self.dir / "transcript.jsonl"

        def step(index, kind, source, text):
            with transcript.open("a") as f:
                f.write(json.dumps({"step_index": index, "type": kind, "source": source, "content": text}) + "\n")

        def agy(event, session="c1"):
            tt.handle({}, "agy", {"event": event, "conversationId": session, "transcriptPath": str(transcript)})

        step(0, "SYSTEM_MESSAGE", "SYSTEM_SDK", "rules")
        agy("PreInvocation")
        self.assertEqual(self.label(), DEFAULT)
        step(1, "USER_INPUT", "USER_EXPLICIT", "<USER_REQUEST>\nturn it into a raid list\n</USER_REQUEST>\n<X>y</X>")
        agy("PreInvocation")
        agy("PreInvocation")
        self.assertEqual(self.label(), "Raid checklist")
        step(2, "PLANNER_RESPONSE", "MODEL", "Built the party checklist.")
        agy("Stop")
        self.assertEqual(self.label(), "Party checklist")
        # A new conversation in the same tab replaces the leftover name.
        transcript.unlink()
        step(0, "USER_INPUT", "USER_EXPLICIT", "why does the shop ignore a claim")
        agy("PreInvocation", session="c2")
        self.assertEqual(self.label(), "Shop claim")


class Ancestry(unittest.TestCase):
    def check_table(self, table):
        run = mock.Mock(return_value=mock.Mock(stdout=table))
        with mock.patch.object(tt.subprocess, "run", run), mock.patch.object(tt.os, "getppid", lambda: 9):
            return tt.owns_terminal()

    def test_only_the_foreground_agent(self):
        shell = " 9 5 9 0 /bin/sh\n"
        self.assertTrue(self.check_table(shell + " 5 2 5 5 claude\n 2 1 2 5 -zsh\n"))
        self.assertFalse(self.check_table(shell + " 5 2 5 0 claude\n 2 1 2 0 zsh\n"))
        self.assertFalse(self.check_table(shell + " 5 2 5 5 claude\n 2 1 2 2 /opt/x/agy\n"))


if __name__ == "__main__":
    unittest.main()
