"use strict";

// Whose load a Job Tracking row is, for the investor Document Portal and the
// uploads-root guard (investorDocumentScope() in server.js, behind the in-app
// switch "Investor document privacy"). A filled Owner ID decides, "0" (a company
// truck) included; a blank one goes to ownerOfBlankRow(row), the owner of the truck the
// row's driver held on the load's day, or null when no dated assignment covers
// that day. Never the driver's current truck, the Carrier Database or a company
// name. Pure: the caller hands over the read and the helpers.

// (row) => users.id, 0 (the company's), or null (nobody's: office only).
function loadOwnerResolver(headers, { findCol, ownerOfBlankRow }) {
	const ownerIdCol = findCol(headers || [], /^owner.?id$/i);
	return (row) => {
		if (ownerIdCol) {
			const raw = row[ownerIdCol];
			if (raw !== undefined && raw !== null && String(raw).trim() !== "") return parseInt(raw) || 0;
		}
		const owner = ownerOfBlankRow(row);
		return owner === null || owner === undefined ? null : Number(owner) || 0;
	};
}

// The normalized Load IDs of the rows that are this investor's, or null when the
// read has no Load ID column (the caller's "could not verify").
function investorLoadKeys(jobTracking, userId, { findCol, normalizeLoadId, ownerOfBlankRow }) {
	const headers = (jobTracking && jobTracking.headers) || [];
	const rows = (jobTracking && jobTracking.data) || [];
	const loadIdCol = findCol(headers, /load.?id|job.?id/i);
	if (!loadIdCol) return null;
	const uid = Number(userId);
	const keys = new Set();
	if (!(uid > 0)) return keys;
	const ownerOf = loadOwnerResolver(headers, { findCol, ownerOfBlankRow });
	for (const row of rows) {
		const key = normalizeLoadId(row[loadIdCol]);
		if (key && ownerOf(row) === uid) keys.add(key);
	}
	return keys;
}

module.exports = { loadOwnerResolver, investorLoadKeys };
