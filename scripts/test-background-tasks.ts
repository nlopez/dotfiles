import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";

// The extension imports Pi, which only resolves when Pi loads it.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== "@earendil-works/pi-coding-agent") return next(specifier, context);
    return {
      url: "data:text/javascript,export const createBashToolDefinition = () => { throw new Error('Pi is not loaded'); };",
      shortCircuit: true,
    };
  },
});
const { age, groupAlive, recordPgid, statusText } = await import("../home/dot_pi/agent/extensions/background-tasks.ts");

const task = { pgid: 1, command: "just land", model: "claude-opus-5-6", startedAt: 0 };

describe("background-tasks", () => {
  it("labels the footer with a count and the models that left tasks", () => {
    assert.equal(statusText([]), undefined);
    assert.equal(statusText([task]), "⚙ 1 background (claude-opus-5-6)");
    assert.equal(
      statusText([task, { ...task, pgid: 2 }, { ...task, pgid: 3, model: "claude-sonnet-5-5" }]),
      "⚙ 3 background (claude-opus-5-6, claude-sonnet-5-5)",
    );
  });

  it("formats task age", () => {
    assert.equal(age(0), "0s");
    assert.equal(age(59_999), "59s");
    assert.equal(age(90_000), "1m");
    assert.equal(age(3_900_000), "1h05m");
  });

  it("sees a process group alive until its last member exits", async () => {
    const child = spawn("sleep", ["0.3"], { detached: true, stdio: "ignore" });
    const pgid = child.pid!;
    assert.equal(groupAlive(pgid), true);
    await new Promise((done) => child.once("exit", done));
    // The zombie is unreaped for a moment; once reaped, the group is gone.
    const deadline = Date.now() + 2_000;
    while (groupAlive(pgid) && Date.now() < deadline) await new Promise((done) => setTimeout(done, 20));
    assert.equal(groupAlive(pgid), false);
  });

  it("records the shell's pid before the command and hides the variable", async () => {
    const child = spawn("/bin/bash", ["-c", recordPgid("echo var=[$PI_BASH_PGID_FILE]; exit 3")], {
      env: { ...process.env, PI_BASH_PGID_FILE: "/tmp/pi-bash-pgid-test" },
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    const code = await new Promise((done) => child.once("exit", done));
    assert.equal(out.trim(), "var=[]");
    assert.equal(code, 3);
  });
});
