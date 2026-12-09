-- Sign-in callbacks for rex-browser. ~/.local/bin/rex-callbacks runs this on a
-- Mac, once for each Rex host:
--
--   rex -S <host> do --all callbacks.lua client=<this app's label> server=<host> rex=<rex>
--
-- rex-browser on the host asks for a callback by creating a session labeled
-- callback:<client label>:<port>. For a session labeled with this Mac's label,
-- this listens on localhost:<port> here and forwards it to the same port on the
-- host, so the browser's redirect reaches the program waiting there. The
-- forward lives in that session and ends when the host destroys it. When the
-- forward can't listen (another program here has the port), this relabels the
-- session callback-failed:<reason>, and rex-browser on the host says why.
--
-- A rex do script's commands run on the machine running the script, so the
-- forward listens on this Mac even though the events come from the host.
local me, server, rex_bin = rex.args.client, rex.args.server, rex.args.rex or "rex"
if not me or not server then
  error("callbacks.lua needs client= and server=", 0)
end

-- Report a forward that couldn't start, here and to rex-browser on the host.
local function fail(sid, port, why)
  why = (why or ""):match("^[^\n]*"):gsub("^Error: ", "")
  if why == "" then
    why = "the forward exited"
  end
  print("can't forward localhost:" .. port .. " to " .. server .. ": " .. why)
  -- A label holds up to 128 characters; an error's cause is at its end.
  local label = "callback-failed:" .. why
  if #label > 128 then
    label = "callback-failed:..." .. why:sub(-(128 - #"callback-failed:..."))
  end
  local ok, err = pcall(rex.call, "session.set_label", { session_id = sid, label = label })
  if not ok then
    print("can't relabel " .. sid .. ": " .. tostring(err))
  end
end

rex.on("session_created", function(_, ev)
  local s = ev.session or {}
  local who, port = (s.label or ""):match("^callback:(.+):(%d+)$")
  port = tonumber(port)
  -- Only unprivileged ports, so a host can't take one of this Mac's services.
  if who ~= me or not port or port < 1024 or port > 65535 then
    return
  end
  local h, err = rex.exec.start({
    rex_bin, "-S", server, "forward", "new", "-s", s.session_id,
    "-L", port .. ":localhost:" .. port,
  }, { detach = true })
  if not h then
    fail(s.session_id, port, tostring(err))
    return
  end
  -- A forward runs until its session ends, so one that exits within two
  -- seconds couldn't listen, most often because the port is taken here.
  local done = h:wait(2)
  if done then
    fail(s.session_id, port, done.stderr ~= "" and done.stderr or ("exit " .. tostring(done.code)))
    return
  end
  print("forwarding localhost:" .. port .. " to " .. server)
end)
