import assert from "node:assert/strict";
import { hostname } from "node:os";
import { describe, it } from "node:test";
import {
  fetchGoogleUltraQuota,
  formatGoogleUltraQuota,
  runCli,
  truncateAnsi,
  visibleWidth,
} from "../home/dot_pi/agent/extensions/statusline.ts";

const ANSI = /\x1b\[[0-9;]*m/g;
const plain = (s: string): string => s.replace(ANSI, "");
const NOW = 1_800_000_000_000;

describe("statusline CLI", () => {
  it("renders one line for Claude and Antigravity payloads", () => {
    const claudeLines = runCli(JSON.stringify({ cwd: "/tmp", session_id: "s1", model: { display_name: "Sonnet" } }), [
      "node",
      "statusline.ts",
      "--no-prs",
    ]);
    assert.equal(claudeLines.length, 1);
    assert.ok(claudeLines[0].includes("Sonnet"));
    assert.equal(plain(claudeLines[0]).split(" | ")[0], hostname().split(".")[0]);

    const agyLines = runCli(JSON.stringify({ cwd: "/tmp", conversation_id: "c1", model: { display_name: "Gemini" } }), [
      "node",
      "statusline.ts",
      "--no-prs",
    ]);
    assert.equal(agyLines.length, 1);
    assert.ok(agyLines[0].includes("Gemini"));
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
