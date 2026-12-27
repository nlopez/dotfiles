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

/** The label Rex gives a tab nobody has named. */
const DEFAULT_TAB_LABEL = /^Window [0-9a-f]{8}$/;

/**
 * Shows Pi's session name as the name of the Rex tab holding this pane. Tabs
 * named by anyone else, including Pi in another pane, are left alone.
 */
function createTabNamer(pi: ExtensionAPI, cwd: string) {
  let shown: string | undefined;
  let queue = Promise.resolve();

  const update = async (name: string) => {
    let tab: { window_id: string; label: string };
    try {
      tab = JSON.parse(await runRex(pi, cwd, ["window", "inspect", "--json"]));
    } catch {
      return;
    }
    if (tab.label !== name) {
      if (tab.label !== shown && !DEFAULT_TAB_LABEL.test(tab.label)) return;
      // An empty label restores Rex's default.
      await runRex(pi, cwd, ["window", "rename", "--", tab.window_id, name]);
    }
    shown = name;
  };

  /** Renames run one at a time, so the latest name wins. */
  return (name: string | undefined): Promise<void> => {
    queue = queue.then(() => update(name ?? ""));
    return queue;
  };
}

export default function rexExtension(pi: ExtensionAPI) {
  if (!process.env.REX_SESSION && !process.env.REX_BLOCK) return;

  let sessionContext: string | undefined;
  let nameTab: ReturnType<typeof createTabNamer> | undefined;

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
    if (ctx.mode === "tui") {
      nameTab = createTabNamer(pi, ctx.cwd);
      const name = pi.getSessionName();
      if (name) void nameTab(name);
    }
    await loadSessionContext(ctx.cwd);
  });

  // Fires for names from pi-session-name (configs/session-name.json) and /name.
  pi.on("session_info_changed", (event) => {
    void nameTab?.(event.name);
  });

  // The next session, or the shell, starts with an unnamed tab.
  pi.on("session_shutdown", async () => {
    await nameTab?.(undefined);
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
