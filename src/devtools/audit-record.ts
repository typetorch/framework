/**
 * run_luau audit records (security audit M4; framework audit 2026-12-06 C1), pure parts so Lune can test them
 * (scripts/test-audit-fixes.luau). No services here: devtools/claude.ts sends and stores.
 *
 * Primary: one POST per record to `<backend.url>/v1/fleet/audit` with `Authorization: Bearer <backend.key>` (the old
 * `fleet` = { url, token } setting while `backend` is missing), JSON body `AuditBody`. Fallback (no backend, or the POST
 * failed / an older backend answered 404): DataStore "TypeTorch" key `ra/<yyyymmdd>/<JobId without hyphens>/<n>`
 * ("studio" for Studio's empty JobId). DataStore keys max out at 50 characters: a real 36-character JobId is 32 without
 * its hyphens, so the key is 3 + 9 + 33 + 5 = 50 at n = 99999 (auditKey cuts the job part further past that).
 * Never the code itself: its SHA-256 only.
 */

/** DataStore keys max out at 50 characters. */
export const AUDIT_KEY_MAX = 50;
/** Characters of the description and the error kept. */
export const AUDIT_TEXT_MAX = 500;
export const AUDIT_PATH = "/v1/fleet/audit";
/** The longest Retry-After (seconds) a 429 answer is waited for before the one retry; longer: the DataStore at once. */
export const AUDIT_RETRY_MAX = 30;

export type AuditOutcome = "ok" | "error" | "denied" | "timeout";

/** The body of POST /v1/fleet/audit (also what the DataStore fallback stores). */
export interface AuditBody {
	v: 1;
	kind: "run_luau";
	at: number;
	user: number;
	name: string;
	place: number;
	job: string;
	branch: string;
	artifact: string;
	session?: string;
	request: string;
	conversation?: string;
	description: string;
	sha256: string;
	outcome: AuditOutcome;
	error?: string;
	ms?: number;
}

export interface AuditTarget {
	url: string;
	/** The inline key; missing when only `secret` carries it. */
	key?: string;
	/** The Roblox Secrets Store entry that holds the key (preferred, see util/secrets.ts). */
	secret?: string;
}

/**
 * The DataStore fallback key: `ra/<yyyymmdd>/<job>/<n>`, `<job>` = the JobId without hyphens ("studio" when empty),
 * cut so the whole key stays within AUDIT_KEY_MAX.
 */
export function auditKey(date: string, jobId: string, n: number): string {
	let job = jobId !== "" ? jobId.gsub("-", "")[0] : "studio";
	const prefix = `ra/${date}/`;
	const suffix = `/${math.floor(n)}`;
	const room = AUDIT_KEY_MAX - prefix.size() - suffix.size();
	if (job.size() > room) job = job.sub(1, math.max(1, room));
	return `${prefix}${job}${suffix}`;
}

function isHttpUrl(value: unknown): value is string {
	return typeIs(value, "string") && value.match("^https?://")[0] !== undefined;
}

/**
 * Where records go: the settings' `backend` = { url, key } (kernel 0.4.0+), else the old `fleet` = { url, token } (a
 * table or its JSON), else none (Studio, no backend: the DataStore fallback only). `<url>` loses trailing slashes.
 */
export function auditTarget(backend: unknown, fleet: unknown, decode: (text: string) => unknown, secretName?: (path: string) => string | undefined): AuditTarget | undefined {
	if (typeIs(backend, "table")) {
		const entry = backend as Record<string, unknown>;
		const key = typeIs(entry.key, "string") && entry.key !== "" ? entry.key : undefined;
		const secret = secretName?.("backend.key");
		if (isHttpUrl(entry.url) && (key !== undefined || secret !== undefined)) {
			return { url: `${entry.url.gsub("/+$", "")[0]}${AUDIT_PATH}`, key, secret };
		}
	}
	let old: Record<string, unknown> | undefined;
	if (typeIs(fleet, "string")) {
		const [ok, decoded] = pcall(decode, fleet);
		if (ok && typeIs(decoded, "table")) old = decoded as Record<string, unknown>;
	} else if (typeIs(fleet, "table")) old = fleet as Record<string, unknown>;
	if (old === undefined || !isHttpUrl(old.url)) return undefined;
	const inline = old.key !== undefined ? old.key : old.token;
	const key = typeIs(inline, "string") && inline !== "" ? inline : undefined;
	const secret = secretName?.("fleet.token");
	if (key === undefined && secret === undefined) return undefined;
	return { url: `${old.url.gsub("/+$", "")[0]}${AUDIT_PATH}`, key, secret };
}

/** `text` without NUL characters (the backend refuses them), cut to `max` bytes at a UTF-8 character boundary. */
function cut(text: string, max: number): string {
	text = text.gsub("%z", "")[0];
	if (text.size() <= max) return text;
	let at = max;
	// Continuation bytes are 0x80-0xBF: step back to the start of the character the cut would split.
	while (at > 0) {
		const [byte] = string.byte(text, at + 1);
		if (byte === undefined || byte < 0x80 || byte >= 0xc0) break;
		at -= 1;
	}
	return text.sub(1, at);
}

export interface AuditFields {
	at: number;
	user: number;
	name: string;
	place: number;
	job: string;
	branch: string;
	artifact: string;
	session?: string;
	requestId: string;
	conversationId?: string;
	description: string;
	sha256: string;
	outcome: AuditOutcome;
	error?: string;
	ms?: number;
}

/**
 * The record, exactly the backend's contract (backend#94: unknown fields are refused): optional fields left out when
 * missing; strings without NUL and within the backend's caps (name / job / branch 64; artifact / session / request /
 * conversation 128, request cut to 64 as before; description / error 500).
 */
export function auditBody(fields: AuditFields): AuditBody {
	return {
		v: 1,
		kind: "run_luau",
		at: fields.at,
		user: fields.user,
		name: cut(fields.name, 64),
		place: fields.place,
		job: cut(fields.job, 64),
		branch: cut(fields.branch, 64),
		artifact: cut(fields.artifact, 128),
		session: fields.session !== undefined ? cut(fields.session, 128) : undefined,
		request: cut(fields.requestId, 64),
		conversation: fields.conversationId !== undefined ? cut(fields.conversationId, 128) : undefined,
		description: cut(fields.description, AUDIT_TEXT_MAX),
		sha256: fields.sha256,
		outcome: fields.outcome,
		error: fields.error !== undefined ? cut(fields.error, AUDIT_TEXT_MAX) : undefined,
		ms: fields.ms,
	};
}
