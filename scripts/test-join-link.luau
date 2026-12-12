--!nocheck
-- Offline test of join links (out/devtools/join-link.luau) under Lune: the launch data parser, the "already there"
-- rule (no teleport loop), and runJoinLink against stub deps (non-devs ignored, Studio, retries with backoff on
-- teleport failures, the kernel's refusals not retried, a player who left).
-- Run after `bun run build` (Lune is pinned in kernel/rokit.toml):
--   cd ../kernel && lune run ../framework/scripts/test-join-link.luau ../framework/
local fs = require("@lune/fs")
local luau = require("@lune/luau")
local process = require("@lune/process")
local serde = require("@lune/serde")
local root = process.args[1] or "./"

local passed, failed = 0, 0
local function check(label, condition, detail)
	if condition then
		passed += 1
	else
		failed += 1
		print("FAIL " .. label .. (if detail ~= nil then ": " .. tostring(detail) else ""))
	end
end

-- roblox-ts helpers the compiled file may use.
local env = setmetatable({}, { __index = _G })
local source = fs.readFile(root .. "out/devtools/join-link.luau")
local m = luau.load(source, { debugName = "join-link", environment = env })()
local decode = function(text)
	return serde.decode("json", text)
end
local parse = function(text)
	return m.parseJoinLink(text, decode)
end

-- Parser.
local l = parse('{"tt":{"v":1,"branch":"dev"}}')
check("plain link", l and l.branch == "dev" and l.asset == nil)
l = parse('{"tt":{"v":1,"branch":"zomvival-2/dev","asset":123456}}')
check("pinned link", l and l.branch == "zomvival-2/dev" and l.asset == 123456)
l = parse('{"ref":"abc","tt":{"v":1,"branch":"dev"}}')
check("next to the game's own keys", l and l.branch == "dev")
check("not JSON", parse("dev") == nil)
check("a notification token", parse("tt.abcdefghij.kind.x.y.z.sig") == nil)
check("empty / nil / number", parse("") == nil and parse(nil) == nil and parse(5) == nil)
check("broken JSON", parse('{"tt":') == nil)
check("no tt", parse('{"branch":"dev"}') == nil)
check("tt not a table", parse('{"tt":1}') == nil)
check("another version", parse('{"tt":{"v":2,"branch":"dev"}}') == nil)
check("no branch", parse('{"tt":{"v":1}}') == nil)
check("empty branch", parse('{"tt":{"v":1,"branch":""}}') == nil)
check("long branch", parse('{"tt":{"v":1,"branch":"' .. string.rep("a", 65) .. '"}}') == nil)
check("control char", parse('{"tt":{"v":1,"branch":"de\\nv"}}') == nil)
check("bad asset", parse('{"tt":{"v":1,"branch":"dev","asset":-1}}') == nil and parse('{"tt":{"v":1,"branch":"dev","asset":1.5}}') == nil and parse('{"tt":{"v":1,"branch":"dev","asset":"1"}}') == nil)
check("too long", parse('{"tt":{"v":1,"branch":"dev"},"x":"' .. string.rep("a", 1000) .. '"}') == nil)

-- Already there.
local there = m.alreadyThere
check("public never counts", there({ branch = "dev" }, { serverType = "public", branch = "dev" }) == false)
check("reserved on the branch", there({ branch = "dev" }, { serverType = "reserved", branch = "dev" }) == true)
check("private on the branch", there({ branch = "dev" }, { serverType = "private", branch = "dev" }) == true)
check("reserved on another branch", there({ branch = "dev" }, { serverType = "reserved", branch = "main" }) == false)
check("pinned: same build", there({ branch = "dev", asset = 5 }, { serverType = "reserved", branch = "dev", assetId = 5 }) == true)
check("pinned: another build", there({ branch = "dev", asset = 5 }, { serverType = "reserved", branch = "dev", assetId = 6 }) == false)

-- runJoinLink.
local function deps(o)
	local d = {
		calls = 0,
		waits = {},
		told = {},
		isDev = function()
			return o.dev ~= false
		end,
		here = function()
			return o.here or { serverType = "public", branch = "main" }
		end,
		studio = o.studio == true,
		wait = nil,
	}
	d.newServer = function(link)
		d.calls += 1
		d.lastLink = link
		local r = o.reports and o.reports[d.calls]
		if type(r) == "string" then
			error(r, 0)
		end
		return r or { ok = true }
	end
	d.watchFailure = function()
		return o.failures and o.failures[d.calls] or nil
	end
	d.wait = function(s)
		table.insert(d.waits, s)
	end
	d.tell = function(text)
		table.insert(d.told, text)
	end
	d.present = function()
		return o.leaveAfter == nil or d.calls < o.leaveAfter
	end
	return d
end
local run = m.runJoinLink
local dev = { branch = "dev" }

local d = deps({})
local r = run(nil, d)
check("no link: ignored", r.result == "ignored" and d.calls == 0)
d = deps({ dev = false })
r = run(dev, d)
check("not a dev: ignored, nothing told, no teleport", r.result == "ignored" and d.calls == 0 and #d.told == 0)
d = deps({ here = { serverType = "reserved", branch = "dev" } })
r = run(dev, d)
check("already there: no teleport", r.result == "here" and d.calls == 0)
d = deps({ studio = true })
r = run(dev, d)
check("studio: no-op", r.result == "studio" and d.calls == 0)
d = deps({})
r = run({ branch = "dev", asset = 9 }, d)
check("sent on the first try", r.result == "sent" and r.tries == 1 and d.calls == 1 and #d.waits == 0)
check("the link reaches newServer", d.lastLink.branch == "dev" and d.lastLink.asset == 9)
check("told the player", #d.told == 1 and string.find(d.told[1], "dev", 1, true) ~= nil)
d = deps({ reports = { { ok = false, error = "ReserveServer: HTTP 500" } } })
r = run(dev, d)
check("a reserve error is retried", r.result == "sent" and r.tries == 2 and d.calls == 2 and d.waits[1] == 2)
d = deps({ failures = { "Flooded", "GameFull: full" } })
r = run(dev, d)
check("TeleportInitFailed retried with backoff", r.result == "sent" and r.tries == 3 and d.waits[1] == 2 and d.waits[2] == 5)
d = deps({ failures = { "Flooded", "Flooded", "Flooded" } })
r = run(dev, d)
check("gives up after 3 tries and tells", r.result == "failed" and r.tries == 3 and d.calls == 3 and string.find(d.told[#d.told], "couldn't", 1, true) ~= nil)
d = deps({ reports = { "kernel blew up" } })
r = run(dev, d)
check("a throwing kernel is retried", r.result == "sent" and r.tries == 2)
d = deps({ reports = { { ok = false, error = "no artifact on branch nope" } } })
r = run({ branch = "nope" }, d)
check("no artifact: not retried", r.result == "failed" and r.tries == 1 and d.calls == 1 and #d.waits == 0)
d = deps({ reports = { { ok = false, error = "not a dev" } } })
r = run(dev, d)
check("kernel says not a dev: not retried", r.result == "failed" and d.calls == 1)
d = deps({ reports = { { ok = false, error = "x" } }, leaveAfter = 1 })
r = run(dev, d)
check("left: no more tries", r.result == "failed" and r.error == "left" and d.calls == 1)

print(`join-link: {passed} passed, {failed} failed`)
if failed > 0 then
	process.exit(1)
end
