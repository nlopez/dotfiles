/**
 * SessionStart hook for claude-freehand: add what Freehand's first message carries, as context at the start of the
 * session and again after /clear or compaction. That is each AGENTS.md from the repository root down to the cwd,
 * where the directory has no CLAUDE.md that Claude Code loads itself, and one line per skill with its name,
 * description and SKILL.md path, so the model reads a skill's file when a task matches. Nothing is added for what is
 * not there.
 *
 * Skills are read from ~/.agents/skills and ~/.claude/skills, then from .agents/skills and .claude/skills of the
 * repository root and the cwd. A later directory replaces an earlier skill of the same name, and a skill with
 * `disable-model-invocation: true` is left out.
 *
 * A repository's AGENTS.md and skills are added only in a folder you trust. Claude Code runs this hook after its
 * trust dialog, so the session in which you accept it gets them. It keys trust on the main checkout of a repository,
 * or on the cwd or a parent of it outside one, and keeps home-directory trust for the session only, out of reach here
 * (https://code.claude.com/docs/en/permissions#project-allow-rules-and-workspace-trust).
 *
 * Adapted from https://github.com/microsoft/FreeHand (src/freehand/session.py, MIT).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** The path with forward slashes: Bash on Windows (Git Bash) reads a backslash as an escape, and Claude Code keys
 * trust this way. */
const slashes = (path: string): string => (process.platform === "win32" ? path.replaceAll("\\", "/") : path);

const get = (o: unknown, k: string): unknown => (typeof o === "object" && o !== null ? Reflect.get(o, k) : undefined);

function git(cwd: string, ...args: string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
  } catch {
    return undefined;
  }
}

/** Whether Claude Code's ~/.claude.json records trust for this folder, keyed as Claude Code keys it. */
function trusted(cwd: string): boolean {
  let projects: unknown;
  try {
    projects = get(JSON.parse(readFileSync(join(homedir(), ".claude.json"), "utf8")), "projects");
  } catch {
    return false;
  }
  const common = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
  const keys: string[] = [];
  if (common === undefined) {
    for (let dir = cwd; ; dir = dirname(dir)) {
      keys.push(dir);
      if (dir === dirname(dir)) break;
    }
  } else {
    keys.push(realpathSync(dirname(common)));
  }
  // Windows paths differ in case only, such as in the drive letter.
  const same = (path: string) => (process.platform === "win32" ? slashes(path).toLowerCase() : path);
  const wanted = new Set(keys.map(same));
  return Object.entries(projects ?? {}).some(
    ([path, project]) => wanted.has(same(path)) && get(project, "hasTrustDialogAccepted") === true,
  );
}

/** The `key: value` lines between the two `---` lines that open a SKILL.md; a value may be quoted, or run over
 * indented lines after `>` or `|`. Nothing else of YAML is read: a skill needs its name and description only. */
function frontMatter(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return out;
  let key: string | undefined;
  for (const line of lines.slice(1)) {
    if (line.trim() === "---") break;
    if (key !== undefined && (line.startsWith(" ") || line.startsWith("\t"))) {
      out.set(key, `${out.get(key) ?? ""} ${line.trim()}`.trim());
      continue;
    }
    const at = line.indexOf(":");
    const name = at < 0 ? "" : line.slice(0, at).trim();
    if (name === "" || name.startsWith("#")) continue;
    key = name;
    const value = line.slice(at + 1).trim();
    out.set(key, [">", "|", ">-", "|-"].includes(value) ? "" : value.replace(/^["']+|["']+$/g, ""));
  }
  return out;
}

function skills(projectDirs: readonly string[]): string[] {
  const dirs = [join(homedir(), ".agents", "skills"), join(homedir(), ".claude", "skills")];
  for (const base of new Set(projectDirs)) {
    dirs.push(join(base, ".agents", "skills"), join(base, ".claude", "skills"));
  }
  const found = new Map<string, string>();
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir).sort()) {
      const path = join(dir, entry, "SKILL.md");
      let text: string;
      try {
        if (entry.startsWith(".") || !statSync(path).isFile()) continue;
        text = readFileSync(path, "utf8").slice(0, 8000);
      } catch {
        continue;
      }
      const meta = frontMatter(text);
      const name = meta.get("name") || entry;
      if (["true", "yes", "1"].includes((meta.get("disable-model-invocation") ?? "").trim().toLowerCase())) {
        found.delete(name);
        continue;
      }
      const description = (meta.get("description") ?? "").split(/\s+/).join(" ").trim().slice(0, 500);
      found.set(name, `- ${name}: ${description} (${slashes(path)})`);
    }
  }
  return [...found.values()];
}

function context(cwd: string): string {
  const parts: string[] = [];
  const project: string[] = [];
  if (trusted(cwd)) {
    const top = git(cwd, "rev-parse", "--show-toplevel");
    const root = top === undefined ? cwd : realpathSync(top);
    const chain: string[] = [];
    for (let dir = cwd; ; dir = dirname(dir)) {
      chain.unshift(dir);
      if (dir === root || dir === dirname(dir)) break;
    }
    for (const dir of chain) {
      const file = join(dir, "AGENTS.md");
      if (existsSync(file) && !existsSync(join(dir, "CLAUDE.md"))) {
        parts.push(`Instructions from ${slashes(file)}:\n\n${readFileSync(file, "utf8").trim()}`);
      }
    }
    project.push(root, cwd);
  }
  const rows = skills(project);
  if (rows.length > 0) {
    parts.push(
      "<skills>\nInstructions the person keeps for particular kinds of task, one file each. Read a file when your " +
        `task matches its description.\n${rows.join("\n")}\n</skills>`,
    );
  }
  return parts.join("\n\n");
}

const hookInput: unknown = JSON.parse(readFileSync(0, "utf8"));
const cwd = realpathSync(String(get(hookInput, "cwd") ?? process.cwd()));
const text = context(cwd);
if (text !== "") {
  process.stdout.write(
    JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } }),
  );
}
