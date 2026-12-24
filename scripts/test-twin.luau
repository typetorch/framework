--!nocheck
-- Offline test of the compiled twin API (out/twin.luau: TypeTorch.twin; plans/41) under Lune, against stub kernels:
-- names and hooks are checked (bad ones and duplicates throw), a client throws, edit mode and kernels without
-- api:onTwin accept and call nothing, a 0.5.13 kernel gets one handler whose "snapshot" collects every hook (a failing
-- one goes to `errors`, the rest still answer) and whose "restore" hands each hook its part (unknown names and
-- failures are reported, not thrown), removers remove, isTwin/source read the workspace attributes, unbind stops.
-- Run after `bun run build` (Lune is pinned in kernel/rokit.toml):
--   cd ../kernel && lune run ../framework/scripts/test-twin.luau ../framework/
local fs = require("@lune/fs")
local luau = require("@lune/luau")
local process = require("@lune/process")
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
local function throws(fn, fragment)
	local ok, err = pcall(fn)
	return not ok and string.find(tostring(err), fragment, 1, true) ~= nil, err
end

local attributes = {}
local workspaceStub = {
	GetAttribute = function(_, name)
		return attributes[name]
	end,
}
local gameStub = {
	GetService = function(_, name)
		assert(name == "Workspace", "unexpected service " .. tostring(name))
		return workspaceStub
	end,
}
local env = setmetatable({ game = gameStub, script = { Name = "twin", Parent = {} } }, { __index = _G })
local T = luau.load(fs.readFile(`{root}out/twin.luau`), { debugName = "twin", environment = env })()
local twin = T.twin
local noop = function() end

-- Names and hooks -------------------------------------------------------------------------------------------------------
check("names: valid", T.validTwinName("a") and T.validTwinName("Rounds") and T.validTwinName("player_data2") and T.validTwinName("A" .. string.rep("b", 63)))
check("names: invalid", not T.validTwinName("") and not T.validTwinName("1a") and not T.validTwinName("_a") and not T.validTwinName("a-b") and not T.validTwinName("a b") and not T.validTwinName("a.b") and not T.validTwinName(string.rep("a", 65)) and not T.validTwinName(5))
check("register: a bad name throws", throws(function()
	twin:register("bad name", { snapshot = noop, restore = noop })
end, "bad hook name"))
check("register: a hook without restore throws", throws(function()
	twin:register("Half", { snapshot = noop })
end, "snapshot and restore"))

-- Edit mode (no kernel) ---------------------------------------------------------------------------------------------------
local removeEdit = twin:register("Edit", { snapshot = noop, restore = noop })
check("edit mode: register accepted (returns a remover), not supported, not a twin", typeof(removeEdit) == "function" and twin:supported() == false and twin:isTwin() == false and twin:source() == nil)
check("edit mode: a duplicate throws", throws(function()
	twin:register("Edit", { snapshot = noop, restore = noop })
end, "registered already"))
removeEdit()
check("remover: the name is free again", pcall(function()
	twin:register("Edit", { snapshot = noop, restore = noop })()
end))

-- A client --------------------------------------------------------------------------------------------------------------
T.bindTwin("client", {})
check("client: register throws", throws(function()
	twin:register("Client", { snapshot = noop, restore = noop })
end, "server-only"))
T.unbindTwin()

-- An older kernel (no onTwin) ----------------------------------------------------------------------------------------------
T.bindTwin("server", { serverType = "public" })
check("kernel without onTwin: accepted, not supported", pcall(function()
	twin:register("Old", { snapshot = noop, restore = noop })()
end) and twin:supported() == false)
T.unbindTwin()

-- A 0.5.13 kernel ---------------------------------------------------------------------------------------------------------
local handler, installs = nil, 0
local kernel = {
	onTwin = function(self, fn)
		assert(self ~= nil and self.onTwin ~= nil, "onTwin called without self")
		handler = fn
		installs += 1
	end,
}
local restored = {}
twin:register("Rounds", {
	snapshot = function()
		return { round = 3 }
	end,
	restore = function(saved)
		restored.Rounds = saved
	end,
})
twin:register("Broken", {
	snapshot = function()
		error("snapshot boom", 0)
	end,
	restore = function()
		error("restore boom", 0)
	end,
})
local removeLate = twin:register("Late", {
	snapshot = function()
		return "late"
	end,
	restore = noop,
})
T.bindTwin("server", kernel)
check("0.5.13: one handler installed (a method call), supported", installs == 1 and typeof(handler) == "function" and twin:supported() == true)
local snap = handler("snapshot")
check("snapshot: every hook's value", typeof(snap) == "table" and snap.values.Rounds.round == 3 and snap.values.Late == "late")
check("snapshot: a failing hook goes to errors, the rest still answer", snap.errors.Broken == "snapshot boom" and snap.values.Broken == nil)
removeLate()
check("snapshot: a removed hook is gone", handler("snapshot").values.Late == nil)
local report = handler("restore", { Rounds = { round = 9 }, Broken = 1, Gone = true })
check("restore: each hook gets its part", restored.Rounds and restored.Rounds.round == 9 and report.Rounds.ok == true)
check("restore: a failing hook is reported, not thrown", report.Broken.ok == false and report.Broken.error == "restore boom")
check("restore: a part with no hook in this build is reported", report.Gone.ok == false and string.find(report.Gone.error, "no twin hook", 1, true) ~= nil)
check("restore: no values is an empty report", next(handler("restore", nil)) == nil)
check("an unknown op throws", throws(function()
	handler("nope")
end, "unknown op"))

-- isTwin / source --------------------------------------------------------------------------------------------------------
attributes.TypeTorchTwin = true
attributes.TypeTorchTwinSource = "5f0c1a2b-0000-4000-8000-000000000042"
check("isTwin / source read workspace attributes", twin:isTwin() == true and twin:source() == "5f0c1a2b-0000-4000-8000-000000000042")
attributes.TypeTorchTwinSource = 5
check("source: not a string is nil", twin:source() == nil)

T.unbindTwin()
check("unbind: not supported any more", twin:supported() == false)
T.resetTwin()
check("reset: names are free", pcall(function()
	twin:register("Rounds", { snapshot = noop, restore = noop })()
end))

print(`{passed} passed, {failed} failed (twin)`)
if failed > 0 then
	process.exit(1)
end
