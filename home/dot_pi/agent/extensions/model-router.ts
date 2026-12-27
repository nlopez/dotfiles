/**
 * Registers the virtual model `router/neon-deepseek`: Gemini 4 Neon plans and
 * DeepSeek V4.1 Flash Ultra-fast on Fireworks implements.
 *
 * Every user message starts on the planner. It explores, plans and makes the
 * first edit; once an `edit` or `write` succeeds, directly or inside a codemode
 * script, the rest of that turn runs on the implementer. Edits made through bash
 * don't count. Requests outside the agent loop (compaction) use the implementer.
 *
 * The selected thinking level applies to both models. Needs `/login` for
 * google-ai-ultra and fireworks (or FIREWORKS_API_KEY).
 */
import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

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

/** Whether a tool call since the last user message changed a file. */
export function editedThisTurn(messages: readonly Message[]): boolean {
  const lastUser = messages.findLastIndex((m) => m.role === "user");
  return messages.slice(lastUser + 1).some((m) => {
    if (m.role !== "toolResult") return false;
    if (EDIT_TOOLS.has(m.toolName) && !m.isError) return true;
    return m.nestedCalls?.calls.some((c) => EDIT_TOOLS.has(c.name) && c.status === "ok") ?? false;
  });
}

export function nextPhase(reason: string, current: Phase | undefined, messages: readonly Message[]): Phase {
  if (reason === "direct") return "implement";
  if (reason === "user") return "plan";
  if (current === "implement" || editedThisTurn(messages)) return "implement";
  return "plan";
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
    route(request, ctx) {
      const phase = nextPhase(request.reason, request.state?.phase, request.messages);
      const { provider, id, label } = MODELS[phase];
      const model = ctx.modelRegistry.find(provider, id);
      if (!model) throw new Error(`${provider}/${id} is not in the model catalog`);
      if (request.reason !== "direct" && ctx.hasUI) ctx.ui.setStatus(PROVIDER, `${phase}: ${label}`);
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
