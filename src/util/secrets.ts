/**
 * Secrets store: the signed settings record's `secrets` map names entries of the experience's Roblox Secrets Store
 * (Creator Hub > Secrets; `HttpService.GetSecret`) for the tokens the record used to carry inline:
 *
 *   secrets = { "backend.key": "typetorch_backend_key", "analytics.token": "...", "analytics.identityToken": "..." }
 *
 * A named, present secret is preferred; else the inline value (old records, Studio without a Local Secret, a secret not
 * created yet). Each value is opaque: only where it is stored changes, never what it is. A `Secret` can only go into a
 * request's URL or headers (never a body or an HMAC), and its value never enters Luau memory, so it can't reach a log.
 * The notify HMAC keys (`backend.notify.keys`) stay inline for that reason.
 */
import { HttpService } from "@rbxts/services";

/** Seconds a found Secret / a miss is cached (a secret added in Creator Hub is picked up within a minute). */
const FOUND_SECONDS = 600;
const MISS_SECONDS = 60;

const cache = new Map<string, { secret?: Secret; at: number }>();

/** What Roblox accepts as a secret id: alphanumeric or underscore, 1-64 characters, not starting with a digit. */
export function isSecretName(name: unknown): name is string {
	return typeIs(name, "string") && name.size() <= 64 && name.match("^[%a_][%w_]*$")[0] !== undefined;
}

/** The secret name the settings' `secrets` map gives `path` ("backend.key", ...), or undefined. */
export function secretNameFor(secrets: unknown, path: string): string | undefined {
	if (!typeIs(secrets, "table")) return undefined;
	const name = (secrets as Record<string, unknown>)[path];
	return isSecretName(name) ? name : undefined;
}

/** `HttpService.GetSecret(name)` in a pcall, cached. Undefined: not in the store (or not readable here). */
export function lookupSecret(name: string): Secret | undefined {
	const now = os.clock();
	const cached = cache.get(name);
	if (cached !== undefined && now - cached.at < (cached.secret !== undefined ? FOUND_SECONDS : MISS_SECONDS)) return cached.secret;
	const [ok, value] = pcall(() => HttpService.GetSecret(name));
	const secret = ok && value !== undefined ? value : undefined;
	cache.set(name, { secret, at: now });
	return secret;
}

/**
 * The `Authorization` value for a token: the named Secret as "Bearer <secret>" when it is in the store, else
 * "Bearer <inline>", else undefined. `resolve` defaults to `lookupSecret`.
 */
export function bearer(secretName: string | undefined, inline: string | undefined, resolve: (name: string) => Secret | undefined = lookupSecret): string | Secret | undefined {
	if (secretName !== undefined) {
		const secret = resolve(secretName);
		if (secret !== undefined) {
			const [ok, prefixed] = pcall(() => secret.AddPrefix("Bearer "));
			if (ok) return prefixed;
		}
	}
	return inline !== undefined ? `Bearer ${inline}` : undefined;
}

/** Tests: forget the cache. */
export function resetSecretCache() {
	cache.clear();
}
