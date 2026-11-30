--!nocheck
-- Offline test of the compiled TypeTorch.reserveServer wrapper (out/reserve-server.luau) under Lune, against stub
-- kernels: a 0.5.9 kernel's report passes through (method call with the options), "kernel too old" without the
-- method, "no kernel" in edit mode, a throwing kernel, a non-table report, ok without a code, the kernel's own errors.
-- Run after `bun run build` (Lune is pinned in kernel/rokit.toml):
--   cd ../kernel && lune run ../framework/scripts/test-reserve-server.luau ../framework/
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

local env = setmetatable({}, { __index = _G })
local module = luau.load(fs.readFile(root .. "out/reserve-server.luau"), { debugName = "reserve-server", environment = env })()
local reserveServerOn, supported = module.reserveServerOn, module.reserveServerSupported

check("RESERVE_SERVER_KERNEL is 0.5.9", module.RESERVE_SERVER_KERNEL == "0.5.9")

-- A 0.5.9 kernel: called as a method, with the options; the report passes through.
local calls = {}
local kernel = {
	reserveServer = function(self, options)
		table.insert(calls, { self = self, options = options })
		return { ok = true, accessCode = "code-1", privateServerId = "ps-1", branch = "freemode", extra = "dropped" }
	end,
}
local opts = { branch = "main" }
local r = reserveServerOn(kernel, opts)
check("ok: the code, the id and the branch", r.ok == true and r.accessCode == "code-1" and r.privateServerId == "ps-1" and r.branch == "freemode" and r.error == nil)
check("ok: only the known fields", r.extra == nil)
check("ok: a method call with the options", #calls == 1 and calls[1].self == kernel and calls[1].options == opts)
check("supported: a kernel with the method", supported(kernel) == true)

-- Older kernels and edit mode.
r = reserveServerOn({ accessCode = function() end })
check("an older kernel: kernel too old", r.ok == false and r.error == "kernel too old" and r.accessCode == nil)
check("supported: false without the method", supported({}) == false and supported(nil) == false)
r = reserveServerOn(nil)
check("edit mode: no kernel", r.ok == false and r.error == "no kernel")

-- The kernel's refusals and odd answers never throw.
r = reserveServerOn({ reserveServer = function() return { ok = false, error = "rate limited", branch = "dev" } end })
check("a refusal passes through", r.ok == false and r.error == "rate limited" and r.branch == "dev" and r.accessCode == nil)
r = reserveServerOn({ reserveServer = function() error("boom") end })
check("a throwing kernel: kernel error", r.ok == false and string.find(r.error, "kernel error:", 1, true) == 1 and string.find(r.error, "boom", 1, true) ~= nil)
r = reserveServerOn({ reserveServer = function() return "nope" end })
check("a non-table report: kernel error: no report", r.ok == false and r.error == "kernel error: no report")
r = reserveServerOn({ reserveServer = function() return { ok = true, privateServerId = "ps" } end })
check("ok without an access code: refused, no id", r.ok == false and r.error == "kernel error: no access code" and r.privateServerId == nil)
r = reserveServerOn({ reserveServer = function() return { ok = false } end })
check("a refusal with no reason: kernel error: no reason", r.ok == false and r.error == "kernel error: no reason")

print(`reserve server: {passed} passed, {failed} failed`)
if failed > 0 then
	process.exit(1)
end
