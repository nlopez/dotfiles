/**
 * router/neon-helium: Gemini Neon plans and reviews, Gemini Helium implements,
 * in one conversation, like Antigravity's Orchestrator.
 *
 * - plan (Neon): explores, plans and makes the first edit.
 * - build (Helium, capped at medium): takes over after the first successful `edit` or
 *   `write`, codemode scripts included. Edits made through bash don't count.
 * - review (Neon): once Helium is done, Neon checks the changes and finishes
 *   any fixes itself (single pass; at most 2 model switches per edit turn).
 * - quick (Helium, capped at medium): lookups and tiny, fully specified edits;
 *   no review unless it takes more than MAX_QUICK_EDITS edits.
 * - direct (Helium, low): compaction and branch summaries.
 *
 * The local oMLX model (.chezmoidata/omlx.yaml) picks the phase a message starts
 * in: quick, build (a go-ahead for work already discussed) or plan. Without its
 * answer, the message starts in plan.
 *
 * Requests go to the Google AI Ultra subscription; once its allowance is used
 * up, or without a login for it, to the Gemini API key.
 */
import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ModelRoute } from "@earendil-works/pi-coding-agent";

type Phase = "plan" | "build" | "review" | "quick";
type State = { phase: Phase };

const THINKING_LEVELS = ["low", "medium", "high", "xhigh"] as const;
type RouterThinkingLevel = (typeof THINKING_LEVELS)[number];
const isRouterLevel = (level: string | undefined): level is RouterThinkingLevel =>
  level === "low" || level === "medium" || level === "high" || level === "xhigh";

const PROVIDER = "router";
const ID = "neon-helium";
const STATUS_KEY = "neon-helium";
const ULTRA = "google-ai-ultra";
const API_KEY = "google";

const NEON = { id: "gemini-4-neon", label: "neon" };
const HELIUM = { id: "gemini-helium", label: "helium" };
const ROLES = {
  plan: NEON,
  build: HELIUM,
  review: NEON,
  quick: HELIUM,
} as const;

const EDIT_TOOLS = new Set(["edit", "write"]);
const REVIEW_TYPE = "neon-helium-review";
const REVIEW_PROMPT = `The implementation is finished. Review it before the user sees it: check the actual changes (read the changed files or the diff) against the user's request and the plan, and run relevant checks that haven't been run.
If something is wrong, fix it now. Otherwise don't change anything: reply to the user with a short final summary of what was done and anything they need to know. Don't mention this review request.`;

/** A quick message that takes more edits than this gets a review after all. */
const MAX_QUICK_EDITS = 2;

/** Fallback API-key duration when Ultra's allowance error omits a reset time. */
const ULTRA_RETRY_MS = 30 * 60_000;
// Pi's wording for a used-up allowance (pi-ai utils/retry.ts).
const ALLOWANCE_USED_UP =
  /reached (?:your monthly|today's) .*?(?:allowance|limit)|Monthly Google AI Ultra allowance reached/i;
// Google Interactions' MALFORMED_RESPONSE wording ("... Please retry the request.") misses
// pi-ai's retry regex ("please retry your request" / "provider stopped with: malformed_response").
const MALFORMED_RESPONSE = /malformed response that could not be parsed|provider stopped with: malformed_response/i;
// Matches Google Interactions formatDuration output (e.g. "Resets in 12d 4h.").
const RESET_DURATION = /Resets in (?:(\d+)d\s*)?(?:(\d+)h\s*)?(?:(\d+)m)?/i;
// https://ai.google.dev/gemini-api/docs/thought-signatures
const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

/** Parses Pi's "Resets in ..." duration hint into milliseconds, or undefined when absent. */
export function parseResetDelayMs(errorMessage: string | undefined): number | undefined {
  if (!errorMessage) return undefined;
  const match = RESET_DURATION.exec(errorMessage);
  if (!match) return undefined;
  const [, d, h, m] = match;
  if (!d && !h && !m) return undefined;
  const minutes = Number(d ?? 0) * 1440 + Number(h ?? 0) * 60 + Number(m ?? 0);
  return minutes > 0 ? minutes * 60_000 : undefined;
}

const CLASSIFIER_PROVIDER = "omlx";
/** The local model answers in about 0.3 s; past this, the message starts in plan. */
const CLASSIFIER_TIMEOUT_MS = 3_000;

function text(message: Message | undefined): string {
  const content = message?.content ?? "";
  if (typeof content === "string") return content;
  return content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

/** The phase a new user message starts in. */
async function startPhase(messages: readonly Message[], ctx: ExtensionContext, signal?: AbortSignal): Promise<Phase> {
  const model = ctx.modelRegistry.getModelsOfType("chat", CLASSIFIER_PROVIDER)[0];
  const prompt = text(messages.findLast((m) => m.role === "user")).trim();
  if (!model || !prompt) return "plan";
  const before = text(messages.findLast((m) => m.role === "assistant" && text(m).trim() !== "")).trim();
  const content = `Classify the user's latest message to a coding agent. Answer with one word: quick, build or plan.

quick: nothing to figure out. A question answered by looking something up, a summary, running a given command, or one tiny edit where the message says exactly what to change.
build: the user approves work the assistant just proposed.
plan: everything else. Adding features or tests, fixing bugs or failing tests, refactoring, cleaning up, reviewing, finding out why something happens, design and comparisons.

Examples:
"where is the port set?" -> quick
"run the linter" -> quick
"change the timeout in config.json from 10 to 30" -> quick
"rename getUser to fetchUser in api.ts" -> quick
"fix the flaky upload test" -> plan
"refactor the cache to use the new store" -> plan
"add a --verbose option" -> plan
"why does login fail sometimes?" -> plan
"yes, go ahead" after a proposal -> build

Previous assistant reply (end of it):
${before.slice(-1_500) || "(none)"}

User's latest message:
${prompt.slice(0, 6_000)}

One word:`;
  const timeout = AbortSignal.timeout(CLASSIFIER_TIMEOUT_MS);
  try {
    const reply = await ctx.modelRegistry
      .streamSimple(
        model,
        { messages: [{ role: "user", content, timestamp: Date.now() }] },
        { maxTokens: 8, temperature: 0, signal: signal ? AbortSignal.any([signal, timeout]) : timeout },
      )
      .result();
    const answer = /\b(quick|build|plan)\b/i.exec(text(reply))?.[1].toLowerCase() as Phase | undefined;
    if (!answer || (answer === "build" && !before)) return "plan";
    return answer;
  } catch {
    return "plan";
  }
}

type Part = { functionCall?: unknown; thoughtSignature?: string };
type Content = { role?: string; parts?: Part[] };

/**
 * Gemini rejects tool calls without a thought signature, and Pi drops the
 * signatures of calls another model or provider made. Its Ultra adapter sends
 * Google's placeholder for those; the API key adapter doesn't. Returns undefined
 * when nothing is missing.
 */
export function signToolCalls(payload: unknown): unknown {
  // Only the Gemini API's generateContent payload has `contents`.
  const contents = (payload as { contents?: Content[] } | undefined)?.contents;
  if (!Array.isArray(contents)) return undefined;
  let changed = false;
  const signed = contents.map((content) => {
    if (content.role !== "model" || !content.parts) return content;
    // Gemini signs only the first of parallel calls.
    const first = content.parts.findIndex((part) => part.functionCall);
    if (first === -1 || content.parts[first].thoughtSignature) return content;
    changed = true;
    return {
      ...content,
      parts: content.parts.map((part, i) =>
        i === first ? { ...part, thoughtSignature: SKIP_THOUGHT_SIGNATURE } : part,
      ),
    };
  });
  return changed ? { ...(payload as object), contents: signed } : undefined;
}

function formatStatus(phase: Phase, useApiKey: boolean, ctx: ExtensionContext, escalated = false): string {
  const theme = ctx.ui?.theme as { fg?: (color: string, text: string) => string } | undefined;
  const fg = (color: string, text: string) => (typeof theme?.fg === "function" ? theme.fg(color, text) : text);
  const label = escalated ? NEON.label : ROLES[phase].label;
  const base = `${fg("accent", "◈")} ${fg("muted", phase)} ${fg("dim", "·")} ${label}`;
  return useApiKey ? `${base} ${fg("dim", "·")} ${fg("warning", "API key")}` : base;
}

export default function (pi: ExtensionAPI) {
  /** The user sent a prompt that hasn't been routed yet (steering messages don't set this). */
  let newPrompt = false;
  /** A file was edited since the current phase began. */
  let edited = false;
  let quickEdits = 0;
  /** An edit since the last review needs one. */
  let unreviewed = false;
  let current: Phase = "plan";
  let reviewRequested = false;
  let escalatedToNeon = false;
  let useApiKey = false;
  let ultraDownUntil = 0;

  const resetTurnState = () => {
    newPrompt = false;
    edited = false;
    quickEdits = 0;
    unreviewed = false;
    current = "plan";
    reviewRequested = false;
    escalatedToNeon = false;
  };

  const selected = (ctx: ExtensionContext) => ctx.model?.provider === PROVIDER && ctx.model.id === ID;

  pi.registerVirtualModel<State>({
    provider: PROVIDER,
    id: ID,
    name: "Neon → Helium",
    thinkingLevels: [...THINKING_LEVELS],
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    async route(request, ctx): Promise<ModelRoute<State>> {
      const pickModel = (id: string, thinkingLevel: RouterThinkingLevel): ModelRoute<State> => {
        const ultra = ctx.modelRegistry.find(ULTRA, id);
        if (!ultra || !ctx.modelRegistry.hasConfiguredAuth(ultra)) useApiKey = true;
        const provider = useApiKey ? API_KEY : ULTRA;
        const model = useApiKey ? ctx.modelRegistry.find(API_KEY, id) : ultra;
        if (!model) throw new Error(`${provider}/${id} is not in the model catalog`);
        return { model, thinkingLevel };
      };
      const pick = (phase: Phase): ModelRoute<State> => {
        const requested = isRouterLevel(request.thinkingLevel) ? request.thinkingLevel : "high";
        if (escalatedToNeon) return pickModel(NEON.id, requested);
        const capped = phase === "build" || phase === "quick";
        const thinkingLevel: RouterThinkingLevel = capped ? (requested === "low" ? "low" : "medium") : requested;
        return pickModel(ROLES[phase].id, thinkingLevel);
      };
      // Compaction and branch summaries.
      if (request.reason === "direct") return pickModel(HELIUM.id, "low");

      let phase = request.state?.phase ?? "plan";
      const lastReply = request.messages.findLast((m) => m.role !== "user" && m.role !== "system");
      const steering = !newPrompt && lastReply?.role === "toolResult";
      if (request.reason === "user" && !steering) {
        // A queued follow-up keeps `unreviewed`, so the work before it still gets its review.
        if (newPrompt) unreviewed = false;
        newPrompt = false;
        edited = false;
        reviewRequested = false;
        escalatedToNeon = false;
        quickEdits = 0;
        useApiKey = Date.now() < ultraDownUntil;
        phase = await startPhase(request.messages, ctx, request.signal);
      } else if (reviewRequested) {
        reviewRequested = false;
        edited = false;
        unreviewed = false;
        escalatedToNeon = false;
        phase = "review";
      } else if (edited && phase === "plan") {
        phase = "build";
      }

      if (
        request.reason === "retry" &&
        request.failed?.model.id === HELIUM.id &&
        MALFORMED_RESPONSE.test(request.failed.message.errorMessage ?? "")
      ) {
        escalatedToNeon = true;
      }

      current = phase;
      const route = pick(phase);
      if (ctx.hasUI) {
        ctx.ui.setStatus(STATUS_KEY, formatStatus(phase, useApiKey, ctx, escalatedToNeon));
      }
      return { ...route, state: phase === request.state?.phase ? request.state : { phase } };
    },
  });

  pi.on("before_agent_start", () => {
    newPrompt = true;
  });

  const onSessionChange = (_event: unknown, ctx: ExtensionContext) => {
    resetTurnState();
    if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
  };
  pi.on("session_start", onSessionChange);
  pi.on("session_tree", onSessionChange);

  pi.on("tool_execution_end", (event, ctx) => {
    if (!selected(ctx) || event.isError || !EDIT_TOOLS.has(event.toolName)) return;
    if (current === "review") return;
    edited = true;
    if (current !== "quick" || ++quickEdits > MAX_QUICK_EDITS) unreviewed = true;
  });

  pi.on("agent_before_settle", (event, ctx) => {
    if (!selected(ctx) || event.outcome !== "completed" || !unreviewed) return;
    reviewRequested = true;
    return {
      entries: [
        ...event.entries,
        { type: "custom_message", customType: REVIEW_TYPE, content: REVIEW_PROMPT, display: false },
      ],
      continue: true,
    };
  });

  // Pi never retries a used-up Ultra allowance, so the turn would stop there.
  // Reworded as a plain 429, Pi retries it and route() picks the API key.
  // Google Interactions' MALFORMED_RESPONSE wording also misses Pi's retry regex;
  // reword it so Pi retries, escalating Helium failures to Neon for the rest of the turn.
  pi.on("message_end", (event, ctx) => {
    const { message } = event;
    if (!selected(ctx) || message.role !== "assistant" || message.stopReason !== "error") return;
    if (message.provider === ULTRA && ALLOWANCE_USED_UP.test(message.errorMessage ?? "")) {
      const fallback = ctx.modelRegistry.find(API_KEY, message.model);
      if (!fallback || !ctx.modelRegistry.hasConfiguredAuth(fallback)) return;
      ultraDownUntil = Date.now() + (parseResetDelayMs(message.errorMessage) ?? ULTRA_RETRY_MS);
      useApiKey = true;
      return {
        message: { ...message, errorMessage: "429 Google AI Ultra quota used up; switching to the Gemini API key" },
      };
    }
    if (MALFORMED_RESPONSE.test(message.errorMessage ?? "")) {
      if (message.model === HELIUM.id) {
        escalatedToNeon = true;
        return {
          message: {
            ...message,
            errorMessage: "Provider stopped with: malformed_response (Helium malformed response; retrying on Neon)",
          },
        };
      }
      return {
        message: {
          ...message,
          errorMessage: `Provider stopped with: malformed_response (${message.errorMessage})`,
        },
      };
    }
  });

  pi.on("before_provider_request", (event, ctx) => (selected(ctx) ? signToolCalls(event.payload) : undefined));

  pi.on("model_select", (_event, ctx) => {
    if (!selected(ctx) && ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
  });
}
