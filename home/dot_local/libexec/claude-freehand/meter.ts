/**
 * PostToolUse hook for claude-freehand: append Freehand's one-line status footer after every tool call.
 *
 *   [harness] turn <t> | total in <i> (cached <k>) out <o> | $<d> | <m> min elapsed
 *
 * It leaves the context size out: the session compacts on its own.
 *
 * It reads the session transcript Claude Code names in the hook input and sums usage over the distinct assistant
 * messages (one message is written as several JSONL lines, one per content block, with the same id and usage).
 * The cost is at Claude Opus 5.5 API list prices per million tokens, and is left out when any message came from
 * another model. A subscription is not charged per token, but the figure still shows what each turn reads again.
 * The footer reports state only; it never says what to do. In Code Mode it follows each piece of code (the REPL
 * tool), not each tool call that code makes: those calls have tool_use_id values that start with `repl_` or
 * `toolu_cc_`, and their footers would repeat the same transcript totals.
 *
 * Adapted from https://github.com/dolphin278/freehand-ports (MIT, Copyright (c) 2026 Boris Egorov).
 */
import { readFileSync } from "node:fs";

const PRICED_MODEL = "claude-opus-5-5";
const PRICE = { input: 4, cacheRead: 0.2, cacheWrite1h: 8, cacheWrite5m: 5, output: 20 } as const;

type Usage = {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite1h: number;
  readonly cacheWrite5m: number;
  readonly output: number;
};

type Stats = {
  readonly turns: number;
  readonly input: number;
  readonly cached: number;
  readonly output: number;
  readonly cost: number;
  readonly priced: boolean;
  readonly minutes: number;
};

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const get = (o: unknown, k: string): unknown => (typeof o === "object" && o !== null ? Reflect.get(o, k) : undefined);

/** Usage of one assistant message, parsed from the transcript's `message.usage` object. */
function parseUsage(u: unknown): Usage {
  const creation = get(u, "cache_creation");
  const w1h = num(get(creation, "ephemeral_1h_input_tokens"));
  const w5m = num(get(creation, "ephemeral_5m_input_tokens"));
  const total = num(get(u, "cache_creation_input_tokens"));
  return {
    input: num(get(u, "input_tokens")),
    cacheRead: num(get(u, "cache_read_input_tokens")),
    cacheWrite1h: w1h + w5m === 0 ? total : w1h, // older transcripts carry only the total: price it as 1h
    cacheWrite5m: w5m,
    output: num(get(u, "output_tokens")),
  };
}

/** Usage totals of a session transcript. */
function readStats(transcriptPath: string, now: number): Stats {
  const byId = new Map<string, Usage>();
  let first = Number.NaN;
  let priced = true;
  for (const line of readFileSync(transcriptPath, "utf8").split("\n")) {
    if (line === "") continue;
    let e: unknown;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = Date.parse(String(get(e, "timestamp") ?? ""));
    if (Number.isNaN(first) && !Number.isNaN(ts)) first = ts;
    // Code Mode records each tool call that code makes as a virtual assistant message with no usage.
    if (get(e, "type") !== "assistant" || get(e, "isVirtual") === true) continue;
    const msg = get(e, "message");
    const id = String(get(msg, "id") ?? "");
    const usage = get(msg, "usage");
    if (id === "" || usage === undefined) continue;
    if (get(msg, "model") !== PRICED_MODEL) priced = false;
    const u = parseUsage(usage);
    byId.set(id, u); // later lines of the same message carry the final output count
  }
  let input = 0;
  let cached = 0;
  let output = 0;
  let cost = 0;
  for (const u of byId.values()) {
    input += u.input + u.cacheRead + u.cacheWrite1h + u.cacheWrite5m;
    cached += u.cacheRead;
    output += u.output;
    cost +=
      (u.input * PRICE.input +
        u.cacheRead * PRICE.cacheRead +
        u.cacheWrite1h * PRICE.cacheWrite1h +
        u.cacheWrite5m * PRICE.cacheWrite5m +
        u.output * PRICE.output) /
      1e6;
  }
  const minutes = Number.isNaN(first) ? 0 : (now - first) / 60_000;
  return { turns: byId.size, input, cached, output, cost, priced, minutes };
}

function footer(s: Stats): string {
  const dollars = s.priced ? ` | $${s.cost.toFixed(2)}` : "";
  return (
    `[harness] turn ${s.turns} | total in ${s.input} (cached ${s.cached}) ` +
    `out ${s.output}${dollars} | ${s.minutes.toFixed(1)} min elapsed`
  );
}

const hookInput: unknown = JSON.parse(readFileSync(0, "utf8"));
const path = get(hookInput, "transcript_path");
const toolUseId = String(get(hookInput, "tool_use_id") ?? "");
const fromCode = toolUseId.startsWith("repl_") || toolUseId.startsWith("toolu_cc_");
if (typeof path === "string" && !fromCode) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: footer(readStats(path, Date.now())) },
    }),
  );
}
