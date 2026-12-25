-- Safe close: closing a pane or tab asks first when a program other than an
-- idle shell runs in it (an agent, ssh, an editor, a long command), since the
-- program ends with it. For a coding agent it also shows whether the agent says
-- it is finished, and it asks about one that exited but says to keep its pane.
-- Shared by every home machine's init.lua (macOS and Windows).

local TERMINAL = "com.superlogical.terminal"
local SHELLS = {
  sh = true, bash = true, zsh = true, fish = true, dash = true, ksh = true,
  tcsh = true, nu = true, login = true, pwsh = true, powershell = true, cmd = true,
}
local AGENTS = { claude = true, agy = true, antigravity = true, ["antigravity-cli"] = true }

-- "/usr/bin/-zsh" or "C:\...\pwsh.exe" -> "zsh" / "pwsh"
local function program_name(path)
  local base = (path or ""):match("([^/\\]+)$") or ""
  return (base:lower():gsub("^%-", ""):gsub("%.exe$", ""))
end

-- The foreground program of a terminal: its name, whether it is an idle shell, and
-- the home directory on its machine. nil for a block that isn't a terminal, which
-- has nothing to lose.
local function foreground(block_id)
  local p = rex.block.call(TERMINAL, "process", { block_id = block_id })
  local fg = p and p.foreground
  if not fg then return nil end
  local name, argv0 = program_name(fg.name), program_name(fg.argv0)
  return argv0 ~= "" and argv0 or name, SHELLS[name] or SHELLS[argv0] or false, p.home
end

-- Coding agents leave a verdict on their pane before a turn ends, on the machine they
-- run on, in <state>/agent-sessions/<block uuid>.json. <state> is $XDG_STATE_HOME or
-- ~/.local/state (on Windows too). The file holds one line of JSON:
--   {"version":1,"agent":"fix-login","verdict":"keep","reason":"waiting for review"}
-- "close" says that nothing depends on the session anymore, "keep" why it must stay.

-- The text of a verdict file on this machine, or nil.
local function local_file(id)
  local state = os.getenv("XDG_STATE_HOME") or ""
  if state == "" then
    state = (os.getenv("USERPROFILE") or os.getenv("HOME") or "") .. "/.local/state"
  end
  local f = io.open(state .. "/agent-sessions/" .. id .. ".json", "rb")
  local text = f and f:read(8192)
  if f then f:close() end
  return text
end

-- Adds to files the text of the verdict files that the session's machine has, read
-- with one command: "@<id>" and then the file, for each id. home tells its system.
-- Raises an error when the command doesn't run or takes too long.
local function add_remote_files(files, ids, home)
  local argv
  if (home or ""):match("^%a:") then
    -- Only a cmd started after chcp prints the file as UTF-8.
    argv = { "cmd", "/d", "/v:on", "/c", "chcp 65001>nul"
      .. "&(if defined XDG_STATE_HOME (cd /d !XDG_STATE_HOME!) else cd /d !USERPROFILE!\\.local\\state) 2>nul"
      .. "&&cd agent-sessions 2>nul"
      .. "&&for %i in (" .. table.concat(ids, " ") .. ") do @(echo @%i&cmd /d /c type %i.json 2>nul&echo.)" }
  else
    argv = { "sh", "-c", 'cd "${XDG_STATE_HOME:-$HOME/.local/state}/agent-sessions" 2>/dev/null &&'
      .. ' for i; do echo "@$i"; cat "$i.json" 2>/dev/null; echo; done', "sh", unpack(ids) }
  end
  local r, err = rex.exec.session(argv, { timeout = 2 })
  if not r or r.timed_out then error(err or "timed out", 0) end
  local id
  for line in r.output:gmatch("[^\r\n]+") do
    local mark = line:match("^@([%w-]+)%s*$")
    if mark then
      id = mark
    elseif id then
      files[id] = (files[id] or "") .. line
    end
  end
end

-- The verdicts on these blocks, by block ID. remote is set when the session is on
-- another machine.
local function read_verdicts(blocks, remote, home)
  local files, missing, verdicts = {}, {}, {}
  for _, block_id in ipairs(blocks) do
    local id = block_id:match("^block:(%w[%w-]*)$")
    if id then
      files[id] = local_file(id)
      if not files[id] then missing[#missing + 1] = id end
    end
  end
  if remote and #missing > 0 then add_remote_files(files, missing, home) end
  for id, text in pairs(files) do
    local v = rex.json.decode(text)
    if type(v) == "table" and v.version == 1 then verdicts["block:" .. id] = v end
  end
  return verdicts
end

-- Text written by another program, cut to 200 characters and without control
-- and text direction characters. Anything but a string is empty.
local function plain(text)
  text = type(text) == "string" and text or ""
  text = text:gsub("%c", " "):gsub("\226\128[\142\143\168-\174]", ""):gsub("\226\129[\166-\169]", "")
  local chars = {}
  for char in text:gmatch("[^\128-\191][\128-\191]*") do
    chars[#chars + 1] = char
    if #chars == 200 then break end
  end
  return table.concat(chars)
end

local function describe(label, text)
  text = plain(text)
  return text ~= "" and label .. ": " .. text or label
end

-- What is known about the agent in a pane, given its verdict: a line for the prompt,
-- whether the pane should stay open, and the agent's name. A program that Rex sees
-- working or blocked isn't finished, whatever its last verdict says. nil when the
-- agent has exited and nothing asks to keep the pane.
local function agent_state(pane, v)
  local name = plain(v.agent)
  if name == "" then name = pane.name end
  if v.verdict == "keep" then return describe("Keep open", v.reason), true, name end
  if pane.idle then return nil end
  local status = rex.block.call(TERMINAL, "program_status", { block_id = pane.id })
  for _, r in ipairs(status and status.records or {}) do
    if r.state == "working" or r.state == "blocked" then
      return describe("Still running", r.msg or r.title), true, name
    end
  end
  if status and v.verdict == "close" then return describe("Safe to close", v.reason), false, name end
  return "Unknown whether " .. pane.name .. " is finished", false, name
end

-- The window (tab) that holds block_id: its ID, the blocks in it, and whether the
-- session has no other window.
local function window_of(block_id)
  local view = rex.session.view {}
  local windows = view and view.windows or {}
  for _, w in ipairs(windows) do
    local ids, found = {}, false
    for _, layer in ipairs(w.layers or {}) do
      for _, b in ipairs(layer.blocks or {}) do
        ids[#ids + 1] = b.block_id
        found = found or b.block_id == block_id
      end
    end
    if found then return w.window_id, ids, #windows == 1 end
  end
end

local CLOSE = { pane = "client.close", tab = "client.tab.close" }

-- Closes the pane, or the window (tab), that the prompt was about. The app's own close
-- would ask again, and would close what has the focus by now. As in the app, closing the
-- last tab ends the session, and Undo Close brings back what closed.
local function close_asked(ctx, scope, window_id)
  local method, target = "block.close", { session_id = ctx.session_id, undoable_for_secs = 60 }
  local _, blocks, only = window_of(ctx.block_id)
  if only and (scope == "tab" or #blocks == 1) then
    method = "session.destroy"
  elseif scope == "tab" then
    method, target.window_id = "session.close_window", window_id
  else
    target.block_id = ctx.block_id
  end
  assert(rex.call(method, target))
end

rex.action {
  name = "safe_close",
  title = "Close (Ask If Busy)",
  description = "Close the focused pane or its tab, asking first when a program other than an idle shell would end or a coding agent says to keep it, and showing whether the agent is finished.",
  args = { scope = "string?" },
  run = function(ctx, args)
    local scope = args.scope == "tab" and "tab" or "pane"
    local window_id, blocks
    if scope == "tab" then window_id, blocks = window_of(ctx.block_id) end
    blocks = blocks or { ctx.block_id }
    local panes, ids, home = {}, {}, nil
    for _, id in ipairs(blocks) do
      local name, idle, pane_home = foreground(id)
      if name then
        panes[#panes + 1] = { id = id, name = name, idle = idle }
        if idle or AGENTS[name] then
          ids[#ids + 1] = id
          home = home or pane_home
        end
      end
    end
    -- If reading verdicts fails, the prompt still says which programs end.
    local read, verdicts = pcall(read_verdicts, ids, ctx.server, home)
    local busy, seen, asking, agents, keep = {}, {}, 0, {}, false
    for _, pane in ipairs(panes) do
      local ok, line, stay, agent
      if pane.idle and ctx.server and not read then
        ok, line, stay, agent = true, "Unknown whether an agent still needs it", false, pane.name
      elseif pane.idle or AGENTS[pane.name] then
        ok, line, stay, agent = pcall(agent_state, pane, read and verdicts[pane.id] or {})
      end
      if ok and line then
        keep = keep or stay
        agents[#agents + 1] = { id = pane.id, title = agent, subtitle = line }
      end
      if not pane.idle or ok and line then asking = asking + 1 end
      if not pane.idle and not seen[pane.name] then
        seen[pane.name] = true
        busy[#busy + 1] = pane.name
      end
    end
    if asking > 0 then
      local close = { id = "close", title = "Close " .. scope, icon = "terminal" }
      if #busy > 0 then close.subtitle = "Ends " .. table.concat(busy, ", ") end
      local stay = { id = "keep", title = "Keep it open" }
      local items = keep and { stay, close } or { close, stay }
      if asking == 1 and agents[1] then
        -- The "Keep it open" row says the first half of "Keep open: <reason>" itself.
        items[1].subtitle = agents[1].subtitle:gsub("^Keep open: ", "")
      else
        -- One row per agent, only to read: choosing it closes nothing.
        for _, agent in ipairs(agents) do items[#items + 1] = agent end
      end
      if rex.ui.pick { title = "Close this " .. scope .. "?", items = items } ~= "close" then return end
      if scope == "pane" or window_id then return close_asked(ctx, scope, window_id) end
    end
    rex.client.queue(CLOSE[scope])
  end,
}

-- The app's own close shortcuts. On Windows cmd would be the Win key.
if package.config:sub(1, 1) == "\\" then
  rex.bind("ctrl+shift+w", "safe_close", { scope = "pane" })
  rex.bind("alt+shift+w", "safe_close", { scope = "tab" })
else
  rex.bind("cmd+w", "safe_close", { scope = "pane" })
  rex.bind("alt+cmd+w", "safe_close", { scope = "tab" })
end
