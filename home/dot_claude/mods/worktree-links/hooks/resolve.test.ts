import { expect, test } from "claude-code/testing";
import { linkWorkedPaths, linkWorkedPathsSync, workedPaths } from "./resolve";

const HOME = "/home/me";
const MAIN = `${HOME}/src/acme/sdp`;
const WT = `${HOME}/src/.worktrees/acme/sdp.spike`;
const ON_DISK = new Set([
  `${MAIN}/README.md`,
  `${WT}/terraform/docs/stack.md`,
  `${WT}/terraform/ci.hcl`,
  `${WT}/emulator/up.sh`,
  `${WT}/.git`,
  `${HOME}/notes/todo.md`,
  "/etc/hosts.conf",
]);

const ctx = (files: string[], dirs: string[]) => ({
  cwd: MAIN,
  home: HOME,
  files,
  dirs,
  exists: async (p: string) => ON_DISK.has(p),
});

const url = (p: string) => `file://${p}`;

test("a path from a file a tool touched links to that file", async () => {
  const out = await linkWorkedPaths(
    "Open `docs/stack.md:69` and docs/stack.md.",
    ctx([`${WT}/terraform/docs/stack.md`], []),
  );
  expect(out).toBe(
    `Open [\`docs/stack.md:69\`](${url(`${WT}/terraform/docs/stack.md`)}) and ` +
      `[docs/stack.md](${url(`${WT}/terraform/docs/stack.md`)}).`,
  );
});

test("a path under a directory a command ran in, or its parents, links there", async () => {
  const out = await linkWorkedPaths(
    "Edited `ci.hcl` and `terraform/ci.hcl`; ran emulator/up.sh",
    ctx([], [`${WT}/terraform`]),
  );
  expect(out).toBe(
    `Edited \`ci.hcl\` and [\`terraform/ci.hcl\`](${url(`${WT}/terraform/ci.hcl`)}); ` +
      `ran [emulator/up.sh](${url(`${WT}/emulator/up.sh`)})`,
  );
});

test("paths that resolve where they are, or nowhere, stay as written", async () => {
  const text = [
    "`README.md` and docs/README.md",
    "`docs/missing.md`, origin/main, spike/prtest42-aws-emulator, owner/repo#12",
    "`/abs/x.md`, `~/notes.md`, `<dir>/x.md`, `src/*.py`, cavm-aws/.../rms.go",
    "[docs/stack.md](https://example.com/docs/stack.md) https://example.com/docs/stack.md",
    "```sh\ncat docs/stack.md\n```",
  ].join("\n");
  expect(await linkWorkedPaths(text, ctx([`${WT}/terraform/docs/stack.md`], [WT]))).toBe(text);
});

test("an edited worktree file wins over the main checkout's copy", async () => {
  const edited = `${WT}/README.md`;
  expect(await linkWorkedPaths("see sub/README.md", ctx([], []))).toBe("see sub/README.md");
  const c = { ...ctx([`${WT}/sub/README.md`], []), exists: async () => true };
  expect(await linkWorkedPaths("see sub/README.md", c)).toBe(`see [sub/README.md](${url(`${WT}/sub/README.md`)})`);
  const own = ctx([`${MAIN}/sub/README.md`, edited], []);
  expect(await linkWorkedPaths("see sub/README.md", own)).toBe("see sub/README.md");
});

test("a file name after ./ or ../ links to the file a tool touched", async () => {
  const out = await linkWorkedPaths(
    "Run ./mute.sh --dry-run, then `../mute.sh`; mute.sh alone stays.",
    ctx(["/tmp/mute.sh"], []),
  );
  expect(out).toBe(
    `Run [./mute.sh](${url("/tmp/mute.sh")}) --dry-run, then ` +
      `[\`../mute.sh\`](${url("/tmp/mute.sh")}); mute.sh alone stays.`,
  );
});

test("the newest touched file wins", async () => {
  const older = `${MAIN}/terraform/docs/stack.md`;
  const out = await linkWorkedPaths("docs/stack.md", ctx([`${WT}/terraform/docs/stack.md`, older], []));
  expect(out).toBe(`[docs/stack.md](${url(`${WT}/terraform/docs/stack.md`)})`);
});

test("rewriting twice changes nothing more", async () => {
  const c = ctx([`${WT}/terraform/docs/stack.md`], []);
  const once = await linkWorkedPaths("see `docs/stack.md`", c);
  expect(await linkWorkedPaths(once, c)).toBe(once);
});

test("worked paths come newest first from file arguments and cd / -C directories", () => {
  const calls = [
    { file_path: `${WT}/a.md` },
    { command: `cd ${WT}/terraform && make` },
    { command: `git -C ~/src/.worktrees/acme/sdp.other status; ls -l rel/dir` },
    { pattern: "x", path: `${WT}/emulator` },
    { file_path: `${WT}/b.md` },
  ];
  expect(workedPaths(calls, { home: HOME })).toEqual({
    files: [`${WT}/b.md`, `${WT}/emulator`, `${WT}/a.md`],
    dirs: [`${WT}/emulator`, `${HOME}/src/.worktrees/acme/sdp.other`, `${WT}/terraform`],
  });
});

test("relative tool arguments resolve against the cwd (Pi's path, Antigravity's Path)", () => {
  expect(
    workedPaths([{ path: "docs/a.md" }, { Path: "/abs/b.md" }, { CommandLine: "cd sub && ls" }], { cwd: WT }),
  ).toEqual({
    files: [`/abs/b.md`, `${WT}/docs/a.md`],
    dirs: [`${WT}/sub`, `/abs/b.md`, `${WT}/docs/a.md`],
  });
});

test("the sync form links the same way", () => {
  const files = [`${WT}/terraform/docs/stack.md`];
  const out = linkWorkedPathsSync("see `docs/stack.md`", {
    cwd: MAIN,
    home: HOME,
    files,
    dirs: [],
    exists: (p) => ON_DISK.has(p),
  });
  expect(out).toBe(`see [\`docs/stack.md\`](${url(files[0])})`);
});

test("absolute paths show from their worktree root, or ~, and link to the full path", async () => {
  const text = [
    `Open \`${WT}/terraform/docs/stack.md:69\` or ${WT}/emulator/up.sh.`,
    "See ~/notes/todo.md and /etc/hosts.conf; gone: /home/me/src/old/x.md",
  ].join("\n");
  expect(await linkWorkedPaths(text, ctx([], []))).toBe(
    [
      `Open [\`terraform/docs/stack.md:69\`](${url(`${WT}/terraform/docs/stack.md`)}) or ` +
        `[emulator/up.sh](${url(`${WT}/emulator/up.sh`)}).`,
      `See [~/notes/todo.md](${url(`${HOME}/notes/todo.md`)}) and /etc/hosts.conf; gone: /home/me/src/old/x.md`,
    ].join("\n"),
  );
});
