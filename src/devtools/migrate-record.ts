/**
 * Framework 0.7.6 (audit S7b): who controls the reserved server Manage > Migrate creates. The new `private/<id>`
 * record's `setBy` is what devtools/server.ts reads as a reserved server's creator (mayRetarget: reload and branch
 * switches), so it must not hand a non-owner dev control of a server they didn't control before. Pure, so Lune can test
 * it (scripts/test-audit-fixes.luau); admin-server.ts reads the record and writes the new one.
 *
 * The CURRENT server's controller carries over:
 *  - a private (VIP) server: its owner (`PrivateServerOwnerId`, whom mayRetarget lets retarget it), else the record's
 *    setBy;
 *  - a reserved server: its record's setBy (the creator mayRetarget already recognizes);
 *  - nobody known (a public server, no record, a read that failed, setBy 0 as api:reserveServer writes): the actor when
 *    they are an owner (owners may retarget anything anyway), else no setBy at all (then only owners can retarget it).
 */
export function migrateSetBy(
	serverType: string,
	recordSetBy: unknown,
	privateOwnerId: number,
	actorId: number,
	actorOwner: boolean,
): number | undefined {
	const recorded = typeIs(recordSetBy, "number") && recordSetBy > 0 && recordSetBy % 1 === 0 ? recordSetBy : undefined;
	if (serverType === "private") {
		if (privateOwnerId > 0) return privateOwnerId;
		if (recorded !== undefined) return recorded;
	} else if (serverType === "reserved" && recorded !== undefined) return recorded;
	return actorOwner ? actorId : undefined;
}
