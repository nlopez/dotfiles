import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  agentBadge,
  claudeCodeRateLimits,
  claudeRateLimits,
  fetchGoogleUltraQuota,
  formatGoogleUltraQuota,
  formatQuotaOrCost,
  latestClaudeCodeRateLimit,
  runCli,
  summarizeSessionUsage,
  truncateAnsi,
  visibleWidth,
} from "../home/dot_pi/agent/extensions/statusline.ts";

const ANSI = /\x1b\[[0-9;]*m/g;
const plain = (s: string): string => s.replace(ANSI, "");
const NOW = 1_800_000_000_000;

delete process.env.REX_BLOCK; // the badge of the pane that runs the tests

describe("agentBadge", () => {
  it("labels what the agent in the pane said, and nothing while it works", () => {
    const tmp = mkdtempSync(join(tmpdir(), "statusline-badge-"));
    try {
      mkdirSync(join(tmp, "agent-sessions"));
      const env = { XDG_STATE_HOME: tmp, REX_BLOCK: "block:0a-1" };
      const badge = (verdict: string, reason: string): string => {
        const updatedAt = new Date(NOW - 12 * 60_000).toISOString();
        writeFileSync(
          join(tmp, "agent-sessions", "0a-1.json"),
          JSON.stringify({ version: 1, agent: "a", verdict, reason, updatedAt }),
        );
        return agentBadge(env, NOW);
      };
      assert.equal(agentBadge(env, NOW), "");
      assert.equal(plain(badge("keep", "waiting on fix-login: the build")), " WAITING  12m on fix-login: the build");
      assert.ok(badge("keep", "waiting on fix-login").startsWith("\x1b[1;30;43m"));
      assert.equal(plain(badge("keep", "needs you: pick a name")), " NEEDS YOU  12m pick a name");
      assert.equal(plain(badge("keep", "blocked")), " BLOCKED  12m ");
      assert.equal(plain(badge("close", "landed\x1b[2J abc")), " DONE  12m safe to close: landed [2J abc");
      assert.equal(plain(badge("keep", "still working")), " WORKING  12m ");
      assert.equal(badge("keep", "still claims a file"), "");
      assert.equal(agentBadge({ ...env, REX_BLOCK: "block:../x" }, NOW), "");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("statusline CLI", () => {
  it("renders one line for Claude and Antigravity payloads", async () => {
    const claudeLines = await runCli(
      JSON.stringify({ cwd: "/tmp", session_id: "s1", model: { display_name: "Sonnet" } }),
      ["node", "statusline.ts", "--no-prs"],
    );
    assert.equal(claudeLines.length, 1);
    assert.ok(claudeLines[0].includes("Sonnet"));
    assert.equal(plain(claudeLines[0]).split(" | ")[0], hostname().split(".")[0]);

    const agyLines = await runCli(
      JSON.stringify({ cwd: "/tmp", conversation_id: "c1", model: { display_name: "Gemini" } }),
      ["node", "statusline.ts", "--no-prs"],
    );
    assert.equal(agyLines.length, 1);
    assert.ok(agyLines[0].includes("Gemini"));
  });
});

describe("jj workspaces", () => {
  it("shows each workspace's push state, unsnapshotted edits included", async (t) => {
    try {
      execFileSync("jj", ["--version"], { stdio: "ignore" });
    } catch {
      t.skip("jj is not installed");
      return;
    }
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "statusline-jj-")));
    try {
      const repo = join(tmp, "proj");
      const ws = (slot: string): string => join(tmp, "proj-ws-agent-" + slot);
      const env = { ...process.env, JJ_CONFIG: join(tmp, "jj.toml") };
      writeFileSync(env.JJ_CONFIG, '[user]\nname = "T"\nemail = "t@example.com"\n');
      const jj = (cwd: string, ...args: string[]) => execFileSync("jj", args, { cwd, env, stdio: "pipe" });
      const git = (...args: string[]) => execFileSync("git", args, { cwd: tmp, stdio: "pipe" });
      const line = async (cwd: string): Promise<string> =>
        plain((await runCli(JSON.stringify({ cwd, model: { display_name: "M" } })))[0])
          .split(" | ")
          .slice(1, -1)
          .join(" | ");

      git("init", "--bare", "-b", "main", "origin.git");
      jj(tmp, "git", "init", "--colocate", "proj");
      writeFileSync(join(repo, "a"), "a\n");
      jj(repo, "commit", "-m", "init");
      jj(repo, "bookmark", "create", "main", "-r", "@-");
      jj(repo, "git", "remote", "add", "origin", join(tmp, "origin.git"));
      jj(repo, "bookmark", "track", "main@origin");
      jj(repo, "git", "push", "--bookmark", "main");
      jj(repo, "config", "set", "--repo", "revset-aliases.'trunk()'", "main@origin");
      assert.equal(await line(repo), "proj default");

      jj(repo, "workspace", "add", "-r", "main", ws("one"));
      jj(repo, "workspace", "add", "-r", "main", ws("two"));
      assert.equal(await line(repo), "proj default | ws one · two");

      writeFileSync(join(ws("one"), "b"), "b\n");
      assert.equal(await line(repo), "proj default | ws one ↑1 · two");
      jj(ws("one"), "commit", "-m", "b");
      writeFileSync(join(ws("one"), "a"), "changed\n");
      assert.equal(await line(ws("one")), "proj one ↑2 | ws two");

      jj(ws("one"), "describe", "-m", "a");
      jj(ws("one"), "bookmark", "create", "agent/one", "-r", "@");
      jj(ws("one"), "bookmark", "track", "agent/one@origin");
      jj(ws("one"), "git", "push", "--bookmark", "agent/one");
      assert.equal(await line(ws("two")), "proj two | ws one ✓");
      writeFileSync(join(ws("one"), "a"), "changed again\n");
      assert.equal(await line(ws("two")), "proj two | ws one ↑1");

      // git fast-forwards the main checkout without jj seeing it.
      execFileSync("git", ["merge", "--ff-only", "origin/agent/one"], { cwd: repo, stdio: "pipe" });
      assert.equal(await line(repo), "proj default | ws one ↑1 · two");
      writeFileSync(join(repo, "a"), "edited\n");
      assert.equal(await line(repo), "proj default ↑1 | ws one ↑1 · two");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("truncateAnsi", () => {
  it("cuts to maxWidth without breaking escape sequences", () => {
    const full = "\x1b[36mfeat-x\x1b[0m \x1b[2ma long label\x1b[0m";
    for (const width of [4, 10]) {
      const line = truncateAnsi(full, width);
      assert.ok(visibleWidth(line) <= width, plain(line));
      assert.ok(plain(line).endsWith("…"));
      assert.equal(plain(line).includes("\x1b"), false);
    }
    assert.equal(truncateAnsi(full, 500), full);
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

describe("claudeRateLimits", () => {
  it("renders Anthropic's response headers as Claude Code's 5h and 7d usage, in place of the cost", () => {
    const reset = (secs: number): string => String(Math.floor(Date.now() / 1000) + secs);
    const rate_limits = claudeRateLimits({
      "anthropic-ratelimit-unified-5h-utilization": "0.01",
      "anthropic-ratelimit-unified-5h-reset": reset(3_630),
      "anthropic-ratelimit-unified-7d-utilization": "0.74",
      "anthropic-ratelimit-unified-7d-reset": reset(90_030),
    });
    assert.equal(plain(formatQuotaOrCost({ rate_limits, cost: { total_cost_usd: 2 } })), "5h 1% ↻1h00m · 7d 74% ↻1d1h");
  });

  it("is null without subscription headers, leaving the cost", () => {
    const rate_limits = claudeRateLimits({ "anthropic-ratelimit-requests-limit": "50" });
    assert.equal(rate_limits, null);
    assert.equal(plain(formatQuotaOrCost({ rate_limits, cost: { total_cost_usd: 2 } })), "$2.00");
  });
});

describe("claudeCodeRateLimits", () => {
  it("reads every unified window from pi-claude-code's rate-limit diagnostic", () => {
    const resets = (secs: number): number => Math.floor(Date.now() / 1000) + secs;
    const limits = claudeCodeRateLimits({
      status: "allowed_warning",
      resetsAt: resets(90_030),
      rateLimitType: "seven_day",
      utilization: 0.77,
      isUsingOverage: false,
      unifiedWindows: {
        five_hour: { utilization: 0.4, resetsAt: resets(3_630), status: "allowed" },
        seven_day: { utilization: 0.77, resetsAt: resets(90_030), status: "allowed_warning", surpassedThreshold: 0.75 },
      },
    });
    assert.equal(limits?.credits, false);
    const out = formatQuotaOrCost({ rate_limits: limits?.rate_limits, cost: { total_cost_usd: 2 } });
    assert.equal(plain(out), "5h 40% ↻1h00m · 7d 77% ↻1d1h");
    assert.ok(out.includes("\x1b[38;2;230;180;30m77%\x1b[0m"));
  });

  it("falls back to the top-level window on older diagnostics and marks usage credits", () => {
    const limits = claudeCodeRateLimits({
      rateLimitType: "five_hour",
      utilization: 1.02,
      resetsAt: Math.floor(Date.now() / 1000) + 610,
      status: "rejected",
      isUsingOverage: true,
    });
    const out = formatQuotaOrCost({ rate_limits: limits?.rate_limits, claude_credits: limits?.credits });
    assert.equal(plain(out), "5h 100% ↻10m · usage credits");
    assert.ok(out.includes("\x1b[38;2;220;60;60m100%\x1b[0m"));
    assert.ok(out.includes("\x1b[38;2;220;60;60musage credits\x1b[0m"));
  });

  it("drops a window whose reset has passed and returns null without a reading", () => {
    const limits = claudeCodeRateLimits({
      unifiedWindows: { five_hour: { utilization: 0.9, resetsAt: Math.floor(Date.now() / 1000) - 5 } },
    });
    assert.equal(plain(formatQuotaOrCost({ rate_limits: limits?.rate_limits, cost: { total_cost_usd: 2 } })), "$2.00");
    assert.equal(claudeCodeRateLimits({ status: "allowed" }), null);
    assert.equal(claudeCodeRateLimits(null), null);
  });
});

describe("latestClaudeCodeRateLimit", () => {
  it("finds the newest assistant rate-limit diagnostic", () => {
    const details = { rateLimitType: "five_hour", utilization: 0.5, resetsAt: 1 };
    const entries = [
      { type: "message", message: { role: "assistant", diagnostics: [{ type: "claude-code.rate-limit", details }] } },
      {
        type: "message",
        message: { role: "assistant", diagnostics: [{ type: "claude-code.turn-relay", details: {} }] },
      },
      { type: "message", message: { role: "toolResult" } },
    ];
    assert.deepEqual(latestClaudeCodeRateLimit(entries), details);
    assert.equal(latestClaudeCodeRateLimit([{ type: "message", message: { role: "user" } }]), null);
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

describe("summarizeSessionUsage", () => {
  it("sums cost and assistant providers across entries", () => {
    const summary = summarizeSessionUsage([
      {
        type: "message",
        message: {
          role: "assistant",
          provider: "google-ai-ultra",
          model: "gemini-4-neon",
          usage: { input: 2000, cacheRead: 100_000, cacheWrite: 0, output: 500, cost: { total: 0 } },
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          provider: "fireworks",
          model: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
          usage: { input: 5000, cacheRead: 1000, cacheWrite: 200, output: 300, cost: { total: 0.04 } },
        },
      },
      {
        type: "compaction",
        usage: { input: 1000, output: 100, cost: { total: 0.02 } },
      },
    ]);
    assert.ok(Math.abs(summary.totalCost - 0.06) < 1e-9);
    assert.deepEqual([...summary.providers].sort(), ["fireworks", "google-ai-ultra"]);
  });
});
