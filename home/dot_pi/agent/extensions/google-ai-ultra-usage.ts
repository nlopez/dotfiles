/**
 * Shows Google AI Ultra subscription usage in Pi's status line whenever a
 * Gemini model is active — directly or through a virtual model router such as
 * `router/neon-helium` or `@yeliu84/pi-model-router` — and renders Pi's footer
 * unambiguously with clear billing labels, routed provider/model identity, and
 * cleanly separated, chip-wrapped extension statuses.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export const GOOGLE_ULTRA_PROVIDER = "google-ai-ultra";
export const GOOGLE_API_PROVIDER = "google";
export const GOOGLE_ULTRA_QUOTA_URL = "https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota";
export const STATUS_KEY = "google-ai-ultra";

const VIRTUAL_API = "pi-virtual";
const QUOTA_TTL_MS = 60_000;
const TURN_COOLDOWN_MS = 10_000;
const STALE_QUOTA_MAX_AGE_MS = 15 * 60_000;
const IDLE_REFRESH_MS = 60_000;
const ATUIN_CACHE_TTL_MS = 60_000;
const BAR_WIDTH = 6;
const GEMINI_PROVIDERS = new Set([
  "google-ai-ultra",
  "google",
  "google-vertex",
  "google-gemini-cli",
  "google-antigravity",
]);
const VIRTUAL_GEMINI_HINT_RE = /\b(gemini|neon|helium|hydrogen|carbon)\b/i;

export type TokenPricesPerMillion = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

export type UltraModelTokenUsage = {
  modelId: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

// Fallback API-equivalent rates (USD / 1M tokens) matching `models-store.json` for `google`.
export const DEFAULT_GEMINI_PRICES: Record<string, TokenPricesPerMillion> = {
  "gemini-4-neon": { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
  "gemini-helium": { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
  "gemini-4-hydrogen": { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
};

function compactProvider(provider: string): string {
  return provider === GOOGLE_ULTRA_PROVIDER ? "ultra" : provider;
}

export type ThemeLike = {
  fg?: (color: string, text: string) => string;
  bold?: (text: string) => string;
};

export type GoogleUltraQuota = {
  remainingPercentage: number;
  resetTime?: string;
  modelUsages?: Array<{ modelId?: string; usedPercentage?: number }>;
};

export type QuotaFetchResult =
  | { status: "ok"; quota: GoogleUltraQuota }
  | { status: "unauthorized" }
  | { status: "error" };

export type RoutedPhysicalModel = {
  provider: string;
  modelId: string;
  thinkingLevel?: string;
};

export type GeminiBillingMode = "ultra" | "api-key" | "other-gemini";

export type ActiveGeminiContext =
  | { active: false }
  | { active: true; billingMode: GeminiBillingMode; provider: string };

type ModelLike = {
  provider: string;
  id: string;
  name?: string;
  api?: string;
  reasoning?: boolean;
  contextWindow?: number;
};

type UsageTotals = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
};

function fg(theme: ThemeLike | undefined, color: string, text: string): string {
  return typeof theme?.fg === "function" ? theme.fg(color, text) : text;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function sanitizeStatusText(text: string): string {
  return text
    .replace(/[\r\n\t]/g, " ")
    .replace(/ +/g, " ")
    .trim();
}

export function formatTokens(count: number): string {
  if (count < 1000) return String(count);
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  return `${Math.round(count / 1_000_000)}M`;
}

export function formatCwdForFooter(cwd: string, home: string | undefined): string {
  if (!home) return cwd;
  const resolvedCwd = resolve(cwd);
  const resolvedHome = resolve(home);
  const rel = relative(resolvedHome, resolvedCwd);
  const inside = rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  if (!inside) return cwd;
  return rel === "" ? "~" : `~${sep}${rel}`;
}

export function formatResetDuration(resetTime: string | undefined, now = Date.now()): string {
  if (!resetTime) return "";
  const ms = Date.parse(resetTime);
  if (!Number.isFinite(ms)) return "";
  const secs = Math.trunc((ms - now) / 1000);
  if (secs <= 0) return "";
  if (secs < 60) return "<1m";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours}h${remMins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d${remHours}h` : `${days}d`;
}

export function formatUsedPct(usedPct: number): string {
  const clamped = Math.max(0, Math.min(100, usedPct));
  if (clamped <= 0) return "0%";
  if (clamped >= 100) return "100%";
  if (clamped < 10 || clamped > 99) return `${clamped.toFixed(1).replace(/\.0$/, "")}%`;
  return `${Math.round(clamped)}%`;
}

export function formatSessionPct(pct: number): string {
  const clamped = Math.max(0, Math.min(100, pct));
  if (clamped <= 0) return "0%";
  if (clamped < 0.01) return "<0.01%";
  if (clamped < 1) return `${clamped.toFixed(2)}%`;
  return formatUsedPct(clamped);
}

export function computeQuotaWindowStartMs(resetTime: string | undefined): number | undefined {
  if (!resetTime) return undefined;
  const resetMs = Date.parse(resetTime);
  if (!Number.isFinite(resetMs)) return undefined;
  const d = new Date(resetMs);
  return Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth() - 1,
    d.getUTCDate(),
    d.getUTCHours(),
    d.getUTCMinutes(),
    d.getUTCSeconds(),
    d.getUTCMilliseconds(),
  );
}

export function estimateUltraApiCostUsd(
  modelId: string,
  usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number },
  priceOverride?: TokenPricesPerMillion,
): number {
  const price = priceOverride ?? DEFAULT_GEMINI_PRICES[modelId];
  if (!price) return 0;
  const input = typeof usage.input === "number" && Number.isFinite(usage.input) ? Math.max(0, usage.input) : 0;
  const output = typeof usage.output === "number" && Number.isFinite(usage.output) ? Math.max(0, usage.output) : 0;
  const cacheRead =
    typeof usage.cacheRead === "number" && Number.isFinite(usage.cacheRead) ? Math.max(0, usage.cacheRead) : 0;
  const cacheWrite =
    typeof usage.cacheWrite === "number" && Number.isFinite(usage.cacheWrite) ? Math.max(0, usage.cacheWrite) : 0;
  return (
    (input * price.input + output * price.output + cacheRead * price.cacheRead + cacheWrite * price.cacheWrite) / 1e6
  );
}

export function estimateSessionQuotaPct(params: {
  accountUsedPct: number;
  sessionCostUsd: number;
  atuinTotalCostUsd: number;
}): number | undefined {
  const { accountUsedPct, sessionCostUsd, atuinTotalCostUsd } = params;
  if (!Number.isFinite(accountUsedPct) || accountUsedPct <= 0) return undefined;
  if (!Number.isFinite(sessionCostUsd) || sessionCostUsd <= 0) return undefined;
  const denom = Math.max(Number.isFinite(atuinTotalCostUsd) ? atuinTotalCostUsd : 0, sessionCostUsd);
  if (denom <= 0) return undefined;
  return Math.max(0, Math.min(accountUsedPct, accountUsedPct * (sessionCostUsd / denom)));
}

export function defaultAtuinThreadsDbPath(): string {
  return process.env.ATUIN_THREADS_DB || join(homedir(), ".local", "share", "atuin", "threads.db");
}

export function readAtuinUltraUsage(options: { sinceMs: number; dbPath?: string }): UltraModelTokenUsage[] | undefined {
  const dbPath = options.dbPath ?? defaultAtuinThreadsDbPath();
  if (!dbPath || !existsSync(dbPath)) return undefined;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        `
        SELECT
          m.value AS model_id,
          COALESCE(SUM(msg.usage_input), 0) AS input_tok,
          COALESCE(SUM(msg.usage_output), 0) AS output_tok,
          COALESCE(SUM(msg.usage_cache_read), 0) AS cache_read,
          COALESCE(SUM(msg.usage_cache_write), 0) AS cache_write
        FROM messages msg
        JOIN interned p ON msg.provider = p.id
        JOIN interned m ON msg.model = m.id
        WHERE msg.usage_present = 1
          AND p.value = ?
          AND msg.timestamp >= ?
        GROUP BY m.value
      `,
      )
      .all(GOOGLE_ULTRA_PROVIDER, Math.trunc(options.sinceMs)) as Array<Record<string, unknown>>;
    return rows
      .filter((row) => typeof row.model_id === "string" && row.model_id.length > 0)
      .map((row) => ({
        modelId: String(row.model_id),
        input: Number(row.input_tok) || 0,
        output: Number(row.output_tok) || 0,
        cacheRead: Number(row.cache_read) || 0,
        cacheWrite: Number(row.cache_write) || 0,
      }));
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors on read-only DB handle.
    }
  }
}

export function usageSeverityColor(usedPct: number): "success" | "warning" | "error" {
  if (usedPct >= 90) return "error";
  if (usedPct >= 70) return "warning";
  return "success";
}

export function formatUsageBar(usedPct: number, theme?: ThemeLike): string {
  const clamped = Math.max(0, Math.min(100, usedPct));
  const filled = clamped <= 0 ? 0 : Math.min(BAR_WIDTH, Math.max(1, Math.round((clamped / 100) * BAR_WIDTH)));
  const empty = BAR_WIDTH - filled;
  const color = usageSeverityColor(clamped);
  return `${filled > 0 ? fg(theme, color, "▰".repeat(filled)) : ""}${
    empty > 0 ? fg(theme, "dim", "▱".repeat(empty)) : ""
  }`;
}

export function formatGoogleUltraUsage(
  quota: GoogleUltraQuota,
  options: {
    billingMode?: GeminiBillingMode;
    provider?: string;
    sessionUsedPct?: number;
    theme?: ThemeLike;
    now?: number;
  } = {},
): string {
  const { billingMode = "ultra", provider, sessionUsedPct, theme, now = Date.now() } = options;
  if (typeof quota.remainingPercentage !== "number" || !Number.isFinite(quota.remainingPercentage)) return "";
  const remaining = Math.max(0, Math.min(100, quota.remainingPercentage));
  const usedPct = Math.max(0, Math.min(100, 100 - remaining));
  const pctText = `${formatUsedPct(usedPct)} used`;
  const levelColor = usageSeverityColor(usedPct);
  const sessionPart =
    typeof sessionUsedPct === "number" && Number.isFinite(sessionUsedPct) && sessionUsedPct > 0
      ? ` ${fg(theme, "dim", `· session ~${formatSessionPct(sessionUsedPct)}`)}`
      : "";
  const reset = formatResetDuration(quota.resetTime, now);
  const resetPart = reset ? ` ${fg(theme, "dim", `· resets ${reset}`)}` : "";

  if (billingMode === "api-key") {
    return (
      `${fg(theme, "accent", "✦")} ${fg(theme, "warning", "Gemini API key")} ${fg(theme, "dim", "·")} ` +
      `${fg(theme, "muted", "AI Ultra")} ${fg(theme, levelColor, pctText)}${sessionPart}${resetPart}`
    );
  }
  if (billingMode === "other-gemini" && provider) {
    return (
      `${fg(theme, "accent", "✦")} ${fg(theme, "muted", provider)} ${fg(theme, "dim", "·")} ` +
      `${fg(theme, "muted", "AI Ultra")} ${fg(theme, levelColor, pctText)}${sessionPart}${resetPart}`
    );
  }
  const bar = formatUsageBar(usedPct, theme);
  return `${fg(theme, "accent", "✦")} ${fg(theme, "text", "AI Ultra")} ${bar} ${fg(
    theme,
    levelColor,
    pctText,
  )}${sessionPart}${resetPart}`;
}

export function formatUltraSignInExpired(theme?: ThemeLike): string {
  return `${fg(theme, "accent", "✦")} ${fg(theme, "warning", "AI Ultra · sign-in expired (/login)")}`;
}

export async function fetchGoogleUltraQuota(
  authHeader: string,
  fetchImpl: typeof fetch = fetch,
): Promise<QuotaFetchResult> {
  if (!authHeader) return { status: "error" };
  try {
    const res = await fetchImpl(GOOGLE_ULTRA_QUOTA_URL, {
      method: "GET",
      headers: {
        Authorization: authHeader,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 401 || res.status === 403) return { status: "unauthorized" };
    if (!res.ok) return { status: "error" };
    const data = asRecord(await res.json());
    if (typeof data.remainingPercentage !== "number" || !Number.isFinite(data.remainingPercentage)) {
      return { status: "error" };
    }
    const quota: GoogleUltraQuota = {
      remainingPercentage: data.remainingPercentage,
      ...(typeof data.resetTime === "string" && data.resetTime ? { resetTime: data.resetTime } : {}),
      ...(Array.isArray(data.modelUsages) ? { modelUsages: data.modelUsages as GoogleUltraQuota["modelUsages"] } : {}),
    };
    return { status: "ok", quota };
  } catch {
    return { status: "error" };
  }
}

export function isGeminiModelId(modelId: string): boolean {
  return /(?:^|\/)gemini(?:[-.\s]|$)/i.test(modelId);
}

export function classifyPhysicalModel(provider: string, modelId: string): ActiveGeminiContext {
  if (provider === GOOGLE_ULTRA_PROVIDER) {
    return { active: true, billingMode: "ultra", provider };
  }
  if (provider === GOOGLE_API_PROVIDER && isGeminiModelId(modelId)) {
    return { active: true, billingMode: "api-key", provider };
  }
  if (GEMINI_PROVIDERS.has(provider) && isGeminiModelId(modelId)) {
    return { active: true, billingMode: "other-gemini", provider };
  }
  if (isGeminiModelId(modelId)) {
    return { active: true, billingMode: "other-gemini", provider };
  }
  return { active: false };
}

/**
 * Latest physical assistant route on the current session branch since the most
 * recent `model_change` entry, ignoring failed virtual-model stubs.
 */
export function findLatestRoutedPhysicalModel(branch: readonly SessionEntry[]): RoutedPhysicalModel | undefined {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type === "model_change") break;
    if (entry.type !== "message") continue;
    const msg = entry.message as {
      role?: string;
      api?: string;
      provider?: string;
      model?: string;
      thinkingLevel?: string;
      stopReason?: string;
    };
    if (msg.role !== "assistant" || msg.api === VIRTUAL_API) continue;
    if (!msg.provider || !msg.model) continue;
    if (msg.stopReason === "aborted") continue;
    return {
      provider: msg.provider,
      modelId: msg.model,
      ...(typeof msg.thinkingLevel === "string" && msg.thinkingLevel ? { thinkingLevel: msg.thinkingLevel } : {}),
    };
  }
  return undefined;
}

/**
 * Inspects a `@yeliu84/pi-model-router` config object to see whether a named
 * profile targets Google AI Ultra or Gemini API key models before Turn 1 runs.
 */
export function inferRouterProfileGeminiContext(config: unknown, profileId: string): ActiveGeminiContext | undefined {
  const root = asRecord(config);
  const profiles = asRecord(root.profiles);
  const profile = profiles[profileId];
  if (!profile || typeof profile !== "object") return undefined;

  const aliases = asRecord(root.models);
  const resolveModelSpec = (spec: unknown): string | undefined => {
    if (typeof spec !== "string" || !spec.trim()) return undefined;
    const trimmed = spec.trim();
    const alias = asRecord(aliases[trimmed]);
    if (typeof alias.model === "string" && alias.model.trim()) return alias.model.trim();
    return trimmed;
  };

  const specs: string[] = [];
  const profileRec = asRecord(profile);
  for (const tierKey of ["high", "medium", "low"]) {
    const tier = asRecord(profileRec[tierKey]);
    const main = resolveModelSpec(tier.model);
    if (main) specs.push(main);
    if (Array.isArray(tier.fallbacks)) {
      for (const fb of tier.fallbacks) {
        const fbSpec = typeof fb === "string" ? resolveModelSpec(fb) : resolveModelSpec(asRecord(fb).model);
        if (fbSpec) specs.push(fbSpec);
      }
    }
  }

  let fallbackGemini: ActiveGeminiContext | undefined;
  for (const spec of specs) {
    const slash = spec.indexOf("/");
    if (slash === -1) continue;
    const provider = spec.slice(0, slash);
    const modelId = spec.slice(slash + 1);
    const classified = classifyPhysicalModel(provider, modelId);
    if (classified.active) {
      if (classified.billingMode === "ultra") return classified;
      if (!fallbackGemini) fallbackGemini = classified;
    }
  }
  return fallbackGemini ?? { active: false };
}

function loadModelRouterProfileHint(cwd: string, profileId: string): ActiveGeminiContext | undefined {
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  const candidates = [join(cwd, ".pi", "model-router.json"), join(agentDir, "model-router.json")];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8"));
      const hint = inferRouterProfileGeminiContext(parsed, profileId);
      if (hint) return hint;
    } catch {
      // Ignore malformed or unreadable router config files.
    }
  }
  return undefined;
}

export function resolveActiveGeminiContext(params: {
  model: ModelLike | undefined;
  routed: RoutedPhysicalModel | undefined;
  hasUltraAuth: boolean;
  routerProfileHint?: ActiveGeminiContext;
}): ActiveGeminiContext {
  const { model, routed, hasUltraAuth, routerProfileHint } = params;
  if (!model) return { active: false };
  if (model.api !== VIRTUAL_API) {
    return classifyPhysicalModel(model.provider, model.id);
  }
  if (routed) {
    return classifyPhysicalModel(routed.provider, routed.modelId);
  }
  if (routerProfileHint) {
    return routerProfileHint;
  }
  if (VIRTUAL_GEMINI_HINT_RE.test(`${model.id} ${model.name ?? ""}`)) {
    return hasUltraAuth
      ? { active: true, billingMode: "ultra", provider: GOOGLE_ULTRA_PROVIDER }
      : { active: true, billingMode: "api-key", provider: GOOGLE_API_PROVIDER };
  }
  return { active: false };
}

export function statusChipPriority(key: string): number {
  if (key === STATUS_KEY) return 0;
  if (key === "neon-helium" || key === "router") return 2;
  return 1;
}

export function sortExtensionStatuses(statuses: ReadonlyMap<string, string>): string[] {
  return Array.from(statuses.entries())
    .sort(([a], [b]) => statusChipPriority(a) - statusChipPriority(b) || a.localeCompare(b))
    .map(([, text]) => sanitizeStatusText(text))
    .filter(Boolean);
}

/**
 * Packs status chips onto one or more lines separated by `separator`, wrapping
 * cleanly at chip boundaries so wide router statuses never chop mid-word.
 */
export function packStatusChips(chips: readonly string[], width: number, theme?: ThemeLike): string[] {
  if (chips.length === 0 || width <= 0) return [];
  const sep = fg(theme, "dim", " │ ");
  const sepWidth = visibleWidth(sep);
  const ellipsis = fg(theme, "dim", "...");
  const lines: string[] = [];
  let current = "";
  let currentWidth = 0;

  for (const rawChip of chips) {
    const chip = visibleWidth(rawChip) > width ? truncateToWidth(rawChip, width, ellipsis) : rawChip;
    const chipWidth = visibleWidth(chip);
    if (!current) {
      current = chip;
      currentWidth = chipWidth;
      continue;
    }
    if (currentWidth + sepWidth + chipWidth <= width) {
      current += sep + chip;
      currentWidth += sepWidth + chipWidth;
    } else {
      lines.push(current);
      current = chip;
      currentWidth = chipWidth;
    }
  }
  if (current) lines.push(current);
  return lines;
}

export function formatRightModelLabel(params: {
  model: ModelLike | undefined;
  thinkingLevel: string | undefined;
  routed: RoutedPhysicalModel | undefined;
  availableProviderCount: number;
  maxWidth: number;
}): string {
  const { model, thinkingLevel, routed, availableProviderCount, maxWidth } = params;
  if (!model) return "no-model";

  if (model.api === VIRTUAL_API) {
    if (routed) {
      const level = routed.thinkingLevel && routed.thinkingLevel !== "off" ? ` • ${routed.thinkingLevel}` : "";
      const withProvider = `${model.id} → (${compactProvider(routed.provider)}) ${routed.modelId}${level}`;
      if (visibleWidth(withProvider) <= maxWidth) return withProvider;
      return `${model.id} → ${routed.modelId}${level}`;
    }
    const withProvider = availableProviderCount > 1 ? `(${model.provider}) ${model.id}` : model.id;
    return visibleWidth(withProvider) <= maxWidth ? withProvider : model.id;
  }

  let withoutProvider = model.id;
  if (model.reasoning) {
    const level = thinkingLevel || "off";
    withoutProvider = level === "off" ? `${model.id} • thinking off` : `${model.id} • ${level}`;
  }
  if (availableProviderCount > 1) {
    const withProvider = `(${compactProvider(model.provider)}) ${withoutProvider}`;
    if (visibleWidth(withProvider) <= maxWidth) return withProvider;
  }
  return withoutProvider;
}

export function resolveBillingLabel(params: {
  model: ModelLike | undefined;
  routed: RoutedPhysicalModel | undefined;
  isUsingSubscription: (provider: string, modelId: string) => boolean;
}): string | undefined {
  const { model, routed, isUsingSubscription } = params;
  if (!model) return undefined;
  const effectiveProvider = model.api === VIRTUAL_API ? routed?.provider : model.provider;
  const effectiveModelId = model.api === VIRTUAL_API ? routed?.modelId : model.id;
  if (!effectiveProvider || !effectiveModelId) return undefined;
  if (effectiveProvider === GOOGLE_ULTRA_PROVIDER || effectiveProvider === "kimi-coding") return "(sub)";
  if (isUsingSubscription(effectiveProvider, effectiveModelId)) return "(sub)";
  if (model.api === VIRTUAL_API && effectiveProvider === GOOGLE_API_PROVIDER) return "(API key)";
  return undefined;
}

function addUsage(totals: UsageTotals, usage: Record<string, unknown> | undefined): void {
  if (!usage) return;
  if (typeof usage.input === "number") totals.input += usage.input;
  if (typeof usage.output === "number") totals.output += usage.output;
  if (typeof usage.cacheRead === "number") totals.cacheRead += usage.cacheRead;
  if (typeof usage.cacheWrite === "number") totals.cacheWrite += usage.cacheWrite;
  const cost = asRecord(usage.cost);
  if (typeof cost.total === "number") totals.cost += cost.total;
}

function readAutoCompactEnabled(): boolean {
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  try {
    const parsed = asRecord(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")));
    const compaction = asRecord(parsed.compaction);
    return compaction.enabled !== false;
  } catch {
    return true;
  }
}

export default function googleAiUltraUsageExtension(pi: ExtensionAPI) {
  let cachedQuota: { quota: GoogleUltraQuota; fetchedAt: number } | undefined;
  let unauthorized = false;
  let fetchInFlight: Promise<void> | undefined;
  let liveRoute: RoutedPhysicalModel | undefined;
  let latestCtx: ExtensionContext | undefined;
  let requestRender: (() => void) | undefined;
  let idleTimer: ReturnType<typeof setInterval> | undefined;
  let routerHintCache: { key: string; hint: ActiveGeminiContext | undefined } | undefined;
  let atuinUsageCache: { sinceMs: number; totalCostUsd: number; fetchedAt: number } | undefined;
  let statsCache:
    | {
        sessionId: string;
        leafId: string | null;
        entryCount: number;
        windowStartMs: number | undefined;
        totals: UsageTotals;
        sessionUltraCostUsd: number;
        latestCacheHitRate: number | undefined;
      }
    | undefined;
  const autoCompactEnabled = readAutoCompactEnabled();

  function lookupGeminiPrice(ctx: ExtensionContext, modelId: string): TokenPricesPerMillion | undefined {
    const apiModel = ctx.modelRegistry.find(GOOGLE_API_PROVIDER, modelId) as
      | { cost?: Partial<TokenPricesPerMillion> }
      | undefined;
    if (apiModel?.cost && typeof apiModel.cost.input === "number" && typeof apiModel.cost.output === "number") {
      return {
        input: apiModel.cost.input,
        output: apiModel.cost.output,
        cacheRead: typeof apiModel.cost.cacheRead === "number" ? apiModel.cost.cacheRead : 0,
        cacheWrite: typeof apiModel.cost.cacheWrite === "number" ? apiModel.cost.cacheWrite : 0,
      };
    }
    return DEFAULT_GEMINI_PRICES[modelId];
  }

  function getAtuinTotalCostUsd(ctx: ExtensionContext, sinceMs: number): number | undefined {
    if (
      atuinUsageCache &&
      atuinUsageCache.sinceMs === sinceMs &&
      Date.now() - atuinUsageCache.fetchedAt < ATUIN_CACHE_TTL_MS
    ) {
      return atuinUsageCache.totalCostUsd;
    }
    const rows = readAtuinUltraUsage({ sinceMs });
    if (!rows) return undefined;
    let totalCostUsd = 0;
    for (const row of rows) {
      totalCostUsd += estimateUltraApiCostUsd(row.modelId, row, lookupGeminiPrice(ctx, row.modelId));
    }
    atuinUsageCache = { sinceMs, totalCostUsd, fetchedAt: Date.now() };
    return totalCostUsd;
  }

  function getUltraAuthModel(ctx: ExtensionContext) {
    if (ctx.model?.provider === GOOGLE_ULTRA_PROVIDER) return ctx.model;
    return (
      ctx.modelRegistry.getModelsOfType("chat", GOOGLE_ULTRA_PROVIDER)[0] ??
      ctx.modelRegistry.find(GOOGLE_ULTRA_PROVIDER, "gemini-4-neon")
    );
  }

  function hasUltraAuth(ctx: ExtensionContext): boolean {
    const authModel = getUltraAuthModel(ctx);
    return Boolean(authModel && ctx.modelRegistry.hasConfiguredAuth(authModel));
  }

  function getRoutedModel(ctx: ExtensionContext): RoutedPhysicalModel | undefined {
    if (!ctx.model || ctx.model.api !== VIRTUAL_API) return undefined;
    if (liveRoute) return liveRoute;
    return findLatestRoutedPhysicalModel(ctx.sessionManager.getBranch());
  }

  function getRouterProfileHint(ctx: ExtensionContext): ActiveGeminiContext | undefined {
    if (!ctx.model || ctx.model.api !== VIRTUAL_API) return undefined;
    const key = `${ctx.cwd}\0${ctx.model.provider}/${ctx.model.id}`;
    if (routerHintCache?.key === key) return routerHintCache.hint;
    const hint = loadModelRouterProfileHint(ctx.cwd, ctx.model.id);
    routerHintCache = { key, hint };
    return hint;
  }

  function getActiveGemini(ctx: ExtensionContext): ActiveGeminiContext {
    return resolveActiveGeminiContext({
      model: ctx.model,
      routed: getRoutedModel(ctx),
      hasUltraAuth: hasUltraAuth(ctx),
      routerProfileHint: getRouterProfileHint(ctx),
    });
  }

  function syncStatus(ctx: ExtensionContext): void {
    if (!ctx.hasUI) return;
    const active = getActiveGemini(ctx);
    if (!active.active || !hasUltraAuth(ctx)) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    const theme = ctx.ui.theme as ThemeLike | undefined;
    if (unauthorized) {
      ctx.ui.setStatus(STATUS_KEY, active.billingMode === "ultra" ? formatUltraSignInExpired(theme) : undefined);
      return;
    }
    if (!cachedQuota || Date.now() - cachedQuota.fetchedAt > STALE_QUOTA_MAX_AGE_MS) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    const windowStartMs = computeQuotaWindowStartMs(cachedQuota.quota.resetTime);
    let sessionUsedPct: number | undefined;
    if (windowStartMs !== undefined) {
      const { sessionUltraCostUsd } = getSessionStats(ctx, windowStartMs);
      const atuinTotalCostUsd = getAtuinTotalCostUsd(ctx, windowStartMs);
      if (atuinTotalCostUsd !== undefined && sessionUltraCostUsd > 0) {
        const accountUsedPct = Math.max(0, Math.min(100, 100 - cachedQuota.quota.remainingPercentage));
        sessionUsedPct = estimateSessionQuotaPct({
          accountUsedPct,
          sessionCostUsd: sessionUltraCostUsd,
          atuinTotalCostUsd,
        });
      }
    }
    const formatted = formatGoogleUltraUsage(cachedQuota.quota, {
      billingMode: active.billingMode,
      provider: active.provider,
      sessionUsedPct,
      theme,
    });
    ctx.ui.setStatus(STATUS_KEY, formatted || undefined);
  }

  function refreshQuota(ctx: ExtensionContext, minAgeMs = QUOTA_TTL_MS): void {
    latestCtx = ctx;
    if (!ctx.hasUI) return;
    const active = getActiveGemini(ctx);
    if (!active.active) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    const authModel = getUltraAuthModel(ctx);
    if (!authModel || !ctx.modelRegistry.hasConfiguredAuth(authModel)) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    syncStatus(ctx);
    if (cachedQuota && Date.now() - cachedQuota.fetchedAt < minAgeMs) return;
    if (fetchInFlight) return;

    fetchInFlight = (async () => {
      try {
        const auth = await ctx.modelRegistry.getApiKeyAndHeaders(authModel);
        if (!auth.ok) return;
        const headers = auth.headers as Record<string, string> | undefined;
        const authHeader =
          headers?.Authorization ?? headers?.authorization ?? (auth.apiKey ? `Bearer ${auth.apiKey}` : "");
        const result = await fetchGoogleUltraQuota(authHeader);
        if (result.status === "ok") {
          unauthorized = false;
          cachedQuota = { quota: result.quota, fetchedAt: Date.now() };
        } else if (result.status === "unauthorized") {
          unauthorized = true;
          cachedQuota = undefined;
        }
        syncStatus(latestCtx ?? ctx);
        requestRender?.();
      } catch {
        // Keep last valid quota on transient errors.
      } finally {
        fetchInFlight = undefined;
      }
    })();
  }

  function getSessionStats(
    ctx: ExtensionContext,
    windowStartMs?: number,
  ): { totals: UsageTotals; sessionUltraCostUsd: number; latestCacheHitRate: number | undefined } {
    const sm = ctx.sessionManager;
    const entries = sm.getEntries();
    const sessionId = sm.getSessionId();
    const leafId = sm.getLeafId();
    const entryCount = entries.length;
    if (
      statsCache &&
      statsCache.sessionId === sessionId &&
      statsCache.leafId === leafId &&
      statsCache.entryCount === entryCount &&
      statsCache.windowStartMs === windowStartMs
    ) {
      return {
        totals: statsCache.totals,
        sessionUltraCostUsd: statsCache.sessionUltraCostUsd,
        latestCacheHitRate: statsCache.latestCacheHitRate,
      };
    }
    const totals: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    let sessionUltraCostUsd = 0;
    let latestCacheHitRate: number | undefined;
    for (const entry of entries) {
      if (entry.type === "usage") {
        addUsage(totals, asRecord((entry as unknown as { usage?: unknown }).usage));
      } else if (entry.type === "message") {
        const msg = entry.message as unknown as {
          role?: string;
          provider?: string;
          model?: string;
          timestamp?: number;
          usage?: Record<string, unknown>;
        };
        if (msg.role === "assistant" && msg.usage) {
          addUsage(totals, msg.usage);
          const input = typeof msg.usage.input === "number" ? msg.usage.input : 0;
          const cacheRead = typeof msg.usage.cacheRead === "number" ? msg.usage.cacheRead : 0;
          const cacheWrite = typeof msg.usage.cacheWrite === "number" ? msg.usage.cacheWrite : 0;
          const promptTokens = input + cacheRead + cacheWrite;
          latestCacheHitRate = promptTokens > 0 ? (cacheRead / promptTokens) * 100 : undefined;
          if (msg.provider === GOOGLE_ULTRA_PROVIDER && typeof msg.model === "string") {
            const entryTs =
              typeof msg.timestamp === "number"
                ? msg.timestamp
                : typeof (entry as unknown as { timestamp?: string }).timestamp === "string"
                  ? Date.parse((entry as unknown as { timestamp: string }).timestamp)
                  : undefined;
            if (
              windowStartMs === undefined ||
              entryTs === undefined ||
              !Number.isFinite(entryTs) ||
              entryTs >= windowStartMs
            ) {
              sessionUltraCostUsd += estimateUltraApiCostUsd(
                msg.model,
                {
                  input: typeof msg.usage.input === "number" ? msg.usage.input : 0,
                  output: typeof msg.usage.output === "number" ? msg.usage.output : 0,
                  cacheRead: typeof msg.usage.cacheRead === "number" ? msg.usage.cacheRead : 0,
                  cacheWrite: typeof msg.usage.cacheWrite === "number" ? msg.usage.cacheWrite : 0,
                },
                lookupGeminiPrice(ctx, msg.model),
              );
            }
          }
        } else if (msg.role === "toolResult" && msg.usage) {
          addUsage(totals, msg.usage);
        }
      } else if (entry.type === "branch_summary" || entry.type === "compaction") {
        addUsage(totals, asRecord((entry as unknown as { usage?: unknown }).usage));
      }
    }
    statsCache = { sessionId, leafId, entryCount, windowStartMs, totals, sessionUltraCostUsd, latestCacheHitRate };
    return { totals, sessionUltraCostUsd, latestCacheHitRate };
  }

  function installFooter(ctx: ExtensionContext): void {
    if (ctx.mode !== "tui") return;
    ctx.ui.setFooter((tui, theme, footerData) => {
      requestRender = () => tui.requestRender();
      const unsubBranch = footerData.onBranchChange(() => tui.requestRender());
      return {
        dispose() {
          unsubBranch();
          requestRender = undefined;
        },
        invalidate() {},
        render(width: number): string[] {
          try {
            const activeCtx = latestCtx ?? ctx;
            const { totals, latestCacheHitRate } = getSessionStats(activeCtx);
            const contextUsage = activeCtx.getContextUsage();
            const model = activeCtx.model as ModelLike | undefined;
            const routed = getRoutedModel(activeCtx);
            const contextWindow = contextUsage?.contextWindow ?? model?.contextWindow ?? 0;
            const contextPercentValue = contextUsage?.percent ?? 0;
            const contextPercent = contextUsage?.percent != null ? contextPercentValue.toFixed(1) : "?";

            // Line 1: cwd (branch) • session name
            let pwd = formatCwdForFooter(activeCtx.cwd, homedir());
            const branch = footerData.getGitBranch();
            if (branch) pwd = `${pwd} (${branch})`;
            const sessionName = activeCtx.sessionManager.getSessionName();
            if (sessionName) pwd = `${pwd} • ${sessionName}`;
            const pwdLine = truncateToWidth(theme.fg("dim", pwd), width, theme.fg("dim", "..."));

            // Line 2: token stats, cost, unambiguous billing, context % (left) + model/route (right)
            const statsParts: string[] = [];
            if (totals.input) statsParts.push(`↑${formatTokens(totals.input)}`);
            if (totals.output) statsParts.push(`↓${formatTokens(totals.output)}`);
            if (totals.cacheRead) statsParts.push(`R${formatTokens(totals.cacheRead)}`);
            if (totals.cacheWrite) statsParts.push(`W${formatTokens(totals.cacheWrite)}`);
            if ((totals.cacheRead > 0 || totals.cacheWrite > 0) && latestCacheHitRate !== undefined) {
              statsParts.push(`CH${latestCacheHitRate.toFixed(1)}%`);
            }

            const billingLabel = resolveBillingLabel({
              model,
              routed,
              isUsingSubscription: (provider, modelId) => {
                const physical = activeCtx.modelRegistry.find(provider, modelId);
                if (!physical || !activeCtx.modelRegistry.isUsingOAuth(physical)) return false;
                const providerInfo = activeCtx.modelRegistry.getProvider(provider);
                return providerInfo?.auth?.oauth?.isSubscription === true || providerInfo === undefined;
              },
            });
            if (totals.cost > 0 || billingLabel) statsParts.push(`$${totals.cost.toFixed(3)}`);
            if (billingLabel) statsParts.push(billingLabel);

            const autoSuffix = autoCompactEnabled ? " (auto)" : "";
            const ctxDisplay =
              contextPercent === "?"
                ? `?/${formatTokens(contextWindow)}${autoSuffix}`
                : `${contextPercent}%/${formatTokens(contextWindow)}${autoSuffix}`;
            const coloredCtx =
              contextPercentValue > 90
                ? theme.fg("error", ctxDisplay)
                : contextPercentValue > 70
                  ? theme.fg("warning", ctxDisplay)
                  : ctxDisplay;
            statsParts.push(coloredCtx);

            let statsLeft = statsParts.join(" ");
            let statsLeftWidth = visibleWidth(statsLeft);
            if (statsLeftWidth > width) {
              statsLeft = truncateToWidth(statsLeft, width, "...");
              statsLeftWidth = visibleWidth(statsLeft);
            }

            const minPadding = 2;
            const availableForRight = Math.max(0, width - statsLeftWidth - minPadding);
            const rightSide = formatRightModelLabel({
              model,
              thinkingLevel: activeCtx.thinkingLevel,
              routed,
              availableProviderCount: footerData.getAvailableProviderCount(),
              maxWidth: availableForRight,
            });
            const rightSideWidth = visibleWidth(rightSide);

            let statsLine: string;
            if (statsLeftWidth + minPadding + rightSideWidth <= width) {
              statsLine = statsLeft + " ".repeat(width - statsLeftWidth - rightSideWidth) + rightSide;
            } else if (availableForRight > 0) {
              const truncatedRight = truncateToWidth(rightSide, availableForRight, "");
              const pad = Math.max(0, width - statsLeftWidth - visibleWidth(truncatedRight));
              statsLine = statsLeft + " ".repeat(pad) + truncatedRight;
            } else {
              statsLine = statsLeft;
            }

            const dimLeft = theme.fg("dim", statsLeft);
            const dimRight = theme.fg("dim", statsLine.slice(statsLeft.length));
            const lines = [pwdLine, dimLeft + dimRight];

            // Line 3+: extension statuses separated by ` │ `, cleanly wrapped at chip boundaries
            const chips = sortExtensionStatuses(footerData.getExtensionStatuses());
            lines.push(...packStatusChips(chips, width, theme));
            return lines;
          } catch {
            return [];
          }
        },
      };
    });
  }

  function resetTransientState(ctx: ExtensionContext): void {
    latestCtx = ctx;
    liveRoute = undefined;
    routerHintCache = undefined;
    syncStatus(ctx);
    refreshQuota(ctx);
    requestRender?.();
  }

  pi.on("session_start", (_event, ctx) => {
    latestCtx = ctx;
    liveRoute = undefined;
    routerHintCache = undefined;
    installFooter(ctx);
    refreshQuota(ctx);
    if (ctx.mode === "tui") {
      clearInterval(idleTimer);
      idleTimer = setInterval(() => {
        if (!latestCtx) return;
        syncStatus(latestCtx);
        refreshQuota(latestCtx, QUOTA_TTL_MS);
        requestRender?.();
      }, IDLE_REFRESH_MS);
      idleTimer.unref();
    }
  });

  pi.on("session_tree", (_event, ctx) => resetTransientState(ctx));
  pi.on("model_select", (_event, ctx) => resetTransientState(ctx));
  pi.on("thinking_level_select", (_event, ctx) => {
    latestCtx = ctx;
    requestRender?.();
  });
  pi.on("session_info_changed", (_event, ctx) => {
    latestCtx = ctx;
    requestRender?.();
  });

  pi.on("message_start", (event, ctx) => {
    latestCtx = ctx;
    const msg = event.message as {
      role?: string;
      api?: string;
      provider?: string;
      model?: string;
      thinkingLevel?: string;
    };
    if (msg.role !== "assistant" || msg.api === VIRTUAL_API || !msg.provider || !msg.model) return;
    liveRoute = {
      provider: msg.provider,
      modelId: msg.model,
      ...(typeof msg.thinkingLevel === "string" && msg.thinkingLevel ? { thinkingLevel: msg.thinkingLevel } : {}),
    };
    syncStatus(ctx);
    refreshQuota(ctx);
    requestRender?.();
  });

  pi.on("message_end", (event, ctx) => {
    latestCtx = ctx;
    const msg = event.message as {
      role?: string;
      api?: string;
      provider?: string;
      model?: string;
      thinkingLevel?: string;
      stopReason?: string;
    };
    if (msg.role !== "assistant" || msg.api === VIRTUAL_API || !msg.provider || !msg.model) return;
    if (msg.stopReason !== "aborted") {
      liveRoute = {
        provider: msg.provider,
        modelId: msg.model,
        ...(typeof msg.thinkingLevel === "string" && msg.thinkingLevel ? { thinkingLevel: msg.thinkingLevel } : {}),
      };
    }
    syncStatus(ctx);
    requestRender?.();
  });

  pi.on("turn_end", (_event, ctx) => refreshQuota(ctx, TURN_COOLDOWN_MS));
  pi.on("agent_end", (_event, ctx) => refreshQuota(ctx, TURN_COOLDOWN_MS));

  pi.on("session_shutdown", () => {
    clearInterval(idleTimer);
    idleTimer = undefined;
    requestRender = undefined;
    latestCtx = undefined;
  });
}
