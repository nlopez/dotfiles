import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const REX_TIMEOUT_MS = 5000;
const MAC_APP_REX = join(
  homedir(),
  "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex",
);

async function runRex(pi: ExtensionAPI, cwd: string, args: string[]): Promise<string> {
  const candidates = ["rex"];
  if (process.platform === "darwin" && existsSync(MAC_APP_REX)) {
    candidates.push(MAC_APP_REX);
  }
  for (const cmd of candidates) {
    try {
      const res = await pi.exec(cmd, args, { cwd, timeout: REX_TIMEOUT_MS });
      if (res.code === 0) return res.stdout.trim();
      return "";
    } catch {
      // Try the macOS app bundle fallback if `rex` isn't on PATH.
    }
  }
  return "";
}

export default function rexExtension(pi: ExtensionAPI) {
  if (!process.env.REX_SESSION && !process.env.REX_BLOCK) return;

  let sessionContext: string | undefined;

  const loadSessionContext = async (cwd: string): Promise<string> => {
    sessionContext = await runRex(pi, cwd, [
      "__internal",
      "session-start",
      "--agent",
      "pi",
      "--feature-session-naming=true",
    ]);
    return sessionContext;
  };

  pi.on("session_start", async (_event, ctx: ExtensionContext) => {
    sessionContext = undefined;
    await loadSessionContext(ctx.cwd);
  });

  pi.on("before_agent_start", async (event, ctx: ExtensionContext) => {
    const base = sessionContext ?? (await loadSessionContext(ctx.cwd));
    const client =
      event.messageType === "user"
        ? await runRex(pi, ctx.cwd, ["__internal", "prompt-submit", "--agent", "pi", "--feature-session-naming=true"])
        : "";

    const combined = [base, client].filter(Boolean).join("\n\n");
    if (!combined) return;

    event.systemPromptOptions.sections.rex = combined;
  });
}
