import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";

// The extension imports Pi modules that only resolve when Pi loads it.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@earendil-works/pi-coding-agent") {
      return {
        url: "data:text/javascript,export class CustomEditor {}",
        shortCircuit: true,
      };
    }
    if (specifier === "@earendil-works/pi-tui") {
      return {
        url: "data:text/javascript,export const visibleWidth = (s) => Array.from(s).length;",
        shortCircuit: true,
      };
    }
    return next(specifier, context);
  },
});

const {
  enhanceModelSelectList,
  isModelArgumentContext,
  modelPrimaryColumnWidth,
  patchEditorAutocomplete,
  truncateModelId,
} = await import("../home/dot_pi/agent/extensions/model-autocomplete.ts");

const FIREWORKS_1017 = "accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast";
const FIREWORKS_1214 = "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast";
const OPENROUTER_BASE = "~deepseek/deepseek-flash-latest";
const OPENROUTER_TEE = "~deepseek/deepseek-flash-latest:tee";

const item = (label: string, description?: string) => ({ value: label, label, description });

describe("isModelArgumentContext", () => {
  it("matches /model argument completion on the first line", () => {
    assert.equal(isModelArgumentContext(["/model "], 0, 7, ""), true);
    assert.equal(isModelArgumentContext(["/model deepseek"], 0, 15, "deepseek"), true);
    assert.equal(isModelArgumentContext(["/model latest ultrafast deeksee"], 0, 31, "latest ultrafast deeksee"), true);
    assert.equal(isModelArgumentContext(["  /model fireworks/accounts"], 0, 27, "fireworks/accounts"), true);
  });

  it("ignores slash command names, other commands, later lines, and @file prefixes", () => {
    assert.equal(isModelArgumentContext(["/mo"], 0, 3, "/mo"), false);
    assert.equal(isModelArgumentContext(["/model"], 0, 6, "/model"), false);
    assert.equal(isModelArgumentContext(["/thinking high"], 0, 14, "high"), false);
    assert.equal(isModelArgumentContext(["/model foo", "bar"], 1, 3, "bar"), false);
    assert.equal(isModelArgumentContext(["/model @foo"], 0, 11, "@foo"), false);
  });
});

describe("modelPrimaryColumnWidth", () => {
  it("fits the full 61-char model ID on 120-col and 80-col terminals", () => {
    const items = [item(FIREWORKS_1214, "fireworks")];
    assert.equal(modelPrimaryColumnWidth(items, 120), 63);
    assert.equal(modelPrimaryColumnWidth(items, 80), 63);
  });

  it("reserves room for the provider column when terminal width is tight", () => {
    const items = [item(FIREWORKS_1214, "fireworks")];
    assert.equal(modelPrimaryColumnWidth(items, 65), 50);
  });

  it("keeps short model lists tightly aligned", () => {
    const items = [item("gpt-5", "openai"), item("claude-opus-5-6", "anthropic")];
    assert.equal(modelPrimaryColumnWidth(items, 120), 17);
  });

  it("returns the desired width without descriptions or at narrow widths", () => {
    assert.equal(modelPrimaryColumnWidth([item(FIREWORKS_1214)], 65), 63);
    assert.equal(modelPrimaryColumnWidth([item(FIREWORKS_1214, "fireworks")], 40), 63);
  });
});

describe("truncateModelId", () => {
  it("returns the full model ID when it fits", () => {
    assert.equal(truncateModelId(FIREWORKS_1214, FIREWORKS_1214.length), FIREWORKS_1214);
    assert.equal(truncateModelId(OPENROUTER_TEE, 40), OPENROUTER_TEE);
  });

  it("preserves the trailing /segment when truncating slash-delimited IDs", () => {
    assert.equal(truncateModelId(FIREWORKS_1214, 48), "accounts/fir…/deepseek-v4p1-flash-1214-ultrafast");
    assert.equal(truncateModelId(OPENROUTER_TEE, 30), "~de…/deepseek-flash-latest:tee");
  });

  it("keeps similar OpenRouter variants distinguishable at width 30", () => {
    const base = truncateModelId(OPENROUTER_BASE, 30);
    const tee = truncateModelId(OPENROUTER_TEE, 30);
    assert.notEqual(base, tee);
    assert.ok(base.endsWith("/deepseek-flash-latest"));
    assert.ok(tee.endsWith("/deepseek-flash-latest:tee"));
    assert.equal(Array.from(base).length, 30);
    assert.equal(Array.from(tee).length, 30);
  });

  it("falls back to 25%/75% middle truncation when there is no slash or segment is too long", () => {
    assert.equal(truncateModelId("abcdefghijklmnopqrst", 13), "abc…lmnopqrst");
    assert.equal(truncateModelId(`org/${"x".repeat(30)}`, 13), "org…xxxxxxxxx");
  });

  it("handles edge widths 0, 1, and 2", () => {
    assert.equal(truncateModelId(FIREWORKS_1017, 0), "");
    assert.equal(truncateModelId(FIREWORKS_1017, 1), "…");
    assert.equal(truncateModelId(FIREWORKS_1017, 2), "…t");
  });
});

describe("patchEditorAutocomplete and enhanceModelSelectList", () => {
  it("computes layout from the visible range and leaves non-/model lists untouched", () => {
    const longItem = item(FIREWORKS_1214, "fireworks");
    const shortItem = item("gpt-5", "openai");
    const makeList = (filteredItems: (typeof longItem)[], range: { startIndex: number; endIndex: number }) => ({
      filteredItems,
      layout: undefined as Record<string, unknown> | undefined,
      getVisibleRange: () => range,
      render(width: number) {
        return [`w=${width}`];
      },
    });

    let line = "/model deepseek";
    let cursorCol = line.length;
    const editor = {
      getLines: () => [line],
      getCursor: () => ({ line: 0, col: cursorCol }),
      createAutocompleteList: (_prefix: string, items: (typeof longItem)[]) =>
        makeList(items, { startIndex: 0, endIndex: 1 }),
    };

    patchEditorAutocomplete(editor);
    patchEditorAutocomplete(editor);

    const modelList = editor.createAutocompleteList("deepseek", [shortItem, longItem]);
    modelList.render(120);
    assert.equal(modelList.layout?.minPrimaryColumnWidth, 12);
    assert.equal(modelList.layout?.maxPrimaryColumnWidth, 12);
    assert.equal(typeof modelList.layout?.truncatePrimary, "function");

    // Shift visible range to include the long Fireworks item and confirm width updates.
    modelList.getVisibleRange = () => ({ startIndex: 1, endIndex: 2 });
    modelList.render(120);
    assert.equal(modelList.layout?.minPrimaryColumnWidth, 63);
    assert.equal(modelList.layout?.maxPrimaryColumnWidth, 63);

    line = "/thinking ";
    cursorCol = line.length;
    const thinkingList = editor.createAutocompleteList("", [shortItem, longItem]);
    thinkingList.render(120);
    assert.equal(thinkingList.layout, undefined);

    line = "/mo";
    cursorCol = line.length;
    const slashList = editor.createAutocompleteList("/mo", [shortItem, longItem]);
    slashList.render(120);
    assert.equal(slashList.layout, undefined);
  });

  it("is a no-op for invalid list targets", () => {
    assert.doesNotThrow(() => enhanceModelSelectList(null));
    assert.doesNotThrow(() => enhanceModelSelectList({}));
  });
});
