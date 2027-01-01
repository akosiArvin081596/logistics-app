"use strict";
// TRUCKS WITHOUT A LOAD ON THE ALL-TRUCKS PAGE (lib/customer-track-links.js, its
// "Show trucks without a load" switch). The one rule for which trucks are listed and
// what each one's row holds: its unit, its city and state, how long ago that place
// was seen, in whole hours, and its drivers' names (served only while the names
// switch is on). Never a point, a street, movement, miles, an ETA or a load.
//
// WHICH TRUCKS, at the build's clock: a truck in `trucks` whose status is Active,
// not retired as of today, not a test unit and not linked to an owner-operator;
// with at least one driver whose current truck it is (an open truck_assignments
// row that forDriverAt() resolves to this truck) and whose directory status is
// active; not the truck of a listed load; and with no driver of it busy. A truck
// whose every active driver has an approved day off today is left out (only while
// the availability feature is on), so no absence is published.
//
// BUSY FAILS CLOSED. Busy is read from every Job Tracking row the read kept
// (lib/job-tracking-every-row.js, not the one row per load the digest lists),
// cancelled and soft-deleted rows dropped (server.js excludeDroppedLoads()): a row whose
// status is anything but blank or done (Delivered, Completed, POD Received) makes
// its driver busy, a status nobody knows included, and also the truck its Truck cell
// names, by the haul code's own unit match (truckColRe, truckByUnit). A read with no
// Driver column, no status column, no rows, or a Driver or status column blank on
// every row lists nothing: the page says the list is unavailable.
//
// THE PLACE is the newest clean fix of the truck's device, read as the load rows
// read it, up to MAX_FIX_AGE_MS old; a fix older than the customer page's 3 hours
// must also be at or after the open device link's own start, whoever opened it.
// City and state pass lib/eta-digest.js acceptCell(), the load rows' own rule,
// against every directory and open-assignment name.
//
// rows(ctx) -> { available: false } or { available: true, trucks: [{ unit, location,
//   lastSeenHours, status, drivers }] }, sorted by state, city and unit, at most MAX_ROWS.
// ctx: { jt, readAt, now, truckAt(name), deviceAt(truckId), readFix(device, truckId, atMs),
//   listedTruckIds, personNames }: the digest build's own read, clock and resolvers.
// readsTimeOff: whether a day off is read at all (a timeOff source was given).
// Reads only; log lines hold fixed words.

const D = require("./eta-digest");
const eldPosition = require("./eld-position");
const { everyJobTrackingRow } = require("./job-tracking-every-row");
const { isRetiredOn } = require("./eld-feed-health");
const { availabilityFields } = require("./driver-availability");
const { COMPLETED_STATUS_RE, CANCELLED_STATUS_RE } = require("./expense-window");
const { driverNameOf } = require("./fleet-track-detail");
const { appDay } = require("./app-time");

const HOUR_MS = 60 * 60 * 1000;
// A parked truck's ELD often goes quiet, so its last place counts this long.
const MAX_FIX_AGE_MS = 72 * HOUR_MS;
// Past the customer page's window a fix must also postdate the open link row itself.
const LINK_CHECK_AFTER_MS = eldPosition.PUBLIC_TRACK_MAX_FIX_AGE_MS;
const MAX_ROWS = 200;
const NO_LOAD = "No load";
const LOCATION_NOT_AVAILABLE = "Location not available";
const DRIVER_COL_RE = /^driver$/i;
const STATUS_COL_RE = /^(job[\s._-]?)?status$/i;
const ANY_STATUS_COL_RE = /status/i;
const DEP_NAMES = Object.freeze(["db", "excludeDropped", "timeOff", "normalizeName", "truckColRe", "truckByUnit", "log"]);
const UNAVAILABLE = Object.freeze({ available: false });
// The performance board's test-unit rule (lib/driver-performance.js isTestUnit()), held here so this
// module never loads the board's rules module; scripts/test-fleet-track-idle.js pins the two equal.
const TEST_UNIT_RE = /(^|[^a-z0-9])test([^a-z0-9]|$)/i;
const isTestUnit = (unit) => TEST_UNIT_RE.test(String(unit || ""));

const cellText = (v) => String(v == null ? "" : v).slice(0, 120).trim().replace(/\s{1,120}/g, " ");
const defaultNorm = (s) => String(s == null ? "" : s).trim().toLowerCase().replace(/\s+/g, " ");
const errorKind = (e) => (e && typeof e.name === "string" && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : "Error");

// Done or cancelled: every other non-blank status keeps the driver busy.
function isDoneStatus(status) {
	return COMPLETED_STATUS_RE.test(status) || CANCELLED_STATUS_RE.test(status);
}

function create(deps) {
	const d = deps && typeof deps === "object" ? deps : {};
	for (const k of Object.keys(d)) {
		if (!DEP_NAMES.includes(k)) throw new Error(`fleet-track-idle: ${String(k).slice(0, 40)} is not a dependency of this module`);
	}
	const { db } = d;
	if (!db || typeof db.prepare !== "function") throw new Error("fleet-track-idle: db is required");
	if (typeof d.excludeDropped !== "function") throw new Error("fleet-track-idle: excludeDropped (the dropped-loads filter) is required");
	if (d.timeOff !== null && d.timeOff !== undefined && typeof d.timeOff !== "function") throw new Error("fleet-track-idle: timeOff is a function or null");
	// Required, so a wiring without the Truck-cell rule fails at start rather than listing a busy truck.
	if (Object.prototype.toString.call(d.truckColRe) !== "[object RegExp]" || d.truckColRe.global || d.truckColRe.sticky || typeof d.truckByUnit !== "function") {
		throw new Error("fleet-track-idle: truckColRe and truckByUnit (the haul code's Truck-cell unit match) are required");
	}
	const { truckColRe, truckByUnit } = d;
	const norm = typeof d.normalizeName === "function" ? d.normalizeName : defaultNorm;
	const timeOff = typeof d.timeOff === "function" ? d.timeOff : null;
	const log = d.log || console;
	let unavailableSince = false;

	// One fixed line when the list stops or starts being served: never a value.
	function note(available, why) {
		if (!available && !unavailableSince) log.warn(`[fleet-track-idle] trucks without a load are not listed (${why}): the page says the list is unavailable`);
		else if (available && unavailableSince) log.log("[fleet-track-idle] trucks without a load are listed again");
		unavailableSince = !available;
	}

	// The normalized driver names and the truck ids a Job Tracking row keeps busy, or a reason there are none to trust.
	function busyOf(jt) {
		const headers = (Array.isArray(jt && jt.headers) ? jt.headers : []).map((h) => String(h == null ? "" : h));
		const driverCol = headers.find((h) => DRIVER_COL_RE.test(h.trim()));
		const statusCol = headers.find((h) => STATUS_COL_RE.test(h.trim())) || headers.find((h) => ANY_STATUS_COL_RE.test(h.trim()));
		// The haul code reads the header as written; a padded one counts too, since busy fails closed.
		const truckCol = headers.find((h) => truckColRe.test(h) || truckColRe.test(h.trim()));
		if (!driverCol) return { why: "NO_DRIVER_COLUMN" };
		if (!statusCol) return { why: "NO_STATUS_COLUMN" };
		const rows = d.excludeDropped(everyJobTrackingRow(jt), headers);
		if (!Array.isArray(rows) || !rows.length) return { why: "NO_ROWS" };
		const names = new Set();
		const units = new Set();
		let anyDriver = false;
		let anyStatus = false;
		for (const r of rows) {
			if (!r || typeof r !== "object") continue;
			const status = cellText(r[statusCol]);
			const driver = cellText(r[driverCol]);
			if (status) anyStatus = true;
			if (driver) anyDriver = true;
			if (!status || isDoneStatus(status)) continue;
			const name = norm(driver);
			if (name) names.add(name);
			const unit = truckCol ? String(r[truckCol] == null ? "" : r[truckCol]).trim() : "";
			if (unit) units.add(unit);
		}
		// A column blank on every row tells nothing, as if it were missing: no truck can be judged free.
		if (!anyDriver) return { why: "BLANK_DRIVER_COLUMN" };
		if (!anyStatus) return { why: "BLANK_STATUS_COLUMN" };
		// A unit no truck carries changes nothing.
		const truckIds = new Set();
		for (const unit of units) {
			const t = truckByUnit(unit);
			const id = t ? Number(t.id) : NaN;
			if (Number.isFinite(id)) truckIds.add(id);
		}
		return { names, truckIds };
	}

	// The board's owner-operator rule (lib/driver-performance-routes.js): a driver whose directory
	// row or Driver account belongs to an owner-operator not ended; plus a truck linked to one.
	function ownerOperators() {
		const users = new Set(db.prepare("SELECT user_id FROM owner_operators WHERE status <> 'ended'").all().map((r) => Number(r.user_id)));
		const accounts = new Map();
		for (const r of db.prepare("SELECT id, driver_name FROM users WHERE role = 'Driver'").all()) {
			const key = norm(r.driver_name);
			if (!key) continue;
			if (!accounts.has(key)) accounts.set(key, []);
			accounts.get(key).push(Number(r.id));
		}
		const trucks = new Set(db.prepare(`SELECT t.truck_id FROM owner_operator_trucks t JOIN owner_operators o ON o.id = t.oo_id
			WHERE t.end_week_start = '' AND o.status <> 'ended'`).all().map((r) => Number(r.truck_id)));
		return { users, accounts, trucks };
	}

	function rows(ctx) {
		const c = ctx && typeof ctx === "object" ? ctx : {};
		const now = typeof c.now === "function" ? c.now : () => Date.now();
		const readAt = Number.isFinite(c.readAt) ? c.readAt : now();
		const today = appDay(new Date(readAt));
		let busy;
		let facts;
		try {
			busy = busyOf(c.jt);
			if (!busy.names) {
				note(false, busy.why);
				return UNAVAILABLE;
			}
			facts = {
				trucks: db.prepare("SELECT id, unit_number, status, retired_at FROM trucks ORDER BY id").all(),
				open: db.prepare("SELECT truck_id, driver_name FROM truck_assignments WHERE COALESCE(end_date, '') = '' ORDER BY id").all(),
				directory: db.prepare("SELECT driver_name, status, user_id FROM drivers_directory ORDER BY id").all(),
				oo: ownerOperators(),
				off: timeOff ? timeOff(today) : null,
				linkStart: db.prepare("SELECT assigned_from FROM eld_device_assignments WHERE truck_id = ? AND routemate_vehicle_id = ? AND assigned_until = ''"),
			};
		} catch (e) {
			note(false, `READ_FAILED ${errorKind(e)}`);
			return UNAVAILABLE;
		}

		// The lowest-id directory row per driver, as the board picks it.
		const directory = new Map();
		for (const r of facts.directory) {
			const key = norm(r.driver_name);
			if (key && !directory.has(key)) directory.set(key, r);
		}
		const isOwnerOperator = (key) => {
			const row = directory.get(key);
			const ids = [row ? Number(row.user_id) : 0, ...(facts.oo.accounts.get(key) || [])];
			return ids.some((n) => Number.isFinite(n) && n > 0 && facts.oo.users.has(n));
		};
		const isActiveDriver = (key) => {
			const row = directory.get(key);
			return Boolean(row) && String(row.status == null ? "" : row.status).trim().toLowerCase() === "active";
		};
		const isOffToday = (key) => {
			if (!(facts.off instanceof Map)) return false;
			return availabilityFields(facts.off.get(key) || [], today).driverOffUntil !== null;
		};
		const truckIdOf = (name) => {
			const at = typeof c.truckAt === "function" ? c.truckAt(name) : null;
			const id = at ? Number(at.truck_id) : NaN;
			return Number.isFinite(id) ? id : null;
		};

		// Each truck's drivers: the open rows whose driver is on this truck now, one entry per driver.
		const driversOf = new Map();
		const openNames = [];
		for (const a of facts.open) {
			const name = cellText(a.driver_name);
			const key = norm(name);
			if (!key) continue;
			openNames.push(name);
			const truckId = Number(a.truck_id);
			if (truckIdOf(name) !== truckId) continue;
			if (!driversOf.has(truckId)) driversOf.set(truckId, new Map());
			if (!driversOf.get(truckId).has(key)) driversOf.get(truckId).set(key, name);
		}
		// Busy trucks: a listed load's, every truck a live row's Truck cell names, and every truck a busy driver is on now.
		const busyTrucks = new Set([...(c.listedTruckIds instanceof Set ? c.listedTruckIds : []), ...busy.truckIds].map(Number));
		for (const key of busy.names) {
			const id = truckIdOf(key);
			if (id !== null) busyTrucks.add(id);
		}
		const tokens = D.personTokens([
			...(Array.isArray(c.personNames) ? c.personNames : []),
			...facts.directory.map((r) => r.driver_name),
			...openNames,
		]);

		const picked = [];
		for (const t of facts.trucks) {
			const id = Number(t.id);
			if (String(t.status == null ? "" : t.status).trim() !== "Active") continue;
			if (isRetiredOn(t.retired_at, today) || isTestUnit(t.unit_number) || facts.oo.trucks.has(id)) continue;
			const drivers = [...(driversOf.get(id) || new Map())];
			if (!drivers.length || busyTrucks.has(id)) continue;
			if (drivers.some(([key]) => busy.names.has(key) || isOwnerOperator(key))) continue;
			const active = drivers.filter(([key]) => isActiveDriver(key));
			const working = active.filter(([key]) => !isOffToday(key));
			if (!working.length) continue;
			// Each driver as the directory spells the name (an assignment may spell it otherwise).
			picked.push({ id, unit: t.unit_number, names: working.map(([key]) => cellText(directory.get(key).driver_name)) });
		}

		// Each picked truck's newest fix, read at the clock; the age from a clock read after every fix.
		for (const p of picked) {
			const device = typeof c.deviceAt === "function" ? cellText(c.deviceAt(p.id)) : "";
			let fix = null;
			try {
				fix = device && typeof c.readFix === "function" ? c.readFix(device, p.id, now()) : null;
			} catch (e) {
				log.error(`[fleet-track-idle] a truck's position could not be read (${errorKind(e)})`);
				fix = null;
			}
			p.device = device;
			p.fix = fix && typeof fix === "object" ? fix : null;
		}
		const nowMs = now();

		// An old fix: taken at or after the open link row's start, even when the link time reads unknown.
		const fixAfterOpenLink = (p, atMs, ageMs) => {
			if (ageMs <= LINK_CHECK_AFTER_MS) return true;
			let row;
			try {
				row = facts.linkStart.get(p.id, p.device);
			} catch (e) {
				log.error(`[fleet-track-idle] a device link could not be read (${errorKind(e)})`);
				return false;
			}
			const since = row ? Date.parse(String(row.assigned_from || "")) : NaN;
			return Number.isFinite(since) && atMs >= since;
		};

		const out = picked.map((p) => {
			const atMs = p.fix ? Number(p.fix.atMs) : NaN;
			const ageMs = nowMs - atMs;
			let place = null;
			if (Number.isFinite(atMs) && ageMs >= 0 && ageMs <= MAX_FIX_AGE_MS && fixAfterOpenLink(p, atMs, ageMs)) {
				const r = D.acceptCell("location", { city: p.fix.city, state: p.fix.state }, tokens);
				// The placeholder as a city is no place.
				if (!r.check && r.value !== D.UPDATE_TO_FOLLOW) place = { value: r.value, city: r.value.slice(0, r.value.lastIndexOf(",")).toLowerCase(), state: r.value.slice(-2) };
			}
			const unit = D.acceptCell("unit", p.unit, tokens);
			const drivers = [...new Set(p.names.map(driverNameOf).filter(Boolean))].sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0));
			return {
				unit: unit.check ? D.UPDATE_TO_FOLLOW : unit.value,
				location: place ? place.value : LOCATION_NOT_AVAILABLE,
				lastSeenHours: place ? Math.floor(ageMs / HOUR_MS) : null,
				status: NO_LOAD,
				drivers,
				sort: place ? [0, place.state, place.city] : [1, "", ""],
			};
		});
		const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
		out.sort((a, b) => cmp(a.sort[0], b.sort[0]) || cmp(a.sort[1], b.sort[1]) || cmp(a.sort[2], b.sort[2]) || cmp(a.unit, b.unit));
		note(true);
		return { available: true, trucks: out.slice(0, MAX_ROWS).map(({ sort, ...row }) => row) };
	}

	return { rows, readsTimeOff: timeOff !== null };
}

module.exports = {
	MAX_FIX_AGE_MS,
	LINK_CHECK_AFTER_MS,
	MAX_ROWS,
	NO_LOAD,
	LOCATION_NOT_AVAILABLE,
	DEP_NAMES,
	TEST_UNIT_RE,
	isTestUnit,
	isDoneStatus,
	create,
};
