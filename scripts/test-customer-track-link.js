#!/usr/bin/env node
/**
 * The customer tracking link: lib/customer-track-links.js and server.js's
 * <customer-track-links-wiring> block. C.H. Robinson's secret link opens
 * /track-fleet, a live copy of the CHR ETA digest's rows. The digest job
 * (lib/eta-digest-job.js) builds them over a temp SQLite whose tables are
 * server.js's own, with server.js's requireRole, refuseCrossOrigin, logAudit,
 * liveJobTrackingView, resolveGeofencePoints and eldDeviceLinkedSinceMs lifted
 * (scripts/lib/server-lift.js). Made up: Job Tracking, the truck and device
 * resolvers, the fixes, the clock and Google Routes (a stub that records). Every
 * request goes to a real Express app on 127.0.0.1.
 *
 *   §1 the token: 43 base64url characters; only its SHA-256 is stored, compared
 *      in constant time; missing, malformed, wrong-length, unknown and revoked
 *      tokens all get one 404; a token in the query string is ignored
 *   §2 regenerate and revoke while the page is cached: the old link refused at
 *      once, the new one served; Super Admin writes, same-origin only
 *   §3 which loads: C.H. Robinson's Assigned group and In Transit only; never
 *      Delivered, Available, At Receiver, cancelled, deleted, another broker's
 *      or a blank Email's; a stop as its town only
 *   §4 what is served: the agreed keys only; no driver, phone, rate, note or
 *      broker contact; no token or hash in an audit row; noindex and no-store
 *   §5 the rows by status, as the digest builds them, with the Job Status;
 *      a fix 31 minutes old keeps its town; late; "Not available", never
 *      "Update to follow"
 *   §6 the rate limit: refusals count, the page's own successful polls don't;
 *      the 61st refusal in 15 minutes from one address is 429, before any token
 *      is read; a second limit counts every request, the 601st in 15 minutes 429
 *   §7 the env kill switch, on unless set off: on with no link, every request
 *      gets the one 404; off, the public answer is that 404, a Super Admin can
 *      still list and revoke but not create; server.js's block
 *   §8 the deny list: none 503; the digest held 503; a Load ID holding it never
 *      listed; a hit anywhere in the answer 503
 *   §9 Google Routes: a leg from the truck reused for 10 minutes, one between
 *      stops for 60; at the day's cap, no call; the day's count outlives a restart
 *  §10 a database fault answers 500
 *  §11 the in-app switch "Show driver names and hours of service": off, no
 *      driver or hours field anywhere; on, the driver and hours columns; the
 *      route is Super Admin and same-origin only, audited, and tells open screens;
 *      changed while a page is being built, the answer follows the switch as it is
 *      now and that build isn't kept; the deny list covers the names
 *  §12 hours of service (lib/fleet-track-hos.js): matched by name, vehicle link
 *      and unit; the break and reset flags at and below zero; "Hours not
 *      available" for no clock, the source off, failing, slow or too old
 *  §13 the click panel (lib/fleet-track-detail.js): moving or stopped, towns,
 *      appointments, on time; the route lines from the same Routes answers
 *  §14 the v1 review's runner gaps (a link revoked during a build, the
 *      connection's own values, a bad token before the deny list) and the
 *      3-hour fix-age window
 *  §15 the R24 email is the same with or without the page's build
 *  §16 a link made before this change still opens the page
 *  §17 the second switch "Show trucks without a load" (lib/fleet-track-idle.js):
 *      off, no idleTrucks key; on, the exact keys in both states of the names
 *      switch, hours as clocks only; the deny-list check covers them; each
 *      switch saved alone, audited in its own words; a build begun before the
 *      switch went on shows no list it didn't look for; the settings answer's
 *      read-only dayOffRuleActive follows the availability flag; no place's age
 *  §18 three cases from the owner's review of this page: an In Transit load
 *      shows its Job Status and where it is headed, never a word that it is at
 *      the receiver; no "(loaded)" miles before pickup; a truck parked for
 *      hours keeps its town (and, reported stopped, the drive left, never a
 *      clock time), with no age and no stale mark anywhere in the answer; no
 *      line from a truck whose point isn't served; the Status is the Job Status
 *      cell the dashboard shows; a truck with no driver never appears
 *  §19 each customer's driver list (lib/customer-track-drivers.js): no list,
 *      every driver; a saved list narrows "Trucks without a load" to its
 *      drivers at the next answer, never the loads; it outlives Regenerate; an
 *      unreadable list lists none; the PUT is Super Admin and same-origin only,
 *      checks its input, is audited and tells open screens; no token or hash in
 *      the settings answer
 *  §20 the Super Admin preview: the active link's exact answer, recording no
 *      use; 401 signed out, 403 for every other role, 404 with no active link or
 *      the switch off; its own rate limit after the role gate; no token or hash
 *
 * Made-up data only (loads 100000001..., trucks 104...). Temp SQLite in memory;
 * no network beyond the loopback listener (fetch and https are refused and
 * counted). Fails on a tree without the module or the block.
 * Run: node scripts/test-customer-track-link.js
 */
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const https = require("https");
const { createRequire } = require("module");

const ROOT = path.join(__dirname, "..");
const SRC = require("./lib/server-source").serverSource();
const Database = require(path.join(ROOT, "node_modules", "better-sqlite3"));
const express = require(path.join(ROOT, "node_modules", "express"));
const RATE_LIMIT = require(path.join(ROOT, "node_modules", "express-rate-limit"));
const { closure } = require(path.join(__dirname, "lib", "server-lift.js"));
const Job = require(path.join(ROOT, "lib", "eta-digest-job.js"));
const D = require(path.join(ROOT, "lib", "eta-digest.js"));
const replicaRules = require(path.join(ROOT, "lib", "replica-rules.js"));
const serverRequire = createRequire(path.join(ROOT, "server.js"));
const { pathToFileURL } = require("url");
const LIB_FILE = path.join(ROOT, "lib", "customer-track-links.js");
const CTL = fs.existsSync(LIB_FILE) ? require(LIB_FILE) : null;
const LIB_SRC = CTL ? fs.readFileSync(LIB_FILE, "utf8") : "";
const optional = (name) => (fs.existsSync(path.join(ROOT, "lib", `${name}.js`)) ? require(path.join(ROOT, "lib", `${name}.js`)) : null);
const HOSLIB = optional("fleet-track-hos");
const DETAIL = optional("fleet-track-detail");
const POLY = optional("polyline");
const IDLE = optional("fleet-track-idle");
const DRIVERLIST = optional("customer-track-drivers");
const OO = require(path.join(ROOT, "lib", "owner-operator.js"));
const eldPosition = require(path.join(ROOT, "lib", "eld-position.js"));
const CLIENT_POLYLINE = path.join(ROOT, "client", "src", "lib", "polyline.js");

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
const realFetch = globalThis.fetch;
const outbound = { fetch: 0, https: 0 };
globalThis.fetch = () => { outbound.fetch++; throw new Error("network refused in test-customer-track-link"); };
const refuseHttps = () => { outbound.https++; throw new Error("network refused in test-customer-track-link"); };
https.request = refuseHttps;
https.get = refuseHttps;

// ------------------------------------------------------------------ made-up data
const MIN = 60 * 1000;
// 07:32 CST on Friday 2026-12-04.
const NOW = Date.parse("2026-12-04T13:32:00Z");
const PUBLIC = "/api/public/fleet-track";
const ADMIN = "/api/admin/customer-track-links";
const PAGE = "/track-fleet";
const NOT_FOUND_TEXT = JSON.stringify({ error: "not_found" });
const UNAVAILABLE_TEXT = JSON.stringify({ error: "unavailable" });
const UTF = D.UPDATE_TO_FOLLOW;
const SETTINGS_PATH = `${ADMIN}/settings`;
const DRIVERS_PATH = `${ADMIN}/drivers`;
const PREVIEW = `${ADMIN}/preview`;
const ROW_KEYS = ["cells", "statusClass", "late", "position", "movement", "onTime", "notes", "origin", "destination",
	"pickupAppointment", "deliveryAppointment", "route", "trackUrl"];
const NA = "Not available";
const NO_TOWN = "Location not available";
// What the page never serves: the email's placeholder, a stale mark, a fix's age, loaded miles, the retired stop words.
const NEVER_ON_PAGE_RE = /Update to follow|\bstale\b|fixAge|lastSeen|\bago\b|\(loaded\)|Dropping off/i;
const ON_ROW_KEYS = [...ROW_KEYS, "driver", "hos"];
const CELL_KEYS = D.COLUMNS.map(([k]) => k);
const ON_COLUMNS = [["load", "Load #"], ["driver", "Driver"], ["location", "Current location"], ["status", "Status"], ["miles", "Miles remaining"], ["eta", "ETA"], ["hos", "Hours of service"]];
const NOT_AVAILABLE = { available: false, text: "Hours not available" };

const CHR_EMAIL = "made-up.agent@chrobinson.com";
const OTHER_EMAIL = "made-up.agent@example-broker.test";
const SA = Object.freeze({ id: 1, username: "made_up_admin", role: "Super Admin" });
const DISP = Object.freeze({ id: 2, username: "made_up_dispatcher", role: "Dispatcher" });
const DRIVER = Object.freeze({ id: 3, username: "made_up_driver", role: "Driver" });
const INVESTOR = Object.freeze({ id: 4, username: "made_up_investor", role: "Investor" });

// Planted in every input: none may reach an answer, a log line or an audit row.
const PHONE = "(555) 555-0199";
const MONEY = "$1,234.56";
const NOTE = "Made-up note: gate code 4455, ask for the night guard";
const CONTACT = "Made-up Agent Contactperson (555) 555-0123";
const NAME_PARTS_RE = /canary|testdriver|madeup|otherdriver|zebulon|quixote|quincy|loadingdriver|ophelia|assigneddriver|percival|dispatcheddriver|rosalind|latedriver|bartholomew|hiddendriver|ulysses|notruckdriver|contactperson|ignatius|idledriver|winifred|parkeddriver|cornelius|yarddriver/gi;
// A made-up deny list that matches nothing here; and one that a unit or a Load ID carries.
const DENY_NONE = "99911122233";
const DENY_HIT = "70001112";
// A made-up value standing for the CHR connection's own code (server.js passes denyExact).
const EXACT = "carriercodex";

// The trucks: driver, unit, fix age in minutes before NOW, RouteMate's place, the fix.
const FLEET = Object.freeze({
	1: ["Canary Testdriver", "104", 5, "5mi NW of Sampleton, IA", 41.52, -90.58],
	2: ["Madeup Otherdriver", "205", 3, "Testburg, IA, USA", 41.61, -93.6],
	3: ["Zebulon Quixote", "306", 2, "Mockford, IA", 42.13, -93.41],
	4: ["Quincy Loadingdriver", "407", 4, "Fakeston, IA", 41.9, -93.05],
	5: ["Ophelia Assigneddriver", "508", 6, "Examplecity, IA", 41.7, -92.5],
	6: ["Percival Dispatcheddriver", "609", 31, "Staleton, IA", 41.8, -92.05],
	7: ["Rosalind Latedriver", "710", 7, "Lateville, IL", 41.55, -89.5],
	8: ["Bartholomew Hiddendriver", "811", 4, "Hiddenville, OK", 35.4, -97.5],
});
const NO_TRUCK = "Ulysses Notruckdriver";
// Each fix's speed in m/s: truck 3 stands still, truck 5's ELD sends none (a world may override one).
const SPEEDS = Object.freeze({ 3: 0, 5: null });
// Truck 2's ELD vehicle, under a label that is not its unit number (the HOS vehicle link).
const LINKED_DEVICE = "RM-LINK-2";
const LINKED_LABEL = "LABEL-TWO";
// Trucks with a driver and no load (seeded with `idleFleet`): driver, unit, fix age in minutes, RouteMate's place.
const IDLE_FLEET = Object.freeze({
	21: ["Ignatius Idledriver", "1021", 30, "Parkville, MO", 39.2, -94.68],
	22: ["Winifred Parkeddriver", "1022", 5 * 60, "3mi E of Restford, KS", 38.9, -97.6],
	23: ["Cornelius Yarddriver", "1023", 80 * 60, "Oldtown, NE", 41.1, -98.2],
});
const deviceOf = (id) => `RM-MADEUP-${id}`;
const truckOfName = (name) => {
	const all = { ...FLEET, ...IDLE_FLEET };
	const id = Object.keys(all).find((k) => all[k][0].toLowerCase() === String(name).trim().toLowerCase());
	return id ? Number(id) : null;
};

const HEADERS = ["Load ID", "Status", "Driver", "Email", "Broker Contact Name", "Driver Phone", "Notes", "Pickup Address", "Pickup Appointment", "Drop-off Address",
	"Drop-off Appointment", "Payment"];
const sheetRow = ([loadId, status, truck, over = {}]) => ({
	"Load ID": loadId, Status: status, Driver: truck ? FLEET[truck][0] : "", Email: CHR_EMAIL, "Broker Contact Name": CONTACT, "Driver Phone": PHONE, Notes: NOTE,
	"Pickup Address": "100 Test Rd, Pickupton, IA 50010", "Pickup Appointment": "12/04/2026 08:00-10:00", "Drop-off Address": "200 Sample Ave, Dropville, IL 60431",
	"Drop-off Appointment": "12/04/2026 14:00", Payment: MONEY, ...over,
});
// Listed: C.H. Robinson's Assigned group (Dispatched, Assigned, Heading to Shipper, At Shipper, Loading) and In Transit.
const LISTED = [
	["100000001", "In Transit", 1],
	["100000002", "Heading to Shipper", 2],
	["100000003", "At Shipper", 3],
	["100000004", "Loading", 4],
	["100000005", "Assigned", 5],
	["100000006", "Dispatched", 6],
	["100000007", "In Transit", 7, { "Drop-off Appointment": "12/04/2026 09:00" }],
	["100000013", "Dispatched", null, { Driver: NO_TRUCK }],
];
// Never listed: Delivered, Available, another broker, a blank Email, cancelled, soft-deleted, At Receiver.
const ABSENT = [
	["100000008", "Delivered", 2],
	["100000009", "Available", null],
	["900000001", "In Transit", 8, { Email: OTHER_EMAIL }],
	["100000011", "In Transit", 8, { Email: "", "Broker Contact Name": "C.H. Robinson made-up desk" }],
	["100000012", "Cancelled", 1],
	["100000014", "In Transit", 8],
	["100000015", "At Receiver", 3],
];
const DELETED = "100000014";
const SHEET = (extra = []) => [...LISTED.slice(0, 4), ...ABSENT, ...LISTED.slice(4), ...extra].map(sheetRow);

// Each load's own shipper and receiver points, so a Routes call names its load.
const POINTS = {};
[...LISTED, ...ABSENT, ["170001112"]].forEach(([loadId], i) => {
	POINTS[loadId] = { origin: { lat: 42 + i / 100, lng: -93.62 }, dest: { lat: 41.5 + i / 100, lng: -88.08 } };
});
const LEG = Object.freeze({ delivery: { durationMin: 255, distanceMiles: 287.4 }, pickup: { durationMin: 95, distanceMiles: 80 }, loaded: { durationMin: 445, distanceMiles: 412 } });
// The recommended route's points, as getRoute() answers them: the two ends and a bend.
const routePoints = (from, to) => [from, { latitude: (from.latitude + to.latitude) / 2, longitude: (from.longitude + to.longitude) / 2 + 0.05 }, to];
const near = (p, q) => Boolean(p) && Math.abs(p.latitude - q.lat) < 1e-6 && Math.abs(p.longitude - q.lng) < 1e-6;
function legCall(from, to) {
	for (const [load, pts] of Object.entries(POINTS)) {
		if (near(from, pts.origin) && near(to, pts.dest)) return { load, leg: "loaded" };
		if (near(to, pts.dest)) return { load, leg: "delivery" };
		if (near(to, pts.origin)) return { load, leg: "pickup" };
	}
	return { load: "", leg: "" };
}
// The legs the rows need with fresh fixes: In Transit the truck to the receiver;
// Heading to Shipper the truck to the shipper and the loaded leg; the rest the loaded leg.
const FIRST_LEGS = ["100000001 delivery", "100000002 loaded", "100000002 pickup", "100000003 loaded", "100000004 loaded", "100000005 loaded",
	"100000006 loaded", "100000007 delivery", "100000013 loaded"].sort();

// ------------------------------------------------------------------ server.js, lifted
const createSql = (name) => {
	const a = SRC.indexOf(`CREATE TABLE IF NOT EXISTS ${name} (`);
	if (a < 0) throw new Error(`server.js creates no ${name} table`);
	return SRC.slice(a, SRC.indexOf("`", a));
};
const altersOf = (name) => [...SRC.matchAll(new RegExp(`db\\.exec\\((["\`])(ALTER TABLE ${name} ADD COLUMN [^"\`]+)\\1\\)`, "g"))].map((m) => m[2]);
const TABLES = ["app_settings", "server_state", "audit_trail", "dispatch_notifications", "deleted_loads", "load_coordinates", "routemate_telemetry", "trucks", "eld_device_assignments",
	"drivers_directory", "truck_assignments", "routemate_vehicles", "users", "driver_availability"];
const PROVIDED = ["db", "console", "process", "require"];
const LIFT = closure(SRC, {
	roots: ["requireRole", "refuseCrossOrigin", "logAudit", "eldDeviceLinkedSinceMs", "resolveGeofencePoints", "liveJobTrackingView", "excludeDroppedLoads",
		"normalizeDriverName", "driverAvailabilityByName", "HAUL_TRUCK_COL_RE", "haulTruckByUnitStmt"],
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
	// The owner-operator tables lib/fleet-track-idle.js reads.
	db.exec(OO.OO_SCHEMA_SQL);
	return db;
}
function quietLog() {
	const lines = [];
	const push = (...a) => lines.push(a.join(" "));
	return { lines, log: push, info: push, warn: push, error: push };
}
function liftInto(db, log) {
	return new Function(...PROVIDED, `${LIFT.text}\nreturn { ${LIFT.names.join(", ")} };`)(db, log, { env: {} }, serverRequire);
}
function deepFreeze(o) {
	if (o && typeof o === "object" && !Object.isFrozen(o)) {
		Object.freeze(o);
		for (const v of Object.values(o)) deepFreeze(v);
	}
	return o;
}
// SQLite's own CURRENT_TIMESTAMP form (UTC), as fetched_at holds the server's receipt time.
const sqliteStamp = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

// The trucks, their devices' links, each load's points, the directory and one fix per device.
function seed(db, { units = {}, fixes = {}, ages = {}, speeds = {} } = {}) {
	const speedOf = (id) => (speeds[id] !== undefined ? speeds[id] : SPEEDS[id] === undefined ? 20 : SPEEDS[id]);
	for (const [id, [name, unit, fleetAge, place, lat, lng]] of Object.entries(FLEET)) {
		const ageMin = ages[id] === undefined ? fleetAge : ages[id];
		db.prepare("INSERT INTO trucks (id, unit_number) VALUES (?, ?)").run(Number(id), units[id] || unit);
		// The open assignment dispatch's hours of service match by.
		db.prepare("INSERT INTO truck_assignments (truck_id, driver_name, start_date, end_date) VALUES (?, ?, '2026-11-01', '')").run(Number(id), name);
		db.prepare("INSERT INTO eld_device_assignments (truck_id, routemate_vehicle_id, assigned_from, assigned_until, assigned_by) VALUES (?, ?, ?, '', 'made_up_admin')")
			.run(Number(id), deviceOf(id), "2026-11-01T00:00:00.000Z");
		db.prepare("INSERT INTO drivers_directory (driver_name, phone) VALUES (?, ?)").run(name, PHONE);
		const [fLat, fLng] = fixes[id] || [lat, lng];
		const stampMs = NOW - ageMin * MIN;
		db.prepare(`INSERT INTO routemate_telemetry (routemate_vehicle_id, latitude, longitude, speed, location_date_ms, dropped_reason, source, geocoded_location, fetched_at)
			VALUES (?, ?, ?, ?, ?, '', 'routemate', ?, ?)`).run(deviceOf(id), fLat, fLng, speedOf(id), stampMs, place, sqliteStamp(stampMs + 30 * 1000));
	}
	db.prepare("UPDATE trucks SET routemate_vehicle_id = ? WHERE id = 2").run(LINKED_DEVICE);
	db.prepare("INSERT INTO routemate_vehicles (routemate_vehicle_id, vehicle_id) VALUES (?, ?)").run(LINKED_DEVICE, LINKED_LABEL);
	db.prepare("INSERT INTO drivers_directory (driver_name, phone) VALUES (?, ?)").run(NO_TRUCK, PHONE);
	for (const [loadId, p] of Object.entries(POINTS)) {
		db.prepare("INSERT INTO load_coordinates (load_id, origin_lat, origin_lng, dest_lat, dest_lng) VALUES (?, ?, ?, ?, ?)").run(loadId, p.origin.lat, p.origin.lng, p.dest.lat, p.dest.lng);
	}
	db.prepare("INSERT INTO deleted_loads (load_id, deleted_by) VALUES (?, 'made_up_admin')").run(DELETED);
}

// The trucks without a load: each with its driver's open assignment, directory row, device link and one fix.
function seedIdle(db, places = {}) {
	for (const [id, [name, unit, ageMin, fleetPlace, lat, lng]] of Object.entries(IDLE_FLEET)) {
		const place = places[id] || fleetPlace;
		db.prepare("INSERT INTO trucks (id, unit_number, routemate_vehicle_id) VALUES (?, ?, ?)").run(Number(id), unit, deviceOf(id));
		db.prepare("INSERT INTO truck_assignments (truck_id, driver_name, start_date, end_date) VALUES (?, ?, '2026-11-01', '')").run(Number(id), name);
		db.prepare("INSERT INTO eld_device_assignments (truck_id, routemate_vehicle_id, assigned_from, assigned_until, assigned_by) VALUES (?, ?, ?, '', 'made_up_admin')")
			.run(Number(id), deviceOf(id), "2026-11-01T00:00:00.000Z");
		db.prepare("INSERT INTO drivers_directory (driver_name, phone) VALUES (?, ?)").run(name, PHONE);
		const stampMs = NOW - ageMin * MIN;
		db.prepare(`INSERT INTO routemate_telemetry (routemate_vehicle_id, latitude, longitude, speed, location_date_ms, dropped_reason, source, geocoded_location, fetched_at)
			VALUES (?, ?, ?, 0, ?, '', 'routemate', ?, ?)`).run(deviceOf(id), lat, lng, stampMs, place, sqliteStamp(stampMs + 30 * 1000));
	}
}

// ------------------------------------------------------------------ a world
const openServers = [];
// Made-up ELD clocks (ms left on each), each reaching its driver another way.
const HR = 60 * MIN;
const CLOCKS = Object.freeze([
	// By name, in the ELD's own spelling: truck 1's driver, driving.
	{ driver_name: "CANARY TESTDRIVER", vehicle_id: "", duty_status: "D", drive_ms: 5 * HR + 30 * MIN, shift_ms: 8 * HR, cycle_ms: 40 * HR },
	// By the vehicle link: a name LogisX doesn't know, under the label of truck 2's linked device...
	{ driver_name: "Eld Stranger", vehicle_id: LINKED_LABEL, duty_status: "ON", drive_ms: 2 * HR, shift_ms: 3 * HR, cycle_ms: 20 * HR },
	// ...which beats a weaker match on truck 2's unit number.
	{ driver_name: "", vehicle_id: "205", duty_status: "OFF", drive_ms: 1 * MIN, shift_ms: 1 * MIN, cycle_ms: 1 * MIN },
	// By unit number: truck 3's.
	{ driver_name: "", vehicle_id: "306", duty_status: "OFF", drive_ms: 11 * HR, shift_ms: 14 * HR, cycle_ms: 70 * HR },
	// The drive clock at zero: a 10-hour break.
	{ driver_name: "Quincy Loadingdriver", vehicle_id: "", duty_status: "SB", drive_ms: 0, shift_ms: 4 * HR, cycle_ms: 30 * HR },
	// The shift clock below zero: a 10-hour break.
	{ driver_name: "Ophelia Assigneddriver", vehicle_id: "", duty_status: "ON", drive_ms: 2 * HR, shift_ms: -5 * MIN, cycle_ms: 30 * HR },
	// The cycle clock at zero, the drive clock below: a 34-hour reset.
	{ driver_name: "Percival Dispatcheddriver", vehicle_id: "", duty_status: "OFF", drive_ms: -1 * MIN, shift_ms: 1 * HR, cycle_ms: 0 },
	// A driver on no listed load: never served.
	{ driver_name: "Bartholomew Hiddendriver", vehicle_id: "811", duty_status: "D", drive_ms: 3 * HR, shift_ms: 4 * HR, cycle_ms: 50 * HR },
]);

// lib/fleet-track-hos.js over a made-up RouteMate: "ok", "fail" (a 500 whose message holds a
// name and a clock, which no log line may repeat) or "hang" (never answers).
function makeHos(w, { configured = true, mode = "ok", waitMs = 200, clocks = CLOCKS } = {}) {
	w.hosMode = mode;
	return HOSLIB.create({
		db: w.db,
		configured,
		now: () => w.clock,
		log: w.log,
		waitMs,
		listHosClocks: async ({ page, elements }) => {
			w.hosCalls++;
			if (w.hosMode === "fail") throw Object.assign(new Error("made-up upstream failure for Canary Testdriver at 5h 30m"), { status: 500 });
			if (w.hosMode === "hang") return new Promise(() => {});
			return { rows: clocks.slice(page * elements, (page + 1) * elements), total: clocks.length };
		},
	});
}

// lib/fleet-track-idle.js as server.js wires it, counting the builds that asked for it. Only the
// dependencies the module lists, so an older module still runs and its gaps show as failures.
function makeIdle(w) {
	const deps = {
		db: w.db,
		excludeDropped: w.H.excludeDroppedLoads,
		timeOff: null,
		normalizeName: w.H.normalizeDriverName,
		truckColRe: w.H.HAUL_TRUCK_COL_RE,
		truckByUnit: (unit) => w.H.haulTruckByUnitStmt.get(unit),
		log: w.log,
	};
	const known = Array.isArray(IDLE.DEP_NAMES) ? IDLE.DEP_NAMES : Object.keys(deps);
	const src = IDLE.create(Object.fromEntries(Object.entries(deps).filter(([k]) => known.includes(k))));
	return { rows: (ctx) => { w.idleCalls++; return src.rows(ctx); }, readsTimeOff: src.readsTimeOff };
}

function world({ denyList = DENY_NONE, denyExact = [EXACT], sheet = SHEET(), units = {}, fixes = {}, ages = {}, speeds = {}, enabled = true, routesPerDay, page = true, hos = {}, idleFleet = false, idlePlaces = {} } = {}) {
	const w = { clock: NOW, sheetReads: 0, sheetGate: null, routeCalls: [], mails: 0, notices: 0, hosCalls: 0, notified: [], hosAsks: [], idleCalls: 0 };
	w.log = quietLog();
	w.db = makeDb();
	w.H = liftInto(w.db, w.log);
	seed(w.db, { units, fixes, ages, speeds });
	if (idleFleet) seedIdle(w.db, idlePlaces);
	w.cache = deepFreeze({ headers: HEADERS.slice(), data: sheet.map((r) => ({ ...r })) });
	w.job = Job.create({
		db: w.db,
		// The digest's own mode stays off: the page builds through build(), which sends nothing.
		settings: Job.readSettings({}, { replica: false }),
		denyList,
		denyExact,
		now: () => w.clock,
		getJobTrackingCached: async () => {
			w.sheetReads++;
			if (w.sheetGate) await w.sheetGate;
			return w.cache;
		},
		liveJobTrackingView: w.H.liveJobTrackingView,
		truckResolver: () => ({ forDriverAt: (name, ms) => (Number.isFinite(ms) && truckOfName(name) ? { truck_id: truckOfName(name), unit: "ignored" } : null) }),
		deviceResolver: () => ({ vehicleForTruckAt: (id) => (FLEET[id] || IDLE_FLEET[id] ? deviceOf(id) : "") }),
		linkedSinceMs: w.H.eldDeviceLinkedSinceMs,
		stopPointsFor: w.H.resolveGeofencePoints,
		route: async (from, to, opts) => {
			const c = legCall(from, to);
			w.routeCalls.push({ ...c, opts });
			if (w.routesDown) return null;
			return LEG[c.leg] ? { routes: [{ durationMin: 999, distanceMiles: 999 }, { ...LEG[c.leg], points: routePoints(from, to) }], recommendedIdx: 1 } : null;
		},
		sendMail: async () => { w.mails++; throw new Error("no mail in this runner"); },
		mailbox: () => ({ user: "", pass: "" }),
		notify: () => { w.notices++; },
		logAudit: w.H.logAudit,
		log: w.log,
	});
	if (page) {
		const deps = {
			db: w.db, enabled, digest: w.job, logAudit: w.H.logAudit, now: () => w.clock, log: w.log,
			...(hos && HOSLIB ? { hos: makeHos(w, hos) } : {}),
			...(IDLE ? { idle: makeIdle(w) } : {}),
			notifyChange: (domain) => w.notified.push(domain),
			...(routesPerDay === undefined ? {} : { routesPerDay }),
		};
		// Only the dependencies the module lists, so an older module still runs and its gaps show as failures.
		const known = Array.isArray(CTL.DEP_NAMES) ? CTL.DEP_NAMES : Object.keys(deps);
		// Called again on the same database, as a restart of the server does.
		w.start = () => { w.page = CTL.create(Object.fromEntries(Object.entries(deps).filter(([k]) => known.includes(k)))); };
		w.start();
	}
	return w;
}

// A real Express app on 127.0.0.1: the session from a test header, server.js's
// JSON body parser, `mountAll` registering through a spy, then an SPA catch-all.
const passThrough = (req, res, next) => next();
async function serve(w, mountAll = (app) => w.page.mount(app, { requireRole: w.H.requireRole, refuseCrossOrigin: w.H.refuseCrossOrigin, publicLimiter: passThrough, answerLimiter: passThrough, previewLimiter: passThrough })) {
	const app = express();
	app.use(express.json());
	app.use((req, res, next) => {
		const u = req.headers["x-test-user"];
		req.session = u ? { user: JSON.parse(u) } : {};
		next();
	});
	w.registered = [];
	const spy = {};
	for (const verb of ["get", "put", "post", "delete", "patch", "use", "all"]) {
		spy[verb] = (p, ...h) => { w.registered.push([verb, p]); return app[verb](p, ...h); };
	}
	mountAll(spy);
	app.get("*", (req, res) => res.status(200).type("html").send("<!doctype html><title>made-up app page</title>"));
	w.app = app;
	w.server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
	openServers.push(w.server);
	w.base = `http://127.0.0.1:${w.server.address().port}`;
	return w;
}
async function closeAll() {
	for (const s of openServers.splice(0)) {
		s.closeAllConnections();
		await new Promise((r) => s.close(() => r()));
	}
}
async function call(w, method, url, { user = null, token, headers = {}, body } = {}) {
	const h = { ...headers };
	if (user) h["x-test-user"] = JSON.stringify(user);
	if (token !== undefined) h["X-Fleet-Track-Token"] = token;
	if (body !== undefined) h["content-type"] = "application/json";
	if (method !== "GET" && !Object.keys(h).some((k) => k.toLowerCase() === "x-requested-with")) h["X-Requested-With"] = "XMLHttpRequest";
	const resp = await realFetch(`${w.base}${url}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
	const text = await resp.text();
	let json = null;
	try { json = JSON.parse(text); } catch { json = null; }
	return {
		status: resp.status, json, text, type: resp.headers.get("content-type") || "",
		cache: resp.headers.get("cache-control") || "", robots: resp.headers.get("x-robots-tag") || "", policy: resp.headers.get("ratelimit-policy") || "",
	};
}
const tokenOf = (r) => String((r && r.json && r.json.path) || "").split("#")[1] || "";
const createLink = (w, over = {}) => call(w, "POST", ADMIN, { user: SA, body: { customer: "chr", ...over } });
const sha256 = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");
const rowOf = (r, load) => ((r && r.json && r.json.rows) || []).find((x) => x.cells && x.cells.load === load) || null;
const audits = (w) => w.db.prepare("SELECT action, entity, entity_id, details FROM audit_trail ORDER BY id").all();
const switchTo = (w, on, user = SA) => call(w, "PUT", SETTINGS_PATH, { user, body: { showDriverAndHours: on } });
// Every object key in an answer, however deep.
function keysDeep(v, out = []) {
	if (Array.isArray(v)) v.forEach((x) => keysDeep(x, out));
	else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { out.push(k); keysDeep(x, out); }
	return out;
}
const EMAIL_RE = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,8}/;
// What no answer may ever hold, in either state of the switch: phones, the rate, notes, the
// broker contact, any email, the protected numbers and the connection's own code, another
// broker's and a delivered load, who made a link, and the digest's internal reasons.
function neverServed(text) {
	const found = [PHONE, "555-0199", "555-0123", MONEY, "1,234", "1234.56", "gate code", "night guard", "Made-up Agent", "Contactperson", DENY_NONE, DENY_HIT, "900000001",
		"100000008", "made_up_admin", "reasons", "dropped", "Routing unavailable", "Stale ELD data", "inbox", "person-shaped", "Payment", "Driver Phone"]
		.filter((s) => text.toLowerCase().includes(s.toLowerCase()));
	if (EMAIL_RE.test(text) || text.toLowerCase().includes(EXACT)) found.push("an email or the connection's code");
	return found;
}
// A route's handlers, in the order Express runs them.
const routeStack = (app, method, p) => {
	const layer = ((app._router && app._router.stack) || []).find((l) => l.route && l.route.path === p && l.route.methods[method]);
	return layer ? layer.route.stack.map((l) => l.handle) : [];
};

// ------------------------------------------------------------------ §1
async function tokenChecks() {
	section("§1 the token");
	const w = await serve(world());
	const made = await createLink(w);
	const token = tokenOf(made);
	ok(made.status === 201 && /^[A-Za-z0-9_-]{43}$/.test(token) && Buffer.from(token, "base64url").length === 32,
		"§1 a new link: 201, its token 43 base64url characters (32 random bytes)", [made.status, token.length]);
	eq(made.json && made.json.path, `${PAGE}#${token}`, "§1 ...in the page's address after the #, which a browser never sends to a server");
	const stored = w.db.prepare("SELECT * FROM customer_track_links").all();
	eq([stored.length, stored[0] && stored[0].token_hash], [1, sha256(token)], "§1 one row, holding the token's SHA-256");
	ok(!JSON.stringify(stored).includes(token) && !w.log.lines.join("\n").includes(token), "§1 ...the token itself is in no row and no log line");
	ok(/crypto\.timingSafeEqual\(/.test(LIB_SRC) && !/token_hash\s*=\s*\?/.test(LIB_SRC), "§1 the lookup compares hashes with crypto.timingSafeEqual, never by an SQL match");
	const good = await call(w, "GET", PUBLIC, { token });
	eq([good.status, Array.isArray(good.json && good.json.rows)], [200, true], "§1 the token in the X-Fleet-Track-Token header: 200 and the rows");

	const unknown = crypto.randomBytes(32).toString("base64url");
	const refusals = [
		["no header", {}],
		["an empty header", { token: "" }],
		["a character outside base64url", { token: `${token.slice(0, 42)}!` }],
		["42 characters", { token: token.slice(0, 42) }],
		["44 characters", { token: `${token}A` }],
		["an unknown well-formed token", { token: unknown }],
		["the token in the query string only", { url: `${PUBLIC}?token=${token}` }],
		["the token as a query parameter named like the header", { url: `${PUBLIC}?X-Fleet-Track-Token=${token}` }],
		["a bad header with the token in the query string", { token: unknown, url: `${PUBLIC}?token=${token}` }],
	];
	const answers = [];
	for (const [label, o] of refusals) answers.push([label, await call(w, "GET", o.url || PUBLIC, o.token === undefined ? {} : { token: o.token })]);
	const revoke = await call(w, "POST", `${ADMIN}/${made.json && made.json.link && made.json.link.id}/revoke`, { user: SA });
	eq(revoke.status, 200, "§1 (check) the link is revoked");
	answers.push(["the revoked token", await call(w, "GET", PUBLIC, { token })]);
	for (const [label, r] of answers) {
		eq([r.status, r.text, /json/.test(r.type), r.cache, r.robots], [404, NOT_FOUND_TEXT, true, "no-store", "noindex, nofollow"], `§1 ${label}: the one 404`);
	}
	eq(w.sheetReads, 1, "§1 ...none of them built the page (only the good request read Job Tracking)");
}

// ------------------------------------------------------------------ §2
async function rotateChecks() {
	section("§2 regenerate and revoke while the page is cached");
	const w = await serve(world());
	const first = await createLink(w);
	const a = tokenOf(first);
	const pageA = await call(w, "GET", PUBLIC, { token: a });
	eq([pageA.status, w.sheetReads], [200, 1], "§2 the first request builds the page");
	w.clock = NOW + 10 * 1000;
	const again = await createLink(w);
	eq([again.status, again.json && again.json.code, w.db.prepare("SELECT COUNT(*) AS n FROM customer_track_links").get().n], [409, "LINK_EXISTS", 1],
		"§2 a plain create while a link is active: 409, nothing replaced");
	const regen = await createLink(w, { regenerate: true });
	const b = tokenOf(regen);
	eq([regen.status, regen.json && regen.json.regenerated, b.length, b !== a], [201, true, 43, true], "§2 regenerate: 201, a new token");
	w.clock = NOW + 20 * 1000;
	const oldAns = await call(w, "GET", PUBLIC, { token: a });
	const newAns = await call(w, "GET", PUBLIC, { token: b });
	eq([oldAns.status, oldAns.text], [404, NOT_FOUND_TEXT], "§2 ...the old token: refused at once, inside the page's 60-second cache");
	eq([newAns.status, newAns.text === pageA.text, w.sheetReads], [200, true, 1], "§2 ...the new token: the cached page, with no rebuild");
	const list = await call(w, "GET", ADMIN, { user: SA });
	eq(list.json && list.json.links && list.json.links.map((l) => [l.id, l.active]), [[regen.json.link.id, true], [first.json.link.id, false]],
		"§2 the list: the new link active, the old one revoked (newest first)");
	ok(list.json && list.json.active && list.json.active.id === regen.json.link.id && !JSON.stringify(list.json).includes(sha256(b)) && !JSON.stringify(list.json).includes(b),
		"§2 ...never a token or a hash in it");
	const rev = await call(w, "POST", `${ADMIN}/${regen.json.link.id}/revoke`, { user: SA });
	eq([rev.status, rev.json && rev.json.link && rev.json.link.active], [200, false], "§2 revoke: 200");
	eq((await call(w, "GET", PUBLIC, { token: b })).text, NOT_FOUND_TEXT, "§2 ...the new token is refused at once too");
	const twice = await call(w, "POST", `${ADMIN}/${regen.json.link.id}/revoke`, { user: SA });
	const nobody = await call(w, "POST", `${ADMIN}/999/revoke`, { user: SA });
	const junk = await call(w, "POST", `${ADMIN}/1e3/revoke`, { user: SA });
	eq([twice.status, twice.json && twice.json.code, nobody.status, nobody.json && nobody.json.code, junk.status], [409, "ALREADY_REVOKED", 404, "LINK_NOT_FOUND", 404],
		"§2 revoking twice: 409; an unknown or malformed id: 404");
	eq(audits(w).map((r) => [r.action, r.entity, r.entity_id]), [
		["customer_track_link_create", "customer_track_link", String(first.json.link.id)],
		["customer_track_link_regenerate", "customer_track_link", String(regen.json.link.id)],
		["customer_track_link_revoke", "customer_track_link", String(regen.json.link.id)],
	], "§2 each write is audited: create, regenerate, revoke");
	eq(w.notified, ["customer-track-links", "customer-track-links", "customer-track-links"],
		"§2 ...and each tells open Super Admin screens (the links page, the dashboard's shortcut); the refused ones don't");
	const before = w.db.prepare("SELECT COUNT(*) AS n FROM customer_track_links").get().n;
	const cross = await createLink(w, { regenerate: true });
	ok(cross.status === 201, "§2 (check) a same-origin create still works", cross.status);
	const crossSite = await call(w, "POST", ADMIN, { user: SA, body: { customer: "chr" }, headers: { "sec-fetch-site": "cross-site" } });
	const crossRevoke = await call(w, "POST", `${ADMIN}/${cross.json.link.id}/revoke`, { user: SA, headers: { "sec-fetch-site": "cross-site" } });
	const noXrw = await call(w, "POST", `${ADMIN}/${cross.json.link.id}/revoke`, { user: SA, headers: { "X-Requested-With": "" } });
	eq([crossSite.status, crossSite.json && crossSite.json.code, crossRevoke.status, noXrw.status], [403, "CROSS_SITE_REFUSED", 403, 403],
		"§2 a cross-site create or revoke: 403 (server.js's refuseCrossOrigin); without X-Requested-With: 403");
	const byRole = [];
	for (const u of [DISP, DRIVER, INVESTOR, null]) {
		byRole.push((await call(w, "POST", ADMIN, { user: u, body: { customer: "chr", regenerate: true } })).status);
		byRole.push((await call(w, "POST", `${ADMIN}/${cross.json.link.id}/revoke`, { user: u })).status);
	}
	eq(byRole, [403, 403, 403, 403, 403, 403, 401, 401], "§2 a Dispatcher, Driver or Investor: 403; signed out: 401");
	eq([w.db.prepare("SELECT COUNT(*) AS n FROM customer_track_links").get().n, w.db.prepare("SELECT COUNT(*) AS n FROM customer_track_links WHERE revoked_at = ''").get().n],
		[before + 1, 1], "§2 ...none of the refused requests wrote a link");
	const other = await call(w, "POST", ADMIN, { user: SA, body: { customer: "made-up-broker", regenerate: true } });
	eq([other.status, other.json && other.json.code], [400, "UNKNOWN_CUSTOMER"], "§2 a customer other than C.H. Robinson: 400");
}

// ------------------------------------------------------------------ §3
async function scopeChecks() {
	section("§3 which loads");
	const w = await serve(world());
	const token = tokenOf(await createLink(w));
	const r = await call(w, "GET", PUBLIC, { token });
	eq((r.json && r.json.rows || []).map((x) => x.cells.load).sort(), LISTED.map(([id]) => id).sort(),
		"§3 C.H. Robinson's Dispatched, Assigned, Heading to Shipper, At Shipper, Loading and In Transit loads, one row each");
	const absentIds = ABSENT.map(([id]) => id);
	eq(absentIds.filter((id) => r.text.includes(id)), [], "§3 Delivered, Available, another broker's, a blank Email's, cancelled, deleted and At Receiver: no ID anywhere in the answer");
	ok(!/hiddenville/i.test(r.text), "§3 ...nor their truck's town");
	ok(!/test rd|sample ave|50010|60431/i.test(r.text) && /Pickupton, IA/.test(r.text), "§3 a stop shows as its town (\"Pickupton, IA\"): never its street or zip");
	const inputs = JSON.stringify([SHEET(), w.db.prepare("SELECT geocoded_location FROM routemate_telemetry").all()]);
	ok(absentIds.every((id) => inputs.includes(id)) && /Hiddenville/.test(inputs), "§3 (check) the inputs hold them, so the test has teeth");
}

// ------------------------------------------------------------------ §4
async function showChecks() {
	section("§4 what is served");
	const w = await serve(world());
	const made = await createLink(w);
	const token = tokenOf(made);
	await call(w, "POST", `${ADMIN}/${made.json.link.id}/revoke`, { user: SA });
	const token2 = tokenOf(await createLink(w));
	const r = await call(w, "GET", PUBLIC, { token: token2 });
	eq(r.json && Object.keys(r.json), ["updatedAt", "refreshSeconds", "note", "columns", "rows"], "§4 the answer's keys, and nothing else");
	eq(r.json && [r.json.updatedAt, r.json.refreshSeconds, r.json.note], ["2026-12-04T13:32:00Z", 60, "ETAs don't include required breaks."],
		"§4 the build time, the refresh, the one note");
	eq(r.json && r.json.columns, D.COLUMNS.map(([k, label]) => [k, label]), "§4 the digest's own columns, in order");
	const rows = (r.json && r.json.rows) || [];
	eq(rows.filter((x) => JSON.stringify(Object.keys(x)) !== JSON.stringify(ROW_KEYS)).map((x) => Object.keys(x)), [],
		"§4 every row: exactly the table's cells, the late mark, the fix's position, the panel's values and the tracker link (no fix age, no stale mark)");
	eq(rows.filter((x) => JSON.stringify(Object.keys(x.cells)) !== JSON.stringify(CELL_KEYS) || !Object.values(x.cells).every((v) => typeof v === "string")).length, 0,
		"§4 ...its cells the seven columns, every one a string");
	const out = [r.text, ...w.log.lines, JSON.stringify(w.db.prepare("SELECT * FROM audit_trail").all())].join("\n");
	eq((out.match(NAME_PARTS_RE) || []).map((s) => s.toLowerCase()), [], "§4 no driver or contact name part in the answer, a log line or an audit row");
	eq(neverServed(r.text), [], "§4 ...nor the planted phones, rate, note, broker contact, any email address, an absent load, an actor or a reason");
	const inputs = JSON.stringify([SHEET(), w.db.prepare("SELECT driver_name FROM drivers_directory").all()]);
	ok(new RegExp(NAME_PARTS_RE.source, "i").test(inputs) && inputs.includes(PHONE) && inputs.includes(MONEY) && inputs.includes(NOTE) && inputs.includes(CONTACT),
		"§4 (check) the inputs hold all of them, so the test has teeth");
	const auditText = JSON.stringify(w.db.prepare("SELECT * FROM audit_trail").all());
	eq([token, token2, sha256(token), sha256(token2)].filter((s) => auditText.includes(s)).length, 0, "§4 the audit rows hold no token and no hash");
	eq([r.cache, r.robots], ["no-store", "noindex, nofollow"], "§4 the answer: no-store, noindex");
	const pageHtml = await call(w, "GET", PAGE);
	eq([pageHtml.status, /html/.test(pageHtml.type), pageHtml.robots], [200, true, "noindex, nofollow"], "§4 GET /track-fleet: the app page, sent with noindex, nofollow");
	const other = await call(w, "GET", "/track/100000001");
	eq(other.robots, "", "§4 (check) the header is the fleet page's alone: another page is untouched");
}

// ------------------------------------------------------------------ §5
async function rowChecks() {
	section("§5 the rows");
	const w = await serve(world());
	const token = tokenOf(await createLink(w));
	const r = await call(w, "GET", PUBLIC, { token });
	const rows = (r.json && r.json.rows) || [];
	eq(rows.map((x) => [x.cells.load, x.statusClass, x.cells.status]), [
		["100000001", "in_transit", "In Transit"],
		["100000007", "in_transit", "In Transit"],
		["100000002", "pre_pickup", "Heading to Shipper"],
		["100000003", "at_pickup", "At Shipper"],
		["100000004", "at_pickup", "Loading"],
		["100000005", "not_started", "Assigned"],
		["100000006", "not_started", "Dispatched"],
		["100000013", "not_started", "Dispatched"],
	], "§5 In Transit first, then the Assigned group, each by load number, with the digest's class and the Job Status as the dashboard writes it");
	const { route: firstRoute, ...first } = rowOf(r, "100000001") || {};
	eq(first, {
		cells: { load: "100000001", unit: "104", status: "In Transit", location: "Sampleton, IA", miles: "287", eta: "Today, 11:47 AM CST", notes: "" },
		statusClass: "in_transit", late: false, position: { lat: 41.52, lng: -90.58 },
		movement: "moving", onTime: true, notes: "", origin: "Pickupton, IA", destination: "Dropville, IL",
		pickupAppointment: "Dec 4, 8:00 AM CST - 10:00 AM CST", deliveryAppointment: "Dec 4, 2:00 PM CST", trackUrl: "/track/100000001",
	}, "§5 In Transit: the town of its fix, miles and ETA from the routed leg, its fix's coordinates, the panel's values, the load's own tracker");
	eq((firstRoute || []).map((l) => l.leg), ["to_receiver"], "§5 ...and the truck's line to the receiver");
	const late = rowOf(r, "100000007") || {};
	eq([late.late, late.cells && late.cells.notes, late.cells && late.cells.eta], [true, "Behind appointment", "Today, 11:47 AM CST"], "§5 an ETA after the appointment: late (the page shows it red)");
	const pre = rowOf(r, "100000002") || {};
	eq(pre.cells, { load: "100000002", unit: "205", status: "Heading to Shipper", location: "Testburg, IA", miles: "After pickup", eta: "Pickup ETA Today, 9:07 AM CST; delivery ETA: After pickup", notes: "" },
		"§5 Heading to Shipper: the pickup ETA from the truck, miles after pickup");
	eq([rowOf(r, "100000003"), rowOf(r, "100000004"), rowOf(r, "100000005")].map((x) => x && [x.cells.location, x.cells.eta, x.cells.miles, x.position]), [
		["Mockford, IA", "7h 25m drive after loading", "After pickup", { lat: 42.13, lng: -93.41 }],
		["Fakeston, IA", "7h 25m drive after loading", "After pickup", { lat: 41.9, lng: -93.05 }],
		["Examplecity, IA", "Pickup ETA to follow", "After pickup", { lat: 41.7, lng: -92.5 }],
	], "§5 At Shipper, Loading and Assigned show their truck's town and position too (as the digest does), miles after pickup");
	const older = rowOf(r, "100000006") || {};
	eq([older.position, older.cells && older.cells.location, older.cells && older.cells.eta, older.cells && older.cells.miles, older.movement],
		[{ lat: 41.8, lng: -92.05 }, "Staleton, IA", "Pickup ETA to follow", "After pickup", null],
		"§5 a fix 31 minutes old: its town and position all the same (no stale mark, no age); a moving fix that old says neither moving nor stopped");
	const none = rowOf(r, "100000013") || {};
	eq([none.position, none.movement, none.cells && none.cells.unit, none.cells && none.cells.location], [null, null, NA, NO_TOWN],
		"§5 no truck: no position; the unit \"Not available\", the town \"Location not available\"");
	eq(rows.filter((x) => x.position && !["100000001", "100000007", "100000002", "100000003", "100000004", "100000005", "100000006"].includes(x.cells.load)).length, 0,
		"§5 a position only for a truck whose fix is inside the 3 hours");
	ok(!NEVER_ON_PAGE_RE.test(r.text), "§5 the answer never holds \"Update to follow\", a stale mark, a fix's age, \"(loaded)\" or \"Dropping off\"", (r.text.match(NEVER_ON_PAGE_RE) || [])[0]);
	eq(rows.map((x) => x.trackUrl), rows.map((x) => `/track/${x.cells.load}`), "§5 every row links to the load's own tracker");
	eq(CTL.POSITION_CLASSES.slice().sort(), ["at_pickup", "in_transit", "not_started", "pre_pickup"], "§5 the statuses that show a position: one named constant, every listed class today");
	const digest = await w.job.build(NOW);
	const assigned = digest.rows.find((x) => x.loadNumber === "100000005");
	const narrowed = CTL.pageRow(assigned, ["in_transit"]);
	eq([narrowed.cells.location, narrowed.position, narrowed.movement, narrowed.cells.eta], [NO_TOWN, null, null, "Pickup ETA to follow"],
		"§5 narrowed to In Transit, an Assigned row shows no town, position or movement");
	eq(CTL.pageRow({ statusClass: "in_transit", cells: { load: "100000099" } }).cells, { load: "100000099", unit: NA, status: NA, location: NO_TOWN, miles: NA, eta: NA, notes: "" },
		"§5 a row missing its cells: \"Not available\" (the town \"Location not available\"), never the email's \"Update to follow\"");
}

// ------------------------------------------------------------------ server.js's block
const BLOCK_START = "// <customer-track-links-wiring>";
const BLOCK_END = "// </customer-track-links-wiring>";
const BLOCK = SRC.split(BLOCK_START).length === 2 && SRC.split(BLOCK_END).length === 2 && SRC.indexOf(BLOCK_END) > SRC.indexOf(BLOCK_START)
	? SRC.slice(SRC.indexOf(BLOCK_START), SRC.indexOf(BLOCK_END) + BLOCK_END.length) : null;

// server.js's block run as written: the digest job is this runner's, every other name server.js's own.
async function blockWorld({ env = {}, routemateOn = false, availabilityOn = false, idleFleet = false } = {}) {
	const w = world({ page: false, idleFleet });
	w.seen = {};
	const real = serverRequire("./lib/customer-track-links");
	const spied = { ...real, create: (deps) => { w.seen.deps = deps; return real.create(deps); } };
	const realIdle = IDLE ? serverRequire("./lib/fleet-track-idle") : null;
	const spiedIdle = realIdle && { ...realIdle, create: (deps) => { w.seen.idleDeps = deps; w.seen.idleMade = realIdle.create(deps); return w.seen.idleMade; } };
	const scope = {
		require: (p) => (p === "./lib/customer-track-links" ? spied : p === "./lib/fleet-track-idle" && spiedIdle ? spiedIdle : serverRequire(p)),
		db: w.db,
		process: { env: { ...env } },
		console: w.log,
		etaDigest: w.job,
		logAudit: w.H.logAudit,
		requireRole: w.H.requireRole,
		refuseCrossOrigin: w.H.refuseCrossOrigin,
		rateLimit: RATE_LIMIT,
		notifyChange: (domain) => w.notified.push(domain),
		ROUTEMATE_ENABLED: routemateOn,
		ROUTEMATE_API_KEY: routemateOn ? "made-up-key" : "",
		routemateCreds: () => ({ apiKey: "made-up-key", baseUrl: "http://127.0.0.1:9" }),
		routemate: {
			listHosClocks: async (creds, paging) => {
				w.hosAsks.push([creds, paging]);
				return { rows: CLOCKS.slice(paging.page * paging.elements, (paging.page + 1) * paging.elements), total: CLOCKS.length };
			},
		},
		// The names the trucks-without-a-load source is wired from: server.js's own, lifted.
		excludeDroppedLoads: w.H.excludeDroppedLoads,
		DRIVER_AVAILABILITY_ENABLED: availabilityOn,
		driverAvailabilityByName: w.H.driverAvailabilityByName,
		normalizeDriverName: w.H.normalizeDriverName,
		HAUL_TRUCK_COL_RE: w.H.HAUL_TRUCK_COL_RE,
		haulTruckByUnitStmt: w.H.haulTruckByUnitStmt,
		// The preview limiter's key for a request with no session, as server.js imports it.
		ipKeyGenerator: RATE_LIMIT.ipKeyGenerator,
	};
	w.scope = scope;
	await serve(w, (app) => {
		const names = [...Object.keys(scope), "app"];
		w.out = new Function(...names, `${BLOCK}\nreturn { customerTrackLinks };`)(...Object.values(scope), app);
	});
	return w;
}

// ------------------------------------------------------------------ §6
async function limitChecks() {
	section("§6 the rate limit");
	if (!ok(BLOCK !== null, "§6 server.js has one <customer-track-links-wiring> block")) return;
	const w = await blockWorld();
	const token = tokenOf(await createLink(w));
	const stack = routeStack(w.app, "get", PUBLIC);
	ok(stack.length === 3 && stack.slice(0, 2).every((h) => typeof h.resetKey === "function") && stack[2].name === "customerFleetTrack", "§6 the public route: both rate limiters first, then the answer", stack.map((h) => h.name));
	const polls = [];
	for (let i = 0; i < 70; i++) polls.push((await call(w, "GET", PUBLIC, { token })).status);
	eq([...new Set(polls)], [200], "§6 an open page's own polls: 70 in a row are all answered (a successful answer doesn't count)");
	const statuses = [];
	for (let i = 0; i < 60; i++) statuses.push((await call(w, "GET", PUBLIC, { token: "not-a-token" })).status);
	// Past the reuse windows, so a good token that got through would rebuild the page and record its use.
	w.clock = NOW + 6 * MIN;
	const readsBefore = w.sheetReads;
	const usedBefore = w.db.prepare("SELECT last_used_at FROM customer_track_links").get().last_used_at;
	const limited = await call(w, "GET", PUBLIC, { token: "not-a-token" });
	const limitedGood = await call(w, "GET", PUBLIC, { token });
	eq([statuses.every((s) => s === 404), limited.status, limited.text, limitedGood.status, limitedGood.text], [true, 429, JSON.stringify({ error: "rate_limited" }), 429, JSON.stringify({ error: "rate_limited" })],
		"§6 60 refusals from one address in 15 minutes are answered; the 61st request is 429, a good token too");
	eq(limited.policy, "60;w=900", "§6 ...60 requests a 900-second window");
	eq([w.sheetReads - readsBefore, w.db.prepare("SELECT last_used_at FROM customer_track_links").get().last_used_at === usedBefore], [0, true],
		"§6 ...the limited good token never reached the token check: nothing built, its last use not recorded");

	// Every request counts against the second limit. The app reads each caller's address as server.js does.
	const LIMITED = [429, JSON.stringify({ error: "rate_limited" }), "600;w=900"];
	const e = await blockWorld();
	e.app.set("trust proxy", 1);
	const goodToken = tokenOf(await createLink(e));
	const from = (address, t = goodToken) => call(e, "GET", PUBLIC, { token: t, headers: { "X-Forwarded-For": address } });
	const many = async (n, address, t) => {
		const seen = new Set();
		for (let i = 0; i < n; i++) seen.add((await from(address, t)).status);
		return [...seen];
	};
	eq(await many(600, "192.0.2.1"), [200], "§6 600 answers to one address in 15 minutes: all served");
	// Old enough that a request reaching the token check would write it again.
	const OLD_USE = "2026-01-01T00:00:00Z";
	e.db.prepare("UPDATE customer_track_links SET last_used_at = ?").run(OLD_USE);
	const over = await from("192.0.2.1");
	eq([over.status, over.text, over.policy], LIMITED, "§6 ...the 601st: 429 rate_limited, 600 requests a 900-second window");
	const lastUse = () => e.db.prepare("SELECT last_used_at FROM customer_track_links").get().last_used_at;
	eq(lastUse(), OLD_USE, "§6 ...before the token is read: no use recorded");
	const other = await from("192.0.2.2");
	eq([other.status, other.policy, lastUse() === OLD_USE], [200, "60;w=900", false], "§6 ...another address is still answered, its use recorded; an answer's own header is the refusals' limit, as before");
	eq([await many(40, "192.0.2.3", "not-a-token"), await many(560, "192.0.2.3")], [[404], [200]], "§6 40 refusals, then 560 answers to one address");
	const mixed = await from("192.0.2.3");
	eq([mixed.status, mixed.text, mixed.policy], LIMITED, "§6 ...the 601st request: 429, so a refusal counts toward the second limit too");
	let refusedMount = "";
	try {
		e.out.customerTrackLinks.mount({}, { requireRole: e.H.requireRole, refuseCrossOrigin: e.H.refuseCrossOrigin, publicLimiter: passThrough, previewLimiter: passThrough });
	} catch (err) { refusedMount = err.message; }
	eq(refusedMount, "customer-track-links: mount needs answerLimiter", "§6 mount() without the second limiter: refused at start");
	const fixture = fs.readFileSync(path.join(__dirname, "fixtures", "route-snapshot.txt"), "utf8").split("\n");
	const pub = fixture.filter((l) => l.startsWith(`GET ${PUBLIC} `));
	ok(pub.length === 1 && pub[0].startsWith(`GET ${PUBLIC} · limiter · limiter · customerFleetTrack@`) && pub[0].includes("(lib mount)"), "§6 the route snapshot: the public route, both limiters first", pub);
}

// ------------------------------------------------------------------ §7
async function switchChecks() {
	section("§7 the switch");
	if (!ok(BLOCK !== null, "§7 server.js has one <customer-track-links-wiring> block")) return;
	const etaEnd = SRC.indexOf("// </eta-digest-wiring>");
	const start = SRC.indexOf(BLOCK_START);
	const kpi = SRC.indexOf("// KPI BOT —");
	const catchAll = SRC.indexOf('\napp.get("*"');
	ok(etaEnd > 0 && SRC.slice(etaEnd, start) === "// </eta-digest-wiring>\n\n", "§7 the block sits directly after the ETA digest block, whose etaDigest it uses");
	ok(kpi > 0 && SRC.indexOf(BLOCK_END) < kpi && catchAll > kpi, "§7 ...above the KPI block, so above the SPA catch-all app.get(\"*\")");
	const code = BLOCK.split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
	eq(code.match(/[^\n]*\bCUSTOMER_TRACK_LINK_ENABLED\b[^\n]*/g).map((l) => l.trim()), ['enabled: !/^(false|0|no|off)$/i.test(String(process.env.CUSTOMER_TRACK_LINK_ENABLED ?? "").trim()),'],
		"§7 the switch is read once, in the kill-switch shape: on unless false, 0, no or off");
	eq(code.match(/\b(?:getJobTrackingCached|liveJobTrackingView|getRoute|getSheets|sendEmail|nodemailer|fetch|io)\b/g) || [], [],
		"§7 ...and the block names no sheet, Routes, mail or socket client: the page reaches the rows only through etaDigest");
	ok(/kill switch/i.test(String(replicaRules.enableRefusal("CUSTOMER_TRACK_LINK_ENABLED"))), "§7 the replica rules file it with the kill switches (on unless set off)");

	// Unset, as production starts: on, and still nothing answers until a Super Admin makes a link.
	const dflt = await blockWorld();
	const deps = dflt.seen.deps || {};
	eq(Object.keys(deps).sort(), ["db", "digest", "enabled", "hos", "idle", "log", "logAudit", "notifyChange"], "§7 create() gets exactly its listed dependencies");
	ok(deps.digest === dflt.job && deps.logAudit === dflt.H.logAudit && deps.db === dflt.db && deps.enabled === true && deps.notifyChange === dflt.scope.notifyChange,
		"§7 ...the ETA digest job, server.js's logAudit, notifyChange and database; unset is on");
	ok(deps.hos && typeof deps.hos.snapshot === "function" && deps.hos.configured === false, "§7 ...and the hours source, not set up while RouteMate is off");
	const idleDeps = dflt.seen.idleDeps || {};
	ok(deps.idle && typeof deps.idle.rows === "function", "§7 ...and the trucks-without-a-load source (lib/fleet-track-idle.js create())");
	eq(Object.keys(idleDeps).sort(), ["db", "excludeDropped", "log", "normalizeName", "timeOff", "truckByUnit", "truckColRe"], "§7 ...which gets exactly its listed dependencies");
	ok(idleDeps.db === dflt.db && idleDeps.normalizeName === dflt.scope.normalizeDriverName && idleDeps.log === dflt.scope.console && idleDeps.timeOff === null,
		"§7 ...server.js's database, normalizeDriverName() and console; no time off while the availability flag is off");
	ok(idleDeps.excludeDropped === dflt.scope.excludeDroppedLoads, "§7 ...and server.js's excludeDroppedLoads(), the one rule for cancelled and soft-deleted loads");
	const byUnit = typeof idleDeps.truckByUnit === "function" ? idleDeps.truckByUnit("  104 ") : null;
	eq([idleDeps.truckColRe === dflt.scope.HAUL_TRUCK_COL_RE, byUnit && byUnit.id, idleDeps.truckByUnit && idleDeps.truckByUnit("Z-NONE")],
		[true, 1, undefined], "§7 ...and the haul code's Truck-cell rule: HAUL_TRUCK_COL_RE and haulTruckByUnitStmt's unit match (case and edge spaces aside)");
	const code7 = BLOCK.split("\n").filter((l) => !/^\s*\/\//.test(l));
	eq([code7.filter((l) => l === 'const fleetTrackIdle = require("./lib/fleet-track-idle").create({').length, code7.filter((l) => /fleet-track-idle/.test(l)).length,
		code7.filter((l) => l.trim() === "idle: fleetTrackIdle,").length, deps.idle === dflt.seen.idleMade],
		[1, 1, 1, true], "§7 ...built in its own top-level statement and handed to the page as idle: fleetTrackIdle");
	const avail = await blockWorld({ availabilityOn: true });
	ok(avail.seen.idleDeps && avail.seen.idleDeps.timeOff === avail.scope.driverAvailabilityByName, "§7 the availability flag on: time off is server.js's driverAvailabilityByName()");
	eq(dflt.registered.map(([verb, p]) => `${verb} ${p}`).sort(), [`get ${ADMIN}`, `get ${PAGE}`, `get ${PUBLIC}`, `get ${PREVIEW}`, `post ${ADMIN}`, `post ${ADMIN}/:id/revoke`,
		`put ${SETTINGS_PATH}`, `put ${DRIVERS_PATH}`].sort(), "§7 ...its eight routes, mounted whatever the switch, so off they answer for themselves");
	const rm = await blockWorld({ routemateOn: true });
	ok(rm.seen.deps.hos?.configured === true, "§7 RouteMate on with a key: the hours source is set up");
	const rmToken = tokenOf(await createLink(rm));
	eq((await switchTo(rm, true)).status, 200, "§7 (check) the switch on");
	const rmAns = await call(rm, "GET", PUBLIC, { token: rmToken });
	eq([rmAns.status, rowOf(rmAns, "100000001")?.hos?.text, rm.hosAsks[0]],
		[200, "Drive 5h 30m · Shift 8h 0m · Cycle 40h 0m", [{ apiKey: "made-up-key", baseUrl: "http://127.0.0.1:9" }, { page: 0, elements: 200 }]],
		"§7 ...the block reads dispatch's RouteMate clocks with RouteMate's own client and credentials, paged as GET /api/tracking/hos pages them");
	const offRm = await blockWorld();
	const offToken = tokenOf(await createLink(offRm));
	await switchTo(offRm, true);
	const offAns = await call(offRm, "GET", PUBLIC, { token: offToken });
	eq([offAns.status, [...new Set(((offAns.json && offAns.json.rows) || []).map((x) => x.cells.hos))], offRm.hosAsks.length], [200, ["Hours not available"], 0],
		"§7 RouteMate off: every row \"Hours not available\", and RouteMate never asked");
	const noLink = [];
	for (const token of [undefined, crypto.randomBytes(32).toString("base64url"), "not-a-token"]) noLink.push((await call(dflt, "GET", PUBLIC, token === undefined ? {} : { token })).text);
	eq([...new Set(noLink)], [NOT_FOUND_TEXT], "§7 unset, no link: every request gets the one 404");
	const dfltList = await call(dflt, "GET", ADMIN, { user: SA });
	eq(dfltList.json && [dfltList.status, dfltList.json.enabled, dfltList.json.customer, dfltList.json.denyListLoaded, dfltList.json.active, dfltList.json.links],
		[200, true, { key: "chr", name: "C.H. Robinson" }, true, null, []], "§7 ...the admin page answers, with no link");
	const dfltToken = tokenOf(await createLink(dflt));
	eq((await call(dflt, "GET", PUBLIC, { token: dfltToken })).status, 200, "§7 ...creating the link is what turns the page on");
	const dfltRoles = [];
	for (const u of [DISP, DRIVER, INVESTOR, null]) {
		dfltRoles.push((await call(dflt, "GET", ADMIN, { user: u })).status, (await call(dflt, "POST", ADMIN, { user: u, body: { customer: "chr", regenerate: true } })).status);
	}
	eq(dfltRoles, [403, 403, 403, 403, 403, 403, 401, 401], "§7 ...Dispatcher, Driver and Investor 403, signed out 401");
	for (const value of ["true", "1", "on-ish"]) {
		const w = await blockWorld({ env: { CUSTOMER_TRACK_LINK_ENABLED: value } });
		const t = tokenOf(await createLink(w));
		eq((await call(w, "GET", PUBLIC, { token: t })).status, 200, `§7 ${JSON.stringify(value)}: on`);
	}

	for (const value of ["false", "0", "no", "off", " OFF ", "False"]) {
		const label = JSON.stringify(value);
		const w = await blockWorld({ env: { CUSTOMER_TRACK_LINK_ENABLED: value } });
		const link = CTL.createLink(w.db, "chr", "made_up_admin", NOW);
		const pub = await call(w, "GET", PUBLIC, { token: link.token });
		const bad = await call(w, "GET", PUBLIC, { token: "not-a-token" });
		eq([pub.status, pub.text, pub.text === bad.text], [404, NOT_FOUND_TEXT, true], `§7 ${label}: off; an active link's token gets the bad-token 404`);
		const saGet = await call(w, "GET", ADMIN, { user: SA });
		const saPost = await createLink(w, { regenerate: true });
		eq([saGet.status, saGet.json && saGet.json.enabled, saGet.json && saGet.json.active && saGet.json.active.id, saPost.status, saPost.json && saPost.json.code, /json/.test(saPost.type)],
			[200, false, link.id, 404, "FEATURE_OFF", true], `§7 ${label}: a Super Admin still lists the links (told the switch is off); a new link is 404 FEATURE_OFF (JSON)`);
		const byRole = [];
		for (const u of [DISP, DRIVER, INVESTOR, null]) {
			byRole.push((await call(w, "GET", ADMIN, { user: u })).status, (await call(w, "POST", ADMIN, { user: u, body: { customer: "chr", regenerate: true } })).status);
		}
		eq(byRole, [403, 403, 403, 403, 403, 403, 401, 401], `§7 ${label}: ...behind the role gate: Dispatcher, Driver and Investor 403, signed out 401`);
		eq([w.sheetReads, w.routeCalls.length, w.db.prepare("SELECT COUNT(*) AS n FROM customer_track_links WHERE revoked_at = ''").get().n, w.db.prepare("SELECT last_used_at FROM customer_track_links").get().last_used_at],
			[0, 0, 1, ""], `§7 ${label}: ...no sheet read, no Routes call, nothing written`);
		const saRevoke = await call(w, "POST", `${ADMIN}/${link.id}/revoke`, { user: SA });
		eq([saRevoke.status, saRevoke.json && saRevoke.json.link && saRevoke.json.link.active, audits(w).map((a) => a.action)], [200, false, ["customer_track_link_revoke"]],
			`§7 ${label}: ...a leaked link can still be revoked while the switch is off, and the revoke is audited`);
	}
}

// ------------------------------------------------------------------ §8
async function denyChecks() {
	section("§8 the deny list");
	const none = await serve(world({ denyList: "" }));
	const t0 = tokenOf(await createLink(none));
	const a0 = await call(none, "GET", PUBLIC, { token: t0 });
	eq([a0.status, a0.text, a0.cache, none.sheetReads, none.routeCalls.length], [503, UNAVAILABLE_TEXT, "no-store", 0, 0], "§8 no deny list: 503, with no sheet read and no Routes call");
	const listNone = await call(none, "GET", ADMIN, { user: SA });
	eq(listNone.json && listNone.json.denyListLoaded, false, "§8 ...and the admin page is told");

	const held = await serve(world({ denyList: DENY_HIT, units: { 2: DENY_HIT } }));
	const t1 = tokenOf(await createLink(held));
	const a1 = await call(held, "GET", PUBLIC, { token: t1 });
	eq([a1.status, a1.text], [503, UNAVAILABLE_TEXT], "§8 a unit holding a protected number (the digest is held): 503");
	ok(![a1.text, ...held.log.lines, JSON.stringify(audits(held))].join("\n").includes(DENY_HIT), "§8 ...the number in no answer, log line or audit row");

	// The admin page's "since", from a page held by a unit until the unit is put right.
	const sinceAt = async (ms) => {
		held.clock = NOW + ms;
		const status = (await call(held, "GET", PUBLIC, { token: t1 })).status;
		return [status, (await call(held, "GET", ADMIN, { user: SA })).json?.heldSince];
	};
	eq([await sinceAt(0), await sinceAt(2 * MIN)], [[503, "2026-12-04T13:32:00.000Z"], [503, "2026-12-04T13:32:00.000Z"]], "§8 ...the admin page says since when: the first held answer, not the latest");
	held.db.prepare("UPDATE trucks SET unit_number = '205' WHERE id = 2").run();
	eq(await sinceAt(4 * MIN), [200, null], "§8 ...and nothing once the page is served again");

	const byId = await serve(world({ denyList: DENY_HIT, sheet: SHEET([["170001112", "In Transit", 1]]) }));
	const t2 = tokenOf(await createLink(byId));
	const a2 = await call(byId, "GET", PUBLIC, { token: t2 });
	eq([a2.status, (a2.json && a2.json.rows || []).length, a2.text.includes("70001112")], [200, LISTED.length, false], "§8 a Load ID holding a protected number: that load is never listed, the rest are");

	const coords = await serve(world({ denyList: "4159871", fixes: { 4: [41.59871, -93.05] } }));
	const digest = await coords.job.build(NOW);
	eq([digest.flags.held, digest.chr && digest.chr.text.includes("4159871")], [false, false], "§8 (check) the digest itself is not held: no copy of it holds the number");
	const t3 = tokenOf(await createLink(coords));
	const a3 = await call(coords, "GET", PUBLIC, { token: t3 });
	eq([a3.status, a3.text], [503, UNAVAILABLE_TEXT], "§8 a position holding a protected number: the answer is checked whole before it goes, 503");
}

// ------------------------------------------------------------------ §9
async function routesChecks() {
	section("§9 Google Routes");
	eq([CTL.LEG_REUSE_MS, CTL.FIXED_LEG_REUSE_MS, CTL.ROUTES_PER_DAY, CTL.PAGE_CACHE_MS], [10 * MIN, 60 * MIN, 1000, MIN],
		"§9 a leg from the truck is reused for 10 minutes, one between stops for 60, 1,000 calls a business day at most, the page cached a minute");
	const w = await serve(world({ routesPerDay: FIRST_LEGS.length }));
	const token = tokenOf(await createLink(w));
	const p1 = await call(w, "GET", PUBLIC, { token });
	eq(w.routeCalls.map((c) => `${c.load} ${c.leg}`).sort(), FIRST_LEGS, "§9 the first build: one Routes call for each leg a row needs");
	ok(w.routeCalls.every((c) => c.opts && c.opts.alternatives === true), "§9 ...the digest's own traffic-aware request");
	w.clock = NOW + 30 * 1000;
	await call(w, "GET", PUBLIC, { token });
	eq([w.sheetReads, w.routeCalls.length], [1, FIRST_LEGS.length], "§9 30 seconds later: the cached page, nothing built");
	w.clock = NOW + 61 * 1000;
	const p2 = await call(w, "GET", PUBLIC, { token });
	eq([p2.status, w.sheetReads, w.routeCalls.length], [200, 2, FIRST_LEGS.length], "§9 61 seconds later: built again, every leg reused, no Routes call");
	eq([rowOf(p2, "100000001"), rowOf(p2, "100000002")].map((x) => x && x.cells.eta), [rowOf(p1, "100000001"), rowOf(p1, "100000002")].map((x) => x && x.cells.eta),
		"§9 ...a reused truck leg keeps its arrival time (the ETA doesn't drift a minute later)");
	w.clock = NOW + 11 * MIN;
	const p3 = await call(w, "GET", PUBLIC, { token });
	eq(w.routeCalls.length, FIRST_LEGS.length, "§9 11 minutes later, the day's cap reached: no Routes call");
	eq([rowOf(p3, "100000001"), rowOf(p3, "100000002")].map((x) => x && [x.cells.eta, x.cells.miles]), [[NA, NA], [NA, "After pickup"]],
		"§9 ...those legs read \"Not available\", never a guess (miles before pickup are \"After pickup\" either way)");
	w.clock = NOW + 24 * 60 * MIN;
	await call(w, "GET", PUBLIC, { token });
	ok(w.routeCalls.length > FIRST_LEGS.length, "§9 the next business day: calls resume", w.routeCalls.length);

	// The legs asked by a page opened at NOW + `ms`, in order.
	const askedAt = async (x, t, ms) => {
		const before = x.routeCalls.length;
		x.clock = NOW + ms;
		x.last = await call(x, "GET", PUBLIC, { token: t });
		return x.routeCalls.slice(before).map((c) => `${c.load} ${c.leg}`).sort();
	};
	const TRUCK_LEGS = FIRST_LEGS.filter((l) => !l.endsWith(" loaded"));
	const f = await serve(world());
	const ft = tokenOf(await createLink(f));
	eq([await askedAt(f, ft, 0), await askedAt(f, ft, 11 * MIN)], [FIRST_LEGS, TRUCK_LEGS], "§9 11 minutes later: only the legs from the truck are asked again, the shipper-to-receiver ones reused");
	eq(rowOf(f.last, "100000003")?.route?.map((l) => l.leg), ["loaded"], "§9 ...a reused one keeps its line");
	eq(await askedAt(f, ft, 61 * MIN), FIRST_LEGS, "§9 61 minutes later: every leg asked again");
	const down = await serve(world());
	const dt = tokenOf(await createLink(down));
	down.routesDown = true;
	await askedAt(down, dt, 0);
	down.routesDown = false;
	eq([await askedAt(down, dt, 5 * MIN), await askedAt(down, dt, 11 * MIN)], [[], FIRST_LEGS], "§9 legs Google gave no answer for: asked again after 10 minutes, whichever kind, never held for the hour");
	const kept = CTL.createLegReuse();
	const asks = [];
	const ask = (c) => kept({ name: "loaded", unit: "", from: { latitude: 42, longitude: -93 }, to: { latitude: 41, longitude: -88 }, fromTruck: false, stopped: false, ...c },
		async () => { asks.push(c.loadNumber); return { minutes: 60, miles: 50 }; });
	const midnight = Date.parse("2026-12-05T05:00:00Z");
	await ask({ loadNumber: "a", nowMs: midnight - 15 * MIN });
	await ask({ loadNumber: "b", nowMs: midnight + 5 * MIN });
	await ask({ loadNumber: "a", nowMs: midnight + 6 * MIN });
	eq(asks, ["a", "b"], "§9 a leg between stops stays reused past midnight, when the day's count starts again");

	// The day's count outlives a restart: the module made again on the same database.
	const COUNT_KEY = "customer_track_links.routes_day";
	const countOf = (x) => {
		const v = x.db.prepare("SELECT value FROM server_state WHERE key = ?").get(COUNT_KEY)?.value;
		try { return JSON.parse(v || "null"); } catch { return v; }
	};
	const restart = async (x) => { x.start(); await serve(x); };
	const r = await serve(world({ routesPerDay: 3 }));
	const rt = tokenOf(await createLink(r));
	eq([(await askedAt(r, rt, 0)).length, countOf(r)], [3, { day: "2026-12-04", asked: 3 }], "§9 a cap of 3: 3 calls, counted in server_state under the business day");
	await restart(r);
	eq([await askedAt(r, rt, 2 * MIN), rowOf(r.last, "100000001")?.cells.eta], [[], NA], "§9 restarted the same business day with the cap spent: Google asked nothing, the leg \"Not available\"");
	eq([(await askedAt(r, rt, 24 * 60 * MIN)).length, countOf(r)], [3, { day: "2026-12-05", asked: 3 }], "§9 ...the next business day: asked again, the one row counting that day");

	// The count unreadable or unwritable: the page is served on this process's own count, one log line.
	for (const [label, sqlRe, stored] of [["read", /^SELECT value FROM server_state/, 6], ["written", /^INSERT INTO server_state/, 3]]) {
		const x = await serve(world({ routesPerDay: 3 }));
		const xt = tokenOf(await createLink(x));
		await askedAt(x, xt, 0);
		await restart(x);
		if (label === "written") x.db.prepare("DELETE FROM server_state").run();
		const realPrepare = x.db.prepare.bind(x.db);
		x.db.prepare = (sql) => {
			if (sqlRe.test(sql.trim())) throw new Error("SQLITE_IOERR: made-up disk fault");
			return realPrepare(sql);
		};
		const asked = (await askedAt(x, xt, 2 * MIN)).length;
		x.db.prepare = realPrepare;
		eq([x.last.status, asked, x.log.lines.filter((l) => l.includes("Routes count"))], [200, 3, [`[customer-track-link] the day's Routes count could not be ${label} (Error): this process's own count goes on`]],
			`§9 the day's count can't be ${label}: 200, the cap kept in memory, one log line`);
		eq(await askedAt(x, xt, 13 * MIN), [], `§9 ...and once it can be ${label}: nothing past the cap`);
		if (label === "read") eq(countOf(x), { day: "2026-12-04", asked: stored }, "§9 ...the stored count never went down: both processes' calls are in it");
	}
	const junk = await serve(world({ routesPerDay: 3 }));
	const jt = tokenOf(await createLink(junk));
	junk.db.prepare("INSERT INTO server_state (key, value) VALUES (?, 'not json')").run(COUNT_KEY);
	eq([(await askedAt(junk, jt, 0)).length, junk.last.status, countOf(junk)], [3, 200, { day: "2026-12-04", asked: 3 }], "§9 a stored count that isn't one: read as none, written again");
}

// ------------------------------------------------------------------ §10
async function faultChecks() {
	section("§10 a database fault answers 500 and never rejects the handler");
	const rejections = [];
	const onRejection = (err) => rejections.push(err);
	process.on("unhandledRejection", onRejection);
	const timed = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r({ status: "no answer" }), 3000))]);
	try {
		for (const [label, sqlRe] of [["reading the links", /SELECT id, customer, token_hash/], ["re-reading the link after the build", /SELECT 1 AS one .* WHERE id = \?/]]) {
			const w = await serve(world());
			const token = tokenOf(await createLink(w));
			const realPrepare = w.db.prepare.bind(w.db);
			w.db.prepare = (sql) => {
				if (sqlRe.test(sql)) throw new Error("SQLITE_IOERR: made-up disk fault");
				return realPrepare(sql);
			};
			const r = await timed(call(w, "GET", PUBLIC, { token }));
			w.db.prepare = realPrepare;
			eq([r.status, r.text], [500, JSON.stringify({ error: "failed" })], `§10 a fault ${label}: 500, the page keeps its rows`);
			ok(!w.log.lines.join("\n").includes(token), `§10 ...the token in no log line (${label})`);
		}
		await new Promise((r) => setImmediate(r));
		eq(rejections.length, 0, "§10 no unhandled rejection");
	} finally {
		process.off("unhandledRejection", onRejection);
	}
}

// ------------------------------------------------------------------ §11
async function settingsChecks() {
	section("§11 the switch \"Show driver names and hours of service\"");
	const w = await serve(world());
	const token = tokenOf(await createLink(w));
	// The create told open screens (§2): this section counts the switch's own.
	w.notified.length = 0;
	const off = await call(w, "GET", PUBLIC, { token });
	eq(off.json && off.json.columns, D.COLUMNS.map(([k, l]) => [k, l]), "§11 off (the default): the digest's columns, with Unit and no Driver");
	eq(keysDeep(off.json).filter((k) => /driver|hos|hours/i.test(k)), [], "§11 ...no driver or hours field anywhere in the answer");
	eq([(off.text.match(NAME_PARTS_RE) || []).length, /hours not available|break needed|reset needed|driver to follow|Drive \d/i.test(off.text), w.hosCalls], [0, false, 0],
		"§11 ...no driver's name, no hours text, and the ELD's hours never asked for");
	eq(neverServed(off.text), [], "§11 ...nothing on the never-served list");
	const list = await call(w, "GET", ADMIN, { user: SA });
	eq(list.json && list.json.settings, { showDriverAndHours: false, showIdleTrucks: false, dayOffRuleActive: false, updatedAt: null, updatedBy: null },
		"§11 the admin page: both switches off, never set (the day-off rule not in force: the idle source reads no time off)");

	const refused = [];
	for (const u of [DISP, DRIVER, INVESTOR, null]) refused.push((await switchTo(w, true, u)).status);
	eq(refused, [403, 403, 403, 401], "§11 PUT the switch: a Dispatcher, Driver or Investor 403, signed out 401");
	const cross = await call(w, "PUT", SETTINGS_PATH, { user: SA, body: { showDriverAndHours: true }, headers: { "sec-fetch-site": "cross-site" } });
	const noXrw = await call(w, "PUT", SETTINGS_PATH, { user: SA, body: { showDriverAndHours: true }, headers: { "X-Requested-With": "" } });
	eq([cross.status, cross.json && cross.json.code, noXrw.status], [403, "CROSS_SITE_REFUSED", 403], "§11 ...a cross-site call, or one without X-Requested-With: 403");
	const bad = [];
	for (const body of [{}, { showDriverAndHours: "true" }, { showDriverAndHours: 1 }, { showDriverAndHours: true, extra: true }, [true]]) {
		const r = await call(w, "PUT", SETTINGS_PATH, { user: SA, body });
		bad.push([r.status, r.json && r.json.code]);
	}
	eq([...new Set(bad.map((b) => b.join(" ")))], ["400 INVALID_SETTINGS"], "§11 ...an empty body, a non-boolean value or a key that isn't a switch: 400");
	eq([CTL.readSettings?.(w.db).showDriverAndHours, audits(w).filter((a) => a.action === "customer_track_link_settings").length, w.notified.length], [false, 0, 0],
		"§11 ...none of them changed it, wrote an audit row or told a screen");

	const on = await switchTo(w, true);
	eq(on.json && [on.status, on.json.changed, on.json.settings.showDriverAndHours, on.json.settings.updatedBy], [200, true, true, SA.username], "§11 a Super Admin turns it on: 200");
	eq(audits(w).filter((a) => a.action === "customer_track_link_settings").map((a) => [a.entity, a.entity_id, a.details]),
		[["customer_track_link", "settings", "Show driver names and hours of service: off -> on"]], "§11 ...audited");
	eq(w.notified, ["customer-track-links"], "§11 ...and open Super Admin screens told (customer-track-links:changed)");
	const same = await switchTo(w, true);
	eq([same.status, same.json && same.json.changed, audits(w).filter((a) => a.action === "customer_track_link_settings").length, w.notified.length], [200, false, 1, 1],
		"§11 setting it to what it is: no change, no second audit row");

	w.clock = NOW + 10 * 1000;
	const onAns = await call(w, "GET", PUBLIC, { token });
	eq(onAns.json && onAns.json.columns, ON_COLUMNS, "§11 on, at once (the built page is dropped): Load #, Driver, Current location, Status, Miles remaining, ETA, Hours of service");
	const rows = (onAns.json && onAns.json.rows) || [];
	eq(rows.filter((x) => JSON.stringify(Object.keys(x)) !== JSON.stringify(ON_ROW_KEYS)).length, 0, "§11 ...every row: the switch-off keys plus driver and hos");
	eq(rows.map((x) => [x.cells.load, x.driver, x.cells.driver === x.driver, x.cells.unit]), [
		["100000001", "Canary Testdriver", true, undefined],
		["100000007", "Rosalind Latedriver", true, undefined],
		["100000002", "Madeup Otherdriver", true, undefined],
		["100000003", "Zebulon Quixote", true, undefined],
		["100000004", "Quincy Loadingdriver", true, undefined],
		["100000005", "Ophelia Assigneddriver", true, undefined],
		["100000006", "Percival Dispatcheddriver", true, undefined],
		["100000013", NO_TRUCK, true, undefined],
	], "§11 ...each row names its load's own driver (the Job Tracking Driver cell), in place of the unit");
	eq(neverServed(onAns.text), [], "§11 on: still nothing on the never-served list");
	eq([/hiddendriver/i.test(onAns.text), /eld stranger/i.test(onAns.text)], [false, false], "§11 ...nor a driver on no listed load, nor the ELD's own name for a driver");

	const offAgain = await switchTo(w, false);
	eq([offAgain.status, audits(w).filter((a) => a.action === "customer_track_link_settings").map((a) => a.details).pop(), w.notified.length],
		[200, "Show driver names and hours of service: on -> off", 2], "§11 turned off: 200, audited, screens told");
	w.clock = NOW + 20 * 1000;
	const hidden = await call(w, "GET", PUBLIC, { token });
	eq([keysDeep(hidden.json).filter((k) => /driver|hos|hours/i.test(k)), (hidden.text.match(NAME_PARTS_RE) || []).length, hidden.json && hidden.json.columns],
		[[], 0, D.COLUMNS.map(([k, l]) => [k, l])], "§11 ...the next answer, inside the old build's minute: no driver and no hours again");

	const blank = await serve(world({ sheet: SHEET([["100000016", "Dispatched", null, { Driver: "" }], ["100000017", "Dispatched", null, { Driver: "Call 555-0142 after 6" }]]) }));
	const bt = tokenOf(await createLink(blank));
	await switchTo(blank, true);
	const ba = await call(blank, "GET", PUBLIC, { token: bt });
	eq(["100000016", "100000017"].map((id) => rowOf(ba, id) && [rowOf(ba, id).driver, rowOf(ba, id).cells.driver, rowOf(ba, id).hos]),
		[["Driver to follow", "Driver to follow", NOT_AVAILABLE], ["Driver to follow", "Driver to follow", NOT_AVAILABLE]],
		"§11 a blank Driver cell, or one that isn't a name: \"Driver to follow\", hours not available");
	ok(!ba.text.includes("555-0142"), "§11 ...the cell's own text never served");

	// The switch changed while the page is being built: `meanwhile()` runs before the build is let go.
	const midBuild = async (startOn, meanwhile = async () => null) => {
		const x = await serve(world());
		const t = tokenOf(await createLink(x));
		if (startOn) await switchTo(x, true);
		let release;
		x.sheetGate = new Promise((resolve) => { release = resolve; });
		const waiting = call(x, "GET", PUBLIC, { token: t });
		ok(await waitFor(() => x.sheetReads === 1), "§11 (check) the build has started");
		eq((await switchTo(x, !startOn)).status, 200, "§11 (check) the switch changed while it runs");
		const also = await meanwhile(x, t);
		release();
		x.sheetGate = null;
		return { x, t, answer: await waiting, also: also && await also.answer };
	};
	const DRIVER_KEYS_RE = /driver|hos|hours/i;
	const offMid = await midBuild(true);
	eq([offMid.answer.status, keysDeep(offMid.answer.json).filter((k) => DRIVER_KEYS_RE.test(k)), (offMid.answer.text.match(NAME_PARTS_RE) || []).length], [200, [], 0],
		"§11 turned off while a page is being built: the request waiting on it gets no driver, no hours, no name");
	const onMid = await midBuild(false);
	eq([onMid.answer.status, rowOf(onMid.answer, "100000001")?.driver, rowOf(onMid.answer, "100000001")?.hos], [200, "Canary Testdriver", NOT_AVAILABLE],
		"§11 turned on while a page is being built: the waiting request shows names, the hours that build never read \"not available\"");
	onMid.x.clock = NOW + 5 * 1000;
	const after = await call(onMid.x, "GET", PUBLIC, { token: onMid.t });
	eq([onMid.x.sheetReads, rowOf(after, "100000001")?.hos?.available], [2, true], "§11 ...that build isn't kept: the next request builds again, with the hours");
	const joined = await midBuild(false, async (x, t) => {
		const answer = call(x, "GET", PUBLIC, { token: t });
		ok(await waitFor(() => x.sheetReads === 2), "§11 a request made after the change starts its own build");
		return { answer };
	});
	eq(rowOf(joined.also, "100000001")?.hos?.available, true, "§11 ...never handed the one begun before it: it has the hours");

	const named = await serve(world({ sheet: SHEET([["100000018", "Dispatched", null, { Driver: "Carriercodex Madeup" }]]) }));
	const nt = tokenOf(await createLink(named));
	const namesOff = await call(named, "GET", PUBLIC, { token: nt });
	await switchTo(named, true);
	named.clock = NOW + 5 * 1000;
	const namesOn = await call(named, "GET", PUBLIC, { token: nt });
	eq([namesOff.status, namesOff.text.toLowerCase().includes(EXACT), namesOn.status, namesOn.text], [200, false, 503, UNAVAILABLE_TEXT],
		"§11 the connection's own code in a driver's name: off 200 (no name in the answer), on 503 (the names are checked too)");
	ok(!named.log.lines.join("\n").toLowerCase().includes(EXACT), "§11 ...the value in no log line");
}

// ------------------------------------------------------------------ §12
async function hoursChecks() {
	section("§12 hours of service");
	eq(HOSLIB && [HOSLIB.CACHE_MS, HOSLIB.FAIL_COOLDOWN_MS, HOSLIB.MAX_AGE_MS, HOSLIB.WAIT_MS], [MIN, 3 * MIN, 5 * MIN, 2500],
		"§12 RouteMate's clocks kept a minute, 3 minutes' rest after a failure, shown up to 5 minutes old, waited for 2.5 seconds at most");
	const w = await serve(world());
	const token = tokenOf(await createLink(w));
	await switchTo(w, true);
	const r = await call(w, "GET", PUBLIC, { token });
	const hosOf = (load) => rowOf(r, load)?.hos;
	eq(hosOf("100000001"), { available: true, text: "Drive 5h 30m · Shift 8h 0m · Cycle 40h 0m", needsBreak: false, needsReset: false, drive: "5h 30m", shift: "8h 0m", cycle: "40h 0m", dutyStatus: "Driving", driving: true },
		"§12 by name (the ELD's own spelling, any case): the hours left on each clock, as dispatch formats them; driving");
	eq(hosOf("100000002"), { available: true, text: "Drive 2h 0m · Shift 3h 0m · Cycle 20h 0m", needsBreak: false, needsReset: false, drive: "2h 0m", shift: "3h 0m", cycle: "20h 0m", dutyStatus: "On duty", driving: false },
		"§12 by the vehicle link (label to device to truck to driver), which beats a match on the unit number");
	eq(hosOf("100000003"), { available: true, text: "Drive 11h 0m · Shift 14h 0m · Cycle 70h 0m", needsBreak: false, needsReset: false, drive: "11h 0m", shift: "14h 0m", cycle: "70h 0m", dutyStatus: "Off duty", driving: false },
		"§12 by unit number");
	eq(["100000004", "100000005", "100000006"].map((id) => { const h = hosOf(id) || {}; return [h.text, h.needsBreak, h.needsReset, h.drive, h.shift]; }), [
		["10-hour break needed", true, false, "0m", "4h 0m"],
		["10-hour break needed", true, false, "2h 0m", "0m"],
		["34-hour reset needed", true, true, "0m", "1h 0m"],
	], "§12 the drive clock at zero, the shift clock below it: a 10-hour break; the cycle clock at zero: a 34-hour reset (a clock below zero shows 0m)");
	eq([hosOf("100000007"), hosOf("100000013")], [NOT_AVAILABLE, NOT_AVAILABLE], "§12 a driver with no clock: \"Hours not available\"");
	eq(((r.json && r.json.rows) || []).map((x) => x.cells.hos === x.hos?.text), Array(LISTED.length).fill(true), "§12 the table's cell is the hours' own text");
	eq(w.hosCalls, 1, "§12 one read of the clocks for the build");
	w.clock = NOW + 30 * 1000;
	await call(w, "GET", PUBLIC, { token });
	eq(w.hosCalls, 1, "§12 ...none for an answer from the built page");

	const notAvailable = (ans) => [...new Set(((ans.json && ans.json.rows) || []).map((x) => JSON.stringify(x.hos ?? "no hours field")))];
	const offW = await serve(world({ hos: { configured: false } }));
	const ot = tokenOf(await createLink(offW));
	await switchTo(offW, true);
	const oa = await call(offW, "GET", PUBLIC, { token: ot });
	eq([oa.status, notAvailable(oa), offW.hosCalls], [200, [JSON.stringify(NOT_AVAILABLE)], 0], "§12 the source off or not set up: every row \"Hours not available\", nothing asked");
	eq(oa.json && oa.json.columns, ON_COLUMNS, "§12 ...the page still reads as the switch says: the hours column, each \"not available\"");

	const failW = await serve(world({ hos: { mode: "fail" } }));
	const ft = tokenOf(await createLink(failW));
	await switchTo(failW, true);
	const fa = await call(failW, "GET", PUBLIC, { token: ft });
	eq([fa.status, notAvailable(fa), failW.hosCalls], [200, [JSON.stringify(NOT_AVAILABLE)], 1], "§12 the source failing: 200, every row \"Hours not available\"");
	const hosLines = failW.log.lines.filter((l) => l.includes("[fleet-track-hos]"));
	eq(hosLines, ["[fleet-track-hos] the ELD hours could not be read (Error/500): the page shows \"Hours not available\""], "§12 ...one fixed log line: the error's class and status only");
	ok(!/canary|testdriver|5h 30m|made-up upstream/i.test(failW.log.lines.join("\n")), "§12 ...no driver name, clock or upstream message in any log line");
	failW.clock = NOW + 2 * MIN;
	await call(failW, "GET", PUBLIC, { token: ft });
	eq(failW.hosCalls, 1, "§12 ...and nothing asked again for 3 minutes after the failure");

	const slowW = await serve(world({ hos: { mode: "hang", waitMs: 50 } }));
	const st = tokenOf(await createLink(slowW));
	await switchTo(slowW, true);
	const t0 = Date.now();
	const sa = await call(slowW, "GET", PUBLIC, { token: st });
	const took = Date.now() - t0;
	ok(sa.status === 200 && notAvailable(sa).length === 1 && notAvailable(sa)[0] === JSON.stringify(NOT_AVAILABLE) && took < 2000,
		"§12 a source that never answers: the page doesn't wait for it, every row \"Hours not available\"", [sa.status, took]);

	const oldW = await serve(world());
	const olt = tokenOf(await createLink(oldW));
	await switchTo(oldW, true);
	const fresh = await call(oldW, "GET", PUBLIC, { token: olt });
	oldW.hosMode = "fail";
	oldW.clock = NOW + 4 * MIN;
	const four = await call(oldW, "GET", PUBLIC, { token: olt });
	oldW.clock = NOW + 6 * MIN;
	const six = await call(oldW, "GET", PUBLIC, { token: olt });
	eq([rowOf(fresh, "100000001")?.hos?.available, rowOf(four, "100000001")?.hos?.available, notAvailable(six), oldW.hosCalls], [true, true, [JSON.stringify(NOT_AVAILABLE)], 2],
		"§12 the source failing after a good read: the clocks still show at 4 minutes old; at 6 minutes, too old to be current, \"Hours not available\"");
}

// ------------------------------------------------------------------ §13
async function panelChecks() {
	section("§13 the click panel and the route lines");
	const w = await serve(world());
	const token = tokenOf(await createLink(w));
	const r = await call(w, "GET", PUBLIC, { token });
	const row = (id) => rowOf(r, id) || {};
	eq(["100000001", "100000003", "100000005", "100000006"].map((id) => row(id).movement), ["moving", "stopped", null, null],
		"§13 moving or stopped by dispatch's rule: a fix under 15 minutes old above 5 mph moves, at or below it stops; no speed, or 31 minutes old, says neither");
	eq([row("100000001").onTime, row("100000007").onTime, row("100000002").onTime], [true, false, null], "§13 on time, late, and no verdict before the load is In Transit");
	eq([row("100000002").origin, row("100000002").destination, row("100000002").pickupAppointment, row("100000002").deliveryAppointment],
		["Pickupton, IA", "Dropville, IL", "Dec 4, 8:00 AM CST - 10:00 AM CST", "Dec 4, 2:00 PM CST"],
		"§13 the stops as towns, the appointments on each stop's own clock");
	eq(((r.json && r.json.rows) || []).map((x) => [x.cells.load, (x.route || []).map((l) => l.leg)]), [
		["100000001", ["to_receiver"]],
		["100000007", ["to_receiver"]],
		["100000002", ["to_shipper", "loaded"]],
		["100000003", ["loaded"]],
		["100000004", ["loaded"]],
		["100000005", ["loaded"]],
		["100000006", ["loaded"]],
		["100000013", ["loaded"]],
	], "§13 the lines: In Transit the truck to the receiver; Heading to Shipper the truck to the shipper, then the haul; otherwise the haul (a stale fix draws no truck leg)");
	const paths = ((r.json && r.json.rows) || []).flatMap((x) => (x.route || []).map((l) => l.path));
	ok(paths.length === 9 && paths.every((p) => /^[\x3f-\x7e]+$/.test(p) && !/\d/.test(p)), "§13 each line is encoded polyline text: no digit, so no run of coordinates reads as a number");
	eq(w.routeCalls.length, FIRST_LEGS.length, "§13 the lines come from the same Routes answers as the ETAs: not one call more");
	let client = null;
	try {
		client = await import(pathToFileURL(CLIENT_POLYLINE).href);
	} catch { client = null; }
	if (ok(client && typeof client.decodePolyline === "function", "§13 client/src/lib/polyline.js decodes the lines")) {
		const pts = client.decodePolyline(row("100000001").route?.[0]?.path);
		const dest = POINTS["100000001"].dest;
		ok(pts.length === 3 && Math.abs(pts[0].lat - 41.52) < 1e-5 && Math.abs(pts[0].lng + 90.58) < 1e-5 && Math.abs(pts[2].lat - dest.lat) < 1e-5 && Math.abs(pts[2].lng - dest.lng) < 1e-5,
			"§13 ...the truck's line runs from its fix to its receiver", pts);
		eq(client.decodePolyline("_p~iF~ps|U_ulLnnqC_mqNvxq`@"), [{ lat: 38.5, lng: -120.2 }, { lat: 40.7, lng: -120.95 }, { lat: 43.252, lng: -126.453 }],
			"§13 ...Google's own example decodes to its three points");
		eq([client.decodePolyline("41.5,-90.5"), client.decodePolyline("_p~iF"), client.decodePolyline(null)], [[], [], []], "§13 ...anything else decodes to no points");
	}
	eq(POLY && POLY.encodePolyline([{ latitude: 38.5, longitude: -120.2 }, { latitude: 40.7, longitude: -120.95 }, { latitude: 43.252, longitude: -126.453 }]),
		"_p~iF~ps|U_ulLnnqC_mqNvxq`@", "§13 lib/polyline.js encodes Google's own example");
	w.clock = NOW + 61 * 1000;
	const again = await call(w, "GET", PUBLIC, { token });
	eq([w.routeCalls.length, rowOf(again, "100000002")?.route?.map((l) => l.path)], [FIRST_LEGS.length, row("100000002").route?.map((l) => l.path) || "a line"],
		"§13 a reused leg keeps its line");
	if (ok(DETAIL !== null, "§13 lib/fleet-track-detail.js")) {
		eq([DETAIL.stopPlace("9 Made Up Ln\nSampleburg, TX 75001, USA", []), DETAIL.stopPlace("1 Canary Rd, Testdriver, IA 50010", ["testdriver"]), DETAIL.stopPlace("Sampleburg", [])],
			["Sampleburg, TX", null, null], "§13 a stop's town: a line break read as a comma, the country dropped; a town that is a driver's name part, or no state, is no town");
		eq([DETAIL.driverNameOf("  José   Núñez-Sample "), DETAIL.driverNameOf("Call 555-0100"), DETAIL.driverNameOf("made.up@example.test"), DETAIL.driverNameOf("")],
			["José Núñez-Sample", null, null, null], "§13 a driver's name: letters, spaces and . ' - only (accents allowed)");
		eq([DETAIL.appointmentText("see the made-up note 4455", { zone: "America/Chicago" }), DETAIL.appointmentText("FCFS 12/06/2026", { zone: "America/Chicago" }),
			DETAIL.appointmentText("12/06/2026", { zone: "America/Chicago" }), DETAIL.appointmentText("12/06/2026 22:00-02:00", { zone: "America/Chicago" })],
		[null, "Dec 6, first come, first served", "Dec 6", "Dec 6, 10:00 PM CST - Dec 7, 2:00 AM CST"], "§13 an appointment as parsed, written again; text it can't read is never shown");
		// A leg from the truck on hand all the same: its line is drawn only from a fix an ETA may be measured from.
		const legsFor = (ageMin, speed) => DETAIL.detailOf({ fix: { lat: 41.5, lng: -90.5, speed, atMs: NOW - ageMin * MIN }, legs: { delivery: { path: "_p~iF~ps|U_ulLnnqC" } } },
			{ cls: "in_transit", fixAgeMs: ageMin * MIN }).route.map((l) => l.leg);
		eq([legsFor(31, 20), legsFor(120, 20), legsFor(121, 20), legsFor(121, 0)], [["to_receiver"], ["to_receiver"], [], ["to_receiver"]],
			"§13 In Transit, the truck's line: drawn from a moving fix up to 2 hours old, never an older one; a stopped truck keeps it");
	}
}

// ------------------------------------------------------------------ §14
async function waitFor(test, ms = 3000) {
	const until = Date.now() + ms;
	while (!test() && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
	return test();
}
async function gapChecks() {
	section("§14 the v1 review's runner gaps and the fix-age window");
	const w = await serve(world());
	const made = await createLink(w);
	const token = tokenOf(made);
	let release = null;
	w.sheetGate = new Promise((resolve) => { release = resolve; });
	const pending = call(w, "GET", PUBLIC, { token });
	ok(await waitFor(() => w.sheetReads === 1), "§14 (check) the build has started");
	CTL.revokeLink(w.db, made.json.link.id, "made_up_admin", NOW);
	release();
	w.sheetGate = null;
	const revoked = await pending;
	eq([revoked.status, revoked.text], [404, NOT_FOUND_TEXT], "§14 L9(a) a link revoked while its page was being built: refused, 404");

	const town = "Carriercodexville";
	const ex = await serve(world({ sheet: SHEET().map((x) => (x["Load ID"] === "100000003" ? { ...x, "Pickup Address": `1 Made Up Rd, ${town}, IA 50010` } : x)) }));
	const et = tokenOf(await createLink(ex));
	const ea = await call(ex, "GET", PUBLIC, { token: et });
	const exDigest = await ex.job.build(NOW);
	eq([ea.status, ea.text, exDigest.flags.held], [503, UNAVAILABLE_TEXT, false],
		"§14 L9(b) the CHR connection's own code anywhere in the answer (here inside a stop's town the email never shows): 503 from the page's own check");
	ok(!ex.log.lines.join("\n").toLowerCase().includes(EXACT), "§14 ...the value in no log line");
	const plain = await serve(world({ denyExact: [], sheet: SHEET().map((x) => (x["Load ID"] === "100000003" ? { ...x, "Pickup Address": `1 Made Up Rd, ${town}, IA 50010` } : x)) }));
	const pt = tokenOf(await createLink(plain));
	const pa = await call(plain, "GET", PUBLIC, { token: pt });
	eq([pa.status, rowOf(pa, "100000003") && rowOf(pa, "100000003").origin], [200, `${town}, IA`], "§14 (check) without the connection's values the same answer is served");

	const nd = await serve(world({ denyList: "" }));
	const ndToken = tokenOf(await createLink(nd));
	const bads = [];
	for (const t of [undefined, "not-a-token", crypto.randomBytes(32).toString("base64url")]) bads.push((await call(nd, "GET", PUBLIC, t === undefined ? {} : { token: t })).text);
	const goodNd = await call(nd, "GET", PUBLIC, { token: ndToken });
	eq([[...new Set(bads)], goodNd.status], [[NOT_FOUND_TEXT], 503], "§14 L9(c) no deny list loaded: a missing, malformed or unknown token still gets the 404; only a good one learns 503");

	eq(eldPosition.PUBLIC_TRACK_MAX_FIX_AGE_MS, 3 * 60 * MIN, "§14 L1 the per-load tracker's window: 3 hours");
	const old = await serve(world({ ages: { 5: 179, 6: 181 } }));
	const oldToken = tokenOf(await createLink(old));
	const oa = await call(old, "GET", PUBLIC, { token: oldToken });
	const inside = rowOf(oa, "100000005") || {};
	const past = rowOf(oa, "100000006") || {};
	eq([inside.position, inside.cells && inside.cells.location], [{ lat: 41.7, lng: -92.5 }, "Examplecity, IA"], "§14 L1 a fix 2 h 59 min old: its position and town");
	eq([past.position, past.movement, past.cells && past.cells.location], [null, null, "Staleton, IA"], "§14 L1 a fix 3 h 1 min old: no position (a point), no movement (moving when last seen); its town still shows");
	ok(!NEVER_ON_PAGE_RE.test(oa.text), "§14 L1 ...no age and no stale mark in the answer");
}

// ------------------------------------------------------------------ §15
async function emailChecks() {
	section("§15 the R24 email is the same with or without the page's build");
	const w = world({ page: false });
	const plainBuild = await w.job.build(NOW);
	const pageBuild = await w.job.build(NOW, { page: true });
	eq([JSON.stringify(pageBuild.chr), JSON.stringify(pageBuild.internal), JSON.stringify(pageBuild.flags)],
		[JSON.stringify(plainBuild.chr), JSON.stringify(plainBuild.internal), JSON.stringify(plainBuild.flags)], "§15 CHR's copy, the internal copy and the flags: byte for byte the same");
	eq(pageBuild.rows.map((x) => JSON.stringify({ ...x, page: undefined })), plainBuild.rows.map((x) => JSON.stringify(x)), "§15 ...each row too, apart from the page's own inputs");
	eq([plainBuild.rows.some((x) => "page" in x), pageBuild.rows.every((x) => x.page && typeof x.page === "object")], [false, true], "§15 (check) only the page's build carries them");
	ok(!/canary|testdriver|pickupton/i.test(JSON.stringify(plainBuild.chr)), "§15 (check) CHR's copy names no driver and no stop");
}

// ------------------------------------------------------------------ §16
async function legacyChecks() {
	section("§16 a link made before this change");
	const w = await serve(world());
	const token = crypto.randomBytes(32).toString("base64url");
	// The row exactly as the first version wrote it.
	w.db.prepare("INSERT INTO customer_track_links (customer, token_hash, created_at, created_by) VALUES ('chr', ?, '2026-12-01T15:00:00.000Z', 'made_up_admin')").run(sha256(token));
	eq(w.db.prepare("PRAGMA table_info(customer_track_links)").all().map((c) => c.name),
		["id", "customer", "token_hash", "created_at", "created_by", "revoked_at", "revoked_by", "last_used_at"], "§16 the table's columns are the first version's");
	eq([CTL.TOKEN_HEADER, CTL.PUBLIC_PATH, CTL.PAGE_PATH, CTL.hashToken(token)], ["X-Fleet-Track-Token", PUBLIC, PAGE, sha256(token)], "§16 the header, the paths and the hash are the same");
	const r = await call(w, "GET", PUBLIC, { token });
	eq([r.status, ((r.json && r.json.rows) || []).length], [200, LISTED.length], "§16 its token, in the same header, still opens the page");
}

// ------------------------------------------------------------------ §17
const IDLE_SWITCH_WORDS = "Show trucks without a load";
const idleTo = (w, on, user = SA) => call(w, "PUT", SETTINGS_PATH, { user, body: { showIdleTrucks: on } });
const settingAudits = (w) => audits(w).filter((a) => a.action === "customer_track_link_settings").map((a) => a.details);
const IDLE_KEYS_OFF = ["unit", "location", "status"];
const IDLE_KEYS_ON = ["driver", "location", "status", "hos"];
// A made-up ELD clock for the first idle truck's driver, by name, with a duty status the page must not serve.
const IDLE_CLOCK = Object.freeze({ driver_name: "IGNATIUS IDLEDRIVER", vehicle_id: "", duty_status: "D", drive_ms: 6 * HR, shift_ms: 9 * HR, cycle_ms: 50 * HR });
const idleOf = (r) => (r && r.json ? r.json.idleTrucks : undefined);

async function idleChecks() {
	section("§17 the switch \"Show trucks without a load\"");
	if (!ok(IDLE !== null, "§17 lib/fleet-track-idle.js exists")) return;
	ok(CTL.DEP_NAMES.includes("idle"), "§17 the page takes it as a dependency");
	eq([CTL.SWITCHES, CTL.IDLE_KEYS, CTL.IDLE_ON_KEYS], [[["showDriverAndHours", "Show driver names and hours of service"], ["showIdleTrucks", IDLE_SWITCH_WORDS]], IDLE_KEYS_OFF, IDLE_KEYS_ON],
		"§17 the two switches with their audit words; an idle row's keys with names off and on");

	const w = await serve(world({ idleFleet: true, hos: { clocks: [...CLOCKS, IDLE_CLOCK] } }));
	const token = tokenOf(await createLink(w));
	// The create told open screens (§2): this section counts the switches' own.
	w.notified.length = 0;
	const off = await call(w, "GET", PUBLIC, { token });
	eq([off.status, "idleTrucks" in (off.json || {}), w.idleCalls], [200, false, 0], "§17 off (the default): no idleTrucks key, and no truck without a load looked for");
	ok(!/1021|1022|1023|parkville|restford|oldtown|no load/i.test(off.text), "§17 ...no idle truck's unit, town or status anywhere in the answer");

	const refused = [];
	for (const u of [DISP, DRIVER, INVESTOR, null]) refused.push((await idleTo(w, true, u)).status);
	const cross = await call(w, "PUT", SETTINGS_PATH, { user: SA, body: { showIdleTrucks: true }, headers: { "sec-fetch-site": "cross-site" } });
	eq([...refused, cross.status], [403, 403, 403, 401, 403], "§17 PUT the second switch: a Dispatcher, Driver or Investor 403, signed out 401, cross-site 403");
	const bad = [];
	for (const body of [{ showIdleTrucks: "true" }, { showIdleTrucks: 1 }, { showIdleTrucks: null }, { showIdleTrucks: true, extra: true }, { showIdleTrucks: true, showdriverandhours: true }]) {
		const r = await call(w, "PUT", SETTINGS_PATH, { user: SA, body });
		bad.push([r.status, r.json && r.json.code, r.json && r.json.field]);
	}
	eq(bad, [[400, "INVALID_SETTINGS", "showIdleTrucks"], [400, "INVALID_SETTINGS", "showIdleTrucks"], [400, "INVALID_SETTINGS", "showIdleTrucks"], [400, "INVALID_SETTINGS", "extra"],
		[400, "INVALID_SETTINGS", "showdriverandhours"]], "§17 ...each value true or false, each key one of the two switches (by its exact name): 400 naming the field");
	const empty = await call(w, "PUT", SETTINGS_PATH, { user: SA, body: {} });
	eq([empty.status, empty.json && empty.json.error, empty.json && empty.json.field], [400, "Send showDriverAndHours or showIdleTrucks as true or false.", null], "§17 ...an empty body: 400");
	eq([CTL.readSettings(w.db).showIdleTrucks, settingAudits(w).length, w.notified.length], [false, 0, 0], "§17 ...none of them changed it, wrote an audit row or told a screen");

	const on = await idleTo(w, true);
	eq(on.json?.settings && [on.status, on.json.changed, on.json.settings.showIdleTrucks, on.json.settings.showDriverAndHours, on.json.settings.updatedBy],
		[200, true, true, false, SA.username], "§17 a Super Admin turns it on: 200, the names switch left off");
	eq([settingAudits(w), w.notified], [[`${IDLE_SWITCH_WORDS}: off -> on`], ["customer-track-links"]], "§17 ...audited in its own words, open screens told");
	w.clock = NOW + 10 * 1000;
	const idleOn = await call(w, "GET", PUBLIC, { token });
	eq(Object.keys(idleOn.json || {}), ["updatedAt", "refreshSeconds", "note", "columns", "rows", "idleTrucks"], "§17 on, at once (the built page is dropped): the answer gains idleTrucks, nothing else");
	eq(idleOf(idleOn), {
		available: true,
		rows: [
			{ unit: "1022", location: "Restford, KS", status: "No load" },
			{ unit: "1021", location: "Parkville, MO", status: "No load" },
			{ unit: "1023", location: "Location not available", status: "No load" },
		],
	}, "§17 ...names off: each truck's unit, city and state, never how long ago (a place over 72 hours old not shown); by state; no truck that has a load");
	eq((idleOf(idleOn)?.rows || []).filter((r) => JSON.stringify(Object.keys(r)) !== JSON.stringify(IDLE_KEYS_OFF)).length, 0, "§17 ...every idle row: exactly unit, location, status");
	ok(!NEVER_ON_PAGE_RE.test(JSON.stringify(idleOf(idleOn))), "§17 ...no age, \"last seen\" or placeholder of the email's in the idle rows");
	eq([(idleOn.text.match(NAME_PARTS_RE) || []).length, keysDeep(idleOn.json).filter((k) => /driver|hos|duty/i.test(k)), neverServed(idleOn.text)], [0, [], []],
		"§17 ...no driver's name, no driver or hours field, nothing on the never-served list");
	ok(!/39\.2|-94\.68|38\.9|-97\.6|RM-MADEUP-2[123]|3mi E/i.test(idleOn.text), "§17 ...no point, device or RouteMate distance for an idle truck");
	eq(idleOn.json.rows, off.json.rows, "§17 ...the load rows exactly as with the switch off");

	const names = await switchTo(w, true);
	eq(names.json && [names.json.settings.showDriverAndHours, names.json.settings.showIdleTrucks], [true, true], "§17 the names switch turned on alone keeps this one on");
	w.clock = NOW + 20 * 1000;
	const both = await call(w, "GET", PUBLIC, { token });
	const NO_HOURS = { available: false, text: "Hours not available" };
	eq(idleOf(both), {
		available: true,
		rows: [
			{ driver: "Winifred Parkeddriver", location: "Restford, KS", status: "No load", hos: NO_HOURS },
			{ driver: "Ignatius Idledriver", location: "Parkville, MO", status: "No load",
				hos: { available: true, text: "Drive 6h 0m · Shift 9h 0m · Cycle 50h 0m", needsBreak: false, needsReset: false, drive: "6h 0m", shift: "9h 0m", cycle: "50h 0m" } },
			{ driver: "Cornelius Yarddriver", location: "Location not available", status: "No load", hos: NO_HOURS },
		],
	}, "§17 names on: each truck's driver in place of its unit, and the hours as clocks only (no duty status, no driving flag)");
	eq((idleOf(both)?.rows || []).filter((r) => JSON.stringify(Object.keys(r)) !== JSON.stringify(IDLE_KEYS_ON)).length, 0, "§17 ...every idle row: exactly driver, location, status, hos");
	const idleKeys = keysDeep(idleOf(both));
	eq([idleKeys.includes("unit"), idleKeys.includes("dutyStatus"), idleKeys.includes("driving"), /1021|1022|1023/.test(JSON.stringify(idleOf(both)))], [false, false, false, false],
		"§17 ...no unit, duty status or driving flag in the idle rows");
	eq([neverServed(both.text), /hiddendriver|hiddenville|eld stranger/i.test(both.text)], [[], false],
		"§17 ...still nothing on the never-served list; another broker's truck neither named nor placed");

	const namesOff = await switchTo(w, false);
	w.clock = NOW + 25 * 1000;
	const namesGone = await call(w, "GET", PUBLIC, { token });
	eq([namesOff.json && namesOff.json.settings.showIdleTrucks, (idleOf(namesGone)?.rows || []).map((r) => Object.keys(r).join(",")), (namesGone.text.match(NAME_PARTS_RE) || []).length],
		[true, [IDLE_KEYS_OFF.join(","), IDLE_KEYS_OFF.join(","), IDLE_KEYS_OFF.join(",")], 0], "§17 names turned off: the idle rows show units again, no name anywhere");

	const same = await call(w, "PUT", SETTINGS_PATH, { user: SA, body: { showDriverAndHours: false, showIdleTrucks: true } });
	const auditsBefore = settingAudits(w).length;
	eq([same.status, same.json && same.json.changed, settingAudits(w).length, w.notified.length], [200, false, 3, 3], "§17 both switches sent as they are: no change, no audit row, no screen told");
	const flip = await call(w, "PUT", SETTINGS_PATH, { user: SA, body: { showDriverAndHours: true, showIdleTrucks: false } });
	eq([flip.json && flip.json.changed, settingAudits(w).slice(auditsBefore)], [true, ["Show driver names and hours of service: off -> on", `${IDLE_SWITCH_WORDS}: on -> off`]],
		"§17 both changed in one body: one audit line per switch, each in its own words");
	w.clock = NOW + 30 * 1000;
	const idleOff = await call(w, "GET", PUBLIC, { token });
	eq([idleOff.status, "idleTrucks" in (idleOff.json || {}), /restford|parkville/i.test(idleOff.text)], [200, false, false], "§17 turned off: the next answer has no idleTrucks key");

	// Turned off where the route can't see it (the stored row changed): the answer still follows the switch at once.
	const direct = await serve(world({ idleFleet: true }));
	const dt = tokenOf(await createLink(direct));
	await idleTo(direct, true);
	const withIdle = await call(direct, "GET", PUBLIC, { token: dt });
	CTL.writeSettings(direct.db, { showDriverAndHours: false, showIdleTrucks: false }, "made_up_admin", NOW);
	direct.clock = NOW + 5 * 1000;
	const reads = direct.sheetReads;
	const cachedOff = await call(direct, "GET", PUBLIC, { token: dt });
	eq([(idleOf(withIdle)?.rows || []).length, "idleTrucks" in (cachedOff.json || {}), direct.sheetReads - reads], [3, false, 0],
		"§17 the stored switch off: the next answer, from the same build, has no idleTrucks key (read at the answer)");

	// A build begun with the switch off and finished after it went on: no list it didn't look for.
	const race = await serve(world({ idleFleet: true }));
	const rt = tokenOf(await createLink(race));
	let release;
	race.sheetGate = new Promise((resolve) => { release = resolve; });
	const pending = call(race, "GET", PUBLIC, { token: rt });
	ok(await waitFor(() => race.sheetReads === 1), "§17 (check) the build has started");
	const raceOn = await idleTo(race, true);
	release();
	race.sheetGate = null;
	const early = await pending;
	eq([raceOn.status, early.status, "idleTrucks" in (early.json || {}), race.idleCalls], [200, 200, false, 0],
		"§17 a build begun before the switch went on: answered without idleTrucks (never an empty list it didn't look for)");
	race.clock = NOW + 5 * 1000;
	const late = await call(race, "GET", PUBLIC, { token: rt });
	eq([(idleOf(late)?.rows || []).length, race.idleCalls], [3, 1], "§17 ...the next request builds with it: the list");

	// The page's own deny-list check covers the idle rows.
	const deny = await serve(world({ idleFleet: true, idlePlaces: { 21: "Carriercodexville, MO" } }));
	const nt = tokenOf(await createLink(deny));
	const denyOff = await call(deny, "GET", PUBLIC, { token: nt });
	await idleTo(deny, true);
	deny.clock = NOW + 5 * 1000;
	const denyOn = await call(deny, "GET", PUBLIC, { token: nt });
	eq([denyOff.status, denyOn.status, denyOn.text], [200, 503, UNAVAILABLE_TEXT], "§17 the connection's own code in an idle truck's town: off 200 (not in the answer), on 503");
	ok(!deny.log.lines.join("\n").toLowerCase().includes(EXACT), "§17 ...the value in no log line");

	// The list unreadable: the load rows still served, the list marked unavailable.
	const broken = await serve(world({ idleFleet: true }));
	const bt = tokenOf(await createLink(broken));
	await idleTo(broken, true);
	const realPrepare = broken.db.prepare.bind(broken.db);
	broken.db.prepare = (sql) => {
		if (/FROM owner_operators WHERE status/.test(sql)) throw new Error("SQLITE_IOERR: made-up disk fault");
		return realPrepare(sql);
	};
	const ba = await call(broken, "GET", PUBLIC, { token: bt });
	broken.db.prepare = realPrepare;
	eq([ba.status, (ba.json && ba.json.rows || []).length, idleOf(ba)], [200, LISTED.length, { available: false, rows: [] }],
		"§17 the trucks without a load unreadable: the load rows served, idleTrucks { available: false, rows: [] }");

	// idleRow() alone: two drivers, and an hours answer carrying more than the clocks.
	if (ok(typeof CTL.idleRow === "function", "§17 the page module exports idleRow()")) {
		const full = { available: true, text: "Drive 1h 0m · Shift 2h 0m · Cycle 3h 0m", needsBreak: false, needsReset: false, drive: "1h 0m", shift: "2h 0m", cycle: "3h 0m", dutyStatus: "Driving", driving: true };
		const two = CTL.idleRow({ unit: "1099", location: "Springfield, IL", lastSeenHours: 2, status: "No load", drivers: ["Abner Madeup", "Zelda Madeup"] }, { names: true, hours: () => full });
		const one = CTL.idleRow({ unit: "1099", location: "Springfield, IL", lastSeenHours: 2, status: "No load", drivers: ["Abner Madeup"] }, { names: true, hours: () => full });
		eq([two.driver, two.hos, Object.keys(one.hos)], ["Abner Madeup / Zelda Madeup", NO_HOURS, ["available", "text", "needsBreak", "needsReset", "drive", "shift", "cycle"]],
			"§17 two drivers: both names, hours not available (never one driver's clocks for the other); one driver: the clocks only");
		eq(CTL.idleRow({ unit: "1099", location: "Location not available", lastSeenHours: 4, status: "No load", drivers: [] }, { names: true }),
			{ driver: "Driver to follow", location: "Location not available", status: "No load", hos: NO_HOURS }, "§17 no place; no name: \"Driver to follow\"; an age handed in is never served");
		eq([CTL.idleRow({ unit: "1099", location: "Springfield, IL", lastSeenHours: 2, status: "No load" }), CTL.idleRow({ unit: UTF, location: "Springfield, IL", status: "No load" })],
			[{ unit: "1099", location: "Springfield, IL", status: "No load" }, { unit: NA, location: "Springfield, IL", status: "No load" }],
			"§17 names off: unit, town, status only; a unit the checks refused reads \"Not available\", never the email's \"Update to follow\"");
	}

	// The day-off rule's state on the settings answer, read-only: in force only while the idle source reads time off.
	const ruleOf = (r) => (r && r.json && r.json.settings ? r.json.settings.dayOffRuleActive : undefined);
	const ruleOff = await blockWorld();
	const ruleOn = await blockWorld({ availabilityOn: true });
	const offList = await call(ruleOff, "GET", ADMIN, { user: SA });
	const onList = await call(ruleOn, "GET", ADMIN, { user: SA });
	const onPut = await idleTo(ruleOn, true);
	eq([ruleOf(offList), ruleOf(onList), ruleOf(onPut), ruleOn.seen.idleMade && ruleOn.seen.idleMade.readsTimeOff], [false, true, true, true],
		"§17 dayOffRuleActive: false while the availability flag is off, true while it is on, on the list and on a switch's save alike");
	const ruleWrite = await call(ruleOn, "PUT", SETTINGS_PATH, { user: SA, body: { dayOffRuleActive: false } });
	eq([ruleWrite.status, ruleWrite.json && ruleWrite.json.code, ruleWrite.json && ruleWrite.json.field, ruleOf(await call(ruleOn, "GET", ADMIN, { user: SA }))],
		[400, "INVALID_SETTINGS", "dayOffRuleActive", true], "§17 ...read-only: a body naming it is refused 400, and it is unchanged");
	const noIdle = world({ page: false });
	noIdle.page = CTL.create({ db: noIdle.db, enabled: true, digest: noIdle.job, logAudit: noIdle.H.logAudit, now: () => noIdle.clock, log: noIdle.log });
	await serve(noIdle);
	eq(ruleOf(await call(noIdle, "GET", ADMIN, { user: SA })), false, "§17 ...false with no trucks-without-a-load source at all");

	// The Super Admin screen: the second switch asks before it turns on and saves its own key alone.
	let screen = "";
	try { screen = fs.readFileSync(path.join(ROOT, "client", "src", "views", "CustomerTrackLinksView.vue"), "utf8"); } catch { screen = ""; }
	eq([
		/:checked="settings\.showIdleTrucks"[\s\S]{0,80}@change="onSwitch\('showIdleTrucks', \$event\)"/.test(screen),
		/showIdleTrucks: \{\s*ask: 'idleOn',/.test(screen) && /idleOn: \{\s*title: 'Show trucks without a load\?'/.test(screen),
		/if \(want\) ask\(SWITCHES\[key\]\.ask\)\s*else saveSwitch\(key, false\)/.test(screen),
		/api\.put\(SETTINGS, \{ \[key\]: on \}\)/.test(screen),
		/showIdleTrucks: Boolean\(s && s\.showIdleTrucks === true\)/.test(screen),
	], [true, true, true, true, true], "§17 the screen: a second switch that asks before turning on (its own confirmation), turns off at once, and sends its own key alone");
}

// ------------------------------------------------------------------ §18
async function reviewChecks() {
	section("§18 three cases from the owner's review of this page");
	const w = await serve(world());
	const token = tokenOf(await createLink(w));
	const r = await call(w, "GET", PUBLIC, { token });
	const rows = (r.json && r.json.rows) || [];
	// 1. An In Transit load read as "the truck is at the receiver": the Status cell is the Job Status.
	const inTransit = rowOf(r, "100000001") || {};
	eq([inTransit.statusClass, inTransit.cells && inTransit.cells.status, inTransit.destination, inTransit.deliveryAppointment],
		["in_transit", "In Transit", "Dropville, IL", "Dec 4, 2:00 PM CST"], "§18 1. In Transit: the Status cell says \"In Transit\", with the receiver's town and appointment for the line \"In Transit to ...\"");
	eq(rows.map((x) => x.cells.status), ["In Transit", "In Transit", "Heading to Shipper", "At Shipper", "Loading", "Assigned", "Dispatched", "Dispatched"],
		"§18 1. ...every row: the dashboard's own Job Status, never the email's \"Assigned\" for a load already heading to or at the shipper");
	// 2. "(loaded)" on rows still before pickup.
	eq(rows.filter((x) => x.statusClass !== "in_transit").map((x) => x.cells.miles), ["After pickup", "After pickup", "After pickup", "After pickup", "After pickup", "After pickup"],
		"§18 2. before In Transit: miles \"After pickup\" on every row");
	ok(!/\(loaded\)/.test(r.text), "§18 2. ...and \"(loaded)\" nowhere in the answer");
	// 3. A truck parked 4 h 30 min (the In Transit load's), last reported stopped.
	const pw = await serve(world({ ages: { 1: 270 }, speeds: { 1: 0 } }));
	const pt = tokenOf(await createLink(pw));
	const pa = await call(pw, "GET", PUBLIC, { token: pt });
	const parked = rowOf(pa, "100000001") || {};
	eq([parked.cells, parked.position, parked.movement, parked.onTime, "stale" in parked, "fixAgeMinutes" in parked],
		[{ load: "100000001", unit: "104", status: "In Transit", location: "Sampleton, IA", miles: "287", eta: "Stopped · 4h 15m drive left", notes: "" }, null, "stopped", null, false, false],
		"§18 3. parked 4 h 30 min, reported stopped: its town, the miles and the drive left, \"stopped\", never \"on time\"; no point past 3 hours, no stale mark, no age");
	ok(!NEVER_ON_PAGE_RE.test(pa.text), "§18 3. ...no \"Update to follow\", stale mark or age anywhere in the answer", (pa.text.match(NEVER_ON_PAGE_RE) || [])[0]);
	eq(pw.routeCalls.filter((c) => c.load === "100000001").map((c) => c.leg), ["delivery"], "§18 3. ...the truck's leg to the receiver asked from that position (for the drive left)");
	// 4. A parked truck shown with a clock-time ETA as if it were driving: "Stopped" and the drive left, table and panel alike.
	ok(!/Today|Tomorrow/.test(parked.cells ? parked.cells.eta : "Today"), "§18 4. a truck reported stopped: no clock-time ETA (the panel shows the same ETA cell)");
	pw.clock = NOW + 6 * MIN;
	const later = rowOf(await call(pw, "GET", PUBLIC, { token: pt }), "100000001") || {};
	eq([later.cells && later.cells.eta, pw.routeCalls.filter((c) => c.load === "100000001").length], ["Stopped · 4h 15m drive left", 1],
		"§18 4. ...6 minutes later, the leg reused: the drive left doesn't count down while the truck stands");

	// 5. A line from the truck starts at its fix: past 3 hours (no point served) no truck line either.
	const lw = await serve(world({ ages: { 1: 270, 2: 270 }, speeds: { 1: 0, 2: 0 } }));
	const lt = tokenOf(await createLink(lw));
	const la = await call(lw, "GET", PUBLIC, { token: lt });
	const lineRows = ["100000001", "100000002"].map((id) => rowOf(la, id) || {});
	eq(lineRows.map((x) => [x.position, (x.route || []).map((l) => l.leg)]), [[null, []], [null, ["loaded"]]],
		"§18 5. parked 4 h 30 min: In Transit serves no line to the receiver, Heading to Shipper only the shipper-to-receiver haul; neither a point");
	eq(lw.routeCalls.filter((c) => ["100000001", "100000002"].includes(c.load)).map((c) => `${c.load} ${c.leg}`).sort(), ["100000001 delivery", "100000002 loaded", "100000002 pickup"],
		"§18 5. ...the truck legs are still asked, for the drive left and the drive to pickup");
	let decode = null;
	try { decode = (await import(pathToFileURL(CLIENT_POLYLINE).href)).decodePolyline; } catch { decode = null; }
	const fixesAt = [FLEET[1], FLEET[2]].map(([, , , , lat, lng]) => ({ lat, lng }));
	const served = ((la.json && la.json.rows) || []).flatMap((x) => (x.route || []).flatMap((l) => (decode ? decode(l.path) : [])));
	ok(typeof decode === "function" && served.length > 0 && !served.some((p) => fixesAt.some((f) => Math.abs(p.lat - f.lat) < 1e-3 && Math.abs(p.lng - f.lng) < 1e-3)),
		"§18 5. ...no decoded point of any served line lies at a parked truck's fix", served.length);
	ok(!fixesAt.some((f) => la.text.includes(String(f.lat)) && la.text.includes(String(f.lng))), "§18 5. ...nor the fix's coordinates as text");
	const mw = await serve(world({ ages: { 1: 125 } }));
	const mt = tokenOf(await createLink(mw));
	const moving = rowOf(await call(mw, "GET", PUBLIC, { token: mt }), "100000001") || {};
	eq([moving.cells && moving.cells.location, moving.cells && moving.cells.eta, moving.cells && moving.cells.miles, moving.position, moving.movement],
		["Sampleton, IA", NA, NA, { lat: 41.52, lng: -90.58 }, null], "§18 3. a moving fix 2 h 5 min old: its town and point, but no ETA or miles measured from where it was");
	eq(mw.routeCalls.filter((c) => c.load === "100000001").length, 0, "§18 3. ...and no Routes call for it");

	// 6. The Status is the value the dashboard's Active Loads JOB STATUS column shows: the same cell, the same words.
	const sheetStatus = Object.fromEntries(LISTED.map(([id, status]) => [id, status]));
	eq(rows.map((x) => [x.cells.load, x.cells.status]), rows.map((x) => [x.cells.load, sheetStatus[x.cells.load]]),
		"§18 6. each row's Status is its Job Status cell as written: In Transit, Heading to Shipper, At Shipper, Loading, Assigned, Dispatched (one case per value)");
	const vocab = (/const STATUS_OVERRIDE_ALLOWED = (\[[^\]]{1,400}\]);/.exec(SRC) || [])[1];
	const pageWords = Array.isArray(D.JOB_STATUSES) ? D.JOB_STATUSES : [];
	eq(pageWords.length === 6 && pageWords.filter((s) => s !== "Assigned").every((s) => vocab && JSON.parse(vocab).includes(s)) && /Update Job Status to "Assigned"/.test(SRC), true,
		"§18 6. ...the page's words are the app's own Job Status vocabulary (server.js STATUS_OVERRIDE_ALLOWED, plus the driver's accept's \"Assigned\")");
	let active = "";
	try { active = fs.readFileSync(path.join(ROOT, "client", "src", "components", "dashboard", "ActiveLoadsTab.vue"), "utf8"); } catch { active = ""; }
	eq([/const statusCol = computed\(\(\) => props\.headers\.find\(h => \/status\/i\.test\(h\)\) \|\| ''\)/.test(active), /function getCurrentStatus\(j\) \{ return statusCol\.value \? \(j\[statusCol\.value\] \|\| ''\) : '' \}/.test(active)],
		[true, true], "§18 6. ...(check) the dashboard prints that column's cell unchanged, the column the digest reads when it is the sheet's status column");

	// 7. A truck with no driver never appears: not as a load's truck, not among the trucks without a load.
	const nd = await serve(world({ idleFleet: true, sheet: SHEET([["100000016", "In Transit", null]]) }));
	nd.db.prepare("INSERT INTO trucks (id, unit_number, routemate_vehicle_id) VALUES (24, '1024', 'RM-MADEUP-24')").run();
	nd.db.prepare("INSERT INTO eld_device_assignments (truck_id, routemate_vehicle_id, assigned_from, assigned_until, assigned_by) VALUES (24, 'RM-MADEUP-24', '2026-11-01T00:00:00.000Z', '', 'made_up_admin')").run();
	nd.db.prepare(`INSERT INTO routemate_telemetry (routemate_vehicle_id, latitude, longitude, speed, location_date_ms, dropped_reason, source, geocoded_location, fetched_at)
		VALUES ('RM-MADEUP-24', 39.9, -96.1, 0, ?, '', 'routemate', 'Driverlessville, KS', ?)`).run(NOW - 10 * MIN, sqliteStamp(NOW - 10 * MIN + 30 * 1000));
	const ndt = tokenOf(await createLink(nd));
	await idleTo(nd, true);
	nd.clock = NOW + 5 * 1000;
	const withDriver = await call(nd, "GET", PUBLIC, { token: ndt });
	ok((idleOf(withDriver)?.rows || []).some((x) => x.unit === "1022"), "§18 7. (check) truck 1022 with its driver is among the trucks without a load", idleOf(withDriver));
	// Truck 1022's driver taken off it: the same truck, now with no driver.
	nd.db.prepare("UPDATE truck_assignments SET end_date = '2026-12-03' WHERE truck_id = 22").run();
	await switchTo(nd, true);
	nd.clock = NOW + 2 * MIN;
	const nda = await call(nd, "GET", PUBLIC, { token: ndt });
	const blank = rowOf(nda, "100000016") || {};
	eq([nda.status, blank.cells && blank.cells.driver, blank.cells && blank.cells.unit, blank.cells && blank.cells.location, blank.position],
		[200, "Driver to follow", undefined, NO_TOWN, null], "§18 7. a load with a blank Driver cell: no truck, no town, no point");
	eq([(idleOf(nda)?.rows || []).map((x) => x.driver), /1022|1024|restford|driverlessville|39\.9|-96\.1|38\.9|-97\.6/i.test(nda.text)],
		[["Ignatius Idledriver", "Cornelius Yarddriver"], false], "§18 7. a truck with no driver (1022 once its driver is off it, and 1024 that never had one): never among the trucks without a load, nor anywhere in the answer");
}

// ------------------------------------------------------------------ §19
const driversTo =(w, drivers, { user = SA, headers } = {}) => call(w, "PUT", DRIVERS_PATH, { user, body: { customer: "chr", drivers }, ...(headers ? { headers } : {}) });
const idleUnits = (r) => (idleOf(r)?.rows || []).map((x) => x.unit);
const idleDrivers = (r) => (idleOf(r)?.rows || []).map((x) => x.driver);
const driverAudits = (w) => audits(w).filter((a) => a.action === "customer_track_link_drivers").map((a) => [a.entity, a.entity_id, a.details]);
const LIST_PREFIX = "customer_track_links.drivers.";
const LIST_KEY = `${LIST_PREFIX}chr`;
const listRow = (w) => w.db.prepare("SELECT value, updated_by FROM app_settings WHERE key = ?").get(LIST_KEY);
// The list as stored, written where no route sees it.
const storeList = (w, drivers) => w.db.prepare(`INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'made_up_admin')
	ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`).run(LIST_KEY, JSON.stringify({ drivers }), new Date(NOW).toISOString());
const IGNATIUS = IDLE_FLEET[21][0];
const WINIFRED = IDLE_FLEET[22][0];
const CORNELIUS = IDLE_FLEET[23][0];
const byNameLower = (a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0);
const AUDIT_HEAD = "C.H. Robinson drivers on the tracking link";

async function driverListChecks() {
	section("§19 the drivers each customer link shows");
	ok(DRIVERLIST !== null, "§19 lib/customer-track-drivers.js exists (each customer's driver list)");
	const w = await serve(world({ idleFleet: true, hos: { clocks: [...CLOCKS, IDLE_CLOCK] } }));
	const samples = ["  Abner   Madeup ", "ABNER MADEUP", "abner\tmadeup", "", null, undefined, "Zelda O'Madeup-Smith"];
	if (DRIVERLIST) {
		eq(samples.map((s) => DRIVERLIST.nameKey(s)), samples.map((s) => w.H.normalizeDriverName(s)), "§19 names compare as server.js normalizeDriverName() compares them");
		const isChr = (c) => c === "chr";
		eq([DRIVERLIST.nameKey("José  MADEUP") === DRIVERLIST.nameKey("josé madeup"), DRIVERLIST.listPatch({ customer: "chr", drivers: ["Zoë Madeup"] }, isChr).drivers],
			[true, ["Zoë Madeup"]], "§19 ...after NFC: an accent typed composed or decomposed is one name, and a saved name is kept composed");
	}
	w.db.prepare("UPDATE drivers_directory SET status = 'inactive' WHERE driver_name = ?").run(FLEET[8][0]);
	const token = tokenOf(await createLink(w));
	await idleTo(w, true);
	w.clock = NOW + 5 * 1000;
	const all = await call(w, "GET", PUBLIC, { token });
	const d0 = (await call(w, "GET", ADMIN, { user: SA })).json?.drivers;
	eq([d0 && d0.mode, d0 && d0.chosen, idleUnits(all)], ["every", [], ["1022", "1021", "1023"]],
		"§19 no list saved (as at deploy): the screen reads every driver, and the page lists every truck without a load, as before");
	const active = [...Object.values(FLEET).slice(0, 7), [NO_TRUCK], ...Object.values(IDLE_FLEET)].map(([n]) => n).sort(byNameLower);
	eq(d0 && d0.options, active.map((name) => ({ name, active: true })), "§19 the picker's choices: the drivers directory's active drivers, in name order (an inactive one isn't offered)");

	w.notified.length = 0;
	const refused = [];
	for (const u of [DISP, DRIVER, INVESTOR, null]) refused.push((await driversTo(w, [IGNATIUS], { user: u })).status);
	const cross = await driversTo(w, [IGNATIUS], { headers: { "sec-fetch-site": "cross-site" } });
	const noXrw = await driversTo(w, [IGNATIUS], { headers: { "X-Requested-With": "" } });
	eq([...refused, cross.status, noXrw.status], [403, 403, 403, 401, 403, 403],
		"§19 PUT the list: a Dispatcher, Driver or Investor 403, signed out 401, cross-site or without X-Requested-With 403");
	const tooLong = `${"A".repeat(30)} ${"B".repeat(31)}`;
	const bad = [];
	for (const body of [
		[IGNATIUS],
		{ customer: "chr", drivers: [IGNATIUS], extra: true },
		{ drivers: [IGNATIUS] },
		{ customer: "made-up-broker", drivers: [IGNATIUS] },
		{ customer: "chr" },
		{ customer: "chr", drivers: IGNATIUS },
		{ customer: "chr", drivers: [IGNATIUS, 7] },
		{ customer: "chr", drivers: ["Call 555-0142 after 6"] },
		{ customer: "chr", drivers: [tooLong] },
		{ customer: "chr", drivers: Array.from({ length: 501 }, (_, i) => `Made Up Driver ${"x".repeat(i % 9)}`) },
		{ customer: "chr", drivers: [IGNATIUS, "Zachary Notadriver"] },
		{ customer: "chr", drivers: [FLEET[8][0]] },
	]) {
		const r = await call(w, "PUT", DRIVERS_PATH, { user: SA, body });
		bad.push([r.status, r.json && r.json.code, r.json && r.json.field]);
	}
	const badDrivers = [400, "INVALID_DRIVERS", "drivers"];
	eq(bad, [[400, "INVALID_DRIVERS", null], [400, "INVALID_DRIVERS", "extra"], [400, "INVALID_DRIVERS", "customer"], [400, "INVALID_DRIVERS", "customer"],
		badDrivers, badDrivers, badDrivers, badDrivers, badDrivers, badDrivers, badDrivers, badDrivers],
	"§19 ...an object of customer and drivers only, a known customer, drivers a list (at most 500) of names the page could show, each one the list offers (not a stranger, not an inactive driver), or null: else 400 naming the field");
	eq([listRow(w), driverAudits(w).length, w.notified.length], [undefined, 0, 0], "§19 ...none of them saved a list, wrote an audit row or told a screen");

	const saved = await driversTo(w, [WINIFRED, IGNATIUS, "IGNATIUS   IDLEDRIVER"]);
	eq(saved.json?.drivers && [saved.status, saved.json.changed, saved.json.drivers.mode, saved.json.drivers.chosen, saved.json.drivers.updatedBy],
		[200, true, "list", [IGNATIUS, WINIFRED], SA.username], "§19 a Super Admin saves a list: 200; one entry per driver (case and spaces aside), in name order");
	eq(driverAudits(w), [["customer_track_link", "drivers", `${AUDIT_HEAD}: every driver -> 2 chosen (added ${IGNATIUS}, ${WINIFRED})`]], "§19 ...audited, naming who was added");
	eq(w.notified, ["customer-track-links"], "§19 ...and open Super Admin screens told");
	w.clock = NOW + 10 * 1000;
	const reads = w.sheetReads;
	const narrowed = await call(w, "GET", PUBLIC, { token });
	eq([narrowed.status, idleUnits(narrowed), w.sheetReads - reads], [200, ["1022", "1021"], 0],
		"§19 the saved list filters the idle list: the next answer, from the same build, lists only the trucks of drivers on it");
	eq(narrowed.json && narrowed.json.rows, all.json && all.json.rows, "§19 ...the loads table exactly as before: the customer's own loads, whoever drives them");
	ok(!/1023/.test(narrowed.text), "§19 ...a truck whose driver isn't on the list: not in the answer at all");
	await switchTo(w, true);
	w.clock = NOW + 15 * 1000;
	const named = await call(w, "GET", PUBLIC, { token });
	eq(idleDrivers(named), [WINIFRED, IGNATIUS], "§19 names on: only the listed drivers are named under Trucks without a load");
	eq([/cornelius|yarddriver/i.test(named.text), (named.json?.rows || []).length, (named.json?.rows || []).some((x) => x.driver === FLEET[1][0])], [false, LISTED.length, true],
		"§19 ...a driver off the list is named nowhere, and every load row still names its own driver, listed or not");
	const again = await driversTo(w, [IGNATIUS, WINIFRED]);
	eq([again.status, again.json && again.json.changed, driverAudits(w).length], [200, false, 1], "§19 the same list again: no change, no second audit row");

	const stored = JSON.stringify(listRow(w));
	const regen = await createLink(w, { regenerate: true });
	const t2 = tokenOf(regen);
	w.clock = NOW + 20 * 1000;
	const afterRegen = await call(w, "GET", PUBLIC, { token: t2 });
	const oldToken = await call(w, "GET", PUBLIC, { token });
	eq([regen.status, oldToken.status, idleDrivers(afterRegen), JSON.stringify(listRow(w)) === stored], [201, 404, [WINIFRED, IGNATIUS], true],
		"§19 the list survives Regenerate: the new link shows the same drivers (the list is the customer's, not the link's); the old link is refused");
	await call(w, "POST", `${ADMIN}/${regen.json.link.id}/revoke`, { user: SA });
	const t3 = tokenOf(await createLink(w));
	w.clock = NOW + 25 * 1000;
	eq([idleDrivers(await call(w, "GET", PUBLIC, { token: t3 })), (await call(w, "GET", ADMIN, { user: SA })).json?.drivers?.chosen], [[WINIFRED, IGNATIUS], [IGNATIUS, WINIFRED]],
		"§19 ...and a revoke and a new link: the same list, on the page and on the screen");

	storeList(w, [CORNELIUS]);
	w.clock = NOW + 26 * 1000;
	eq(idleDrivers(await call(w, "GET", PUBLIC, { token: t3 })), [CORNELIUS], "§19 the stored list changed where no route sees it: the next answer follows it (read at the answer)");
	w.db.prepare("UPDATE drivers_directory SET status = 'inactive' WHERE driver_name = ?").run(CORNELIUS);
	const inactive = (await call(w, "GET", ADMIN, { user: SA })).json?.drivers;
	const keepListed = await driversTo(w, [CORNELIUS]);
	const addInactive = await driversTo(w, [CORNELIUS, FLEET[8][0]]);
	w.db.prepare("UPDATE drivers_directory SET status = 'active' WHERE driver_name = ?").run(CORNELIUS);
	eq(inactive && inactive.options.filter((o) => o.name === CORNELIUS), [{ name: CORNELIUS, active: false }],
		"§19 a listed driver who is no longer active stays a choice, marked inactive, so the list can be changed");
	eq([keepListed.status, keepListed.json && keepListed.json.changed, addInactive.status, addInactive.json && addInactive.json.code],
		[200, false, 400, "INVALID_DRIVERS"], "§19 ...a save may keep that driver (already on the list), but not add an inactive one who isn't");

	const cleared = await driversTo(w, null);
	w.clock = NOW + 30 * 1000;
	const back = await call(w, "GET", PUBLIC, { token: t3 });
	eq([cleared.status, cleared.json?.drivers?.mode, driverAudits(w).map((a) => a[2]).pop(), JSON.parse(listRow(w).value), idleDrivers(back)],
		[200, "every", `${AUDIT_HEAD}: 1 chosen -> every driver`, { drivers: null }, [WINIFRED, IGNATIUS, CORNELIUS]], "§19 cleared with null: every driver again, audited");

	for (const [label, value] of [["text that isn't JSON", "{not json"], ["drivers that aren't a list", '{"drivers":"Made Up"}'], ["a number among the names", `{"drivers":["${IGNATIUS}",7]}`],
		["no drivers key", "{}"], ["a bare list", `["${IGNATIUS}"]`]]) {
		w.db.prepare("UPDATE app_settings SET value = ? WHERE key = ?").run(value, LIST_KEY);
		w.clock += 1000;
		const r = await call(w, "GET", PUBLIC, { token: t3 });
		const v = (await call(w, "GET", ADMIN, { user: SA })).json?.drivers;
		eq([r.status, idleOf(r), (r.json?.rows || []).length, v && v.mode], [200, { available: false, rows: [] }, LISTED.length, "unreadable"],
			`§19 a stored list that can't be read (${label}): no truck without a load (never every driver), the loads still served, the screen told`);
	}
	storeList(w, [IGNATIUS, WINIFRED, CORNELIUS]);
	const realPrepare = w.db.prepare.bind(w.db);
	w.db.prepare = (sql) => {
		const st = realPrepare(sql);
		if (!/FROM app_settings WHERE key/.test(sql)) return st;
		return {
			get: (k) => { if (String(k).startsWith(LIST_PREFIX)) throw new Error("SQLITE_IOERR: made-up disk fault"); return st.get(k); },
			run: (...a) => st.run(...a),
			all: (...a) => st.all(...a),
		};
	};
	w.clock += 1000;
	const faulted = await call(w, "GET", PUBLIC, { token: t3 });
	w.db.prepare = realPrepare;
	w.clock += 1000;
	const healed = await call(w, "GET", PUBLIC, { token: t3 });
	eq([faulted.status, idleOf(faulted), idleDrivers(healed)], [200, { available: false, rows: [] }, [WINIFRED, IGNATIUS, CORNELIUS]],
		"§19 a failed read of the list: no truck without a load that answer; the next read lists them again");

	const tokens = [token, t2, t3];
	const secrets = [...tokens, ...tokens.map(sha256)];
	const settingsAnswer = await call(w, "GET", ADMIN, { user: SA });
	const texts = [settingsAnswer.text, saved.text, cleared.text, JSON.stringify(audits(w)), w.log.lines.join("\n")];
	ok(Boolean(settingsAnswer.json?.drivers) && texts.every((t) => secrets.every((s) => !t.includes(s))),
		"§19 the settings answer (with its driver list), the list's save answers, the audit rows and the log: no token and no hash");

	// Two drivers on one truck, one on the list: listed, naming that one only.
	if (DRIVERLIST) {
		const team = DRIVERLIST.narrowIdle({ available: true, trucks: [
			{ unit: "1099", location: "Springfield, IL", lastSeenHours: 2, status: "No load", drivers: ["Abner Madeup", "Zelda Madeup"] },
			{ unit: "1098", location: "Peoria, IL", lastSeenHours: 1, status: "No load", drivers: ["Cyrus Madeup"] },
			{ unit: "1097", location: "Location not available", lastSeenHours: null, status: "No load", drivers: [] },
		] }, { mode: "list", drivers: ["zelda  MADEUP"] });
		eq([team.available, team.trucks.map((t) => [t.unit, t.drivers])], [true, [["1099", ["Zelda Madeup"]]]],
			"§19 a truck with two drivers, one listed: listed, naming that one; a truck with no listed driver, or no named driver: not listed");
		const zelda = { available: true, text: "Drive 1h 0m · Shift 2h 0m · Cycle 3h 0m", needsBreak: false, needsReset: false, drive: "1h 0m", shift: "2h 0m", cycle: "3h 0m" };
		const oneRow = CTL.idleRow(team.trucks[0], { names: true, hours: (n) => (n === "Zelda Madeup" ? zelda : null) });
		eq([oneRow.driver, oneRow.hos && oneRow.hos.available], ["Zelda Madeup", true], "§19 ...with one driver left, that driver's own hours");
		const sample = { available: true, trucks: [] };
		eq([DRIVERLIST.narrowIdle(sample, { mode: "every", drivers: null }) === sample, DRIVERLIST.narrowIdle({ available: false }, { mode: "list", drivers: ["Zelda Madeup"] })],
			[true, { available: false }], "§19 no list: the build's list untouched; a list never makes an unavailable list available");
	}

	// The page's own deny-list check runs on the narrowed answer.
	const deny = await serve(world({ idleFleet: true, idlePlaces: { 21: "Carriercodexville, MO" } }));
	const dt = tokenOf(await createLink(deny));
	await idleTo(deny, true);
	await driversTo(deny, [WINIFRED]);
	deny.clock = NOW + 5 * 1000;
	const withoutIt = await call(deny, "GET", PUBLIC, { token: dt });
	await driversTo(deny, [WINIFRED, IGNATIUS]);
	deny.clock = NOW + 10 * 1000;
	const withIt = await call(deny, "GET", PUBLIC, { token: dt });
	eq([withoutIt.status, idleUnits(withoutIt), withIt.status, withIt.text], [200, ["1022"], 503, UNAVAILABLE_TEXT],
		"§19 the deny-list check covers the narrowed list: the connection's code in a truck off the list is never served (200); on the list, 503");

	// The directory spells a listed driver another way (case and spaces): still one driver.
	const sp = await serve(world({ idleFleet: true }));
	const spt = tokenOf(await createLink(sp));
	await idleTo(sp, true);
	await driversTo(sp, [IGNATIUS, WINIFRED]);
	sp.db.prepare("UPDATE drivers_directory SET driver_name = ? WHERE driver_name = ?").run("IGNATIUS  IdleDriver", IGNATIUS);
	const respelled = (await call(sp, "GET", ADMIN, { user: SA })).json?.drivers;
	const ignatiusChoices = (v) => (v?.options || []).filter((o) => o.name.toLowerCase().replace(/\s+/g, " ") === "ignatius idledriver");
	eq([respelled?.chosen, ignatiusChoices(respelled)], [["IGNATIUS IdleDriver", WINIFRED], [{ name: "IGNATIUS IdleDriver", active: true }]],
		"§19 a listed driver the directory now spells otherwise (case and spaces): the screen gets the list in the spelling its one choice has");
	sp.clock = NOW + 5 * 1000;
	eq(idleUnits(await call(sp, "GET", PUBLIC, { token: spt })), ["1022", "1021"], "§19 ...the page still lists that driver's truck");
	await driversTo(sp, [WINIFRED]);
	sp.clock = NOW + 10 * 1000;
	const dropped = await call(sp, "GET", PUBLIC, { token: spt });
	const again2 = await driversTo(sp, ["ignatius   IDLEDRIVER", WINIFRED]);
	sp.clock = NOW + 15 * 1000;
	eq([idleUnits(dropped), again2.status, again2.json?.drivers?.chosen, idleUnits(await call(sp, "GET", PUBLIC, { token: spt }))],
		[["1022"], 200, ["IGNATIUS IdleDriver", WINIFRED], ["1022", "1021"]],
		"§19 ...left off, the truck goes; sent again in any case or spacing, it is the driver the list offers and comes back, shown in the offered spelling");
	sp.db.prepare("INSERT INTO drivers_directory (driver_name, phone) VALUES (?, ?)").run("Zoë Madeup", PHONE);
	sp.db.prepare("INSERT INTO drivers_directory (driver_name, phone) VALUES (?, ?)").run("René Madeup", PHONE);
	const nfc = await driversTo(sp, ["Zoë Madeup", "René Madeup", WINIFRED]);
	eq([nfc.status, JSON.parse(listRow(sp).value).drivers, (nfc.json?.drivers?.options || []).filter((o) => /Madeup$/.test(o.name)).map((o) => o.name)],
		[200, ["René Madeup", WINIFRED, "Zoë Madeup"], ["René Madeup", "Zoë Madeup"]],
		"§19 an accent typed composed or decomposed, in the directory or the save: the same driver, offered and kept composed (NFC)");
}

// ------------------------------------------------------------------ §20
const previewOf = (w, user = SA) => call(w, "GET", PREVIEW, { user });
async function rolesRefused(w) {
	const out = [];
	for (const u of [DISP, DRIVER, INVESTOR, null]) {
		const r = await previewOf(w, u);
		out.push(r.status, /100000001|rows/.test(r.text));
	}
	return out;
}
const REFUSED = [403, false, 403, false, 403, false, 401, false];

async function previewChecks() {
	section("§20 the Super Admin preview of the customer's page");
	const w = await serve(world({ idleFleet: true }));
	const none = await previewOf(w);
	eq([none.status, none.json && none.json.code, none.cache, await rolesRefused(w)], [404, "NO_ACTIVE_LINK", "no-store", REFUSED],
		"§20 no active link: a Super Admin is told so (404 NO_ACTIVE_LINK); the preview route refuses a Dispatcher, Driver or Investor (403) and a signed-out caller (401)");
	const made = await createLink(w);
	const token = tokenOf(made);
	const usedAt = () => w.db.prepare("SELECT last_used_at FROM customer_track_links WHERE id = ?").get(made.json.link.id).last_used_at;
	const first = await previewOf(w);
	const usedAfterPreview = usedAt();
	const pub = await call(w, "GET", PUBLIC, { token });
	eq([first.status, first.text === pub.text, (first.json?.rows || []).length, first.cache], [200, true, LISTED.length, "no-store"],
		"§20 a Super Admin's preview: 200, byte for byte the answer the customer's link gets (the same build), never cached");
	eq([usedAfterPreview, usedAt() !== ""], ["", true], "§20 ...it records no use of the link (\"Last opened\" stays the customer's)");
	ok(![token, sha256(token), String(made.json.link.id && `"id":${made.json.link.id}`)].some((s) => first.text.includes(s)), "§20 ...no token, no hash and no link id in the preview's answer");
	eq(await rolesRefused(w), REFUSED, "§20 with a link: still 403 for every other role and 401 signed out, none shown a row");

	await switchTo(w, true);
	await idleTo(w, true);
	await driversTo(w, [WINIFRED]);
	w.clock = NOW + 5 * 1000;
	const p2 = await previewOf(w);
	const pub2 = await call(w, "GET", PUBLIC, { token });
	eq([p2.status, p2.text === pub2.text, idleDrivers(p2)], [200, true, [WINIFRED]], "§20 the same switches and driver list: names, trucks without a load, only the listed driver");

	await call(w, "POST", `${ADMIN}/${made.json.link.id}/revoke`, { user: SA });
	const gone = await previewOf(w);
	const t2 = tokenOf(await createLink(w));
	w.clock = NOW + 10 * 1000;
	const p3 = await previewOf(w);
	const pub3 = await call(w, "GET", PUBLIC, { token: t2 });
	eq([gone.status, gone.json && gone.json.code, p3.status, p3.text === pub3.text], [404, "NO_ACTIVE_LINK", 200, true],
		"§20 revoked: no active link (404); a new link: the preview follows it");

	// Revoked while its page was being built: the preview's own 404.
	const race = await serve(world());
	const rm = await createLink(race);
	let release = null;
	race.sheetGate = new Promise((resolve) => { release = resolve; });
	const pending = previewOf(race);
	ok(await waitFor(() => race.sheetReads === 1), "§20 (check) the build has started");
	CTL.revokeLink(race.db, rm.json.link.id, "made_up_admin", NOW);
	release();
	race.sheetGate = null;
	const raced = await pending;
	eq([raced.status, raced.json && raced.json.code], [404, "NO_ACTIVE_LINK"], "§20 a link revoked while the preview's page was built: 404 NO_ACTIVE_LINK");
	const regenRace = await serve(world());
	await createLink(regenRace);
	let go = null;
	regenRace.sheetGate = new Promise((resolve) => { go = resolve; });
	const waiting = previewOf(regenRace);
	ok(await waitFor(() => regenRace.sheetReads === 1), "§20 (check) the preview's build has started");
	const newer = await createLink(regenRace, { regenerate: true });
	go();
	regenRace.sheetGate = null;
	const afterRegen = await waiting;
	const pubNewer = await call(regenRace, "GET", PUBLIC, { token: tokenOf(newer) });
	eq([newer.status, afterRegen.status, afterRegen.text === pubNewer.text], [201, 200, true],
		"§20 a Regenerate while the preview's page was built: the preview answers for the new active link, as the customer's new link gets it");

	const off = await serve(world({ enabled: false }));
	CTL.createLink(off.db, "chr", "made_up_admin", NOW);
	const offSa = await previewOf(off);
	eq([offSa.status, offSa.json && offSa.json.code, await rolesRefused(off), off.sheetReads], [404, "FEATURE_OFF", REFUSED, 0],
		"§20 the links switched off on the server: 404 FEATURE_OFF, after the role gate; nothing built");
	const noDeny = await serve(world({ denyList: "" }));
	const nt = tokenOf(await createLink(noDeny));
	const pNo = await previewOf(noDeny);
	const pubNo = await call(noDeny, "GET", PUBLIC, { token: nt });
	eq([pNo.status, pNo.text, pubNo.text], [503, UNAVAILABLE_TEXT, UNAVAILABLE_TEXT], "§20 no deny list loaded: the customer's 503, as the customer gets it");

	if (!ok(BLOCK !== null, "§20 server.js has one <customer-track-links-wiring> block")) return;
	const bw = await blockWorld();
	const stack = routeStack(bw.app, "get", PREVIEW);
	ok(stack.length === 3 && typeof stack[1].resetKey === "function" && stack[2].name === "customerTrackLinkPreview",
		"§20 server.js's block: the role gate, then the preview's own limiter, then the answer", stack.map((h) => h.name));
	const limited = [];
	for (let i = 0; i < 11; i++) limited.push((await previewOf(bw)).status);
	const overLimit = await previewOf(bw);
	const otherAdmin = await previewOf(bw, { ...SA, id: 5, username: "made_up_admin_two" });
	const dispatcher = [];
	for (let i = 0; i < 12; i++) dispatcher.push((await previewOf(bw, DISP)).status);
	eq([limited.slice(0, 10).every((s) => s === 404), limited[10], overLimit.json && overLimit.json.code, otherAdmin.status, [...new Set(dispatcher)]],
		[true, 429, "PREVIEW_RATE_LIMITED", 404, [403]],
		"§20 ...10 previews a minute for each Super Admin, then 429; another Super Admin has their own; a Dispatcher is refused before the limiter, never 429");
	const fixture = fs.readFileSync(path.join(__dirname, "fixtures", "route-snapshot.txt"), "utf8").split("\n");
	eq([fixture.filter((l) => /^GET \/api\/admin\/customer-track-links\/preview · anon@[0-9a-f]{12} · limiter · customerTrackLinkPreview@[0-9a-f]{12} · \(lib mount\)/.test(l)).length,
		fixture.filter((l) => /^PUT \/api\/admin\/customer-track-links\/drivers · anon@[0-9a-f]{12} · crossSiteGuardMiddleware@[0-9a-f]{12} · customerTrackLinkDrivers@[0-9a-f]{12} · \(lib mount\)/.test(l)).length],
	[1, 1], "§20 the route snapshot: the preview behind the role gate and its limiter; the list's PUT behind the role gate and the same-origin check");
}

async function main() {
	if (!CTL) {
		ok(false, "lib/customer-track-links.js exists (the customer tracking link module)");
		ok(BLOCK !== null, "server.js has one <customer-track-links-wiring> block");
		return;
	}
	await tokenChecks();
	await rotateChecks();
	await scopeChecks();
	await showChecks();
	await rowChecks();
	await limitChecks();
	await switchChecks();
	await denyChecks();
	await routesChecks();
	await faultChecks();
	await settingsChecks();
	await hoursChecks();
	await panelChecks();
	await gapChecks();
	await emailChecks();
	await legacyChecks();
	await idleChecks();
	await reviewChecks();
	await driverListChecks();
	await previewChecks();
	eq([outbound.fetch, outbound.https], [0, 0], "no request left the loopback listener");
}

main().then(async () => {
	await closeAll();
	console.log(`\n${"=".repeat(64)}`);
	if (failures.length) {
		console.log(`FAILURES (${failures.length}):`);
		failures.forEach((f) => console.log(`  ✗ ${f}`));
		console.log(`\n${pass} passed, ${failures.length} failed`);
		process.exit(1);
	}
	console.log(`✓ ${pass} assertions passed`);
	process.exit(0);
}).catch(async (err) => {
	console.error(err);
	await closeAll();
	failures.forEach((f) => console.log(`  ✗ ${f}`));
	console.log(`\n${pass} passed, ${failures.length} failed, then stopped`);
	process.exit(1);
});
