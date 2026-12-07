-- Offline test of the framework audit 2026-12-06 fixes with pure parts: the run_luau audit record (C1, out/devtools/
-- audit-record.luau: the DataStore fallback key under 50 characters, the backend target, the body contract), the
-- kernel client log answer's caps (C5, out/devtools/protocol.luau newestLogs) and Migrate's new controller (S7b,
-- out/devtools/migrate-record.luau).
-- Run after `bun run build` (Lune is pinned in kernel/rokit.toml):
--   lune run scripts/test-audit-fixes.luau out/
local fs = require("@lune/fs")
local luau = require("@lune/luau")
local process = require("@lune/process")
local serde = require("@lune/serde")
local base = process.args[1] or "out/"

local function load(path)
	return luau.load(fs.readFile(base .. path), { debugName = path, environment = setmetatable({}, { __index = _G }) })()
end

local A = load("devtools/audit-record.luau")
local P = load("devtools/protocol.luau")
local M = load("devtools/migrate-record.luau")

local passed, failed = 0, 0
local function check(label, condition, detail)
	if condition then
		passed += 1
	else
		failed += 1
		print("FAIL " .. label .. (if detail ~= nil then ": " .. tostring(detail) else ""))
	end
end

-- Keys -----------------------------------------------------------------------------------------------------------------
local JOB = "c91a4b64-61c8-40d9-b070-a7b75f86020f"
check("a real JobId is 36 characters", #JOB == 36)
local key = A.auditKey("20261206", JOB, 99999)
check("key at n = 99999 fits the 50-character limit", #key <= 50, `{#key}: {key}`)
check("key shape ra/<yyyymmdd>/<JobId without hyphens>/<n>", key == "ra/20261206/c91a4b6461c840d9b070a7b75f86020f/99999", key)
check("key at n = 1", A.auditKey("20261206", JOB, 1) == "ra/20261206/c91a4b6461c840d9b070a7b75f86020f/1")
local longest = 0
for _, n in { 1, 9, 10, 99, 100, 999, 1000, 9999, 10000, 99999 } do
	longest = math.max(longest, #A.auditKey("20261206", JOB, n))
end
check("every n up to 99999 fits", longest <= 50, longest)
local big = A.auditKey("20261206", JOB, 1234567)
check("past 99999 the job part is cut, still within 50", #big <= 50 and string.sub(big, -8) == "/1234567", big)
check("Studio's empty JobId is 'studio'", A.auditKey("20261206", "", 3) == "ra/20261206/studio/3")
check("the limit constant is 50", A.AUDIT_KEY_MAX == 50)

-- Target -----------------------------------------------------------------------------------------------------------------
local decode = function(text)
	return serde.decode("json", text)
end
local t1 = A.auditTarget({ url = "https://tt.example.com//", key = "k1" }, nil, decode)
check("backend { url, key }: <url>/v1/fleet/audit, trailing slashes dropped", t1 ~= nil and t1.url == "https://tt.example.com/v1/fleet/audit" and t1.key == "k1")
local t2 = A.auditTarget({ url = "https://a.example.com", key = "k1", ingest = "https://ingest.example.com" }, nil, decode)
check("backend.ingest is not used (the audit goes to backend.url)", t2 ~= nil and t2.url == "https://a.example.com/v1/fleet/audit")
check("backend without a key: none", A.auditTarget({ url = "https://a.example.com", key = "" }, nil, decode) == nil)
check("backend with a non-http url: none", A.auditTarget({ url = "ftp://a", key = "k" }, nil, decode) == nil)
local t3 = A.auditTarget(nil, { url = "https://old.example.com/", token = "tok" }, decode)
check("the old fleet { url, token }", t3 ~= nil and t3.url == "https://old.example.com/v1/fleet/audit" and t3.key == "tok")
local t4 = A.auditTarget(nil, '{"url":"https://json.example.com","key":"jk"}', decode)
check("the old fleet as JSON with key", t4 ~= nil and t4.url == "https://json.example.com/v1/fleet/audit" and t4.key == "jk")
local t5 = A.auditTarget({ url = "https://a.example.com" }, nil, decode, function(path)
	return if path == "backend.key" then "tt_key" else nil
end)
check("backend with only a named secret", t5 ~= nil and t5.key == nil and t5.secret == "tt_key")
check("bad fleet JSON: none", A.auditTarget(nil, "{not json", decode) == nil)
check("nothing configured: none", A.auditTarget(nil, nil, decode) == nil)

-- Body -------------------------------------------------------------------------------------------------------------------
local fields = {
	at = 1765000000,
	user = 42,
	name = "Dev",
	place = 7,
	job = JOB,
	branch = "dev",
	artifact = "a1",
	session = "abcd1234",
	requestId = string.rep("r", 80),
	description = string.rep("d", 499) .. "é" .. "tail", -- the 2-byte é sits on the 500-byte cut
	sha256 = string.rep("0", 64),
	outcome = "error",
	error = string.rep("e", 900),
	ms = 12,
}
local body = A.auditBody(fields)
check("v 1, kind run_luau", body.v == 1 and body.kind == "run_luau")
check("description cut to 500 bytes at a character boundary", #body.description <= 500 and #body.description == 499, #body.description)
check("error cut to 500", #body.error == 500)
check("request cut to 64", #body.request == 64)
check("fields copied", body.at == 1765000000 and body.user == 42 and body.name == "Dev" and body.place == 7 and body.job == JOB and body.branch == "dev" and body.artifact == "a1" and body.session == "abcd1234" and body.outcome == "error" and body.ms == 12 and body.sha256 == string.rep("0", 64))
check("no code and no byte count in the record", body.code == nil and body.bytes == nil)
local allowed = { v = true, kind = true, at = true, user = true, name = true, place = true, job = true, branch = true, artifact = true, session = true, request = true, conversation = true, description = true, sha256 = true, outcome = true, error = true, ms = true }
local extra = nil
for k in body do
	if not allowed[k] then
		extra = k
	end
end
check("only the contract's fields", extra == nil, extra)
local plain = A.auditBody({ at = 1, user = 1, name = "x", place = 1, job = "", branch = "b", artifact = "a", requestId = "r", description = "short", sha256 = "h", outcome = "ok" })
check("optional conversation / error / ms / session left out", plain.conversation == nil and plain.error == nil and plain.ms == nil and plain.session == nil and plain.description == "short")
local capped = A.auditBody({ at = 1, user = 1, name = string.rep("n", 100) .. "\0", place = 1, job = string.rep("j", 100), branch = "b\0r", artifact = string.rep("a", 200), session = string.rep("s", 200), requestId = "r", conversationId = string.rep("c", 200), description = "a\0b", sha256 = "h", outcome = "ok" })
check("backend#94 caps: name / job / branch 64, artifact / session / conversation 128", #capped.name == 64 and #capped.job == 64 and #capped.artifact == 128 and #capped.session == 128 and #capped.conversation == 128)
check("no NUL characters", capped.branch == "br" and capped.description == "ab" and not string.find(capped.name, "\0", 1, true))
local withConversation = A.auditBody({ at = 1, user = 1, name = "x", place = 1, job = "", branch = "b", artifact = "a", requestId = "r", conversationId = "conv-1", description = "", sha256 = "h", outcome = "denied" })
check("conversation kept", withConversation.conversation == "conv-1" and withConversation.outcome == "denied")

-- Client logs from the kernel (newestLogs) ---------------------------------------------------------------------------------
local many = {}
for index = 1, 300 do
	table.insert(many, { i = index, t = 1, kind = if index == 300 then "weird" else "output", text = string.rep("y", 590) })
end
table.insert(many, "junk")
local kept = P.newestLogs(many)
local bytes = 0
for _, entry in kept do
	bytes += #entry.text + 32
end
check("newestLogs keeps the NEWEST within the caps", kept[#kept].i == 300 and #kept <= P.DEVLOGS_MAX_ENTRIES and bytes <= P.DEVLOGS_MAX_BYTES, `{#kept} {bytes}`)
check("newestLogs: oldest first, unknown kind -> output", kept[1].i < kept[#kept].i and kept[#kept].kind == "output")
check("newestLogs: not a table -> nil", P.newestLogs("x") == nil)
local shuffled = P.newestLogs({ { i = 3, t = 1, kind = "error", text = "c" }, { i = 1, t = 1, kind = "info", text = string.rep("a", 700) }, { i = 2, t = 1, text = "b" }, { i = "x", t = 1, text = "bad" } })
check("newestLogs: sorted, texts cut at 600, no kind -> output, bad entries dropped", #shuffled == 3 and shuffled[1].i == 1 and #shuffled[1].text == 600 and shuffled[2].kind == "output" and shuffled[3].i == 3)

-- Migrate's controller (S7b) ------------------------------------------------------------------------------------------------
local OWNER, DEV, CREATOR, VIP = 1, 2, 3, 4
check("reserved: the record's creator carries over, not the migrating dev", M.migrateSetBy("reserved", CREATOR, 0, DEV, false) == CREATOR)
check("reserved: an owner migrating keeps the creator too", M.migrateSetBy("reserved", CREATOR, 0, OWNER, true) == CREATOR)
check("reserved without a record (or a failed read): a non-owner gets no setBy", M.migrateSetBy("reserved", nil, 0, DEV, false) == nil)
check("reserved without a record: an owner is recorded", M.migrateSetBy("reserved", nil, 0, OWNER, true) == OWNER)
check("reserved with setBy 0 (api:reserveServer): none, a non-owner gets nothing", M.migrateSetBy("reserved", 0, 0, DEV, false) == nil)
check("reserved with a junk setBy: none", M.migrateSetBy("reserved", "3", 0, DEV, false) == nil and M.migrateSetBy("reserved", 1.5, 0, DEV, false) == nil)
check("private: the record's dev carries over, never the VIP buyer", M.migrateSetBy("private", CREATOR, VIP, DEV, false) == CREATOR)
check("private without a record: the VIP buyer never becomes setBy", M.migrateSetBy("private", nil, VIP, DEV, false) == nil)
check("private without an owner id: the record's setBy", M.migrateSetBy("private", CREATOR, 0, DEV, false) == CREATOR)
check("public (owners only): the owner", M.migrateSetBy("public", nil, 0, OWNER, true) == OWNER)
check("public by a non-owner (refused earlier anyway): no setBy", M.migrateSetBy("public", nil, 0, DEV, false) == nil)

print(`audit fixes: {passed} passed, {failed} failed`)
if failed > 0 then
	process.exit(1)
end
