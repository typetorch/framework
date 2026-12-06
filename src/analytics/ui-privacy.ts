/**
 * Framework 0.7.6 (audit S1): what the extended recorder's UI stream (tt-ext-1) records of a text node's text. Pure, so
 * Lune can test it (scripts/test-analytics-ext.luau); ext-recorder.ts reads the attributes and keeps the name list.
 *
 * By default:
 *  - a TextBox records "" (the player's typing never leaves the client; the format has no room for a masked flag, so
 *    an empty text it is);
 *  - every other text has each current player's Name and DisplayName (3+ characters, a plain match, case-sensitive)
 *    replaced with "@player".
 * Opt-ins and opt-outs, as attributes on the element or any ancestor (a Folder, the ScreenGui):
 *  - `TTRecordText = true`: TextBoxes inside record their text (names are still replaced);
 *  - `TTPrivate = true`: every text inside records "" (labels too); it wins over TTRecordText.
 */

/** Privacy bits a node inherits from its ancestors (ORed). */
export const UI_RECORD_TEXT = 1;
export const UI_PRIVATE = 2;
export const UI_RECORD_TEXT_ATTRIBUTE = "TTRecordText";
export const UI_PRIVATE_ATTRIBUTE = "TTPrivate";
export const PLAYER_PLACEHOLDER = "@player";
/** Names shorter than this are left alone (too many false hits in ordinary words). */
export const PLAYER_NAME_MIN = 3;

/** The privacy bits of one instance's own attributes (`get` reads one attribute). */
export function privacyBits(get: (name: string) => unknown): number {
	let bits = 0;
	if (get(UI_RECORD_TEXT_ATTRIBUTE) === true) bits = bits | UI_RECORD_TEXT;
	if (get(UI_PRIVATE_ATTRIBUTE) === true) bits = bits | UI_PRIVATE;
	return bits;
}

/** The distinct names (Name and DisplayName, at least PLAYER_NAME_MIN characters) of `players`, longest first. */
export function playerNames(players: ReadonlyArray<{ Name: string; DisplayName: string }>): string[] {
	const seen = new Set<string>();
	const names = new Array<string>();
	for (const player of players) {
		for (const name of [player.Name, player.DisplayName]) {
			if (name.size() < PLAYER_NAME_MIN || seen.has(name)) continue;
			seen.add(name);
			names.push(name);
		}
	}
	names.sort((a, b) => a.size() > b.size() || (a.size() === b.size() && a < b));
	return names;
}

/**
 * `text` with every occurrence of any of `names` (longest first, see playerNames) replaced by PLAYER_PLACEHOLDER, in
 * one left-to-right pass: a replacement is never searched again (a player named "player" can't loop).
 */
export function scrubNames(text: string, names: ReadonlyArray<string>): string {
	if (names.size() === 0 || text.size() < PLAYER_NAME_MIN) return text;
	let result: string | undefined;
	let position = 1;
	while (position <= text.size()) {
		let bestAt: number | undefined;
		let bestSize = 0;
		for (const name of names) {
			const [at] = text.find(name, position, true);
			// Earliest match; at the same spot the longest name (the list is longest first).
			if (at !== undefined && (bestAt === undefined || at < bestAt)) {
				bestAt = at;
				bestSize = name.size();
			}
		}
		if (bestAt === undefined) break;
		result = `${result ?? ""}${text.sub(position, bestAt - 1)}${PLAYER_PLACEHOLDER}`;
		position = bestAt + bestSize;
	}
	if (result === undefined) return text;
	return `${result}${text.sub(position)}`;
}

/** What a text node records: "" for a private subtree or a TextBox not opted in, else the text with names replaced. */
export function recordedText(raw: string, textBox: boolean, privacy: number, names: ReadonlyArray<string>): string {
	if ((privacy & UI_PRIVATE) !== 0) return "";
	if (textBox && (privacy & UI_RECORD_TEXT) === 0) return "";
	return scrubNames(raw, names);
}
