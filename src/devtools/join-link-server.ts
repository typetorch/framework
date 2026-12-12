import { HttpService, Players, RunService, TeleportService } from "@rbxts/services";
import type { Trove } from "@rbxts/trove";
import type { ServerKernel } from "../kernel";
import { observePlayers } from "../players";
import { JOIN_LINK_WATCH, parseJoinLink, runJoinLink } from "./join-link";

/** Seconds the line stays on the player's screen after the last change. */
const TELL_SECONDS = 12;

interface JoinLinkStore {
	/** UserIds whose join link this server already handled (a swap re-runs observePlayers for everyone here). */
	handled: Record<string, true>;
}

/** A one-line label on the player's screen (server-made, so it replicates to that player only). */
function teller(player: Player, trove: Trove): (text: string) => void {
	let gui: ScreenGui | undefined;
	let label: TextLabel | undefined;
	let version = 0;
	trove.add(() => gui?.Destroy());
	return (text) => {
		version += 1;
		const mine = version;
		if (text === "") {
			gui?.Destroy();
			gui = undefined;
			return;
		}
		const playerGui = player.FindFirstChildOfClass("PlayerGui");
		if (!playerGui) return;
		if (!gui || gui.Parent === undefined) {
			gui = new Instance("ScreenGui");
			gui.Name = "TypeTorchJoinLink";
			gui.ResetOnSpawn = false;
			gui.DisplayOrder = 1000;
			gui.IgnoreGuiInset = true;
			label = new Instance("TextLabel");
			label.AnchorPoint = new Vector2(0.5, 0);
			label.Position = new UDim2(0.5, 0, 0, 56);
			label.Size = new UDim2(0, 0, 0, 0);
			label.AutomaticSize = Enum.AutomaticSize.XY;
			label.BackgroundColor3 = Color3.fromRGB(20, 20, 24);
			label.BackgroundTransparency = 0.15;
			label.TextColor3 = Color3.fromRGB(240, 240, 240);
			label.Font = Enum.Font.GothamMedium;
			label.TextSize = 16;
			const padding = new Instance("UIPadding");
			padding.PaddingLeft = new UDim(0, 14);
			padding.PaddingRight = new UDim(0, 14);
			padding.PaddingTop = new UDim(0, 8);
			padding.PaddingBottom = new UDim(0, 8);
			padding.Parent = label;
			new Instance("UICorner").Parent = label;
			label.Parent = gui;
			gui.Parent = playerGui;
		}
		label!.Text = text;
		task.delay(TELL_SECONDS, () => {
			if (version === mine) {
				gui?.Destroy();
				gui = undefined;
			}
		});
	};
}

/**
 * Framework 0.7.8 (join-link.ts): a dev whose launch data holds a join link goes to a new reserved server on that
 * branch, once per player per server (a hot swap doesn't send them again). Studio: nothing.
 */
export function startJoinLinks(kernel: ServerKernel, trove: Trove) {
	const store = kernel.persist<JoinLinkStore>("typetorch/join-links", () => ({ handled: {} }));
	observePlayers(trove, (player, playerTrove) => {
		const key = tostring(player.UserId);
		if (store.handled[key]) return;
		const [ok, data] = pcall(() => player.GetJoinData());
		if (!ok || !typeIs(data, "table")) return;
		const link = parseJoinLink((data as { LaunchData?: unknown }).LaunchData, (text) => HttpService.JSONDecode(text));
		if (link === undefined) return;
		store.handled[key] = true;
		const tell = teller(player, playerTrove);
		const outcome = runJoinLink(link, {
			isDev: () => kernel.isDev(player),
			here: () => ({ serverType: kernel.serverType, branch: kernel.branch, assetId: kernel.artifact.assetId }),
			studio: RunService.IsStudio(),
			newServer: (target) => (target.asset !== undefined ? kernel.newServer(player, target.branch, target.asset) : kernel.newServer(player, target.branch)),
			watchFailure: () => {
				let failure: string | undefined;
				const connection = TeleportService.TeleportInitFailed.Connect((who, result, message) => {
					if (who === player) failure = `${result.Name}${message !== "" ? `: ${message}` : ""}`;
				});
				const started = os.clock();
				while (failure === undefined && player.Parent === Players && os.clock() - started < JOIN_LINK_WATCH) task.wait(0.25);
				connection.Disconnect();
				return failure;
			},
			wait: (seconds) => task.wait(seconds),
			tell,
			present: () => player.Parent === Players,
		});
		if (outcome.result === "ignored") return;
		const detail = outcome.result === "failed" ? ` after ${outcome.tries} tries: ${outcome.error}` : outcome.result === "sent" ? ` (try ${outcome.tries})` : "";
		print(`[TypeTorch] join link: ${player.Name} -> ${link.branch}${link.asset !== undefined ? ` asset ${link.asset}` : ""}: ${outcome.result}${detail}`);
	});
}
