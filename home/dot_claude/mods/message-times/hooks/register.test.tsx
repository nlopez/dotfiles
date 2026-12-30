import { expect, mock, test } from "claude-code/testing";

const NOW = new Date(2026, 0, 2, 15, 4).getTime();
const EARLIER = NOW - 60 * 60 * 1000;

const message = (requestId: string) =>
  ({
    plugin: "message-times",
    component: "AssistantMessage",
    requestId,
    surface: "terminal",
    props: { text: "hello", isFirstOfReply: true },
  }) as const;

function drawText(on: Parameters<Parameters<typeof test>[1]>[1]) {
  on("ui.render", ($, e) => {
    const { Text } = $.ui.resolve(e);
    return <Text>{(e.props as { text: string }).text}</Text>;
  });
}

test("an older message shows its transcript time, an unknown one none", async ($, on) => {
  mock.clock(on, { now: NOW });
  const line = JSON.stringify({ type: "assistant", uuid: "old", timestamp: new Date(EARLIER).toISOString() }) + "\n";
  on("session.info", () => ({ value: { transcriptPath: "/t.jsonl" } as never }));
  on("fs.stat", () => ({ value: { size: line.length } as never }));
  on("fs.read", () => ({ value: line as never }));
  on("settings.read", () => ({ value: { timeFormat: "24-hour" } as never }));
  drawText(on);

  const old = await $.ui.mount(message("old"));
  expect(await old.find({ type: "Text", text: "hello" })).toBeDefined();
  expect(await old.find({ type: "Text", text: "14:04" })).toBeDefined();
  await old.unmount();

  const unknown = await $.ui.mount(message("unknown"));
  expect(await unknown.findAll({ type: "Text" })).toHaveLength(1);
  await unknown.unmount();
});
