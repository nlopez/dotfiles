import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

// Stub `@earendil-works/pi-tui` so Node can load the extension outside Pi.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== "@earendil-works/pi-tui") return next(specifier, context);
    return {
      url:
        "data:text/javascript," +
        "const strip = (s) => s.replace(/\\x1b\\[[0-9;]*m/g, '');" +
        "export const visibleWidth = (s) => Array.from(strip(s)).length;" +
        "export const truncateToWidth = (s, w, ell = '') => { const p = Array.from(strip(s)); if (p.length <= w) return s; const e = Array.from(strip(ell)); return p.slice(0, Math.max(0, w - e.length)).join('') + ell; };",
      shortCircuit: true,
    };
  },
});

const {
  classifyPhysicalModel,
  computeQuotaWindowStartMs,
  estimateSessionQuotaPct,
  estimateUltraApiCostUsd,
  fetchGoogleUltraQuota,
  findLatestRoutedPhysicalModel,
  formatGoogleUltraUsage,
  formatResetDuration,
  formatRightModelLabel,
  formatSessionPct,
  formatUltraSignInExpired,
  formatUsedPct,
  inferRouterProfileGeminiContext,
  packStatusChips,
  readAtuinUltraUsage,
  resolveActiveGeminiContext,
  resolveBillingLabel,
  sortExtensionStatuses,
} = await import("../home/dot_pi/agent/extensions/google-ai-ultra-usage.ts");

const NOW = Date.parse("2026-12-28T09:00:00Z");

const fakeTheme = {
  fg: (color: string, text: string) => `<${color}:${text}>`,
};

const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").replace(/<[a-zA-Z]+:([^<>]*)>/g, "$1");

describe("formatGoogleUltraUsage", () => {
  it("formats monthly Ultra usage with progress bar, severity color, and reset timer", () => {
    const out = formatGoogleUltraUsage(
      { remainingPercentage: 48.1, resetTime: "2027-01-01T08:00:00Z" },
      { billingMode: "ultra", now: NOW },
    );
    assert.equal(out, "✦ AI Ultra ▰▰▰▱▱▱ 52% used · resets 3d23h");

    const withSession = formatGoogleUltraUsage(
      { remainingPercentage: 45.3, resetTime: "2027-01-01T08:00:00Z" },
      { billingMode: "ultra", sessionUsedPct: 0.04, now: NOW },
    );
    assert.equal(withSession, "✦ AI Ultra ▰▰▰▱▱▱ 55% used · session ~0.04% · resets 3d23h");

    const low = formatGoogleUltraUsage(
      { remainingPercentage: 97.3, resetTime: new Date(NOW + 90 * 60_000).toISOString() },
      { billingMode: "ultra", theme: fakeTheme, now: NOW },
    );
    assert.equal(plain(low), "✦ AI Ultra ▰▱▱▱▱▱ 2.7% used · resets 1h30m");
    assert.ok(low.includes("<success:2.7% used>"));

    const warn = formatGoogleUltraUsage(
      { remainingPercentage: 25 },
      { billingMode: "ultra", theme: fakeTheme, now: NOW },
    );
    assert.ok(warn.includes("<warning:75% used>"));

    const crit = formatGoogleUltraUsage(
      { remainingPercentage: 5 },
      { billingMode: "ultra", theme: fakeTheme, now: NOW },
    );
    assert.ok(crit.includes("<error:95% used>"));

    // modelUsages is a share of already-spent quota (sums to 100%), so it must not appear as a misleading per-model cap.
    const withModelUsages = formatGoogleUltraUsage(
      {
        remainingPercentage: 48.1,
        resetTime: "2027-01-01T08:00:00Z",
        modelUsages: [{ modelId: "gemini-4-neon", usedPercentage: 85.2 }],
      },
      { billingMode: "ultra", now: NOW },
    );
    assert.equal(withModelUsages, "✦ AI Ultra ▰▰▰▱▱▱ 52% used · resets 3d23h");
  });

  it("distinguishes Gemini API key fallback from active AI Ultra billing", () => {
    const out = formatGoogleUltraUsage(
      { remainingPercentage: 48.1, resetTime: "2027-01-01T08:00:00Z" },
      { billingMode: "api-key", now: NOW },
    );
    assert.equal(out, "✦ Gemini API key · AI Ultra 52% used · resets 3d23h");
  });

  it("formats expired sign-in and drops invalid payloads", () => {
    assert.equal(formatUltraSignInExpired(), "✦ AI Ultra · sign-in expired (/login)");
    assert.equal(formatGoogleUltraUsage({ remainingPercentage: Number.NaN }), "");
    assert.equal(formatResetDuration("2026-12-28T08:59:00Z", NOW), "");
    assert.equal(formatUsedPct(0), "0%");
    assert.equal(formatUsedPct(100), "100%");
    assert.equal(formatUsedPct(4.2), "4.2%");
    assert.equal(formatUsedPct(51.9), "52%");
  });
});

describe("fetchGoogleUltraQuota", () => {
  it("distinguishes ok, unauthorized, and error responses", async () => {
    const ok = await fetchGoogleUltraQuota("Bearer tok", async () => {
      return new Response(
        JSON.stringify({
          remainingPercentage: 48.1,
          resetTime: "2027-01-01T08:00:00Z",
          modelUsages: [{ modelId: "gemini-4-neon", usedPercentage: 85.2 }],
        }),
        { status: 200 },
      );
    });
    assert.equal(ok.status, "ok");
    if (ok.status === "ok") {
      assert.equal(ok.quota.remainingPercentage, 48.1);
      assert.equal(ok.quota.resetTime, "2027-01-01T08:00:00Z");
      assert.equal(ok.quota.modelUsages?.length, 1);
    }

    const unauth = await fetchGoogleUltraQuota("Bearer bad", async () => new Response("nope", { status: 401 }));
    assert.deepEqual(unauth, { status: "unauthorized" });

    const badJson = await fetchGoogleUltraQuota("Bearer tok", async () => new Response("{}", { status: 200 }));
    assert.deepEqual(badJson, { status: "error" });

    assert.deepEqual(await fetchGoogleUltraQuota(""), { status: "error" });
  });
});

describe("Gemini and virtual-router detection", () => {
  it("classifies direct and routed physical Gemini models accurately", () => {
    assert.deepEqual(classifyPhysicalModel("google-ai-ultra", "gemini-4-neon"), {
      active: true,
      billingMode: "ultra",
      provider: "google-ai-ultra",
    });
    assert.deepEqual(classifyPhysicalModel("google", "gemini-4-neon"), {
      active: true,
      billingMode: "api-key",
      provider: "google",
    });
    assert.deepEqual(classifyPhysicalModel("openrouter", "google/gemini-2.5-pro"), {
      active: true,
      billingMode: "other-gemini",
      provider: "openrouter",
    });
    assert.deepEqual(classifyPhysicalModel("anthropic", "claude-sonnet-5-5"), { active: false });
  });

  it("finds the latest routed physical model after the last model_change", () => {
    const branch = [
      {
        type: "message",
        message: {
          role: "assistant",
          api: "google-generative-ai",
          provider: "google-ai-ultra",
          model: "gemini-4-neon",
        },
      },
      { type: "model_change", provider: "router", modelId: "neon-helium" },
      {
        type: "message",
        message: {
          role: "assistant",
          api: "pi-virtual",
          provider: "router",
          model: "neon-helium",
          stopReason: "error",
        },
      },
    ] as any;
    assert.equal(findLatestRoutedPhysicalModel(branch), undefined);

    branch.push({
      type: "message",
      message: {
        role: "assistant",
        api: "google-interactions",
        provider: "google-ai-ultra",
        model: "gemini-helium",
        thinkingLevel: "medium",
        stopReason: "stop",
      },
    });
    assert.deepEqual(findLatestRoutedPhysicalModel(branch), {
      provider: "google-ai-ultra",
      modelId: "gemini-helium",
      thinkingLevel: "medium",
    });
  });

  it("infers @yeliu84/pi-model-router profiles including model aliases and fallbacks", () => {
    const config = {
      models: {
        neon: { model: "google-ai-ultra/gemini-4-neon" },
        claude: { model: "anthropic/claude-sonnet-5-5" },
      },
      profiles: {
        auto: {
          high: { model: "neon" },
          medium: { model: "claude" },
        },
        claudeOnly: {
          high: { model: "claude" },
          medium: { model: "fireworks/accounts/fireworks/routers/deepseek-flash-latest" },
        },
      },
    };
    assert.deepEqual(inferRouterProfileGeminiContext(config, "auto"), {
      active: true,
      billingMode: "ultra",
      provider: "google-ai-ultra",
    });
    assert.deepEqual(inferRouterProfileGeminiContext(config, "claudeOnly"), { active: false });
  });

  it("prefers actual routed model over virtual name hints", () => {
    const routedToDeepseek = resolveActiveGeminiContext({
      model: { provider: "router", id: "neon-deepseek", api: "pi-virtual" },
      routed: { provider: "fireworks", modelId: "deepseek-v4p1-flash" },
      hasUltraAuth: true,
    });
    assert.deepEqual(routedToDeepseek, { active: false });

    const beforeFirstTurn = resolveActiveGeminiContext({
      model: { provider: "router", id: "neon-helium", name: "Neon → Helium", api: "pi-virtual" },
      routed: undefined,
      hasUltraAuth: true,
    });
    assert.deepEqual(beforeFirstTurn, {
      active: true,
      billingMode: "ultra",
      provider: "google-ai-ultra",
    });
  });
});

describe("footer formatting and status chip layout", () => {
  it("shows unambiguous provider/model routes and billing labels", () => {
    assert.equal(
      formatRightModelLabel({
        model: { provider: "router", id: "neon-helium", api: "pi-virtual" },
        thinkingLevel: "high",
        routed: { provider: "google-ai-ultra", modelId: "gemini-helium", thinkingLevel: "medium" },
        availableProviderCount: 3,
        maxWidth: 80,
      }),
      "neon-helium → (ultra) gemini-helium • medium",
    );

    assert.equal(
      formatRightModelLabel({
        model: { provider: "router", id: "neon-helium", api: "pi-virtual" },
        thinkingLevel: "high",
        routed: { provider: "google", modelId: "gemini-4-neon", thinkingLevel: "high" },
        availableProviderCount: 3,
        maxWidth: 80,
      }),
      "neon-helium → (google) gemini-4-neon • high",
    );

    assert.equal(
      resolveBillingLabel({
        model: { provider: "router", id: "neon-helium", api: "pi-virtual" },
        routed: { provider: "google-ai-ultra", modelId: "gemini-helium" },
        isUsingSubscription: () => true,
      }),
      "(sub)",
    );

    assert.equal(
      resolveBillingLabel({
        model: { provider: "router", id: "neon-helium", api: "pi-virtual" },
        routed: { provider: "google", modelId: "gemini-4-neon" },
        isUsingSubscription: () => false,
      }),
      "(API key)",
    );

    assert.equal(
      resolveBillingLabel({
        model: { provider: "router", id: "auto", api: "pi-virtual" },
        routed: { provider: "claude-code", modelId: "claude-opus-5-6" },
        isUsingSubscription: () => true,
      }),
      "(sub)",
    );
  });

  it("orders Ultra usage first, router status last, and wraps cleanly at chip boundaries", () => {
    const statuses = new Map([
      ["neon-helium", "◈ build · helium"],
      ["i-have-adhd", "● ADHD ON"],
      ["google-ai-ultra", "✦ AI Ultra ▰▰▰▱▱▱ 52% used · resets 3d23h"],
      ["background-tasks", "⚙ 1 background (neon)"],
    ]);
    const sorted = sortExtensionStatuses(statuses);
    assert.deepEqual(sorted, [
      "✦ AI Ultra ▰▰▰▱▱▱ 52% used · resets 3d23h",
      "⚙ 1 background (neon)",
      "● ADHD ON",
      "◈ build · helium",
    ]);

    const lines = packStatusChips(sorted, 65);
    assert.deepEqual(lines, [
      "✦ AI Ultra ▰▰▰▱▱▱ 52% used · resets 3d23h │ ⚙ 1 background (neon)",
      "● ADHD ON │ ◈ build · helium",
    ]);
  });
});

describe("Atuin-weighted session quota estimation", () => {
  it("formats small session percentages and computes monthly billing window start", () => {
    assert.equal(formatSessionPct(0), "0%");
    assert.equal(formatSessionPct(0.004), "<0.01%");
    assert.equal(formatSessionPct(0.042), "0.04%");
    assert.equal(formatSessionPct(1.24), "1.2%");
    assert.equal(formatSessionPct(12.6), "13%");

    assert.equal(computeQuotaWindowStartMs("2027-01-01T08:00:00Z"), Date.parse("2026-12-01T08:00:00Z"));
    assert.equal(computeQuotaWindowStartMs("invalid"), undefined);
  });

  it("prices Ultra tokens using API-equivalent rates and estimates session share safely", () => {
    const neonCost = estimateUltraApiCostUsd("gemini-4-neon", {
      input: 1_000_000,
      output: 100_000,
      cacheRead: 2_000_000,
    });
    assert.equal(neonCost, 3 + 1.5 + 0.3);

    const customCost = estimateUltraApiCostUsd(
      "gemini-custom",
      { input: 1_000_000 },
      { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
    );
    assert.equal(customCost, 2);

    assert.equal(estimateUltraApiCostUsd("unknown-model", { input: 1_000_000 }), 0);

    // Normal multi-machine split: 54.7% * (0.10 / 148.04)
    const pct = estimateSessionQuotaPct({
      accountUsedPct: 54.7,
      sessionCostUsd: 0.1,
      atuinTotalCostUsd: 148.04,
    });
    assert.ok(pct !== undefined && Math.abs(pct - 0.03695) < 0.0001);

    // Unflushed current session larger than Atuin total clamps denominator safely.
    assert.equal(
      estimateSessionQuotaPct({
        accountUsedPct: 10,
        sessionCostUsd: 5,
        atuinTotalCostUsd: 2,
      }),
      10,
    );

    assert.equal(estimateSessionQuotaPct({ accountUsedPct: 0, sessionCostUsd: 1, atuinTotalCostUsd: 10 }), undefined);
    assert.equal(estimateSessionQuotaPct({ accountUsedPct: 10, sessionCostUsd: 0, atuinTotalCostUsd: 10 }), undefined);
  });

  it("reads google-ai-ultra token totals from a read-only Atuin threads.db", () => {
    assert.equal(readAtuinUltraUsage({ sinceMs: 0, dbPath: "/nonexistent/threads.db" }), undefined);

    const dir = mkdtempSync(join(tmpdir(), "atuin-ultra-test-"));
    const dbPath = join(dir, "threads.db");
    try {
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE interned (id INTEGER PRIMARY KEY, value TEXT NOT NULL UNIQUE);
        CREATE TABLE messages (
          id INTEGER PRIMARY KEY,
          provider INTEGER,
          model INTEGER,
          timestamp INTEGER NOT NULL,
          usage_present INTEGER NOT NULL,
          usage_input INTEGER NOT NULL,
          usage_output INTEGER NOT NULL,
          usage_cache_read INTEGER NOT NULL,
          usage_cache_write INTEGER NOT NULL
        );
        INSERT INTO interned (id, value) VALUES
          (1, 'google-ai-ultra'),
          (2, 'google'),
          (3, 'gemini-4-neon'),
          (4, 'gemini-helium');
        INSERT INTO messages VALUES
          (1, 1, 3, ${Date.parse("2026-12-10T00:00:00Z")}, 1, 1000, 200, 5000, 0),
          (2, 1, 3, ${Date.parse("2026-11-15T00:00:00Z")}, 1, 9999, 999, 9999, 0),
          (3, 1, 4, ${Date.parse("2026-12-20T00:00:00Z")}, 1, 500, 100, 1000, 0),
          (4, 2, 3, ${Date.parse("2026-12-20T00:00:00Z")}, 1, 8000, 800, 8000, 0),
          (5, 1, 4, ${Date.parse("2026-12-21T00:00:00Z")}, 0, 7777, 777, 7777, 0);
      `);
      db.close();

      const rows = readAtuinUltraUsage({
        sinceMs: Date.parse("2026-12-01T08:00:00Z"),
        dbPath,
      });
      assert.deepEqual(rows?.sort((a, b) => a.modelId.localeCompare(b.modelId)), [
        { modelId: "gemini-4-neon", input: 1000, output: 200, cacheRead: 5000, cacheWrite: 0 },
        { modelId: "gemini-helium", input: 500, output: 100, cacheRead: 1000, cacheWrite: 0 },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
