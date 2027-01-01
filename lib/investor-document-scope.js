"use strict";

// Whose load a Job Tracking row is, for the investor Document Portal and the
// uploads-root guard (investorDocumentScope() in server.js, behind the in-app
// switch "Investor document privacy"). A filled Owner ID decides, "0" (a company
// truck) included; a blank one goes to ownerOfBlankRow(row), the owner of the truck the
// row's driver held on the load's day, null when no dated assignment covers that
// day, or a HELD reason. Never the driver's current truck, the Carrier Database or a company
// name. A load that can't be given to one owner for certain is office only. Pure:
// the caller hands over the read and the helpers.

// Why a load is held back for the office, in place of an owner: never equal to a users.id.
const HELD = {
	ROWS_DIFFER: "rows differ",
	OWNER_CHANGED: "truck owner changed",
	NO_PICKUP: "no readable pickup",
	OWNER_ID_UNREADABLE: "owner id unreadable",
};

// (row) => users.id, 0 (the company's), null (nobody's) or a HELD reason; the last two are office only.
function loadOwnerResolver(headers, { findCol, ownerOfBlankRow }) {
	const ownerIdCol = findCol(headers || [], /^owner.?id$/i);
	return (row) => {
		const text = String((ownerIdCol && row[ownerIdCol]) ?? "").trim();
		// The whole cell or nothing: the first digits of "501 / 502" would name one of two owners.
		if (text) return /^\d+$/.test(text) ? Number(text) : HELD.OWNER_ID_UNREADABLE;
		const owner = ownerOfBlankRow(row);
		if (owner === HELD.OWNER_CHANGED || owner === HELD.NO_PICKUP) return owner;
		return owner === null || owner === undefined ? null : Number(owner) || 0;
	};
}

// Normalized Load ID -> its owner as above, over every row of the tab (jobTracking.data): a load
// number on several rows has an owner only when all of them give the same one. null when the read
// has no Load ID column (the caller's "could not verify").
function loadOwners(jobTracking, deps) {
	const headers = (jobTracking && jobTracking.headers) || [];
	const loadIdCol = deps.findCol(headers, /load.?id|job.?id/i);
	if (!loadIdCol) return null;
	const ownerOf = loadOwnerResolver(headers, deps);
	const owners = new Map();
	for (const row of (jobTracking && jobTracking.data) || []) {
		const key = deps.normalizeLoadId(row[loadIdCol]);
		if (!key) continue;
		const owner = ownerOf(row);
		owners.set(key, owners.has(key) && owners.get(key) !== owner ? HELD.ROWS_DIFFER : owner);
	}
	return owners;
}

// The normalized Load IDs that are this investor's, or null as above.
function investorLoadKeys(jobTracking, userId, deps) {
	const owners = loadOwners(jobTracking, deps);
	if (!owners) return null;
	const uid = Number(userId);
	if (!(uid > 0)) return new Set();
	return new Set([...owners].filter(([, owner]) => owner === uid).map(([key]) => key));
}

// (truckId, day) => was the truck's owner changed on or after that business day? From the
// update_truck_owner audit rows, { entity_id, timestamp }. The day itself counts: the truck had two
// owners that day. A row with an unreadable time counts for every day, one that names no truck for
// every truck.
const ANY_DAY = "9999-12-31";
const ANY_TRUCK = "any";
function truckOwnerChanges(auditRows, dayOfStamp) {
	const lastChange = new Map();
	for (const r of auditRows) {
		const id = String(r.entity_id ?? "").trim();
		const truck = /^\d+$/.test(id) ? Number(id) : ANY_TRUCK;
		const day = dayOfStamp(r.timestamp) || ANY_DAY;
		if (!lastChange.has(truck) || lastChange.get(truck) < day) lastChange.set(truck, day);
	}
	return (truckId, day) => [Number(truckId), ANY_TRUCK].map((t) => lastChange.get(t)).some((d) => d >= day);
}

module.exports = { HELD, loadOwners, investorLoadKeys, truckOwnerChanges };
