import { expect, test } from "claude-code/testing";
import { collectTimes, formatTime } from "./times";

test("times come from assistant rows, and bad lines are skipped", () => {
  const times = new Map<string, number>();
  collectTimes(
    [
      '{"type":"assistant","uuid":"a","timestamp":"2026-01-02T03:04:05.000Z"}',
      '{"type":"user","uuid":"b","timestamp":"2026-01-02T03:04:05.000Z"}',
      '{"type":"user","uuid":"c","timestamp":"2026-01-02T03:04:05.000Z","text":{"type":"assistant"}}',
      '{"type":"assistant","uuid":"d","timestamp":"never"}',
      '{"type":"assistant","uuid":"e","timest',
      "",
    ],
    times,
  );
  expect([...times]).toEqual([["a", Date.UTC(2026, 0, 2, 3, 4, 5)]]);
});

test("the timeFormat presets pick the clock", () => {
  const at = new Date(2026, 0, 2, 15, 4).getTime();
  expect(formatTime(at, at, "24-hour")).toBe("15:04");
  expect(formatTime(new Date(2026, 0, 2, 0, 4).getTime(), at, "24-hour")).toBe("00:04");
  expect(formatTime(at, at, "12-hour")).toMatch(/^3:04/);
});

test("the date shows only on another day", () => {
  const at = new Date(2026, 0, 2, 15, 4).getTime();
  const sameDay = formatTime(at, new Date(2026, 0, 2, 23, 0).getTime());
  expect(sameDay).toMatch(/^\d{1,2}:04/);
  const nextDay = formatTime(at, new Date(2026, 0, 3, 0, 1).getTime());
  expect(nextDay.endsWith(`, ${sameDay}`)).toBe(true);
});
