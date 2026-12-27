/**
 * Single statusbar implementation shared by Pi, Claude Code, and Antigravity:
 *   <host> | <repo>[/<subpath>][·<wt>] <branch>[*] | <model>[ · <effort>][ · <mode>]
 *     | ctx <pct>% | <5h/7d quota or $cost>[ | <PRs or statuses>]
 *
 * Above it, in Claude Code and Antigravity: a badge for where the agent's work stands, once it has said so.
 *
 * In a jj workspace the location is <repo>[/<subpath>] <workspace>[ <state>], followed by
 * a segment for the repo's other workspaces: ws <workspace>[ <state>] · ...
 * State: ↑<n> = n changes not on a remote, ✓ = all changes pushed, none = no changes over trunk.
 *
 * - Pi loads this file in-process as an extension (`export default`).
 * - Claude Code and Antigravity run it directly (`node ~/.pi/agent/extensions/statusline.ts`),
 *   piping their session JSON on stdin and rendering stdout below the prompt box.
 */

import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const DIM = "2";
const GREEN = "32";
const YELLOW = "33";
const BLUE = "34";
const MAGENTA = "35";
const CYAN = "36";
const PCT_GREEN = "38;2;76;175;80";
const PCT_YELLOW = "38;2;230;180;30";
const PCT_RED = "38;2;220;60;60";

const ANSI_TOKEN_RE = /\x1b\[[0-9;]*[ -/]*[@-~]|\x1b\].*?(?:\x07|\x1b\\)/g;
const VENDOR_RE = /^[A-Za-z0-9 ._-]+:\s+/;
const CTX_SUFFIX_RE = /\s*(?:\(\d+[kKmM]\s+context\)|\[\d+[kKmM]\])$/;
const EFFORT_SUFFIX_RE = /\s*\((minimal|low|medium|high|xhigh|max)\)$/i;
const BRAND_PREFIX_RE = /^(?:Claude|Google)\s+/i;

export function c(code: string, text: string): string {
  return `\x1b[${code}m${text}\x1b[0m`;
}

export function pctColor(pct: number, text: string): string {
  const color = pct >= 90 ? PCT_RED : pct >= 70 ? PCT_YELLOW : PCT_GREEN;
  return c(color, text);
}

function isNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function asRecord(v: unknown): Record<string, any> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {};
}

export function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function fmtDuration(secs: number): string {
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (d > 0) return `${d}d${h}h`;
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}m`;
  return m > 0 ? `${m}m` : "<1m";
}

function charWidth(cp: number): number {
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if ((cp >= 0x0300 && cp <= 0x036f) || (cp >= 0x1ab0 && cp <= 0x1aff) || (cp >= 0x20d0 && cp <= 0x20ff)) return 0;
  if (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
  ) {
    return 2;
  }
  return 1;
}

export function visibleWidth(text: string): number {
  const plain = text.replace(ANSI_TOKEN_RE, "");
  let w = 0;
  for (const ch of plain) w += charWidth(ch.codePointAt(0) ?? 0);
  return w;
}

export function truncateAnsi(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (visibleWidth(text) <= maxWidth) return text;
  if (maxWidth === 1) return c(DIM, "…");

  const limit = maxWidth - 1;
  let out = "";
  let w = 0;
  let lastIndex = 0;
  ANSI_TOKEN_RE.lastIndex = 0;

  const appendPlain = (chunk: string): boolean => {
    for (const ch of chunk) {
      const cw = charWidth(ch.codePointAt(0) ?? 0);
      if (w + cw > limit) return false;
      out += ch;
      w += cw;
    }
    return true;
  };

  let match: RegExpExecArray | null;
  while ((match = ANSI_TOKEN_RE.exec(text)) !== null) {
    if (!appendPlain(text.slice(lastIndex, match.index))) {
      return `${out}\x1b[0m${c(DIM, "…")}`;
    }
    out += match[0];
    lastIndex = ANSI_TOKEN_RE.lastIndex;
  }
  appendPlain(text.slice(lastIndex));
  return `${out}\x1b[0m${c(DIM, "…")}`;
}

export function packLines(segments: string[], maxWidth: number, truncate = true): string[] {
  if (segments.length === 0) return [];
  const sepStr = c(DIM, " | ");
  if (maxWidth <= 0) return truncate ? [] : [segments.join(sepStr)];

  const lines: string[] = [];
  let cur = segments[0];
  let curW = visibleWidth(cur);

  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i];
    const segW = visibleWidth(seg);
    if (curW + 3 + segW <= maxWidth) {
      cur = `${cur}${sepStr}${seg}`;
      curW += 3 + segW;
    } else {
      lines.push(truncate ? truncateAnsi(cur, maxWidth) : cur);
      cur = seg;
      curW = segW;
    }
  }
  lines.push(truncate ? truncateAnsi(cur, maxWidth) : cur);
  return lines;
}

function firstLine(path: string): string {
  try {
    const raw = readFileSync(path, "utf8");
    const nl = raw.indexOf("\n");
    return (nl === -1 ? raw : raw.slice(0, nl)).trim();
  } catch {
    return "";
  }
}

function existingRealpath(path: string): string | null {
  let d = resolve(path);
  while (!existsSync(d)) {
    const parent = dirname(d);
    if (parent === d) return null;
    d = parent;
  }
  try {
    const st = statSync(d);
    return realpathSync(st.isDirectory() ? d : dirname(d));
  } catch {
    return null;
  }
}

function gitOutSync(cwd: string, args: string[]): string {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

type GitResolved = {
  toplevel: string;
  gitDir: string;
  common: string;
  isWorktree: boolean;
};

export function resolveGit(cwd: string): GitResolved | null {
  let d = existingRealpath(cwd);
  let subFallback: GitResolved | null = null;
  while (d !== null) {
    const dotgit = join(d, ".git");
    try {
      const st = statSync(dotgit);
      if (st.isDirectory()) {
        const realGit = realpathSync(dotgit);
        return { toplevel: d, gitDir: realGit, common: realGit, isWorktree: false };
      }
      if (st.isFile()) {
        const first = firstLine(dotgit);
        if (first.startsWith("gitdir:")) {
          const raw = first.slice("gitdir:".length).trim();
          const target = isAbsolute(raw) ? raw : join(d, raw);
          const gitDir = realpathSync(target);
          if (basename(dirname(gitDir)) === "worktrees") {
            const rel = firstLine(join(gitDir, "commondir"));
            const common = rel
              ? realpathSync(isAbsolute(rel) ? rel : join(gitDir, rel))
              : realpathSync(dirname(dirname(gitDir)));
            return { toplevel: d, gitDir, common, isWorktree: true };
          }
          if (!subFallback) subFallback = { toplevel: d, gitDir, common: gitDir, isWorktree: false };
        }
      }
    } catch {
      // Keep walking up.
    }
    const parent = dirname(d);
    d = parent === d ? null : parent;
  }
  return subFallback;
}

function readHeadBranch(cwd: string, gitDir: string, fallbackBranch: string | null | undefined): string {
  const head = firstLine(join(gitDir, "HEAD"));
  if (!head) return fallbackBranch ?? "";
  const prefix = "ref: refs/heads/";
  if (head.startsWith(prefix)) {
    const b = head.slice(prefix.length);
    if (b !== ".invalid") return b;
    return fallbackBranch !== undefined ? fallbackBranch ?? "" : gitOutSync(cwd, ["branch", "--show-current"]);
  }
  return head.slice(0, 7);
}

export type JjWorkspace = {
  name: string;
  current: boolean;
  /** Non-empty changes over trunk that no remote bookmark contains, unsnapshotted edits included. */
  unpushed: number;
  /** Has changes over trunk and all of them are on a remote. */
  pushed: boolean;
};

const JJ_LIST_TEMPLATE =
  'name ++ "\\t" ++ target.commit_id() ++ "\\t" ++ target.parents().map(|p| p.commit_id()).join(",") ++ "\\t" ++ root ++ "\\n"';
const JJ_LOG_TEMPLATE =
  'commit_id ++ "\\t" ++ parents.map(|p| p.commit_id()).join(",") ++ "\\t" ++ if(empty, "1", "0") ++ "\\t" ++ if(self.contained_in("::remote_bookmarks()"), "1", "0") ++ "\\n"';

/** Resolves stdout, or null when the command fails. */
function run(cmd: string, args: string[]): Promise<string | null> {
  return new Promise((done) => {
    execFile(cmd, args, { encoding: "utf8", timeout: 1500, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) =>
      done(err ? null : stdout),
    );
  });
}

/** The nearest checkout root at or above cwd, when it is a jj workspace. */
function findJjRoot(cwd: string): string | null {
  let d = existingRealpath(cwd);
  while (d !== null) {
    if (existsSync(join(d, ".jj"))) return d;
    if (existsSync(join(d, ".git"))) return null;
    const parent = dirname(d);
    d = parent === d ? null : parent;
  }
  return null;
}

/**
 * Whether root's files differ from its working-copy commit. jj keeps git's HEAD at a parent of
 * that commit; when git has since moved HEAD (a fast-forward of the main checkout), the commit
 * is out of date and the files are compared with HEAD.
 */
async function hasUnsnapshottedEdits(root: string, commit: string, parents: string[]): Promise<boolean> {
  if (!existsSync(join(root, ".git"))) return false;
  const git = ["-C", root, "--no-optional-locks"];
  const head = (await run("git", [...git, "rev-parse", "HEAD"]))?.trim();
  const base = head && !parents.includes(head) ? head : commit;
  const [changed, untracked] = await Promise.all([
    run("git", [...git, "diff", "--name-only", base, "--"]),
    run("git", [...git, "ls-files", "--others", "--exclude-standard"]),
  ]);
  return Boolean(changed || untracked);
}

/**
 * Every workspace of cwd's jj repo, or null outside one. Reads with --ignore-working-copy:
 * rendering a statusline must not snapshot files or record jj operations.
 */
export async function loadJjWorkspaces(cwd: string): Promise<JjWorkspace[] | null> {
  const root = findJjRoot(cwd);
  if (!root) return null;
  const jj = ["-R", root, "--ignore-working-copy", "--no-pager", "--color=never"];
  const [list, log] = await Promise.all([
    run("jj", [...jj, "workspace", "list", "-T", JJ_LIST_TEMPLATE]),
    run("jj", [...jj, "log", "--no-graph", "-r", "trunk()..working_copies()", "-T", JJ_LOG_TEMPLATE]),
  ]);
  if (list === null || log === null) return null;

  const commits = new Map<string, { parents: string[]; empty: boolean; pushed: boolean }>();
  for (const line of log.split("\n").filter(Boolean)) {
    const [id, parents, empty, pushed] = line.split("\t");
    commits.set(id, { parents: parents.split(","), empty: empty === "1", pushed: pushed === "1" });
  }

  return Promise.all(
    list
      .split("\n")
      .filter(Boolean)
      .map(async (line) => {
        const [name, target, parents, wsRoot] = line.split("\t");
        let unpushed = 0;
        let onRemote = 0;
        const seen = new Set<string>();
        const queue = [target];
        for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
          const commit = commits.get(id);
          if (!commit || seen.has(id)) continue;
          seen.add(id);
          queue.push(...commit.parents);
          if (commit.empty) continue;
          if (commit.pushed) onRemote++;
          else unpushed++;
        }
        const wc = commits.get(target);
        const counted = wc !== undefined && !wc.empty && !wc.pushed;
        if (!counted && (await hasUnsnapshottedEdits(wsRoot, target, parents.split(",")))) unpushed++;
        return { name, current: wsRoot === root, unpushed, pushed: unpushed === 0 && onRemote > 0 };
      }),
  );
}

function jjWorkspaceText(ws: JjWorkspace, repo: string, nameColor: string): string {
  let name = ws.name;
  for (const prefix of [repo + "-ws-agent-", repo + "-"]) {
    if (name.startsWith(prefix) && name.length > prefix.length) {
      name = name.slice(prefix.length);
      break;
    }
  }
  const state = ws.unpushed > 0 ? c(YELLOW, " ↑" + ws.unpushed) : ws.pushed ? c(GREEN, " ✓") : "";
  return c(nameColor, name) + state;
}

/** The location and other-workspaces segments for a jj repo. */
export function jjSegments(cwd: string, workspaces: JjWorkspace[]): string[] {
  const root = findJjRoot(cwd);
  if (!root) return [];
  // A secondary workspace's .jj/repo is a file holding the path to the main one's.
  let main = root;
  const repoLink = join(root, ".jj", "repo");
  try {
    if (statSync(repoLink).isFile()) main = dirname(dirname(resolve(join(root, ".jj"), firstLine(repoLink))));
  } catch {}
  const repo = basename(main);
  const rel = relative(root, existingRealpath(cwd) ?? root).replaceAll("\\", "/");
  const label = rel ? repo + "/" + rel : repo;
  const current = workspaces.find((w) => w.current);
  // An idle default workspace is the main checkout, which every repo has.
  const others = workspaces.filter((w) => !w.current && (w.name !== "default" || w.unpushed > 0 || w.pushed));
  const segments = [current ? label + " " + jjWorkspaceText(current, repo, GREEN) : label];
  if (others.length > 0) {
    segments.push(c(DIM, "ws ") + others.map((w) => jjWorkspaceText(w, repo, BLUE)).join(c(DIM, " · ")));
  }
  return segments;
}

export function hostSegment(): string {
  return c(MAGENTA, hostname().split(".")[0]);
}

export function locationInfo(
  cwd: string,
  dirty: boolean | undefined,
  fallbackBranch?: string | null,
  ws?: Record<string, any>,
): { text: string; common: string; branch: string } {
  const resolved = resolveGit(cwd);
  if (!resolved) {
    const realCwd = existingRealpath(cwd) ?? resolve(cwd);
    let realHome = homedir();
    try {
      realHome = realpathSync(realHome);
    } catch {}
    const name = realCwd === realHome ? "~" : basename(cwd.replace(/[\\/]+$/, "")) || "/";
    return { text: name, common: "", branch: "" };
  }

  const { toplevel, gitDir, common, isWorktree } = resolved;
  const branch = readHeadBranch(cwd, gitDir, fallbackBranch);
  const isDirty =
    dirty !== undefined
      ? dirty
      : Boolean(branch && gitOutSync(cwd, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=no"]));
  const mark = branch && isDirty ? "*" : "";
  const realCwd = existingRealpath(cwd) ?? toplevel;
  const rel = realCwd.startsWith(toplevel + sep) ? relative(toplevel, realCwd).replaceAll("\\", "/") : "";

  if (!isWorktree) {
    const repo = basename(toplevel) || "/";
    const label = rel ? `${repo}/${rel}` : repo;
    return { text: branch ? `${label} ${c(GREEN, branch + mark)}` : label, common, branch };
  }

  const wsRepo = asRecord(ws?.repo);
  const commonBase = basename(common);
  const defaultRepo = commonBase === ".git" || commonBase === ".bare" ? basename(dirname(common)) : commonBase;
  const repo = (typeof wsRepo.name === "string" && wsRepo.name) || defaultRepo;
  let label = rel ? `${repo}/${rel}` : repo;

  const wt = (typeof ws?.git_worktree === "string" && ws.git_worktree) || basename(toplevel);
  const bClean = branch.startsWith("worktree-") ? branch.slice("worktree-".length) : branch;
  const wtS = slug(wt);
  const brS = slug(bClean);
  const repoS = slug(repo);
  const folded = Boolean(branch) && (wtS === brS || wtS === `${repoS}-${brS}` || brS.endsWith(`-${wtS}`));
  if (!folded && wt) label += c(DIM, `·${wt}`);
  const shown = folded ? bClean : branch;
  return { text: shown ? `${label} ${c(GREEN, shown + mark)}` : label, common, branch };
}

export function cleanModelName(raw: string): { name: string; parsedEffort?: string } {
  let s = raw.trim().replace(VENDOR_RE, "").replace(CTX_SUFFIX_RE, "");
  let parsedEffort: string | undefined;
  const m = EFFORT_SUFFIX_RE.exec(s);
  if (m) {
    parsedEffort = m[1].toLowerCase();
    s = s.slice(0, m.index);
  }
  s = s.replace(BRAND_PREFIX_RE, "").trim();
  return { name: s, parsedEffort };
}

export function formatModelSegment(opts: {
  rawName: string;
  effort?: string;
  thinkingEnabled?: boolean;
  cycleMode?: string;
}): string {
  const { name, parsedEffort } = cleanModelName(opts.rawName);
  const effort = opts.effort || parsedEffort || (opts.thinkingEnabled === false ? "off" : undefined);
  const items = [c(CYAN, name || "?")];
  if (effort) items.push(c(BLUE, effort.toLowerCase()));
  const mode = opts.cycleMode?.trim().toLowerCase();
  if (mode && mode !== "default") {
    const modeColor = mode === "plan" ? MAGENTA : mode === "auto" ? GREEN : BLUE;
    items.push(c(modeColor, mode));
  }
  return items.join(c(DIM, " · "));
}

export function formatCtxSegment(pct: number | null | undefined, showUnknown = false): string {
  if (isNumber(pct)) {
    const clamped = Math.max(0, Math.min(100, pct));
    return `${c(DIM, "ctx ")}${pctColor(clamped, `${Math.round(clamped)}%`)}`;
  }
  return showUnknown ? c(DIM, "ctx ?") : "";
}

export type SessionUsageSummary = {
  totalCost: number;
  providers: Set<string>;
};

export function summarizeSessionUsage(entries: readonly Record<string, any>[]): SessionUsageSummary {
  let totalCost = 0;
  const providers = new Set<string>();
  for (const entry of entries) {
    let usage: any;
    if (entry.type === "usage") {
      usage = entry.usage;
    } else if (
      entry.type === "message" &&
      (entry.message?.role === "assistant" || entry.message?.role === "toolResult")
    ) {
      usage = entry.message.usage;
      if (entry.message?.role === "assistant" && typeof entry.message.provider === "string") {
        providers.add(entry.message.provider);
      }
    } else if (entry.type === "branch_summary" || entry.type === "compaction") {
      usage = entry.usage;
    }
    if (!usage) continue;
    if (isNumber(usage.cost?.total)) totalCost += usage.cost.total;
  }
  return { totalCost, providers };
}

/** Matches Claude Code's statusLine.refreshInterval in dot_claude/modify_settings.json.tmpl. */
const IDLE_REFRESH_MS = 10_000;

function resetSeconds(entry: Record<string, any>): number | null {
  if (isNumber(entry.reset_in_seconds)) return Math.max(0, Math.trunc(entry.reset_in_seconds));
  if (typeof entry.reset_time === "string" && entry.reset_time) {
    const ms = Date.parse(entry.reset_time);
    if (Number.isFinite(ms)) return Math.max(0, Math.trunc((ms - Date.now()) / 1000));
  }
  return null;
}

function bucketLabel(bucketId: string, stripGemini: boolean): string {
  let name = bucketId.toLowerCase().replaceAll("_", "-");
  if (stripGemini && name.startsWith("gemini-")) name = name.slice("gemini-".length);
  const tokens = name
    .split("-")
    .filter(Boolean)
    .map((tok) => (tok === "weekly" ? "7d" : tok === "daily" ? "1d" : tok));
  return tokens.join(" ") || bucketId;
}

function bucketSortKey(bidRaw: string): [number, number, string] {
  const bid = bidRaw.toLowerCase().replaceAll("_", "-");
  const group = bid.startsWith("gemini")
    ? 0
    : bid.startsWith("3p") || bid.startsWith("claude") || bid.startsWith("gpt")
      ? 1
      : 2;
  const win =
    bid.includes("5h") || bid.includes("hour")
      ? 0
      : bid.includes("daily") || bid.includes("1d") || bid.includes("24h")
        ? 1
        : bid.includes("weekly") || bid.includes("7d")
          ? 2
          : 3;
  return [group, win, bid];
}

function cmpBucket(a: [string, Record<string, any>], b: [string, Record<string, any>]): number {
  const ka = bucketSortKey(a[0]);
  const kb = bucketSortKey(b[0]);
  return ka[0] - kb[0] || ka[1] - kb[1] || ka[2].localeCompare(kb[2]);
}

const GOOGLE_ULTRA_QUOTA_URL = "https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota";
const GOOGLE_QUOTA_TTL_MS = 60_000;
const GOOGLE_QUOTA_TURN_COOLDOWN_MS = 10_000;

export function formatGoogleUltraQuota(data: unknown, now = Date.now()): string {
  const rec = asRecord(data);
  if (!isNumber(rec.remainingPercentage)) return "";
  const remaining = Math.max(0, Math.min(100, rec.remainingPercentage));
  const usedPct = Math.max(0, Math.min(100, 100 - remaining));
  const pctStr = usedPct > 0 && usedPct < 10 ? usedPct.toFixed(1).replace(/\.0$/, "") : String(Math.round(usedPct));
  let out = `${c(DIM, "sub ")}${pctColor(usedPct, `${pctStr}%`)}`;
  if (typeof rec.resetTime === "string" && rec.resetTime) {
    const ms = Date.parse(rec.resetTime);
    if (Number.isFinite(ms)) {
      const secs = Math.max(0, Math.trunc((ms - now) / 1000));
      if (secs > 0) out += c(DIM, ` ↻${fmtDuration(secs)}`);
    }
  }
  return out;
}

export async function fetchGoogleUltraQuota(
  authHeader: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Record<string, any> | null> {
  if (!authHeader) return null;
  try {
    const res = await fetchImpl(GOOGLE_ULTRA_QUOTA_URL, {
      method: "GET",
      headers: {
        Authorization: authHeader,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const data = asRecord(await res.json());
    return isNumber(data.remainingPercentage) ? data : null;
  } catch {
    return null;
  }
}

/**
 * The subscription usage in an Anthropic response's headers, shaped like the rate_limits Claude Code
 * pipes to its statusline. null when the response carries none, as with an API key.
 */
export function claudeRateLimits(headers: Record<string, string>): Record<string, any> | null {
  const limits: Record<string, any> = {};
  for (const [key, label] of [
    ["five_hour", "5h"],
    ["seven_day", "7d"],
  ] as const) {
    const used = Number.parseFloat(headers[`anthropic-ratelimit-unified-${label}-utilization`] ?? "");
    if (!Number.isFinite(used)) continue;
    const reset = Number.parseFloat(headers[`anthropic-ratelimit-unified-${label}-reset`] ?? "");
    limits[key] = { used_percentage: used * 100, ...(Number.isFinite(reset) && { resets_at: reset }) };
  }
  return Object.keys(limits).length > 0 ? limits : null;
}

/**
 * The 5h/7d usage and usage-credit state from pi-claude-code's claude-code.rate-limit diagnostic.
 * Reads every window the response reported; older diagnostics only carry the limiting window.
 */
export function claudeCodeRateLimits(
  details: unknown,
): { rate_limits: Record<string, any> | null; credits: boolean } | null {
  const info = asRecord(details);
  const rate_limits: Record<string, any> = {};
  const add = (key: string, raw: unknown): void => {
    const win = asRecord(raw);
    if (!isNumber(win.utilization)) return;
    const entry: Record<string, any> = { used_percentage: win.utilization * 100 };
    if (isNumber(win.resetsAt)) entry.resets_at = win.resetsAt;
    if (typeof win.status === "string") entry.status = win.status;
    rate_limits[key] = entry;
  };
  for (const [key, raw] of Object.entries(asRecord(info.unifiedWindows))) add(key, raw);
  if (Object.keys(rate_limits).length === 0 && typeof info.rateLimitType === "string") {
    add(info.rateLimitType, info);
  }
  const credits = info.isUsingOverage === true;
  const limits = Object.keys(rate_limits).length > 0 ? rate_limits : null;
  return limits || credits ? { rate_limits: limits, credits } : null;
}

/** The latest assistant message's Claude Code rate-limit diagnostic, if the session has one. */
export function latestClaudeCodeRateLimit(entries: readonly Record<string, any>[]): Record<string, any> | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const message = asRecord(asRecord(entries[i]).message);
    if (message.role !== "assistant") continue;
    for (const raw of Array.isArray(message.diagnostics) ? message.diagnostics : []) {
      const diagnostic = asRecord(raw);
      if (diagnostic.type === "claude-code.rate-limit" && diagnostic.details) return asRecord(diagnostic.details);
    }
  }
  return null;
}

export function formatQuotaOrCost(data: Record<string, any>): string {
  const dotSep = c(DIM, " · ");

  // Claude Code subscription rate limits.
  const limits = asRecord(data.rate_limits);
  const nowSecs = Date.now() / 1000;
  const claudeParts: string[] = [];
  for (const [key, label] of [
    ["five_hour", "5h"],
    ["seven_day", "7d"],
  ] as const) {
    const win = asRecord(limits[key]);
    if (!isNumber(win.used_percentage)) continue;
    // The reading predates the window's reset, so the window starts over empty.
    if (isNumber(win.resets_at) && win.resets_at <= nowSecs) continue;
    const pct = Math.max(0, Math.min(100, win.used_percentage));
    const text = `${Math.round(pct)}%`;
    const colored =
      win.status === "rejected"
        ? c(PCT_RED, text)
        : win.status === "allowed_warning"
          ? c(PCT_YELLOW, text)
          : pctColor(pct, text);
    let part = `${c(DIM, `${label} `)}${colored}`;
    if (isNumber(win.resets_at)) {
      const secs = Math.max(0, Math.trunc(win.resets_at - nowSecs));
      if (secs > 0) part += c(DIM, ` ↻${fmtDuration(secs)}`);
    }
    claudeParts.push(part);
  }
  if (data.claude_credits === true) claudeParts.push(c(PCT_RED, "usage credits"));
  if (claudeParts.length > 0) return claudeParts.join(dotSep);

  // Antigravity subscription quota buckets.
  const quota = asRecord(data.quota);
  const fractional: Array<[string, Record<string, any>]> = [];
  const amounts: Array<[string, Record<string, any>]> = [];
  for (const [bid, rawEntry] of Object.entries(quota)) {
    const entry = asRecord(rawEntry);
    if (entry.disabled) continue;
    if (isNumber(entry.remaining_fraction)) fractional.push([bid, entry]);
    else if (isNumber(entry.remaining_amount)) amounts.push([bid, entry]);
  }
  if (fractional.length > 0 || amounts.length > 0) {
    fractional.sort(cmpBucket);
    amounts.sort(cmpBucket);
    const stripGemini =
      fractional.length > 0 &&
      fractional.every(([bid]) => {
        const n = bid.toLowerCase().replaceAll("_", "-");
        return n.startsWith("gemini-") && n.length > "gemini-".length;
      });
    const agyParts: string[] = [];
    for (const [bid, entry] of fractional) {
      const frac = Math.max(0, Math.min(1, entry.remaining_fraction));
      const usedPct = Math.max(0, Math.min(100, (1 - frac) * 100));
      let part = `${c(DIM, `${bucketLabel(bid, stripGemini)} `)}${pctColor(usedPct, `${Math.round(usedPct)}%`)}`;
      const secs = resetSeconds(entry);
      if (secs) part += c(DIM, ` ↻${fmtDuration(secs)}`);
      agyParts.push(part);
    }
    for (const [bid, entry] of amounts) {
      const amt = entry.remaining_amount as number;
      const amtStr = Number.isInteger(amt) ? String(amt) : String(Number(amt.toPrecision(6)));
      let part = `${c(DIM, `${bucketLabel(bid, false)} `)}${amtStr}`;
      const secs = resetSeconds(entry);
      if (secs) part += c(DIM, ` ↻${fmtDuration(secs)}`);
      agyParts.push(part);
    }
    if (agyParts.length > 0) return agyParts.join(dotSep);
  }

  // API / metered session spend fallback.
  const cost = asRecord(data.cost);
  const usd = isNumber(cost.total_cost_usd) ? cost.total_cost_usd : cost.total_usd;
  return isNumber(usd) && usd > 0 ? c(YELLOW, `$${usd.toFixed(2)}`) : "";
}

/**
 * Where the agent in this Rex pane says its work stands: a colored label, how long ago it said so, and why. Read from the
 * pane's verdict file, which rex-safe-close.lua describes. "" when it said nothing.
 */
export function agentBadge(env = process.env, now = Date.now()): string {
  const id = /^block:(\w[\w-]*)$/.exec(env.REX_BLOCK ?? "")?.[1];
  if (!id) return "";
  const state = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  let v: Record<string, any>;
  try {
    v = asRecord(JSON.parse(readFileSync(join(state, "agent-sessions", `${id}.json`), "utf8")));
  } catch {
    return "";
  }
  if (v.version !== 1 || typeof v.reason !== "string") return "";
  const reason = v.reason.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim();
  const why = (prefix: string): string => reason.slice(prefix.length).replace(/^:? */, "");
  const since = Date.parse(v.updatedAt);
  const badge = (color: string, label: string, text: string): string =>
    `${c(`1;30;${color}`, ` ${label} `)} ${
      Number.isNaN(since) ? "" : c(DIM, `${fmtDuration(Math.max(0, now - since) / 1000)} `)
    }${text}`;
  if (v.verdict === "close") return badge("42", "DONE", `safe to close: ${reason}`);
  if (v.verdict !== "keep") return "";
  if (reason.startsWith("still working")) return badge("44", "WORKING", "").trimEnd();
  if (reason.startsWith("waiting on")) return badge("43", "WAITING", why("waiting"));
  if (reason.startsWith("needs you")) return badge("45", "NEEDS YOU", why("needs you"));
  if (reason.startsWith("blocked")) return badge("41", "BLOCKED", why("blocked"));
  return "";
}

export async function runCli(rawInput?: string, argv = process.argv): Promise<string[]> {
  let raw = rawInput ?? "";
  if (rawInput === undefined) {
    try {
      raw = readFileSync(0, "utf8");
    } catch {
      raw = "";
    }
  }
  let data: Record<string, any> = {};
  try {
    if (raw.trim()) data = asRecord(JSON.parse(raw));
  } catch {
    data = {};
  }

  const ws = asRecord(data.workspace);
  const cwd = String(ws.current_dir || data.cwd || process.cwd());
  const jj = await loadJjWorkspaces(cwd);
  const location = jj ? jjSegments(cwd, jj) : [locationInfo(cwd, undefined, undefined, ws).text];

  const modelObj = asRecord(data.model);
  const effortObj = asRecord(data.effort);
  const thinkingObj = asRecord(data.thinking);
  const modelSeg = formatModelSegment({
    rawName: String(modelObj.display_name || modelObj.id || ""),
    effort: String(effortObj.level || modelObj.effort || "") || undefined,
    thinkingEnabled: typeof thinkingObj.enabled === "boolean" ? thinkingObj.enabled : undefined,
    cycleMode: typeof data.cycle_mode === "string" ? data.cycle_mode : undefined,
  });

  const ctxObj = asRecord(data.context_window);
  let ctxPct: number | undefined;
  if (isNumber(ctxObj.used_percentage) && (ctxObj.context_window_size || ctxObj.current_usage != null)) {
    ctxPct = ctxObj.used_percentage;
  } else if (isNumber(ctxObj.context_window_size) && ctxObj.context_window_size > 0) {
    ctxPct = ((Number(ctxObj.total_input_tokens) || 0) / ctxObj.context_window_size) * 100;
  }

  const segments = [hostSegment(), ...location, modelSeg, formatCtxSegment(ctxPct), formatQuotaOrCost(data)].filter(
    Boolean,
  );

  let maxWidth = isNumber(data.terminal_width) ? Math.trunc(data.terminal_width) : 0;
  if (maxWidth <= 0 && process.env.COLUMNS) {
    const envCols = Number.parseInt(process.env.COLUMNS, 10);
    if (Number.isFinite(envCols) && envCols > 0) maxWidth = envCols;
  }

  const lines = packLines(segments, maxWidth, false);
  const badge = agentBadge();
  if (badge) lines.unshift(maxWidth > 0 ? truncateAnsi(badge, maxWidth) : badge);
  if (rawInput === undefined) {
    for (const line of lines) process.stdout.write(`${line}\n`);
  }
  return lines;
}

function sanitizeStatus(text: string): string {
  return text
    .replace(/[\r\n\t]/g, " ")
    .replace(/ +/g, " ")
    .trim();
}

export default function (pi: ExtensionAPI) {
  const dirtyByCwd = new Map<string, boolean>();
  const jjByCwd = new Map<string, JjWorkspace[] | null>();
  let dirtyTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshTimer: ReturnType<typeof setInterval> | undefined;
  let requestRender: (() => void) | undefined;
  let activeCwd = process.cwd();

  let usageCache:
    | { sessionId: string; leafId: string | null; entryCount: number; summary: SessionUsageSummary }
    | undefined;
  let claudeLimits: Record<string, any> | null = null;
  let claudeCodeLimitCache:
    | { sessionId: string; leafId: string | null; entryCount: number; details: Record<string, any> | null }
    | undefined;
  let hasClaudeCodeLimits = false;
  let googleQuotaSeg = "";
  let googleQuotaFetchedAt = 0;
  let googleQuotaInFlight: Promise<void> | undefined;

  function sessionUsage(ctx: ExtensionContext): SessionUsageSummary {
    const sm = ctx.sessionManager as unknown as {
      getSessionId(): string;
      getLeafId(): string | null;
      getEntryCount?(): number;
      getEntries(): Array<Record<string, any>>;
    };
    const entries = sm.getEntries();
    const sessionId = sm.getSessionId();
    const leafId = sm.getLeafId();
    const entryCount = typeof sm.getEntryCount === "function" ? sm.getEntryCount() : entries.length;
    if (
      usageCache &&
      usageCache.sessionId === sessionId &&
      usageCache.leafId === leafId &&
      usageCache.entryCount === entryCount
    ) {
      return usageCache.summary;
    }
    const summary = summarizeSessionUsage(entries);
    usageCache = { sessionId, leafId, entryCount, summary };
    return summary;
  }

  function sessionClaudeCodeRateLimit(ctx: ExtensionContext): Record<string, any> | null {
    const sm = ctx.sessionManager as unknown as {
      getSessionId(): string;
      getLeafId(): string | null;
      getEntryCount?(): number;
      getEntries(): Array<Record<string, any>>;
    };
    const sessionId = sm.getSessionId();
    const leafId = sm.getLeafId();
    const entries = sm.getEntries();
    const entryCount = typeof sm.getEntryCount === "function" ? sm.getEntryCount() : entries.length;
    if (
      claudeCodeLimitCache &&
      claudeCodeLimitCache.sessionId === sessionId &&
      claudeCodeLimitCache.leafId === leafId &&
      claudeCodeLimitCache.entryCount === entryCount
    ) {
      return claudeCodeLimitCache.details;
    }
    const details = latestClaudeCodeRateLimit(entries);
    claudeCodeLimitCache = { sessionId, leafId, entryCount, details };
    return details;
  }

  function usesGoogleUltra(ctx: ExtensionContext): boolean {
    const model = ctx.model;
    if (!model) return false;
    if (model.provider === "google-ai-ultra") return true;
    if (model.provider === "router" && model.id === "neon-deepseek") return true;
    return model.api === "pi-virtual" && sessionUsage(ctx).providers.has("google-ai-ultra");
  }

  function refreshGoogleQuota(ctx: ExtensionContext, minAgeMs = GOOGLE_QUOTA_TTL_MS): void {
    if (ctx.mode !== "tui") return;
    if (!usesGoogleUltra(ctx)) return;
    const authModel =
      ctx.model?.provider === "google-ai-ultra"
        ? ctx.model
        : ctx.modelRegistry.find("google-ai-ultra", "gemini-4-neon") ??
          ctx.modelRegistry.getModelsOfType("chat", "google-ai-ultra")[0];
    if (!authModel) return;
    if (Date.now() - googleQuotaFetchedAt < minAgeMs) return;
    if (googleQuotaInFlight) return;

    googleQuotaInFlight = (async () => {
      try {
        const auth = await ctx.modelRegistry.getApiKeyAndHeaders(authModel);
        if (!auth.ok) return;
        const authHeader =
          auth.headers?.Authorization ?? auth.headers?.authorization ?? (auth.apiKey ? `Bearer ${auth.apiKey}` : "");
        const data = await fetchGoogleUltraQuota(authHeader);
        if (!data) return;
        googleQuotaFetchedAt = Date.now();
        const next = formatGoogleUltraQuota(data);
        if (next && next !== googleQuotaSeg) {
          googleQuotaSeg = next;
          requestRender?.();
        }
      } catch {
        // Ignore transient quota fetch failures.
      } finally {
        googleQuotaInFlight = undefined;
      }
    })();
  }

  function scheduleDirtyCheck(cwd: string) {
    activeCwd = cwd;
    if (dirtyTimer) clearTimeout(dirtyTimer);
    dirtyTimer = setTimeout(() => {
      dirtyTimer = undefined;
      void loadJjWorkspaces(cwd).then((next) => {
        if (JSON.stringify(jjByCwd.get(cwd) ?? null) === JSON.stringify(next)) return;
        jjByCwd.set(cwd, next);
        requestRender?.();
      });
      if (!resolveGit(cwd)) return;
      execFile(
        "git",
        ["-C", cwd, "--no-optional-locks", "status", "--porcelain", "--untracked-files=no"],
        { timeout: 1500 },
        (err, stdout) => {
          if (err) return;
          const next = Boolean(stdout.trim());
          if (dirtyByCwd.get(cwd) !== next) {
            dirtyByCwd.set(cwd, next);
            requestRender?.();
          }
        },
      );
    }, 80);
  }

  pi.on("session_start", async (_e, ctx) => {
    scheduleDirtyCheck(ctx.cwd);
    refreshGoogleQuota(ctx);
    if (ctx.mode !== "tui") return;

    // Other sessions change the repo's workspaces while this one is idle.
    clearInterval(refreshTimer);
    refreshTimer = setInterval(() => {
      scheduleDirtyCheck(activeCwd);
      if (claudeLimits || hasClaudeCodeLimits) requestRender?.(); // the time left until each reset
    }, IDLE_REFRESH_MS);
    refreshTimer.unref();

    ctx.ui.setFooter((tui, _theme, footerData) => {
      requestRender = () => tui.requestRender();
      const unsubBranch = footerData.onBranchChange(() => {
        scheduleDirtyCheck(activeCwd);
        tui.requestRender();
      });

      return {
        dispose() {
          unsubBranch();
          if (requestRender) requestRender = undefined;
        },
        invalidate() {},
        render(width: number): string[] {
          try {
            const cwd = ctx.cwd;
            activeCwd = cwd;
            const jj = jjByCwd.get(cwd);
            const location = jj
              ? jjSegments(cwd, jj)
              : [locationInfo(cwd, dirtyByCwd.get(cwd) ?? false, footerData.getGitBranch()).text];
            const modelSeg = formatModelSegment({
              rawName: ctx.model?.name || ctx.model?.id || "",
              // Router models pick the physical model's effort per request, so the selected level is misleading.
              effort: ctx.model?.reasoning && ctx.model.provider !== "router" ? ctx.thinkingLevel || "off" : undefined,
            });

            const segments = [hostSegment(), ...location, modelSeg];

            const ctxUsage = ctx.getContextUsage();
            if (ctxUsage) {
              const seg = formatCtxSegment(ctxUsage.percent, true);
              if (seg) segments.push(seg);
            }

            const usage = sessionUsage(ctx);
            const onClaudeSub = ctx.model?.provider === "anthropic" && ctx.modelRegistry.isUsingOAuth(ctx.model);
            // Router models that plan on the Claude subscription report usage in the provider's
            // diagnostic; models planning on another provider never produce one.
            const claudeCode =
              !onClaudeSub && (ctx.model?.provider === "claude-code" || ctx.model?.provider === "router")
                ? claudeCodeRateLimits(sessionClaudeCodeRateLimit(ctx))
                : null;
            hasClaudeCodeLimits = claudeCode !== null;
            const quotaOrCost = formatQuotaOrCost({
              rate_limits: onClaudeSub ? claudeLimits : claudeCode?.rate_limits ?? null,
              claude_credits: claudeCode?.credits === true,
              cost: { total_cost_usd: usage.totalCost },
            });
            if (quotaOrCost) segments.push(quotaOrCost);
            if (usesGoogleUltra(ctx) && googleQuotaSeg) segments.push(googleQuotaSeg);

            const extStatuses = footerData.getExtensionStatuses();
            if (extStatuses.size > 0) {
              const sorted = Array.from(extStatuses.entries())
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([, v]) => sanitizeStatus(v))
                .filter(Boolean);
              segments.push(...sorted);
            }

            return packLines(segments, width, true);
          } catch {
            return [];
          }
        },
      };
    });
  });

  for (const ev of ["tool_execution_end", "user_bash", "agent_settled"] as const) {
    pi.on(ev, async (_e, ctx) => scheduleDirtyCheck(ctx.cwd));
  }

  pi.on("message_end", (e) => {
    if (e.message.role === "assistant") requestRender?.();
  });

  pi.on("after_provider_response", (e) => {
    const next = claudeRateLimits(e.headers);
    if (!next) return;
    claudeLimits = next;
    requestRender?.();
  });
  pi.on("model_select", async (_e, ctx) => refreshGoogleQuota(ctx));
  pi.on("agent_end", async (_e, ctx) => refreshGoogleQuota(ctx, GOOGLE_QUOTA_TURN_COOLDOWN_MS));

  pi.on("session_shutdown", async () => {
    clearInterval(refreshTimer);
    refreshTimer = undefined;
    if (dirtyTimer) {
      clearTimeout(dirtyTimer);
      dirtyTimer = undefined;
    }
  });
}

if (basename(process.argv[1] ?? "") === "statusline.ts") {
  void runCli();
}
