/**
 * Points file paths in markdown at the files the session actually worked on.
 *
 * The terminal opens a relative path against the session's working directory,
 * but agents work in linked worktrees (or a repo's subdirectory) away from it,
 * so `docs/stack.md` cited from a worktree opens nothing. linkWorkedPaths()
 * rewrites each relative path into a markdown link to the file it names,
 * keeping the text as written:
 *
 * 1. the newest file a tool touched whose path ends in it, even when the
 *    working directory has a file there too (a main checkout's stale copy);
 * 2. else nothing, when the path exists under the working directory;
 * 3. else the path under the newest directory a tool ran in (or up to three
 *    of that directory's parents, stopping at the home directory).
 *
 * Absolute and `~/` paths to files that exist are shortened for reading, to
 * the path from their repo or worktree root (else `~/…`), and link to the
 * full path. Placeholders and paths it can't place are left alone, as are
 * fenced code, links, autolinks and URLs, so the rewrite is idempotent.
 *
 * Used by the Claude Code mod (hooks/register.ts). It imports nothing:
 * callers pass the touched paths in and answer `exists`,
 * asynchronously (linkWorkedPaths) or synchronously (linkWorkedPathsSync).
 */

export interface WorkedPaths {
  /** Absolute files tools read or wrote, newest first. */
  files: readonly string[];
  /** Absolute directories tools ran in, newest first. */
  dirs: readonly string[];
}

export interface LinkContext<Exists> extends WorkedPaths {
  cwd: string;
  home?: string;
  exists: Exists;
}

// A path segment; never ends in a dot, so a sentence's full stop stays out.
const SEGMENT = String.raw`[\w.@+-]*[\w@+-]`;
// Two segments or more, or one after `./` or `../` (`./run.sh`).
const REL_PATH = String.raw`(?:\.{1,2}\/)+${SEGMENT}(?:\/${SEGMENT})*|${SEGMENT}(?:\/${SEGMENT})+`;
const ANY_PATH = String.raw`(?:~?\/)?(?:${REL_PATH})`;
const POSITION = String.raw`(?::\d+(?::\d+)?(?:-\d+)?)?`;
// Directories tried per path, newest first; each costs up to four lookups.
const MAX_DIRS = 12;
const FILE_NAME = /[\w@+-][\w.@+-]*\.[A-Za-z0-9]+$/;

const PROTECTED = [
  // Fenced code block, to its closing fence or the end of the text.
  String.raw`(?:^|(?<=\n))[ \t]*(\`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\1[ \t]*(?=\n|$)|$)`,
  // Inline code span with a matching backtick run.
  String.raw`(\`+)([^\`][\s\S]*?)\2`,
  // Markdown link or image, including reference-style `[text][ref]`.
  String.raw`!?\[[^\]\n]*\](?:\([^)\n]*\)|\[[^\]\n]*\])`,
  // Autolink.
  String.raw`<[a-z][a-z0-9+.-]*:[^>\s]*>`,
  // Bare URL.
  String.raw`\b[a-z][a-z0-9+.-]*:\/\/[^\s<>()\[\]]+`,
].join("|");

// Groups: 1 fence, 2 ticks, 3 code body, 4 bare path, 5 its position.
const TOKEN = new RegExp(`${PROTECTED}|(?<![\\w./~@-])(${ANY_PATH})(${POSITION})(?![\\w/])`, "g");
const CODE_PATH = new RegExp(`^(${ANY_PATH})(${POSITION})$`);
// Cheap pre-check: text with no file path needs no lookups.
export const MAYBE_PATH = /[\w.@+-]\/[\w.@+-]*\.[A-Za-z0-9]/;

const join = (dir: string, rel: string) => `${dir.replace(/\/+$/, "")}/${rel.replace(/^\.\//, "")}`;

function parents(dir: string, home?: string) {
  const out = [dir];
  for (let d = dir, i = 0; i < 3; i++) {
    const up = d.replace(/\/[^/]+\/?$/, "");
    if (!up || up === d || (home && !up.startsWith(home + "/"))) break;
    out.push((d = up));
  }
  return out;
}

interface Link {
  target: string;
  /** The path to show; absent to keep it as written. */
  label?: string;
}

type Steps = Generator<string, Link | undefined, boolean>;

/** An absolute file shown from its repo or worktree root, else from `~`. */
function* shorten(path: string, ctx: LinkContext<unknown>): Steps {
  if (!(yield path)) return undefined;
  for (let dir = path.replace(/\/[^/]+$/, ""); dir && dir !== ctx.home; dir = dir.replace(/\/[^/]+$/, "")) {
    if (yield `${dir}/.git`) return { target: path, label: path.slice(dir.length + 1) };
  }
  if (ctx.home && path.startsWith(ctx.home + "/")) return { target: path, label: "~" + path.slice(ctx.home.length) };
  return undefined;
}

/**
 * Where `path` lives: yields each path to look up and receives whether it
 * exists; returns the link, or undefined to leave `path` as written.
 */
function* locate(path: string, ctx: LinkContext<unknown>): Steps {
  if (path.split("/").includes("...") || !FILE_NAME.test(path)) return undefined;
  if (path.startsWith("~/")) return ctx.home ? yield* shorten(ctx.home + path.slice(1), ctx) : undefined;
  if (path.startsWith("/")) return yield* shorten(path, ctx);
  const target = yield* relative(path, ctx);
  return target ? { target } : undefined;
}

function* relative(rel: string, ctx: LinkContext<unknown>): Generator<string, string | undefined, boolean> {
  const tail = "/" + rel.replace(/^(\.\.?\/)+/, "");
  const file = ctx.files.find((f) => f.endsWith(tail));
  if (file) return file === join(ctx.cwd, rel) ? undefined : file;
  if (yield join(ctx.cwd, rel)) return undefined;
  for (const dir of ctx.dirs.slice(0, MAX_DIRS)) {
    for (const base of parents(dir, ctx.home)) {
      const candidate = join(base, rel);
      if (yield candidate) return candidate;
    }
  }
  return undefined;
}

interface Found {
  start: number;
  end: number;
  path: string;
  position: string;
  /** The code span's backticks, or "" for a bare path. */
  ticks: string;
}

function findPaths(text: string): Found[] {
  const found: Found[] = [];
  if (!MAYBE_PATH.test(text)) return found;
  for (const m of text.matchAll(TOKEN)) {
    const code = m[3] !== undefined ? CODE_PATH.exec(m[3].trim()) : null;
    const path = m[4] ?? code?.[1];
    const position = (m[4] !== undefined ? m[5] : code?.[2]) ?? "";
    if (path) found.push({ start: m.index, end: m.index + m[0].length, path, position, ticks: code ? m[2] : "" });
  }
  return found;
}

const fileUrl = (path: string) => "file://" + encodeURI(path).replace(/[?#]/g, encodeURIComponent);

function applyLinks(text: string, found: Found[], links: (Link | undefined)[]) {
  let out = "";
  let at = 0;
  found.forEach(({ start, end, position, ticks }, i) => {
    const link = links[i];
    if (!link) return;
    const shown = link.label === undefined ? text.slice(start, end) : ticks + link.label + position + ticks;
    out += text.slice(at, start) + `[${shown}](${fileUrl(link.target)})`;
    at = end;
  });
  return out + text.slice(at);
}

export async function linkWorkedPaths(
  text: string,
  ctx: LinkContext<(path: string) => Promise<boolean>>,
): Promise<string> {
  const found = findPaths(text);
  if (!found.length) return text;
  const seen = new Map<string, Promise<boolean>>();
  const exists = (p: string) => seen.get(p) ?? (seen.set(p, ctx.exists(p)), seen.get(p)!);
  const links = await Promise.all(
    found.map(async ({ path }) => {
      const steps = locate(path, ctx);
      for (let step = steps.next(); ; step = steps.next(await exists(step.value as string))) {
        if (step.done) return step.value;
      }
    }),
  );
  return applyLinks(text, found, links);
}

export function linkWorkedPathsSync(text: string, ctx: LinkContext<(path: string) => boolean>): string {
  const found = findPaths(text);
  if (!found.length) return text;
  const seen = new Map<string, boolean>();
  const exists = (p: string) => seen.get(p) ?? (seen.set(p, ctx.exists(p)), seen.get(p)!);
  const links = found.map(({ path }) => {
    const steps = locate(path, ctx);
    for (let step = steps.next(); ; step = steps.next(exists(step.value as string))) {
      if (step.done) return step.value;
    }
  });
  return applyLinks(text, found, links);
}

// Tool arguments naming a file (Claude's file_path, Pi's path) or a search root.
const PATH_KEYS = ["file_path", "notebook_path", "path", "Path"];
const COMMAND_KEYS = ["command", "CommandLine"];
const DIR_FLAGS = /(?:^|[\s;&|(])(?:cd|pushd)\s+(\S+)|\s(?:-C|-S|--cwd|--directory|--source)[\s=]+(\S+)/g;

const unquote = (s: string) => s.replace(/^(['"])(.*)\1$/, "$2");

/**
 * Absolute files and directories in tool calls' arguments, newest first (the
 * calls are given oldest first): file arguments, and `cd DIR` / `-C DIR` style
 * directories in commands. A `path` may be a file or a search root, so it
 * counts as both. Relative arguments resolve against `cwd` when given.
 */
export function workedPaths(
  calls: readonly Record<string, unknown>[],
  options: { home?: string; cwd?: string } = {},
): WorkedPaths {
  const files: string[] = [];
  const dirs: string[] = [];
  const absolute = (p: string) => {
    p = unquote(p);
    if (options.home && p.startsWith("~/")) p = options.home + p.slice(1);
    else if (options.cwd && !p.startsWith("/") && !p.startsWith("~")) p = join(options.cwd, p);
    return p.startsWith("/") ? p.replace(/\/+$/, "") || "/" : undefined;
  };
  const add = (list: string[], p: string | undefined) => {
    if (p && !list.includes(p)) list.push(p);
  };
  for (const args of [...calls].reverse()) {
    for (const key of PATH_KEYS) {
      if (typeof args[key] !== "string") continue;
      const p = absolute(args[key] as string);
      add(files, p);
      if (key === "path" || key === "Path") add(dirs, p);
    }
    for (const key of COMMAND_KEYS) {
      if (typeof args[key] !== "string") continue;
      for (const m of (args[key] as string).matchAll(DIR_FLAGS)) add(dirs, absolute(m[1] ?? m[2]));
    }
  }
  return { files, dirs };
}
