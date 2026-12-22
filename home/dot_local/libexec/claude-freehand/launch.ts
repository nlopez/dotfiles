/**
 * claude-freehand: start Claude Code the Freehand way (https://github.com/microsoft/FreeHand): a short system prompt
 * that describes the runtime, Bash, Kagi web search, atuin history, Linear and context-mode as the only tools, and a
 * one-line cost meter after every tool call. It runs on whatever Claude Code login is active, a Claude subscription
 * included, and the same way on macOS, Linux and Windows, where Bash is Git Bash.
 *
 * Kept from a normal session: CLAUDE.md files, the project's settings, auto-memory, the MCP servers every harness gets
 * (config.json: atuin, Kagi, Linear, and proton-mail where private data decrypts) with their read-only tools allowed,
 * Kagi and Linear signed in with the OAuth tokens of the user-scope servers of the same name and config, the empty
 * attribution (no Co-Authored-By trailer or "Generated with Claude Code" line), and what ~/.claude/settings.json holds
 * when the session starts: the atuin, agent-guard and Rex hooks, run as they are, the status line, the plugins every
 * harness gets (config.json: i-have-adhd and context-mode) when they are enabled there, and on Windows the PSModulePath
 * that lets powershell.exe find its modules.
 * Left out: the rest of the user settings (every other plugin, output style, permissions) and every other MCP server.
 * Defaults, each replaced by your own flag: the model and the effort /effort saves in ~/.claude/settings.json (else
 * medium), --permission-mode auto. Added as Freehand's first message adds them, by context.ts at the start of the
 * session and after /clear or compaction: AGENTS.md files and one line per skill, a repository's only in a folder you
 * trust. Claude Code's own AGENTS.md loader is turned off, so that it does not add them a second time.
 *
 * Code Mode (https://code.claude.com/docs/en/code-mode) is on by default: Claude calls Bash, Kagi, atuin and Linear
 * from JavaScript through the REPL tool. CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=0 in the shell turns it off; an unset or
 * empty variable leaves it on. Print mode follows the same value, since it goes into --settings. A session resumes only
 * in the mode it started in, so resume one started with the variable at 0 with it at 0 again.
 * Without Code Mode, REPL in --tools adds no tool. Any --tools list leaves out background code, but Bash run in the
 * background from code still works.
 *
 * A session runs in the directory it is started in; agents make their own jj workspaces (AGENTS.md).
 *
 * usage: claude-freehand [claude flags]      e.g. claude-freehand -p "fix the failing test"
 *        launch.ts --plan [claude flags]     prints {"flags": [...], "env": {...}}, the flags to put before yours and
 *                                            the variables to set, for claude-freehand.ps1, which starts claude itself
 *
 * Adapted from https://github.com/dolphin278/freehand-ports and https://github.com/vladsh18/claude-freehand (MIT).
 */
import { execFileSync, spawn } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { availableParallelism, homedir, machine, type } from "node:os";
import { delimiter, join } from "node:path";
import { object, pluginServers, type Json } from "../agent-plugins/plugins.ts";

const windows = process.platform === "win32";
const lib = import.meta.dirname;

function fail(message: string): never {
  console.error(`claude-freehand: ${message}`);
  process.exit(2);
}

function userSettings(): Json {
  try {
    return object(JSON.parse(readFileSync(join(homedir(), ".claude", "settings.json"), "utf8")));
  } catch {
    return {};
  }
}

/** The program a hook runs, in the shell form ("command") or the exec form ("command" and "args"). */
const KEPT_HOOKS = /(?:^|[\s"'/\\])(rex|atuin|agent-guard)(?:\.exe)?(?=["'\s]|$)/;

/** The hook groups of ~/.claude/settings.json that run Rex, atuin or agent-guard, by event. */
function keptHooks(user: Json): Record<string, unknown[]> {
  const kept: Record<string, unknown[]> = {};
  let guarded = false;
  for (const [event, groups] of Object.entries(object(user.hooks))) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      const hooks: unknown = object(group).hooks;
      const names = (Array.isArray(hooks) ? hooks : []).map(
        (h) => KEPT_HOOKS.exec(String(object(h).command ?? ""))?.[1],
      );
      if (names.every((n) => n === undefined)) continue;
      (kept[event] ??= []).push(group);
      if (event === "PreToolUse" && names.includes("agent-guard")) guarded = true;
    }
  }
  if (!guarded) fail("~/.claude/settings.json has no agent-guard hook; run chezmoi apply.");
  return kept;
}

/**
 * The person's own ~/.claude/CLAUDE.md, with ~/.agents/AGENTS.md in place of the line that imports it on Windows.
 * Without user settings Claude Code reads that file only as a parent folder's, so not for a folder outside the home
 * directory, and asks in each project before it follows the import. It is excluded, and given in the prompt instead.
 */
function ownInstructions(): string {
  try {
    const text = readFileSync(join(homedir(), ".claude", "CLAUDE.md"), "utf8");
    return text
      .replace(/^@~\/\.agents\/AGENTS\.md\s*$/m, () => readFileSync(join(homedir(), ".agents", "AGENTS.md"), "utf8"))
      .trim();
  } catch {
    return "";
  }
}

/**
 * The MCP servers of the enabled plugins, which --strict-mcp-config leaves out, under the names Claude Code gives them,
 * so that their tools have the names the plugins' own hooks match (mcp__plugin_<plugin>_<server>__*).
 */
function serversOf(plugins: Json): Json {
  const servers: Json = {};
  for (const id of Object.keys(plugins).filter((name) => plugins[name] === true)) {
    try {
      for (const [name, server] of Object.entries(pluginServers(id))) {
        servers[`plugin_${id.split("@")[0]}_${name}`] = server;
      }
    } catch (e) {
      console.error(`claude-freehand: left out the MCP servers of ${id}: ${e instanceof Error ? e.message : e}`);
    }
  }
  return servers;
}

function gnuSed(): boolean {
  try {
    execFileSync("sed", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function systemPrompt(print: boolean, codeMode: string, contextMode: boolean): string {
  const now = new Date();
  const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
  const os = windows ? "Windows" : type();
  let about = `Today: ${today}. Platform: ${os} ${machine()}, ${availableParallelism()} cores.`;
  if (windows) about += " Bash is Git Bash: write paths with forward slashes (C:/Users/...).";
  if (type() === "Darwin" && gnuSed()) about += " GNU sed is on PATH (use sed -i, not sed -i '').";
  const parts = [readFileSync(join(lib, "prompt.md"), "utf8").trim(), about];
  if (contextMode) {
    parts.push(
      "context-mode is there too: ctx_execute runs a script over large data and returns only what it prints, and " +
        "ctx_search finds what was left out of a tool result cut for its size.",
    );
  }
  // Code Mode's REPL tool offers file(), edit() and write() even when --tools leaves out the tools behind them.
  if (["1", "true", "yes", "on"].includes(codeMode.toLowerCase())) {
    parts.push(
      `Code Mode: your code reaches Bash ($ or Bash()) and the Kagi, atuin${
        contextMode ? ", Linear and context-mode" : " and Linear"
      } ` + "tools only; file(), edit() and write() fail, so read and change files through Bash.",
    );
  }
  if (!print) {
    parts.push(
      "This is an interactive session with a person: your reply is shown to them, and their next message continues " +
        "the session.",
    );
  }
  const own = ownInstructions();
  if (own !== "") parts.push(`The person's own instructions, for every project (~/.claude/CLAUDE.md):\n\n${own}`);
  return parts.join("\n\n");
}

/** The flags to put before the ones given. */
function flags(given: readonly string[]): string[] {
  let print = false;
  let model = false;
  let mode = false;
  let resumed = false;
  for (const arg of given) {
    const name = arg.startsWith("--") ? arg.split("=", 1)[0] : arg;
    if (["-p", "--print"].includes(name)) print = true;
    if (name === "--model") model = true;
    if (["--permission-mode", "--dangerously-skip-permissions"].includes(name)) mode = true;
    if (["-c", "--continue", "-r", "--resume"].includes(name)) resumed = true;
    // Claude Code reads only the last --settings, so one of yours would drop the meter and the guard.
    if (["--settings", "--tools", "--setting-sources"].includes(name)) {
      fail(`it sets ${name} itself; run claude for a different one.`);
    }
  }

  const config = object(JSON.parse(readFileSync(join(lib, "config.json"), "utf8")));
  const user = userSettings();
  const codeMode = process.env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE || "1";
  const psModulePath = object(user.env).PSModulePath;
  // The exec form: no shell, so no quoting, and the same node on every platform.
  const run = (matcher: string, script: string, ...args: string[]) => ({
    matcher,
    hooks: [{ type: "command", command: process.execPath, args: ["--no-warnings", join(lib, script), ...args] }],
  });
  const hooks = keptHooks(user);
  (hooks.SessionStart ??= []).unshift(run("startup|clear|compact", "context.ts"));
  // A resumed session's transcript starts with its earlier runs; the meter counts from now.
  (hooks.PostToolUse ??= []).push(run("", "meter.ts", ...(resumed ? [String(Date.now())] : [])));

  const plugins = Object.fromEntries(
    Object.entries(object(user.enabledPlugins)).filter(
      ([name]) => Array.isArray(config.plugins) && config.plugins.includes(name),
    ),
  );
  const servers = serversOf(plugins);
  const settings: Json = {
    // Claude Code reads the Code Mode variable from the shell only in an interactive session, and from here in both.
    env: {
      CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: codeMode,
      CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1",
      ...(windows && typeof psModulePath === "string" ? { PSModulePath: psModulePath } : {}),
    },
    claudeMdExcludes: [join(homedir(), ".claude", "CLAUDE.md").replaceAll("\\", "/")],
    attribution: { commit: "", pr: "" },
    permissions: { allow: config.allow },
    enabledPlugins: plugins,
    // Claude Code reads AGENTS.md itself when the feature flag it last cached allows it; context.ts adds them instead.
    pluginConfigs: { "cc-plugin-agents-md@builtin": { options: { instructionFiles: "claude-md" } } },
    hooks,
    // The effort /effort saves, per model or for all; medium, the API default of Claude Opus, when none is saved.
    effortLevel: user.effortLevel ?? "medium",
    ...(user.modelSettings ? { modelSettings: user.modelSettings } : {}),
    ...(user.statusLine ? { statusLine: user.statusLine } : {}),
  };
  return [
    "--system-prompt",
    systemPrompt(print, codeMode, Object.keys(servers).includes("plugin_context-mode_context-mode")),
    "--tools",
    "Bash,REPL",
    "--setting-sources",
    "project,local",
    "--settings",
    JSON.stringify(settings),
    "--strict-mcp-config",
    "--mcp-config",
    JSON.stringify({ mcpServers: { ...object(config.mcpServers), ...servers } }),
    ...(model ? [] : ["--model", typeof user.model === "string" ? user.model : "opus"]),
    ...(mode ? [] : ["--permission-mode", "auto"]),
  ];
}

function onPath(name: string): string {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const path = join(dir, name);
    try {
      accessSync(path, constants.X_OK);
      if (dir !== "" && statSync(path).isFile()) return path;
    } catch {
      continue;
    }
  }
  return fail(`${name} is not on PATH.`);
}

/** Claude Code finds Git Bash next to the first git on PATH, which in a Git Bash shell is one with no bash beside it. */
function gitBash(): Record<string, string> {
  if (!windows || process.env.CLAUDE_CODE_GIT_BASH_PATH) return {};
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const bash = join(dir, "..", "bin", "bash.exe");
    if (existsSync(join(dir, "git.exe")) && existsSync(bash)) return { CLAUDE_CODE_GIT_BASH_PATH: bash };
  }
  return {};
}

const given = process.argv.slice(2);
if (given[0] === "--plan") {
  // ASCII only: Windows PowerShell decodes a program's output in the OEM code page.
  const plan = JSON.stringify({ flags: flags(given.slice(1)), env: gitBash() });
  process.stdout.write(plan.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
} else {
  const args = [...flags(given), ...given];
  if (!windows && process.execve) {
    const claude = onPath("claude");
    process.execve(claude, ["claude", ...args], process.env);
  }
  const child = spawn(onPath(windows ? "claude.exe" : "claude"), args, {
    stdio: "inherit",
    env: { ...process.env, ...gitBash() },
  });
  // Ctrl+C reaches claude from the terminal; this waits for what claude makes of it.
  process.on("SIGINT", () => {});
  child.on("error", (e) => fail(e.message));
  child.on("exit", (code) => process.exit(code ?? 1));
}
