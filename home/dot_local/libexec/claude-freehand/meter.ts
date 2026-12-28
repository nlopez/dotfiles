/**
 * PostToolUse hook for claude-freehand: append Freehand's one-line status footer after every tool call.
 *
 *   [harness] turn <t> | total in <i> (cached <k>) out <o> | $<d>, $<r> to read the context again each turn | <m> min elapsed
 *
 * It leaves the context size out: the session compacts on its own. The price of reading it again is there because each
 * turn pays it.
 *
 * It reads the session transcript Claude Code names in the hook input and sums usage over the distinct assistant
 * messages (one message is written as several JSONL lines, one per content block, with the same id and usage).
 * The cost is at API list prices (PRICES), and is left out when any message came from a model without one. A
 * subscription is not charged per token, but the figure still shows what each turn reads again.
 * The footer reports state only; it never says what to do. In Code Mode it follows each piece of code (the REPL
 * tool), not each tool call that code makes: those calls have tool_use_id values that start with `repl_` or
 * `toolu_cc_`, and their footers would repeat the same transcript totals.
 *
 * A time in milliseconds as its argument leaves out what the transcript recorded before it: a resumed session's
 * earlier runs, or the conversation a fork copied.
 *
 * Adapted from https://github.com/dolphin278/freehand-ports (MIT, Copyright (c) 2026 Boris Egorov) and
 * https://github.com/vladsh18/claude-freehand (MIT).
 */
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Dollars per million tokens. A cache write costs 1.25 times the input for 5 minutes, twice for 1 hour. */
type Price = { readonly input: number; readonly output: number; readonly cacheRead: number };
const PRICES: Readonly<Record<string, Price>> = {
  "claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  "claude-fable-5-1": { input: 10, output: 50, cacheRead: 0.25 },
};

type Usage = {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite1h: number;
  readonly cacheWrite5m: number;
  readonly output: number;
};

type Message = { readonly usage: Usage; readonly price: Price | undefined };

type Stats = {
  readonly turns: number;
  readonly input: number;
  readonly cached: number;
  readonly output: number;
  readonly cost: number;
  /** What reading the context again costs, by the last message. */
  readonly again: number;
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

/** The price of a model, whose id may carry a date or a `[1m]` suffix. */
const priceOf = (model: string): Price | undefined =>
  Object.entries(PRICES).find(
    ([name]) => model === name || model.startsWith(`${name}-`) || model.startsWith(`${name}[`),
  )?.[1];

/** Usage totals of a session transcript, from the time `since` on. */
function readStats(transcriptPath: string, now: number, since: number): Stats {
  const key = createHash("sha256").update(`${transcriptPath}\0${since}`).digest("hex").slice(0, 32);
  const cachePath = join(tmpdir(), `claude-freehand-meter-${key}.json`);
  let offset = 0;
  let first = Number.NaN;
  const byId = new Map<string, Message>();
  const models = new Map<string, string>();
  try {
    const cached = JSON.parse(readFileSync(cachePath, "utf8")) as {
      offset?: unknown;
      first?: unknown;
      byId?: Record<string, { usage?: unknown; model?: unknown }>;
    };
    if (typeof cached.offset === "number" && Number.isFinite(cached.offset) && cached.offset >= 0) {
      offset = cached.offset;
    }
    if (typeof cached.first === "number" && Number.isFinite(cached.first)) first = cached.first;
    for (const [id, entry] of Object.entries(cached.byId ?? {})) {
      if (typeof entry?.usage !== "object" || entry.usage === null) continue;
      const model = String(entry.model ?? "");
      byId.set(id, { usage: entry.usage as Usage, price: priceOf(model) });
      models.set(id, model);
    }
  } catch {
    // No usable cache: read the whole transcript.
  }

  let fd: number;
  try {
    fd = openSync(transcriptPath, "r");
  } catch {
    return { turns: 0, input: 0, cached: 0, output: 0, cost: 0, again: 0, priced: true, minutes: 0 };
  }
  let chunk = "";
  try {
    const { size } = fstatSync(fd);
    if (size < offset) {
      offset = 0;
      first = Number.NaN;
      byId.clear();
      models.clear();
    }
    if (size > offset) {
      const buffer = Buffer.allocUnsafe(size - offset);
      const bytesRead = readSync(fd, buffer, 0, buffer.length, offset);
      const data = buffer.subarray(0, bytesRead);
      const lastNewline = data.lastIndexOf(0x0a);
      if (lastNewline >= 0) {
        chunk = data.subarray(0, lastNewline + 1).toString("utf8");
        offset += lastNewline + 1;
      }
    }
  } finally {
    closeSync(fd);
  }

  for (const line of chunk.split("\n")) {
    if (line === "") continue;
    let e: unknown;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = Date.parse(String(get(e, "timestamp") ?? ""));
    if (ts < since) continue;
    if (Number.isNaN(first) && !Number.isNaN(ts)) first = ts;
    // Code Mode records each tool call that code makes as a virtual assistant message with no usage.
    if (get(e, "type") !== "assistant" || get(e, "isVirtual") === true) continue;
    const msg = get(e, "message");
    const id = String(get(msg, "id") ?? "");
    const usage = get(msg, "usage");
    if (id === "" || usage === undefined) continue;
    const model = String(get(msg, "model") ?? "");
    // Later lines of the same message carry the final output count.
    byId.set(id, { usage: parseUsage(usage), price: priceOf(model) });
    models.set(id, model);
  }

  try {
    const cachedById: Record<string, { usage: Usage; model: string }> = {};
    for (const [id, message] of byId) {
      cachedById[id] = { usage: message.usage, model: models.get(id) ?? "" };
    }
    writeFileSync(cachePath, JSON.stringify({ offset, first: Number.isNaN(first) ? null : first, byId: cachedById }));
  } catch {
    // A cache write failure only costs a full read next time.
  }
  let input = 0;
  let cached = 0;
  let output = 0;
  let cost = 0;
  let again = 0;
  let priced = true;
  for (const { usage: u, price } of byId.values()) {
    input += u.input + u.cacheRead + u.cacheWrite1h + u.cacheWrite5m;
    cached += u.cacheRead;
    output += u.output;
    if (price === undefined) {
      priced = false;
      continue;
    }
    const written = u.cacheWrite1h * 2 + u.cacheWrite5m * 1.25;
    cost += ((u.input + written) * price.input + u.cacheRead * price.cacheRead + u.output * price.output) / 1e6;
    again = ((u.input + u.cacheRead + u.cacheWrite1h + u.cacheWrite5m + u.output) * price.cacheRead) / 1e6;
  }
  const minutes = Number.isNaN(first) ? 0 : (now - first) / 60_000;
  return { turns: byId.size, input, cached, output, cost, again, priced, minutes };
}

function footer(s: Stats): string {
  const dollars = s.priced
    ? ` | $${s.cost.toFixed(2)}, $${s.again.toFixed(3)} to read the context again each turn`
    : "";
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
  const stats = readStats(path, Date.now(), Number(process.argv[2] ?? 0));
  // Claude Code writes the transcript asynchronously, so the first message may not be there yet.
  if (stats.turns > 0) {
    process.stdout.write(
      JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: footer(stats) } }),
    );
  }
}
