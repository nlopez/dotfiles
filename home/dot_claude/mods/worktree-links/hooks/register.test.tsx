import { expect, test } from "claude-code/testing";

const WT = "/home/me/src/.worktrees/acme/sdp.spike";

const MESSAGE = {
  plugin: "worktree-links",
  component: "AssistantMessage",
  requestId: "msg-1",
  surface: "terminal",
  props: { text: "", isFirstOfReply: true },
} as const;

function drawText(on: Parameters<Parameters<typeof test>[1]>[1]) {
  on("ui.render", ($, e) => {
    const { Text } = $.ui.resolve(e);
    return <Text>{(e.props as { text: string }).text}</Text>;
  });
}

test("a worktree path cited relative to it links to the worktree file", async ($, on) => {
  on("session.cwd", () => ({ value: "/home/me/src/acme/sdp" }));
  on("session.messages", () => ({
    value: [
      { role: "user", text: "go", toolUses: [] },
      {
        role: "assistant",
        text: "",
        toolUses: [{ tool_use_id: "t1", tool: "Edit", input: { file_path: `${WT}/terraform/docs/stack.md` } }],
      },
    ],
  }));
  on("fs.exists", () => ({ value: false }));
  drawText(on);

  const ui = await $.ui.mount({
    ...MESSAGE,
    props: { ...MESSAGE.props, text: "Next: open `docs/stack.md` at line 69." },
  });
  expect((await ui.find({ type: "Text" }))?.text).toBe(
    `Next: open [\`docs/stack.md\`](file://${WT}/terraform/docs/stack.md) at line 69.`,
  );
  await ui.unmount();
});

test("text without a file path is passed through untouched", async ($, on) => {
  let read = 0;
  on("session.messages", () => {
    read++;
    return { value: [] };
  });
  drawText(on);

  const ui = await $.ui.mount({ ...MESSAGE, props: { ...MESSAGE.props, text: "Pushed origin/main." } });
  expect((await ui.find({ type: "Text" }))?.text).toBe("Pushed origin/main.");
  expect(read).toBe(0);
  await ui.unmount();
});
