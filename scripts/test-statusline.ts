import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  delegateStatusLines,
  fetchGoogleUltraQuota,
  fmtElapsed,
  fmtTokens,
  formatGoogleUltraQuota,
  formatQuotaOrCost,
  runCli,
  truncateAnsi,
  visibleWidth,
} from "../home/dot_pi/agent/extensions/statusline.ts";

const ANSI = /\x1b\[[0-9;]*m/g;
const plain = (s: string): string => s.replace(ANSI, "");
const NOW = 1_800_000_000_000;
const AGY = { product: "antigravity" };
const OTHER_ALIVE_PID = process.platform === "win32" ? process.ppid : 1;

/** A PID that has exited, so process.kill(pid, 0) fails with ESRCH. */
function deadPid(): number {
  const r = spawnSync(process.execPath, ["-e", ""]);
  assert.ok(r.pid && r.pid > 0);
  return r.pid;
}

describe("statusline CLI", () => {
  it("renders one line for Claude and Antigravity payloads", () => {
    const claudeLines = runCli(JSON.stringify({ cwd: "/tmp", session_id: "s1", model: { display_name: "Sonnet" } }), [
      "node",
      "statusline.ts",
      "--no-prs",
    ]);
    assert.equal(claudeLines.length, 1);
    assert.ok(claudeLines[0].includes("Sonnet"));

    const agyLines = runCli(JSON.stringify({ cwd: "/tmp", conversation_id: "c1", model: { display_name: "Gemini" } }), [
      "node",
      "statusline.ts",
      "--no-prs",
    ]);
    assert.equal(agyLines.length, 1);
    assert.ok(agyLines[0].includes("Gemini"));
  });
});

describe("fmtElapsed", () => {
  it("shows seconds under an hour, then hours and minutes, then days and hours", () => {
    assert.equal(fmtElapsed(0), "0s");
    assert.equal(fmtElapsed(42.9), "42s");
    assert.equal(fmtElapsed(252), "4m12s");
    assert.equal(fmtElapsed(3599), "59m59s");
    assert.equal(fmtElapsed(3900), "1h05m");
    assert.equal(fmtElapsed(86399), "23h59m");
    assert.equal(fmtElapsed(93600), "1d2h");
    assert.equal(fmtElapsed(-5), "0s");
  });
});

describe("fmtTokens", () => {
  it("abbreviates thousands and millions", () => {
    assert.equal(fmtTokens(0), "0");
    assert.equal(fmtTokens(850), "850");
    assert.equal(fmtTokens(48_123), "48k");
    assert.equal(fmtTokens(999_499), "999k");
    assert.equal(fmtTokens(999_500), "1M");
    assert.equal(fmtTokens(1_234_567), "1.2M");
  });
});

describe("delegateStatusLines", () => {
  let dir = "";
  let savedDir: string | undefined;
  const write = (name: string, body: unknown): void =>
    writeFileSync(join(dir, name), typeof body === "string" ? body : JSON.stringify(body));
  const state = (over: Record<string, unknown>) => ({
    pid: process.pid,
    name: "feat-x",
    worktree: "/w",
    effort: "high",
    model: "claude-opus-5-5",
    started_at: NOW - 252_000,
    updated_at: NOW - 1_000,
    turn: 0,
    context_tokens: 0,
    cost_usd: null,
    activity: "starting",
    ...over,
  });

  before(() => {
    dir = mkdtempSync(join(tmpdir(), "statusline-test-"));
    savedDir = process.env.DELEGATE_STATUS_DIR;
    process.env.DELEGATE_STATUS_DIR = dir;
  });
  after(() => {
    if (savedDir === undefined) delete process.env.DELEGATE_STATUS_DIR;
    else process.env.DELEGATE_STATUS_DIR = savedDir;
    rmSync(dir, { recursive: true, force: true });
  });
  const reset = (): void => {
    rmSync(dir, { recursive: true, force: true });
    dir = mkdtempSync(join(tmpdir(), "statusline-test-"));
    process.env.DELEGATE_STATUS_DIR = dir;
  };

  it("shows a starting delegate", () => {
    reset();
    write("1.json", state({}));
    const lines = delegateStatusLines(AGY, 0, NOW);
    assert.deepEqual(lines.map(plain), ["delegate feat-x · 4m12s · starting"]);
    assert.ok(lines[0].includes("\x1b[35mdelegate \x1b[0m\x1b[36mfeat-x\x1b[0m"));
  });

  it("shows turn, tokens, cost, and activity of an active delegate", () => {
    reset();
    write("1.json", state({ turn: 12, context_tokens: 48_200, cost_usd: 1.234, activity: "git status\n--short" }));
    const lines = delegateStatusLines(AGY, 0, NOW);
    assert.deepEqual(lines.map(plain), ["delegate feat-x · 4m12s · turn 12 · 48k tok · $1.23 · git status --short"]);
    assert.ok(lines[0].includes("\x1b[34mturn 12\x1b[0m"));
    assert.ok(lines[0].includes("\x1b[33m$1.23\x1b[0m"));
  });

  it("leaves out zero tokens and zero or null cost", () => {
    reset();
    write("1.json", state({ turn: 1, context_tokens: 0, cost_usd: 0, activity: "" }));
    write(
      "2.json",
      state({
        pid: OTHER_ALIVE_PID,
        name: "other",
        started_at: NOW - 60_000,
        turn: 3,
        context_tokens: 900,
        cost_usd: null,
        activity: "Read",
      }),
    );
    assert.deepEqual(delegateStatusLines(AGY, 0, NOW).map(plain), [
      "delegate feat-x · 4m12s · turn 1",
      "delegate other · 1m0s · turn 3 · 900 tok · Read",
    ]);
  });

  it("marks idle delegates dim from 30s and yellow from 120s", () => {
    reset();
    write("1.json", state({ updated_at: NOW - 29_999, turn: 2 }));
    assert.ok(!plain(delegateStatusLines(AGY, 0, NOW)[0]).includes("idle"));
    write("1.json", state({ updated_at: NOW - 45_000, turn: 2 }));
    let line = delegateStatusLines(AGY, 0, NOW)[0];
    assert.ok(plain(line).endsWith(" · idle 45s"), plain(line));
    assert.ok(line.includes("\x1b[2midle 45s\x1b[0m"));
    write("1.json", state({ updated_at: NOW - 125_000, turn: 2 }));
    line = delegateStatusLines(AGY, 0, NOW)[0];
    assert.ok(line.includes("\x1b[33midle 2m5s\x1b[0m"), plain(line));
  });

  it("sorts by start time, then pid, and counts EPERM pids as alive", () => {
    // Both file-name assignments, so directory order can't produce the pid order by itself.
    for (const [otherFile, selfFile] of [
      ["b.json", "c.json"],
      ["c.json", "b.json"],
    ]) {
      reset();
      write("a.json", state({ name: "late", started_at: NOW - 10_000 }));
      write(otherFile, state({ pid: OTHER_ALIVE_PID, name: "tie-other", started_at: NOW - 60_000 }));
      write(selfFile, state({ name: "tie-self", started_at: NOW - 60_000 }));
      write("d.json", state({ name: "early", started_at: NOW - 90_000 }));
      const names = delegateStatusLines(AGY, 0, NOW).map((l) => plain(l).split(" · ")[0]);
      const tied =
        OTHER_ALIVE_PID < process.pid
          ? ["delegate tie-other", "delegate tie-self"]
          : ["delegate tie-self", "delegate tie-other"];
      assert.deepEqual(names, ["delegate early", ...tied, "delegate late"]);
    }
  });

  it("drops dead pids, invalid pids, corrupt JSON, and non-JSON files", () => {
    reset();
    write("live.json", state({ name: "live" }));
    write("dead.json", state({ pid: deadPid(), name: "dead" }));
    write("zero.json", state({ pid: 0, name: "zero" }));
    write("neg.json", state({ pid: -1, name: "neg" }));
    write("str.json", state({ pid: String(process.pid), name: "str" }));
    write("corrupt.json", "{not json");
    write("array.json", "[1,2]");
    write("live.json.tmp", JSON.stringify(state({ name: "tmp" })));
    assert.deepEqual(delegateStatusLines(AGY, 0, NOW).map(plain), ["delegate live · 4m12s · starting"]);
  });

  it("renders nothing for a missing directory or a non-Antigravity payload", () => {
    reset();
    write("1.json", state({}));
    assert.deepEqual(delegateStatusLines(AGY, 0, NOW, join(dir, "missing")), []);
    assert.deepEqual(delegateStatusLines({ session_id: "s1" }, 0, NOW), []);
    assert.deepEqual(delegateStatusLines({ product: "claude" }, 0, NOW), []);
    const claude = runCli(JSON.stringify({ cwd: "/tmp", session_id: "s1", model: { display_name: "Sonnet" } }), [
      "node",
      "statusline.ts",
      "--no-prs",
    ]);
    assert.equal(claude.length, 1);
  });

  it("reads statusDir over DELEGATE_STATUS_DIR", () => {
    reset();
    const other = mkdtempSync(join(tmpdir(), "statusline-test-"));
    try {
      writeFileSync(join(other, "1.json"), JSON.stringify(state({ name: "explicit" })));
      write("1.json", state({ name: "env" }));
      assert.deepEqual(
        delegateStatusLines(AGY, 0, NOW, other).map((l) => plain(l).split(" · ")[0]),
        ["delegate explicit"],
      );
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("truncates to maxWidth without breaking ANSI sequences", () => {
    reset();
    write("1.json", state({ turn: 12, context_tokens: 48_200, cost_usd: 1.5, activity: "a very long activity label" }));
    const full = delegateStatusLines(AGY, 0, NOW)[0];
    for (const width of [10, 25, 40]) {
      const line = delegateStatusLines(AGY, width, NOW)[0];
      assert.equal(line, truncateAnsi(full, width));
      assert.ok(visibleWidth(line) <= width, `${width}: ${plain(line)}`);
      assert.ok(plain(line).endsWith("…"));
      assert.equal(line.replace(ANSI, "").includes("\x1b"), false, "no partial escape sequence");
      assert.ok(line.endsWith("\x1b[0m"), "colors are reset");
    }
    assert.equal(delegateStatusLines(AGY, 500, NOW)[0], full);
  });

  it("appends delegate lines after the status line in runCli", () => {
    reset();
    write("1.json", state({ turn: 4, context_tokens: 1_200_000, activity: "Edit" }));
    const lines = runCli(
      JSON.stringify({ cwd: "/tmp", conversation_id: "c1", product: "antigravity", model: { display_name: "Gemini" } }),
      ["node", "statusline.ts", "--no-prs"],
    );
    assert.equal(lines.length, 2);
    assert.ok(lines[0].includes("Gemini"));
    assert.match(plain(lines[1]), /^delegate feat-x · \S+ · turn 4 · 1\.2M tok · Edit$/);
  });
});

describe("formatQuotaOrCost", () => {
  it("strips gemini- prefix when only gemini buckets are present", () => {
    const out = formatQuotaOrCost({
      quota: {
        "gemini-weekly": { remaining_fraction: 0.75, reset_in_seconds: 86_400 + 7_200 },
        "gemini-5h": { remaining_fraction: 0.9, reset_in_seconds: 3_600 + 300 },
      },
    });
    assert.equal(plain(out), "5h 10% ↻1h05m · 7d 25% ↻1d2h");
  });

  it("keeps prefixes and sorts gemini before 3p, 5h before 7d for multi-family quotas", () => {
    const out = formatQuotaOrCost({
      quota: {
        "3p-weekly": { remaining_fraction: 0.8, reset_in_seconds: 172_800 },
        "gemini-weekly": { remaining_fraction: 0.99, reset_in_seconds: 518_400 },
        "3p-5h": { remaining_fraction: 1, reset_in_seconds: 14_400 },
        "gemini-5h": { remaining_fraction: 0.95, reset_in_seconds: 10_800 },
      },
    });
    assert.equal(plain(out), "gemini 5h 5% ↻3h00m · gemini 7d 1% ↻6d0h · 3p 5h 0% ↻4h00m · 3p 7d 20% ↻2d0h");
  });

  it("skips disabled buckets, formats remaining_amount, and falls back to reset_time", () => {
    const futureIso = new Date(Date.now() + 7_250_000).toISOString();
    const out = formatQuotaOrCost({
      quota: {
        "gemini-5h": { remaining_fraction: 0.5, disabled: true, reset_in_seconds: 60 },
        "3p-weekly": { remaining_fraction: 0.5, reset_time: futureIso },
        credits: { remaining_amount: 42.5 },
      },
    });
    assert.match(plain(out), /^3p 7d 50% ↻2h0[01]m · credits 42\.5$/);
  });
});

describe("formatGoogleUltraQuota", () => {
  it("formats used percentage with 0.1 precision under 10% and reset duration", () => {
    const out = formatGoogleUltraQuota(
      {
        remainingPercentage: 97.3,
        resetTime: new Date(NOW + (14 * 86_400 + 14 * 3_600 + 60) * 1000).toISOString(),
      },
      NOW,
    );
    assert.equal(plain(out), "sub 2.7% ↻14d14h");
    assert.ok(out.includes("\x1b[38;2;76;175;80m2.7%\x1b[0m"));
  });

  it("uses yellow at 70%+, red at 90%+, and omits past or missing resetTime", () => {
    assert.equal(plain(formatGoogleUltraQuota({ remainingPercentage: 100 }, NOW)), "sub 0%");
    const warn = formatGoogleUltraQuota(
      { remainingPercentage: 25, resetTime: new Date(NOW - 1000).toISOString() },
      NOW,
    );
    assert.equal(plain(warn), "sub 75%");
    assert.ok(warn.includes("\x1b[38;2;230;180;30m75%\x1b[0m"));
    const crit = formatGoogleUltraQuota({ remainingPercentage: 5 }, NOW);
    assert.equal(plain(crit), "sub 95%");
    assert.ok(crit.includes("\x1b[38;2;220;60;60m95%\x1b[0m"));
  });

  it("returns empty string for empty or invalid payloads", () => {
    assert.equal(formatGoogleUltraQuota({}), "");
    assert.equal(formatGoogleUltraQuota(null), "");
    assert.equal(formatGoogleUltraQuota({ remainingPercentage: "97" }), "");
  });
});

describe("fetchGoogleUltraQuota", () => {
  it("parses valid response and rejects empty or non-200 responses", async () => {
    const ok = await fetchGoogleUltraQuota("Bearer tok", async (url, init) => {
      assert.equal(url, "https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota");
      assert.equal((init?.headers as Record<string, string>)?.Authorization, "Bearer tok");
      return new Response(JSON.stringify({ remainingPercentage: 97.3, resetTime: "2027-01-01T08:00:00Z" }), {
        status: 200,
      });
    });
    assert.deepEqual(ok, { remainingPercentage: 97.3, resetTime: "2027-01-01T08:00:00Z" });

    const empty = await fetchGoogleUltraQuota("Bearer tok", async () => new Response("{}", { status: 200 }));
    assert.equal(empty, null);

    const fail = await fetchGoogleUltraQuota("Bearer tok", async () => new Response("err", { status: 401 }));
    assert.equal(fail, null);

    assert.equal(await fetchGoogleUltraQuota(""), null);
  });
});
