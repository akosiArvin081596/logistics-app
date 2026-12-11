"use strict";
// A TRUCK'S STOP EVIDENCE: what lib/eta-digest.js truckStopped() reads beside a device's newest
// fix, from the device's fixes in the half hour up to it. The C.H. Robinson ETA email and the
// all-trucks link (lib/eta-digest-job.js) and the per-load page (GET /api/public/track/:loadId)
// read it the same way, so a truck one of them shows as stopped is stopped on the others too.
//
//   evidenceOf(rows, linkedSinceMs) -> { stoppedSinceMs, moveUnseen }
//       rows: the device's fixes, newest first ({ ms, lat, lng, speed }); a fix taken before the
//       device's link to the truck is dropped (lib/eld-position.js).
//       stoppedSinceMs: lib/voice-note-gate.js stoppedSinceMs() (the fixes stayed within its GPS
//       noise, 150 m, since then), or null; moveUnseen: the last two distinct fixes further apart
//       than that with no speed above the moving threshold on either (a device that stores a
//       missing speed as 0).
//   recentFixes(db, device, atMs) -> those rows from routemate_telemetry, by the receipt rule (it
//       throws on a read that fails: the caller decides; NO_EVIDENCE is what one counts as)
//   stoppedAt(db, { device, atMs, speed, linkedSinceMs }, nowMs) -> true or false: truckStopped()
//       on that fix and its evidence
//
// Pure apart from recentFixes() and stoppedAt(), which read the database only.

const geolib = require("geolib");
const D = require("./eta-digest");
const eldPosition = require("./eld-position");
const voiceNote = require("./voice-note-gate");

// Twice the 15 minutes a stop must last, so a stop that long shows across a gap in the feed.
const STOP_LOOKBACK_MS = 2 * D.STOPPED_EVIDENCE_MS;
// A fix counts only up to this long after the server received it (fetched_at, UTC), so a device
// clock running ahead can't pass a later fix off as a current one.
const FIX_AHEAD_OF_RECEIPT_MS = 5 * 60 * 1000;
const RECENT_FIXES_SQL = `SELECT location_date_ms AS ms, latitude AS lat, longitude AS lng, speed
	FROM routemate_telemetry
	WHERE routemate_vehicle_id = ? AND dropped_reason = ''
	  AND location_date_ms <= ? AND location_date_ms >= ?
	  AND location_date_ms <= CAST(strftime('%s', fetched_at) AS INTEGER) * 1000 + ?
	ORDER BY location_date_ms DESC LIMIT 200`;
// What a read that fails counts as: no evidence of a stop.
const NO_EVIDENCE = Object.freeze({ stoppedSinceMs: null, moveUnseen: true });

function evidenceOf(rows, linkedSinceMs = null) {
	const fixes = (Array.isArray(rows) ? rows : [])
		.map((r) => ({ location_date_ms: Number(r.ms), latitude: Number(r.lat), longitude: Number(r.lng), speed: r.speed === null ? NaN : Number(r.speed) }))
		.filter((f) => !eldPosition.fixPredatesLink(f.location_date_ms, linkedSinceMs));
	const seen = new Set();
	const placed = fixes.filter((f) => Number.isFinite(f.latitude) && Number.isFinite(f.longitude) && (f.latitude !== 0 || f.longitude !== 0)
		&& !seen.has(f.location_date_ms) && seen.add(f.location_date_ms));
	const fast = (f) => Number.isFinite(f.speed) && f.speed > voiceNote.MOVING_MPS;
	const moveUnseen = placed.length >= 2 && geolib.getDistance(placed[0], placed[1]) > voiceNote.GPS_NOISE_M && !fast(placed[0]) && !fast(placed[1]);
	return { stoppedSinceMs: voiceNote.stoppedSinceMs(fixes), moveUnseen };
}

// One prepared statement per database.
const statements = new WeakMap();
function recentFixes(db, device, atMs) {
	let stmt = statements.get(db);
	if (!stmt) {
		stmt = db.prepare(RECENT_FIXES_SQL);
		statements.set(db, stmt);
	}
	return stmt.all(device, atMs, atMs - STOP_LOOKBACK_MS, FIX_AHEAD_OF_RECEIPT_MS);
}

function stoppedAt(db, { device, atMs, speed, linkedSinceMs = null } = {}, nowMs) {
	if (!device || !Number.isFinite(atMs)) return false;
	const evidence = evidenceOf(recentFixes(db, device, atMs), linkedSinceMs);
	return D.truckStopped({ atMs, speed: speed === null || speed === undefined ? NaN : Number(speed), ...evidence }, nowMs);
}

module.exports = {
	STOP_LOOKBACK_MS,
	FIX_AHEAD_OF_RECEIPT_MS,
	RECENT_FIXES_SQL,
	NO_EVIDENCE,
	evidenceOf,
	recentFixes,
	stoppedAt,
};
