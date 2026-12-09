-- Safe close: closing a pane or tab asks first when a program other than an
-- idle shell runs in it (an agent, ssh, an editor, a long command), since the
-- program ends with it. Shared by every home machine's init.lua (macOS and
-- Windows); the keys are the Mac's close shortcuts.

local TERMINAL = "com.superlogical.terminal"
local SHELLS = {
  sh = true, bash = true, zsh = true, fish = true, dash = true, ksh = true,
  tcsh = true, nu = true, login = true, pwsh = true, powershell = true, cmd = true,
}

-- "/usr/bin/-zsh" or "C:\...\pwsh.exe" -> "zsh" / "pwsh"
local function program_name(path)
  local base = (path or ""):match("([^/\\]+)$") or ""
  return (base:lower():gsub("^%-", ""):gsub("%.exe$", ""))
end

-- The foreground program's name when a block runs something besides an idle
-- shell, else nil. Blocks that aren't terminals have nothing to lose.
local function busy_program(block_id)
  local p = rex.block.call(TERMINAL, "process", block_id and { block_id = block_id } or {})
  local fg = p and p.foreground
  if not fg then return nil end
  local name, argv0 = program_name(fg.name), program_name(fg.argv0)
  if SHELLS[name] or SHELLS[argv0] then return nil end
  return argv0 ~= "" and argv0 or name
end

-- Every block in the window (tab) that holds block_id.
local function tab_blocks(block_id)
  local view = rex.session.view {}
  for _, w in ipairs(view and view.windows or {}) do
    local ids, found = {}, false
    for _, layer in ipairs(w.layers or {}) do
      for _, b in ipairs(layer.blocks or {}) do
        ids[#ids + 1] = b.block_id
        found = found or b.block_id == block_id
      end
    end
    if found then return ids end
  end
  return { block_id }
end

local CLOSE = { pane = "client.close", tab = "client.tab.close" }

rex.action {
  name = "safe_close",
  title = "Close (Ask If Busy)",
  description = "Close the focused pane or its tab, asking first when a program other than an idle shell would end.",
  args = { scope = "string?" },
  run = function(ctx, args)
    local scope = args.scope == "tab" and "tab" or "pane"
    local blocks = scope == "tab" and tab_blocks(ctx.block_id) or { ctx.block_id }
    local busy, seen = {}, {}
    for _, id in ipairs(blocks) do
      local name = busy_program(id)
      if name and not seen[name] then
        seen[name] = true
        busy[#busy + 1] = name
      end
    end
    if #busy > 0 then
      local answer = rex.ui.pick {
        title = "Close this " .. scope .. "?",
        items = {
          { id = "close", title = "Close " .. scope, subtitle = "Ends " .. table.concat(busy, ", "), icon = "terminal" },
          { id = "keep", title = "Keep it open" },
        },
      }
      if answer ~= "close" then return end
    end
    rex.client.queue(CLOSE[scope])
  end,
}

rex.bind("cmd+w", "safe_close", { scope = "pane" })
rex.bind("alt+cmd+w", "safe_close", { scope = "tab" })
