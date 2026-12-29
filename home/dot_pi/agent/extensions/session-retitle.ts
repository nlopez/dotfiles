/**
 * Retitles an auto-named Pi session once its first turn finishes, and again
 * when later prompts move on to other work.
 *
 * pi-session-name names a session as soon as the first prompt is sent, so a
 * prompt that points elsewhere ("pick up items 1-3 from session 98c956cf")
 * becomes a title that only paraphrases the pointer. Once the first run
 * settles, this extension asks the same local title model (configs/session-name.json)
 * for a title from the prompt and the agent's final reply, and replaces the
 * placeholder. The instant name stays in the meantime for the tab title.
 *
 * Only names pi-session-name set automatically are replaced, never /name or
 * /sn names. The new name is recorded as `session-name-auto` too, which is what
 * makes it replaceable later; `session-title-refined`
 * marks the session as done so a reload or resume doesn't retitle it again.
 *
 * Later prompts go through `agent-tab-title decide` (dot_local/bin), the rule
 * Claude Code's and Antigravity's tabs use too. `session-title-drift` records
 * what it has to remember between prompts.
 */
import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const AUTO_ENTRY = "session-name-auto";
const REFINED_ENTRY = "session-title-refined";
const DRIFT_ENTRY = "session-title-drift";
const DRIFT_PROMPTS = 3;
const DRIFT_TIMEOUT_MS = 30_000;
const TAB_TITLE = join(homedir(), ".local", "bin", "agent-tab-title");

export interface TitleConfig {
  autoName: "off" | "heuristic" | "llm";
  llmModel: string | null;
  llmMaxWords: number;
  heuristicMaxLength: number;
  notifyOnAutoName: boolean;
}

const DEFAULT_CONFIG: TitleConfig = {
  autoName: "heuristic",
  llmModel: null,
  llmMaxWords: 6,
  heuristicMaxLength: 60,
  notifyOnAutoName: true,
};

function agentDir(): string {
  return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

/** The keys of pi-session-name's config this extension uses. */
export function loadTitleConfig(dir = agentDir()): TitleConfig {
  try {
    const raw = JSON.parse(readFileSync(join(dir, "configs", "session-name.json"), "utf8")) as unknown;
    const o = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const merged = { ...DEFAULT_CONFIG, ...(o as Partial<TitleConfig>) };
    if (merged.autoName !== "off" && merged.autoName !== "heuristic" && merged.autoName !== "llm") {
      merged.autoName = DEFAULT_CONFIG.autoName;
    }
    if (typeof merged.llmModel !== "string" || !merged.llmModel.includes("/")) merged.llmModel = null;
    if (!Number.isInteger(merged.llmMaxWords) || merged.llmMaxWords < 1)
      merged.llmMaxWords = DEFAULT_CONFIG.llmMaxWords;
    if (!Number.isInteger(merged.heuristicMaxLength) || merged.heuristicMaxLength < 2) {
      merged.heuristicMaxLength = DEFAULT_CONFIG.heuristicMaxLength;
    }
    if (typeof merged.notifyOnAutoName !== "boolean") merged.notifyOnAutoName = DEFAULT_CONFIG.notifyOnAutoName;
    return merged;
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

/** Whether a local title model is configured to retitle from the finished turn. */
export function retitleConfigured(config: TitleConfig): config is TitleConfig & { llmModel: string } {
  return config.autoName === "llm" && config.llmModel !== null;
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

/** The name of the latest pi-session-name auto-name entry, if any. */
export function lastAutoName(entries: SessionEntry[]): string | undefined {
  return customNames(entries, AUTO_ENTRY).at(-1);
}

/** Whether this name is the one a finished first turn produced. */
export function refinedNames(entries: SessionEntry[]): string[] {
  return customNames(entries, REFINED_ENTRY);
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter(
        (c): c is { type: "text"; text: string } =>
          typeof c === "object" && c !== null && (c as { type?: string }).type === "text",
      )
      .map((c) => c.text)
      .join(" ");
  }
  return "";
}

const MIN_TASK_WORDS = 3;

function hasTask(text: string): boolean {
  return text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length >= MIN_TASK_WORDS;
}

/** `/skill:name args` arrives as an expanded block; name from its args or the skill name. */
function taskText(text: string): string | undefined {
  const skill = text.match(/^<skill name="([^"]+)" location="[^"]+">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/);
  if (skill) {
    const args = skill[2]?.trim();
    return args && hasTask(args) ? args : skill[1];
  }
  return hasTask(text) ? text : undefined;
}

/** The first user prompt in the branch that states a task. */
export function firstTaskPrompt(entries: SessionEntry[]): string | undefined {
  for (const entry of entries) {
    if (entry.type === "message" && entry.message.role === "user") {
      const text = taskText(contentToText(entry.message.content));
      if (text) return text;
    }
  }
  return undefined;
}

/** The latest prompts in the branch that state a task, then the one being sent. */
export function recentTaskPrompts(entries: SessionEntry[], sending: string): string[] {
  const prompts: string[] = [];
  for (const entry of entries) {
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const text = taskText(contentToText(entry.message.content));
    if (text) prompts.push(truncate(text, 1000));
  }
  const current = truncate(taskText(sending) ?? "", 1000);
  if (!current) return [];
  if (prompts.at(-1) !== current) prompts.push(current);
  return prompts.slice(-DRIFT_PROMPTS);
}

export interface Drift {
  title: string;
  pending: string;
  misses: number;
}

/** What the drift rule remembered about this title, if anything. */
export function driftState(entries: SessionEntry[], title: string): Drift {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.type !== "custom" || entry.customType !== DRIFT_ENTRY) continue;
    const data = entry.data as Partial<Drift> | undefined;
    if (data?.title !== title) break;
    return { title, pending: data.pending ?? "", misses: data.misses ?? 0 };
  }
  return { title, pending: "", misses: 0 };
}

/** The last text the assistant wrote in the branch. */
export function lastAssistantReply(entries: SessionEntry[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    const text = contentToText(entry.message.content).trim();
    if (text) return text;
  }
  return undefined;
}

export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Title from the first prompt and the final reply, rather than from the prompt alone. */
export function titleRequest(prompt: string, reply: string, maxWords: number): { systemPrompt: string; body: string } {
  return {
    systemPrompt: `You generate concise session titles for a coding agent. Given the user's prompt and the agent's final reply, reply with ONLY a short title of at most ${maxWords} words describing the work actually done. No quotes, no trailing punctuation, no explanation.`,
    body: `User's prompt:\n${truncate(prompt, 1000)}\n\nAgent's final reply:\n${truncate(reply, 2000)}`,
  };
}

/** First line of the model's reply, without markdown wrappers or trailing punctuation. */
export function cleanTitle(raw: string, maxLength: number): string | null {
  let title = raw
    .split(/\n/)[0]!
    .trim()
    .replace(/^#+\s*/, "")
    .replace(/(^|\W)(\*\*|__)(?=\S)(.+?)(?<=\S)\2(?=\W|$)/g, "$1$3")
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/[.!?]+$/, "")
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!title) return null;
  if (title.length > maxLength) title = `${title.slice(0, maxLength - 1).trimEnd()}…`;
  return title;
}

type Registry = ExtensionContext["modelRegistry"];

/** The configured title model, or undefined when it isn't available with credentials. */
async function resolveTitleModel(ctx: ExtensionContext, preference: string, signal: AbortSignal) {
  const slash = preference.indexOf("/");
  if (slash <= 0 || slash === preference.length - 1) return undefined;
  const provider = preference.slice(0, slash);
  const id = preference.slice(slash + 1);
  const registry = ctx.modelRegistry as Registry & {
    getAvailableOfType?: (
      type: string,
      provider?: string,
      options?: { signal?: AbortSignal },
    ) => Promise<{ provider: string; id: string }[]>;
  };
  try {
    if (typeof registry.getAvailableOfType === "function") {
      const available = await registry.getAvailableOfType("chat", provider, { signal });
      const match = available.find((model) => model.provider === provider && model.id === id);
      if (match) return registry.find(provider, id);
    }
    const model = registry.find(provider, id);
    if (model && (await registry.getApiKeyAndHeaders(model)).ok) return model;
  } catch {
    // Unavailable or failed credential lookup: keep the placeholder name.
  }
  return undefined;
}

async function generateTitle(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  prompt: string,
  reply: string,
  config: TitleConfig & { llmModel: string },
  signal: AbortSignal,
): Promise<string | undefined> {
  const model = await resolveTitleModel(ctx, config.llmModel, signal);
  if (!model || signal.aborted) return undefined;
  const { systemPrompt, body } = titleRequest(prompt, reply, config.llmMaxWords);
  const userMessage: Message = {
    role: "user",
    content: [{ type: "text", text: body }],
    timestamp: Date.now(),
  };
  try {
    const response = await ctx.modelRegistry.complete(model, { systemPrompt, messages: [userMessage] }, { signal });
    if (signal.aborted || response.stopReason === "error" || response.stopReason === "aborted") return undefined;
    if (response.usage?.totalTokens || response.usage?.cost?.total) {
      try {
        pi.appendUsage?.({
          kind: "session-title",
          provider: response.provider,
          model: response.responseModel ?? response.model,
          usage: response.usage,
        });
      } catch {
        // The session may have been replaced while the request ran.
      }
    }
    const raw = response.content
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .join(" ")
      .trim();
    return raw ? cleanTitle(raw, config.heuristicMaxLength) ?? undefined : undefined;
  } catch {
    return undefined;
  }
}

export default function sessionRetitleExtension(pi: ExtensionAPI) {
  const config = loadTitleConfig();
  let controller: AbortController | null = null;
  let shutDown = false;
  let inFlight = false;

  pi.on("session_start", () => {
    shutDown = false;
  });

  pi.on("session_shutdown", () => {
    shutDown = true;
    controller?.abort();
    controller = null;
  });

  // Judges prompts, never the agent's output, so a turn can't rename the session midway.
  pi.on("before_agent_start", (event, ctx) => {
    if (event.messageType !== "user" || shutDown || inFlight || !retitleConfigured(config)) return;
    const entries = ctx.sessionManager.getBranch();
    const name = pi.getSessionName();
    if (!name || name !== lastAutoName(entries)) return;
    const prompts = recentTaskPrompts(entries, event.prompt);
    // The first prompt is what the current name came from.
    if (prompts.length < 2) return;

    inFlight = true;
    // Not awaited: the run doesn't wait for the title.
    void renameOnDrift(ctx, name, prompts, driftState(entries, name))
      .catch(() => {
        // Best-effort; keep the current name.
      })
      .finally(() => {
        inFlight = false;
      });
  });

  async function renameOnDrift(ctx: ExtensionContext, name: string, prompts: string[], drift: Drift): Promise<void> {
    const request = JSON.stringify({ ...drift, prompts });
    const res = await pi.exec(TAB_TITLE, ["decide", request], { cwd: ctx.cwd, timeout: DRIFT_TIMEOUT_MS });
    if (res.code !== 0 || shutDown || pi.getSessionName() !== name) return;
    const next = JSON.parse(res.stdout) as Drift;
    if (next.title !== drift.title || next.pending !== drift.pending || next.misses !== drift.misses) {
      pi.appendEntry(DRIFT_ENTRY, next);
    }
    if (!next.title || next.title === name) return;
    pi.appendEntry(AUTO_ENTRY, { name: next.title });
    // The first turn's title is out of date now, so agent_settled must not go back to it.
    pi.appendEntry(REFINED_ENTRY, { name: next.title, previous: name });
    pi.setSessionName(next.title);
    if (config.notifyOnAutoName && ctx.hasUI) ctx.ui.notify(`Session renamed: ${next.title}`, "info");
  }

  // agent_settled, not agent_end: retries, compaction and queued follow-ups
  // finish first, so the title comes from a completed turn.
  pi.on("agent_settled", (event, ctx) => {
    if (event.aborted || shutDown || inFlight || !retitleConfigured(config)) return;
    const entries = ctx.sessionManager.getBranch();
    if (refinedNames(entries).length > 0) return;
    const name = pi.getSessionName();
    // Only a name pi-session-name set automatically is a placeholder to replace.
    if (!name || name !== lastAutoName(entries)) return;
    const prompt = firstTaskPrompt(entries);
    const reply = lastAssistantReply(entries);
    if (!prompt || !reply) return;

    inFlight = true;
    controller?.abort();
    const current = new AbortController();
    controller = current;
    void retitle(ctx, name, prompt, reply, current)
      .catch(() => {
        // Retitling is best-effort; keep the placeholder on failure.
      })
      .finally(() => {
        if (controller === current) controller = null;
        inFlight = false;
      });
  });

  async function retitle(
    ctx: ExtensionContext,
    original: string,
    prompt: string,
    reply: string,
    current: AbortController,
  ): Promise<void> {
    const title = await generateTitle(
      pi,
      ctx,
      prompt,
      reply,
      config as TitleConfig & { llmModel: string },
      current.signal,
    );
    if (shutDown || current.signal.aborted) return;
    // A manual /name or /sn while the title call ran wins.
    if (pi.getSessionName() !== original) return;

    const next = title && title.toLowerCase() !== original.toLowerCase() ? title : original;
    // Record the refined name before emitting session_info_changed: listeners
    // such as the Rex session namer check the entries when the event fires.
    if (next !== original) pi.appendEntry(AUTO_ENTRY, { name: next });
    pi.appendEntry(REFINED_ENTRY, { name: next, previous: original });
    // Emits even when unchanged, so listeners waiting for the refined name proceed.
    pi.setSessionName(next);
    if (next !== original && config.notifyOnAutoName && ctx.hasUI) {
      ctx.ui.notify(`Session renamed: ${next}`, "info");
    }
  }
}
