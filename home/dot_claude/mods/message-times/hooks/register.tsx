import type { EngineInterface, Register } from "claude-code";
import { collectTimes, formatTime } from "./times";

const CHUNK = 4 * 1024 * 1024; // The most one $.fs.read returns.

// Row uuid (a message's requestId) to when it arrived, epoch ms.
const times = new Map<string, number>();

// How far each transcript has been read, and the unfinished line at that point.
const read = new Map<string, { offset: number; rest: string }>();
let reading: Promise<void> = Promise.resolve();

/** Reads what the transcript gained since the last call. */
async function readTranscript($: EngineInterface): Promise<void> {
  const { transcriptPath } = await $.session.info();
  if (!transcriptPath) return;
  const { size } = await $.fs.stat(transcriptPath);
  let { offset, rest } = read.get(transcriptPath) ?? { offset: 0, rest: "" };
  while (offset < size) {
    const length = Math.min(CHUNK, size - offset);
    const lines = (rest + (await $.fs.read(transcriptPath, { offset, length }))).split("\n");
    offset += length;
    rest = lines.pop() ?? "";
    collectTimes(lines, times);
    read.set(transcriptPath, { offset, rest });
  }
}

export const register: Register = (on) => {
  // New messages: noted as they join the conversation, before they are drawn.
  on("session.append", async ($, e, next) => {
    if (e.message.type === "assistant" && e.uuid) times.set(e.uuid, await $.clock.now());
    return next(e);
  });

  // Messages from before this module loaded (a resume, a reload) get their time
  // from the transcript. One found in neither place is drawn without a time.
  on("ui.render", { component: "AssistantMessage" }, async ($, e, next) => {
    if (!times.has(e.requestId)) {
      reading = reading.then(() => readTranscript($)).catch(() => {});
      await reading;
    }
    const at = times.get(e.requestId);
    if (at === undefined) return next(e);
    const timeFormat = await $.settings.read({ key: "timeFormat" });
    const { Box, Text } = $.ui.resolve(e);
    return (
      <Box flexDirection="column">
        {await next(e)}
        <Box justifyContent="flex-end">
          <Text dimColor>{formatTime(at, await $.clock.now(), timeFormat)}</Text>
        </Box>
      </Box>
    );
  });
};
