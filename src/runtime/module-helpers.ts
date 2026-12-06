import type { Trove } from "@rbxts/trove";
import type { ModuleHelpers, SignalLike } from "../module";

const nothing = () => {};

/**
 * `ctx.connect` / `spawn` / `delay` of one module. Everything running is in one set that the module's trove empties, and
 * a finished thread leaves it, so a module that spawns all day doesn't grow its trove.
 */
export function createModuleHelpers(trove: Trove): ModuleHelpers {
	const running = new Set<() => void>();
	let stopped = false;

	trove.add(() => {
		stopped = true;
		for (const stop of running) pcall(stop);
		running.clear();
	});

	function run(start: (body: () => void) => thread, fn: () => void): () => void {
		if (stopped) return nothing;
		let thread: thread | undefined;
		const cancel = () => {
			const target = thread;
			if (!running.delete(cancel) || !target) return;
			// A thread can't cancel itself, or one that is resuming it: that one is cancelled once it yields.
			if (coroutine.status(target) === "suspended") task.cancel(target);
			else task.defer(() => pcall(task.cancel, target));
		};
		running.add(cancel);
		thread = start(() => {
			// task.spawn runs this before it returns the thread.
			thread = coroutine.running();
			const [ok, trace] = xpcall(fn, (err: unknown) => debug.traceback(tostring(err), 2));
			running.delete(cancel);
			if (!ok) error(tostring(trace), 0);
		});
		return cancel;
	}

	return {
		connect<T extends Callback>(signal: SignalLike<T>, handler: (...args: Parameters<T>) => void): () => void {
			if (stopped) return nothing;
			const connection = signal.Connect(handler as T);
			const disconnect = () => {
				running.delete(disconnect);
				connection.Disconnect();
			};
			running.add(disconnect);
			return disconnect;
		},
		spawn(fn: () => void): () => void {
			return run((body) => task.spawn(body), fn);
		},
		delay(seconds: number, fn: () => void): () => void {
			return run((body) => task.delay(seconds, body), fn);
		},
	};
}
