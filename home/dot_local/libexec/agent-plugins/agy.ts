/**
 * i-have-adhd in Antigravity (agy), which can't load its Claude Code hook: agy's hooks have other events and answers.
 * Runs the copy Claude Code installed (plugins.ts).
 *
 * An agy SessionStart hook (~/.gemini/config/hooks.json): the event as JSON on stdin, the answer on stdout.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { object, pluginRoot, type Json } from "./plugins.ts";

const I_HAVE_ADHD = "i-have-adhd@i-have-adhd";

/** The ruleset i-have-adhd adds at the start of a session when ~/.claude/.i-have-adhd-always exists. */
function adhdRules(): string {
  const script = join(pluginRoot(I_HAVE_ADHD), "hooks", "always-on.mjs");
  const result = spawnSync(process.execPath, ["--no-warnings", script], {
    input: "",
    encoding: "utf8",
    timeout: 4000,
    windowsHide: true,
  });
  return result.status === 0 ? result.stdout.trim() : "";
}

let reply: Json = {};
try {
  const event = object(JSON.parse(readFileSync(0, "utf8")));
  const rules = event.hookEventName === "SessionStart" ? adhdRules() : "";
  if (rules !== "") reply = { injectSteps: [{ systemMessage: { systemMessage: rules } }] };
} catch {
  // A session starts without the ruleset when the plugin is missing.
}
process.stdout.write(JSON.stringify(reply));
