import type { ReserveServerOptions, ReserveServerReport, ServerKernel } from "./kernel";

/**
 * `TypeTorch.reserveServer(options?)` (server only, kernel 0.5.9): a reserved server for the GAME's own teleport,
 * recorded in the kernel's private branch registry on THIS server's branch, so it boots this branch's head instead of
 * the universe's default branch. No teleport: the game teleports with its own TeleportOptions. The kernel refuses
 * another branch, checks no dev permission and allows 20 calls a minute per server. Never throws: `ok` false with
 * `error` ("kernel too old" before 0.5.9, "no kernel" in edit mode, `kernel error: ...`, or the kernel's own).
 */

/** The first kernel with `api:reserveServer`. */
export const RESERVE_SERVER_KERNEL = "0.5.9";

/** The kernel has `api:reserveServer`. */
export function reserveServerSupported(kernel: ServerKernel | undefined): boolean {
	return kernel !== undefined && typeIs((kernel as unknown as Record<string, unknown>).reserveServer, "function");
}

/** `TypeTorch.reserveServer` on the server (the client check is the caller's). */
export function reserveServerOn(kernel: ServerKernel | undefined, options?: ReserveServerOptions): ReserveServerReport {
	if (kernel === undefined) return { ok: false, error: "no kernel" };
	if (!reserveServerSupported(kernel)) return { ok: false, error: "kernel too old" };
	const [ok, report] = pcall(() => kernel.reserveServer!(options));
	if (!ok) return { ok: false, error: `kernel error: ${report}` };
	if (!typeIs(report, "table")) return { ok: false, error: "kernel error: no report" };
	const result = report as ReserveServerReport;
	const branch = typeIs(result.branch, "string") ? result.branch : undefined;
	if (result.ok === true && typeIs(result.accessCode, "string") && typeIs(result.privateServerId, "string")) {
		return { ok: true, accessCode: result.accessCode, privateServerId: result.privateServerId, branch };
	}
	if (result.ok === true) return { ok: false, error: "kernel error: no access code", branch };
	return { ok: false, error: typeIs(result.error, "string") ? result.error : "kernel error: no reason", branch };
}
