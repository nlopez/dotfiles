/** Pure helpers for register.tsx: reading times from transcript lines, and showing them. */

/** Adds the uuid and time (epoch ms) of each assistant row in transcript JSONL to `times`. */
export function collectTimes(lines: Iterable<string>, times: Map<string, number>): void {
  for (const line of lines) {
    if (!line.includes('"type":"assistant"')) continue;
    try {
      const row = JSON.parse(line) as { type?: unknown; uuid?: unknown; timestamp?: unknown };
      if (row.type !== "assistant" || typeof row.uuid !== "string" || typeof row.timestamp !== "string") continue;
      const at = Date.parse(row.timestamp);
      if (!Number.isNaN(at) && !times.has(row.uuid)) times.set(row.uuid, at);
    } catch {
      // A line still being written, or damaged: no time from it.
    }
  }
}

/** Options for Claude Code's `timeFormat` presets; any other value follows the locale. */
function clock(timeFormat: unknown): Intl.DateTimeFormatOptions {
  if (timeFormat === "24-hour") return { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  if (timeFormat === "12-hour") return { hour: "numeric", minute: "2-digit", hourCycle: "h12" };
  return { hour: "numeric", minute: "2-digit" };
}

/** The local time, with the date in front when `at` isn't today. */
export function formatTime(at: number, now: number, timeFormat?: unknown): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString([], clock(timeFormat));
  if (date.toDateString() === new Date(now).toDateString()) return time;
  return `${date.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}
