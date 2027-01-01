// The Linxup positions the database holds, for GET /api/eld/linxup/health: the
// webhook's own counters live in memory and read "nothing yet" after a restart.
// Read-only; a database error is thrown for the route to catch.
"use strict";

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_DAYS = 30;
const SOURCE = "linxup";
// The largest time a JS Date holds; a corrupt stamp past it is skipped, not thrown.
const MAX_DATE_MS = 8.64e15;

// No index covers `source`, so nothing here filters the whole table on it. Each
// device id is written by one provider, so a device's newest row (one seek on
// idx_rm_tel_vid_date) says whether it is a Linxup device; the ids come from a
// loose index scan, one seek per device.
const LINXUP_DEVICES_SQL = `
	WITH RECURSIVE ids(vid) AS (
		SELECT (SELECT MIN(routemate_vehicle_id) FROM routemate_telemetry WHERE routemate_vehicle_id > '')
		UNION ALL
		SELECT (SELECT MIN(routemate_vehicle_id) FROM routemate_telemetry WHERE routemate_vehicle_id > ids.vid)
		FROM ids WHERE ids.vid IS NOT NULL
	),
	newest AS (
		SELECT (SELECT id FROM routemate_telemetry
		        WHERE routemate_vehicle_id = ids.vid
		        ORDER BY location_date_ms DESC LIMIT 1) AS row_id
		FROM ids WHERE ids.vid IS NOT NULL
	)
	SELECT rt.routemate_vehicle_id AS vid, rt.location_date_ms AS newest_ms
	FROM newest JOIN routemate_telemetry rt ON rt.id = newest.row_id
	WHERE rt.source = ?`;

const DEVICE_WINDOW_COUNT_SQL = `
	SELECT COUNT(*) AS n FROM routemate_telemetry
	WHERE routemate_vehicle_id = ? AND location_date_ms >= ? AND source = ?`;

/**
 * The newest stored Linxup position, and how many Linxup positions and devices
 * the last WINDOW_DAYS hold. Dropped rows count: they still show the feed arriving.
 * @returns {{ newestPositionAt: string|null, windowDays: number, positionsInWindow: number, devicesInWindow: number }}
 */
function linxupStoredPositions(db, nowMs) {
	const now = Number(nowMs) || Date.now();
	const sinceMs = now - WINDOW_DAYS * DAY_MS;
	const countStmt = db.prepare(DEVICE_WINDOW_COUNT_SQL);
	let newestMs = 0;
	let positions = 0;
	let devices = 0;
	for (const d of db.prepare(LINXUP_DEVICES_SQL).all(SOURCE)) {
		const ms = Number(d.newest_ms);
		if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_DATE_MS) continue;
		if (ms > newestMs) newestMs = ms;
		if (ms < sinceMs) continue;
		const n = Number(countStmt.get(d.vid, sinceMs, SOURCE).n) || 0;
		positions += n;
		if (n > 0) devices++;
	}
	return {
		newestPositionAt: newestMs > 0 ? new Date(newestMs).toISOString() : null,
		windowDays: WINDOW_DAYS,
		positionsInWindow: positions,
		devicesInWindow: devices,
	};
}

module.exports = { linxupStoredPositions, WINDOW_DAYS };
