-- Program Resume for Antigravity CLI (agy), which has no built-in rule. Shared
-- by the macOS and Windows init.lua (.chezmoitemplates/rex-resume-agy.lua).
-- agy doesn't report itself: the rex-resume hook (dot_gemini/config/
-- executable_rex-resume-hook.py) reports `agy --conversation <id>` over
-- OSC 7577 at SessionStart and at each turn's first PreInvocation. detect also
-- picks up an agy started with --conversation (as a resume is) before its
-- first turn reports. On Windows the PowerShell profile's agy function runs
-- antigravity-cli.exe without Scoop's 32-bit shim, which Rex can't resume, and
-- the hook names the binary by its version directory, since Rex doesn't
-- follow Scoop's current junction.
-- Docs: https://www.superlogical.com/rex/docs/customize/resume-rules
rex.set("resume.trust.agy", {
  command = {
    { "agy", "antigravity", "antigravity-cli" },
    { "--conversation", "--resume", "-r" },
    rex.match.uuid,
  },
  detect = true,
  -- Subcommands that don't hold a conversation.
  except = {
    "acp", "agent", "agents", "agentview", "changelog", "conversations", "help",
    "install", "login", "logout", "mcp", "mic-serve", "models", "plugin", "plugins",
  },
  flags = {
    ["--model"] = { "keep", values = 1 },
    ["--effort"] = { "keep", values = 1 },
    ["--mode"] = { "keep", values = 1 },
    ["--agent"] = { "keep", values = 1 },
    ["--project"] = { "keep", values = 1 },
    ["--settings"] = { "keep", values = 1 },
    ["--add-dir"] = { "keep", values = 1 },
    ["--log-file"] = { "keep", values = 1 },
    ["--dangerously-skip-permissions"] = "keep",
    ["--sandbox"] = "keep",
    ["--no-server"] = "keep",
    ["--server"] = "keep",
    ["--remote-agent"] = "keep",
    ["--remote-control"] = "keep",
    -- The conversation already exists: don't start another or resend a prompt.
    ["--continue"] = "drop",
    ["-c"] = "drop",
    ["--new-project"] = "drop",
    ["--prompt-interactive"] = { "drop", values = 1 },
    ["-i"] = { "drop", values = 1 },
    -- Print and hub modes aren't a terminal conversation.
    ["--print"] = "refuse",
    ["-p"] = "refuse",
    ["--prompt"] = "refuse",
    ["--hub"] = "refuse",
  },
})
