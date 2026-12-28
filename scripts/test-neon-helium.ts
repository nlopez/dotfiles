import assert from "node:assert/strict";
import { describe, it } from "node:test";
import neonHelium, { signToolCalls } from "../home/dot_pi/agent/extensions/neon-helium.ts";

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
  const route = async (reason: string, messages: any[]) => {
    const result = await definition.route({ reason, messages, state }, ctx);
    if (reason !== "direct") state = result.state;
    lastThinkingLevel = result.thinkingLevel;
    return `${result.model.provider}/${result.model.id}`;
  };
  return {
    route,
    phase: () => state.phase,
    thinkingLevel: () => lastThinkingLevel,
    emit: (name: string, event: any = {}) => handlers[name](event, ctx),
    prompt: (...messages: any[]) => {
      handlers.before_agent_start({}, ctx);
      return route("user", messages);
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

  it("hands a review fix to Helium and stops after two reviews", async () => {
    const pi = load();
    await pi.prompt(user("add a flag"));
    pi.edit();
    for (let review = 0; review < 2; review++) {
      assert.equal(await pi.route("continuation", [user("x"), toolResult]), HELIUM);
      assert.equal(pi.settle().continue, true);
      assert.equal(await pi.route("continuation", [user("x"), reply("done")]), NEON);
      pi.edit();
    }
    assert.equal(await pi.route("continuation", [user("x"), toolResult]), HELIUM);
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
});
