/**
 * The Claude Code plugins that other harnesses run too (agents.plugins in .chezmoidata/agents.yaml), from the copy
 * Claude Code installed and keeps up to date, so that every harness has the same version.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Json = Record<string, unknown>;

export const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
export const object = (v: unknown): Json => (isObject(v) ? v : {});

const readJson = (path: string): Json => object(JSON.parse(readFileSync(path, "utf8")));

/** The folder of a plugin (`<plugin>@<marketplace>`) installed at user scope; throws when there is none. */
export function pluginRoot(id: string): string {
  const installed = object(readJson(join(homedir(), ".claude", "plugins", "installed_plugins.json")).plugins)[id];
  const user = (Array.isArray(installed) ? installed : []).find((i) => object(i).scope === "user");
  const root = object(user).installPath;
  if (typeof root !== "string") throw new Error(`Claude Code has not installed ${id}`);
  return root;
}

/** A plugin's MCP servers by name, with its folder filled in. */
export function pluginServers(id: string): Json {
  const root = pluginRoot(id);
  const manifest = readJson(join(root, ".claude-plugin", "plugin.json"));
  return Object.fromEntries(
    Object.entries(object(manifest.mcpServers)).map(([name, server]) => {
      const { args, env, ...rest } = object(server);
      const filled = (Array.isArray(args) ? args : []).map((a) =>
        String(a).replaceAll("${CLAUDE_PLUGIN_ROOT}", () => root),
      );
      return [name, { ...rest, args: filled, env: { ...object(env), CLAUDE_PLUGIN_ROOT: root } }];
    }),
  );
}
