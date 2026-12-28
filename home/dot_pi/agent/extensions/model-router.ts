/**
 * Registers virtual models under `router` that plan on one model and implement
 * with DeepSeek V4.1 Flash Ultra-fast on Fireworks:
 *
 * - `router/neon-deepseek`: Gemini 4 Neon plans at high thinking.
 * - `router/opus-deepseek`: Claude Opus 5.6 plans at medium thinking, through
 *   the Claude Code CLI and the Claude subscription (pi-claude-code).
 * - `router/fable-deepseek`: the newest Claude Fable plans at high thinking,
 *   through the same provider.
 *
 * Clef Flash, a decision model served by oMLX on this Mac (.chezmoidata/clef.yaml,
 * omlx.yaml), reads each user message: a small, fully specified change or a
 * go-ahead starts on the implementer, anything else on the planner. Without an
 * answer from Clef, the message starts on the planner.
 *
 * The planner explores, plans and makes the first edit; once an `edit` or `write` succeeds, directly or inside a codemode
 * script, the rest of that turn runs on the implementer. Edits made through bash
 * don't count. Requests outside the agent loop (compaction) use the implementer.
 *
 * The selected thinking level applies to the implementer; the planner runs at
 * the level named above (or the selected level when none is named). Needs
 * `/login` for google-ai-ultra and fireworks (or FIREWORKS_API_KEY), and Claude
 * Code installed and logged in for the Claude planner models.
 */
import type { Message, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type Phase = "plan" | "implement";
type ModelRegistry = ExtensionContext["modelRegistry"];
type RegistryContext = Pick<ExtensionContext, "modelRegistry">;

const PROVIDER = "router";
const CLAUDE_CODE_PROVIDER = "claude-code";

type Plan = {
  provider: string;
  /** Omitted when `find` picks the model from the catalog. */
  id?: string;
  label: string;
  thinkingLevel?: "medium" | "high";
  find?: (ctx: RegistryContext) => Model<any> | undefined;
};

type Route = { id: string; name: string; plan: Plan };

const claudeCatalogRefreshes = new WeakMap<ModelRegistry, Promise<void>>();

/** Refresh the Claude Code catalog once per session, so newly released models resolve. */
function refreshClaudeCatalog(ctx: RegistryContext): Promise<void> {
  const registry = ctx.modelRegistry;
  let pending = claudeCatalogRefreshes.get(registry);
  if (!pending) {
    pending = registry
      .refresh({ allowNetwork: true, providers: [CLAUDE_CODE_PROVIDER] })
      .then(() => undefined)
      .catch(() => {
        if (claudeCatalogRefreshes.get(registry) === pending) claudeCatalogRefreshes.delete(registry);
      });
    claudeCatalogRefreshes.set(registry, pending);
  }
  return pending;
}

/** The newest Claude Fable chat model the Claude Code provider lists. */
export function latestFable(ctx: RegistryContext): Model<any> | undefined {
  let latest: { model: Model<any>; version: [number, number] } | undefined;
  for (const model of ctx.modelRegistry.getModelsOfType("chat", CLAUDE_CODE_PROVIDER)) {
    const match = /^claude-fable-(\d+)(?:-(\d+))?$/.exec(model.id);
    if (!match) continue;
    const version: [number, number] = [Number(match[1]), Number(match[2] ?? 0)];
    if (
      !latest ||
      version[0] > latest.version[0] ||
      (version[0] === latest.version[0] && version[1] > latest.version[1])
    ) {
      latest = { model, version };
    }
  }
  return latest?.model;
}

function fableLabel(id: string): string {
  const match = /^claude-fable-(\d+)(?:-(\d+))?$/.exec(id);
  if (!match) return "fable";
  return `fable ${match[1]}${match[2] ? `.${match[2]}` : ""}`;
}

const IMPLEMENT: Plan = {
  provider: "fireworks",
  id: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
  label: "deepseek ultrafast",
};

const ROUTES: Route[] = [
  {
    id: "neon-deepseek",
    name: "Neon → DeepSeek",
    plan: { provider: "google", id: "gemini-4-neon", label: "neon", thinkingLevel: "high" },
  },
  {
    id: "opus-deepseek",
    name: "Opus → DeepSeek",
    plan: {
      provider: CLAUDE_CODE_PROVIDER,
      id: "claude-opus-5-6",
      label: "opus 5.6",
      thinkingLevel: "medium",
    },
  },
  {
    id: "fable-deepseek",
    name: "Fable → DeepSeek",
    plan: {
      provider: CLAUDE_CODE_PROVIDER,
      label: "fable",
      thinkingLevel: "high",
      find: latestFable,
    },
  },
];

async function resolvePlan(plan: Plan, ctx: RegistryContext) {
  if (plan.provider === CLAUDE_CODE_PROVIDER) {
    if (!ctx.modelRegistry.getProvider(CLAUDE_CODE_PROVIDER)) {
      throw new Error(`${CLAUDE_CODE_PROVIDER} provider is not loaded (is pi-claude-code installed?)`);
    }
    await refreshClaudeCatalog(ctx);
  }
  const model = plan.find ? plan.find(ctx) : plan.id ? ctx.modelRegistry.find(plan.provider, plan.id) : undefined;
  if (!model) {
    const name = plan.id ? `${plan.provider}/${plan.id}` : `${plan.provider} ${plan.label}`;
    throw new Error(`${name} is not in the model catalog`);
  }
  const label = plan.find ? fableLabel(model.id) : plan.label;
  return { model, label, thinkingLevel: plan.thinkingLevel };
}

const EDIT_TOOLS = new Set(["edit", "write"]);

const CLASSIFIER = { provider: "omlx", id: "clef-flash-4bit" };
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
  for (const routeDef of ROUTES) {
    pi.registerVirtualModel<{ phase: Phase }>({
      provider: PROVIDER,
      id: routeDef.id,
      name: routeDef.name,
      // The levels the implementer supports, shared by every route.
      thinkingLevels: ["low", "high"],
      contextWindow: 1_048_576,
      maxTokens: 65_536,
      async route(request, ctx) {
        const { phase, note } =
          request.reason === "user"
            ? await startPhase(request.messages, ctx, request.signal)
            : { phase: nextPhase(request.reason, request.state?.phase, request.messages), note: undefined };
        const { model, label, thinkingLevel } = await resolvePlan(phase === "plan" ? routeDef.plan : IMPLEMENT, ctx);
        if (request.reason !== "direct" && ctx.hasUI) {
          ctx.ui.setStatus(PROVIDER, `${phase}: ${label}${note ? ` (${note})` : ""}`);
        }
        return {
          model,
          thinkingLevel: thinkingLevel ?? request.thinkingLevel,
          state: phase === request.state?.phase ? request.state : { phase },
        };
      },
    });
  }

  pi.on("model_select", async (event, ctx) => {
    if (event.model.provider !== PROVIDER && ctx.hasUI) ctx.ui.setStatus(PROVIDER, undefined);
  });
}
