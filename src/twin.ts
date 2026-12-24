import type { ServerKernel } from "./kernel";

/**
 * Framework 0.7.9 (plans/41): TWIN, the game's half. `typetorch twin <jobId>` copies a live server's state into a
 * fresh Team Test server running the same build, so a prod bug can be reproduced on demand. The kernel copies its
 * persist store on its own; everything else a game wants in the copy (player data sessions, rounds, entities) it
 * registers here:
 *
 *   TypeTorch.twin.register("Rounds", {
 *       snapshot: () => ({ round: state.round, mobs: mobs.map((m) => ({ kind: m.kind, cf: m.root.CFrame })) }),
 *       restore: (saved) => rebuildRounds(saved),
 *   });
 *
 * - `snapshot()` runs on a kernel thread when an owner's signed capture order reaches this server. Return plain data:
 *   tables, strings, numbers, booleans, buffers and Roblox value types (Vector3, CFrame, Color3, UDim2, ...). Instances,
 *   functions and threads are dropped (noted), mixed tables keep only their array part, number keys become strings,
 *   cycles are cut. At most 4 MiB per hook once serialized. Keep it cheap and don't yield.
 * - `restore(saved)` runs once on the twin, after every module started, with what `snapshot()` returned.
 * - The kernel replaces any string that contains a secret it knows with "<redacted>". Player data still leaves the
 *   server: snapshot only what reproducing a bug needs, never tokens, keys or anything a player typed in private.
 * - `isTwin()` is true on a twin (game code can skip writes to real DataStores there: a twin is a Team Test server and
 *   already flags itself with workspace.TypeTorchTest, as rehearsals do). `source()` is the JobId it was copied from.
 *
 * Names: `^[A-Za-z][A-Za-z0-9_]{0,63}$`. A bad name or a duplicate throws. Each `register` returns a function that
 * removes the hook (for a trove). Server only (a client throws). Needs kernel 0.5.13 (`api:onTwin`); on older kernels
 * and in edit mode hooks are accepted and checked, and nothing calls them.
 */

/** The first kernel with `api:onTwin`. */
export const TWIN_KERNEL = "0.5.13";

export interface TwinHook<T = unknown> {
	/** This hook's part of the snapshot (plain data; no Instances). Runs on a kernel thread; don't yield. */
	snapshot: () => T;
	/** Rebuild from the snapshot, on the twin, after every module started. */
	restore: (saved: T) => void;
}

export interface TwinApi {
	/** Adds a snapshot/restore pair under `name`; returns its remover. Server only. */
	register<T>(name: string, hook: TwinHook<T>): () => void;
	/** True on a twin server (workspace.TypeTorchTwin). */
	isTwin(): boolean;
	/** The JobId this twin was copied from (workspace.TypeTorchTwinSource), or undefined. */
	source(): string | undefined;
	/** True when the kernel calls the hooks (kernel 0.5.13+, a server). */
	supported(): boolean;
}

type TwinKernel = ServerKernel;

const hooks = new Map<string, TwinHook>();
let binding: { realm: "server" | "client"; kernel?: TwinKernel } | undefined;

export function validTwinName(name: unknown): boolean {
	return typeIs(name, "string") && name.size() <= 64 && name.match("^[%a][%w_]*$")[0] !== undefined;
}

function workspaceAttribute(name: string): unknown {
	const [ok, value] = pcall(() => game.GetService("Workspace").GetAttribute(name));
	return ok ? value : undefined;
}

function snapshotAll() {
	const values: Record<string, unknown> = {};
	const errors: Record<string, string> = {};
	for (const [name, hook] of hooks) {
		const [ok, value] = pcall(hook.snapshot);
		if (ok) values[name] = value;
		else errors[name] = tostring(value);
	}
	return { values, errors };
}

function restoreAll(values: Record<string, unknown>) {
	const report: Record<string, { ok: boolean; error?: string }> = {};
	for (const [name, value] of pairs(values)) {
		const hook = hooks.get(name as string);
		if (!hook) {
			report[name as string] = { ok: false, error: "no twin hook with this name in this build" };
			continue;
		}
		const [ok, err] = pcall(hook.restore, value);
		report[name as string] = ok ? { ok: true } : { ok: false, error: tostring(err) };
	}
	return report;
}

export const twin: TwinApi = {
	register<T>(name: string, hook: TwinHook<T>) {
		if (binding?.realm === "client") error("TypeTorch.twin.register is server-only", 2);
		if (!validTwinName(name)) error(`twin: bad hook name ${tostring(name)} (^[A-Za-z][A-Za-z0-9_]{0,63}$)`, 2);
		if (!typeIs(hook, "table") || !typeIs(hook.snapshot, "function") || !typeIs(hook.restore, "function")) {
			error(`twin: hook ${name} needs snapshot and restore functions`, 2);
		}
		if (hooks.has(name)) error(`twin: a hook named ${name} is registered already`, 2);
		const entry = hook as TwinHook;
		hooks.set(name, entry);
		return () => {
			if (hooks.get(name) === entry) hooks.delete(name);
		};
	},
	isTwin() {
		return workspaceAttribute("TypeTorchTwin") === true;
	},
	source() {
		const value = workspaceAttribute("TypeTorchTwinSource");
		return typeIs(value, "string") ? value : undefined;
	},
	supported() {
		return binding?.kernel !== undefined && typeIs(binding.kernel.onTwin, "function");
	},
};

/** Called by bindTypeTorch: hands the kernel the framework's handler (kernel 0.5.13+, a server). */
export function bindTwin(realm: "server" | "client", kernel: unknown) {
	const server = realm === "server" ? (kernel as TwinKernel) : undefined;
	binding = { realm, kernel: server };
	if (server === undefined || !typeIs(server.onTwin, "function")) return;
	server.onTwin((op, values) => {
		if (op === "snapshot") return snapshotAll();
		if (op === "restore") return restoreAll(typeIs(values, "table") ? values : {});
		error(`twin: unknown op ${op}`, 0);
	});
}

/** Called by unbindTypeTorch. */
export function unbindTwin() {
	binding = undefined;
}

/** Tests: forget every hook. */
export function resetTwin() {
	hooks.clear();
	binding = undefined;
}
