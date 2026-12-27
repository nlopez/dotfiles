/**
 * Registers the virtual model `router/neon-deepseek`: Gemini 4 Neon plans and
 * DeepSeek V4.1 Flash Ultra-fast on Fireworks implements.
 *
 * Clef Flash, a decision model served on this Mac (.chezmoidata/clef.yaml),
 * reads each user message: a small, fully specified change or a go-ahead starts
 * on the implementer, anything else on the planner. Without an answer from Clef,
 * the message starts on the planner.
 *
 * The planner explores, plans and makes the first edit; once an `edit` or `write` succeeds, directly or inside a codemode
 * script, the rest of that turn runs on the implementer. Edits made through bash
 * don't count. Requests outside the agent loop (compaction) use the implementer.
 *
 * The selected thinking level applies to both models. Needs `/login` for
 * google-ai-ultra and fireworks (or FIREWORKS_API_KEY).
 */
import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type Phase = "plan" | "implement";

const PROVIDER = "router";
const MODELS: Record<Phase, { provider: string; id: string; label: string }> = {
  plan: { provider: "google-ai-ultra", id: "gemini-4-neon", label: "neon" },
  implement: {
    provider: "fireworks",
    id: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
    label: "deepseek ultrafast",
  },
};
const EDIT_TOOLS = new Set(["edit", "write"]);

const CLASSIFIER = { provider: "clef", id: "clef-flash-4bit" };
/** Clef answers in about 0.2 s; past this, the message goes to the planner. */
const CLASSIFIER_TIMEOUT_MS = 3_000;
const MAX_PROMPT_CHARS = 8_000;
const START_QUESTION = {
  type: "choice" as const,
  instructions: "Which model should handle the coding request in `prompt`?",
  criteria: {
    plan: "Needs investigation, design, debugging, explanation, or a decision before any edit; or the work is broad or unclear",
    implement:
      "A small, fully specified change or command that can be carried out right away without investigation; or approval to proceed with work already discussed",
  },
};

/** Whether a tool call since the last user message changed a file. */
export function editedThisTurn(messages: readonly Message[]): boolean {
  const lastUser = messages.findLastIndex((m) => m.role === "user");
  return messages.slice(lastUser + 1).some((m) => {
    if (m.role !== "toolResult") return false;
    if (EDIT_TOOLS.has(m.toolName) && !m.isError) return true;
    return m.nestedCalls?.calls.some((c) => EDIT_TOOLS.has(c.name) && c.status === "ok") ?? false;
  });
}

/** The phase of any request but the first after a user message (startPhase). */
export function nextPhase(reason: string, current: Phase | undefined, messages: readonly Message[]): Phase {
  if (reason === "direct") return "implement";
  if (current === "implement" || editedThisTurn(messages)) return "implement";
  return "plan";
}

export function lastUserText(messages: readonly Message[]): string {
  const content = messages.findLast((m) => m.role === "user")?.content ?? "";
  if (typeof content === "string") return content;
  return content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

/** The phase a user message starts in, and a note on Clef's answer for the status line. */
export async function startPhase(
  messages: readonly Message[],
  ctx: Pick<ExtensionContext, "modelRegistry">,
  signal?: AbortSignal,
): Promise<{ phase: Phase; note?: string }> {
  const clef = ctx.modelRegistry.findOfType("classifier", CLASSIFIER.provider, CLASSIFIER.id);
  const prompt = lastUserText(messages).slice(0, MAX_PROMPT_CHARS);
  if (!clef || !prompt.trim()) return { phase: "plan" };
  const timeout = AbortSignal.timeout(CLASSIFIER_TIMEOUT_MS);
  try {
    const result = await ctx.modelRegistry.classify(
      clef,
      { state: { prompt }, questions: { start: START_QUESTION } },
      { signal: signal ? AbortSignal.any([signal, timeout]) : timeout },
    );
    const answer = result.stopReason === "stop" ? result.answers.start : undefined;
    if (answer?.type !== "choice") return { phase: "plan", note: "clef unavailable" };
    const phase = answer.choice === "implement" ? "implement" : "plan";
    return { phase, note: `clef ${Math.round(answer.confidence * 100)}%` };
  } catch {
    return { phase: "plan", note: "clef unavailable" };
  }
}

export default function (pi: ExtensionAPI) {
  pi.registerVirtualModel<{ phase: Phase }>({
    provider: PROVIDER,
    id: "neon-deepseek",
    name: "Neon → DeepSeek",
    // The levels both models support.
    thinkingLevels: ["low", "high"],
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    async route(request, ctx) {
      const { phase, note } =
        request.reason === "user"
          ? await startPhase(request.messages, ctx, request.signal)
          : { phase: nextPhase(request.reason, request.state?.phase, request.messages), note: undefined };
      const { provider, id, label } = MODELS[phase];
      const model = ctx.modelRegistry.find(provider, id);
      if (!model) throw new Error(`${provider}/${id} is not in the model catalog`);
      if (request.reason !== "direct" && ctx.hasUI) {
        ctx.ui.setStatus(PROVIDER, `${phase}: ${label}${note ? ` (${note})` : ""}`);
      }
      return {
        model,
        thinkingLevel: request.thinkingLevel,
        state: phase === request.state?.phase ? request.state : { phase },
      };
    },
  });

  pi.on("model_select", async (event, ctx) => {
    if (event.model.provider !== PROVIDER && ctx.hasUI) ctx.ui.setStatus(PROVIDER, undefined);
  });
}
