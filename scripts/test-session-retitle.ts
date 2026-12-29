import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  cleanTitle,
  driftState,
  firstTaskPrompt,
  lastAssistantReply,
  lastAutoName,
  loadTitleConfig,
  recentTaskPrompts,
  refinedNames,
  retitleConfigured,
  titleRequest,
} from "../home/dot_pi/agent/extensions/session-retitle.ts";

const message = (role: string, text: string) => ({
  type: "message",
  message: { role, content: [{ type: "text", text }] },
});
const custom = (customType: string, data: unknown) => ({ type: "custom", customType, data });
const entries = (...list: unknown[]) => list as never;

describe("session-retitle config", () => {
  it("only retitles when the local title model is configured", () => {
    const dir = mkdtempSync(join(tmpdir(), "session-retitle-"));
    try {
      assert.equal(retitleConfigured(loadTitleConfig(dir)), false);
      mkdirSync(join(dir, "configs"));
      writeFileSync(
        join(dir, "configs", "session-name.json"),
        JSON.stringify({ autoName: "heuristic", llmModel: "x/y" }),
      );
      assert.equal(retitleConfigured(loadTitleConfig(dir)), false);
      writeFileSync(join(dir, "configs", "session-name.json"), JSON.stringify({ autoName: "llm", llmModel: "x/y" }));
      const config = loadTitleConfig(dir);
      assert.equal(retitleConfigured(config), true);
      assert.equal(config.llmMaxWords, 6);
      assert.equal(config.heuristicMaxLength, 60);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("session-retitle inputs", () => {
  it("finds the first task prompt, skipping short ones and skill blocks", () => {
    const branch = entries(
      message("user", "ok"),
      message("user", '<skill name="review" location="/x">\nbody\n</skill>\n\nfix the login redirect'),
      message("user", "second prompt"),
    );
    assert.equal(firstTaskPrompt(branch), "fix the login redirect");
    assert.equal(firstTaskPrompt(entries(message("user", "hi there"))), undefined);
  });

  it("uses the last text reply", () => {
    const branch = entries(
      message("user", "do the thing"),
      message("assistant", "first draft"),
      { type: "message", message: { role: "assistant", content: [] } },
      message("assistant", "Done: it landed."),
    );
    assert.equal(lastAssistantReply(branch), "Done: it landed.");
  });

  it("asks for a title from the prompt and the final reply", () => {
    const { systemPrompt, body } = titleRequest("pick up items 1-3", "Landed the fixes.", 6);
    assert.match(systemPrompt, /at most 6 words/);
    assert.match(body, /User's prompt:\npick up items 1-3/);
    assert.match(body, /Agent's final reply:\nLanded the fixes\./);
  });

  it("cleans the model's title", () => {
    assert.equal(cleanTitle("**Fix login redirect**.", 60), "Fix login redirect");
    assert.equal(cleanTitle('# "MTR nav"\nmore', 60), "MTR nav");
    assert.equal(cleanTitle("a".repeat(20), 10), "aaaaaaaaa…");
    assert.equal(cleanTitle("  ", 60), null);
  });
});

describe("session title entries", () => {
  it("tracks auto and refined names", () => {
    const branch = entries(custom("session-name-auto", { name: "Retrieve next items session" }));
    assert.equal(lastAutoName(branch), "Retrieve next items session");
    assert.deepEqual(refinedNames(branch), []);
  });

  it("collects the latest task prompts and the one being sent", () => {
    const branch = entries(
      message("user", "fix the login redirect"),
      message("user", "ok"),
      message("user", "add a logout button"),
      message("user", "style the settings page"),
    );
    assert.deepEqual(recentTaskPrompts(branch, "rotate the api keys"), [
      "add a logout button",
      "style the settings page",
      "rotate the api keys",
    ]);
    assert.deepEqual(recentTaskPrompts(branch, "style the settings page").length, 3);
    assert.deepEqual(recentTaskPrompts(branch, "land it"), []);
  });

  it("remembers drift only for the current title", () => {
    const branch = entries(custom("session-title-drift", { title: "Login", pending: "Api keys", misses: 1 }));
    assert.deepEqual(driftState(branch, "Login"), { title: "Login", pending: "Api keys", misses: 1 });
    assert.deepEqual(driftState(branch, "Other"), { title: "Other", pending: "", misses: 0 });
  });
});
