-- Menu bar item: the public network's ASN (number and name); clicking it lists
-- the public IPv4 and IPv6 addresses.
-- Refreshes when the system's global IPv4/IPv6 state changes (network switch,
-- VPN up/down), on wake, and every 15 minutes.

hs.autoLaunch(true)
hs.dockIcon(false)

local pubip = {}

local SOURCES = {
  { family = "v4", url = "https://ipinfo.io/json" },
  { family = "v6", url = "https://v6.ipinfo.io/json" },
}

-- "AS7922 Comcast Cable Communications, LLC" -> "AS7922", "Comcast Cable Communications"
local function splitOrg(org)
  local asn, name = (org or ""):match("^(AS%d+)%s+(.*)$")
  if not asn then return nil, nil end
  name = name:gsub(",.*$", "")
  for _, suffix in ipairs({ " LLC", " Inc.", " Inc", " Ltd.", " Ltd", " GmbH" }) do
    if name:sub(-#suffix) == suffix then name = name:sub(1, -#suffix - 1) end
  end
  return asn, name
end

-- ASN only; the addresses are in the menu. Same ASN: "AS name".
-- Same name: "AS/AS name". Else "AS name · AS name".
local function title(results)
  local v4, v6 = results.v4, results.v6
  if not (v4 and v6) or v4.asn == v6.asn then
    local r = v4 or v6
    if not r then return "offline" end
    return table.concat({ r.asn or r.ip, r.name }, " ")
  elseif v4.name == v6.name then
    return string.format("%s/%s %s", v4.asn, v6.asn, v4.name)
  end
  return table.concat({ v4.asn, v4.name, "·", v6.asn, v6.name }, " ")
end

local function menu(results)
  local items = {}
  for _, s in ipairs(SOURCES) do
    local r = results[s.family]
    if r then
      local line = string.format("%s  %s %s", r.ip, r.asn or "", r.name or "")
      table.insert(items, { title = line, fn = function() hs.pasteboard.setContents(r.ip) end })
    else
      table.insert(items, { title = "no " .. s.family, disabled = true })
    end
  end
  table.insert(items, { title = "-" })
  table.insert(items, { title = "Updated " .. os.date("%H:%M:%S"), disabled = true })
  table.insert(items, { title = "Refresh", fn = function() pubip.refresh() end })
  return items
end

pubip.bar = hs.menubar.new(true, "pubip")
pubip.bar:setTitle("…")
pubip.generation = 0

function pubip.refresh()
  pubip.generation = pubip.generation + 1
  local gen, results, pending = pubip.generation, {}, #SOURCES
  pubip.bar:setTitle("…")
  for _, s in ipairs(SOURCES) do
    hs.http.asyncGet(s.url, { Accept = "application/json" }, function(status, body)
      if gen ~= pubip.generation then return end
      if status == 200 then
        local ok, data = pcall(hs.json.decode, body)
        if ok and data and data.ip then
          local asn, name = splitOrg(data.org)
          results[s.family] = { ip = data.ip, asn = asn, name = name }
        end
      end
      pending = pending - 1
      if pending == 0 then
        pubip.bar:setTitle(title(results))
        pubip.bar:setMenu(menu(results))
      end
    end)
  end
end

-- Network changes arrive in bursts; wait for them to settle before fetching.
pubip.debounce = hs.timer.delayed.new(2, pubip.refresh)

pubip.store = hs.network.configuration.open()
pubip.store:monitorKeys({ "State:/Network/Global/IPv4", "State:/Network/Global/IPv6" })
pubip.store:setCallback(function() pubip.debounce:start() end)
pubip.store:start()

pubip.wake = hs.caffeinate.watcher.new(function(event)
  if event == hs.caffeinate.watcher.systemDidWake then pubip.debounce:start() end
end)
pubip.wake:start()

pubip.timer = hs.timer.doEvery(15 * 60, pubip.refresh)

pubip.refresh()

-- Copy each screenshot saved to ~/Screenshots (com.apple.screencapture in
-- .chezmoidata/darwin/defaults.yaml) to the clipboard, so a screenshot is both
-- saved and copied. The Screenshot app writes a hidden temporary file and then
-- renames it; screen recordings (.mov) are skipped.
local screenshots = {}

local IMAGE_EXTS = { png = true, jpg = true, jpeg = true, heic = true, tiff = true }

screenshots.watcher = hs.pathwatcher.new(os.getenv("HOME") .. "/Screenshots/", function(paths, flags)
  for i, path in ipairs(paths) do
    local f = flags[i]
    if (f.itemCreated or f.itemRenamed) and f.itemIsFile
      and path ~= screenshots.last
      and not path:match("/%.[^/]*$")
      and IMAGE_EXTS[(path:match("%.(%w+)$") or ""):lower()]
      and hs.fs.attributes(path, "mode") == "file"
    then
      local image = hs.image.imageFromPath(path)
      if image then
        screenshots.last = path
        hs.pasteboard.writeObjects(image)
      end
    end
  end
end)
screenshots.watcher:start()

-- Three-finger horizontal swipe: back/forward in every app, not only apps
-- with native swipe navigation. macOS's own three-finger swipe is off
-- (TrackpadThreeFingerHorizSwipeGesture in .chezmoidata/darwin/defaults.yaml),
-- so the swipe sends the frontmost app's back/forward shortcut. Fingers moving
-- left go back, right go forward.
local swipe = {}

-- How far the fingers' center must travel, as a fraction of the trackpad's
-- width, mostly sideways. Quick swipes, such as a second swipe right after the
-- first, keep all three fingers down for under 0.1 s and travel only about
-- 0.06-0.09 in that time.
local SWIPE_DISTANCE = 0.05

local NAV_DEFAULT = { back = { { "cmd" }, "[" }, forward = { { "cmd" }, "]" } }
-- Apps whose back/forward isn't Cmd-[ / Cmd-]. false skips the app: terminals
-- use Cmd-[ / Cmd-] to switch splits.
local NAV_KEYS = {
  ["com.microsoft.VSCode"] = { back = { { "ctrl" }, "-" }, forward = { { "ctrl", "shift" }, "-" } },
  ["md.obsidian"] = { back = { { "cmd", "alt" }, "left" }, forward = { { "cmd", "alt" }, "right" } },
  ["com.mitchellh.ghostty"] = false,
  ["com.superlogical.rex"] = false,
  ["com.apple.Terminal"] = false,
}

local function navigate(direction)
  local app = hs.application.frontmostApplication()
  local keys = NAV_KEYS[app and app:bundleID()]
  if keys == false then return end
  local mods, key = table.unpack((keys or NAV_DEFAULT)[direction])
  hs.eventtap.keyStroke(mods, key, 10000)
end

-- swipe.start: where the fingers' center was when the third finger landed;
-- reset whenever the count of fingers isn't three, so a swipe fires once.
swipe.tap = hs.eventtap.new({ hs.eventtap.event.types.gesture }, function(event)
  local touches = event:getTouches()
  if not touches then return false end
  local n, x, y = 0, 0, 0
  for _, t in ipairs(touches) do
    if t.touching and not t.resting and t.normalizedPosition then
      n = n + 1
      x = x + t.normalizedPosition.x
      y = y + t.normalizedPosition.y
    end
  end
  if n ~= 3 then
    swipe.start = nil
    return false
  end
  x, y = x / n, y / n
  local start = swipe.start
  if not start then
    swipe.start = { x = x, y = y }
  elseif not start.fired then
    local dx, dy = x - start.x, y - start.y
    if math.abs(dx) >= SWIPE_DISTANCE and math.abs(dx) > 2 * math.abs(dy) then
      start.fired = true
      navigate(dx < 0 and "back" or "forward")
    end
  end
  return false
end)
swipe.tap:start()
