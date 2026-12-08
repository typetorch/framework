import { Trove } from "@rbxts/trove";
import type { ArtifactInfo, Channel, ClientKernel, ServerKernel } from "./kernel";
import type { PlainData } from "./plain-data";
import type { PlayerState } from "./runtime/player-state";

/** Lifecycle hooks. Implement the interfaces you need; the runtime calls them in dependency order. */
export interface OnInit {
	/** Sequential, dependencies first. May yield (keep it short: the generation has ~20 s to become ready). */
	onInit(): void;
}
export interface OnStart {
	/** Spawned per module after every onInit finished, so one failing or yielding module can't block the others. */
	onStart(): void;
}
export interface OnStop {
	/** Reverse dependency order, before the module's trove is cleaned. */
	onStop(): void;
}
export interface OnTick {
	/** RunService.Heartbeat. */
	onTick(dt: number): void;
}
export interface OnPhysics {
	/** RunService.PreSimulation. */
	onPhysics(dt: number): void;
}
export interface OnRender {
	/** RunService.RenderStepped (client only). */
	onRender(dt: number): void;
}
export interface OnPlayerAdded {
	/**
	 * Every player in the server, INCLUDING the ones already there when this generation started (a swap doesn't
	 * re-fire PlayerAdded). `playerTrove` is cleaned when the player leaves or the generation stops.
	 */
	onPlayerAdded(player: Player, playerTrove: Trove): void;
}

export interface BuildInfo {
	readonly branch?: string;
	readonly commit?: string;
	readonly dirty?: boolean;
	readonly channel?: Channel;
	readonly builtAt?: number;
}

/** An RBXScriptSignal, or anything with its Connect. */
export interface SignalLike<T extends Callback = Callback> {
	Connect(this: SignalLike, callback: T): { Disconnect(): void };
}

/**
 * Work that ends with the module, so a swap leaves nothing behind. Each returns a function that ends it early. Once the
 * module has stopped they do nothing.
 */
export interface ModuleHelpers {
	connect<T extends Callback>(signal: SignalLike<T>, handler: (...args: Parameters<T>) => void): () => void;
	/** `task.spawn`, cancelled when the module stops: a `while (true)` loop in it ends with the generation. */
	spawn(fn: () => void): () => void;
	/** `task.delay`, cancelled when the module stops. */
	delay(seconds: number, fn: () => void): () => void;
}

/** Everything a module gets from the generation it runs in. */
export interface ModuleContext extends ModuleHelpers {
	readonly realm: "server" | "client";
	readonly artifact: ArtifactInfo;
	readonly branch?: string;
	readonly channel?: Channel;
	readonly generation: number;
	/** Compiled-in git info of the build (from the game's generated build.ts). */
	readonly build: BuildInfo;
	readonly kernel: ServerKernel | ClientKernel;
	/** A table that survives generation swaps. Plain data only (a compile error otherwise): see `TypeTorch.persist`. */
	persist<T extends object>(key: string, init: () => T & PlainData<T>): T;
	/** `persist` without the plain-data check, for handles that must outlive a swap on purpose: see `TypeTorch.persistUnchecked`. */
	persistUnchecked<T extends object>(key: string, init: () => T): T;
	/**
	 * Per-player state that survives swaps, keyed by UserId: `get(player)` (the first call stores `init(player)`),
	 * `set`, `has`, `delete`. A player's entry is removed when they really leave, never on a swap. Plain data only, like
	 * `persist`; version the key when the shape changes (`"cooldowns.v2"`). Same as `TypeTorch.playerState`.
	 */
	playerState<T>(key: string, init: (player: Player) => T & PlainData<T>): PlayerState<T>;
}

/**
 * Base class for services (@Service) and controllers (@Controller).
 *
 * - Constructor parameters are other modules, injected by type. Don't do work in the constructor: `trove` and `ctx`
 *   are attached right after construction, so start in onInit/onStart.
 * - A parameter typed `Lazy<T>` (or a field `= Lazy<T>()`) resolves on first use instead: what breaks a cycle. Outside
 *   the constructor, `Dependency<T>()` returns any running module.
 * - `trove` is this module's own trove (an extension of the generation's root trove). Everything the module creates
 *   or connects goes in it, so a swap leaves nothing behind.
 */
export abstract class Module {
	protected readonly trove!: Trove;
	protected readonly ctx!: ModuleContext;
}
