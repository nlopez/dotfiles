import type { Register } from "claude-code";
import { linkWorkedPaths, MAYBE_PATH, workedPaths } from "./resolve";

// Tool calls read per reply: enough to cover the turns a reply cites.
const RECENT_MESSAGES = 200;

// Rewritten text per reply text, so redraws and scrolls reuse one lookup.
const linked = new Map<string, Promise<string>>();

export const register: Register = (on) => {
  on("ui.render", { component: "AssistantMessage" }, async ($, e, next) => {
    const { text } = e.props;
    if (e.props.isSummary || !MAYBE_PATH.test(text)) return next(e);
    let rewrite = linked.get(text);
    if (!rewrite) {
      rewrite = (async () => {
        const [cwd, messages] = await Promise.all([$.session.cwd(), $.session.messages({ last: RECENT_MESSAGES })]);
        if ("deny" in messages) return text;
        const home = cwd.match(/^\/(?:home|Users)\/[^/]+/)?.[0];
        const calls = messages.flatMap((m) => m.toolUses.map((use) => use.input));
        const exists = (p: string) => $.fs.exists(p).catch(() => false);
        return linkWorkedPaths(text, { cwd, home, exists, ...workedPaths(calls, { home }) });
      })().catch(() => text);
      linked.set(text, rewrite);
      if (linked.size > 500) linked.delete(linked.keys().next().value!);
    }
    const out = await rewrite;
    return next(out === text ? e : { ...e, props: { ...e.props, text: out } });
  });
};
