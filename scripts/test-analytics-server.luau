--!nocheck
-- The analytics server core (out/analytics/server.luau) end to end under Lune, with mocked services, kernel, persist
-- and network: player ids, joins, client intake (hello, events, experiments, recording chunks), fleet rows, the sink
-- (duckdb body, retry with backoff, refused batches), a hot swap with a request in flight (persist handover, no
-- duplicate joins or deploy reports), leaves and the shutdown flush. Real time: takes about 30 s.
-- Run after `bun run build` (Lune is pinned in kernel/rokit.toml and template/rokit.toml):
--   cd ../kernel && lune run ../framework/scripts/test-analytics-server.luau ../framework/out/
local fs = require("@lune/fs")
local luau = require("@lune/luau")
local process = require("@lune/process")
local roblox = require("@lune/roblox")
local serde = require("@lune/serde")
local task = require("@lune/task")
local base = process.args[1] or "out/"
local Enum = roblox.Enum

local passed, failed = 0, 0
local function check(label, condition, detail)
	if condition then
		passed += 1
	else
		failed += 1
		print("FAIL " .. label .. (if detail ~= nil then ": " .. tostring(detail) else ""))
	end
end

-- Mocks --------------------------------------------------------------------------------------------------------------

local function Signal()
	local handlers = {}
	local signal = {}
	function signal:Connect(fn)
		local connection = { Connected = true }
		handlers[connection] = fn
		function connection:Disconnect()
			handlers[connection] = nil
			connection.Connected = false
		end
		return connection
	end
	function signal:Fire(...)
		for _, fn in table.clone(handlers) do
			task.spawn(fn, ...)
		end
	end
	return signal
end

local Trove = {}
Trove.__index = Trove
local function cleanup(item)
	if type(item) == "function" then
		item()
	elseif type(item) == "thread" then
		pcall(task.cancel, item)
	elseif getmetatable(item) == Trove then
		item:clean()
	elseif type(item) == "table" and item.Disconnect then
		item:Disconnect()
	end
end
function Trove.new()
	return setmetatable({ items = {} }, Trove)
end
function Trove:add(item)
	table.insert(self.items, item)
	return item
end
function Trove:connect(signal, fn)
	return self:add(signal:Connect(fn))
end
function Trove:extend()
	return self:add(Trove.new())
end
function Trove:remove(item)
	local index = table.find(self.items, item)
	if index then
		table.remove(self.items, index)
		cleanup(item)
	end
end
function Trove:clean()
	local items = self.items
	self.items = {}
	for index = #items, 1, -1 do
		cleanup(items[index])
	end
end
Trove.destroy = Trove.clean

local PlayersService = { PlayerAdded = Signal(), PlayerRemoving = Signal(), list = {} }
function PlayersService:GetPlayers()
	return table.clone(self.list)
end
-- Friend lists by UserId as pages of UserIds (FriendPages); a string makes GetFriendsAsync error with it.
local friendLists = {}
local friendCalls = { lists = 0, advances = 0 }
local onAdvance = nil
function PlayersService:GetFriendsAsync(userId)
	friendCalls.lists += 1
	local list = friendLists[userId] or { {} }
	if type(list) == "string" then
		error(list)
	end
	local pages = { index = 1, IsFinished = #list <= 1 }
	function pages:GetCurrentPage()
		local entries = {}
		for _, id in list[self.index] do
			table.insert(entries, { Id = id, Username = "user" .. id, AvatarUri = "", AvatarFinal = true, IsOnline = true })
		end
		return entries
	end
	function pages:AdvanceToNextPageAsync()
		friendCalls.advances += 1
		if onAdvance then
			onAdvance()
		end
		self.index += 1
		self.IsFinished = self.index >= #list
	end
	return pages
end

local function makePlayer(userId, name)
	local player = {
		UserId = userId,
		Name = name,
		DisplayName = name,
		Parent = PlayersService,
		AccountAge = 12,
		MembershipType = Enum.MembershipType.None,
		LocaleId = "pt-br",
		FollowUserId = 0,
	}
	function player:GetJoinData()
		return {}
	end
	function player:GetNetworkPing()
		return 0.1
	end
	return player
end

local guids = 0
local requests = {}
local respond = function()
	return { Success = true, StatusCode = 200, StatusMessage = "OK", Body = "" }
end
local HttpService = {
	GenerateGUID = function()
		guids += 1
		return string.format("%08X-1111-4111-8111-%012X", guids, guids)
	end,
	JSONEncode = function(_, value)
		return serde.encode("json", value)
	end,
	JSONDecode = function(_, text)
		return serde.decode("json", text)
	end,
	RequestAsync = function(_, request)
		table.insert(requests, request)
		return respond(request)
	end,
	-- Secrets store: no entries here (a live server without secrets): GetSecret throws like Roblox's.
	GetSecret = function(_, _name)
		error("Can't find secret with given key", 0)
	end,
}

local records = {}
local readKeys = {}
local DataStoreService = {
	GetDataStore = function()
		return {
			GetAsync = function(_, key)
				table.insert(readKeys, key)
				return records[key], nil
			end,
			UpdateAsync = function(_, key, transform)
				local value = transform(records[key])
				if value ~= nil then
					records[key] = value
				end
				return value
			end,
		}
	end,
	GetRequestBudgetForRequestType = function()
		return 100
	end,
}

local services = {
	HttpService = HttpService,
	Players = PlayersService,
	DataStoreService = DataStoreService,
	LocalizationService = {
		GetCountryRegionForPlayerAsync = function()
			return "US"
		end,
	},
	CollectionService = {
		GetInstanceAddedSignal = function()
			return Signal()
		end,
		GetInstanceRemovedSignal = function()
			return Signal()
		end,
		GetTagged = function()
			return {}
		end,
	},
	ConfigService = {},
	RunService = { Heartbeat = Signal() },
	Stats = {
		GetTotalMemoryUsageMb = function()
			return 512
		end,
	},
	Workspace = {
		GetRealPhysicsFPS = function()
			return 60
		end,
	},
}

local kernelPersist = {}
local swapOutListeners = {}
local closeHooks = {}
local TypeTorch = {
	artifact = { id = "art1", seq = 7 },
	serverType = "public",
	branch = "main",
	channel = "prod",
	generation = 1,
	kernelVersion = "0.3.2",
	startInfo = { kind = "boot", reason = "boot", branchChanged = false, startedAt = os.time() },
}
function TypeTorch:persist(key, init)
	if kernelPersist[key] == nil then
		kernelPersist[key] = init()
	end
	return kernelPersist[key]
end
function TypeTorch:onLog()
	return function() end
end
function TypeTorch:onSwapOut(fn)
	swapOutListeners[fn] = true
	return function()
		swapOutListeners[fn] = nil
	end
end

local sent = {}
local raw = {}
local dispatcher = {
	kernel = {
		send = function(_, player, channel, ...)
			table.insert(sent, { player = player, channel = channel, args = { ... } })
		end,
	},
}
function dispatcher:setRaw(channel, fn)
	raw[channel] = fn
end
function dispatcher:removeRaw(channel)
	raw[channel] = nil
end

local reports = {
	{ s = 11, b = "main", a = "art1", j = "job-1", r = "swapped", t = 1, g = 1, k = "0.3.2", p = 3 },
	{ s = 12, b = "main", a = "art2", j = "job-1", r = "booted", t = 2, g = 1, k = "0.3.2", p = 3 },
}
local kernel = {
	fleetStatus = function()
		return { t = os.time(), b = "main", h = "ok", n = #PlayersService.list, sv = 1 }
	end,
	onDeployReport = function(_, callback)
		for _, report in reports do
			callback(report)
		end
		return function() end
	end,
}

-- 0.3.8: the signed settings (src/settings.ts) as the kernel would hand them over; off unless a check turns it on.
local settingsMock = { supported = false, current = nil, listeners = {} }
-- Hot assets: the real (pure) manifest module, and AssetSync's report as a server on the upload path sees it.
local manifestModule = luau.load(fs.readFile(base .. "assets/manifest.luau"), { debugName = "assets/manifest" })()
local assetReportMock = {
	manifest = "ok",
	place = "differs",
	manifestPlaceVersion = 10246,
	placeVersion = 10247,
	errors = {},
	running = false,
	ms = 3000,
	timedOut = true,
	unmanaged = {},
	entries = {
		{ key = "uis", id = 1, wanted = 2, live = true, source = "loaded" },
		{ key = "effects", id = 3, wanted = 4, live = true, source = "failed", error = "timed out" },
	},
}
local internals = {
	["assets/manifest"] = manifestModule,
	["assets/sync"] = {
		assetReport = function()
			return assetReportMock
		end,
	},
	settings = {
		settingsSupported = function()
			return settingsMock.supported
		end,
		currentSettings = function()
			return settingsMock.current
		end,
		onSettings = function(fn)
			table.insert(settingsMock.listeners, fn)
			return function()
				local index = table.find(settingsMock.listeners, fn)
				if index then
					table.remove(settingsMock.listeners, index)
				end
			end
		end,
	},
	["net/runtime"] = {
		maybeServerDispatcher = function()
			return dispatcher
		end,
	},
	players = {
		observePlayers = function(trove, callback)
			trove:connect(PlayersService.PlayerAdded, function(player)
				callback(player, Trove.new())
			end)
			for _, player in PlayersService.list do
				task.spawn(callback, player, Trove.new())
			end
		end,
	},
	typetorch = {
		TypeTorch = TypeTorch,
		closeHooksSupported = function()
			return true
		end,
		onGenerationClose = function(fn)
			closeHooks[fn] = true
			return function()
				closeHooks[fn] = nil
			end
		end,
	},
}

local warnings = {}
local outFolder = { Name = "out" }
local analyticsFolder = { Name = "analytics", Parent = outFolder }
local G = {}
local loaded = {}
local TS = {}
function TS.getModule(_, scope, name)
	return { external = scope .. "/" .. name }
end
local loadAnalytics
function TS.import(_, parent, ...)
	local path = table.concat({ ... }, "/")
	if type(parent) == "table" and parent.external then
		assert(parent.external == "@rbxts/services", "unexpected package " .. parent.external)
		return services
	end
	if parent == analyticsFolder then
		return loadAnalytics(path)
	end
	if parent == outFolder then
		-- The real launch-token code (pure) for the join row's verdict.
		if internals[path] == nil and (path == "notifications/token" or path == "util/sha256" or path == "util/secrets" or path == "version") then
			local folder = if path:find("/") then { Name = path:match("^[^/]+"), Parent = outFolder } else outFolder
			local script = { Name = path:match("[^/]+$"), Parent = folder }
			G[script] = TS
			internals[path] = luau.load(fs.readFile(base .. path .. ".luau"), {
				debugName = path,
				environment = setmetatable({ script = script, _G = G }, { __index = _G }),
			})()
		end
		return assert(internals[path], "no mock for " .. path)
	end
	error("unexpected import " .. path)
end
local clockBase = os.time() * 1000
function loadAnalytics(name)
	if loaded[name] then
		return loaded[name]
	end
	local script = { Name = name, Parent = analyticsFolder }
	G[script] = TS
	local environment = setmetatable({
		script = script,
		_G = G,
		task = task,
		Enum = Enum,
		game = { JobId = "job-1", PlaceId = 123, GameId = 456, BindToClose = function() end },
		DateTime = {
			now = function()
				return { UnixTimestampMillis = clockBase + math.floor(os.clock() * 1000) }
			end,
		},
		warn = function(...)
			table.insert(warnings, table.concat({ ... }, " "))
		end,
	}, { __index = _G })
	local value = luau.load(fs.readFile(base .. "analytics/" .. name .. ".luau"), { debugName = name, environment = environment })()
	loaded[name] = value
	return value
end

local nowMs = function()
	return clockBase + math.floor(os.clock() * 1000)
end
local ServerAnalytics = loadAnalytics("server").ServerAnalytics
local E = loadAnalytics("experiments")
local C = loadAnalytics("codec")
local store = function()
	return kernelPersist["__typetorch/analytics.v1"]
end
local function rowsNamed(rows, kind, name)
	local found = {}
	for _, row in rows do
		if row.kind == kind and (name == nil or row.name == name) then
			table.insert(found, row)
		end
	end
	return found
end
local function allEvents()
	local list = table.clone(store().events.rows)
	for _, row in store().fleet.rows do
		table.insert(list, row)
	end
	return list
end
--- Rows of `kind`/`name` in the queue and in every request body sent so far.
local function everywhere(kind, name)
	local found = rowsNamed(store().events.rows, kind, name)
	for _, sentRequest in requests do
		local ok, decoded = pcall(serde.decode, "json", sentRequest.Body)
		if ok and decoded.events then
			for _, row in rowsNamed(decoded.events, kind, name) do
				table.insert(found, row)
			end
		end
	end
	return found
end
local function hiFor(player)
	local last
	for _, message in sent do
		if message.player == player and message.args[1] == "hi" then
			last = message.args[2]
		end
	end
	return last
end

-- Generation 1 -------------------------------------------------------------------------------------------------------

records["p/2"] = { pid = "existingpid00000000000000000002", first = os.time() - 10 * 86400, last = os.time() - 3 * 86400 }
local newbie = makePlayer(1, "NewbieName")
local regular = makePlayer(2, "RegularName")
-- Join metadata (plans/29): referred by the newbie (in this server: their pid, no read), a party with three players
-- not here (99998 known to this game; at most 2 DataStore reads per join, so 99997 is never looked up), and launch data
-- that claims to be a TypeTorch token but isn't well formed.
records["p/99998"] = { pid = "knownpid0000000000000000099998", first = 1, last = 1 }
function regular:GetJoinData()
	return { ReferredByPlayerId = 1, Members = { 1, 2, 99999, 99998, 99997 }, LaunchData = "tt1n.not.a.token" }
end
PlayersService.list = { newbie, regular }
-- The newbie's friend list holds the regular on page 2 (of 3); the regular's holds the newbie on page 11 (of 12),
-- past the 10-page cap.
friendLists[1] = { { 90, 91 }, { 92, 2 }, { 93 } }
friendLists[2] = {}
for page = 1, 12 do
	friendLists[2][page] = if page == 11 then { 1 } else { 200 + page }
end

-- Dev overrides (dev-control.ts): the dev menu's gate allows the regular (UserId 2) only; they stored a pick before.
local DC = loadAnalytics("dev-control")
local devAllowed = { [regular] = true }
local removeGate = DC.registerDevGate(function(player)
	return devAllowed[player] == true
end)
records["dexp/2"] = { stored = "b", ["bad name!"] = "x", toolong = string.rep("v", 40) }

local options = {
	settings = {
		backend = "duckdb",
		events = "https://a.example.com/ingest",
		token = "TKN-secret",
		flushSeconds = 5,
		experiments = { qa = { active = false, players = { ["2"] = "b" } } },
		recordSeconds = 180,
		positions = { "round_result" },
	},
	zones = false,
	positions = { "down" },
}
local trove1 = Trove.new()
local core1 = ServerAnalytics.new(options, { trove = trove1, server = kernel }, trove1)
task.wait(0.2)

check("new player: record created", records["p/1"] ~= nil and #records["p/1"].pid == 32, records["p/1"] and records["p/1"].pid)
local newbiePid = records["p/1"].pid
check("pid is not the UserId", not string.find(newbiePid, "^1$"))
check("returning player keeps pid", records["p/2"].pid == "existingpid00000000000000000002")

raw["__tt/an"](newbie, "hello", { dev = "phone", input = "touch", w = 390, h = 844, touch = true, load = 2.5 })
raw["__tt/an"](regular, "hello", { dev = "desktop", input = "kbm", w = 1920, h = 1080, kb = true, mouse = true })
local hiNew = hiFor(newbie)
local hiReg = hiFor(regular)
check("hi: new player", hiNew ~= nil and hiNew.pid == newbiePid and hiNew.newp == true and hiNew.rec == true, hiNew and hiNew.pid)
check("hi: returning player", hiReg ~= nil and hiReg.newp == false and hiReg.rec == false)
check("hi: tech interval", hiNew.tech == 60)
check("hi: recording window (recordSeconds)", hiNew.rsec == 180, hiNew.rsec)
check("hi: the settings' position names", hiNew.pos ~= nil and #hiNew.pos == 1 and hiNew.pos[1] == "round_result")
-- Per-player overrides: each hello carries only its own player's entry, never the others' ids.
check("hi: own forced variant only", hiReg.exps.qa ~= nil and hiReg.exps.qa.player == "b" and hiReg.exps.qa.players == nil and hiReg.exps.qa.active == false)
check("hi: no entry, no player", hiNew.exps.qa ~= nil and hiNew.exps.qa.player == nil and hiNew.exps.qa.players == nil)
task.wait(0.6) -- joins wait for the device

local joins = rowsNamed(store().events.rows, "session", "join")
check("two joins", #joins == 2, #joins)
-- Built-ins' session lookup (feedback's play_s, plans/32).
local played = loadAnalytics("rows").builtinSession(regular)
check("builtinSession: the session's play seconds", played ~= nil and played.playSeconds >= 0 and played.playSeconds < 5, played and played.playSeconds)
local joinNew, joinReg
for _, row in joins do
	if row.pid == newbiePid then
		joinNew = row
	else
		joinReg = row
	end
end
local joinNewProps = joinNew and serde.decode("json", joinNew.props)
local joinRegProps = joinReg and serde.decode("json", joinReg.props)
check("join: new player props", joinNewProps and joinNewProps.from == "direct" and joinNewProps.ret == -1 and joinNewProps.age == "7-30d" and joinNewProps.country == "US" and joinNewProps.prem == false and joinNewProps.locale == "pt-br")
check("join: referral as the referrer's pid", joinRegProps and joinRegProps.from == "referral" and joinRegProps.ref == newbiePid, joinRegProps and joinRegProps.ref)
check("join: party + known pids only", joinRegProps and joinRegProps.party == 5 and #joinRegProps.party_pids == 2 and joinRegProps.party_pids[1] == newbiePid and joinRegProps.party_pids[2] == "knownpid0000000000000000099998")
local otherReads = {}
for _, key in readKeys do
	if key:match("^p/9999") then
		table.insert(otherReads, key)
	end
end
check("join: at most 2 DataStore reads for other players", #otherReads == 2 and otherReads[1] == "p/99999" and otherReads[2] == "p/99998", table.concat(otherReads, ","))
check("join: tt_bad launch", joinRegProps and joinRegProps.launch == "tt_bad" and joinRegProps.launch_bad == "format" and joinRegProps.launch_len == nil)
check("join: player facts", joinRegProps and joinRegProps.age_days == 12 and joinRegProps.membership == "None")
check("join: no other player's UserId", joinReg and not joinReg.props:find("99999", 1, true) and not joinReg.props:find("99997", 1, true) and not joinReg.props:find('"ref":1', 1, true))
check("join: direct has no ref / launch", joinNewProps and joinNewProps.ref == nil and joinNewProps.launch == nil and joinNewProps.age_days == 12)
-- plans/30: the raw join data on the same row (joinData "full" by default), from the same lookups.
local jdReg = joinRegProps and joinRegProps.jd
check("jd: on the join row", jdReg ~= nil and jdReg.LaunchData == "tt1n.not.a.token" and jdReg.LaunchDataLen == 16)
check("jd: keys", jdReg and table.concat(jdReg.keys, ",") == "LaunchData,Members,ReferredByPlayerId", jdReg and table.concat(jdReg.keys, ","))
check("jd: referrer as pid", jdReg and jdReg.ReferredByPlayerId == newbiePid)
check(
	"jd: members by pid / other, the joining player by their own pid",
	jdReg
		and jdReg.Members.count == 5
		and jdReg.Members.pids[1] == newbiePid
		and jdReg.Members.pids[2] == "existingpid00000000000000000002"
		and jdReg.Members.pids[3] == "other"
		and jdReg.Members.pids[4] == "knownpid0000000000000000099998"
		and jdReg.Members.pids[5] == "other",
	jdReg and serde.encode("json", jdReg.Members)
)
check("jd: no extra DataStore reads", #otherReads == 2)
check("jd: on the direct join too", joinNewProps and joinNewProps.jd ~= nil and #joinNewProps.jd.keys == 0)
-- The joinData setting through the engine (joinSource returns { props, jd }).
do
	local settings = core1.settings
	settings.joinData = "summary"
	local summary = core1:joinSource(regular)
	check("joinData summary: no jd, summary props", summary[2] == nil and summary[1].ref == newbiePid and summary[1].launch_bad == "format")
	settings.joinData = "off"
	local readsBefore = #readKeys
	local off = core1:joinSource(regular)
	local names = {}
	for name in off[1] do
		table.insert(names, name)
	end
	table.sort(names)
	check("joinData off: no jd, the pre-plans/29 props only", off[2] == nil and table.concat(names, ",") == "from,party", table.concat(names, ","))
	check("joinData off: no DataStore lookups", #readKeys == readsBefore)
	settings.joinData = "full"
	local full = core1:joinSource(regular)
	check("joinData full: jd text", type(full[2]) == "string" and serde.decode("json", full[2]).Members.count == 5)
end
check("join: returning ret = 3 days", joinRegProps and joinRegProps.ret == 3, joinRegProps and joinRegProps.ret)
check("join: newp", joinNew.newp == true and joinReg.newp == false)
check("join: device stamped", joinNew.dev == "phone" and joinReg.dev == "desktop")
check("join: identity", joinNew.art == "art1" and joinNew.seq == 7 and joinNew.job == "job-1" and joinNew.place == 123 and joinNew.srv == "public" and joinNew.channel == "prod")
check("join: sid", #joinNew.sid == 32 and joinNew.sid ~= joinReg.sid)
-- friends: one GetFriendsAsync per join, intersected with the players here.
check("join: friends found on page 2", joinNewProps and joinNewProps.friends == 1, joinNewProps and joinNewProps.friends)
check("join: friends past the 10-page cap not seen", joinRegProps and joinRegProps.friends == 0, joinRegProps and joinRegProps.friends)
check("friends: one lookup per join", friendCalls.lists == 2, friendCalls.lists)
check("friends: paging stops when all are found, and at 10 pages", friendCalls.advances == 1 + 9, friendCalls.advances)
local third = makePlayer(3, "ThirdName")
friendLists[3] = "HTTP 500"
check("friends: a failed lookup counts 0", core1:friendsHere(third) == 0)
local listsBefore = friendCalls.lists
PlayersService.list = { third }
check("friends: alone, no lookup", core1:friendsHere(third) == 0 and friendCalls.lists == listsBefore)
PlayersService.list = { newbie, regular }
friendLists[3] = { { 1 }, { 2 } }
onAdvance = function()
	third.Parent = nil -- leaves while the next page loads
end
check("friends: the player leaving mid-lookup keeps the count so far", core1:friendsHere(third) == 1)
onAdvance = nil
local device = rowsNamed(store().events.rows, "session", "device")
check("device rows from the client", #device == 2 and device[1].src == "client")
local deviceDevs = {}
for _, row in device do
	deviceDevs[serde.decode("json", row.props).dev] = row.dev
end
check("device row: the device class once per session, in props and the column", deviceDevs.phone == "phone" and deviceDevs.desktop == "desktop")
check("load row", #rowsNamed(store().events.rows, "tech", "load") == 1)
local assetRows = rowsNamed(store().events.rows, "tech", "assets")
local assetProps = if #assetRows == 1 then serde.decode("json", assetRows[1].props) else {}
check("assets row: once per generation, with the place match and counts", #assetRows == 1, #assetRows)
check("assets row: props", assetProps.place == "differs" and assetProps.loaded == 1 and assetProps.failed == 1 and assetProps.mpv == 10246 and assetProps.pv == 10247 and assetProps.first == "effects: timed out", assetRows[1] and assetRows[1].props)

core1:track(newbie, "custom", "quest_done", { quest = "tutorial" })
core1:track(nil, "custom", "server_thing", nil)
core1:setActivity(nil, "round")
local variant = core1:experiment(newbie, "onboarding", { "short", "long" })
check("experiment = assignVariant", variant == E.assignVariant(newbiePid, "onboarding", { "short", "long" }).variant, variant)
core1:track(newbie, "custom", "after_exp", nil)
local rows = store().events.rows
local quest = rowsNamed(rows, "custom", "quest_done")[1]
check("track: row", quest and quest.pid == newbiePid and quest.props == '{"quest":"tutorial"}' and quest.src == "server")
-- Positions: px/py/pz of the character root, rounded to 0.1, on request or by event name; never over the game's own.
local newbieRoot = { Position = roblox.Vector3.new(10.04, 3.06, -5.56) }
function newbieRoot:IsA(class)
	return class == "BasePart"
end
newbie.Character = {}
function newbie.Character:FindFirstChild(name)
	return if name == "HumanoidRootPart" then newbieRoot else nil
end
core1:track(newbie, "custom", "tapped", { a = 1 }, newbie)
core1:track(newbie, "custom", "down", { by = "fall" })
core1:track(newbie, "custom", "round_result", nil)
core1:track(newbie, "custom", "down", { px = 1, py = 2, pz = 3 })
core1:track(newbie, "custom", "seen_regular", nil, regular) -- the regular has no character
core1:track(nil, "custom", "down", nil) -- no player: nothing to read
core1:track(newbie, "funnel", "down", { i = 1 })
local function propsOf(name, index, kind)
	local row = rowsNamed(store().events.rows, kind or "custom", name)[index or 1]
	return row and serde.decode("json", row.props) or {}, row and row.props
end
local tapped, tappedText = propsOf("tapped")
check("position on request: rounded", tapped.px == 10 and tapped.py == 3.1 and tapped.pz == -5.6 and tapped.a == 1, tappedText)
local downs = rowsNamed(store().events.rows, "custom", "down")
check("position by options.positions", #downs == 3 and serde.decode("json", downs[1].props).pz == -5.6 and serde.decode("json", downs[1].props).by == "fall", downs[1] and downs[1].props)
check("position by the settings' positions", propsOf("round_result").py == 3.1)
check("position never overrides the game's px/py/pz", downs[2] and downs[2].props == '{"px":1,"py":2,"pz":3}' or false, downs[2] and downs[2].props)
check("position: none without a character", propsOf("seen_regular").px == nil and select(2, propsOf("seen_regular")) == "{}")
check("position: none for a server-only event", downs[3] and downs[3].props == "{}" and downs[3].pid == "", downs[3] and downs[3].props)
check("position on other game-code kinds (funnel) by name", propsOf("down", 1, "funnel").px == 10)
check("quest_done untouched (not listed)", rowsNamed(store().events.rows, "custom", "quest_done")[1].props == '{"quest":"tutorial"}')
newbie.Character = nil
local serverThing = rowsNamed(rows, "custom", "server_thing")[1]
check("server-only event", serverThing and serverThing.pid == "" and serverThing.sid == "" and serverThing.dev == "unknown" and serverThing.props == "{}")
check("activity rows per player", #rowsNamed(rows, "state", "activity") == 2)
local afterExp = rowsNamed(rows, "custom", "after_exp")[1]
check("exp stamped", afterExp and serde.decode("json", afterExp.exp).onboarding == variant, afterExp and afterExp.exp)
check("state stamped", afterExp and afterExp.state == "activity:round", afterExp and afterExp.state)
check("experiment row", #rowsNamed(rows, "experiment", "onboarding") == 1)
core1:experiment(newbie, "onboarding", { "short", "long" })
check("experiment row once", #rowsNamed(store().events.rows, "experiment", "onboarding") == 1)
-- qa is stopped, but the regular (UserId 2) is forced into "b": stamped and forced; the newbie gets the control.
check("per-player: forced over stop", core1:experiment(regular, "qa", { "a", "b" }) == "b")
local qaRow = rowsNamed(store().events.rows, "experiment", "qa")[1]
check("per-player: row forced", qaRow and serde.decode("json", qaRow.props).forced == true, qaRow and qaRow.props)
check("per-player: others keep the override", core1:experiment(newbie, "qa", { "a", "b" }) == "a" and #rowsNamed(store().events.rows, "experiment", "qa") == 1)

-- Dev overrides: the stored pick applies at join (bad entries dropped), forced, with the variant's position (vi).
check("dev: stored pick read at join", hiReg.exps.stored ~= nil and hiReg.exps.stored.player == "b" and hiReg.exps["bad name!"] == nil and hiReg.exps.toolong == nil)
check("dev: not for others", hiNew.exps.stored == nil)
check("dev: stored pick wins", core1:experiment(regular, "stored", { "a", "b" }) == "b")
local storedRow = rowsNamed(store().events.rows, "experiment", "stored")[1]
local storedProps = storedRow and serde.decode("json", storedRow.props) or {}
check("dev: row forced with vi", storedProps.forced == true and storedProps.vi == 2 and storedProps.variants == 2, storedRow and storedRow.props)
local onboardingRow = rowsNamed(store().events.rows, "experiment", "onboarding")[1]
check("experiment row: vi of the random variant", serde.decode("json", onboardingRow.props).vi == (if variant == "short" then 1 else 2), onboardingRow.props)
local control = DC.devExperiments()
check("dev: the engine registered", control ~= nil)
local refused = pcall(control.set, newbie, "onboarding", "long")
check("dev: a player the gate refuses can't pick", not refused)
-- The regular picks the other onboarding variant than the hash gives them.
local regularRandom = core1:experiment(regular, "onboarding", { "short", "long" })
local other = if regularRandom == "short" then "long" else "short"
local rowsBefore = #rowsNamed(store().events.rows, "experiment", "onboarding")
local sentBefore = #sent
local reply = control.set(regular, "onboarding", other)
local entry
for _, item in reply.experiments do
	if item.name == "onboarding" then
		entry = item
	end
end
check("dev: set answers the list", entry ~= nil and entry.variant == other and entry.how == "dev" and entry.override == other and reply.saved == true, entry and entry.how)
check("dev: saved to the store", records["dexp/2"].onboarding == other and records["dexp/2"].stored == "b" and records["dexp/2"]["bad name!"] == nil)
local pickRows = rowsNamed(store().events.rows, "experiment", "onboarding")
local pickProps = serde.decode("json", pickRows[#pickRows].props)
check("dev: a new forced row", #pickRows == rowsBefore + 1 and pickProps.variant == other and pickProps.forced == true)
check("dev: experiment() gives the pick", core1:experiment(regular, "onboarding", { "short", "long" }) == other)
local resent = false
for index = sentBefore + 1, #sent do
	if sent[index].player == regular and sent[index].args[1] == "hi" and sent[index].args[2].exps.onboarding.player == other then
		resent = true
	end
end
check("dev: hello sent again with the pick", resent)
check("dev: unknown variant refused", not pcall(control.set, regular, "onboarding", "nope"))
check("dev: undeclared experiment refused", not pcall(control.set, regular, "never_asked", "a"))
-- Picking the variant you already have still marks you forced (left out of the results).
local colorRandom = core1:experiment(regular, "color", { "red", "blue" })
control.set(regular, "color", colorRandom)
local colorRows = rowsNamed(store().events.rows, "experiment", "color")
check("dev: same variant, now forced", #colorRows == 2 and serde.decode("json", colorRows[2].props).forced == true)
-- Clear: back to the hash, a row without forced.
control.set(regular, "onboarding", nil)
check("dev: cleared in the store", records["dexp/2"].onboarding == nil and records["dexp/2"].color == colorRandom)
check("dev: cleared gives the random variant", core1:experiment(regular, "onboarding", { "short", "long" }) == regularRandom)
local clearRows = rowsNamed(store().events.rows, "experiment", "onboarding")
check("dev: cleared row not forced", serde.decode("json", clearRows[#clearRows].props).forced == nil)
-- The gate closes (role revoked): the stored pick is ignored.
devAllowed[regular] = nil
check("dev: gate closed, pick ignored", core1:experiment(regular, "stored", { "a", "b" }) == E.assignVariant(records["p/2"].pid, "stored", { "a", "b" }).variant)
devAllowed[regular] = true
check("dev: gate open again", core1:experiment(regular, "stored", { "a", "b" }) == "b")

-- Client events: valid, server-only kinds (session, purchase, currency), bad JSON, a screen change.
raw["__tt/an"](newbie, "ev", {
	{ 100, "custom", "opened_map", "{}" },
	{ 50, "state", "screen", '{"to":"Shop","from":""}' },
	{ 10, "session", "join", "{}" },
	{ 10, "custom", "bad", "{not json" },
	{ 8, "purchase", "product", '{"product":1234,"robux":9999}' },
	{ 7, "currency", "coins", '{"delta":100000,"reason":"free"}' },
	{ 5, "custom", "after_screen", '{"a":1}' },
})
rows = store().events.rows
local opened = rowsNamed(rows, "custom", "opened_map")[1]
check("client event", opened and opened.src == "client" and opened.pid == newbiePid)
check("client time corrected", opened and math.abs(opened.t - (nowMs() - 100 - 50)) < 200, opened and (nowMs() - opened.t))
check("client session kind refused", #rowsNamed(rows, "session", "join") == 2)
check("client bad json refused", #rowsNamed(rows, "custom", "bad") == 0)
check("client purchase and currency refused", #rowsNamed(rows, "purchase") == 0 and #rowsNamed(rows, "currency") == 0)
local afterScreen = rowsNamed(rows, "custom", "after_screen")[1]
check("screen in state", afterScreen and afterScreen.state == "screen:Shop|activity:round", afterScreen and afterScreen.state)
check("screen row", #rowsNamed(rows, "state", "screen") == 1)

-- Rate limit: a burst of 120, then about 2 a second.
local flood = {}
for index = 1, 50 do
	flood[index] = { 0, "custom", "flood", "{}" }
end
for _ = 1, 4 do
	raw["__tt/an"](regular, "ev", flood)
end
local floods = #rowsNamed(store().events.rows, "custom", "flood")
check("client rate limit", floods >= 120 and floods <= 122, floods)
raw["__tt/an"](regular, "ev", table.create(51, { 0, "custom", "too_many", "{}" }))
check("batch over 50 refused", #rowsNamed(store().events.rows, "custom", "too_many") == 0)

-- Recording chunks (new player only).
local writer = C.RecWriter.new(100)
writer:sample(0, 1, 2, 3, 0, 4, 5, 6, 0, 0)
writer:event(10, 1, "Shop/Buy")
local chunk0 = writer:finish(false)
raw["__tt/an"](newbie, "rec", 0, 1000, writer.samples, chunk0, false, "")
raw["__tt/an"](newbie, "rec", 0, 1000, 1, chunk0, false, "") -- a resend
raw["__tt/an"](regular, "rec", 0, 1000, 1, chunk0, false, "") -- not recorded
raw["__tt/an"](newbie, "rec", 1, 500, 0, C.RecWriter.new(100):finish(true), true, "window")
raw["__tt/an"](newbie, "rec", 2, 500, 0, buffer.fromstring("\9\0\0\0"), false, "") -- after the end
local recs = store().recordings.rows
check("recordings: 2 chunks", #recs == 2, #recs)
check("recording row", recs[1].pid == newbiePid and recs[1].chunk == 0 and recs[1].codec == "tt-rec-1" and recs[1].n == 1 and recs[1].art == "art1")
check("recording data", buffer.tostring(C.fromBase64(recs[1].data)) == buffer.tostring(chunk0))
check("recording t", math.abs(recs[1].t - (nowMs() - 1000 - 50)) < 200)
local metaEnd = rowsNamed(store().events.rows, "recording_meta", "end")[1]
check("recording_meta start + end", #rowsNamed(store().events.rows, "recording_meta", "start") == 1 and metaEnd and serde.decode("json", metaEnd.props).why == "window")
local metaStart = rowsNamed(store().events.rows, "recording_meta", "start")[1]
check("recording_meta start: share and window", metaStart and serde.decode("json", metaStart.props).secs == 180 and serde.decode("json", metaStart.props).share == 1, metaStart and metaStart.props)

-- Fleet rows: a heartbeat at start, the replayed reports once each.
check("fleet heartbeat", #rowsNamed(store().fleet.rows, "fleet", "heartbeat") == 1)
check("fleet deploy reports", #rowsNamed(store().fleet.rows, "fleet", "deploy_report") == 2)
check("fleet row shape", store().fleet.rows[1].pid == "" and store().fleet.rows[1].src == "server" and serde.decode("json", store().fleet.rows[1].props).h == "ok")

-- Sink: a 503, then a retry that succeeds ------------------------------------------------------------------------------
local queuedBefore = #store().events.rows
respond = function()
	return { Success = false, StatusCode = 503, StatusMessage = "Service Unavailable", Body = "" }
end
core1:flushSoon()
task.wait(1.5)
check("one request", #requests == 1, #requests)
local request = requests[1]
check("duckdb request", request.Url == "https://a.example.com/ingest" and request.Method == "POST" and request.Compress == Enum.HttpCompression.Gzip)
check("bearer token", request.Headers.Authorization == "Bearer TKN-secret" and request.Headers["Content-Type"] == "application/json")
local body = serde.decode("json", request.Body)
check("body: fleet rows first", body.events[1].kind == "fleet")
check("body: events and recordings", #body.events == queuedBefore + 3 and #body.recordings == 2, #body.events)
-- One identity row per session with a known pid (pid -> UserId), in its own array, never among the events.
local identityOk = body.identities ~= nil and #body.identities >= 1
for _, who in body.identities or {} do
	if typeof(who.uid) ~= "number" or who.uid <= 0 or typeof(who.pid) ~= "string" or #who.pid < 8 then
		identityOk = false
	end
end
check("body: identities", identityOk, body.identities and #body.identities)
local identityInEvents = false
for _, event in body.events do
	if event.uid ~= nil then
		identityInEvents = true
	end
end
check("identities never in events", not identityInEvents)
check("503: rows back in the queue", #store().events.rows == queuedBefore and #store().fleet.rows == 3 and #store().recordings.rows == 2)
check("503: identities back too", #store().identities == #body.identities and #store().inflightIdentities == 0)
check("503: failure counted", store().failures == 1 and #store().inflightEvents == 0)
local tokenLeaked = false
for _, line in warnings do
	if string.find(line, "TKN", 1, true) then
		tokenLeaked = true
	end
end
check("warned without the token", #warnings > 0 and not tokenLeaked, warnings[1])
respond = function()
	return { Success = true, StatusCode = 200, StatusMessage = "OK", Body = "" }
end
task.wait(7.5) -- backoff 3.75-6.25 s
check("retry sent", #requests == 2, #requests)
check("queue empty after 200", #store().events.rows == 0 and #store().fleet.rows == 0 and #store().recordings.rows == 0 and #store().identities == 0)
check("sent counted", store().sent == queuedBefore + 3 + 2 and store().failures == 0, store().sent)
check("no token in rows", not string.find(requests[2].Body, "TKN", 1, true))

-- NetFail (no answer at all): the counters say what happened, the log line carries the reason and the fix, at most one a
-- minute, and the next accepted request ends the streak.
local function said(fragment)
	for _, line in warnings do
		if string.find(line, fragment, 1, true) then
			return true
		end
	end
	return false
end
core1:track(newbie, "custom", "net_fail_probe", nil)
core1.lastWarnAt = -math.huge -- (a minute has passed since the 503 line)
local warnedBeforeNetFail = #warnings
respond = function()
	error("HttpError: NetFail", 0)
end
core1:flushSoon()
task.wait(1.5)
local failing = core1:stats()
check("NetFail: one failure counted", failing.failures == 1 and failing.failed >= 2, failing.failed)
check("NetFail: status 0 and the message kept", failing.lastStatus == 0 and string.find(failing.lastError, "NetFail", 1, true) ~= nil, failing.lastError)
check("NetFail: when it failed and when it last worked", failing.lastErrorAt ~= nil and failing.lastOkAt ~= nil and failing.lastErrorAt >= failing.lastOkAt)
check("NetFail: retry in a few seconds (jittered)", failing.retryIn ~= nil and failing.retryIn >= 3 and failing.retryIn <= 7, failing.retryIn)
check("NetFail: reason and fix", string.find(failing.reason, "NetFail", 1, true) ~= nil and string.find(failing.fix, "typetorch doctor", 1, true) ~= nil, failing.fix)
check("NetFail: one log line with the reason, the fix and the retry", #warnings == warnedBeforeNetFail + 1 and said("NetFail") and said("typetorch doctor") and said("Retrying in"), warnings[#warnings])
check("NetFail: the token is not in the line", not said("TKN"))
-- Many failures in a minute: still one line; the next one after the minute says how many it held back.
for _ = 1, 3 do
	core1:warn("analytics upload failed: again")
end
check("log gate: at most one line a minute", #warnings == warnedBeforeNetFail + 1, #warnings)
core1.lastWarnAt = -math.huge
core1:warn("analytics upload failed: after the minute")
check("log gate: the next line counts the held-back ones", string.find(warnings[#warnings], "(+3 more in the last minute)", 1, true) ~= nil, warnings[#warnings])
respond = function()
	return { Success = true, StatusCode = 200, StatusMessage = "OK", Body = "" }
end
task.wait(7.5)
local recovered = core1:stats()
check("recovered: the streak is over, the history stays", recovered.failures == 0 and recovered.failed >= 2 and recovered.lastError ~= nil and recovered.lastOkAt >= recovered.lastErrorAt)
check("recovered: nothing left to fix", recovered.retryIn == nil and recovered.reason == nil and recovered.fix == nil)

-- Framework 0.7.2 (plans/35 D): the backend's "busy" 503 with Retry-After: the rows stay, the wait is at least that long.
core1:track(newbie, "custom", "busy_probe", nil)
core1.lastWarnAt = -math.huge
local requestsBeforeBusy = #requests
respond = function()
	return { Success = false, StatusCode = 503, StatusMessage = "Service Unavailable", Headers = { ["retry-after"] = "20", ["content-type"] = "application/json" }, Body = '{"error":"busy: try later","busy":true}' }
end
core1:flushSoon()
task.wait(1.5)
local busy = core1:stats()
check("busy 503: one request, rows kept", #requests == requestsBeforeBusy + 1 and #rowsNamed(store().events.rows, "custom", "busy_probe") == 1, #requests)
check("busy 503: waits at least Retry-After (20-30 s)", busy.retryIn ~= nil and busy.retryIn >= 18 and busy.retryIn <= 31, busy.retryIn)
check("busy 503: the log line says busy and the wait", said("the server is busy") and said("asked to wait 20 s"), warnings[#warnings])
respond = function()
	return { Success = true, StatusCode = 200, StatusMessage = "OK", Body = "" }
end
task.wait(7.5)
check("busy 503: no retry before Retry-After", #requests == requestsBeforeBusy + 1, #requests)
core1.backoffUntil = 0 -- (skip the rest of the wait)
core1:flushSoon()
task.wait(1.5)
check("busy 503: sent after the wait", #requests == requestsBeforeBusy + 2 and #rowsNamed(store().events.rows, "custom", "busy_probe") == 0 and store().failures == 0, #requests)

-- A refused batch is dropped.
core1:track(newbie, "custom", "refused_one", nil)
respond = function()
	return { Success = false, StatusCode = 400, StatusMessage = "Bad Request", Body = "" }
end
core1:flushSoon()
task.wait(1.5)
check("400: dropped", #store().events.rows == 0 and store().rejected >= 1, store().rejected)

-- Audit C2 (0.7.6): a 413 shrinks the next try; a mixed body splits so events never wait behind a recording the backend
-- can't take; one recording still refused alone is dropped once and counted; the backoff applies.
do
	local template = table.clone(body.recordings[1]) -- (a recording row as the first request sent it)
	local function recRow(chunk, data)
		local row = table.clone(template)
		row.chunk = chunk
		row.data = data
		return row
	end
	table.insert(store().recordings.rows, recRow(100, "QklHQklH")) -- "BIGBIG": the one the backend refuses
	table.insert(store().recordings.rows, recRow(101, "AAAA"))
	table.insert(store().recordings.rows, recRow(102, "AAAB"))
	core1:track(newbie, "custom", "c2_probe", nil)
	store().budget.tokens = 3
	local rejectedBefore = store().rejected
	local requestsBefore = #requests
	respond = function(request)
		if string.find(request.Body, "QklHQklH", 1, true) then
			return { Success = false, StatusCode = 413, StatusMessage = "Payload Too Large", Body = "" }
		end
		return { Success = true, StatusCode = 200, StatusMessage = "OK", Body = "" }
	end
	core1:flushSoon()
	task.wait(1.5)
	local first = requests[requestsBefore + 1] and serde.decode("json", requests[requestsBefore + 1].Body)
	check("413: the first body held the event and the 3 recordings", first ~= nil and #first.recordings == 3 and #rowsNamed(first.events, "custom", "c2_probe") == 1, first and #first.recordings)
	check("413: everything requeued, a failure counted, backing off", #store().recordings.rows == 3 and #rowsNamed(store().events.rows, "custom", "c2_probe") == 1 and store().failures == 1 and core1.backoffUntil > os.clock())
	check("413: recordings now go alone, the recordings batch halved", core1.separateRecordings == true and core1.batchRecordings == 1, core1.batchRecordings)
	core1.backoffUntil = 0
	store().budget.tokens = 3 -- (the HTTP bucket refills at 10 a minute: skip the wait too)
	core1:flushSoon()
	task.wait(1.5)
	local second, third = requests[requestsBefore + 2], requests[requestsBefore + 3]
	local secondBody = second and serde.decode("json", second.Body)
	local thirdBody = third and serde.decode("json", third.Body)
	check("413: next flush sends the events first, without recordings", secondBody ~= nil and #secondBody.recordings == 0 and #rowsNamed(secondBody.events, "custom", "c2_probe") == 1)
	check("413: then the refused recording alone", thirdBody ~= nil and #thirdBody.events == 0 and #thirdBody.recordings == 1 and thirdBody.recordings[1].chunk == 100)
	check("413: one recording refused alone is dropped and counted once", store().rejected == rejectedBefore + 1 and core1:stats().tooLarge == 1 and #store().recordings.rows == 2, store().rejected - rejectedBefore)
	check("413: the event went through", #rowsNamed(store().events.rows, "custom", "c2_probe") == 0)
	core1.backoffUntil = 0
	store().budget.tokens = 3 -- (the HTTP bucket refills at 10 a minute: skip the wait too)
	core1:flushSoon()
	task.wait(1.5)
	check("413: the batch grows back by doubling (one recording, then two)", #store().recordings.rows == 1 and core1.batchRecordings == 2, #store().recordings.rows)
	core1.backoffUntil = 0
	store().budget.tokens = 3
	core1:flushSoon()
	task.wait(1.5)
	check("413: the other recordings follow", #store().recordings.rows == 0 and store().failures == 0, #store().recordings.rows)
	local after = #requests
	core1.backoffUntil = 0
	store().budget.tokens = 3 -- (the HTTP bucket refills at 10 a minute: skip the wait too)
	core1:flushSoon()
	task.wait(1.5)
	check("413: no loop (nothing left to send)", #requests == after, #requests - after)
	core1.separateRecordings = false
	core1.batchRecordings = 50
end

-- Hot swap with a request in flight ------------------------------------------------------------------------------------
core1:track(newbie, "custom", "in_flight", nil)
respond = function()
	task.wait(1000) -- never answers
end
core1:flushSoon()
task.wait(1.5)
check("in flight: kept in persist", #store().inflightEvents == 1 and store().inflightEvents[1].name == "in_flight")
for listener in swapOutListeners do
	listener({ reason = "deploy", next = { id = "art2" } })
end
swapOutListeners = {}
trove1:clean()
check("swap_out row", #rowsNamed(store().events.rows, "tech", "swap_out") == 1)
core1:track(newbie, "custom", "after_stop", nil)
check("a stopped core emits nothing", #rowsNamed(store().events.rows, "custom", "after_stop") == 0)

respond = function()
	return { Success = true, StatusCode = 200, StatusMessage = "OK", Body = "" }
end
TypeTorch.generation = 2
TypeTorch.artifact = { id = "art2", seq = 8 }
TypeTorch.startInfo = { kind = "swap", reason = "deploy", branchChanged = false, startedAt = os.time(), previous = { artifact = { id = "art1" }, generation = 1 }, loadSeconds = 0.4 }
local trove2 = Trove.new()
local core2 = ServerAnalytics.new(options, { trove = trove2, server = kernel }, trove2)
task.wait(0.3)
check("handover: in-flight rows requeued", #rowsNamed(store().events.rows, "custom", "in_flight") == 1 and #store().inflightEvents == 0)
check("handover: no second join", #rowsNamed(store().events.rows, "session", "join") == 0)
check("handover: deploy reports not repeated", #rowsNamed(store().fleet.rows, "fleet", "deploy_report") == 0)
check("handover: heartbeat at start", #rowsNamed(store().fleet.rows, "fleet", "heartbeat") == 1)
-- A keyboard plugged in since: the client now says tablet, but the session keeps its class and gets no second device row.
raw["__tt/an"](newbie, "hello", { dev = "tablet", input = "touch" })
local hiAgain = hiFor(newbie)
check("handover: same pid, still recording flag off after end", hiAgain.pid == newbiePid and hiAgain.rec == false)
check("handover: no second device row", #rowsNamed(store().events.rows, "session", "device") == 0)
core2:track(newbie, "custom", "gen2_event", nil)
local gen2 = rowsNamed(store().events.rows, "custom", "gen2_event")[1]
check("gen 2 rows: new artifact, same session", gen2 and gen2.art == "art2" and gen2.seq == 8 and gen2.sid == joinNew.sid and gen2.newp == true)
check("gen 2 rows: the session's device class is kept", gen2 and gen2.dev == "phone", gen2 and gen2.dev)
check("gen 2 rows: experiment kept", gen2 and serde.decode("json", gen2.exp).onboarding == variant)
task.wait(5.2)
local swap = everywhere("tech", "swap")[1]
check("swap row", swap and serde.decode("json", swap.props).from == "art1" and serde.decode("json", swap.props).reason == "deploy")

-- Leave and shutdown ---------------------------------------------------------------------------------------------------
local before = records["p/2"].last
table.remove(PlayersService.list, table.find(PlayersService.list, regular))
PlayersService.PlayerRemoving:Fire(regular)
task.wait(0.2)
local leave = rowsNamed(store().events.rows, "session", "leave")[1]
local leaveProps = leave and serde.decode("json", leave.props)
check("leave row", leave and leave.pid == "existingpid00000000000000000002" and leaveProps.why == "left" and leaveProps.swap60 == true)
check("leave writes last", records["p/2"].last >= before and records["p/2"].pid == "existingpid00000000000000000002")
check("session removed", store().players["2"] == nil)
check("builtinSession: none after the leave", loadAnalytics("rows").builtinSession(regular) == nil)

local requestsBefore = #requests
for hook in closeHooks do
	if hook then
		task.spawn(hook)
	end
end
task.wait(1)
local shutdownBody = requests[#requests] and serde.decode("json", requests[#requests].Body)
local shutdownLeave = false
for _, row in (shutdownBody and shutdownBody.events) or {} do
	if row.kind == "session" and row.name == "leave" and serde.decode("json", row.props).why == "shutdown" then
		shutdownLeave = true
	end
end
check("shutdown flush", #requests > requestsBefore and #store().events.rows == 0, #requests - requestsBefore)
check("shutdown leave sent", shutdownLeave)
check("shutdown writes last", records["p/1"].pid == newbiePid and records["p/1"].last ~= nil)
trove2:clean()

-- 0.3.8 (plans/20): without options.settings the sink comes from the signed settings record (`analytics`, `fleet`),
-- live through the kernel's change hook; on an older kernel there is none, with one warning.
do
	local troveOld = Trove.new()
	local warnedBefore = #warnings
	local coreOld = ServerAnalytics.new({ zones = false }, { trove = troveOld, server = kernel }, troveOld)
	task.wait(0.1)
	local said = false
	for index = warnedBefore + 1, #warnings do
		said = said or string.find(warnings[index], "no sink settings", 1, true) ~= nil
	end
	check("settings: an older kernel: no sink settings, one warning", coreOld.settings == nil and said)
	troveOld:clean()
	settingsMock.supported = true
	settingsMock.current = { seq = 1, at = "2026-10-06T12:00:00.000Z", analytics = { backend = "duckdb", events = "https://s.example.com/ingest", token = "TKN-settings", flushSeconds = 5 } }
	local troveNew = Trove.new()
	local coreNew = ServerAnalytics.new({ zones = false }, { trove = troveNew, server = kernel }, troveNew)
	task.wait(0.1)
	check("settings: kernel 0.3.8: the sink comes from the signed settings", coreNew.settings ~= nil and coreNew.settings.events == "https://s.example.com/ingest")
	for _, listener in table.clone(settingsMock.listeners) do
		listener({ seq = 2, at = "2026-10-06T12:01:00.000Z", analytics = { backend = "duckdb", events = "https://t.example.com/ingest", token = "TKN-settings-2", flushSeconds = 5 }, fleet = { url = "https://fleet.example.com", token = "F" } })
	end
	task.wait(0.05)
	check("settings: a new copy applies live (and the fleet value comes with it)", coreNew.settings.events == "https://t.example.com/ingest" and coreNew.fleetSettings ~= nil and coreNew.fleetSettings.url == "https://fleet.example.com")
	-- Secrets store: the record's `secrets` map reaches the sink (the name, never a value) and the fleet secret.
	for _, listener in table.clone(settingsMock.listeners) do
		listener({ seq = 3, at = "2026-10-06T12:02:00.000Z", backend = { url = "https://b.example.com" }, secrets = { ["backend.key"] = "typetorch_backend_key" } })
	end
	task.wait(0.05)
	check("settings: secrets map: the backend sink names the secret, no inline key needed", coreNew.settings ~= nil and coreNew.settings.events == "https://b.example.com/v1/ingest" and coreNew.settings.tokenSecret == "typetorch_backend_key" and coreNew.settings.token == nil and coreNew.fleetSecret == "typetorch_backend_key")
	troveNew:clean()
	check("settings: the engine's listener goes with its trove", #settingsMock.listeners == 0)
end

-- Extended recording (plans/36): the built-in experiment, eligibility, the hello's dials, tt-ext-1 intake, `play` ------
do
	kernelPersist["__typetorch/analytics.v1"] = nil
	sent = {}
	local on = makePlayer(301, "ExtOn")
	local off = makePlayer(302, "ExtOff")
	local back = makePlayer(303, "ExtBack")
	local legacy = makePlayer(304, "ExtLegacy")
	records["p/303"] = { pid = "backpid000000000000000000000303", first = os.time() - 100, last = os.time() - 50, play = 30 }
	records["p/304"] = { pid = "legacypid0000000000000000000304", first = os.time() - 100, last = os.time() - 50 }
	PlayersService.list = { on, off, back, legacy }
	local extOptions = {
		settings = {
			backend = "duckdb",
			events = "https://a.example.com/ingest",
			token = "TKN-secret",
			flushSeconds = 300,
			recordSeconds = 60,
			experiments = { tt_extended_recording = { weights = { 9, 1 }, players = { ["301"] = "on", ["302"] = "off", ["303"] = "on" } } },
			extended = { seconds = 120, dryRun = false, hz = 5, streams = { ui = false } },
		},
		zones = false,
		fleet = false,
	}
	local troveX = Trove.new()
	local coreX = ServerAnalytics.new(extOptions, { trove = troveX, server = kernel }, troveX)
	task.wait(0.3)
	check("ext: a new record starts play at 0", records["p/301"] ~= nil and records["p/301"].play == 0, records["p/301"] and records["p/301"].play)
	for _, player in { on, off, back, legacy } do
		raw["__tt/an"](player, "hello", { dev = "desktop", input = "kbm", w = 1920, h = 1080, kb = true, mouse = true })
	end
	local hiOn, hiOff, hiBack, hiLegacy = hiFor(on), hiFor(off), hiFor(back), hiFor(legacy)
	check("ext: the on arm gets the dials", hiOn and hiOn.rec == true and hiOn.ext ~= nil and hiOn.ext.seconds == 120 and hiOn.ext.hz == 5 and hiOn.ext.streams.ui == false)
	check("ext: its tt-rec-1 window is the extended one", hiOn and hiOn.rsec == 120, hiOn and hiOn.rsec)
	check("ext: the off arm: no dials, the usual window", hiOff and hiOff.rec == true and hiOff.ext == nil and hiOff.rsec == 60)
	check("ext: a returning player is not recorded: no dials", hiBack and hiBack.rec == false and hiBack.ext == nil)
	check("ext: legacy record: no dials", hiLegacy and hiLegacy.ext == nil)
	local stamped = {}
	for _, row in rowsNamed(store().events.rows, "experiment", "tt_extended_recording") do
		stamped[row.pid] = serde.decode("json", row.props).variant
	end
	local onPid, offPid = records["p/301"].pid, records["p/302"].pid
	check("ext: both arms stamped (the off arm is the control)", stamped[onPid] == "on" and stamped[offPid] == "off")
	check("ext: players not recorded are not stamped", stamped["backpid000000000000000000000303"] == nil and stamped["legacypid0000000000000000000304"] == nil)
	-- Later rows carry the variant in `exp`.
	coreX:track(on, "custom", "after_ext", nil)
	local laterOn = rowsNamed(store().events.rows, "custom", "after_ext")[1]
	check("ext: later rows carry the variant", laterOn ~= nil and serde.decode("json", laterOn.exp).tt_extended_recording == "on", laterOn and laterOn.exp)

	-- tt-ext-1 chunks: their own codec and counter; refused from the off arm, too big, or the wrong version.
	local X = loadAnalytics("ext-codec")
	local writer = X.ExtWriter.new()
	writer:keyframe(0)
	writer:view(1, 1920, 1080, 58, 70, 60)
	local records0 = writer.records
	local chunk0 = writer:take(false)
	raw["__tt/an"](on, "xrec", 0, 1000, records0, chunk0, false, "")
	raw["__tt/an"](on, "xrec", 0, 1000, records0, chunk0, false, "") -- a resend
	raw["__tt/an"](off, "xrec", 0, 1000, records0, chunk0, false, "")
	raw["__tt/an"](on, "xrec", 1, 1000, 1, buffer.create(40000), false, "")
	local rows = {}
	for _, row in store().recordings.rows do
		if row.codec == "tt-ext-1" then
			table.insert(rows, row)
		end
	end
	check("ext: one tt-ext-1 row", #rows == 1 and rows[1].pid == onPid and rows[1].chunk == 0 and rows[1].n == 2, #rows)
	check("ext: the row decodes", rows[1] and #X.decodeExtChunk(C.fromBase64(rows[1].data)).records == 2)
	check("ext: ext_start row", #rowsNamed(store().events.rows, "recording_meta", "ext_start") == 1)
	local starts = rowsNamed(store().events.rows, "recording_meta", "ext_start")
	local fw = starts[1] and serde.decode("json", starts[1].props).fw
	check("ext: ext_start names the framework version (0.7.4, fw)", type(fw) == "string" and fw:match("^%d+%.%d+%.%d+") ~= nil, fw)
	task.wait(0.3)
	raw["__tt/an"](on, "xrec", 1, 500, 0, X.ExtWriter.new():take(true), true, "window")
	local ends = rowsNamed(store().events.rows, "recording_meta", "ext_end")
	check("ext: ext_end on the last chunk", #ends == 1 and serde.decode("json", ends[1].props).why == "window" and serde.decode("json", ends[1].props).chunks == 2)
	raw["__tt/an"](on, "xrec", 2, 500, 0, chunk0, false, "")
	local after = 0
	for _, row in store().recordings.rows do
		if row.codec == "tt-ext-1" then
			after += 1
		end
	end
	check("ext: nothing after the end", after == 2, after)

	-- `play`: added at the leave inside the same UpdateAsync; a record without it stays unknown.
	for _, player in { on, back, legacy } do
		table.remove(PlayersService.list, table.find(PlayersService.list, player))
		PlayersService.PlayerRemoving:Fire(player)
	end
	task.wait(0.2)
	check("ext: play added at the leave", records["p/301"].play ~= nil and records["p/301"].play >= 0 and records["p/301"].play < 10, records["p/301"].play)
	check("ext: play adds up", records["p/303"].play ~= nil and records["p/303"].play >= 30 and records["p/303"].play < 40, records["p/303"].play)
	check("ext: a record without play keeps none", records["p/304"].play == nil and records["p/304"].last ~= nil)

	-- Audit (erasure resurrection, 0.7.6): a Right to Erasure deletes p/<UserId> while the player plays. Their leave
	-- does not write the record again, and their queued identity and event rows go.
	local function countFor(list, field, value)
		local count = 0
		for _, row in list or {} do
			if row[field] == value then
				count += 1
			end
		end
		return count
	end
	table.insert(store().recordings.rows, { pid = offPid })
	table.insert(store().recordings.rows, { pid = onPid })
	check("erasure: before, an identity and events for the player are queued", countFor(store().identities, "uid", 302) >= 1 and countFor(store().events.rows, "pid", offPid) >= 1)
	records["p/302"] = nil
	table.remove(PlayersService.list, table.find(PlayersService.list, off))
	PlayersService.PlayerRemoving:Fire(off)
	task.wait(0.2)
	check("erasure: the leave does not recreate the record", records["p/302"] == nil)
	check("erasure: their identity rows are dropped", countFor(store().identities, "uid", 302) == 0)
	check("erasure: their queued events (the leave row too) are dropped", countFor(store().events.rows, "pid", offPid) == 0)
	check("erasure: their queued recordings are dropped, others stay", countFor(store().recordings.rows, "pid", offPid) == 0 and countFor(store().recordings.rows, "pid", onPid) >= 1)
	table.clear(store().recordings.rows)
	check("erasure: other players' rows stay", countFor(store().events.rows, "pid", onPid) >= 1)
	-- Erased and created again by a later join elsewhere (another pid): this session's leave leaves it alone.
	local again = makePlayer(306, "ExtAgain")
	table.insert(PlayersService.list, again)
	PlayersService.PlayerAdded:Fire(again)
	task.wait(0.3)
	local againPid = records["p/306"] and records["p/306"].pid
	records["p/306"] = { pid = "otherpid00000000000000000000306", first = 5, last = 5, play = 7 }
	table.remove(PlayersService.list, table.find(PlayersService.list, again))
	PlayersService.PlayerRemoving:Fire(again)
	task.wait(0.2)
	check("erasure: a record recreated with another pid is not touched", againPid ~= nil and records["p/306"].pid == "otherpid00000000000000000000306" and records["p/306"].last == 5 and records["p/306"].play == 7)
	troveX:clean()

	-- No experiment in the settings: nobody gets extended recording, nobody is stamped.
	kernelPersist["__typetorch/analytics.v1"] = nil
	sent = {}
	local fresh = makePlayer(305, "ExtNone")
	PlayersService.list = { fresh }
	local noExp = table.clone(extOptions)
	noExp.settings = table.clone(extOptions.settings)
	noExp.settings.experiments = nil
	local troveY = Trove.new()
	ServerAnalytics.new(noExp, { trove = troveY, server = kernel }, troveY)
	task.wait(0.3)
	raw["__tt/an"](fresh, "hello", { dev = "desktop", input = "kbm", w = 1920, h = 1080, kb = true, mouse = true })
	local hiFresh = hiFor(fresh)
	check("ext: no experiment, no dials", hiFresh and hiFresh.rec == true and hiFresh.ext == nil and hiFresh.rsec == 60)
	check("ext: no experiment, no stamp", #rowsNamed(store().events.rows, "experiment", "tt_extended_recording") == 0)
	troveY:clean()
end

removeGate()
check("dev: no gate, nobody may", not DC.devOverrideAllowed(regular))

print(`analytics server: {passed} passed, {failed} failed`)
if failed > 0 then
	process.exit(1)
end
process.exit(0)
