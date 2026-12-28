import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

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

/** The shape of the label Rex picks for a new session, such as `quiet-meadow`. */
const DEFAULT_SESSION_LABEL = /^[a-z]+-[a-z]+$/;

/** Rex session labels are short slugs: "Fix login redirect" is `fix-login-redirect`. */
function sessionLabel(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/['\u2019]/g, "")
      .match(/[\p{L}\p{N}]+/gu) ?? []
  )
    .slice(0, 4)
    .join("-");
}

/** Whether session-retitle.ts is set to replace an auto name after the first turn. */
export function retitleConfigured(): boolean {
  try {
    const dir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
    const raw = JSON.parse(readFileSync(join(dir, "configs", "session-name.json"), "utf8")) as {
      autoName?: unknown;
      llmModel?: unknown;
    };
    return raw.autoName === "llm" && typeof raw.llmModel === "string" && raw.llmModel.includes("/");
  } catch {
    return false;
  }
}

function customNames(entries: SessionEntry[], customType: string): string[] {
  const names: string[] = [];
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== customType) continue;
    const name = (entry.data as { name?: unknown } | undefined)?.name;
    if (typeof name === "string") names.push(name);
  }
  return names;
}

/**
 * Whether Pi's name for this session is final enough for the Rex session
 * label. An auto name is a placeholder until session-retitle.ts has replaced
 * it after the first turn; manual names are ready at once.
 */
export function sessionLabelReady(entries: SessionEntry[], name: string, retitle: boolean): boolean {
  if (!retitle) return true;
  if (customNames(entries, "session-name-auto").at(-1) !== name) return true;
  return customNames(entries, "session-title-refined").includes(name);
}

/**
 * Names the Rex session after Pi's session name, if this pane is in the
 * session's first tab and the session still has the label Rex picked for it.
 */
async function nameRexSession(pi: ExtensionAPI, cwd: string, name: string): Promise<void> {
  const label = sessionLabel(name);
  if (!label) return;
  const inspect = async (): Promise<{ session_id: string; label: string; windows: { window_id: string }[] }> =>
    JSON.parse(await runRex(pi, cwd, ["session", "inspect", "--json"]));
  const rename = (id: string, to: string) => runRex(pi, cwd, ["session", "rename", "--", id, to]);
  try {
    const session = await inspect();
    if (!DEFAULT_SESSION_LABEL.test(session.label)) return;
    const tab = JSON.parse(await runRex(pi, cwd, ["window", "inspect", "--json"]));
    if (session.windows[0]?.window_id !== tab.window_id) return;
    // Rex doesn't report whether someone chose the label. An empty label
    // restores the one Rex picked, so a label that changes was chosen: put it back.
    await rename(session.session_id, "");
    const isDefault = (await inspect()).label === session.label;
    await rename(session.session_id, isDefault ? label : session.label);
  } catch {
    // Naming is best-effort.
  }
}

/**
 * Drops Rex's advice to run `rex skill setup`, which it prints when session
 * naming is off. Setup has no hook to install for Pi; this extension is the hook.
 */
function withoutSetupAdvice(context: string): string {
  return context
    .split("\n\n")
    .filter((paragraph) => !paragraph.startsWith("The Rex setup for this agent is out of date."))
    .join("\n\n");
}

export default function rexExtension(pi: ExtensionAPI) {
  if (!process.env.REX_SESSION && !process.env.REX_BLOCK) return;

  let sessionContext: string | undefined;
  let sessionContextPromise: Promise<string> | undefined;
  let nameTab: ReturnType<typeof createTabNamer> | undefined;
  /** Whether the Rex session's one naming attempt is waiting for a prompt, then for a name. */
  let sessionNaming: "prompt" | "name" | "done" = "done";

  const nameSessionOnce = (cwd: string, name: string | undefined, ctx: ExtensionContext) => {
    if (sessionNaming !== "name" || !name) return;
    // Keep waiting while the first turn's retitle is still to come.
    if (!sessionLabelReady(ctx.sessionManager.getBranch(), name, retitleConfigured())) return;
    sessionNaming = "done";
    void nameRexSession(pi, cwd, name);
  };

  const loadSessionContext = (cwd: string): Promise<string> => {
    if (sessionContextPromise) return sessionContextPromise;
    // This extension names the session, so the agent isn't told to.
    sessionContextPromise = runRex(pi, cwd, [
      "__internal",
      "session-start",
      "--agent",
      "pi",
      "--feature-session-naming=false",
    ]).then((text) => {
      sessionContext = withoutSetupAdvice(text);
      return sessionContext;
    });
    return sessionContextPromise;
  };

  pi.on("session_start", (_event, ctx: ExtensionContext) => {
    sessionContext = undefined;
    sessionContextPromise = undefined;
    if (ctx.mode === "tui") {
      nameTab = createTabNamer(pi, ctx.cwd);
      sessionNaming = "prompt";
      const name = pi.getSessionName();
      if (name) void nameTab(name);
    }
    void loadSessionContext(ctx.cwd);
  });

  // Fires for names from pi-session-name (configs/session-name.json) and /name.
  pi.on("session_info_changed", (event, ctx) => {
    void nameTab?.(event.name);
    nameSessionOnce(ctx.cwd, event.name, ctx);
  });

  // The next session, or the shell, starts with an unnamed tab.
  pi.on("session_shutdown", async () => {
    await nameTab?.(undefined);
  });

  pi.on("before_agent_start", async (event, ctx: ExtensionContext) => {
    if (event.messageType === "user" && sessionNaming === "prompt") {
      sessionNaming = "name";
      nameSessionOnce(ctx.cwd, pi.getSessionName(), ctx);
    }
    const base = sessionContext ?? (await loadSessionContext(ctx.cwd));
    const client =
      event.messageType === "user"
        ? await runRex(pi, ctx.cwd, ["__internal", "prompt-submit", "--agent", "pi", "--feature-session-naming=false"])
        : "";

    const combined = [base, client].filter(Boolean).join("\n\n");
    if (!combined) return;

    event.systemPromptOptions.sections.rex = combined;
  });
}
