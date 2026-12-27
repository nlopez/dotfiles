/**
 * Shows what the model's bash commands left running, such as `nohup just land &`:
 * a count in the footer, and `/tasks` for each one's command, processes and output.
 *
 * Pi starts every bash command as the leader of its own process group, and
 * background jobs stay in that group. A group that still has members after the
 * command returns is a background task. Processes that leave the group (setsid,
 * daemons) aren't seen.
 *
 * Commands run from codemode scripts count too: they use the same bash tool.
 */
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBashToolDefinition, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

export type Task = { pgid: number; command: string; model: string; startedAt: number };

const STATUS_KEY = "background-tasks";
const POLL_MS = 2_000;
const TAIL_BYTES = 4_096;
const TAIL_LINES = 15;
const PGID_FILE_VAR = "PI_BASH_PGID_FILE";

/** Whether any live process is in the group. Zombies don't count: macOS answers EPERM for them. */
export function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Makes the shell record its pid, which is also its process group, before it runs the command. */
export function recordPgid(command: string): string {
  return `echo $$ >"$${PGID_FILE_VAR}"; unset ${PGID_FILE_VAR}; ${command}`;
}

export function age(ms: number): string {
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return `${Math.max(0, Math.floor(ms / 1000))}s`;
  return mins < 60 ? `${mins}m` : `${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, "0")}m`;
}

export function statusText(tasks: readonly Task[]): string | undefined {
  if (tasks.length === 0) return undefined;
  const models = [...new Set(tasks.map((t) => t.model))].join(", ");
  return `⚙ ${tasks.length} background (${models})`;
}

function run(cmd: string, args: string[]): Promise<string> {
  // lsof exits 1 when any part of its query matched nothing, so keep stdout whatever the exit code.
  return new Promise((done) => execFile(cmd, args, { timeout: 3_000 }, (_err, stdout) => done(stdout)));
}

/** The regular files the group's processes write stdout to. */
async function outputFiles(pgid: number): Promise<string[]> {
  const out = await run("lsof", ["-a", "-g", String(pgid), "-d", "1", "-Fn"]);
  const paths = new Set(out.split("\n").flatMap((line) => (line.startsWith("n/") ? [line.slice(1)] : [])));
  const files: string[] = [];
  for (const path of paths) {
    if (
      await stat(path)
        .then((s) => s.isFile())
        .catch(() => false)
    )
      files.push(path);
  }
  return files;
}

async function tail(path: string): Promise<string> {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const length = Math.min(size, TAIL_BYTES);
    const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, size - length);
    const text = buffer
      .toString("utf8", 0, bytesRead)
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|[\x00-\x08\x0b-\x1f\x7f]/g, "");
    return text.trimEnd().split("\n").slice(-TAIL_LINES).join("\n");
  } finally {
    await file.close();
  }
}

export async function describeTask(task: Task): Promise<string> {
  const [ps, files] = await Promise.all([run("ps", ["-axo", "pgid=,pid=,etime=,command="]), outputFiles(task.pgid)]);
  const processes = ps.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    return match && Number(match[1]) === task.pgid ? [`  ${match[2].slice(0, 200)}`] : [];
  });
  const sections = [
    `${task.model}, started ${age(Date.now() - task.startedAt)} ago`,
    task.command,
    processes.length > 0 ? `Processes:\n${processes.join("\n")}` : "Finished.",
  ];
  for (const path of files) {
    sections.push(`${path}:\n${await tail(path).catch((err) => `(unreadable: ${err.message})`)}`);
  }
  return sections.join("\n\n");
}

/** Outlives /reload and session switches, as the tasks do. */
const shared = globalThis as { __piBackgroundTasks?: Map<number, Task> };

export default function (pi: ExtensionAPI) {
  // Git Bash's $$ is not a Windows pid, and Windows has no process groups.
  if (process.platform === "win32") return;

  const tasks = (shared.__piBackgroundTasks ??= new Map<number, Task>());
  let model = "";
  let timer: ReturnType<typeof setInterval> | undefined;

  const refresh = (ctx: ExtensionContext) => {
    for (const pgid of tasks.keys()) if (!groupAlive(pgid)) tasks.delete(pgid);
    if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, statusText([...tasks.values()]));
    if (tasks.size === 0) {
      clearInterval(timer);
      timer = undefined;
    } else if (!timer) {
      timer = setInterval(() => refresh(ctx), POLL_MS);
      timer.unref();
    }
  };

  const base = createBashToolDefinition(process.cwd());
  pi.registerTool({
    ...base,
    async execute(id, params, signal, onUpdate, ctx) {
      const startedAt = Date.now();
      const startedBy = model || ctx.model?.id || "unknown model";
      const dir = mkdtempSync(join(tmpdir(), "pi-bash-pgid-"));
      const file = join(dir, "pgid");
      const bash = createBashToolDefinition(ctx.cwd, {
        spawnHook: (spawn) => ({
          ...spawn,
          command: recordPgid(spawn.command),
          env: { ...spawn.env, [PGID_FILE_VAR]: file },
        }),
      });
      try {
        return await bash.execute(id, params, signal, onUpdate, ctx);
      } finally {
        let pgid = 0;
        try {
          pgid = Number.parseInt(readFileSync(file, "utf8"), 10);
        } catch {
          // The shell never started.
        }
        rmSync(dir, { recursive: true, force: true });
        if (pgid > 1 && groupAlive(pgid)) {
          tasks.set(pgid, { pgid, command: params.command, model: startedBy, startedAt });
          refresh(ctx);
        }
      }
    },
  });

  // The model that answered. For router models, ctx.model is only the router.
  pi.on("message_end", (event) => {
    if (event.message.role === "assistant") model = event.message.model;
  });

  pi.on("session_start", (_event, ctx) => refresh(ctx));
  pi.on("session_shutdown", () => {
    clearInterval(timer);
    timer = undefined;
  });

  pi.registerCommand("tasks", {
    description: "Show background tasks the model left running",
    handler: async (_args, ctx) => {
      refresh(ctx);
      const running = [...tasks.values()];
      if (running.length === 0) {
        ctx.ui.notify("No background tasks", "info");
        return;
      }
      const labels = running.map(
        (t) =>
          `${t.pgid} · ${t.model} · ${age(Date.now() - t.startedAt)} · ${t.command.replace(/\s+/g, " ").slice(0, 100)}`,
      );
      const choice = running.length === 1 ? labels[0] : await ctx.ui.select("Background tasks", labels);
      const task = choice === undefined ? undefined : running[labels.indexOf(choice)];
      if (task) ctx.ui.notify(await describeTask(task), "info");
    },
  });
}
