import {
	CollectionService,
	DataStoreService,
	HttpService,
	LocalizationService,
	Players,
	PolicyService,
	RunService,
	Stats,
	Workspace,
} from "@rbxts/services";
import { Trove } from "@rbxts/trove";
import { $warn } from "rbxts-transform-debug";
import type { BudgetKind, KernelSettings, ServerKernel } from "../kernel";
import { maybeServerDispatcher } from "../net/runtime";
import { observePlayers } from "../players";
import { currentSettings, onSettings, settingsSupported } from "../settings";
import { closeHooksSupported, onGenerationClose, TypeTorch, type GenerationScope } from "../typetorch";
import { assetCounts } from "../assets/manifest";
import { assetReport } from "../assets/sync";
import { toBase64 } from "./codec";
import { encodeProps, scrubNames } from "./props";
import { characterPosition, withPosition } from "./position";
import { assignVariant, inShare, isExperimentName, isVariantList, playerOverride } from "./experiments";
import {
	cleanDevOverrides,
	DEV_OVERRIDE_PREFIX,
	DEV_OVERRIDES_MAX,
	devOverrideAllowed,
	isVariantName,
	registerDevExperiments,
	type DevExperiment,
	type DevExperimentsReply,
} from "./dev-control";
import {
	CHANNEL,
	CHUNK_MAX_BYTES,
	CLIENT_BATCH_MAX,
	EXT_CHUNK_MAX_BYTES,
	cleanClientEvent,
	clientBatch,
	cleanHello,
	isEventName,
	type HelloInfo,
	type ServerHello,
} from "./protocol";
import { describeFailure } from "./hints";
import { encodeJoinData, joinDataJson, joinProps, wantedUserIds, type JoinDataLike, type JoinDataMode, type JoinFacts, type LaunchVerdict } from "./join";
import { registerBuiltinRows, registerBuiltinSessions } from "./rows";
import { readKeys, verifyToken } from "../notifications/token";
import { classifyStatus, configWaitSeconds, retryAfterSeconds, retryWaitSeconds, newQueueState, RowQueue, takeToken, type BucketState, type QueueState } from "./queue";
import {
	EXT_RECORDING_CODEC,
	PROPS_MAX_BYTES,
	RECORDING_CODEC,
	SCHEMA_VERSION,
	type AnalyticsOptions,
	type AnalyticsProps,
	type AnalyticsStats,
	type DeployReport,
	type DeviceKind,
	type EventKind,
	type EventRow,
	type ExperimentOverride,
	type FleetStatus,
	type IdentityRow,
	type RecordingRow,
	type ResolvedSettings,
} from "./schema";
import {
	identityTarget,
	optionPositions,
	parseSettings,
	recordsSupported,
	sinkSettings,
	extendedEligible,
	EXT_EXPERIMENT,
	EXT_VARIANTS,
	DEFAULT_RECORD_SECONDS,
	DEFAULT_TECH_EVERY,
	type ParsedSettings,
} from "./settings";
import { registerAnalyticsStatus } from "./status";
import { lookupSecret, secretNameFor } from "../util/secrets";
import { buildRequests, estimateEventBytes, estimateRecordingBytes, type SinkRequest } from "./sinks";
import { FRAMEWORK_VERSION } from "../version";

/**
 * The server half of the analytics engine (plans/16): player ids, sessions, the automatic collectors (joins, tech
 * health, zones), client intake and the sinks. One per generation, shared by every `new AnalyticsEngine()`. Everything
 * that must survive a hot swap (the queue, sessions, counters) is plain data in the kernel's persist store.
 */

const PERSIST_KEY = "__typetorch/analytics.v1";
const CLOSE_KEY = "__typetorch/analytics-close";
/**
 * The DataStore with the UserId -> pid link: key `p/<UserId>` -> { pid, first, last, play? } (unix seconds; `play` the
 * total seconds played, framework 0.7.2+, added at every leave).
 */
const PLAYER_STORE = "TypeTorchAnalytics";

const EVENTS_CAP = 10000;
/** While no settings are known, keep only the newest rows. */
const EVENTS_CAP_UNCONFIGURED = 1000;
const RECORDINGS_CAP = 300;
/** Fleet rows (kernel heartbeats, deploy reports) queue apart from analytics events and are sent first. */
const FLEET_CAP = 2000;
/** Deploy reports already sent, by (s, j, r), remembered across generations. */
const FLEET_SEEN_MAX = 200;
const HEARTBEAT_EVERY = 60;
const HEARTBEAT_JITTER = 10;
const BATCH_ROWS = 500;
const BATCH_RECORDINGS = 50;
const BATCH_BYTES = 900000;
/** HTTP budget: a burst of 3, refilled at 10 a minute (Roblox: 500 a minute per server for everything). */
const HTTP_BURST = 3;
const HTTP_PER_MINUTE = 10;
/** Identity rows (pid -> UserId) waiting; past this the oldest go. */
const IDENTITIES_CAP = 500;
const BATCH_IDENTITIES = 200;
/** Rows kept per player while their pid loads. */
const PENDING_MAX = 200;
/** Client events: burst and refill per minute, and the most per session. */
const CLIENT_BURST = 120;
const CLIENT_PER_MINUTE = 120;
const CLIENT_SESSION_MAX = 5000;
/**
 * Distinct experiments one session may hold. Each one is re-encoded into `exp` and stamped on every later row, and a
 * client can name experiments ("exp" messages), so without a cap one player could grow `exp` past the ingest limit
 * (1 KB) and have every row of theirs dropped, or spend the server's time re-encoding it.
 */
const EXPERIMENTS_MAX = 32;
/** Friend-list pages read per join for the join's `friends` (one web call each; most players fit on the first). */
const FRIEND_PAGES_MAX = 10;
/**
 * DataStore reads per join for other players' pids (ref, follow, party; players in this server cost none), and the
 * GetAsync budget a read leaves untouched.
 */
const JOIN_LOOKUPS_MAX = 2;
const JOIN_LOOKUP_BUDGET = 20;
/** A recording: at most this many bytes, chunks and seconds after the join. */
const RECORDING_MAX_BYTES = 262144;
const RECORDING_MAX_CHUNKS = 80;
const RECORDING_MAX_SECONDS = 900;
/**
 * plans/36: an extended recording (tt-ext-1) at most this many chunk bytes and chunks. No time gap between chunks (as
 * tt-rec-1 has): a dropped chunk could hold a Keyframe; the caps bound what one client can send.
 */
const EXT_MAX_BYTES = 2097152;
const EXT_MAX_CHUNKS = 200;
/** One session's seconds added to `play` at most (a server that never saw the leave can't add days). */
const PLAY_SESSION_MAX = 86400;
/** The join event waits this long for the client's device info. */
const DEVICE_WAIT = 8;
/** The join event waits this long for PolicyService's answer (GetPolicyInfoForPlayerAsync has no timeout of its own). */
const POLICY_WAIT = 5;
const ZONE_INTERVAL = 0.5;
const ZONE_TAG = "TTZone";

/**
 * Player.DeviceTrustLevel's name (Pending, Unknown, None, Standard, Full; Roblox sets it once, some time after the join,
 * and Studio never does), or undefined on an engine without the property. Roblox acts on none of it: data only.
 */
function deviceTrust(player: Player): string | undefined {
	const [ok, level] = pcall(() => (player as unknown as { DeviceTrustLevel: EnumItem }).DeviceTrustLevel);
	return ok && typeIs(level, "EnumItem") ? level.Name : undefined;
}

interface RecordingState {
	/** Decided: recorded or not. */
	decided: boolean;
	on: boolean;
	started: boolean;
	ended: boolean;
	/** Next chunk index expected. */
	chunk: number;
	bytes: number;
}

/** plans/36: the session's extended recording (tt-ext-1), decided once at the first hello with settings. */
interface ExtendedState {
	decided: boolean;
	/** The experiment's "on" arm, recorded and eligible. */
	on: boolean;
	started: boolean;
	ended: boolean;
	chunk: number;
	bytes: number;
}

/** One player's session. Plain data (persist), keyed by tostring(UserId). */
interface PlayerSession {
	pid: string;
	sid: string;
	/** The pid is known (the DataStore read finished). */
	ready: boolean;
	/** The pid is temporary: the DataStore read failed. */
	temp: boolean;
	/** The pid this server created for a first visit (kept so a swap mid-lookup still knows it's a first visit). */
	created?: string;
	newp: boolean;
	/** Days since the last visit, -1 for a first visit or when unknown. */
	ret: number;
	/** Unix seconds of the first visit (the DataStore record). */
	first: number;
	/** Total seconds played before this session (the record's `play`; 0 on a first visit; undefined when unknown). */
	play?: number;
	/** plans/36 (missing in sessions handed over by older frameworks). */
	ext?: ExtendedState;
	/** Unix ms of the join. */
	joinedAt: number;
	joined: boolean;
	left: boolean;
	dev: DeviceKind;
	device?: HelloInfo;
	zone: string;
	zoneSince: number;
	screen: string;
	activity?: string;
	/** Active experiments: name -> variant. */
	exp: Map<string, string>;
	expJson: string;
	/** Whether each active experiment's variant was forced (settings or a dev override): a change emits a new row. */
	expForced?: Map<string, boolean>;
	/** The variants the game passed per experiment (the dev menu's list; at most EXPERIMENTS_MAX). */
	declared?: Map<string, string[]>;
	/** The player's own dev overrides (analytics/dev-control.ts), read at join for players the dev menu allows. */
	dexp?: Map<string, string>;
	stateText: string;
	pending: EventRow[];
	rec: RecordingState;
	clientEvents: number;
}

interface ServerStore {
	events: QueueState<EventRow>;
	recordings: QueueState<RecordingRow>;
	/** Kind "fleet" rows: their own queue, sent before `events`, so the events cap never drops them. */
	fleet: QueueState<EventRow>;
	/** Deploy report keys `s|j|r` already queued, oldest first (at most FLEET_SEEN_MAX). */
	fleetSeen: string[];
	/** Rows of a request that was running when the last generation stopped (sent again: at least once). */
	inflightEvents: EventRow[];
	inflightRecordings: RecordingRow[];
	/** Identity rows waiting to be sent, and those of a request running when the last generation stopped. */
	identities?: IdentityRow[];
	inflightIdentities?: IdentityRow[];
	budget: BucketState;
	/** Failed requests in a row. */
	failures: number;
	sent: number;
	rejected: number;
	/** Framework 0.7.6 (audit C2): recordings dropped because the backend refused even one alone (HTTP 413). */
	tooLarge?: number;
	lastError?: string;
	/** Added with the dev menu's analytics status (a store handed over from an older generation lacks them). */
	failed?: number;
	lastStatus?: number;
	/** os.time() of the last failed and the last accepted request. */
	lastErrorAt?: number;
	lastOkAt?: number;
	players: Map<string, PlayerSession>;
	/** os.time() of the last swap, for "left within 60 s of a swap". */
	lastSwapAt?: number;
	/** Generation whose start was logged. */
	logged?: number;
	/** Server-wide activity (`state(name)` without a player). */
	activity?: string;
}

interface CloseRelay {
	event?: BindableEvent;
	/** The generation listening (0 = none). */
	listening: number;
	done: boolean;
}

interface PlayerRecord {
	pid: string;
	first: number;
	last: number;
	/** Total seconds played (framework 0.7.2+; older records lack it). */
	play?: number;
}

function playOf(value: unknown): number | undefined {
	return typeIs(value, "number") && value === value && value >= 0 ? value : undefined;
}

function nowMs(): number {
	return DateTime.now().UnixTimestampMillis;
}

function newId(): string {
	return HttpService.GenerateGUID(false).gsub("%-", "")[0].lower();
}

function quote(text: string): string {
	return HttpService.JSONEncode(text);
}

/**
 * The join props with `jd` (plans/30) spliced in as written by encodeJoinData (HttpService.JSONEncode would turn an
 * empty GameJoinContext into `[]`). Left out if the props would pass PROPS_MAX_BYTES.
 */
function withJoinData(props: string, jd: string | undefined): string {
	if (jd === undefined || props.sub(1, 1) !== "{" || props.sub(1, 7) === `{"_trun`) return props;
	const text = props === "{}" ? `{"jd":${jd}}` : `${props.sub(1, -2)},"jd":${jd}}`;
	return text.size() <= PROPS_MAX_BYTES ? text : props;
}

function decode(text: string): unknown {
	return HttpService.JSONDecode(text);
}

function ageBucket(days: number): string {
	if (days < 1) return "<1d";
	if (days < 7) return "1-7d";
	if (days < 30) return "7-30d";
	if (days < 90) return "30-90d";
	if (days < 365) return "90-365d";
	if (days < 1095) return "1-3y";
	return "3y+";
}

/** Whether this generation runs inside `typetorch test --cloud` (cli/src/cloudtest.ts: stub kernel `test = true`, attribute). */
function isCloudTest(kernel: ServerKernel | undefined): boolean {
	if ((kernel as unknown as { test?: unknown } | undefined)?.test === true) return true;
	const [ok, flag] = pcall(() => Workspace.GetAttribute("TypeTorchTest"));
	return ok && flag === true;
}

function newSession(): PlayerSession {
	return {
		pid: "",
		sid: newId(),
		ready: false,
		temp: false,
		newp: false,
		ret: -1,
		first: 0,
		joinedAt: nowMs(),
		joined: false,
		left: false,
		dev: "unknown",
		zone: "",
		zoneSince: 0,
		screen: "",
		exp: new Map(),
		expJson: "{}",
		stateText: "",
		pending: [],
		rec: { decided: false, on: false, started: false, ended: false, chunk: 0, bytes: 0 },
		clientEvents: 0,
	};
}

function newStore(): ServerStore {
	return {
		events: newQueueState(),
		recordings: newQueueState(),
		fleet: newQueueState(),
		fleetSeen: [],
		inflightEvents: [],
		inflightRecordings: [],
		identities: [],
		inflightIdentities: [],
		budget: { tokens: HTTP_BURST, last: os.clock() },
		failures: 0,
		sent: 0,
		rejected: 0,
		players: new Map(),
	};
}

interface Zone {
	instance: Instance;
	name: string;
}

export class ServerAnalytics {
	private readonly store: ServerStore;
	private readonly events: RowQueue<EventRow>;
	private readonly recordings: RowQueue<RecordingRow>;
	private readonly fleet: RowQueue<EventRow>;
	private readonly sessions = new Map<Player, PlayerSession>();
	private readonly helloWaiting = new Set<Player>();
	private readonly clientBudgets = new Map<Player, BucketState>();
	private readonly lastChunkAt = new Map<Player, number>();
	private readonly errors = new Map<string, number>();
	private readonly zones = new Map<Instance, Zone>();
	private readonly kernel?: ServerKernel;
	private settings?: ResolvedSettings;
	private settingsErrors = new Array<string>();
	/** The first settings read finished (found or not), so experiment overrides are as known as they get. */
	private settingsTried = false;
	/** The settings' `fleet` value (Basin games send identities to the fleet API). */
	private fleetSettings?: unknown;
	private fleetSecret?: string;
	private nextFlushAt = 0;
	private backoffUntil = 0;
	private batchRows = BATCH_ROWS;
	/**
	 * Audit C2: recordings and identities per batch, halved by each 413 like `batchRows` (recordings grow back by
	 * doubling after a batch with recordings went through), and whether recordings go in a request of their own
	 * (after a 413 on a body that held both: the events then never wait behind a recording the backend can't take).
	 */
	private batchRecordings = BATCH_RECORDINGS;
	private batchIdentities = BATCH_IDENTITIES;
	private separateRecordings = false;
	private lastWarnAt = -math.huge;
	/** Lines held back by the one-a-minute limit since the last one that was printed. */
	private suppressed = 0;
	/** A failure line was printed since the last recovery line (so a recovery is only announced after an announced failure). */
	private outageLogged = false;
	private flushing = false;
	private closing = false;
	private readonly identity: { job: string; srv: string; place: number; art: string; seq: number; branch: string; channel: string };
	private sexp = "";
	private stopped = false;
	/**
	 * `typetorch test --cloud`: the payload boots headless in a Luau Execution task, where HttpService works. The engine
	 * then collects as usual but sends nothing (no rows, no identity rows, no HTTP), or every prod deploy would put a
	 * fake server session into the owner's analytics. Set by the stub kernel's `test` or the TypeTorchTest attribute.
	 */
	private readonly testMode: boolean;
	/** `options.positions`: event names whose game-code events carry the player's position (plus the settings' list). */
	private readonly positionNames: Set<string>;

	constructor(
		private readonly options: AnalyticsOptions,
		scope: GenerationScope,
		private readonly trove: Trove,
	) {
		this.kernel = scope.server;
		this.testMode = isCloudTest(scope.server);
		this.positionNames = optionPositions(options.positions);
		this.store = TypeTorch.persist(PERSIST_KEY, newStore);
		this.events = new RowQueue(this.store.events, EVENTS_CAP_UNCONFIGURED);
		this.recordings = new RowQueue(this.store.recordings, RECORDINGS_CAP);
		this.fleet = new RowQueue(this.store.fleet, FLEET_CAP);
		const artifact = TypeTorch.artifact;
		this.identity = {
			job: game.JobId,
			srv: TypeTorch.serverType,
			place: game.PlaceId,
			art: artifact.id,
			seq: artifact.seq ?? 0,
			branch: TypeTorch.branch,
			// Kernel 0.3.9: what the branch is (a dev branch on a public server is "dev"); older kernels: the rules.
			channel: TypeTorch.branchChannel ?? TypeTorch.channel,
		};
		this.sexp = this.serverExperiment();

		// A request that was running when the last generation stopped: send its rows again.
		if (this.store.inflightEvents.size() > 0) this.requeueEvents(this.store.inflightEvents);
		if (this.store.inflightRecordings.size() > 0) this.recordings.requeue(this.store.inflightRecordings);
		// Stores from before identities existed (a hot swap from an older framework) have neither list.
		if (this.store.identities === undefined) this.store.identities = [];
		const handedOver = this.store.inflightIdentities ?? [];
		if (handedOver.size() > 0) this.requeueIdentities(handedOver);
		this.store.inflightIdentities = [];
		this.store.inflightEvents = [];
		this.store.inflightRecordings = [];

		trove.add(() => {
			this.stopped = true;
		});
		// The dev menu (Status > Analytics, the Attention list) reads the counters through this.
		trove.add(registerAnalyticsStatus(() => this.stats()));
		// The dev menu's Server > Experiments (a dev picks their own variant) through this.
		trove.add(registerDevExperiments({ list: (player) => this.devList(player), set: (player, name, variant) => this.devSet(player, name, variant) }));
		// Notifications (and later built-ins) write their rows here (analytics/rows.ts).
		trove.add(registerBuiltinRows((target, kind, name, props) => this.builtinRow(target, kind, name, props)));
		// Feedback (plans/32) reads the session's play time (play_s) through this.
		trove.add(registerBuiltinSessions((player) => this.builtinSession(player)));
		if (this.testMode) print("[analytics] cloud test: rows are collected but nothing is sent (no uploads, no identity rows)");
		this.startSettings();
		this.startIntake();
		this.startSessions();
		if (options.tech !== false) this.startTech();
		if (options.zones !== false) this.startZones();
		if (options.fleet !== false) this.startFleet();
		this.startFlushing();
		this.startClose();
	}

	// Identity and rows ------------------------------------------------------------------------------------------------

	private serverExperiment(): string {
		const kernel = this.kernel;
		if (!kernel || !typeIs((kernel as unknown as Record<string, unknown>).experiment, "function")) return "";
		const [ok, info] = pcall(() => kernel.experiment!());
		return ok && info !== undefined ? info.artifactId : "";
	}

	private stateOf(session: PlayerSession | undefined): string {
		const parts = new Array<string>();
		if (session && session.zone !== "") parts.push(`zone:${session.zone}`);
		if (session && session.screen !== "") parts.push(`screen:${session.screen}`);
		const activity = session?.activity ?? this.store.activity;
		if (activity !== undefined && activity !== "") parts.push(`activity:${activity}`);
		return parts.join("|");
	}

	private refreshState(session: PlayerSession) {
		session.stateText = this.stateOf(session);
	}

	/** Builds a row stamped with the identity and the player's session, and queues it (or holds it until the pid). */
	emit(session: PlayerSession | undefined, kind: EventKind, name: string, props: string, src: "server" | "client" = "server", t?: number) {
		if (this.stopped) return;
		const id = this.identity;
		const row: EventRow = {
			v: SCHEMA_VERSION,
			t: t ?? nowMs(),
			kind,
			name,
			pid: session?.pid ?? "",
			sid: session?.sid ?? "",
			job: id.job,
			srv: id.srv,
			place: id.place,
			art: id.art,
			seq: id.seq,
			branch: id.branch,
			channel: id.channel,
			dev: session?.dev ?? "unknown",
			newp: session?.newp ?? false,
			state: session ? session.stateText : this.stateOf(undefined),
			exp: session?.expJson ?? "{}",
			sexp: this.sexp,
			src,
			props,
		};
		if (session && !session.ready) {
			if (session.pending.size() < PENDING_MAX) session.pending.push(row);
			return;
		}
		this.events.push(row);
	}

	/** Puts events-table rows back: fleet rows to their own queue, the rest to `events`. */
	private requeueEvents(rows: EventRow[]) {
		const fleet = new Array<EventRow>();
		const events = new Array<EventRow>();
		for (const row of rows) (row.kind === "fleet" ? fleet : events).push(row);
		this.fleet.requeue(fleet);
		this.events.requeue(events);
	}

	/** A "fleet" row (server-only, src server) on the fleet queue. */
	private emitFleet(name: string, props: object) {
		if (this.stopped) return;
		const id = this.identity;
		this.fleet.push({
			v: SCHEMA_VERSION,
			t: nowMs(),
			kind: "fleet",
			name,
			pid: "",
			sid: "",
			job: id.job,
			srv: id.srv,
			place: id.place,
			art: id.art,
			seq: id.seq,
			branch: id.branch,
			channel: id.channel,
			dev: "unknown",
			newp: false,
			state: this.stateOf(undefined),
			exp: "{}",
			sexp: this.sexp,
			src: "server",
			props: encodeProps(props),
		});
	}

	/** A built-in's row (analytics/rows.ts): on the player's session when they are here, else a server row (no pid). */
	private builtinRow(target: Player | number | undefined, kind: EventKind, name: string, props: object) {
		if (!isEventName(name)) return;
		let player: Player | undefined;
		if (typeIs(target, "Instance")) player = target;
		else if (typeIs(target, "number")) player = Players.GetPlayerByUserId(target);
		const session = player !== undefined && player.Parent === Players ? this.sessionOf(player) : player !== undefined ? this.sessions.get(player) : undefined;
		this.emit(session, kind, name, encodeProps(props));
	}

	/** A built-in's view of the player's session (analytics/rows.ts): undefined when they have none (left, stopped). */
	private builtinSession(player: Player) {
		// Never creates one (sessionOf would, for a player whose PlayerRemoving already ran).
		if (this.stopped || player.Parent !== Players) return undefined;
		const session = this.sessions.get(player);
		if (!session || session.left) return undefined;
		return { playSeconds: math.max(0, math.floor((nowMs() - session.joinedAt) / 1000)) };
	}

	/** The player's session; created now if game code is faster than the engine's own join handler. */
	sessionOf(player: Player): PlayerSession | undefined {
		const session = this.sessions.get(player);
		if (session || this.stopped || player.Parent !== Players) return session;
		this.onPlayer(player);
		return this.sessions.get(player);
	}

	/**
	 * Game code's events. `player` undefined: a server-only event (no pid). `position`: add that player's character
	 * position (`px`, `py`, `pz`); without it, events named in the `positions` lists get the event player's.
	 */
	track(player: Player | undefined, kind: EventKind, name: string, props?: object, position?: Player) {
		if (!isEventName(name)) {
			$warn(`[analytics] ${kind} event name must be 1-64 characters: ${tostring(name).sub(1, 80)}`);
			return;
		}
		const session = player ? this.sessionOf(player) : undefined;
		if (player && !session) return;
		const from = position ?? (player !== undefined && this.wantsPosition(name) ? player : undefined);
		this.emit(session, kind, name, encodeProps(from !== undefined ? withPosition(props, characterPosition(from)) : props));
	}

	/** The event name is in `options.positions` or the settings' `positions`. */
	private wantsPosition(name: string): boolean {
		return this.positionNames.has(name) || this.settings?.positions.has(name) === true;
	}

	/** Activity: per player, or server-wide (every player without their own) when `player` is undefined. */
	setActivity(player: Player | undefined, activity: string | undefined) {
		if (activity !== undefined && !isEventName(activity)) return;
		if (player) {
			const session = this.sessionOf(player);
			if (!session) return;
			const from = session.activity ?? this.store.activity ?? "";
			session.activity = activity;
			this.refreshState(session);
			const to = activity ?? this.store.activity ?? "";
			if (from !== to) this.emit(session, "state", "activity", encodeProps({ to, from }));
			return;
		}
		const before = this.store.activity ?? "";
		this.store.activity = activity;
		if (before === (activity ?? "")) return;
		for (const [, session] of this.sessions) {
			if (session.activity !== undefined || session.left) continue;
			this.refreshState(session);
			this.emit(session, "state", "activity", encodeProps({ to: activity ?? "", from: before }));
		}
	}

	setScreen(session: PlayerSession, screen: string, src: "server" | "client", t?: number, props?: string) {
		const from = session.screen;
		if (from === screen) return;
		session.screen = screen;
		this.refreshState(session);
		this.emit(session, "state", "screen", props ?? encodeProps({ to: screen, from }), src, t);
	}

	// Experiments ------------------------------------------------------------------------------------------------------

	/** The overrides as this player sees them (their own `players` entry only; hello). */
	private overrides(player: Player, session: PlayerSession): Record<string, ExperimentOverride> {
		const result: Record<string, ExperimentOverride> = {};
		if (this.settings) for (const [name, override] of this.settings.experiments) result[name] = playerOverride(override, player.UserId, session.pid)!;
		// The player's own dev overrides win (only their own; the client's assignVariant ignores a variant it doesn't have).
		if (session.dexp !== undefined && session.dexp.size() > 0 && devOverrideAllowed(player)) {
			for (const [name, variant] of session.dexp) result[name] = { ...(result[name] ?? {}), player: variant };
		}
		return result;
	}

	/** This player's override of `name`: the settings' (their `players` entry) with their own dev override on top. */
	private overrideFor(player: Player, session: PlayerSession, name: string): ExperimentOverride | undefined {
		const fromSettings = playerOverride(this.settings?.experiments.get(name), player.UserId, session.pid);
		const mine = session.dexp?.get(name);
		if (mine === undefined || !devOverrideAllowed(player)) return fromSettings;
		return { ...(fromSettings ?? {}), player: mine };
	}

	/** The player's variant (stamped on their later events while active). May yield until the player's pid loads. */
	experiment(player: Player, name: string, variants: string[]): string {
		const control = variants[0] ?? "";
		if (!isExperimentName(name) || !isVariantList(variants)) {
			$warn(`[analytics] experiment("${tostring(name).sub(1, 64)}"): bad name or variants (1-16 distinct names)`);
			return control;
		}
		const session = this.sessionOf(player);
		if (!session) return control;
		const deadline = os.clock() + 10;
		while ((!session.ready || !this.settingsTried) && os.clock() < deadline && !this.stopped) task.wait(0.1);
		if (!session.ready) return control;
		return this.assign(player, session, name, variants);
	}

	/** experiment() once the pid is known: never yields (the hello's built-in experiment calls it directly). */
	private assign(player: Player, session: PlayerSession, name: string, variants: string[]): string {
		const control = variants[0] ?? "";
		if (!session.exp.has(name) && session.exp.size() >= EXPERIMENTS_MAX) {
			this.warn(`experiment("${name}") not assigned: a session holds at most ${EXPERIMENTS_MAX} experiments`);
			return control;
		}
		const declared = (session.declared ??= new Map());
		if (declared.has(name) || declared.size() < EXPERIMENTS_MAX) declared.set(name, [...variants]);
		const assignment = assignVariant(session.pid, name, variants, this.overrideFor(player, session, name));
		const current = session.exp.get(name);
		const forced = (session.expForced ??= new Map());
		// A new row when the variant changes, or when the same variant became (or stopped being) forced: the backend
		// leaves forced players out of the results, so it must hear about a dev override even of the variant they had.
		if (assignment.active && (current !== assignment.variant || (forced.get(name) ?? false) !== assignment.forced)) {
			session.exp.set(name, assignment.variant);
			forced.set(name, assignment.forced);
			session.expJson = encodeProps(session.exp as unknown as object);
			this.emit(
				session,
				"experiment",
				name,
				// vi: the variant's 1-based position in the game's list (the backend's sample ratio check needs the order).
				encodeProps({ variant: assignment.variant, variants: variants.size(), vi: (variants.indexOf(assignment.variant) + 1) || undefined, forced: assignment.forced || undefined }),
			);
		} else if (!assignment.active && current !== undefined) {
			session.exp.delete(name);
			forced.delete(name);
			session.expJson = encodeProps(session.exp as unknown as object);
		}
		return assignment.variant;
	}

	// Dev overrides (analytics/dev-control.ts) -------------------------------------------------------------------------

	/** The dev menu's list: every experiment the game asked about for this player, plus their overrides and the settings'. */
	private devList(player: Player): DevExperiment[] {
		const session = this.sessionOf(player);
		if (!session || !session.ready) return [];
		const names = new Set<string>();
		for (const [name] of session.declared ?? new Map<string, string[]>()) names.add(name);
		for (const [name] of session.dexp ?? new Map<string, string>()) names.add(name);
		if (this.settings) for (const [name] of this.settings.experiments) names.add(name);
		const list = new Array<DevExperiment>();
		for (const name of names) {
			const variants = session.declared?.get(name);
			const override = session.dexp?.get(name);
			const entry: DevExperiment = { name, active: this.settings?.experiments.get(name)?.active !== false, override };
			if (variants !== undefined) {
				const assignment = assignVariant(session.pid, name, variants, this.overrideFor(player, session, name));
				entry.variants = [...variants];
				entry.variant = assignment.variant;
				entry.active = assignment.active;
				entry.how = !assignment.forced ? "random" : override !== undefined && override === assignment.variant ? "dev" : "settings";
			}
			list.push(entry);
		}
		list.sort((a, b) => a.name < b.name);
		return list;
	}

	/** Sets or clears the player's own override: in the session at once, then the DataStore, then the stamp and hello. */
	private devSet(player: Player, name: string, variant: string | undefined): DevExperimentsReply {
		if (!devOverrideAllowed(player)) error("not allowed here", 0);
		if (!isExperimentName(name)) error("bad experiment name", 0);
		const session = this.sessionOf(player);
		if (!session || !session.ready) error("your analytics session isn't ready yet", 0);
		const variants = session.declared?.get(name);
		if (variant !== undefined) {
			if (!isVariantName(variant)) error("bad variant", 0);
			// Only variants the game passed: otherwise the game would ignore it and the menu would show a lie.
			if (variants === undefined) error(`the game hasn't asked for your variant of ${name} yet`, 0);
			if (!variants.includes(variant)) error(`${name} has no variant ${variant}`, 0);
		}
		const mine = (session.dexp ??= new Map());
		if (variant === undefined) mine.delete(name);
		else {
			if (!mine.has(name) && mine.size() >= DEV_OVERRIDES_MAX) error(`at most ${DEV_OVERRIDES_MAX} overrides`, 0);
			mine.set(name, variant);
		}
		const saved = session.temp ? false : this.writeDevOverrides(player.UserId, name, variant);
		// Stamp it now (a new experiment row, forced while the override holds) and tell the client (its own assignment).
		if (variants !== undefined) this.experiment(player, name, variants);
		if (session.device !== undefined && !this.helloWaiting.has(player)) this.sendHello(player, session);
		return { experiments: this.devList(player), saved };
	}

	/** Reads the player's stored overrides (one read; only for players the dev menu allows). */
	private readDevOverrides(userId: number): Map<string, string> | undefined {
		const store = this.dataStore();
		if (!store) return undefined;
		this.countBudget("datastore", "read");
		const [ok, value] = pcall(() => store.GetAsync(`${DEV_OVERRIDE_PREFIX}${userId}`)[0]);
		return ok ? cleanDevOverrides(value, isExperimentName) : undefined;
	}

	/** Writes one change into the stored overrides (merged, so two servers don't undo each other). */
	private writeDevOverrides(userId: number, name: string, variant: string | undefined): boolean {
		const store = this.dataStore();
		if (!store) return false;
		this.countBudget("datastore", "read");
		this.countBudget("datastore", "write");
		const [ok] = pcall(() =>
			store.UpdateAsync(`${DEV_OVERRIDE_PREFIX}${userId}`, (old: unknown) => {
				const merged = cleanDevOverrides(old, isExperimentName);
				if (variant === undefined) merged.delete(name);
				else if (merged.has(name) || merged.size() < DEV_OVERRIDES_MAX) merged.set(name, variant);
				const value: Record<string, string> = {};
				for (const [key, chosen] of merged) value[key] = chosen;
				return $tuple(value);
			}),
		);
		return ok;
	}

	// Settings ---------------------------------------------------------------------------------------------------------

	private applySettings(parsed: ParsedSettings) {
		const errorsText = parsed.errors.join("; ");
		if (errorsText !== this.settingsErrors.join("; ") && errorsText !== "") {
			$warn(`[analytics] the sink settings (settings.backend or settings.analytics): ${errorsText}`);
		}
		this.settingsErrors = parsed.errors;
		const hadSettings = this.settings !== undefined;
		this.settings = parsed.settings;
		this.events.cap = parsed.settings ? EVENTS_CAP : EVENTS_CAP_UNCONFIGURED;
		// New settings (a fixed token or URL): try at once.
		this.backoffUntil = 0;
		this.store.failures = 0;
		if (!hadSettings && parsed.settings) this.nextFlushAt = os.clock() + 2;
		for (const [player, session] of this.sessions) {
			if (session.ready && !this.helloWaiting.has(player) && session.device !== undefined) this.sendHello(player, session);
		}
	}

	private startSettings() {
		const given = this.options.settings;
		if (given !== undefined) {
			this.applySettings(parseSettings(given, decode));
			this.settingsTried = true;
			return;
		}
		// Kernel 0.3.8 (plans/20): the signed settings record's `analytics` (the sink) and `fleet` (identities on Basin),
		// live through the kernel's change hook. Older kernels have no settings (no ConfigService fallback): pass
		// `new AnalyticsEngine({ settings })`.
		if (!settingsSupported()) {
			if (this.kernel !== undefined && this.kernel.test !== true) {
				$warn(
					`[analytics] no sink settings: they come from the signed settings record (kernel 0.3.8+, "typetorch backend setup"); this server runs kernel ${this.kernel.kernelVersion}. Or pass new AnalyticsEngine({ settings })`,
				);
			}
			this.settingsTried = true;
			return;
		}
		let lastRaw: string | undefined;
		const apply = (settings: KernelSettings | undefined) => {
			// Kernel 0.4.0 / plans/21: `backend` = { url, key, analytics? } is one URL and one key for everything; the old
			// `fleet` / `analytics` while it is missing (and `analytics` for a Basin sink, which `backend` can't describe).
			this.fleetSettings = settings?.backend ?? settings?.fleet;
			// Secrets store: the Secrets Store name for that key (backend.key, else fleet.token), names only.
			this.fleetSecret = secretNameFor(settings?.secrets, settings?.backend !== undefined ? "backend.key" : "fleet.token");
			const value = sinkSettings(settings?.backend, settings?.analytics, decode, settings?.secrets);
			// Compare without decoding twice; the text never reaches a log.
			const [encodedOk, raw] = pcall(() => (value === undefined ? "" : HttpService.JSONEncode(value)));
			const text = encodedOk ? raw : tostring(os.clock());
			if (text === lastRaw) return;
			lastRaw = text;
			this.applySettings(parseSettings(value, decode));
		};
		apply(currentSettings());
		this.settingsTried = true;
		this.trove.add(onSettings(apply));
	}

	// Sessions ---------------------------------------------------------------------------------------------------------

	private dataStore(): DataStore | undefined {
		const [ok, store] = pcall(() => DataStoreService.GetDataStore(PLAYER_STORE));
		return ok ? store : undefined;
	}

	private waitForBudget(kind: Enum.DataStoreRequestType) {
		const deadline = os.clock() + 10;
		while (os.clock() < deadline) {
			const [ok, budget] = pcall(() => DataStoreService.GetRequestBudgetForRequestType(kind));
			if (!ok || budget >= 1) return;
			task.wait(1);
		}
	}

	/** One read per join, with retries. (true, record | undefined) or (false) when the store can't be read. */
	private readRecord(userId: number): [boolean, PlayerRecord?] {
		const store = this.dataStore();
		if (!store) return [false];
		for (let attempt = 1; attempt <= 3; attempt++) {
			this.waitForBudget(Enum.DataStoreRequestType.GetAsync);
			this.countBudget("datastore", "read");
			const [ok, value] = pcall(() => store.GetAsync(`p/${userId}`)[0]);
			if (ok) {
				if (!typeIs(value, "table")) return [true, undefined];
				const record = value as Partial<PlayerRecord>;
				if (!typeIs(record.pid, "string") || record.pid.size() < 8) return [true, undefined];
				return [
					true,
					{ pid: record.pid, first: typeIs(record.first, "number") ? record.first : 0, last: typeIs(record.last, "number") ? record.last : 0, play: playOf(record.play) },
				];
			}
			task.wait(attempt * 2);
		}
		return [false];
	}

	/**
	 * Writes the record (first join, leave). Keeps a pid another server wrote first; returns the stored pid. `played`
	 * (seconds, at a leave) is added to `play`; a record without `play` (older frameworks) keeps none (unknown), and a
	 * new record starts it at `played` (0 at the first join).
	 *
	 * Framework 0.7.6 (audit, erasure resurrection): `erased` given (a leave) means the record must already exist with
	 * this `pid`, as this session loaded or created it. A missing record (a Right to Erasure deleted `p/<UserId>` while
	 * the player was here) or another pid (erased, then created again by a later join elsewhere) is not written: the
	 * UpdateAsync is cancelled and `erased()` runs, so the pid <-> UserId link is never recreated.
	 */
	private writeRecord(userId: number, pid: string, first: number, played = 0, erased?: () => void): string | undefined {
		const store = this.dataStore();
		if (!store) return undefined;
		const now = os.time();
		for (let attempt = 1; attempt <= 3; attempt++) {
			this.waitForBudget(Enum.DataStoreRequestType.UpdateAsync);
			// UpdateAsync uses both the read and the write budget.
			this.countBudget("datastore", "read");
			this.countBudget("datastore", "write");
			let stored = pid;
			let gone = false;
			const [ok] = pcall(() =>
				store.UpdateAsync(`p/${userId}`, (old: unknown) => {
					const record = typeIs(old, "table") ? (old as Partial<PlayerRecord>) : undefined;
					const valid = record !== undefined && typeIs(record.pid, "string") && record.pid.size() >= 8;
					if (erased !== undefined && (!valid || record!.pid !== pid)) {
						gone = true;
						// nil cancels the UpdateAsync: nothing is written.
						return $tuple(undefined as unknown as PlayerRecord);
					}
					gone = false;
					if (record && typeIs(record.pid, "string") && record.pid.size() >= 8) {
						stored = record.pid;
						const play = playOf(record.play);
						return $tuple({
							pid: record.pid,
							first: typeIs(record.first, "number") ? record.first : first,
							last: now,
							play: play !== undefined ? play + played : undefined,
						});
					}
					stored = pid;
					return $tuple({ pid, first, last: now, play: played });
				}),
			);
			if (ok) {
				if (gone) {
					erased!();
					return undefined;
				}
				return stored;
			}
			task.wait(attempt * 2);
		}
		return undefined;
	}

	/**
	 * Audit (erasure resurrection): the player's record was erased while they played. Their queued identity rows (the
	 * pid <-> UserId link the backend just deleted) and their queued events and recordings go, so nothing re-links or adds to the pid.
	 */
	private forgetErased(userId: number, pid: string) {
		const identities = this.identityList();
		const keptIdentities = identities.filter((row) => row.uid !== userId);
		const droppedIdentities = identities.size() - keptIdentities.size();
		this.store.identities = keptIdentities;
		const rows = this.store.events.rows;
		const keptRows = rows.filter((row) => row.pid !== pid);
		const droppedRows = rows.size() - keptRows.size();
		rows.clear();
		for (const row of keptRows) rows.push(row);
		const chunks = this.store.recordings.rows;
		const keptChunks = chunks.filter((row) => row.pid !== pid);
		const droppedChunks = chunks.size() - keptChunks.size();
		chunks.clear();
		for (const row of keptChunks) chunks.push(row);
		print(`[analytics] a leaving player's record was erased (Right to Erasure): not recreated; dropped ${droppedIdentities} queued identity, ${droppedRows} queued event and ${droppedChunks} queued recording rows`);
	}

	/**
	 * Loads (or creates) the player's pid, then releases their held rows and answers their client. Results go into the
	 * persisted session even if this generation stopped meanwhile; a lookup that another generation finished first
	 * changes nothing.
	 */
	private resolve(player: Player, session: PlayerSession) {
		const [ok, record] = this.readRecord(player.UserId);
		if (session.ready) return;
		const nowSeconds = os.time();
		let pid: string;
		let newp = false;
		let temp = false;
		let first = nowSeconds;
		let ret = -1;
		let play: number | undefined;
		if (ok && record) {
			pid = record.pid;
			first = record.first;
			play = record.play;
			// Created by this server for this session (a swap restarted the lookup): still the first visit.
			newp = session.created !== undefined && record.pid === session.created;
			if (!newp && record.last > 0) ret = math.max(0, math.floor((nowSeconds - record.last) / 86400));
		} else if (ok) {
			const created = session.created ?? newId();
			session.created = created;
			const stored = this.writeRecord(player.UserId, created, nowSeconds);
			pid = stored ?? created;
			// Another server created the record first (two joins at once): not a first visit here.
			newp = stored === created;
			temp = stored === undefined;
			if (newp) play = 0;
		} else {
			// The store can't be read (Studio without API access, an outage): a session-only id, never recorded.
			pid = `t${newId().sub(2)}`;
			temp = true;
		}
		// The player's own dev overrides (dev-control.ts): one read, only for players the dev menu allows.
		if (!temp && session.dexp === undefined && devOverrideAllowed(player)) {
			const stored = this.readDevOverrides(player.UserId);
			if (stored !== undefined) session.dexp = stored;
		}
		if (session.ready) return;
		session.pid = pid;
		session.newp = newp;
		session.temp = temp;
		session.first = first;
		session.ret = ret;
		// A first visit (also one a swap restarted) has played nothing before.
		session.play = newp ? 0 : play;
		session.ready = true;
		this.tellKernelPid(player, pid);
		if (this.options.identity !== false) this.queueIdentity(player.UserId, pid);
		for (const row of session.pending) {
			row.pid = session.pid;
			row.newp = session.newp;
			this.events.push(row);
		}
		session.pending = [];
		if (this.helloWaiting.has(player)) this.sendHello(player, session);
	}

	/**
	 * Kernel 0.4.0 (plans/21 C): the kernel's error reports count affected players by pid (never a name or UserId), so
	 * the kernel hears each player's pid. Older kernels: nothing.
	 */
	private tellKernelPid(player: Player, pid: string) {
		const kernel = this.kernel;
		if (kernel === undefined || pid === "" || !typeIs((kernel as unknown as Record<string, unknown>).setAnalyticsId, "function")) return;
		pcall(() => kernel.setAnalyticsId!(player, pid));
	}

	/** Kernel 0.4.0: counts this engine's own requests for the budget view (older kernels: nothing). */
	private countBudget(kind: BudgetKind, op: string, n = 1) {
		const kernel = this.kernel;
		if (kernel === undefined || !typeIs((kernel as unknown as Record<string, unknown>).budgetCount, "function")) return;
		pcall(() => kernel.budgetCount!("analytics", kind, op, n));
	}

	/** A player in this server's pid (free: their session), for the join row's ref / follow / party. */
	private pidHere(userId: number): string | undefined {
		for (const [other, session] of this.sessions) if (other.UserId === userId && session.ready && !session.temp) return session.pid;
		return undefined;
	}

	/**
	 * A player not in this server: this game's record of them (one GetAsync, no retries, only with read budget to
	 * spare). undefined when unknown (never seen by this game, no budget, or the store can't be read).
	 */
	private pidFromRecord(userId: number, store: DataStore | undefined): string | undefined {
		if (!store) return undefined;
		const [budgetOk, budget] = pcall(() => DataStoreService.GetRequestBudgetForRequestType(Enum.DataStoreRequestType.GetAsync));
		if (!budgetOk || budget < JOIN_LOOKUP_BUDGET) return undefined;
		this.countBudget("datastore", "read");
		const [ok, value] = pcall(() => store.GetAsync(`p/${userId}`)[0]);
		if (!ok || !typeIs(value, "table")) return undefined;
		const pid = (value as Partial<PlayerRecord>).pid;
		return typeIs(pid, "string") && pid.size() >= 8 ? pid : undefined;
	}

	/** The join row's join metadata (analytics/join.ts): GetJoinData, the player facts, the launch data's verdict. */
	private joinSource(player: Player): [props: Record<string, unknown>, jd: string | undefined] {
		const mode: JoinDataMode = this.settings?.joinData ?? "full";
		const [ok, raw] = pcall(() => player.GetJoinData());
		const facts: JoinFacts = {
			userId: player.UserId,
			gameId: game.GameId,
			followUserId: player.FollowUserId,
			accountAge: player.AccountAge,
		};
		const [localeOk, locale] = pcall(() => player.LocaleId);
		if (localeOk) facts.locale = locale;
		const [verifiedOk, verified] = pcall(() => player.HasVerifiedBadge);
		if (verifiedOk) facts.verified = verified;
		facts.membership = player.MembershipType.Name;
		let data: JoinDataLike | undefined;
		let launch: LaunchVerdict;
		if (ok && raw) {
			data = {
				SourcePlaceId: raw.SourcePlaceId,
				SourceGameId: raw.SourceGameId,
				ReferredByPlayerId: raw.ReferredByPlayerId,
				Members: typeIs(raw.Members, "table") ? [...raw.Members] : undefined,
				HasTeleportData: raw.TeleportData !== undefined,
				LaunchData: typeIs(raw.LaunchData, "string") ? raw.LaunchData : undefined,
			};
			const context = raw.GameJoinContext;
			if (context !== undefined) {
				const name = (value: unknown) => (typeIs(value, "EnumItem") ? value.Name : undefined);
				const text = (value: unknown) => (typeIs(value, "string") ? value.sub(1, 32) : typeIs(value, "number") ? tostring(value) : undefined);
				const [contextOk, read] = pcall(() => ({
					JoinSource: name(context.JoinSource),
					ItemType: name(context.ItemType),
					AssetId: text(context.AssetId),
					OutfitId: text(context.OutfitId),
					AssetType: name(context.AssetType),
				}));
				if (contextOk) data.GameJoinContext = read;
			}
			if (raw.TeleportData !== undefined) {
				const [encodedOk, encoded] = pcall(() => HttpService.JSONEncode(raw.TeleportData));
				if (encodedOk) facts.tpBytes = encoded.size();
			}
			// The same check the notifications server makes (both verify; neither trusts the other's copy).
			const settings = currentSettings();
			const verdict = verifyToken(data.LaunchData, player.UserId, readKeys(settings?.backend?.notify), os.time());
			launch = verdict === undefined ? undefined : verdict.ok ? { ok: true, nid: verdict.nid, kind: verdict.kind } : { ok: false, why: verdict.why };
		}
		// joinData "off": none of the pid props, so no lookups either.
		const wanted = mode === "off" ? [] : wantedUserIds(data, facts);
		const pids = new Map<number, string>();
		// The player's own pid, when a party lists them (jd.Members): free.
		const own = this.pidHere(player.UserId);
		if (own !== undefined) pids.set(player.UserId, own);
		// Players here first (free), then at most JOIN_LOOKUPS_MAX DataStore reads per join, in wanted order (ref, follow,
		// party).
		let store: DataStore | undefined;
		let reads = 0;
		for (const userId of wanted) {
			const here = this.pidHere(userId);
			if (here !== undefined) {
				pids.set(userId, here);
				continue;
			}
			if (this.stopped || reads >= JOIN_LOOKUPS_MAX) continue;
			reads += 1;
			store = store ?? this.dataStore();
			const pid = this.pidFromRecord(userId, store);
			if (pid !== undefined) pids.set(userId, pid);
		}
		const pidOf = (userId: number) => pids.get(userId);
		const props = joinProps(data, facts, pidOf, launch, { launchPrefix: this.settings?.joinLaunchPrefix === true, mode });
		// plans/30: the raw join data, privacy-safe, from the same lookups (no read of its own).
		let jd: string | undefined;
		if (mode === "full" && ok) {
			const [built, value] = pcall(() => joinDataJson(raw, player.FollowUserId, pidOf, (item) => HttpService.JSONEncode(item), quote));
			if (built && value !== undefined) jd = encodeJoinData(value, quote);
		}
		return [props, jd];
	}

	/**
	 * How many of the player's friends are in this server: one `GetFriendsAsync` per join (at most FRIEND_PAGES_MAX
	 * pages) intersected with the players here, instead of an IsFriendsWith call per player. Stops early once every
	 * other player was found; after each yield it stops with the count so far if the player left or the generation
	 * stopped. No call when the player is alone; a failed call counts what it read (0 at first).
	 */
	private friendsHere(player: Player): number {
		const others = new Set<number>();
		for (const other of Players.GetPlayers()) if (other !== player) others.add(other.UserId);
		if (others.size() === 0) return 0;
		const [ok, pages] = pcall(() => Players.GetFriendsAsync(player.UserId as never));
		if (!ok || pages === undefined) return 0;
		let count = 0;
		for (let page = 1; page <= FRIEND_PAGES_MAX; page++) {
			if (this.stopped || player.Parent === undefined) break;
			const [pageOk, entries] = pcall(() => pages.GetCurrentPage());
			if (!pageOk || !typeIs(entries, "table")) break;
			for (const entry of entries) {
				if (typeIs(entry, "table") && others.delete(entry.Id)) count += 1;
			}
			if (others.size() === 0 || pages.IsFinished || page === FRIEND_PAGES_MAX) break;
			const [nextOk] = pcall(() => pages.AdvanceToNextPageAsync());
			if (!nextOk) break;
		}
		return count;
	}

	/**
	 * The join's player policy (PolicyService:GetPolicyInfoForPlayerAsync): `pol` = `ok`, `failed` or `timeout` (no answer in
	 * POLICY_WAIT s), and with `ok` the answer: `pol_ads`, `pol_rand` (paid random items restricted), `pol_trade` (paid
	 * item trading allowed), `pol_share` (content sharing allowed), `pol_subs` (eligible to buy a subscription), `pol_cn`
	 * (China policies), `pol_links` (the allowed external link references, comma separated, "" = none).
	 */
	private policyProps(player: Player, props: Record<string, unknown>) {
		let info: Record<string, unknown> | undefined;
		let failed = false;
		task.spawn(() => {
			const [ok, result] = pcall(() => PolicyService.GetPolicyInfoForPlayerAsync(player));
			if (ok && typeIs(result, "table")) info = result as unknown as Record<string, unknown>;
			else failed = true;
		});
		const deadline = os.clock() + POLICY_WAIT;
		while (info === undefined && !failed && os.clock() < deadline && player.Parent !== undefined && !this.stopped) task.wait(0.1);
		const answer = info as Record<string, unknown> | undefined;
		if (answer === undefined) {
			props.pol = failed ? "failed" : "timeout";
			return;
		}
		props.pol = "ok";
		props.pol_ads = answer.AreAdsAllowed === true;
		props.pol_rand = answer.ArePaidRandomItemsRestricted === true;
		props.pol_trade = answer.IsPaidItemTradingAllowed === true;
		props.pol_share = answer.IsContentSharingAllowed === true;
		props.pol_subs = answer.IsEligibleToPurchaseSubscription === true;
		props.pol_cn = answer.IsSubjectToChinaPolicies === true;
		const links = typeIs(answer.AllowedExternalLinkReferences, "table") ? (answer.AllowedExternalLinkReferences as string[]) : [];
		props.pol_links = links.join(",").sub(1, 120);
	}

	private emitJoin(player: Player, session: PlayerSession) {
		const deadline = os.clock() + DEVICE_WAIT;
		while (session.device === undefined && os.clock() < deadline && player.Parent !== undefined && !this.stopped) task.wait(0.25);
		if (session.joined || this.stopped) return;
		session.joined = true;
		const [props, jd] = this.joinSource(player);
		props.age = ageBucket(player.AccountAge);
		props.prem = player.MembershipType === Enum.MembershipType.Premium;
		const [countryOk, country] = pcall(() => LocalizationService.GetCountryRegionForPlayerAsync(player));
		if (countryOk) props.country = country;
		// The player's Roblox language setting ("en-us"): the explorer's Demographics page groups it by language.
		const [localeOk, locale] = pcall(() => player.LocaleId);
		if (localeOk && typeIs(locale, "string") && locale !== "" && locale.size() <= 16) props.locale = locale;
		this.policyProps(player, props);
		props.trust = deviceTrust(player);
		props.friends = this.friendsHere(player);
		props.ret = session.ret;
		// The engine started after this player joined (created later, or added by a deploy).
		if (nowMs() - session.joinedAt > 60000) props.late = true;
		this.emit(session, "session", "join", withJoinData(encodeProps(props), jd), "server", session.joinedAt);
	}

	private onPlayer(player: Player) {
		if (this.sessions.has(player) || this.stopped) return;
		const key = tostring(player.UserId);
		let session = this.store.players.get(key);
		if (!session || session.left) {
			session = newSession();
			this.store.players.set(key, session);
		}
		this.sessions.set(player, session);
		this.refreshState(session);
		const current = session;
		if (!current.ready) task.spawn(() => this.resolve(player, current));
		// A session handed over by an older generation: the kernel may not know its pid yet (kernel 0.4.0 error reports).
		else this.tellKernelPid(player, current.pid);
		if (!current.joined && this.options.sessions !== false) task.spawn(() => this.emitJoin(player, current));
	}

	private leave(player: Player, why: string) {
		const session = this.sessions.get(player);
		if (!session || session.left) return;
		session.left = true;
		const now = nowMs();
		if (session.zone !== "") {
			this.emit(session, "zone", "leave", encodeProps({ zone: session.zone, secs: math.floor((now - session.zoneSince) / 1000) }));
		}
		if (session.rec.started && !session.rec.ended) {
			session.rec.ended = true;
			this.emit(session, "recording_meta", "end", encodeProps({ chunks: session.rec.chunk, bytes: session.rec.bytes, why: "left" }));
		}
		const ext = session.ext;
		if (ext && ext.started && !ext.ended) {
			ext.ended = true;
			this.emit(session, "recording_meta", "ext_end", encodeProps({ chunks: ext.chunk, bytes: ext.bytes, why: "left" }));
		}
		if (this.options.sessions !== false) {
			const lastSwap = this.store.lastSwapAt;
			this.emit(
				session,
				"session",
				"leave",
				encodeProps({
					secs: math.floor((now - session.joinedAt) / 1000),
					why,
					trust: deviceTrust(player),
					swap60: lastSwap !== undefined && os.time() - lastSwap <= 60 ? true : undefined,
				}),
			);
		}
		this.sessions.delete(player);
		this.helloWaiting.delete(player);
		this.clientBudgets.delete(player);
		this.lastChunkAt.delete(player);
		this.store.players.delete(tostring(player.UserId));
		if (session.ready && !session.temp) {
			const userId = player.UserId;
			const played = math.clamp(math.floor((now - session.joinedAt) / 1000), 0, PLAY_SESSION_MAX);
			const pid = session.pid;
			task.spawn(() => this.writeRecord(userId, pid, session.first > 0 ? session.first : os.time(), played, () => this.forgetErased(userId, pid)));
		}
	}

	private startSessions() {
		// Sessions left over from a generation that stopped while a player was leaving.
		const present = new Set<string>();
		for (const player of Players.GetPlayers()) present.add(tostring(player.UserId));
		for (const [key, session] of this.store.players) {
			if (present.has(key)) continue;
			this.store.players.delete(key);
			if (session.ready && this.options.sessions !== false) {
				this.emit(session, "session", "leave", encodeProps({ secs: math.floor((nowMs() - session.joinedAt) / 1000), why: "gone" }));
			}
		}
		observePlayers(this.trove, (player) => this.onPlayer(player));
		this.trove.connect(Players.PlayerRemoving, (player) => this.leave(player, "left"));

		// Swaps and boots, once per generation.
		const start = TypeTorch.startInfo;
		const generation = TypeTorch.generation;
		if (this.store.logged !== generation) {
			this.store.logged = generation;
			if (start.kind === "swap") {
				this.store.lastSwapAt = start.startedAt;
				const previous = start.previous?.artifact.id;
				this.trove.add(
					task.delay(5, () => {
						const info = TypeTorch.startInfo;
						this.emit(
							undefined,
							"tech",
							info.reason === "rollback" || info.reason === "server_rollback" || info.reason === "auto_rollback" ? "rollback" : "swap",
							encodeProps({
								reason: info.reason,
								from: previous,
								gen: generation,
								load: info.loadSeconds,
								stop: info.stopSeconds,
								swap: info.swapSeconds,
								players: Players.GetPlayers().size(),
							}),
						);
					}),
				);
			} else {
				this.emit(undefined, "tech", "start", encodeProps({ gen: generation, kernel: TypeTorch.kernelVersion, load: start.loadSeconds }));
			}
			// Hot assets: how this generation's AssetSync went (it ran before the modules loaded), so "every new server
			// loads its hot assets from uploads" shows in the events table (2026-10-13 incident).
			const assets = assetReport();
			if (assets.manifest !== "none" || assets.errors.size() > 0) {
				this.emit(undefined, "tech", "assets", encodeProps({ gen: generation, boot: start.kind !== "swap", ...assetCounts(assets) }));
			}
		}
		this.trove.add(
			TypeTorch.onSwapOut((info) => {
				this.emit(undefined, "tech", "swap_out", encodeProps({ reason: info.reason, next: info.next?.id, players: Players.GetPlayers().size() }));
			}),
		);
	}

	// Client intake ----------------------------------------------------------------------------------------------------

	private recordingAllowed(session: PlayerSession): boolean {
		const settings = this.settings;
		return (
			this.options.recording !== false &&
			settings !== undefined &&
			recordsSupported(settings) &&
			session.newp &&
			!session.temp &&
			nowMs() - session.joinedAt < RECORDING_MAX_SECONDS * 1000 &&
			inShare(session.pid, settings.recordShare)
		);
	}

	/**
	 * plans/36: whether this session also records the extended streams. Only for a recorded session (tt-rec-1's rule)
	 * of an eligible player (under `extended.maxPlaytime` of total playtime) while the settings configure the built-in
	 * experiment `tt_extended_recording`; then the player is assigned (and stamped, both arms: the "off" arm is the
	 * control) and the "on" arm records. No experiment in the settings: nobody, and nobody is stamped.
	 */
	private decideExtended(player: Player, session: PlayerSession): boolean {
		const settings = this.settings;
		if (settings === undefined || !session.rec.on || !settings.experiments.has(EXT_EXPERIMENT)) return false;
		if (!extendedEligible(session.newp, session.play, settings.extended.maxPlaytime)) return false;
		return this.assign(player, session, EXT_EXPERIMENT, EXT_VARIANTS) === "on";
	}

	private sendHello(player: Player, session: PlayerSession) {
		const dispatcher = maybeServerDispatcher();
		if (!dispatcher || this.stopped) return;
		this.helloWaiting.delete(player);
		if (!session.rec.decided && this.settings !== undefined) {
			session.rec.decided = true;
			session.rec.on = this.recordingAllowed(session);
		}
		if (session.ext === undefined && session.rec.decided && this.settings !== undefined) {
			session.ext = { decided: true, on: false, started: false, ended: false, chunk: 0, bytes: 0 };
			session.ext.on = this.decideExtended(player, session);
		}
		const ext = session.ext;
		const extended = ext !== undefined && ext.on && !ext.ended && this.options.recording !== false ? this.settings?.extended : undefined;
		const hello: ServerHello = {
			pid: session.pid,
			newp: session.newp,
			rec: session.rec.on && !session.rec.ended && this.options.recording !== false,
			tech: this.settings?.techEvery ?? DEFAULT_TECH_EVERY,
			exps: this.overrides(player, session),
			// An extended session's tt-rec-1 stream runs for the extended window (the one change to tt-rec-1, plans/36).
			rsec: extended !== undefined ? extended.seconds : (this.settings?.recordSeconds ?? DEFAULT_RECORD_SECONDS),
			pos: this.settings ? [...this.settings.positions] : [],
			ext: extended,
		};
		dispatcher.kernel.send(player, CHANNEL, "hi", hello);
	}

	private onHello(player: Player, session: PlayerSession, raw: unknown) {
		const info = cleanHello(raw);
		if (!info) return;
		const first = session.device === undefined;
		session.device = info;
		// The device class is the session's: set by the first hello and kept (a later hello after a hot swap, or a keyboard
		// plugged into a tablet, doesn't move the session's rows to another class), unless the first one didn't know.
		if (first || session.dev === "unknown") session.dev = info.dev;
		if (first && this.options.sessions !== false) {
			this.emit(
				session,
				"session",
				"device",
				encodeProps({ dev: info.dev, input: info.input, w: info.w, h: info.h, touch: info.touch, kb: info.kb, mouse: info.mouse, pad: info.pad, vr: info.vr }),
				"client",
			);
			if (info.load !== undefined && this.options.tech !== false) {
				this.emit(session, "tech", "load", encodeProps({ secs: info.load }), "client");
			}
		}
		if (session.ready) this.sendHello(player, session);
		else this.helloWaiting.add(player);
	}

	/** One client-sent event (or an "exp" message, which may add a row): within the player's budget and the session cap. */
	private takeClientEvent(player: Player, session: PlayerSession): boolean {
		if (session.clientEvents >= CLIENT_SESSION_MAX) return false;
		let budget = this.clientBudgets.get(player);
		if (!budget) {
			budget = { tokens: CLIENT_BURST, last: os.clock() };
			this.clientBudgets.set(player, budget);
		}
		if (!takeToken(budget, os.clock(), CLIENT_BURST, CLIENT_PER_MINUTE)) return false;
		session.clientEvents += 1;
		return true;
	}

	private onEvents(player: Player, session: PlayerSession, batch: unknown) {
		// Audit S2: a plain array of at most CLIENT_BATCH_MAX (a dictionary would pass `#list` and be walked whole).
		const list = clientBatch(batch, CLIENT_BATCH_MAX);
		if (list === undefined) return;
		const now = nowMs();
		const halfPing = math.floor(math.clamp(player.GetNetworkPing(), 0, 2) * 500);
		for (let index = 0; index < list.size(); index++) {
			// Every entry costs the client's budget before any work on it, bad ones too (audit S2).
			if (!this.takeClientEvent(player, session)) return;
			const event = cleanClientEvent(list[index]);
			if (!event) continue;
			const [age, kind, name, props] = event;
			const [ok, decoded] = pcall(decode, props);
			if (!ok || !typeIs(decoded, "table")) continue;
			const t = now - age - halfPing;
			if (kind === "state") {
				const to = (decoded as { to?: unknown }).to;
				const target = typeIs(to, "string") && (to === "" || isEventName(to)) ? to : undefined;
				if (target === undefined) continue;
				if (name === "screen") {
					this.setScreen(session, target, "client", t, props);
					continue;
				}
				if (name === "activity") {
					session.activity = target === "" ? undefined : target;
					this.refreshState(session);
				}
			}
			this.emit(session, kind as EventKind, name, props, "client", t);
		}
	}

	private onChunk(player: Player, session: PlayerSession, args: unknown[]) {
		const [chunk, age, n, data, last, why] = args as [unknown, unknown, unknown, unknown, unknown, unknown];
		const rec = session.rec;
		if (!session.ready || !rec.on || rec.ended) return;
		if (!typeIs(chunk, "number") || chunk % 1 !== 0 || chunk < 0 || chunk > RECORDING_MAX_CHUNKS) return;
		if (!typeIs(age, "number") || age !== age || age < 0 || age > 600000) return;
		if (!typeIs(n, "number") || n % 1 !== 0 || n < 0 || n > 5000) return;
		if (!typeIs(data, "buffer")) return;
		const size = buffer.len(data);
		if (size < 4 || size > CHUNK_MAX_BYTES || buffer.readu8(data, 0) !== 1) return;
		if (chunk < rec.chunk) return; // a resend
		const clock = os.clock();
		const lastAt = this.lastChunkAt.get(player);
		if (lastAt !== undefined && clock - lastAt < 1 && last !== true) return;
		this.lastChunkAt.set(player, clock);
		const settings = this.settings;
		if (!settings || !recordsSupported(settings)) return;
		const t = nowMs() - age - math.floor(math.clamp(player.GetNetworkPing(), 0, 2) * 500);
		if (!rec.started) {
			rec.started = true;
			this.emit(session, "recording_meta", "start", encodeProps({ share: settings.recordShare, secs: session.ext?.on === true ? settings.extended.seconds : settings.recordSeconds }), "server", t);
		}
		rec.chunk = chunk + 1;
		rec.bytes += size;
		const id = this.identity;
		this.recordings.push({
			v: SCHEMA_VERSION,
			t,
			pid: session.pid,
			sid: session.sid,
			job: id.job,
			art: id.art,
			chunk,
			codec: RECORDING_CODEC,
			data: toBase64(data),
			n,
		});
		const capped = rec.bytes >= RECORDING_MAX_BYTES || rec.chunk >= RECORDING_MAX_CHUNKS;
		if (last === true || capped) {
			rec.ended = true;
			const reason = capped ? "cap" : typeIs(why, "string") && isEventName(why) ? why : "end";
			this.emit(session, "recording_meta", "end", encodeProps({ chunks: rec.chunk, bytes: rec.bytes, why: reason }));
		}
	}

	/** plans/36: one tt-ext-1 chunk, as onChunk but with its own counter and caps (codec `tt-ext-1`, `n` = records). */
	private onExtChunk(player: Player, session: PlayerSession, args: unknown[]) {
		const [chunk, age, n, data, last, why] = args as [unknown, unknown, unknown, unknown, unknown, unknown];
		const ext = session.ext;
		if (!session.ready || !ext || !ext.on || ext.ended) return;
		if (!typeIs(chunk, "number") || chunk % 1 !== 0 || chunk < 0 || chunk > EXT_MAX_CHUNKS) return;
		if (!typeIs(age, "number") || age !== age || age < 0 || age > 600000) return;
		if (!typeIs(n, "number") || n % 1 !== 0 || n < 0 || n > 65535) return;
		if (!typeIs(data, "buffer")) return;
		const size = buffer.len(data);
		if (size < 4 || size > EXT_CHUNK_MAX_BYTES || buffer.readu8(data, 0) !== 1) return;
		if (chunk < ext.chunk) return; // a resend
		const settings = this.settings;
		if (!settings || !recordsSupported(settings)) return;
		const t = nowMs() - age - math.floor(math.clamp(player.GetNetworkPing(), 0, 2) * 500);
		if (!ext.started) {
			ext.started = true;
			this.emit(session, "recording_meta", "ext_start", encodeProps({ secs: settings.extended.seconds, fw: FRAMEWORK_VERSION }), "server", t);
		}
		ext.chunk = chunk + 1;
		ext.bytes += size;
		const id = this.identity;
		this.recordings.push({
			v: SCHEMA_VERSION,
			t,
			pid: session.pid,
			sid: session.sid,
			job: id.job,
			art: id.art,
			chunk,
			codec: EXT_RECORDING_CODEC,
			data: toBase64(data),
			n,
		});
		const capped = ext.bytes >= EXT_MAX_BYTES || ext.chunk >= EXT_MAX_CHUNKS;
		if (last === true || capped) {
			ext.ended = true;
			const reason = capped ? "cap" : typeIs(why, "string") && isEventName(why) ? why : "end";
			this.emit(session, "recording_meta", "ext_end", encodeProps({ chunks: ext.chunk, bytes: ext.bytes, why: reason }));
		}
	}

	private startIntake() {
		const dispatcher = maybeServerDispatcher();
		if (!dispatcher) return;
		dispatcher.setRaw(CHANNEL, (player, op, ...args) => {
			const session = this.sessions.get(player);
			if (!session || this.stopped) return;
			const [ok, err] = pcall(() => {
				if (op === "hello") this.onHello(player, session, args[0]);
				else if (op === "ev") this.onEvents(player, session, args[0]);
				else if (op === "exp") {
					const [name, variants] = args;
					// A client names an experiment: within its event budget (it may add an "experiment" row and grows `exp`).
					// experiment() may wait for the pid: not on the kernel's message thread.
					if (isExperimentName(name) && isVariantList(variants) && this.takeClientEvent(player, session)) {
						task.spawn(() => this.experiment(player, name, variants));
					}
				} else if (op === "rec") {
					if (this.options.recording !== false) this.onChunk(player, session, args);
				} else if (op === "xrec") {
					if (this.options.recording !== false) this.onExtChunk(player, session, args);
				}
			});
			if (!ok) $warn(`[analytics] client message failed: ${tostring(err).sub(1, 200)}`);
		});
		this.trove.add(() => dispatcher.removeRaw(CHANNEL));
	}

	// Tech health ------------------------------------------------------------------------------------------------------

	private startTech() {
		let frames = 0;
		let since = os.clock();
		this.trove.connect(RunService.Heartbeat, () => {
			frames += 1;
		});
		this.trove.add(
			TypeTorch.onLog((entry) => {
				if (entry.kind !== "error" || this.errors.size() >= 50) return;
				const text = entry.text.sub(1, 300);
				this.errors.set(text, (this.errors.get(text) ?? 0) + 1);
			}),
		);
		this.trove.add(
			task.spawn(() => {
				while (true) {
					task.wait(this.settings?.techEvery ?? DEFAULT_TECH_EVERY);
					const elapsed = math.max(os.clock() - since, 0.001);
					const heartbeat = frames / elapsed;
					frames = 0;
					since = os.clock();
					const pings = new Array<number>();
					for (const player of Players.GetPlayers()) {
						const [ok, ping] = pcall(() => player.GetNetworkPing());
						if (ok) pings.push(math.floor(ping * 1000));
					}
					pings.sort((a, b) => a < b);
					const percentile = (share: number) => (pings.size() > 0 ? pings[math.min(pings.size() - 1, math.floor(pings.size() * share))] : undefined);
					let health: string | undefined;
					let healthErrors: number | undefined;
					const kernel = this.kernel;
					if (kernel) {
						const [ok, status] = pcall(() => kernel.status());
						if (ok && status.health) {
							health = status.health.state;
							healthErrors = status.health.errors;
						}
					}
					this.emit(
						undefined,
						"tech",
						"server",
						encodeProps({
							fps: math.floor(Workspace.GetRealPhysicsFPS() + 0.5),
							hb: math.floor(heartbeat + 0.5),
							mem: math.floor(Stats.GetTotalMemoryUsageMb() / 10 + 0.5) * 10,
							players: Players.GetPlayers().size(),
							ping50: percentile(0.5),
							ping90: percentile(0.9),
							q: this.events.size(),
							qr: this.recordings.size(),
							dropped: this.store.events.dropped + this.store.recordings.dropped + this.store.fleet.dropped,
							sent: this.store.sent,
							fails: this.store.failures,
							health,
							errors: healthErrors,
						}),
					);
					let reported = 0;
					for (const [text, count] of this.errors) {
						if (reported >= 10) break;
						reported += 1;
						this.emit(undefined, "tech", "error", encodeProps({ msg: scrubNames(text), n: count }));
					}
					this.errors.clear();
				}
			}),
		);
	}

	// Zones ------------------------------------------------------------------------------------------------------------

	private zoneAt(position: Vector3): string {
		let best = "";
		let bestVolume = math.huge;
		for (const [, zone] of this.zones) {
			let cframe: CFrame;
			let size: Vector3;
			const instance = zone.instance;
			if (instance.IsA("BasePart")) {
				cframe = instance.CFrame;
				size = instance.Size;
			} else if (instance.IsA("Model")) {
				const [box, boxSize] = instance.GetBoundingBox();
				cframe = box;
				size = boxSize;
			} else continue;
			const offset = cframe.PointToObjectSpace(position);
			if (math.abs(offset.X) <= size.X / 2 && math.abs(offset.Y) <= size.Y / 2 && math.abs(offset.Z) <= size.Z / 2) {
				const volume = size.X * size.Y * size.Z;
				if (volume < bestVolume) {
					bestVolume = volume;
					best = zone.name;
				}
			}
		}
		return best;
	}

	private startZones() {
		const nameOf = (instance: Instance) => {
			const attribute = instance.GetAttribute("Name");
			const name = typeIs(attribute, "string") && attribute !== "" ? attribute : instance.Name;
			return name.sub(1, 64);
		};
		const add = (instance: Instance) => {
			if (instance.IsA("BasePart") || instance.IsA("Model")) this.zones.set(instance, { instance, name: nameOf(instance) });
		};
		this.trove.connect(CollectionService.GetInstanceAddedSignal(ZONE_TAG), add);
		this.trove.connect(CollectionService.GetInstanceRemovedSignal(ZONE_TAG), (instance) => this.zones.delete(instance));
		for (const instance of CollectionService.GetTagged(ZONE_TAG)) add(instance);
		this.trove.add(
			task.spawn(() => {
				while (true) {
					task.wait(ZONE_INTERVAL);
					if (this.zones.size() === 0) continue;
					for (const [player, session] of this.sessions) {
						if (session.left) continue;
						const root = player.Character?.FindFirstChild("HumanoidRootPart");
						if (!root || !root.IsA("BasePart")) continue;
						const zone = this.zoneAt(root.Position);
						if (zone === session.zone) continue;
						const now = nowMs();
						const previous = session.zone;
						session.zone = zone;
						this.refreshState(session);
						if (previous !== "") {
							this.emit(session, "zone", "leave", encodeProps({ zone: previous, to: zone, secs: math.floor((now - session.zoneSince) / 1000) }));
						}
						session.zoneSince = now;
						if (zone !== "") this.emit(session, "zone", "enter", encodeProps({ zone, from: previous }));
					}
				}
			}),
		);
	}

	// Fleet (kernel 0.3.2+: heartbeats and deploy reports leave MemoryStore and go through analytics) ------------------

	private startFleet() {
		const kernel = this.kernel as unknown as Record<string, unknown> | undefined;
		if (!kernel) return;
		if (typeIs(kernel.fleetStatus, "function")) {
			const status = kernel.fleetStatus as (self: unknown) => FleetStatus;
			const beat = () => {
				const [ok, value] = pcall(() => status(kernel));
				if (ok && typeIs(value, "table")) this.emitFleet("heartbeat", value as object);
			};
			this.trove.add(
				task.spawn(() => {
					beat();
					while (true) {
						task.wait(HEARTBEAT_EVERY + (math.random() * 2 - 1) * HEARTBEAT_JITTER);
						beat();
					}
				}),
			);
		}
		if (typeIs(kernel.onDeployReport, "function")) {
			const subscribe = kernel.onDeployReport as (self: unknown, callback: (report: DeployReport) => void) => unknown;
			// It replays the last 20 to a new listener: (s, j, r) already queued by any generation are skipped.
			const [ok, disconnect] = pcall(() => subscribe(kernel, (report: DeployReport) => this.onDeployReport(report)));
			if (ok && typeIs(disconnect, "function")) this.trove.add(disconnect as () => void);
		}
	}

	private onDeployReport(report: DeployReport) {
		if (!typeIs(report, "table") || this.stopped) return;
		const key = `${tostring(report.s)}|${tostring(report.j)}|${tostring(report.r)}`;
		const seen = this.store.fleetSeen;
		if (seen.includes(key)) return;
		seen.push(key);
		while (seen.size() > FLEET_SEEN_MAX) seen.shift();
		this.emitFleet("deploy_report", report as object);
	}

	// Sinks ------------------------------------------------------------------------------------------------------------

	/** At most one log line a minute; the ones held back are counted in the next line. Returns whether it was printed. */
	private warn(message: string): boolean {
		const now = os.clock();
		if (now - this.lastWarnAt < 60) {
			this.suppressed += 1;
			return false;
		}
		this.lastWarnAt = now;
		const more = this.suppressed > 0 ? ` (+${this.suppressed} more in the last minute)` : "";
		this.suppressed = 0;
		$warn(`[analytics] ${message}${more}`);
		return true;
	}

	/** A request was accepted: ends a failure streak, and says so once if the streak was announced. */
	private noteSuccess() {
		const streak = this.store.failures;
		this.store.failures = 0;
		this.store.lastOkAt = os.time();
		if (streak > 0 && this.outageLogged) {
			this.outageLogged = false;
			print(`[analytics] uploads work again after ${streak} failed attempt${streak === 1 ? "" : "s"}`);
		}
	}

	/**
	 * POST one request. Returns the HTTP status (0: no response) and, on a 429 / 503, the answer's Retry-After seconds
	 * (1-300, else undefined). Never logs the token or the body.
	 */
	private post(request: SinkRequest): LuaTuple<[number, number | undefined]> {
		this.countBudget("http", request.table === "identities" ? "identity" : "ingest");
		const [ok, response] = pcall(() =>
			HttpService.RequestAsync({
				Url: request.url,
				Method: "POST",
				Headers: request.headers,
				Body: request.body,
				Compress: request.gzip ? Enum.HttpCompression.Gzip : Enum.HttpCompression.None,
			}),
		);
		if (!ok) {
			this.store.lastError = `${request.table}: ${tostring(response).sub(1, 120)}`;
			return $tuple(0, undefined);
		}
		if (!response.Success) this.store.lastError = `${request.table}: HTTP ${response.StatusCode} ${response.StatusMessage.sub(1, 60)}`;
		return $tuple(response.StatusCode, retryAfterSeconds(response.StatusCode, response.Headers));
	}

	/**
	 * Audit C2: after a 413 on `request` (more than one row), makes the next batch strictly smaller: recordings go in a
	 * request of their own once a mixed body was refused, and each table with more than one row in it halves its batch.
	 * False when nothing could shrink (the request is then dropped, so a 413 never repeats forever).
	 */
	private shrinkAfter413(request: SinkRequest): boolean {
		let shrank = false;
		if (request.recordings > 0 && request.events + request.identities > 0 && !this.separateRecordings) {
			this.separateRecordings = true;
			shrank = true;
		}
		if (request.recordings > 1) {
			this.batchRecordings = math.max(1, math.min(this.batchRecordings, math.floor(request.recordings / 2)));
			shrank = true;
		}
		if (request.events > 1) {
			this.batchRows = math.max(1, math.floor(request.events / 2));
			shrank = true;
		}
		if (request.identities > 1) {
			this.batchIdentities = math.max(1, math.floor(request.identities / 2));
			shrank = true;
		}
		return shrank;
	}

	/** Sends one batch per table. `final`: shutdown, ignore the budget. */
	private flushOnce(final: boolean) {
		if (this.testMode) {
			// The cloud test: drop what was collected instead of sending it (the task's rows are not real play).
			this.store.events.rows.clear();
			this.store.fleet.rows.clear();
			this.store.recordings.rows.clear();
			this.store.identities = [];
			return;
		}
		const settings = this.settings;
		if (!settings || this.flushing) return;
		this.flushing = true;
		const now = os.clock();
		this.nextFlushAt = now + settings.flushSeconds;
		// Fleet rows first, then analytics events, in one events batch.
		const events = this.fleet.take(this.batchRows, BATCH_BYTES / 2, estimateEventBytes);
		if (events.size() < this.batchRows) {
			for (const row of this.events.take(this.batchRows - events.size(), BATCH_BYTES / 2, estimateEventBytes)) events.push(row);
		}
		const recordings = recordsSupported(settings) ? this.recordings.take(this.batchRecordings, BATCH_BYTES, estimateRecordingBytes) : [];
		const waiting = this.store.identities ?? [];
		const identities = waiting.size() > 0 ? this.takeIdentities() : [];
		// Basin without a fleet API to send them to: identities are dropped (they never go into Basin).
		const target = settings.backend === "basin" && identities.size() > 0 ? identityTarget(settings, this.fleetSettings, decode, this.fleetSecret) : undefined;
		const sendIdentities = settings.backend === "duckdb" || target !== undefined ? identities : [];
		if (events.size() === 0 && recordings.size() === 0 && sendIdentities.size() === 0) {
			this.flushing = false;
			return;
		}
		// Rows taken but not settled live in persist while a request yields: a swap that stops this thread hands them
		// to the next generation (sent again: at least once).
		this.store.inflightEvents = events;
		this.store.inflightRecordings = recordings;
		this.store.inflightIdentities = sendIdentities;
		// After a 413 on a mixed body (duckdb): events and identities first, then the recordings alone (audit C2).
		const requests =
			this.separateRecordings && settings.backend === "duckdb" && recordings.size() > 0
				? [...buildRequests(settings, events, [], quote, sendIdentities, target, lookupSecret), ...buildRequests(settings, [], recordings, quote, [], undefined, lookupSecret)]
				: buildRequests(settings, events, recordings, quote, sendIdentities, target, lookupSecret);
		const settle = (request: SinkRequest, giveBack: boolean) => {
			if (request.events > 0) {
				if (giveBack) this.requeueEvents(events);
				this.store.inflightEvents = [];
			}
			if (request.recordings > 0) {
				if (giveBack) this.recordings.requeue(recordings);
				this.store.inflightRecordings = [];
			}
			if (request.identities > 0) {
				if (giveBack) this.requeueIdentities(sendIdentities);
				this.store.inflightIdentities = [];
			}
		};
		let failed = false;
		for (const request of requests) {
			if (failed || (!final && !takeToken(this.store.budget, os.clock(), HTTP_BURST, HTTP_PER_MINUTE))) {
				settle(request, true);
				continue;
			}
			const [status, retryAfter] = this.post(request);
			const outcome = classifyStatus(status);
			const rows = request.events + request.recordings + request.identities;
			const others = request.events + request.identities;
			if (outcome === "sent") {
				// Identity rows aren't analytics rows: "sent" counts events and recordings.
				this.store.sent += request.events + request.recordings;
				this.noteSuccess();
				// Only the kinds this body carried: a recordings-only body says nothing about the events' size.
				if (request.events > 0) this.batchRows = BATCH_ROWS;
				if (request.identities > 0) this.batchIdentities = BATCH_IDENTITIES;
				if (request.recordings > 0) this.batchRecordings = math.min(BATCH_RECORDINGS, this.batchRecordings * 2);
				settle(request, false);
			} else if (outcome === "split" && request.recordings === 1 && others === 0) {
				// Audit C2: one recording alone is still too big: drop it (once), count it, keep the rest moving.
				this.store.rejected += 1;
				this.store.tooLarge = (this.store.tooLarge ?? 0) + 1;
				settle(request, false);
				this.warn(`analytics upload refused one recording chunk as too large (HTTP ${status}); it was dropped`);
			} else if (outcome === "split" && rows > 1 && this.shrinkAfter413(request)) {
				// Audit C2: the next try is strictly smaller (a fixed recordings batch used to repeat forever), and the
				// backoff applies as for other failures. A body nothing can shrink further is dropped below instead.
				settle(request, true);
				failed = true;
				this.store.failures += 1;
				this.store.failed = (this.store.failed ?? 0) + 1;
				this.store.lastStatus = status;
				this.store.lastErrorAt = os.time();
				this.backoffUntil = os.clock() + retryWaitSeconds(this.store.failures, math.random());
			} else if (outcome === "drop" || outcome === "split") {
				this.store.rejected += rows;
				settle(request, false);
				this.warn(`analytics upload refused ${rows} rows (HTTP ${status}); they were dropped`);
			} else {
				settle(request, true);
				failed = true;
				this.store.failures += 1;
				this.store.failed = (this.store.failed ?? 0) + 1;
				this.store.lastStatus = status;
				this.store.lastErrorAt = os.time();
				// Backs off with jitter (so a fleet of servers doesn't retry in step): 5, 10, 20 ... 300 s for a network or
				// server problem, about 5 minutes for a settings problem (a settings change retries at once). A 429 / 503 with
				// Retry-After (the backend's "busy" answer) waits at least that long (framework 0.7.2, plans/35 D).
				const wait = outcome === "config" ? configWaitSeconds(math.random()) : retryWaitSeconds(this.store.failures, math.random(), retryAfter);
				this.backoffUntil = os.clock() + wait;
				// "both" = one batch with events and recordings (the DuckDB sink); say "analytics upload" instead.
				const what = request.table === "both" ? "analytics upload" : `analytics upload (${request.table})`;
				// The backend's "busy" 503 isn't a failing server: say so instead of "check the log".
				const help =
					status === 503 && retryAfter !== undefined
						? { reason: "HTTP 503: the server is busy", fix: `it asked to wait ${retryAfter} s; the rows are kept.` }
						: describeFailure(status, this.store.lastError);
				const streak = this.store.failures > 1 ? ` ${this.store.failures} times in a row` : "";
				if (this.warn(`${what} failed${streak}: ${help.reason}. ${help.fix} Retrying in ${math.floor(wait)} s.`)) this.outageLogged = true;
			}
		}
		// Recordings without a request (basin without a recordings URL) were never taken; nothing else is left.
		this.store.inflightEvents = [];
		this.store.inflightRecordings = [];
		this.store.inflightIdentities = [];
		this.flushing = false;
	}

	// Identities (pid -> UserId for the dev's own server) ----------------------------------------------------------------

	private identityList(): IdentityRow[] {
		if (this.store.identities === undefined) this.store.identities = [];
		return this.store.identities;
	}

	private queueIdentity(userId: number, pid: string) {
		const list = this.identityList();
		list.push({ pid, uid: userId, t: nowMs() });
		while (list.size() > IDENTITIES_CAP) list.remove(0);
	}

	private takeIdentities(): IdentityRow[] {
		const list = this.identityList();
		const taken = new Array<IdentityRow>();
		while (list.size() > 0 && taken.size() < this.batchIdentities) taken.push(list.remove(0)!);
		return taken;
	}

	/** Puts identity rows back in front (a failed or unsent request), keeping the cap. */
	private requeueIdentities(rows: IdentityRow[]) {
		const list = this.identityList();
		const merged = [...rows];
		for (const row of list) merged.push(row);
		while (merged.size() > IDENTITIES_CAP) merged.remove(0);
		this.store.identities = merged;
	}

	private startFlushing() {
		this.nextFlushAt = os.clock() + 5;
		this.trove.add(
			task.spawn(() => {
				while (true) {
					task.wait(1);
					if (!this.settings || this.closing) continue;
					const now = os.clock();
					if (now < this.backoffUntil) continue;
					const due =
						now >= this.nextFlushAt ||
						this.events.size() + this.fleet.size() >= BATCH_ROWS ||
						this.recordings.size() >= 20;
					if (due) this.flushOnce(false);
				}
			}),
		);
	}

	/** game code's flush(): send now (within the budget), on its own thread. */
	flushSoon() {
		if (this.stopped) return;
		this.nextFlushAt = 0;
	}

	// Shutdown ---------------------------------------------------------------------------------------------------------

	/** Server shutdown: everyone leaves, the records get their `last`, and the queue is sent (about 15 s at most). */
	close() {
		if (this.closing || this.stopped || this.testMode) return;
		this.closing = true;
		for (const player of Players.GetPlayers()) this.leave(player, "shutdown");
		const deadline = os.clock() + 14;
		let rounds = 0;
		while (
			(this.events.size() > 0 || this.fleet.size() > 0 || this.recordings.size() > 0) &&
			os.clock() < deadline &&
			rounds < 6 &&
			this.settings
		) {
			while (this.flushing && os.clock() < deadline) task.wait(0.1);
			this.flushOnce(true);
			rounds += 1;
			if (this.store.failures > 0) break;
		}
	}

	private startClose() {
		if (closeHooksSupported()) {
			this.trove.add(onGenerationClose(() => this.close()));
			return;
		}
		// Kernels before 0.3.2 have no onClose: one BindToClose per server relays shutdown to the generation that runs
		// the engine (an event kept in persist, so swaps never add BindToClose callbacks).
		const relay = TypeTorch.persist<CloseRelay>(CLOSE_KEY, () => ({ listening: 0, done: false }));
		if (!relay.event) {
			const event = new Instance("BindableEvent");
			relay.event = event;
			game.BindToClose(() => {
				if (relay.listening === 0) return;
				relay.done = false;
				event.Fire();
				const started = os.clock();
				while (!relay.done && os.clock() - started < 15) task.wait(0.1);
			});
		}
		const generation = TypeTorch.generation;
		relay.listening = generation;
		this.trove.connect(relay.event.Event, () => {
			this.close();
			relay.done = true;
		});
		this.trove.add(() => {
			if (relay.listening === generation) relay.listening = 0;
		});
	}

	// Stats ------------------------------------------------------------------------------------------------------------

	stats(): AnalyticsStats {
		const failing = this.store.failures > 0;
		const help = failing ? describeFailure(this.store.lastStatus ?? 0, this.store.lastError) : undefined;
		const retryIn = failing ? math.max(0, math.ceil(this.backoffUntil - os.clock())) : 0;
		return {
			configured: this.settings !== undefined,
			backend: this.settings?.backend,
			queued: this.events.size(),
			queuedRecordings: this.recordings.size(),
			queuedFleet: this.fleet.size(),
			queuedIdentities: this.store.identities?.size() ?? 0,
			sent: this.store.sent,
			dropped: this.store.events.dropped + this.store.recordings.dropped + this.store.fleet.dropped,
			rejected: this.store.rejected,
			tooLarge: this.store.tooLarge,
			failures: this.store.failures,
			failed: this.store.failed ?? 0,
			lastError: this.store.lastError,
			lastStatus: this.store.lastStatus,
			lastErrorAt: this.store.lastErrorAt,
			lastOkAt: this.store.lastOkAt,
			retryIn: retryIn > 0 ? retryIn : undefined,
			reason: help?.reason,
			fix: help?.fix,
			settingsErrors: [...this.settingsErrors],
		};
	}
}
