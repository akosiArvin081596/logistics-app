#!/usr/bin/env node
/**
 * Trucks without a load on C.H. Robinson's all-trucks link: lib/fleet-track-idle.js,
 * run through the ETA digest job's page build (lib/eta-digest-job.js
 * build({ page: true, idle })) over a temp SQLite whose tables are server.js's own,
 * with server.js's liveJobTrackingView, excludeDroppedLoads, normalizeDriverName,
 * driverAvailabilityByName, buildHaulTruckResolver (lib/load-haul.js
 * buildTruckAtResolver() over the seeded truck_assignments), buildEldDeviceResolver,
 * eldDeviceLinkedSinceMs, HAUL_TRUCK_COL_RE and haulTruckByUnitStmt lifted
 * (scripts/lib/server-lift.js). Made up: Job Tracking, trucks, drivers, fixes and
 * the clock.
 *
 *   §1 which trucks: Active, not retired as of today, not a test unit (the
 *      performance board's rule, its whole body pinned equal to the copy), a
 *      driver whose current truck it is and whose directory status is active, no
 *      load of any customer, not a listed load's truck; an older open assignment
 *      lists no second truck; owner-operators' trucks never
 *   §2 busy fails closed: every Job Tracking row (a live row above a cancelled
 *      copy), any status but blank or done, names by normalizeDriverName(), and
 *      the truck a live row's Truck cell names (the haul code's unit match); no
 *      Driver column, no status column, either blank on every row, no rows or a
 *      failed read lists nothing
 *   §3 the place: city and state only, the exact key set; 72 hours; whole hours;
 *      a fix before the device's link, or older than 3 hours and before the open
 *      link row however it was opened, with no open link row, or with one whose
 *      start can't be read, is not used
 *   §4 one acceptance rule (lib/eta-digest.js acceptCell()): the unit and the
 *      location as the load rows check them, name parts from every directory and
 *      open-assignment name
 *   §5 an approved day off: the truck is not listed (only while R11 is on, which
 *      readsTimeOff reports)
 *   §6 two drivers on one truck: both names, in name order
 *   §7 order and the 200-row cap
 *   §8 the email is unchanged; only the page's build carries the trucks
 *
 * Made-up data only. Temp SQLite in memory; no network. Fails on a tree
 * without lib/fleet-track-idle.js or acceptCell().
 * Run: node scripts/test-fleet-track-idle.js
 */
"use strict";

const fs = require("fs");
const path = require("path");
const https = require("https");
const { createRequire } = require("module");

const ROOT = path.join(__dirname, "..");
const SRC = require("./lib/server-source").serverSource();
const Database = require(path.join(ROOT, "node_modules", "better-sqlite3"));
const { closure } = require(path.join(__dirname, "lib", "server-lift.js"));
const Job = require(path.join(ROOT, "lib", "eta-digest-job.js"));
const D = require(path.join(ROOT, "lib", "eta-digest.js"));
const OO = require(path.join(ROOT, "lib", "owner-operator.js"));
const { keepEveryRow } = require(path.join(ROOT, "lib", "job-tracking-every-row.js"));
const serverRequire = createRequire(path.join(ROOT, "server.js"));
const IDLE_FILE = path.join(ROOT, "lib", "fleet-track-idle.js");
const IDLE = fs.existsSync(IDLE_FILE) ? require(IDLE_FILE) : null;

// ------------------------------------------------------------------ checks
let pass = 0;
const failures = [];
function eq(actual, expected, label) {
	const a = JSON.stringify(actual);
	const e = JSON.stringify(expected);
	if (a === e) { pass++; return true; }
	failures.push(`${label}\n      expected ${e}\n      actual   ${a}`);
	return false;
}
function ok(cond, label, detail) {
	if (cond) { pass++; return true; }
	failures.push(`${label}${detail === undefined ? "" : `\n      ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
	return false;
}
const section = (t) => console.log(`\n${t}`);

// ------------------------------------------------------------------ the network
const outbound = { fetch: 0, https: 0 };
globalThis.fetch = () => { outbound.fetch++; throw new Error("network refused in test-fleet-track-idle"); };
const refuseHttps = () => { outbound.https++; throw new Error("network refused in test-fleet-track-idle"); };
https.request = refuseHttps;
https.get = refuseHttps;

// ------------------------------------------------------------------ made-up data
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
// 07:32 CST on Friday 2026-12-04; the business day is 2026-12-04.
const NOW = Date.parse("2026-12-04T13:32:00Z");
const TODAY = "2026-12-04";
const LINKED_FROM = "2026-11-01T00:00:00.000Z";
const HEADERS = ["Load ID", "Status", "Driver", "Email", "Pickup Address", "Drop-off Address", "Drop-off Appointment"];
const CHR_EMAIL = "made-up.agent@chrobinson.com";
const OTHER_EMAIL = "made-up.agent@example-broker.test";
const DENY_NONE = "99911122233";
const IDLE_ROW_KEYS = ["unit", "location", "lastSeenHours", "status", "drivers"];
const NOT_AVAILABLE = "Location not available";
const sheetRow = (loadId, status, driver, over = {}) => ({
	"Load ID": loadId, Status: status, Driver: driver, Email: CHR_EMAIL, "Pickup Address": "100 Test Rd, Pickupton, IA 50010",
	"Drop-off Address": "200 Sample Ave, Dropville, IL 60431", "Drop-off Appointment": "12/04/2026 14:00", ...over,
});

// ------------------------------------------------------------------ server.js, lifted
const createSql = (name) => {
	const a = SRC.indexOf(`CREATE TABLE IF NOT EXISTS ${name} (`);
	if (a < 0) throw new Error(`server.js creates no ${name} table`);
	return SRC.slice(a, SRC.indexOf("`", a));
};
const altersOf = (name) => [...SRC.matchAll(new RegExp(`db\\.exec\\((["\`])(ALTER TABLE ${name} ADD COLUMN [^"\`]+)\\1\\)`, "g"))].map((m) => m[2]);
const TABLES = ["app_settings", "server_state", "audit_trail", "dispatch_notifications", "deleted_loads", "load_coordinates", "routemate_telemetry", "trucks",
	"eld_device_assignments", "drivers_directory", "truck_assignments", "routemate_vehicles", "users", "driver_availability"];
const PROVIDED = ["db", "console", "process", "require"];
const LIFT = closure(SRC, {
	roots: ["liveJobTrackingView", "excludeDroppedLoads", "normalizeDriverName", "driverAvailabilityByName", "buildHaulTruckResolver", "buildEldDeviceResolver",
		"eldDeviceLinkedSinceMs", "resolveGeofencePoints", "logAudit", "HAUL_TRUCK_COL_RE", "haulTruckByUnitStmt"],
	provided: PROVIDED,
	denied: ["app", "server", "io", "getJobTrackingCached", "REPLICA", "getRoute", "etaDigest", "chr", "customerTrackLinks"],
});

function makeDb() {
	const db = new Database(":memory:");
	db.pragma("foreign_keys = OFF");
	for (const t of TABLES) {
		db.exec(createSql(t));
		for (const a of altersOf(t)) {
			try { db.exec(a); } catch { /* a column a later CREATE already has */ }
		}
	}
	db.exec(OO.OO_SCHEMA_SQL);
	return db;
}
function quietLog() {
	const lines = [];
	const push = (...a) => lines.push(a.join(" "));
	return { lines, log: push, info: push, warn: push, error: push };
}
function deepFreeze(o) {
	if (o && typeof o === "object" && !Object.isFrozen(o)) {
		Object.freeze(o);
		for (const v of Object.values(o)) deepFreeze(v);
	}
	return o;
}
const sqliteStamp = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

// ------------------------------------------------------------------ a world
function world() {
	const w = { clock: NOW, sheet: [], every: null, headers: HEADERS.slice(), availability: false, nextFix: 1 };
	w.log = quietLog();
	w.db = makeDb();
	w.H = new Function(...PROVIDED, `${LIFT.text}\nreturn { ${LIFT.names.join(", ")} };`)(w.db, w.log, { env: {} }, serverRequire);
	return w;
}
const deviceOf = (id) => `RM-MADEUP-${id}`;
function addFix(w, device, { ageMin, place, lat = 40.1, lng = -89.2 }) {
	const stampMs = w.clock - ageMin * MIN;
	w.db.prepare(`INSERT INTO routemate_telemetry (routemate_vehicle_id, latitude, longitude, speed, location_date_ms, dropped_reason, source, geocoded_location, fetched_at)
		VALUES (?, ?, ?, 20, ?, '', 'routemate', ?, ?)`).run(device, lat, lng, stampMs, place, sqliteStamp(stampMs + 30 * 1000));
}
// A truck with its device linked (link row opened at `linkFrom` by `linkBy`; none with `linkRow` false) and, given `fix`, one fix.
function truck(w, id, unit, { status = "Active", retired = "", linkFrom = LINKED_FROM, linkBy = "made_up_admin", linkRow = true, fix = { ageMin: 20, place: "Springfield, IL" } } = {}) {
	w.db.prepare("INSERT INTO trucks (id, unit_number, status, retired_at, routemate_vehicle_id) VALUES (?, ?, ?, ?, ?)").run(id, unit, status, retired, deviceOf(id));
	if (linkRow) {
		w.db.prepare("INSERT INTO eld_device_assignments (truck_id, routemate_vehicle_id, assigned_from, assigned_until, assigned_by) VALUES (?, ?, ?, '', ?)")
			.run(id, deviceOf(id), linkFrom, linkBy);
	}
	if (fix) addFix(w, deviceOf(id), fix);
}
function driver(w, name, { status = "active", userId = 0 } = {}) {
	return Number(w.db.prepare("INSERT INTO drivers_directory (driver_name, status, user_id) VALUES (?, ?, ?)").run(name, status, userId).lastInsertRowid);
}
function assign(w, truckId, name, { start = "2026-11-01", end = "" } = {}) {
	w.db.prepare("INSERT INTO truck_assignments (truck_id, driver_name, start_date, end_date) VALUES (?, ?, ?, ?)").run(truckId, name, start, end);
}
// One truck, its one driver (in the directory unless `directory` is false) and its open assignment.
function crew(w, id, unit, name, opts = {}) {
	truck(w, id, unit, opts);
	if (name) {
		if (opts.directory !== false) driver(w, name, { status: opts.driverStatus || "active", userId: opts.userId || 0 });
		assign(w, id, name);
	}
}
function dayOff(w, name, from, to, { status = "approved", cancelled = null } = {}) {
	const dir = w.db.prepare("SELECT id FROM drivers_directory WHERE driver_name = ?").get(name);
	w.db.prepare(`INSERT INTO driver_availability (directory_id, driver_name, kind, from_date, to_date, created_by, created_at, request_status, cancelled_at)
		VALUES (?, ?, 'off_duty', ?, ?, 'made_up_admin', ?, ?, ?)`).run(dir.id, name, from, to, new Date(NOW).toISOString(), status, cancelled);
}

// As server.js wires it: the Truck-cell rule is the haul code's own column pattern and unit lookup.
function idleDeps(w, over = {}) {
	return {
		db: w.db,
		excludeDropped: w.H.excludeDroppedLoads,
		timeOff: w.availability ? w.H.driverAvailabilityByName : null,
		normalizeName: w.H.normalizeDriverName,
		truckColRe: w.H.HAUL_TRUCK_COL_RE,
		truckByUnit: (unit) => w.H.haulTruckByUnitStmt.get(unit),
		log: w.log,
		...over,
	};
}
// Only the dependencies the module lists, so an older module still runs and its gaps show as failures.
function idleSource(w, over = {}) {
	const known = Array.isArray(IDLE.DEP_NAMES) ? IDLE.DEP_NAMES : null;
	return IDLE.create(Object.fromEntries(Object.entries(idleDeps(w, over)).filter(([k]) => !known || known.includes(k))));
}
function makeJob(w, over = {}) {
	return Job.create({
		db: w.db,
		settings: Job.readSettings({}, { replica: false }),
		denyList: DENY_NONE,
		denyExact: [],
		now: () => w.clock,
		getJobTrackingCached: async () => {
			// The shared read: one row per load (the bottom one) as its data, every row kept beside it.
			const read = { headers: w.headers.slice(), data: w.sheet.map((r) => ({ ...r })) };
			if (w.every) keepEveryRow(read, w.every.map((r) => ({ ...r })));
			return deepFreeze(read);
		},
		liveJobTrackingView: w.H.liveJobTrackingView,
		truckResolver: w.H.buildHaulTruckResolver,
		deviceResolver: w.H.buildEldDeviceResolver,
		linkedSinceMs: w.H.eldDeviceLinkedSinceMs,
		stopPointsFor: w.H.resolveGeofencePoints,
		route: async () => null,
		sendMail: async () => { throw new Error("no mail in this runner"); },
		mailbox: () => ({ user: "", pass: "" }),
		notify: () => {},
		logAudit: w.H.logAudit,
		log: w.log,
		...over,
	});
}
// The page's build with the idle trucks; `src` overrides the idle source.
async function idleOf(w, src) {
	const built = await makeJob(w).build(w.clock, { page: true, idle: src || idleSource(w) });
	return built.idle;
}
const unitsOf = (idle) => (idle && idle.available === true ? idle.trucks.map((t) => t.unit) : idle);
const byUnit = (idle, unit) => (idle && idle.trucks ? idle.trucks.find((t) => t.unit === unit) || null : null);

// ------------------------------------------------------------------ §1
async function whichChecks() {
	section("§1 which trucks");
	// The test-unit rule is the performance board's, held in the idle module so it never loads the board's rules.
	const PERF = require(path.join(ROOT, "lib", "driver-performance.js"));
	const boardFn = fs.readFileSync(path.join(ROOT, "lib", "driver-performance.js"), "utf8").match(/function isTestUnit\([^)]*\)\s*\{[\s\S]*?\n\}/);
	const samples = ["LogisX-TEST", "test", "TEST 2", "LX-TEST-9", "my test", "A-101", "Contest-1", "Testing-1", "INV-00-Z", "", null];
	eq(samples.map((u) => IDLE.isTestUnit(u)), samples.map((u) => PERF.isTestUnit(u)), "§1 the test-unit rule answers as the performance board's isTestUnit() does");
	ok(!!boardFn && boardFn[0].includes(`/${IDLE.TEST_UNIT_RE.source}/${IDLE.TEST_UNIT_RE.flags}`), "§1 ...with the same pattern, character for character");
	// The board's whole body against the copy's one line with its pattern written in: a second condition on either side fails here.
	const idleText = fs.readFileSync(IDLE_FILE, "utf8");
	const boardBody = boardFn ? boardFn[0].slice(boardFn[0].indexOf("{") + 1, boardFn[0].lastIndexOf("}")).trim() : null;
	const copyLine = idleText.match(/^const isTestUnit = \(unit\) => (.+);$/m);
	const copyRe = idleText.match(/^const TEST_UNIT_RE = (\/.+\/[a-z]*);$/m);
	const copyAsBody = copyLine && copyRe ? `return ${copyLine[1].replace("TEST_UNIT_RE", () => copyRe[1])};` : null;
	eq(boardBody, copyAsBody, "§1 ...and the board's whole isTestUnit() body is the copy's single line, so an edit on either side fails");
	eq(copyRe && copyRe[1], `/${IDLE.TEST_UNIT_RE.source}/${IDLE.TEST_UNIT_RE.flags}`, "§1 ...the copy's pattern as written is the one the module runs");
	ok(!/require\(\s*["'][^"']*driver-performance/.test(idleText), "§1 ...and the idle module loads nothing of the performance feature");
	const w = world();
	crew(w, 1, "A-101", "Hobart Rawley", { fix: { ageMin: 20, place: "Springfield, IL" } });
	crew(w, 2, "A-102", "Ines Marlow");
	crew(w, 3, "A-103", "Corwin Bastable");
	crew(w, 4, "A-104", "Delphine Ashgrove");
	crew(w, 5, "A-105", "Thaddeus Quill");
	crew(w, 6, "A-106", "Mirela Stoneham", { fix: { ageMin: 50, place: "Mockford, OH" } });
	crew(w, 7, "A-107", "Barnaby Wrexham", { retired: "2026-12-01" });
	crew(w, 8, "A-108", "Perpetua Lindqvist", { retired: "2026-12-31", fix: { ageMin: 10, place: "Fakeston, TX" } });
	crew(w, 9, "LX-TEST-9", "Leocadia Fenn");
	crew(w, 10, "A-110", null);
	// An older open assignment, then the driver's newer one: only the newer truck is his.
	crew(w, 11, "A-111", null);
	crew(w, 12, "A-112", null, { fix: { ageMin: 5, place: "Exampleton, IN" } });
	driver(w, "Osgood Pennyworth");
	assign(w, 11, "Osgood Pennyworth", { start: "2026-10-01" });
	assign(w, 12, "Osgood Pennyworth", { start: "2026-11-15" });
	crew(w, 13, "A-113", "Wilhelmina Tarrant", { status: "Inactive" });
	crew(w, 14, "A-114", "Ambrose Kettering", { status: "Maintenance" });
	w.db.pragma("ignore_check_constraints = ON");
	crew(w, 15, "A-115", "Cressida Holloway", { status: "OOS" });
	w.db.pragma("ignore_check_constraints = OFF");
	crew(w, 16, "A-116", "Fenwick Oduya", { driverStatus: "pending" });
	crew(w, 17, "A-117", "Gisela Brandt", { driverStatus: "inactive" });
	crew(w, 18, "A-118", "Horatio Vance", { directory: false });
	// Owner-operators, by the performance board's rule, and a truck linked to one.
	crew(w, 19, "A-119", "Imogen Treadwell", { userId: 501 });
	crew(w, 20, "A-120", "Jasper Okonkwo");
	w.db.prepare("INSERT INTO users (id, username, password_hash, role, driver_name) VALUES (502, 'made_up_oo_driver', 'x', 'Driver', '  jasper   OKONKWO ')").run();
	crew(w, 21, "A-121", "Katarina Voss");
	crew(w, 22, "A-122", "Lucius Fairbanks", { userId: 504, fix: { ageMin: 90, place: "Sampleton, IA" } });
	crew(w, 23, "A-123", "Magnus Ellery", { fix: { ageMin: 30, place: "Testburg, KS" } });
	const at = new Date(NOW).toISOString();
	w.db.prepare("INSERT INTO owner_operators (id, user_id, status, created_at) VALUES (1, 501, 'active', ?), (2, 502, 'onboarding', ?), (3, 503, 'active', ?), (4, 504, 'ended', ?), (5, 505, 'active', ?)")
		.run(at, at, at, at, at);
	w.db.prepare("INSERT INTO owner_operator_trucks (oo_id, truck_id, start_week_start, created_at) VALUES (3, 21, '2026-11-07', ?)").run(at);
	// A truck whose owner-operator link has ended is the company's again.
	w.db.prepare("INSERT INTO owner_operator_trucks (oo_id, truck_id, start_week_start, end_week_start, created_at) VALUES (5, 23, '2026-10-03', '2026-11-21', ?)").run(at);
	w.sheet = [
		sheetRow("200000001", "In Transit", "Ines Marlow"),
		sheetRow("900000001", "In Transit", "Corwin Bastable", { Email: OTHER_EMAIL }),
		sheetRow("200000002", "At Receiver", "Delphine Ashgrove"),
		sheetRow("200000003", "Dispatched", "Thaddeus Quill"),
		sheetRow("200000004", "Delivered", "Mirela Stoneham"),
		sheetRow("200000005", "Completed", "Mirela Stoneham"),
		sheetRow("200000006", "POD Received", "Hobart Rawley"),
	];
	const idle = await idleOf(w);
	eq(unitsOf(idle), ["A-122", "A-101", "A-112", "A-123", "A-106", "A-108"],
		"§1 listed: a driver with no load or only done loads, a retirement still ahead, the driver's newer truck, an ended owner-operator's, a truck whose link to one ended");
	const listed = new Set(unitsOf(idle) || []);
	eq(["A-102", "A-103", "A-104", "A-105"].filter((u) => listed.has(u)), [], "§1 not listed: a driver on a listed CHR load, on another broker's load, on an At Receiver load, on a Dispatched load");
	eq(["A-107", "LX-TEST-9", "A-110", "A-111"].filter((u) => listed.has(u)), [], "§1 not listed: retired before today, a test unit, no driver, the driver's older open assignment");
	eq(["A-113", "A-114", "A-115"].filter((u) => listed.has(u)), [], "§1 not listed: Inactive, Maintenance or OOS (only Active is)");
	eq(["A-116", "A-117", "A-118"].filter((u) => listed.has(u)), [], "§1 not listed: the driver pending, inactive, or not in the directory (no driver)");
	eq(["A-119", "A-120", "A-121"].filter((u) => listed.has(u)), [], "§1 not listed: an owner-operator by his directory row, by his Driver account (any spelling), or a truck linked to one");
	ok(!/marlow|bastable|ashgrove|quill/i.test(JSON.stringify(idle)), "§1 ...no busy driver's name anywhere in the result");

	// Retired today is retired.
	const t = world();
	crew(t, 1, "A-201", "Hobart Rawley", { retired: TODAY });
	crew(t, 2, "A-202", "Ines Marlow");
	t.sheet = [sheetRow("200000009", "Delivered", "Ines Marlow")];
	eq(unitsOf(await idleOf(t)), ["A-202"], "§1 a truck retired today is not listed");
}

// ------------------------------------------------------------------ §2
async function busyChecks() {
	section("§2 busy fails closed");
	const base = () => {
		const w = world();
		crew(w, 1, "A-301", "Hobart Rawley", { fix: { ageMin: 20, place: "Springfield, IL" } });
		crew(w, 2, "A-302", "Ines Marlow", { fix: { ageMin: 20, place: "Mockford, OH" } });
		return w;
	};
	// The shared read keeps one row per load, the bottom one: a live row above a cancelled copy is missing from it.
	const hidden = base();
	hidden.sheet = [sheetRow("#300000001", "Cancelled", "Ines Marlow"), sheetRow("300000099", "Delivered", "Hobart Rawley")];
	hidden.every = [sheetRow("300000001", "In Transit", "Hobart Rawley"), sheetRow("#300000001", "Cancelled", "Ines Marlow"), sheetRow("300000099", "Delivered", "Hobart Rawley")];
	eq(unitsOf(await idleOf(hidden)), ["A-302"], "§2 a live row above a cancelled copy of its load (missing from the one-row-per-load view): its driver is busy");
	const viewOnly = base();
	viewOnly.sheet = hidden.sheet;
	ok((unitsOf(await idleOf(viewOnly)) || []).includes("A-301"), "§2 (check) judged from the one-row-per-load view alone, that truck would read as free");

	const statusCase = async (status, label, listed) => {
		const w = base();
		w.sheet = [sheetRow("300000002", status, "Hobart Rawley"), sheetRow("300000003", "Delivered", "Ines Marlow")];
		eq(unitsOf(await idleOf(w)), listed ? ["A-301", "A-302"] : ["A-302"], `§2 ${label}`);
	};
	await statusCase("Enroute", "a status nobody knows (\"Enroute\"): busy", false);
	await statusCase("Unassigned", "\"Unassigned\" with a driver still named: busy", false);
	await statusCase("Available", "\"Available\" with a driver named: busy", false);
	await statusCase("Unloading", "Unloading: busy", false);
	await statusCase("  in   transit ", "a status with stray spaces and case: busy", false);
	await statusCase("", "a blank status: not busy", true);
	await statusCase("Delivered", "Delivered: not busy", true);
	await statusCase("completed", "Completed (any case): not busy", true);
	await statusCase("POD Received", "POD Received: not busy", true);
	await statusCase("Cancelled", "Cancelled: not busy", true);

	const deleted = base();
	deleted.sheet = [sheetRow("300000004", "In Transit", "Hobart Rawley"), sheetRow("300000005", "Delivered", "Ines Marlow")];
	deleted.db.prepare("INSERT INTO deleted_loads (load_id, deleted_by) VALUES ('#300000004', 'made_up_admin')").run();
	eq(unitsOf(await idleOf(deleted)), ["A-301", "A-302"], "§2 a soft-deleted load (\"#\" spelling): not busy");

	const spelled = base();
	spelled.sheet = [sheetRow("300000006", "Loading", "  hobart   RAWLEY "), sheetRow("300000007", "Delivered", "Ines Marlow")];
	eq(unitsOf(await idleOf(spelled)), ["A-302"], "§2 the Driver cell in another case and spacing (normalizeDriverName()): busy");
	// The assignment spelled otherwise than the directory and Job Tracking: buildTruckAtResolver() still finds the truck.
	const assigned = () => {
		const w = world();
		crew(w, 1, "A-311", null, { fix: { ageMin: 20, place: "Springfield, IL" } });
		driver(w, "Hobart Rawley");
		assign(w, 1, "  hobart   RAWLEY ");
		crew(w, 2, "A-312", "Ines Marlow", { fix: { ageMin: 20, place: "Mockford, OH" } });
		return w;
	};
	const freeSpelled = assigned();
	freeSpelled.sheet = [sheetRow("300000012", "Delivered", "Hobart Rawley")];
	const freeIdle = await idleOf(freeSpelled);
	eq([unitsOf(freeIdle), (byUnit(freeIdle, "A-311") || {}).drivers], [["A-311", "A-312"], ["Hobart Rawley"]],
		"§2 an assignment in another case and spacing: the truck is the driver's, named as the directory spells him");
	const busySpelled = assigned();
	busySpelled.sheet = [sheetRow("300000013", "In Transit", "Hobart Rawley")];
	eq(unitsOf(await idleOf(busySpelled)), ["A-312"], "§2 ...and his load in Job Tracking makes that truck busy");

	const unavailable = async (label, set) => {
		const w = base();
		w.sheet = [sheetRow("300000008", "Delivered", "Ines Marlow")];
		set(w);
		const idle = await idleOf(w);
		eq(idle, { available: false }, `§2 ${label}: no trucks listed, the list unavailable`);
		return w;
	};
	const renamed = await unavailable("no Driver column (renamed \"Driver Name\")", (w) => {
		w.headers = HEADERS.map((h) => (h === "Driver" ? "Driver Name" : h));
		w.sheet = w.sheet.map(({ Driver, ...r }) => ({ ...r, "Driver Name": Driver }));
	});
	await unavailable("no status column", (w) => {
		w.headers = HEADERS.filter((h) => h !== "Status");
		w.sheet = w.sheet.map(({ Status, ...r }) => r);
	});
	await unavailable("no rows at all", (w) => { w.sheet = []; });
	const lines = renamed.log.lines.filter((l) => l.includes("[fleet-track-idle]"));
	eq(lines, ["[fleet-track-idle] trucks without a load are not listed (NO_DRIVER_COLUMN): the page says the list is unavailable"], "§2 ...one fixed log line, never a value");
	// A column that is there but blank on every kept row is as good as missing.
	const blankDriver = await unavailable("a Driver column blank on every row", (w) => {
		w.sheet = [sheetRow("300000030", "In Transit", ""), sheetRow("300000031", "Delivered", "   ")];
	});
	const blankStatus = await unavailable("a status column blank on every row", (w) => {
		w.sheet = [sheetRow("300000032", "", "Hobart Rawley"), sheetRow("300000033", "  ", "Ines Marlow")];
	});
	eq([blankDriver, blankStatus].map((w) => w.log.lines.filter((l) => l.includes("[fleet-track-idle]"))), [
		["[fleet-track-idle] trucks without a load are not listed (BLANK_DRIVER_COLUMN): the page says the list is unavailable"],
		["[fleet-track-idle] trucks without a load are not listed (BLANK_STATUS_COLUMN): the page says the list is unavailable"],
	], "§2 ...each with its one fixed log line");
	const keptBlank = base();
	keptBlank.sheet = [sheetRow("#300000034", "Cancelled", "Hobart Rawley"), sheetRow("300000035", "In Transit", "")];
	eq(await idleOf(keptBlank), { available: false }, "§2 ...judged on the kept rows: a cancelled row's driver doesn't count");

	// The Truck cell, by the haul code's own column pattern and unit lookup, added to the Driver cell's rule.
	const withTruck = (rows, headers = [...HEADERS, "Truck"]) => {
		const w = base();
		w.headers = headers;
		w.sheet = rows;
		return w;
	};
	const byTruck = withTruck([
		sheetRow("300000040", "In Transit", "Nobody Onfile", { Email: OTHER_EMAIL, Truck: "  a-301 " }),
		sheetRow("300000041", "Delivered", "Ines Marlow", { Truck: "A-302" }),
		sheetRow("300000042", "Loading", "Someone Unlisted", { Truck: "Z-999" }),
	]);
	eq(unitsOf(await idleOf(byTruck)), ["A-302"],
		"§2 a live row whose Driver cell resolves to no truck, its Truck cell naming one (any case and spacing): that truck is busy; a done row's, or a unit no truck carries, changes nothing");
	const both = withTruck([sheetRow("300000043", "In Transit", "Ines Marlow", { Truck: "A-301" })]);
	eq(unitsOf(await idleOf(both)), [], "§2 ...added to the Driver cell's rule, not in place of it: the driver's truck and the Truck cell's both busy");
	const numbered = withTruck([sheetRow("300000044", "Dispatched", "Nobody Onfile", { "Truck #": "A-302" }), sheetRow("300000045", "Delivered", "Hobart Rawley")], [...HEADERS, "Truck #"]);
	eq(unitsOf(await idleOf(numbered)), ["A-301"], "§2 ...under any header the haul code's pattern takes (\"Truck #\")");
	const blankTruck = withTruck([sheetRow("300000046", "In Transit", "Hobart Rawley", { Truck: "" }), sheetRow("300000047", "Delivered", "Ines Marlow", { Truck: "" })]);
	eq(unitsOf(await idleOf(blankTruck)), ["A-302"], "§2 ...a Truck column blank on every row is no Truck-cell rule (the list stays available)");
	const lookupFault = withTruck([sheetRow("300000048", "In Transit", "Nobody Onfile", { Truck: "A-301" }), sheetRow("300000049", "Delivered", "Ines Marlow")]);
	const faultSrc = idleSource(lookupFault, { truckByUnit: () => { throw new Error("made-up lookup fault for A-301"); } });
	eq(await idleOf(lookupFault, faultSrc), { available: false }, "§2 ...the unit lookup failing: unavailable");
	ok(!/A-301|made-up lookup fault/.test(lookupFault.log.lines.join("\n")), "§2 ...the unit and the fault's message in no log line");
	const refusal = (over) => {
		try {
			IDLE.create(idleDeps(base(), over));
			return "made";
		} catch (e) {
			return /truckColRe and truckByUnit/.test(String(e && e.message)) ? "refused" : String(e && e.message);
		}
	};
	eq([refusal({ truckColRe: undefined }), refusal({ truckByUnit: undefined }), refusal({ truckColRe: "^truck$" }), refusal({ truckColRe: /^truck$/gi }), refusal({})],
		["refused", "refused", "refused", "refused", "made"],
		"§2 ...and required: without the haul code's pattern or lookup, or with a pattern that keeps state between tests, the module refuses to start");

	const padded = base();
	padded.headers = HEADERS.map((h) => (h === "Driver" ? " Driver " : h === "Status" ? "Status " : h));
	padded.sheet = [{ ...sheetRow("300000009", "In Transit", ""), " Driver ": "Hobart Rawley", "Status ": "In Transit" }];
	eq(unitsOf(await idleOf(padded)), ["A-302"], "§2 a space-padded Driver or Status header is still read: busy");

	const throwing = base();
	throwing.sheet = [sheetRow("300000010", "Delivered", "Ines Marlow")];
	const failRead = idleSource(throwing, { excludeDropped: () => { throw new Error("made-up read fault for Hobart Rawley"); } });
	eq(await idleOf(throwing, failRead), { available: false }, "§2 the dropped-loads filter failing: unavailable");
	ok(!/hobart|rawley|made-up read fault/i.test(throwing.log.lines.join("\n")), "§2 ...the error's message is in no log line");
	const dbFault = base();
	dbFault.sheet = [sheetRow("300000011", "Delivered", "Ines Marlow")];
	const src = idleSource(dbFault);
	const realPrepare = dbFault.db.prepare.bind(dbFault.db);
	const job = makeJob(dbFault);
	dbFault.db.prepare = (sql) => {
		if (/FROM owner_operators WHERE status/.test(sql)) throw new Error("SQLITE_IOERR: made-up disk fault");
		return realPrepare(sql);
	};
	const faulted = await job.build(NOW, { page: true, idle: src });
	dbFault.db.prepare = realPrepare;
	eq([faulted.idle, faulted.rows.length >= 0], [{ available: false }, true], "§2 a database read failing (the owner-operators): unavailable, the load rows still built");
	const again = await makeJob(dbFault).build(NOW, { page: true, idle: src });
	eq(unitsOf(again.idle), ["A-301", "A-302"], "§2 ...listed again on the next build once the read works");
	eq(dbFault.log.lines.filter((l) => l.includes("[fleet-track-idle]")),
		["[fleet-track-idle] trucks without a load are not listed (READ_FAILED Error): the page says the list is unavailable", "[fleet-track-idle] trucks without a load are listed again"],
		"§2 ...one line when it stops, one when it is back");
}

// ------------------------------------------------------------------ §3
async function placeChecks() {
	section("§3 the place");
	const w = world();
	crew(w, 1, "A-401", "Hobart Rawley", { fix: { ageMin: 20, place: "5mi NW of Sampleton, IA", lat: 41.52, lng: -90.58 } });
	crew(w, 2, "A-402", "Ines Marlow", { fix: { ageMin: 59, place: "Testburg, IA, USA" } });
	crew(w, 3, "A-403", "Corwin Bastable", { fix: { ageMin: 60, place: "Mockford, OH" } });
	crew(w, 4, "A-404", "Delphine Ashgrove", { fix: { ageMin: 3 * 60 + 59, place: "Fakeston, TX" } });
	crew(w, 5, "A-405", "Thaddeus Quill", { fix: { ageMin: 72 * 60, place: "Exampleton, IN" } });
	crew(w, 6, "A-406", "Mirela Stoneham", { fix: { ageMin: 72 * 60 + 1, place: "Staleton, MO" } });
	crew(w, 7, "A-407", "Barnaby Wrexham", { fix: null });
	// A known link time after the fix: the fix was taken on another vehicle.
	crew(w, 8, "A-408", "Perpetua Lindqvist", { linkFrom: new Date(NOW - 60 * MIN).toISOString(), fix: { ageMin: 120, place: "Elsewhere, NE" } });
	// The link opened by the history seed (its time reads unknown): an old fix still needs to be after the row's start...
	crew(w, 9, "A-409", "Leocadia Fenn", { linkBy: "system:seed", linkFrom: new Date(NOW - 2 * HOUR).toISOString(), fix: { ageMin: 5 * 60, place: "Seedville, KS" } });
	// ...one from after it is used...
	crew(w, 10, "A-410", "Osgood Pennyworth", { linkBy: "system:boot", linkFrom: new Date(NOW - 10 * HOUR).toISOString(), fix: { ageMin: 5 * 60, place: "Bootford, KS" } });
	// ...and inside the 3 hours the unknown link time keeps the fix, as the load rows' window does.
	crew(w, 11, "A-411", "Wilhelmina Tarrant", { linkBy: "system:seed", linkFrom: new Date(NOW - 60 * MIN).toISOString(), fix: { ageMin: 2 * 60, place: "Windowton, KS" } });
	// Older than 3 hours with no open link row (the device found through the truck's own link), or one whose start can't be read...
	crew(w, 12, "A-412", "Ambrose Kettering", { linkRow: false, fix: { ageMin: 5 * 60, place: "Nolinkton, KS" } });
	crew(w, 13, "A-413", "Cressida Holloway", { linkFrom: "not a date", fix: { ageMin: 5 * 60, place: "Garbleville, KS" } });
	// ...and the same two within the 3 hours, so the device and its fix are shown to be read.
	crew(w, 14, "A-414", "Fenwick Oduya", { linkRow: false, fix: { ageMin: 2 * 60, place: "Nolinkton, NE" } });
	crew(w, 15, "A-415", "Gisela Brandt", { linkFrom: "not a date", fix: { ageMin: 2 * 60, place: "Garbleville, NE" } });
	w.sheet = [sheetRow("400000001", "Delivered", "Hobart Rawley")];
	const idle = await idleOf(w);
	const row = (u) => byUnit(idle, u) || {};
	eq(idle && idle.trucks && idle.trucks.filter((t) => JSON.stringify(Object.keys(t)) !== JSON.stringify(IDLE_ROW_KEYS)).map((t) => Object.keys(t)), [],
		"§3 every truck: exactly unit, location, lastSeenHours, status and drivers (no point, speed, movement, route, load, link, device or truck id)");
	eq(row("A-401"), { unit: "A-401", location: "Sampleton, IA", lastSeenHours: 0, status: "No load", drivers: ["Hobart Rawley"] },
		"§3 a fix 20 minutes old: the town (RouteMate's distance and bearing dropped), \"under 1 h\" (0), \"No load\"");
	eq([row("A-402").location, row("A-402").lastSeenHours, row("A-403").lastSeenHours, row("A-404").lastSeenHours],
		["Testburg, IA", 0, 1, 3], "§3 the age in whole hours: 59 minutes 0, 60 minutes 1, 3 h 59 min 3 (the country part dropped)");
	eq([row("A-405").location, row("A-405").lastSeenHours], ["Exampleton, IN", 72], "§3 exactly 72 hours: still shown");
	eq([row("A-406").location, row("A-406").lastSeenHours, row("A-407").location, row("A-407").lastSeenHours], [NOT_AVAILABLE, null, NOT_AVAILABLE, null],
		"§3 72 hours and a minute, or no fix: \"Location not available\", no age (the truck is still listed)");
	eq([row("A-408").location, row("A-409").location, row("A-410").location, row("A-411").location],
		[NOT_AVAILABLE, NOT_AVAILABLE, "Bootford, KS", "Windowton, KS"],
		"§3 a fix before a known link time: not used; older than 3 h and before the open link row's start (link time unknown): not used; after it: used; within 3 h: kept");
	eq([row("A-414").location, row("A-415").location], ["Nolinkton, NE", "Garbleville, NE"],
		"§3 (check) no open link row, or a start that can't be read: within 3 h the fix is read and kept");
	eq([[row("A-412").location, row("A-412").lastSeenHours], [row("A-413").location, row("A-413").lastSeenHours]], [[NOT_AVAILABLE, null], [NOT_AVAILABLE, null]],
		"§3 ...older than 3 h: with no open link row, or one whose start can't be read, \"Location not available\" and no age");
	const text = JSON.stringify(idle);
	ok(!/41\.52|-90\.58|latitude|longitude|"lat"|"lng"|speed|moving|stopped|RM-MADEUP|miles|eta/i.test(text), "§3 no coordinate, speed, movement, device, miles or ETA anywhere");
	eq(IDLE && [IDLE.MAX_FIX_AGE_MS, IDLE.LINK_CHECK_AFTER_MS, IDLE.NO_LOAD, IDLE.LOCATION_NOT_AVAILABLE], [72 * HOUR, 3 * HOUR, "No load", NOT_AVAILABLE],
		"§3 the constants: 72 hours, the 3-hour window, the fixed words");

	// The module's own guards, with stub inputs: a fix ahead of the clock, a read that throws.
	const s = world();
	crew(s, 1, "A-421", "Hobart Rawley", { fix: null });
	crew(s, 2, "A-422", "Ines Marlow", { fix: null });
	const resolver = s.H.buildHaulTruckResolver();
	const stub = await idleSource(s).rows({
		jt: { headers: HEADERS, data: [sheetRow("400000002", "Delivered", "Hobart Rawley")] },
		readAt: NOW,
		now: () => NOW,
		truckAt: (name) => resolver.forDriverAt(name, NOW),
		deviceAt: (id) => deviceOf(id),
		readFix: (device) => {
			if (device === deviceOf(2)) throw new Error("made-up fix fault");
			return { lat: 40, lng: -89, atMs: NOW + 5 * MIN, city: "Aheadville", state: "IL" };
		},
		listedTruckIds: new Set(),
		personNames: [],
	});
	eq(stub.trucks && stub.trucks.map((t) => [t.unit, t.location, t.lastSeenHours]), [["A-421", NOT_AVAILABLE, null], ["A-422", NOT_AVAILABLE, null]],
		"§3 a fix stamped ahead of the clock, or a fix read that fails: \"Location not available\", the truck still listed");
	ok(!/made-up fix fault/.test(s.log.lines.join("\n")), "§3 ...the fault's message is in no log line");
}

// ------------------------------------------------------------------ §4
async function acceptChecks() {
	section("§4 one acceptance rule (acceptCell)");
	if (!ok(typeof D.acceptCell === "function", "§4 lib/eta-digest.js exports acceptCell()")) return;
	const tokens = D.personTokens(["Hobart Rawley", "Jack Ferrow"]);
	eq([D.acceptCell("unit", "A-101", tokens), D.acceptCell("unit", "RAWLEY-1", tokens), D.acceptCell("unit", "A#101", tokens), D.acceptCell("unit", "", tokens)],
		[{ value: "A-101" }, { check: "person-shaped check" }, { check: "unit check" }, { check: "no unit value" }],
		"§4 a unit: its rule, then any name part (not only a whole word)");
	eq([
		D.acceptCell("location", { city: "Springfield", state: "IL" }, tokens),
		D.acceptCell("location", { city: "Jacksonville", state: "FL" }, tokens),
		D.acceptCell("location", { city: "Rawley", state: "IL" }, tokens),
		D.acceptCell("location", { city: "Springfield", state: "ZZ" }, tokens),
		D.acceptCell("location", { city: "Springfield", state: "Illinois" }, tokens),
		D.acceptCell("location", { city: "Springfield 2", state: "IL" }, tokens),
		D.acceptCell("location", { city: "", state: "IL" }, tokens),
		D.acceptCell("location", { city: "Springfield", state: "" }, tokens),
	], [
		{ value: "Springfield, IL" }, { value: "Jacksonville, FL" }, { check: "person-shaped check" }, { check: "state check" }, { check: "state check" },
		{ check: "city check" }, { check: "no city value" }, { check: "no state value" },
	], "§4 a location: the city's rule and whole-word name parts (\"Jacksonville\" kept for a driver named Jack), then a known state code");
	eq(D.acceptCell("location", { city: D.UPDATE_TO_FOLLOW, state: "IL" }, tokens), { value: D.UPDATE_TO_FOLLOW }, "§4 a city that reads as the placeholder: the placeholder alone, as the load rows always showed it");
	const src = fs.readFileSync(path.join(ROOT, "lib", "eta-digest.js"), "utf8");
	const buildRow = src.slice(src.indexOf("function buildRow("), src.indexOf("\n}\n", src.indexOf("function buildRow(")));
	ok(/acceptCell\(cell, raw, tokens\)/.test(buildRow) && /accept\("unit", load\.unit\)/.test(buildRow) && /accept\("location", \{ city: fix\.city, state: fix\.state \}\)/.test(buildRow)
		&& !/CITY_RE|UNIT_RE|stateCode\(/.test(buildRow), "§4 the load rows' buildRow() calls the same helper: no copy of the rules in it");

	const w = world();
	// Names off, a unit holding a driver's name part reads "Update to follow", as on a load row.
	crew(w, 1, "RAWLEY-1", "Hobart Rawley", { fix: { ageMin: 20, place: "Springfield, IL" } });
	crew(w, 2, "A#502", "Ines Marlow", { fix: { ageMin: 20, place: "Marlow, OK" } });
	// A city named for a driver who is in the directory only, and one named for an open assignment only.
	crew(w, 3, "A-503", "Corwin Bastable", { fix: { ageMin: 20, place: "Quill, MO" } });
	crew(w, 4, "A-504", "Delphine Ashgrove", { fix: { ageMin: 20, place: "Orchard, NE" } });
	crew(w, 5, "A-505", "Thaddeus Quill");
	crew(w, 6, "A-506", "Wendeline Orchard", { directory: false });
	crew(w, 7, "A-507", "Jack Ferrow", { fix: { ageMin: 20, place: "Jacksonville, FL" } });
	crew(w, 8, "A-508", "Leocadia Fenn", { fix: { ageMin: 20, place: "Update to follow, IL" } });
	w.sheet = [sheetRow("500000001", "In Transit", "Thaddeus Quill")];
	const idle = await idleOf(w);
	const row = (u) => byUnit(idle, u) || {};
	eq([row("A-508").location, row("A-508").lastSeenHours], [NOT_AVAILABLE, null], "§4 an idle truck whose city reads as the placeholder: no place, no age");
	eq(unitsOf(idle).includes("RAWLEY-1") || unitsOf(idle).includes("A#502"), false, "§4 (check) neither odd unit is served as it is");
	const odd = idle.trucks.filter((t) => t.unit === D.UPDATE_TO_FOLLOW).map((t) => t.drivers[0]).sort();
	eq(odd, ["Hobart Rawley", "Ines Marlow"], "§4 a unit holding a name part, or failing the unit rule: \"Update to follow\"");
	eq(idle.trucks.find((t) => t.drivers[0] === "Ines Marlow").location, NOT_AVAILABLE, "§4 a city that is the truck's own driver's name part: not shown");
	eq([row("A-503").location, row("A-504").location, row("A-507").location], [NOT_AVAILABLE, NOT_AVAILABLE, "Jacksonville, FL"],
		"§4 name parts from every directory name and every open assignment's name; a city built on one (\"Jacksonville\") kept");
	ok(!/rawley-1|a#502|quill, mo|orchard, ne/i.test(JSON.stringify(idle)), "§4 ...none of the refused values anywhere in the result");
}

// ------------------------------------------------------------------ §5
async function dayOffChecks() {
	section("§5 an approved day off");
	const build = async (availability) => {
		const w = world();
		w.availability = availability;
		crew(w, 1, "A-601", "Hobart Rawley", { fix: { ageMin: 20, place: "Springfield, IL" } });
		crew(w, 2, "A-602", "Ines Marlow", { fix: { ageMin: 20, place: "Mockford, OH" } });
		crew(w, 3, "A-603", "Corwin Bastable", { fix: { ageMin: 20, place: "Fakeston, TX" } });
		crew(w, 4, "A-604", "Delphine Ashgrove", { fix: { ageMin: 20, place: "Testburg, KS" } });
		crew(w, 5, "A-605", "Thaddeus Quill", { fix: { ageMin: 20, place: "Sampleton, IA" } });
		crew(w, 6, "A-606", "Mirela Stoneham", { fix: { ageMin: 20, place: "Exampleton, IN" } });
		dayOff(w, "Hobart Rawley", "2026-12-03", "2026-12-05");
		dayOff(w, "Ines Marlow", "2026-12-04", "2026-12-04", { status: "requested" });
		dayOff(w, "Corwin Bastable", "2026-12-02", "2026-12-06", { cancelled: "2026-12-01T10:00:00.000Z" });
		dayOff(w, "Delphine Ashgrove", "2026-12-05", "2026-12-07");
		dayOff(w, "Thaddeus Quill", "2026-11-28", "2026-12-03");
		dayOff(w, "Mirela Stoneham", "2026-12-04", "2026-12-04", { status: "declined" });
		w.sheet = [sheetRow("600000001", "Delivered", "Hobart Rawley")];
		return { w, idle: await idleOf(w) };
	};
	const on = await build(true);
	eq(unitsOf(on.idle).slice().sort(), ["A-602", "A-603", "A-604", "A-605", "A-606"],
		"§5 R11 on: a driver off today (approved) is not listed; requested, declined, cancelled, future and past time off are");
	ok(!/hobart|rawley|springfield/i.test(JSON.stringify(on.idle)), "§5 ...nothing of the driver off today: no name, no town");
	const off = await build(false);
	eq(unitsOf(off.idle).slice().sort(), ["A-601", "A-602", "A-603", "A-604", "A-605", "A-606"], "§5 R11 off: time off is not read, every truck listed");
	eq([idleSource(on.w).readsTimeOff, idleSource(off.w).readsTimeOff], [true, false], "§5 the source says whether it reads time off (readsTimeOff), for the Super Admin screen");
}

// ------------------------------------------------------------------ §6
async function twoDriverChecks() {
	section("§6 two drivers on one truck");
	const w = world();
	w.availability = true;
	crew(w, 1, "A-701", "Zebadiah Moss", { fix: { ageMin: 20, place: "Springfield, IL" } });
	driver(w, "Abigail Underhill");
	assign(w, 1, "Abigail Underhill");
	// A truck whose second driver's surname is its town: the town is dropped.
	crew(w, 2, "A-702", "Corwin Bastable", { fix: { ageMin: 20, place: "Tarrant, TX" } });
	driver(w, "Wilhelmina Tarrant");
	assign(w, 2, "Wilhelmina Tarrant");
	// One of two off today: listed, with the one at work only. Both off: not listed.
	crew(w, 3, "A-703", "Ines Marlow", { fix: { ageMin: 20, place: "Mockford, OH" } });
	driver(w, "Delphine Ashgrove");
	assign(w, 3, "Delphine Ashgrove");
	dayOff(w, "Delphine Ashgrove", TODAY, TODAY);
	crew(w, 4, "A-704", "Thaddeus Quill", { fix: { ageMin: 20, place: "Fakeston, TX" } });
	driver(w, "Mirela Stoneham");
	assign(w, 4, "Mirela Stoneham");
	dayOff(w, "Thaddeus Quill", TODAY, TODAY);
	dayOff(w, "Mirela Stoneham", TODAY, TODAY);
	// One of two inactive: the active one alone; one of two on a load: the truck is busy.
	crew(w, 5, "A-705", "Barnaby Wrexham", { fix: { ageMin: 20, place: "Testburg, KS" } });
	driver(w, "Gisela Brandt", { status: "inactive" });
	assign(w, 5, "Gisela Brandt");
	crew(w, 6, "A-706", "Leocadia Fenn", { fix: { ageMin: 20, place: "Sampleton, IA" } });
	driver(w, "Osgood Pennyworth");
	assign(w, 6, "Osgood Pennyworth");
	// A directory name that isn't a person's name: the truck is listed, its name never served (driverNameOf()).
	crew(w, 7, "A-707", "Call 555-0142 after 6", { fix: { ageMin: 20, place: "Exampleton, IN" } });
	w.sheet = [sheetRow("700000001", "Assigned", "Osgood Pennyworth")];
	const idle = await idleOf(w);
	const row = (u) => byUnit(idle, u) || {};
	eq(row("A-701").drivers, ["Abigail Underhill", "Zebadiah Moss"], "§6 both names, in name order");
	eq([row("A-707").drivers, JSON.stringify(idle).includes("555-0142")], [[], false], "§6 a name driverNameOf() refuses: no name in the row, its text nowhere");
	eq(row("A-702").location, NOT_AVAILABLE, "§6 the second driver's name parts are checked too: a town that is one is not shown");
	eq([row("A-703").drivers, byUnit(idle, "A-704")], [["Ines Marlow"], null], "§6 one of two off today: listed with the one at work; both off: not listed");
	eq([row("A-705").drivers, byUnit(idle, "A-706")], [["Barnaby Wrexham"], null], "§6 one of two inactive: the active one alone; one of two on a load: busy");
}

// ------------------------------------------------------------------ §7
async function orderChecks() {
	section("§7 order and the cap");
	const w = world();
	crew(w, 1, "B-3", "Hobart Rawley", { fix: { ageMin: 20, place: "Alton, IL" } });
	crew(w, 2, "B-1", "Ines Marlow", { fix: { ageMin: 20, place: "Zion, IL" } });
	crew(w, 3, "B-2", "Corwin Bastable", { fix: { ageMin: 20, place: "Alton, IL" } });
	crew(w, 4, "A-9", "Delphine Ashgrove", { fix: { ageMin: 20, place: "Boise, ID" } });
	crew(w, 5, "C-1", "Thaddeus Quill", { fix: null });
	crew(w, 6, "A-1", "Mirela Stoneham", { fix: null });
	w.sheet = [sheetRow("800000001", "Delivered", "Hobart Rawley")];
	eq(unitsOf(await idleOf(w)), ["A-9", "B-2", "B-3", "B-1", "A-1", "C-1"], "§7 by state, then city, then unit; no place last, by unit");

	eq(IDLE && IDLE.MAX_ROWS, 200, "§7 at most 200 trucks");
	const big = world();
	for (let i = 1; i <= 205; i++) crew(big, i, `Z-${String(i).padStart(3, "0")}`, `Made Updriver ${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + Math.floor(i / 26))}x`, { fix: { ageMin: 20, place: "Springfield, IL" } });
	big.sheet = [sheetRow("800000002", "Delivered", "Nobody Atall")];
	const many = await idleOf(big);
	eq([many.trucks.length, many.trucks[0].unit, many.trucks[199].unit], [200, "Z-001", "Z-200"], "§7 205 free trucks: the first 200");
}

// ------------------------------------------------------------------ §8
async function emailChecks() {
	section("§8 the email is unchanged; only the page's build carries the trucks");
	const w = world();
	crew(w, 1, "A-901", "Hobart Rawley", { fix: { ageMin: 20, place: "Springfield, IL" } });
	crew(w, 2, "A-902", "Ines Marlow", { fix: { ageMin: 5, place: "Mockford, OH" } });
	w.sheet = [sheetRow("900000101", "In Transit", "Ines Marlow")];
	const job = makeJob(w);
	const plain = await job.build(NOW);
	const page = await job.build(NOW, { page: true });
	const withIdle = await job.build(NOW, { page: true, idle: idleSource(w) });
	const notPage = await job.build(NOW, { idle: idleSource(w) });
	eq([JSON.stringify(withIdle.chr), JSON.stringify(withIdle.internal), JSON.stringify(withIdle.flags)], [JSON.stringify(plain.chr), JSON.stringify(plain.internal), JSON.stringify(plain.flags)],
		"§8 CHR's copy, the internal copy and the flags: byte for byte the same with the trucks built");
	eq(withIdle.rows.map((r) => JSON.stringify(r)), page.rows.map((r) => JSON.stringify(r)), "§8 ...the load rows too");
	eq(["idle" in plain, "idle" in page, "idle" in notPage, unitsOf(withIdle.idle)], [false, false, false, ["A-901"]],
		"§8 only build({ page: true, idle }) carries them; the email's build, the page's build without them, and a non-page build never do");
	ok(!/springfield|hobart|rawley|A-901/i.test(JSON.stringify([withIdle.chr, withIdle.internal])), "§8 ...and neither copy of the email holds an idle truck's unit, town or driver");
	const broken = await job.build(NOW, { page: true, idle: { rows: () => { throw new Error("made-up fault for Hobart Rawley"); } } });
	eq([broken.idle, broken.rows.length], [{ available: false }, 1], "§8 the idle builder failing: the load rows still built, the list unavailable");
	ok(w.log.lines.includes("[eta-digest] the trucks without a load could not be built (Error)") && !/hobart|made-up fault/i.test(w.log.lines.join("\n")),
		"§8 ...one fixed log line with the error's class only");
	ok(Job.DEP_NAMES.length === 21 && !Job.DEP_NAMES.includes("idle"), "§8 the digest job takes no new dependency: the page hands the builder in per build");
}

async function main() {
	if (!ok(IDLE !== null, "lib/fleet-track-idle.js exists (trucks without a load)")) {
		ok(typeof D.acceptCell === "function", "lib/eta-digest.js exports acceptCell()");
		return;
	}
	await whichChecks();
	await busyChecks();
	await placeChecks();
	await acceptChecks();
	await dayOffChecks();
	await twoDriverChecks();
	await orderChecks();
	await emailChecks();
	eq([outbound.fetch, outbound.https], [0, 0], "no request left the process");
}

main().then(() => {
	console.log(`\n${"=".repeat(64)}`);
	if (failures.length) {
		console.log(`FAILURES (${failures.length}):`);
		failures.forEach((f) => console.log(`  ✗ ${f}`));
		console.log(`\n${pass} passed, ${failures.length} failed`);
		process.exit(1);
	}
	console.log(`✓ ${pass} assertions passed`);
	process.exit(0);
}).catch((err) => {
	console.error(err);
	failures.forEach((f) => console.log(`  ✗ ${f}`));
	console.log(`\n${pass} passed, ${failures.length} failed, then stopped`);
	process.exit(1);
});
