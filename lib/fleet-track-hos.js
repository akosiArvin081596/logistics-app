"use strict";
// HOURS OF SERVICE FOR THE CUSTOMER TRACKING PAGE (lib/customer-track-links.js),
// read only while its "Show driver names and hours of service" switch is on.
//
// THE SOURCE is dispatch's: RouteMate's clocks (lib/routemate-client.js
// listHosClocks(), paged as GET /api/tracking/hos pages it), each clock filed
// under a LogisX driver the way that route files it: the ELD's driver name
// against an open truck assignment, then the ELD's vehicle label through
// routemate_vehicles to a truck's linked device and its driver, then the label
// against a truck's unit number; else the ELD's own driver name. A row's driver
// matches when the names agree after trim, lower case and one space per run
// (server.js normalizeDriverName()). Where two clocks land on one driver, the
// stronger match (in that order) wins.
//
// WHAT IS SHOWN is what the ELD says, never an estimate: a 10-hour break needed
// when the drive or shift clock is at or below zero; a 34-hour reset needed when
// the cycle clock is; else the hours left on each (formatted as dispatch's
// Tracking tab formats them), and the duty status when it is one this file knows.
// "Hours not available" when the source is off or not set up, failing, has no
// clock for the driver, or its last good answer is older than MAX_AGE_MS.
//
// THE PAGE NEVER WAITS LONG: a read waits at most WAIT_MS for an answer under
// way, which then lands in the cache for the next build. Answers are kept
// CACHE_MS; after a failure nothing is asked for FAIL_COOLDOWN_MS (the numbers
// GET /api/tracking/hos uses). Log lines hold fixed words and an error's class:
// never a name, a label or a clock.

const MIN_MS = 60 * 1000;
const CACHE_MS = MIN_MS;
const FAIL_COOLDOWN_MS = 3 * MIN_MS;
// A clock runs down while the truck drives: past this, it isn't shown as current.
const MAX_AGE_MS = 5 * MIN_MS;
const WAIT_MS = 2500;
const PAGE_SIZE = 200;
const PAGE_CAP = 10;
const NOT_AVAILABLE_TEXT = "Hours not available";
const NOT_AVAILABLE = Object.freeze({ available: false, text: NOT_AVAILABLE_TEXT });
const DEP_NAMES = Object.freeze(["db", "configured", "listHosClocks", "now", "log", "waitMs"]);

// Matching ranks: the lower wins a driver both reach.
const BY_NAME = 0;
const BY_LINK = 1;
const BY_UNIT = 2;
const BY_OWN_NAME = 3;

const nameKey = (s) => String(s == null ? "" : s).slice(0, 120).trim().toLowerCase().replace(/\s{1,120}/g, " ");
const plainKey = (s) => String(s == null ? "" : s).slice(0, 120).trim().toLowerCase();
const clockOf = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

// The ELD's duty status as plain words, or null for a value this file doesn't know.
const DUTY = Object.freeze([
	[/^(?:d|dr|drive|driving)$/, "Driving"],
	[/^(?:on|on[ _-]?duty)$/, "On duty"],
	[/^(?:off|off[ _-]?duty)$/, "Off duty"],
	[/^(?:sb|sleeper|sleeper[ _-]?berth)$/, "Sleeper berth"],
	[/^(?:pc|personal[ _-]?conveyance)$/, "Personal conveyance"],
	[/^(?:ym|yard[ _-]?move)$/, "Yard move"],
]);
function dutyLabel(raw) {
	const v = String(raw == null ? "" : raw).slice(0, 40).trim().toLowerCase();
	for (const [re, label] of DUTY) if (re.test(v)) return label;
	return null;
}

// client/src/lib/duration.js formatClockMs(): "47m", "3h 33m"; at or below zero "0m".
function clockText(ms) {
	if (ms === null || !Number.isFinite(ms)) return null;
	const m = Math.max(0, Math.round(ms / 60000));
	return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

// The open assignments and vehicle labels GET /api/tracking/hos matches by. A
// table that can't be read matches nothing, as there.
function readLinks(db, log) {
	const byName = new Map();
	const byUnit = new Map();
	const driverByDevice = new Map();
	const deviceByLabel = new Map();
	try {
		const assigned = db.prepare(`SELECT ta.driver_name, t.unit_number, COALESCE(t.routemate_vehicle_id, '') AS rvid
			FROM truck_assignments ta JOIN trucks t ON t.id = ta.truck_id WHERE ta.end_date = ''`).all();
		for (const a of assigned) {
			const name = String(a.driver_name == null ? "" : a.driver_name).trim();
			if (!name) continue;
			byName.set(name.toLowerCase(), name);
			if (a.unit_number) byUnit.set(plainKey(a.unit_number), name);
			if (a.rvid) driverByDevice.set(String(a.rvid), name);
		}
	} catch (e) {
		log.error(`[fleet-track-hos] the truck assignments could not be read (${errorKind(e)})`);
	}
	try {
		for (const v of db.prepare("SELECT routemate_vehicle_id, vehicle_id FROM routemate_vehicles WHERE COALESCE(vehicle_id, '') <> ''").all()) {
			deviceByLabel.set(plainKey(v.vehicle_id), String(v.routemate_vehicle_id));
		}
	} catch (e) {
		log.error(`[fleet-track-hos] the ELD vehicle labels could not be read (${errorKind(e)})`);
	}
	return { byName, byUnit, driverByDevice, deviceByLabel };
}

// Each clock under its driver's key, the stronger match first.
function indexClocks(rows, links) {
	const out = new Map();
	const rank = new Map();
	for (const r of Array.isArray(rows) ? rows : []) {
		if (!r || typeof r !== "object") continue;
		const label = plainKey(r.vehicle_id);
		const own = plainKey(r.driver_name);
		const device = label ? links.deviceByLabel.get(label) : undefined;
		let driver = own ? links.byName.get(own) : undefined;
		let how = BY_NAME;
		if (!driver && device) { driver = links.driverByDevice.get(device); how = BY_LINK; }
		if (!driver && label) { driver = links.byUnit.get(label); how = BY_UNIT; }
		if (!driver) { driver = r.driver_name; how = BY_OWN_NAME; }
		const key = nameKey(driver);
		if (!key) continue;
		if (rank.has(key) && rank.get(key) <= how) continue;
		rank.set(key, how);
		out.set(key, r);
	}
	return out;
}

// One row's hours as the page serves them, from a snapshot (or null).
function hoursView(snap, driverName) {
	const key = nameKey(driverName);
	const c = key && snap && snap.byDriver instanceof Map ? snap.byDriver.get(key) : null;
	if (!c) return NOT_AVAILABLE;
	const drive = clockOf(c.drive_ms);
	const shift = clockOf(c.shift_ms);
	const cycle = clockOf(c.cycle_ms);
	if (drive === null && shift === null && cycle === null) return NOT_AVAILABLE;
	const needsBreak = (drive !== null && drive <= 0) || (shift !== null && shift <= 0);
	const needsReset = cycle !== null && cycle <= 0;
	const left = [["Drive", drive], ["Shift", shift], ["Cycle", cycle]].filter(([, v]) => v !== null).map(([k, v]) => `${k} ${clockText(v)}`).join(" · ");
	const dutyStatus = dutyLabel(c.duty_status);
	return {
		available: true,
		text: needsReset ? "34-hour reset needed" : needsBreak ? "10-hour break needed" : left,
		needsBreak,
		needsReset,
		drive: clockText(drive),
		shift: clockText(shift),
		cycle: clockText(cycle),
		dutyStatus,
		driving: dutyStatus === null ? null : dutyStatus === "Driving",
	};
}

// An error's class (and HTTP status) for a log line: its message can carry the answer's text.
function errorKind(e) {
	const name = e && typeof e.name === "string" && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : "Error";
	return e && Number.isInteger(e.status) && e.status >= 100 && e.status < 600 ? `${name}/${e.status}` : name;
}

function create(deps) {
	const d = deps && typeof deps === "object" ? deps : {};
	for (const k of Object.keys(d)) {
		if (!DEP_NAMES.includes(k)) throw new Error(`fleet-track-hos: ${String(k).slice(0, 40)} is not a dependency of this module`);
	}
	if (!d.db || typeof d.db.prepare !== "function") throw new Error("fleet-track-hos: db is required");
	const configured = d.configured === true && typeof d.listHosClocks === "function";
	const clock = typeof d.now === "function" ? d.now : () => Date.now();
	const log = d.log || console;
	const waitMs = Number.isInteger(d.waitMs) && d.waitMs >= 0 ? d.waitMs : WAIT_MS;

	let snap = null;
	let failedAtMs = 0;
	let failing = false;
	let inflight = null;

	async function fetchAll(atMs) {
		let rows = [];
		for (let page = 0; page < PAGE_CAP; page++) {
			const batch = await d.listHosClocks({ page, elements: PAGE_SIZE });
			const got = batch && Array.isArray(batch.rows) ? batch.rows : [];
			rows = rows.concat(got);
			const total = batch && Number.isFinite(batch.total) ? batch.total : rows.length;
			if (got.length < PAGE_SIZE || rows.length >= total) break;
		}
		return { atMs, byDriver: indexClocks(rows, readLinks(d.db, log)) };
	}

	// Starts a read when one is due; never waits and never throws.
	function prime() {
		if (!configured || inflight) return;
		const nowMs = clock();
		const since = (t) => nowMs - t;
		if (snap && since(snap.atMs) >= 0 && since(snap.atMs) < CACHE_MS) return;
		if (failedAtMs && since(failedAtMs) >= 0 && since(failedAtMs) < FAIL_COOLDOWN_MS) return;
		let p;
		try {
			p = Promise.resolve(fetchAll(nowMs));
		} catch (e) {
			p = Promise.reject(e);
		}
		inflight = p.then((s) => {
			snap = s;
			failedAtMs = 0;
			if (failing) log.log("[fleet-track-hos] the ELD hours are read again");
			failing = false;
		}, (e) => {
			failedAtMs = clock();
			if (!failing) log.warn(`[fleet-track-hos] the ELD hours could not be read (${errorKind(e)}): the page shows "${NOT_AVAILABLE_TEXT}"`);
			failing = true;
		}).finally(() => { inflight = null; });
	}

	// The snapshot to show now, or null: waits at most waitMs for a read under way.
	async function snapshot() {
		if (!configured) return null;
		prime();
		if (inflight) {
			let timer = null;
			await Promise.race([inflight, new Promise((resolve) => {
				timer = setTimeout(resolve, waitMs);
				if (timer && typeof timer.unref === "function") timer.unref();
			})]);
			clearTimeout(timer);
		}
		const age = snap ? clock() - snap.atMs : NaN;
		return age >= 0 && age <= MAX_AGE_MS ? snap : null;
	}

	return { configured, prime, snapshot };
}

module.exports = {
	CACHE_MS,
	FAIL_COOLDOWN_MS,
	MAX_AGE_MS,
	WAIT_MS,
	NOT_AVAILABLE_TEXT,
	DEP_NAMES,
	dutyLabel,
	clockText,
	indexClocks,
	hoursView,
	create,
};
