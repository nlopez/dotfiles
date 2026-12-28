import assert from "node:assert/strict";
import { describe, it } from "node:test";
import neonHelium, { parseResetDelayMs, signToolCalls } from "../home/dot_pi/agent/extensions/neon-helium.ts";

const user = (content: string) => ({ role: "user", content });
const reply = (content: string) => ({ role: "assistant", content });
const toolResult = { role: "toolResult", toolName: "read", content: [] };

/** Loads the extension into a stand-in for Pi. `answer` is the local classifier's reply. */
function load({ answer = "plan", ultra = true } = {}) {
  const handlers: Record<string, (event: any, ctx: any) => any> = {};
  let definition: any;
  neonHelium({
    on: (name: string, handler: any) => (handlers[name] = handler),
    registerVirtualModel: (d: any) => (definition = d),
  } as any);
  const ctx = {
    hasUI: false,
    model: { provider: "router", id: "neon-helium" },
    modelRegistry: {
      find: (provider: string, id: string) => ({ provider, id }),
      hasConfiguredAuth: (model: any) => ultra || model.provider !== "google-ai-ultra",
      getModelsOfType: () => (answer ? [{ provider: "omlx", id: "local" }] : []),
      streamSimple: () => ({ result: async () => reply(answer) }),
    },
  };
  let state: any;
  let lastThinkingLevel: string | undefined;
  const route = async (reason: string, messages: any[], thinkingLevel = "high", failed?: any) => {
    const result = await definition.route({ reason, messages, state, thinkingLevel, failed }, ctx);
    if (reason !== "direct") state = result.state;
    lastThinkingLevel = result.thinkingLevel;
    return `${result.model.provider}/${result.model.id}`;
  };
  return {
    route,
    phase: () => state.phase,
    thinkingLevel: () => lastThinkingLevel,
    thinkingLevels: () => definition.thinkingLevels,
    emit: (name: string, event: any = {}) => handlers[name](event, ctx),
    prompt: (messagesOrFirst: any, ...rest: any[]) => {
      handlers.before_agent_start({}, ctx);
      return route("user", [messagesOrFirst, ...rest]);
    },
    promptWithLevel: (thinkingLevel: string, ...messages: any[]) => {
      handlers.before_agent_start({}, ctx);
      return route("user", messages, thinkingLevel);
    },
    edit: () => handlers.tool_execution_end({ toolName: "edit", isError: false }, ctx),
    settle: () => handlers.agent_before_settle({ outcome: "completed", entries: [] }, ctx),
  };
}

const NEON = "google-ai-ultra/gemini-4-neon";
const HELIUM = "google-ai-ultra/gemini-helium";

describe("neon-helium", () => {
  it("plans on Neon, builds on Helium after the first edit, then reviews on Neon", async () => {
    const pi = load();
    assert.equal(await pi.prompt(user("add a flag")), NEON);
    assert.equal(pi.thinkingLevel(), "high");
    assert.equal(await pi.route("continuation", [user("add a flag"), toolResult]), NEON);
    pi.edit();
    assert.equal(await pi.route("continuation", [user("add a flag"), toolResult]), HELIUM);
    assert.equal(pi.thinkingLevel(), "medium");
    assert.equal(pi.settle().continue, true);
    assert.equal(await pi.route("continuation", [user("add a flag"), reply("done"), user("review")]), NEON);
    assert.equal(pi.phase(), "review");
    assert.equal(pi.thinkingLevel(), "high");
    assert.equal(pi.settle(), undefined);
  });

  it("keeps review fixes on Neon and settles after one review", async () => {
    const pi = load();
    await pi.prompt(user("add a flag"));
    pi.edit();
    assert.equal(await pi.route("continuation", [user("x"), toolResult]), HELIUM);
    assert.equal(pi.settle().continue, true);
    assert.equal(await pi.route("continuation", [user("x"), reply("done")]), NEON);
    assert.equal(pi.phase(), "review");
    pi.edit();
    assert.equal(await pi.route("continuation", [user("x"), toolResult]), NEON);
    assert.equal(pi.phase(), "review");
    assert.equal(pi.settle(), undefined);
  });

  it("keeps quick work on Helium, reviewed only when it grows", async () => {
    const pi = load({ answer: "quick" });
    assert.equal(await pi.prompt(user("set the limit to 7")), HELIUM);
    pi.edit();
    pi.edit();
    assert.equal(pi.settle(), undefined);
    pi.edit();
    assert.equal(pi.settle().continue, true);
  });

  it("routes direct requests to Helium at low thinking", async () => {
    const pi = load();
    assert.equal(await pi.route("direct", [user("summarize")], "xhigh"), HELIUM);
    assert.equal(pi.thinkingLevel(), "low");
  });

  it("exposes low/medium/high/xhigh and caps build/quick at medium", async () => {
    const pi = load();
    assert.deepEqual(pi.thinkingLevels(), ["low", "medium", "high", "xhigh"]);
    for (const level of ["low", "medium", "high", "xhigh"]) {
      assert.equal(await pi.promptWithLevel(level, user("add a flag")), NEON);
      assert.equal(pi.thinkingLevel(), level);
      pi.edit();
      assert.equal(await pi.route("continuation", [user("add a flag"), toolResult], level), HELIUM);
      assert.equal(pi.thinkingLevel(), level === "low" ? "low" : "medium");
      assert.equal(pi.settle().continue, true);
      assert.equal(await pi.route("continuation", [user("add a flag"), reply("done")], level), NEON);
      assert.equal(pi.thinkingLevel(), level);
    }

    const quick = load({ answer: "quick" });
    assert.equal(await quick.promptWithLevel("xhigh", user("where is it?")), HELIUM);
    assert.equal(quick.thinkingLevel(), "medium");
    assert.equal(await quick.promptWithLevel("high", user("where is it?")), HELIUM);
    assert.equal(quick.thinkingLevel(), "medium");
    assert.equal(await quick.promptWithLevel("low", user("where is it?")), HELIUM);
    assert.equal(quick.thinkingLevel(), "low");
  });

  it("starts a go-ahead on Helium only when something was proposed", async () => {
    assert.equal(await load({ answer: "build" }).prompt(user("a"), reply("I propose…"), user("go ahead")), HELIUM);
    assert.equal(await load({ answer: "build" }).prompt(user("go ahead")), NEON);
  });

  it("plans when the local classifier is missing", async () => {
    assert.equal(await load({ answer: "" }).prompt(user("where is it?")), NEON);
  });

  it("keeps the phase when the user steers a running turn", async () => {
    const pi = load();
    await pi.prompt(user("add a flag"));
    pi.edit();
    await pi.route("continuation", [user("add a flag"), toolResult]);
    assert.equal(await pi.route("user", [user("add a flag"), toolResult, user("call it --json")]), HELIUM);
  });

  it("resets turn flags on session_start and session_tree", async () => {
    for (const eventName of ["session_start", "session_tree"]) {
      const pi = load();
      await pi.prompt(user("add a flag"));
      pi.edit();
      assert.equal(pi.settle().continue, true);
      pi.emit(eventName);
      assert.equal(await pi.route("continuation", [user("x"), toolResult]), NEON);
      assert.equal(pi.phase(), "plan");
      assert.equal(pi.settle(), undefined);
    }

    const quick = load({ answer: "quick" });
    await quick.prompt(user("tweak"));
    quick.edit();
    quick.edit();
    quick.emit("session_start");
    await quick.prompt(user("tweak again"));
    quick.edit();
    assert.equal(quick.settle(), undefined);
  });

  it("parses Google's Resets in durations and uses them for Ultra backoff", async () => {
    assert.equal(parseResetDelayMs("Resets in 12d 4h."), (12 * 1440 + 4 * 60) * 60_000);
    assert.equal(parseResetDelayMs("Resets in 5h 18m."), (5 * 60 + 18) * 60_000);
    assert.equal(parseResetDelayMs("Resets in 7m."), 7 * 60_000);
    assert.equal(parseResetDelayMs("429 rate limit"), undefined);
    assert.equal(parseResetDelayMs("Resets in 0m."), undefined);
    assert.equal(parseResetDelayMs(undefined), undefined);

    const realNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    try {
      const pi = load();
      await pi.prompt(user("add a flag"));
      const message = { role: "assistant", stopReason: "error", provider: "google-ai-ultra", model: "gemini-4-neon" };
      const allowance = "429 You've reached your monthly Google AI Ultra allowance in third-party apps. Resets in 2h.";
      pi.emit("message_end", { message: { ...message, errorMessage: allowance } });
      now += 31 * 60_000;
      assert.equal(await pi.prompt(user("still down")), "google/gemini-4-neon");
      now += 90 * 60_000;
      assert.equal(await pi.prompt(user("back")), NEON);
    } finally {
      Date.now = realNow;
    }
  });

  it("switches to the API key when the Ultra allowance is used up", async () => {
    const pi = load();
    await pi.prompt(user("add a flag"));
    const message = { role: "assistant", stopReason: "error", provider: "google-ai-ultra", model: "gemini-4-neon" };
    const allowance = "429 You've reached your monthly Google AI Ultra allowance in third-party apps.";
    assert.equal(pi.emit("message_end", { message: { ...message, errorMessage: "429 rate limit" } }), undefined);
    const { errorMessage } = pi.emit("message_end", { message: { ...message, errorMessage: allowance } }).message;
    assert.doesNotMatch(errorMessage, /reached your monthly/);
    assert.equal(await pi.route("retry", [user("add a flag")]), "google/gemini-4-neon");
    assert.equal(await pi.prompt(user("another")), "google/gemini-4-neon");
    assert.equal(await load({ ultra: false }).prompt(user("add a flag")), "google/gemini-4-neon");
  });

  it("adds the placeholder signature only to unsigned first calls", () => {
    const call = { functionCall: {} };
    const signed = { role: "model", parts: [{ functionCall: {}, thoughtSignature: "abc" }, call] };
    assert.equal(signToolCalls({ contents: [signed] }), undefined);
    assert.equal(signToolCalls({ input: [] }), undefined);
    const out: any = signToolCalls({ contents: [{ role: "model", parts: [{ text: "hi" }, call, call] }] });
    assert.deepEqual(
      out.contents[0].parts.map((p: any) => p.thoughtSignature),
      [undefined, "skip_thought_signature_validator", undefined],
    );
  });

  it("retries Helium malformed responses on Neon until the next prompt or review", async () => {
    const pi = load();
    const malformed = "Model generated a malformed response that could not be parsed. Please retry the request.";
    await pi.prompt(user("add a flag"));
    pi.edit();
    assert.equal(await pi.route("continuation", [user("add a flag"), toolResult]), HELIUM);
    const rewritten = pi.emit("message_end", {
      message: {
        role: "assistant",
        stopReason: "error",
        provider: "google-ai-ultra",
        model: "gemini-helium",
        errorMessage: malformed,
      },
    });
    assert.match(rewritten.message.errorMessage, /provider stopped with: malformed_response/i);
    assert.equal(await pi.route("retry", [user("add a flag"), toolResult]), NEON);
    assert.equal(pi.thinkingLevel(), "high");
    assert.equal(await pi.route("continuation", [user("add a flag"), toolResult]), NEON);
    assert.equal(pi.thinkingLevel(), "high");
    assert.equal(pi.settle().continue, true);

    await pi.prompt(user("next task"));
    pi.edit();
    assert.equal(await pi.route("continuation", [user("next task"), toolResult]), HELIUM);
  });

  it("clears Helium escalation on session_start and session_tree", async () => {
    const malformed = "Model generated a malformed response that could not be parsed. Please retry the request.";
    for (const eventName of ["session_start", "session_tree"]) {
      const pi = load();
      await pi.prompt(user("add a flag"));
      pi.edit();
      pi.emit("message_end", {
        message: {
          role: "assistant",
          stopReason: "error",
          provider: "google-ai-ultra",
          model: "gemini-helium",
          errorMessage: malformed,
        },
      });
      pi.emit(eventName);
      assert.equal(await pi.route("continuation", [user("x"), toolResult]), NEON);
      pi.edit();
      assert.equal(await pi.route("continuation", [user("x"), toolResult]), HELIUM);
    }
  });

  it("rewrites Neon malformed responses without escalating future Helium builds", async () => {
    const pi = load();
    const malformed = "Model generated a malformed response that could not be parsed. Please retry the request.";
    await pi.prompt(user("add a flag"));
    const rewritten = pi.emit("message_end", {
      message: {
        role: "assistant",
        stopReason: "error",
        provider: "google-ai-ultra",
        model: "gemini-4-neon",
        errorMessage: malformed,
      },
    });
    assert.match(rewritten.message.errorMessage, /provider stopped with: malformed_response/i);
    pi.edit();
    assert.equal(await pi.route("continuation", [user("add a flag"), toolResult]), HELIUM);
  });

  it("escalates to Neon when route() receives a failed Helium malformed response", async () => {
    const pi = load();
    const malformed = "Model generated a malformed response that could not be parsed. Please retry the request.";
    await pi.prompt(user("add a flag"));
    pi.edit();
    assert.equal(await pi.route("continuation", [user("add a flag"), toolResult]), HELIUM);
    assert.equal(
      await pi.route("retry", [user("add a flag"), toolResult], "high", {
        model: { provider: "google-ai-ultra", id: "gemini-helium" },
        message: { stopReason: "error", errorMessage: malformed },
      }),
      NEON,
    );
    assert.equal(pi.thinkingLevel(), "high");
  });
});
