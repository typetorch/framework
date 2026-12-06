// Type tests of the persist / playerState plain-data check (src/plain-data.ts) and ctx.connect. Nothing runs:
//   node_modules/.bin/tsc -p scripts/types
import { TypeTorch } from "../../src/typetorch";
import type { ModuleContext } from "../../src/module";
import { RunService, Players } from "@rbxts/services";
declare const ctx: ModuleContext;
class Foo { x = 1; go() {} }
interface Node { next?: Node; v: number }
interface Good { m: Map<number, { a?: Vector3; p: Player; k: Enum.KeyCode; c: CFrame }>; s: Set<string>; arr: readonly number[]; u: unknown; r: Record<string, unknown>; n?: Node; any: any; b: buffer; t: [number, string] ; f: "a" | "b"; br: number & {_b: 1}}
export const g0 = ctx.persist<Good>("a", () => ({}) as Good);
export const g1: Map<number, { a: number }> = ctx.persist("a", () => new Map<number, { a: number }>());
export const g2: { next: number } = ctx.persist("a", () => ({ next: 1 }));
export const g3 = ctx.persist<{ o: Map<number, string>; p: "x" | "y" }>("a", () => ({ o: new Map(), p: "x" }));
export const g4 = ctx.playerState("a", () => 0);
g4.set(Players.LocalPlayer, 4);
export const g5 = ctx.playerState("a", (player) => ({ n: player.Name, l: new Array<string>() }));
ctx.connect(RunService.Heartbeat, (dt) => print(dt + 1));
ctx.connect(Players.PlayerAdded, (p) => print(p.UserId));
// @ts-expect-error
ctx.persist("a", () => ({ f: () => 1 }));
ctx.persist("a", () => new Map<number, Part>());
// @ts-expect-error
ctx.persist<{ a?: { b: RBXScriptConnection[] } }>("a", () => ({}));
// @ts-expect-error
ctx.persist("a", () => new Foo());
// @ts-expect-error
TypeTorch.persist("a", () => ({ t: task.spawn(() => {}) }));
// @ts-expect-error
TypeTorch.persist<{ p?: Promise<number> }>("a", () => ({}));
TypeTorch.persist("a", () => new Set<Instance>());
ctx.playerState("a", (player) => ({ char: player.Character }));
// @ts-expect-error
ctx.playerState("a", () => ({ cancel: () => {} }));
ctx.persist<{ e?: EnumItem; k?: Enum.KeyCode; f?: Font; r?: RaycastResult; u?: UDim2; i?: TweenInfo; d?: DateTime; en?: typeof Enum.KeyCode }>("a", () => ({}));
