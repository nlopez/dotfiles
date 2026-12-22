/**
 * i-have-adhd and context-mode in Antigravity (agy), which can't load their Claude Code hooks: its hooks have other
 * events, tool names and answers. Runs the copy Claude Code installed (plugins.ts).
 *
 *   agy.ts server   context-mode's MCP server (~/.gemini/config/mcp_config.json)
 *   agy.ts hook     an agy hook (~/.gemini/config/hooks.json): the event as JSON on stdin, the answer on stdout
 *
 * context-mode has no agy adapter (mksglu/context-mode#1610), so it takes agy for Gemini CLI. agy gives a PostToolUse
 * hook no tool output, so context-mode can't shorten a large one after the fact; it still refuses a read or command
 * known to be large, and its ctx_* tools work.
 *
 * A hook that fails lets the call through: neither plugin is a guard.
 */
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { object, pluginRoot, type Json } from "./plugins.ts";

const CONTEXT_MODE = "context-mode@context-mode";
const I_HAVE_ADHD = "i-have-adhd@i-have-adhd";

/** agy's events and tools, by the names Gemini CLI gives them. */
const EVENTS: Readonly<Record<string, string>> = {
  SessionStart: "SessionStart",
  PreInvocation: "BeforeAgent",
  PreToolUse: "BeforeTool",
  PostToolUse: "AfterTool",
};
const TOOLS: Readonly<Record<string, string>> = {
  run_command: "run_shell_command",
  view_file: "read_file",
  read_url_content: "web_fetch",
};

function run(script: string, args: readonly string[], input: string): string {
  const result = spawnSync(process.execPath, ["--no-warnings", script, ...args], {
    input,
    encoding: "utf8",
    timeout: 4000,
    windowsHide: true,
  });
  return result.status === 0 ? result.stdout.trim() : "";
}

/** The ruleset i-have-adhd adds at the start of a session when ~/.claude/.i-have-adhd-always exists. */
function adhdRules(): string {
  try {
    return run(join(pluginRoot(I_HAVE_ADHD), "hooks", "always-on.mjs"), [], "");
  } catch {
    return "";
  }
}

function geminiInput(tool: string, args: Json): Json {
  const start = typeof args.StartLine === "number" ? args.StartLine : undefined;
  const end = typeof args.EndLine === "number" ? args.EndLine : undefined;
  const mapped: Json = {
    command: args.CommandLine,
    file_path: args.Path ?? args.AbsolutePath,
    offset: start,
    limit: end === undefined ? undefined : end - (start ?? 1) + 1,
    pattern: args.Query ?? args.Pattern,
    url: args.Url,
  };
  return { ...args, ...Object.fromEntries(Object.entries(mapped).filter(([, v]) => v !== undefined)) };
}

function contextMode(event: Json, name: string): Json {
  const call = object(event.toolCall);
  const tool = String(call.name ?? "");
  const payload: Json = {
    hook_event_name: EVENTS[name],
    session_id: event.conversationId ?? "",
    cwd: event.cwd ?? (Array.isArray(event.workspacePaths) ? event.workspacePaths[0] : undefined) ?? process.cwd(),
  };
  if (name === "SessionStart") payload.source = "startup";
  if (name === "PreInvocation") payload.prompt = event.lastUserInput ?? "";
  if (name === "PreToolUse" || name === "PostToolUse") {
    payload.tool_name = TOOLS[tool] ?? tool;
    payload.tool_input = geminiInput(tool, object(call.args));
  }
  if (name === "PostToolUse") payload.tool_response = event.error ? { error: event.error } : "";
  try {
    const answer = run(join(pluginRoot(CONTEXT_MODE), "hook.mjs"), ["--agent", "gemini"], JSON.stringify(payload));
    return answer === "" ? {} : object(JSON.parse(answer));
  } catch {
    return {};
  }
}

/** agy calls an MCP tool by its server's name and its own, not by the one name Gemini CLI gives it. */
const plainNames = (text: unknown): string => String(text ?? "").replace(/\bmcp_context-mode_(ctx_\w+)/g, "$1");

function answer(event: Json): Json {
  const name = String(event.hookEventName ?? "");
  if (!(name in EVENTS)) return {};
  // PreInvocation comes before each model call; the first of a turn follows the person's message.
  if (name === "PreInvocation" && Number(event.invocationNum ?? 0) !== 0) return {};
  const reply = contextMode(event, name);
  if (name === "PreToolUse") {
    return reply.decision === "deny" ? { decision: "deny", reason: plainNames(reply.reason) } : { decision: "allow" };
  }
  if (name === "PostToolUse") return {};
  const texts = [
    name === "SessionStart" ? adhdRules() : "",
    plainNames(object(reply.hookSpecificOutput).additionalContext),
  ].filter((text) => text !== "");
  return texts.length === 0 ? {} : { injectSteps: texts.map((text) => ({ systemMessage: { systemMessage: text } })) };
}

if (process.argv[2] === "server") {
  const server = join(pluginRoot(CONTEXT_MODE), "server.mjs");
  const args = [server, "--agent", "gemini"];
  if (process.platform !== "win32" && process.execve) process.execve(process.execPath, ["node", ...args], process.env);
  // Closing this process's stdin closes the server's, which ends it.
  const child = spawn(process.execPath, args, { stdio: "inherit", windowsHide: true });
  child.on("exit", (code) => process.exit(code ?? 1));
} else {
  let reply: Json = {};
  try {
    reply = answer(object(JSON.parse(readFileSync(0, "utf8"))));
  } catch {
    reply = {};
  }
  process.stdout.write(JSON.stringify(reply));
}
