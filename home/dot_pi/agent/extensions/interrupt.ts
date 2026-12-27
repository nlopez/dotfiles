import { CustomEditor, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Claude Code's keys for messages queued while the agent works. Enter already
// steers in Pi: the message goes in after the running tool calls. This adds:
//   Esc  with messages queued: stop the agent and send them now. Pi alone puts
//        them back in the editor. With nothing queued, Esc only stops the agent.
//   Up   in an empty editor with messages queued: edit them (as alt+up does).
// Text typed but not submitted stays in the editor.
export default function interruptExtension(pi: ExtensionAPI) {
  let sendWhenSettled = "";

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;

    const previous = ctx.ui.getEditorComponent();
    ctx.ui.setEditorComponent((tui, theme, keybindings) => {
      const editor =
        previous?.(tui, theme, keybindings) ?? new CustomEditor(tui, theme, keybindings, { embedWorkingStatus: true });
      if (!(editor instanceof CustomEditor)) return editor;

      const handleInput = editor.handleInput.bind(editor);
      editor.handleInput = (data: string) => {
        if (ctx.isIdle() || !ctx.hasPendingMessages() || editor.isShowingAutocomplete()) {
          handleInput(data);
          return;
        }

        if (keybindings.matches(data, "app.interrupt")) {
          // Pi's handler moves the queue into the editor and aborts. Empty the
          // editor first so what lands there is exactly the queue.
          const draft = editor.getExpandedText();
          editor.setText("");
          handleInput(data);
          const queued = editor.getText();
          editor.setText(draft);
          sendWhenSettled = [sendWhenSettled, queued].filter((text) => text.trim()).join("\n\n");
          return;
        }

        const dequeue = editor.actionHandlers.get("app.message.dequeue");
        if (dequeue && keybindings.matches(data, "tui.editor.cursorUp") && editor.getText() === "") {
          dequeue();
          return;
        }

        handleInput(data);
      };
      return editor;
    });
  });

  pi.on("agent_settled", () => {
    if (!sendWhenSettled) return;
    const text = sendWhenSettled;
    sendWhenSettled = "";
    // Skills and templates were expanded when the message was queued.
    pi.sendUserMessage(text, { deliverAs: "steer" });
  });
}
