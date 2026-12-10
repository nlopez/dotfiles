/**
 * PostToolUse hook for claude-freehand: append Freehand's one-line status footer after every tool call.
 *
 *   [harness] turn <t> | total in <i> (cached <k>) out <o> | $<d> | <m> min elapsed
 *
 * The context size goes only to the delegate status file: the session compacts on its own.
 *
 * It reads the session transcript Claude Code names in the hook input and sums usage over the distinct assistant
 * messages (one message is written as several JSONL lines, one per content block, with the same id and usage).
 * The cost is at Claude Opus 5.5 API list prices per million tokens, and is left out when any message came from
 * another model. A subscription is not charged per token, but the figure still shows what each turn reads again.
 * The footer reports state only; it never says what to do. In Code Mode it follows each piece of code (the REPL
 * tool), not each tool call that code makes: those calls have tool_use_id values that start with `repl_` or
 * `toolu_cc_`, and their footers would repeat the same transcript totals.
 *
 * Under delegate-claude, DELEGATE_STATUS_FILE names a JSON status file that statusline.ts shows. Every tool call,
 * Code Mode's included, refreshes its turn, context, cost, activity, and updated_at heartbeat.
 *
 * Adapted from https://github.com/dolphin278/freehand-ports (MIT, Copyright (c) 2026 Boris Egorov).
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";

const PRICED_MODEL = "claude-opus-5-5";
const PRICE = { input: 4, cacheRead: 0.2, cacheWrite1h: 8, cacheWrite5m: 5, output: 20 } as const;
const ACTIVITY_MAX = 36;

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
  readonly context: number;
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
  let last: Usage | undefined;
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
    last = u;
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
  const context = last === undefined ? 0 : last.input + last.cacheRead + last.cacheWrite1h + last.cacheWrite5m;
  const minutes = Number.isNaN(first) ? 0 : (now - first) / 60_000;
  return { turns: byId.size, input, cached, output, context, cost, priced, minutes };
}

function footer(s: Stats): string {
  const dollars = s.priced ? ` | $${s.cost.toFixed(2)}` : "";
  return (
    `[harness] turn ${s.turns} | total in ${s.input} (cached ${s.cached}) ` +
    `out ${s.output}${dollars} | ${s.minutes.toFixed(1)} min elapsed`
  );
}

function clip(text: string): string {
  return text.length > ACTIVITY_MAX ? `${text.slice(0, ACTIVITY_MAX - 1)}…` : text;
}

/** The first non-empty, non-comment line of a script, whitespace collapsed. */
function firstLine(script: string): string {
  for (const raw of script.split("\n")) {
    const line = raw.trim();
    if (line !== "" && !line.startsWith("#") && !line.startsWith("//")) return line.replace(/\s+/g, " ");
  }
  return "";
}

/** A short label for the tool call a PostToolUse hook input describes, such as `git status --short`. */
function summarizeActivity(hookInput: unknown): string {
  const name = get(hookInput, "tool_name");
  if (typeof name !== "string") return "";
  const toolInput = get(hookInput, "tool_input");
  const command = get(toolInput, "command");
  if (name === "Bash" && typeof command === "string") {
    const line = firstLine(command).replace(/^cd\s+(?:"[^"]*"|'[^']*'|[^\s&;|]+)\s*&&\s*/, "");
    return clip(line || name);
  }
  if (name === "REPL") {
    const description = get(toolInput, "description");
    return clip(
      typeof description === "string" && description.trim() !== "" ? `repl ${firstLine(description)}` : "repl",
    );
  }
  return clip(name);
}

/** Merge this tool call's stats into the delegate status file; a filesystem error leaves it as it was. */
function updateStatus(statusFile: string, stats: Stats, activity: string, now: number): void {
  try {
    const current: unknown = JSON.parse(readFileSync(statusFile, "utf8"));
    const next = {
      ...(typeof current === "object" && current !== null ? current : {}),
      updated_at: now,
      turn: stats.turns,
      context_tokens: stats.context,
      cost_usd: stats.priced ? Number(stats.cost.toFixed(2)) : null,
      ...(activity === "" ? {} : { activity }),
    };
    const tmp = `${statusFile}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next)}\n`);
    renameSync(tmp, statusFile);
  } catch {
    // The status file is best effort: never fail the hook over it.
  }
}

const hookInput: unknown = JSON.parse(readFileSync(0, "utf8"));
const path = get(hookInput, "transcript_path");
const toolUseId = String(get(hookInput, "tool_use_id") ?? "");
const fromCode = toolUseId.startsWith("repl_") || toolUseId.startsWith("toolu_cc_");
const statusFile = process.env.DELEGATE_STATUS_FILE;
if (typeof path === "string" && (!fromCode || statusFile)) {
  const now = Date.now();
  const stats = readStats(path, now);
  if (statusFile) updateStatus(statusFile, stats, summarizeActivity(hookInput), now);
  if (!fromCode) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: footer(stats) },
      }),
    );
  }
}
