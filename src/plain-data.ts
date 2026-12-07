/**
 * The compile-time half of the `persist` rules: what a hot-swap can hand to the next generation.
 *
 * `init: () => T & PlainData<T>` type-checks as `() => T` when T is plain, and fails with the path of the offending
 * field otherwise. Types only: nothing here exists at runtime.
 *
 * Every game build pays for this, so the passing case is one check per (type, depth), which the compiler caches; the
 * field paths are worked out only for the error message. Measure a real game's build before adding to it.
 */

/** Code of this generation, or bound to it. */
type Unsafe = Callback | thread | RBXScriptConnection | RBXScriptSignal | Promise<any>;

/** Levels left to check, by level. Deeper (or recursive) types pass. */
type Next = [never, 0, 1, 2, 3];
type MaxDepth = 4;

/**
 * Types of the engine (Instance, Vector3, Enum...): their methods hold no generation code. Instances pass: persisting
 * one this generation's trove destroys is a bug, but keeping a character, the map or a ScreenGui isn't, and a type
 * can't tell.
 */
type Nominal = `_nominal_${string}`;

/** The engine types without a `_nominal_` key, and the commonest cases first. */
type Safe = string | number | boolean | undefined | Instance | EnumItem | Enum | Font;

/** `true` when something in T isn't plain data, else never. Distributes over unions. */
type HasUnsafe<T, D extends number> = 0 extends 1 & T
	? never
	: T extends Safe
		? never
		: T extends Unsafe
			? true
			: D extends 0
				? never
				: T extends ReadonlyMap<infer K, infer V>
					? HasUnsafe<K | V, Next[D]>
					: T extends ReadonlySet<infer V> | ReadonlyArray<infer V>
						? HasUnsafe<V, Next[D]>
						: T extends object
							? [Extract<keyof T, Nominal>] extends [never]
								? HasUnsafe<T[keyof T], Next[D]>
								: never
							: never;

type Join<P extends string, K> = P extends "" ? `${K & (string | number)}` : `${P}.${K & (string | number)}`;

/** The paths HasUnsafe found. */
type UnsafePaths<T, P extends string, D extends number> = 0 extends 1 & T
	? never
	: T extends Safe
		? never
		: T extends Unsafe
			? P extends ""
				? "(the value itself)"
				: P
			: D extends 0
				? never
				: T extends ReadonlyMap<infer K, infer V>
					? UnsafePaths<K, Join<P, "<key>">, Next[D]> | UnsafePaths<V, Join<P, "<value>">, Next[D]>
					: T extends ReadonlySet<infer V> | ReadonlyArray<infer V>
						? UnsafePaths<V, Join<P, "<item>">, Next[D]>
						: T extends object
							? [Extract<keyof T, Nominal>] extends [never]
								? { [K in keyof T]-?: UnsafePaths<T[K], Join<P, K>, Next[D]> }[keyof T]
								: never
							: never;

/**
 * `unknown` when T is plain data: tables, arrays, Maps and Sets of strings, numbers, booleans, engine types and
 * Instances. Otherwise a type no value has, naming the fields that can't survive a hot-swap (functions, methods, so
 * class instances too, threads, connections, Promises).
 */
export type PlainData<T> = [HasUnsafe<T, MaxDepth>] extends [never]
	? unknown
	: { readonly "Not plain data, can't survive a hot-swap": UnsafePaths<T, "", MaxDepth> };
