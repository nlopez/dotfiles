import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";

const REX_TIMEOUT_MS = 5000;
const MAC_APP_REX = join(
  homedir(),
  "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex",
);

let cachedRex: string | undefined;

async function runRex(pi: ExtensionAPI, cwd: string, args: string[]): Promise<string> {
  const candidates = cachedRex
    ? [cachedRex]
    : process.platform === "darwin" && existsSync(MAC_APP_REX)
      ? ["rex", MAC_APP_REX]
      : ["rex"];
  for (const cmd of candidates) {
    try {
      const res = await pi.exec(cmd, args, { cwd, timeout: REX_TIMEOUT_MS });
      cachedRex = cmd;
      if (res.code === 0) return res.stdout.trim();
      return "";
    } catch {
      // Try the macOS app bundle fallback if `rex` isn't on PATH.
    }
  }
  return "";
}

export default function rexOmpExtension(pi: ExtensionAPI) {
  if (!process.env.REX_SESSION && !process.env.REX_BLOCK) return;

  let sessionContext: string | undefined;
  let sessionContextPromise: Promise<string> | undefined;

  const loadSessionContext = (cwd: string): Promise<string> => {
    if (sessionContextPromise) return sessionContextPromise;
    sessionContextPromise = runRex(pi, cwd, [
      "__internal",
      "session-start",
      "--agent",
      "omp",
      "--feature-session-naming=true",
    ]).then((text) => {
      sessionContext = text;
      return text;
    });
    return sessionContextPromise;
  };

  pi.on("session_start", (_event, ctx: ExtensionContext) => {
    sessionContext = undefined;
    sessionContextPromise = undefined;
    void loadSessionContext(ctx.cwd);
  });

  pi.on("before_agent_start", async (event, ctx: ExtensionContext) => {
    const base = sessionContext ?? (await loadSessionContext(ctx.cwd));
    const isUser = event.messageType === undefined || event.messageType === "user";
    const client = isUser
      ? await runRex(pi, ctx.cwd, ["__internal", "prompt-submit", "--agent", "omp", "--feature-session-naming=true"])
      : "";

    const combined = [base, client].filter(Boolean).join("\n\n");
    if (!combined) return;

    return { systemPrompt: `${event.systemPrompt}\n\n${combined}` };
  });
}
