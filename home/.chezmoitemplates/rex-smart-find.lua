-- Agent-aware Find: Rex Find, or the transcript search of a fullscreen pi or
-- Claude Code pane. Shared by every home machine's init.lua (macOS and Windows).

-- A short pause for the program to redraw. rex.sleep is script-only, missing in
-- init.lua actions, and Windows has no sleep command.
local function pause()
  if package.config:sub(1, 1) == "\\" then
    rex.exec({ "powershell", "-NoProfile", "-Command", "Start-Sleep -Milliseconds 50" })
  else
    rex.exec({ "sleep", "0.05" })
  end
end

local function is_fg(p, name)
  local fg = p and p.foreground
  if not fg then return false end
  local a, n = fg.argv0 or "", fg.name or ""
  return a == name or a:match("/" .. name .. "$") ~= nil or n == name
end

-- Claude's transcript search shows its query input ("/query") or its
-- "n/N to navigate" hint on the screen's last line.
local function last_line(content)
  return content:gsub("%s+$", ""):match("([^\n]*)$") or ""
end

-- Fullscreen pi and Claude Code run in the alternate screen where Rex's Find bar
-- has no scrollback; forward to their built-in transcript search instead.
rex.action {
  name = "smart_find",
  title = "Find (Agent-Aware)",
  description = "Open built-in transcript search in fullscreen pi/Claude panes, or Rex Find elsewhere.",
  run = function()
    local ok_p, p = pcall(rex.block.call, "com.superlogical.terminal", "process")
    local ok_m, m = pcall(rex.block.call, "com.superlogical.terminal", "modes")
    if ok_p and ok_m and m and m.screen == "alternate" then
      if is_fg(p, "pi") then
        -- CSI-u ctrl+shift+f (pi's tui.altScreen.search)
        rex.block.call("com.superlogical.terminal", "write", { data = "\27[102;6u" })
        return
      end
      if is_fg(p, "claude") then
        local ok_f, f = pcall(rex.block.call, "com.superlogical.terminal", "format")
        local content = (ok_f and f and type(f.content) == "string") and f.content or ""
        if last_line(content):match("^%s*/") then return end -- query input already open
        if not content:find("Showing detailed transcript", 1, true) then
          rex.block.call("com.superlogical.terminal", "write", { data = "\15" }) -- ctrl+o
          pause()
        end
        rex.block.call("com.superlogical.terminal", "write", { data = "/" })
        return
      end
    end
    rex.client.queue("client.find.open")
  end,
}

local function term(method, args)
  return pcall(rex.block.call, "com.superlogical.terminal", method, args)
end

local function write(data)
  rex.block.call("com.superlogical.terminal", "write", { data = data })
end

-- Step through pi/Claude transcript search matches, or Rex Find matches elsewhere.
local function find_step(forward)
  local ok_p, p = term("process")
  local ok_m, m = term("modes")
  if ok_p and ok_m and m and m.screen == "alternate" and (is_fg(p, "pi") or is_fg(p, "claude")) then
    local ok_f, f = term("format")
    local content = (ok_f and f and type(f.content) == "string") and f.content or ""
    if is_fg(p, "pi") then
      -- shortcut: the box hides its buttons in very narrow panes, so cmd+g falls through to Rex Find there.
      if content:find("↓ Enter", 1, true) or content:find("Find in transcript", 1, true) then
        write(forward and "\7" or "\27[103;6u") -- ctrl+g / CSI-u ctrl+shift+g
        return
      end
    else
      local footer = last_line(content)
      local input = footer:match("^%s*/") ~= nil
      if input or footer:find("n/N to navigate", 1, true) then
        if input then
          write("\r") -- commit the query; n/N only step once the input closes
          pause()
        end
        -- Claude stops at either end, so step back to the other end to wrap.
        local i, n = footer:match("(%d+)/(%d+)%s*$")
        i, n = tonumber(i), tonumber(n)
        if i and n > 1 and i == (forward and n or 1) then
          write(string.rep(forward and "N" or "n", n - 1))
        else
          write(forward and "n" or "N")
        end
        return
      end
    end
  end
  rex.client.queue(forward and "client.find.next" or "client.find.previous")
end

rex.action {
  name = "smart_find_next",
  title = "Find Next (Agent-Aware)",
  description = "Next transcript search match in fullscreen pi/Claude panes, or Rex Find Next elsewhere.",
  run = function() find_step(true) end,
}

rex.action {
  name = "smart_find_previous",
  title = "Find Previous (Agent-Aware)",
  description = "Previous transcript search match in fullscreen pi/Claude panes, or Rex Find Previous elsewhere.",
  run = function() find_step(false) end,
}

-- Fullscreen Claude Code has no shell prompts for Rex to jump between; { and } in its
-- transcript viewer do it. The viewer opens at the newest prompt, so only stepping back opens it.
local function prompt_step(forward)
  local ok_p, p = term("process")
  local ok_m, m = term("modes")
  if ok_p and ok_m and m and m.screen == "alternate" and is_fg(p, "claude") then
    local ok_f, f = term("format")
    local content = (ok_f and f and type(f.content) == "string") and f.content or ""
    local footer = last_line(content)
    if footer:match("^%s*/") then
      write("\r") -- an open search input would take the brace as text
      pause()
    elseif not (content:find("Showing detailed transcript", 1, true) or footer:find("n/N to navigate", 1, true)) then
      if forward then return end
      write("\15") -- ctrl+o
      pause()
    end
    write(forward and "}" or "{")
    return
  end
  rex.client.queue(forward and "client.prompt.next" or "client.prompt.previous")
end

rex.action {
  name = "smart_prompt_previous",
  title = "Previous Prompt (Agent-Aware)",
  description = "Previous prompt in fullscreen Claude panes, or Rex's previous shell prompt elsewhere.",
  run = function() prompt_step(false) end,
}

rex.action {
  name = "smart_prompt_next",
  title = "Next Prompt (Agent-Aware)",
  description = "Next prompt in fullscreen Claude panes, or Rex's next shell prompt elsewhere.",
  run = function() prompt_step(true) end,
}

rex.bind("ctrl+shift+up", "smart_prompt_previous")
rex.bind("ctrl+shift+down", "smart_prompt_next")

-- Mirror any init.lua bindings for the Rex Find actions, falling back to Rex's defaults.
local function mirror(action, default, smart)
  local bindings = rex.bindings { action = action }
  if #bindings == 0 then return rex.bind(default, smart) end
  for _, b in ipairs(bindings) do
    rex.bind(b.mode and (b.mode .. "/" .. b.key) or b.key, smart)
  end
end

mirror("client.find.open", "cmd+f", "smart_find")
mirror("client.find.next", "cmd+g", "smart_find_next")
mirror("client.find.previous", "cmd+shift+g", "smart_find_previous")
