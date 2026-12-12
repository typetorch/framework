import type { NewServerReport, ServerType } from "../kernel";

/**
 * Framework 0.7.8: join links. A dev opens `roblox://experiences/start?placeId=<id>&launchData=<json>` (Win+R, a
 * browser) with launch data that names a branch, lands on whatever server Roblox picks, and this server moves them
 * straight into a NEW reserved server on that branch: the dev menu's op "newServer" (Server > Branches, Join), with no
 * menu and no confirm. `typetorch join-url --branch <name>` prints the link.
 *
 * Launch data is the player's own (it passes through the client and anyone can write a link), so it only ever SELECTS
 * a branch (and optionally a build). Who may move is the server's call: a dev (kernel.isDev, the same check as every
 * dev menu op); the kernel's newServer checks again. Anyone else's link is ignored, without a message or a teleport.
 *
 * The format, small and versioned so it can sit next to a game's own keys in one JSON object:
 *   {"tt":{"v":1,"branch":"dev"}}               a new server on dev's head
 *   {"tt":{"v":1,"branch":"dev","asset":123}}   that server pinned to that known deployment (asset id)
 * Any other key of the outer object belongs to the game and is left alone.
 */

/** The `tt` object's version this framework reads. */
export const JOIN_LINK_VERSION = 1;
/** Tries of newServer (a reserve or teleport that fails is tried again; the kernel's refusals are not). */
export const JOIN_LINK_TRIES = 3;
/** Seconds to wait before try 2, 3, ... */
export const JOIN_LINK_BACKOFF = [2, 5];
/** Seconds a sent teleport is watched for TeleportInitFailed before it counts as done. */
export const JOIN_LINK_WATCH = 20;

export interface JoinLink {
	branch: string;
	/** Boot the new server pinned to this known deployment. */
	asset?: number;
}

/** Where the player is now. */
export interface JoinLinkHere {
	serverType: ServerType;
	branch: string;
	assetId?: number;
}

/** The launch data's join link, or undefined (not JSON, no `tt`, another version, a bad branch or asset). */
export function parseJoinLink(launch: unknown, decode: (text: string) => unknown): JoinLink | undefined {
	if (!typeIs(launch, "string") || launch.size() === 0 || launch.size() > 1000 || launch.sub(1, 1) !== "{") return undefined;
	const [ok, data] = pcall(decode, launch);
	if (!ok || !typeIs(data, "table")) return undefined;
	const tt = (data as { tt?: unknown }).tt;
	if (!typeIs(tt, "table")) return undefined;
	const link = tt as { v?: unknown; branch?: unknown; asset?: unknown };
	if (link.v !== JOIN_LINK_VERSION) return undefined;
	const branch = link.branch;
	if (!typeIs(branch, "string") || branch.size() === 0 || branch.size() > 64 || branch.find("%c")[0] !== undefined) return undefined;
	const asset = link.asset;
	if (asset === undefined) return { branch };
	if (!typeIs(asset, "number") || asset <= 0 || asset % 1 !== 0 || asset >= 2 ** 53) return undefined;
	return { branch, asset };
}

/**
 * Already where the link points: a reserved, private or Studio server on that branch (and that build, when pinned).
 * A public server always moves: it boots the universe's default branch, and an owner's switch of it is shared.
 */
export function alreadyThere(link: JoinLink, here: JoinLinkHere): boolean {
	if (here.serverType === "public" || here.branch !== link.branch) return false;
	return link.asset === undefined || here.assetId === link.asset;
}

/** The kernel's refusals (not a dev, no such branch or build, bad input, Studio): trying again won't help. */
export function finalError(text: string): boolean {
	const lower = text.lower();
	for (const word of ["not a dev", "no artifact", "not a known", "bad ", "studio", "too old"]) {
		if (lower.find(word, 1, true)[0] !== undefined) return true;
	}
	return false;
}

export type JoinLinkOutcome =
	| { result: "ignored" } // no link, or not a dev
	| { result: "here" }
	| { result: "studio" }
	| { result: "sent"; tries: number }
	| { result: "failed"; tries: number; error: string };

export interface JoinLinkDeps {
	isDev: () => boolean;
	here: () => JoinLinkHere;
	studio: boolean;
	newServer: (link: JoinLink) => NewServerReport;
	/** Yields until Roblox reports the sent teleport failed (its message), or undefined after JOIN_LINK_WATCH s / the player left. */
	watchFailure: () => string | undefined;
	wait: (seconds: number) => void;
	/** A short line on the player's screen ("" hides it). */
	tell: (text: string) => void;
	/** The player is still in this server. */
	present: () => boolean;
}

/** One player's join link: checks, then newServer with retries. Yields. */
export function runJoinLink(link: JoinLink | undefined, deps: JoinLinkDeps): JoinLinkOutcome {
	if (link === undefined || !deps.isDev()) return { result: "ignored" };
	if (alreadyThere(link, deps.here())) return { result: "here" };
	if (deps.studio) return { result: "studio" };
	const target = link.asset !== undefined ? `${link.branch} (asset ${link.asset})` : link.branch;
	let lastError = "unknown error";
	for (let tries = 1; tries <= JOIN_LINK_TRIES; tries++) {
		if (!deps.present()) return { result: "failed", tries: tries - 1, error: "left" };
		deps.tell(tries === 1 ? `TypeTorch: moving you to a new ${target} server...` : `TypeTorch: moving you to ${target}, try ${tries}...`);
		const [ok, report] = pcall(() => deps.newServer(link));
		let failure: string | undefined;
		if (!ok) failure = tostring(report);
		else if (!typeIs(report, "table")) failure = "kernel error: no report";
		else if (report.ok !== true) failure = typeIs(report.error, "string") ? report.error : "unknown error";
		else failure = deps.watchFailure();
		if (failure === undefined) return { result: "sent", tries };
		lastError = failure;
		if (finalError(failure) || tries === JOIN_LINK_TRIES) {
			deps.tell(`TypeTorch: couldn't move you to ${target}: ${failure}`);
			return { result: "failed", tries, error: failure };
		}
		deps.wait(JOIN_LINK_BACKOFF[math.min(tries, JOIN_LINK_BACKOFF.size()) - 1]);
	}
	return { result: "failed", tries: JOIN_LINK_TRIES, error: lastError };
}
