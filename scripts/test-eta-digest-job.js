#!/usr/bin/env node
/**
 * The CHR ETA digest job (lib/eta-digest-job.js), its sender
 * (lib/eta-digest-send.js) and server.js's <eta-digest-wiring> block (R24 PR 2).
 * The job runs over a temp SQLite whose tables are server.js's own, with
 * server.js's requireRole, logAudit, liveJobTrackingView, resolveGeofencePoints,
 * eldDeviceLinkedSinceMs and the dispatch-notice statement lifted
 * (scripts/lib/server-lift.js). Made up: Job Tracking, the truck and device
 * resolvers, the fixes, the clock, the routes (a stub) and nodemailer (a stub
 * that records). The preview runs on a real Express app on 127.0.0.1.
 *
 *   §1  the settings: off, shadow, live; anything else off; the two addresses
 *   §2  the mode off (unset, "off", "false", junk): no tick, no route call, no
 *       mail, no notice, no row; the preview 404 to a Super Admin
 *   §3  server.js's block: where it sits, what it hands in; with the mode off it
 *       adds one route (the 404 preview) and starts nothing; shadow starts the
 *       tick behind startsJob(); a replica; the route snapshot's one new line
 *   §4  shadow never addresses CHR (To, Cc, envelope)
 *   §5  live: To CHR, Cc the internal inbox only when a row is late
 *   §6  refusals: a CHR address on another domain, a subdomain, a display name;
 *       no internal address; an internal address on CHR; no mailbox
 *   §7  one mail per slot: two ticks, two processes, a restart after the claim,
 *       a lost answer, a refusal, a slot 46 minutes old, the first run
 *   §8  the deny list holds: no CHR mail, the note names no match
 *   §9  no driver name in any message, subject, log, notice, audit row or row
 *   §10 "Update to follow": a stale fix, no device, a fix before the link, a
 *       null route
 *   §11 R1: { alternatives: true }, the recommended route, only the legs a row
 *       needs
 *   §12 zero loads: the internal note only
 *   §13 the preview: Super Admin 200, other roles 403, signed out 401; it writes
 *       and sends nothing
 *   §14 the sender: verify then send, the envelope, file and URL access off, the
 *       outcome; the pure helpers
 *   §15 the replica rules and the settings example
 *
 * Made-up data only (loads 123456789..., trucks 104, 205, 306). Temp SQLite in
 * memory; no network beyond the loopback listener (fetch and https are refused
 * and counted). Fails on a tree without the module or the block.
 * Run: node scripts/test-eta-digest-job.js
 */
"use strict";

const fs = require("fs");
const path = require("path");
const https = require("https");
const { createRequire } = require("module");

const ROOT = path.join(__dirname, "..");
const SRC = require("./lib/server-source").serverSource();
const Database = require(path.join(ROOT, "node_modules", "better-sqlite3"));
const express = require(path.join(ROOT, "node_modules", "express"));
const { closure } = require(path.join(__dirname, "lib", "server-lift.js"));
const Job = require(path.join(ROOT, "lib", "eta-digest-job.js"));
const Send = require(path.join(ROOT, "lib", "eta-digest-send.js"));
const D = require(path.join(ROOT, "lib", "eta-digest.js"));
const S = require(path.join(ROOT, "lib", "eta-digest-schedule.js"));
const replicaRules = require(path.join(ROOT, "lib", "replica-rules.js"));
const serverRequire = createRequire(path.join(ROOT, "server.js"));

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
globalThis.fetch = () => { outbound.fetch++; throw new Error("network refused in test-eta-digest-job"); };
const refuseHttps = () => { outbound.https++; throw new Error("network refused in test-eta-digest-job"); };
https.request = refuseHttps;
https.get = refuseHttps;

// ------------------------------------------------------------------ made-up data
const MIN = 60 * 1000;
const at = (iso) => Date.parse(iso);
// 07:32 CST on Friday 2026-12-04: the 07:30 slot is due.
const NOW = at("2026-12-04T13:32:00Z");
const SLOT = "2026-12-04T07:30 America/Chicago";
const AFTERNOON = at("2026-12-04T20:31:00Z");
const SLOT_PM = "2026-12-04T14:30 America/Chicago";
const YESTERDAY = ["2026-12-03T07:30 America/Chicago", "2026-12-03T14:30 America/Chicago"];

const CHR_TO = "made-up.agent@chrobinson.com";
const INTERNAL = "dispatch-inbox@example.test";
const MAILBOX = Object.freeze({ user: "made-up-mailbox@example.test", pass: "made-up-app-password" });
const ENV_SHADOW = Object.freeze({ CHR_ETA_DIGEST_MODE: "shadow", CHR_ETA_DIGEST_INTERNAL_TO: INTERNAL });
const ENV_LIVE = Object.freeze({ CHR_ETA_DIGEST_MODE: "live", CHR_ETA_DIGEST_TO: CHR_TO, CHR_ETA_DIGEST_INTERNAL_TO: INTERNAL });
const SA = Object.freeze({ id: 1, username: "made_up_admin", role: "Super Admin" });
const DISP = Object.freeze({ id: 2, username: "made_up_dispatcher", role: "Dispatcher" });
const DRIVER = Object.freeze({ id: 3, username: "made_up_driver", role: "Driver" });
const INVESTOR = Object.freeze({ id: 4, username: "made_up_investor", role: "Investor" });

// Made-up people, planted in every input: none may reach a message, a log, a
// notice, an audit row or the table.
const NAMES = Object.freeze({ a: "Canary Testdriver", b: "Madeup Otherdriver", c: "Zebulon Quixote", dir: "Ima Directoryonly" });
const PHONE = "(555) 555-0199";
const MONEY = "$1,234.56";
const NAME_PARTS_RE = /canary|testdriver|madeup|otherdriver|zebulon|quixote|directoryonly/i;
const DENY_UNIT = "70001112";
// A made-up deny list that matches nothing here: a digest with no deny list is held.
const DENY_NONE = "99911122233";

const PICKUP = Object.freeze({ lat: 42.0347, lng: -93.62 });
const DROP = Object.freeze({ lat: 41.525, lng: -88.0817 });
const HEADERS = ["Load ID", "Status", "Driver", "Email", "Broker Contact Name", "Trailer Number", "Pickup Address", "Drop-off Address", "Drop-off Appointment", "Payment"];
const row = (loadId, status, driver, over = {}) => ({
	"Load ID": loadId, Status: status, Driver: driver, Email: CHR_TO, "Broker Contact Name": `Agent ${NAMES.dir} ${PHONE}`, "Trailer Number": "53001",
	"Pickup Address": `Attn ${driver}, 100 Test Rd, Ames, IA 50010`, "Drop-off Address": "200 Sample Ave, Joliet, IL 60431",
	"Drop-off Appointment": "12/04/2026 14:00", Payment: MONEY, ...over,
});
// In Transit (truck 104), Heading to Shipper (205), At Shipper (306); another
// broker's load and a delivered one, never listed.
const SHEET = () => [
	row("#123456789", "In Transit", NAMES.a),
	row("223456789", "Heading to Shipper", NAMES.b),
	row("323456789", "At Shipper", NAMES.c),
	row("423456789", "In Transit", NAMES.a, { Email: "made-up.agent@example-broker.test" }),
	row("523456789", "Delivered", NAMES.b),
];
const TRUCK_OF = { [NAMES.a.toLowerCase()]: 1, [NAMES.b.toLowerCase()]: 2, [NAMES.c.toLowerCase()]: 3 };
const UNITS = { 1: "104", 2: "205", 3: "306" };
const DEVICE_OF = { 1: "RM-TEST-1", 2: "RM-TEST-2", 3: "RM-TEST-3" };

// The routes stub: each leg by its ends; the recommended route is the second.
const LEG = Object.freeze({ delivery: { durationMin: 255, distanceMiles: 287.4 }, pickup: { durationMin: 95, distanceMiles: 80 }, loaded: { durationMin: 445, distanceMiles: 412 } });
const near = (p, q) => Math.abs(p.latitude - q.lat) < 1e-6 && Math.abs(p.longitude - q.lng) < 1e-6;
const legName = (from, to) => (near(from, PICKUP) && near(to, DROP) ? "loaded" : near(to, DROP) ? "delivery" : near(to, PICKUP) ? "pickup" : "");
const routeAnswer = (from, to) => {
	const leg = LEG[legName(from, to)];
	return leg ? { routes: [{ durationMin: 999, distanceMiles: 999 }, { ...leg }], recommendedIdx: 1 } : null;
};

// ------------------------------------------------------------------ server.js, lifted
const createSql = (name) => {
	const a = SRC.indexOf(`CREATE TABLE IF NOT EXISTS ${name} (`);
	if (a < 0) throw new Error(`server.js creates no ${name} table`);
	return SRC.slice(a, SRC.indexOf("`", a));
};
const altersOf = (name) => [...SRC.matchAll(new RegExp(`db\\.exec\\((["\`])(ALTER TABLE ${name} ADD COLUMN [^"\`]+)\\1\\)`, "g"))].map((m) => m[2]);
const TABLES = ["app_settings", "server_state", "audit_trail", "dispatch_notifications", "deleted_loads", "load_coordinates", "routemate_telemetry", "trucks", "eld_device_assignments", "drivers_directory"];
const PROVIDED = ["db", "console", "process", "require"];
const LIFT = closure(SRC, {
	roots: ["requireRole", "logAudit", "insertDispatchNotification", "eldDeviceLinkedSinceMs", "resolveGeofencePoints", "liveJobTrackingView", "CHR_NOTICE_TYPE"],
	provided: PROVIDED,
	denied: ["app", "server", "io", "getJobTrackingCached", "REPLICA", "getRoute", "etaDigest", "chr"],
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

// The trucks, their devices' links, the stop points, the directory and one
// clean fix per device (ages in minutes before NOW).
function seed(db, { fixAge = { 1: 5, 2: 3, 3: 2 }, places = { 1: "Davenport, IA", 2: "Des Moines, IA, USA", 3: "Ames, IA" }, units = UNITS, linkFrom = "2026-11-01T00:00:00.000Z" } = {}) {
	for (const [id, unit] of Object.entries(units)) db.prepare("INSERT INTO trucks (id, unit_number) VALUES (?, ?)").run(Number(id), unit);
	for (const [id, dev] of Object.entries(DEVICE_OF)) {
		db.prepare("INSERT INTO eld_device_assignments (truck_id, routemate_vehicle_id, assigned_from, assigned_until, assigned_by) VALUES (?, ?, ?, '', 'made_up_admin')").run(Number(id), dev, linkFrom);
	}
	for (const key of ["#123456789", "223456789", "323456789", "423456789", "523456789"]) {
		db.prepare("INSERT INTO load_coordinates (load_id, origin_lat, origin_lng, dest_lat, dest_lng) VALUES (?, ?, ?, ?, ?)").run(key, PICKUP.lat, PICKUP.lng, DROP.lat, DROP.lng);
	}
	for (const n of Object.values(NAMES)) db.prepare("INSERT INTO drivers_directory (driver_name, phone) VALUES (?, ?)").run(n, PHONE);
	const fix = { 1: [41.52, -90.58], 2: [41.6, -93.6], 3: [42.03, -93.62] };
	for (const [id, ageMin] of Object.entries(fixAge)) {
		if (ageMin === null) continue;
		db.prepare(`INSERT INTO routemate_telemetry (routemate_vehicle_id, latitude, longitude, speed, location_date_ms, dropped_reason, source, geocoded_location)
			VALUES (?, ?, ?, 20, ?, '', 'routemate', ?)`).run(DEVICE_OF[id], fix[id][0], fix[id][1], NOW - ageMin * MIN, places[id]);
		// An older row the gate dropped, and a newer one it dropped: never read.
		db.prepare(`INSERT INTO routemate_telemetry (routemate_vehicle_id, latitude, longitude, location_date_ms, dropped_reason, source, geocoded_location)
			VALUES (?, 0, 0, ?, 'invalid_coords', 'routemate', ?)`).run(DEVICE_OF[id], NOW - (ageMin - 1) * MIN, `${NAMES.a}, 742 Evergreen Terrace, Springfield, IL`);
	}
}

// A nodemailer that records, with a knob for each failure.
function fakeMailer({ verifyError = null, sendError = null, hang = false } = {}) {
	const m = { transports: [], sent: [], verified: 0, closed: 0 };
	m.createTransport = (opts) => {
		m.transports.push(opts);
		return {
			verify: async () => { m.verified++; if (verifyError) throw verifyError; return true; },
			sendMail: async (mail) => {
				if (hang) await new Promise(() => {});
				if (sendError) throw sendError;
				m.sent.push(mail);
				return { messageId: mail.messageId };
			},
			close() { m.closed++; },
		};
	};
	return m;
}

// ------------------------------------------------------------------ a world
const openServers = [];
function world({ env = ENV_SHADOW, replica = false, db = null, seedOpts = {}, sheet = SHEET(), mailer = fakeMailer(), now = NOW, deps = {}, route = routeAnswer, mailbox = MAILBOX, denyList = DENY_NONE } = {}) {
	const w = { routeCalls: [], notices: [], sheetReads: 0, clock: now, mailer, mailbox };
	w.log = quietLog();
	w.db = db || makeDb();
	w.H = db && db.__lift ? db.__lift : liftInto(w.db, w.log);
	w.db.__lift = w.H;
	if (!db) seed(w.db, seedOpts);
	w.cache = deepFreeze({ headers: HEADERS.slice(), data: sheet.map((r) => ({ ...r })) });
	w.settings = Job.readSettings(env, { replica });
	w.job = Job.create({
		db: w.db,
		settings: w.settings,
		denyList,
		now: () => w.clock,
		getJobTrackingCached: async () => { w.sheetReads++; return w.cache; },
		liveJobTrackingView: w.H.liveJobTrackingView,
		truckResolver: () => ({ forDriverAt: (name, ms) => (Number.isFinite(ms) && TRUCK_OF[String(name).trim().toLowerCase()] ? { truck_id: TRUCK_OF[String(name).trim().toLowerCase()], unit: "ignored" } : null) }),
		deviceResolver: () => ({ vehicleForTruckAt: (id) => DEVICE_OF[id] || "" }),
		linkedSinceMs: w.H.eldDeviceLinkedSinceMs,
		stopPointsFor: w.H.resolveGeofencePoints,
		route: async (from, to, opts) => { w.routeCalls.push({ leg: legName(from, to), opts }); return route(from, to, opts); },
		sendMail: Send.createSender({ nodemailer: mailer }),
		mailbox: () => w.mailbox,
		notify: ({ title, body }) => {
			w.H.insertDispatchNotification.run(w.H.CHR_NOTICE_TYPE, title, body, "{}");
			w.notices.push({ title, body });
		},
		logAudit: w.H.logAudit,
		log: w.log,
		...deps,
	});
	w.runs = () => w.db.prepare(`SELECT slot_key, mode, state, row_count, stale_count, late_count, routing_count, message_id, error_code FROM ${Job.TABLE} ORDER BY id`).all();
	w.run = (key = SLOT) => w.db.prepare(`SELECT * FROM ${Job.TABLE} WHERE slot_key = ?`).get(key) || null;
	w.tick = async (ms) => { if (ms !== undefined) w.clock = ms; return w.job.tick(); };
	w.serve = async () => {
		const app = express();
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
		w.job.mount(spy, { requireRole: w.H.requireRole });
		app.get("*", (req, res) => res.status(200).type("html").send("<!doctype html><title>made-up app page</title>"));
		w.server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
		openServers.push(w.server);
		const base = `http://127.0.0.1:${w.server.address().port}`;
		w.get = async (url, user) => {
			const resp = await realFetch(`${base}${url}`, { headers: user ? { "x-test-user": JSON.stringify(user) } : {} });
			const text = await resp.text();
			let json = null;
			try { json = JSON.parse(text); } catch { json = null; }
			return { status: resp.status, json, text, type: resp.headers.get("content-type") || "", cache: resp.headers.get("cache-control") || "" };
		};
		return w;
	};
	return w;
}
async function closeAll() {
	for (const s of openServers.splice(0)) {
		s.closeAllConnections();
		await new Promise((r) => s.close(() => r()));
	}
}
const settle = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const recipientsOf = (mail) => [mail.to, ...[].concat(mail.cc || []), ...mail.envelope.to].map(String);
const cellsOf = (digest, load) => (digest.rows.find((r) => r.loadNumber === load) || {}).cells || null;

// ------------------------------------------------------------------ §1
async function settingsChecks() {
	section("§1 the settings");
	const read = (env, o) => Job.readSettings(env, o);
	eq(["", "off", "false", "true", "on", "Shadow", "LIVE", " live-ish ", "1"].map((m) => read({ CHR_ETA_DIGEST_MODE: m }).mode), ["off", "off", "off", "off", "off", "off", "off", "off", "off"],
		"§1 off: unset, off, false, true, on, a capital, junk, 1");
	eq([read({}).mode, read({ CHR_ETA_DIGEST_MODE: "shadow" }).mode, read({ CHR_ETA_DIGEST_MODE: " live " }).mode], ["off", "shadow", "live"], "§1 shadow and live, trimmed");
	eq([read({ CHR_ETA_DIGEST_MODE: "Shadow" }).modeUnknown, read({ CHR_ETA_DIGEST_MODE: "off" }).modeUnknown, read({}).modeUnknown], [true, false, false], "§1 a value that is none of the three is marked for the one start-up line");
	eq(Job.startLines(read({ CHR_ETA_DIGEST_MODE: "junk" })).map(([, l]) => l), ["[eta-digest] CHR_ETA_DIGEST_MODE is not off, shadow or live: read as off", "[eta-digest] off (CHR_ETA_DIGEST_MODE): no digest is scheduled"], "§1 ...said once, in fixed words, never the value");
	const live = read(ENV_LIVE);
	eq([live.mode, live.to, live.toRefused, live.internalTo, live.internalRefused], ["live", CHR_TO, false, INTERNAL, false], "§1 live with both addresses");
	eq(read({ ...ENV_SHADOW, CHR_ETA_DIGEST_TO: CHR_TO }).to, "", "§1 the CHR address is read in live mode only");
	for (const bad of ["made-up.agent@sub.chrobinson.com", "made-up.agent@chrobinson.com.example.test", "made-up.agent@notchrobinson.com", "Made Up Agent <made-up.agent@chrobinson.com>",
		"made-up.agent@chrobinson.com>", "made-up.agent@chrobinson.com, other@example.test", "made-up.agent@chrobinson.com\r\nBcc: other@example.test", "made-up.agent@example.test", "", "chrobinson.com"]) {
		const s = read({ ...ENV_LIVE, CHR_ETA_DIGEST_TO: bad });
		eq([s.to, s.toRefused, Job.chrAddressOk(bad)], ["", true, false], `§1 live refuses the CHR address ${JSON.stringify(bad)}`);
	}
	eq([Job.chrAddressOk("MADE-UP.AGENT@CHROBINSON.COM"), Job.chrAddressOk(CHR_TO)], [true, true], "§1 ...and takes one plain address on chrobinson.com, any case");
	for (const bad of [CHR_TO, "dispatch@sub.chrobinson.com", "Dispatch <dispatch-inbox@example.test>", "a@example.test,b@example.test", "not an address"]) {
		const s = read({ ...ENV_SHADOW, CHR_ETA_DIGEST_INTERNAL_TO: bad });
		eq([s.internalTo, s.internalRefused], ["", true], `§1 the internal address refuses ${JSON.stringify(bad)}`);
	}
	eq([read({ CHR_ETA_DIGEST_MODE: "shadow" }).internalTo, read({ CHR_ETA_DIGEST_MODE: "shadow" }).internalRefused], ["", false], "§1 no internal address: not set, not refused");
	const rep = read({ ...ENV_LIVE, CHR_ETA_DIGEST_GREETING: "Good morning," }, { replica: true });
	eq([rep.mode, rep.to, rep.internalTo, rep.replica], ["off", "", "", true], "§1 a replica: off whatever the mode says, and no address read");
	const repPrev = read({ CHR_ETA_DIGEST_PREVIEW_ENABLED: "true" }, { replica: true });
	eq([repPrev.mode, repPrev.replica], ["shadow", true], "§1 a replica with CHR_ETA_DIGEST_PREVIEW_ENABLED exactly \"true\": the preview's mode");
	eq(["yes", "1", "TRUE", ""].map((v) => read({ CHR_ETA_DIGEST_PREVIEW_ENABLED: v }, { replica: true }).mode), ["off", "off", "off", "off"], "§1 ...anything else: off");
	eq(read({ CHR_ETA_DIGEST_PREVIEW_ENABLED: "true" }).mode, "off", "§1 ...and outside a replica it is ignored");
}

// ------------------------------------------------------------------ §2
async function offChecks() {
	section("§2 the mode off");
	for (const env of [{}, { CHR_ETA_DIGEST_MODE: "off" }, { CHR_ETA_DIGEST_MODE: "false" }, { CHR_ETA_DIGEST_MODE: "enabled" }, { ...ENV_LIVE, CHR_ETA_DIGEST_MODE: "Live" }]) {
		const label = JSON.stringify(env.CHR_ETA_DIGEST_MODE === undefined ? "unset" : env.CHR_ETA_DIGEST_MODE);
		const w = await world({ env }).serve();
		const timers = { timeouts: 0, intervals: 0 };
		const started = w.job.start({ setTimeout: () => { timers.timeouts++; }, setInterval: () => { timers.intervals++; } });
		const t = await w.tick();
		const t2 = await w.tick(at("2026-12-04T20:31:00Z"));
		const sa = await w.get(Job.PREVIEW_PATH, SA);
		const disp = await w.get(Job.PREVIEW_PATH, DISP);
		eq([w.job.jobs().tick, started, timers, t.ran, t2.ran], [false, false, { timeouts: 0, intervals: 0 }, false, false], `§2 ${label}: no tick, no timer`);
		eq([sa.status, sa.json && sa.json.code, /json/.test(sa.type), disp.status], [404, "FEATURE_OFF", true, 403], `§2 ${label}: the preview 404 FEATURE_OFF to a Super Admin (JSON, never the app page), 403 to a Dispatcher`);
		eq([w.routeCalls.length, w.mailer.transports.length, w.notices.length, w.sheetReads], [0, 0, 0, 0], `§2 ${label}: no route call, no mail, no notice, no sheet read`);
		eq([w.db.prepare(`SELECT COUNT(*) AS n FROM ${Job.TABLE}`).get().n, w.db.prepare("SELECT COUNT(*) AS n FROM dispatch_notifications").get().n, w.db.prepare("SELECT COUNT(*) AS n FROM audit_trail").get().n], [0, 0, 0],
			`§2 ${label}: the table exists with no row; no notice or audit row`);
		eq(w.registered, [["get", Job.PREVIEW_PATH]], `§2 ${label}: the one route registered is the preview`);
		await closeAll();
	}
}

// ------------------------------------------------------------------ §3 server.js's block
const BLOCK_START = "// <eta-digest-wiring>";
const BLOCK_END = "// </eta-digest-wiring>";
const BLOCK = SRC.split(BLOCK_START).length === 2 && SRC.split(BLOCK_END).length === 2 && SRC.indexOf(BLOCK_END) > SRC.indexOf(BLOCK_START)
	? SRC.slice(SRC.indexOf(BLOCK_START), SRC.indexOf(BLOCK_END) + BLOCK_END.length) : null;
const DEPS_HANDED = ["db", "deviceResolver", "denyList", "getJobTrackingCached", "linkedSinceMs", "liveJobTrackingView", "log", "logAudit", "mailbox", "notify", "route", "sendMail",
	"settings", "stopPointsFor", "instructionStopsFor", "truckResolver"].sort();

async function blockWorld({ env = {}, replica = null, startsJobAnswer = true } = {}) {
	const w = { env: { ...env }, startsJob: [], timeouts: [], intervals: [], sockets: [], seen: {}, routeCalls: 0, transports: 0 };
	w.log = quietLog();
	w.db = makeDb();
	w.H = liftInto(w.db, w.log);
	const realJob = serverRequire("./lib/eta-digest-job");
	const spied = { ...realJob, create: (deps) => { w.seen.deps = deps; return realJob.create(deps); } };
	const app = express();
	app.use((req, res, next) => { const u = req.headers["x-test-user"]; req.session = u ? { user: JSON.parse(u) } : {}; next(); });
	w.registered = [];
	const appSpy = {};
	for (const verb of ["get", "put", "post", "delete", "patch", "use", "all"]) appSpy[verb] = (p, ...h) => { w.registered.push([verb, p]); return app[verb](p, ...h); };
	const scope = {
		require: (p) => (p === "./lib/eta-digest-job" ? spied : serverRequire(p)),
		db: w.db,
		process: { env: w.env },
		console: w.log,
		REPLICA: replica,
		getJobTrackingCached: async () => deepFreeze({ headers: HEADERS.slice(), data: [] }),
		liveJobTrackingView: w.H.liveJobTrackingView,
		buildHaulTruckResolver: () => ({ forDriverAt: () => null }),
		buildEldDeviceResolver: () => ({ vehicleForTruckAt: () => "" }),
		eldDeviceLinkedSinceMs: w.H.eldDeviceLinkedSinceMs,
		resolveGeofencePoints: w.H.resolveGeofencePoints,
		chrIntegration: serverRequire("./lib/chr-integration"),
		getRoute: async () => { w.routeCalls++; return null; },
		nodemailer: { createTransport: () => { w.transports++; throw new Error("no transport in this check"); } },
		insertDispatchNotification: w.H.insertDispatchNotification,
		CHR_NOTICE_TYPE: w.H.CHR_NOTICE_TYPE,
		io: { to: (room) => ({ emit: (event, payload) => w.sockets.push({ room, event, payload }) }) },
		logAudit: w.H.logAudit,
		app: appSpy,
		requireRole: w.H.requireRole,
		startsJob: (name) => { w.startsJob.push(name); return startsJobAnswer; },
		setTimeout: (fn, ms) => { w.timeouts.push({ fn, ms }); return 0; },
		setInterval: (fn, ms) => { w.intervals.push({ fn, ms }); return 0; },
	};
	w.scope = scope;
	const names = Object.keys(scope);
	w.out = new Function(...names, `${BLOCK}\nreturn { etaDigest };`)(...names.map((n) => scope[n]));
	app.get("*", (req, res) => res.status(200).type("html").send("<!doctype html><title>made-up app page</title>"));
	w.server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
	openServers.push(w.server);
	const base = `http://127.0.0.1:${w.server.address().port}`;
	w.get = async (url, user) => {
		const resp = await realFetch(`${base}${url}`, { headers: user ? { "x-test-user": JSON.stringify(user) } : {} });
		const text = await resp.text();
		let json = null;
		try { json = JSON.parse(text); } catch { json = null; }
		return { status: resp.status, json, text, type: resp.headers.get("content-type") || "" };
	};
	return w;
}

async function blockChecks() {
	section("§3 server.js's <eta-digest-wiring> block");
	if (!ok(BLOCK !== null, "§3 server.js has one <eta-digest-wiring> block")) return;
	const chrEnd = SRC.indexOf("// </chr-wiring>");
	const start = SRC.indexOf(BLOCK_START);
	const kpi = SRC.indexOf("// KPI BOT —");
	const catchAll = SRC.indexOf('\napp.get("*"');
	ok(chrEnd > 0 && SRC.slice(chrEnd, start) === "// </chr-wiring>\n\n", "§3 the block sits directly after the C.H. Robinson block");
	ok(kpi > 0 && SRC.indexOf(BLOCK_END) < kpi && catchAll > kpi, "§3 ...above the KPI block, so above the SPA catch-all app.get(\"*\")");
	const code = BLOCK.split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
	eq(code.match(/\bCHR_ETA_DIGEST_[A-Z_]+/g) || [], [], "§3 the block reads no digest setting itself: readSettings() does, once");
	eq(code.match(/\b(?:getSheets|getDrive|sendEmail|appendGmailDraft|transporter|imap|fetch|google)\b/g) || [], [], "§3 ...and names no Sheets, Drive, other mail or network client");
	ok(/pass: REPLICA \? "" : process\.env\.GMAIL_APP_PASSWORD/.test(code), "§3 ...the mailbox password is \"\" in a replica");
	ok(/if \(etaDigest\.jobs\(\)\.tick && startsJob\("C\.H\. Robinson ETA digest"\)\) etaDigest\.start\(\{ setTimeout, setInterval \}\);/.test(code), "§3 ...the tick starts only behind jobs().tick and startsJob()");

	// The mode off, as production has it.
	const off = await blockWorld({ env: { CHR_ETA_DIGEST_TO: CHR_TO } });
	const deps = off.seen.deps || {};
	eq(Object.keys(deps).sort(), DEPS_HANDED, "§3 create() gets exactly its listed dependencies");
	ok(deps.truckResolver === off.scope.buildHaulTruckResolver && deps.deviceResolver === off.scope.buildEldDeviceResolver && deps.linkedSinceMs === off.scope.eldDeviceLinkedSinceMs
		&& deps.stopPointsFor === off.scope.resolveGeofencePoints && deps.route === off.scope.getRoute && deps.logAudit === off.scope.logAudit
		&& deps.getJobTrackingCached === off.scope.getJobTrackingCached && deps.liveJobTrackingView === off.scope.liveJobTrackingView,
	"§3 ...server.js's own resolvers, link rule, geofence points, getRoute, logAudit and Job Tracking reads");
	eq([deps.settings && deps.settings.mode, deps.settings && deps.settings.to], ["off", ""], "§3 nothing set: the mode is off (and the CHR address is not read)");
	eq(off.registered, [["get", Job.PREVIEW_PATH]], "§3 the mode off: the one route added is the preview");
	eq([off.startsJob, off.timeouts.length, off.intervals.length], [[], 0, 0], "§3 ...startsJob() is never asked and no timer starts");
	const offSa = await off.get(Job.PREVIEW_PATH, SA);
	eq([offSa.status, offSa.json && offSa.json.code, /json/.test(offSa.type)], [404, "FEATURE_OFF", true], "§3 ...GET preview (Super Admin): JSON 404 FEATURE_OFF, never the app page");
	for (const [label, user, code2] of [["signed out", null, 401], ["a Dispatcher", DISP, 403], ["a Driver", DRIVER, 403], ["an Investor", INVESTOR, 403]]) {
		eq((await off.get(Job.PREVIEW_PATH, user)).status, code2, `§3 ...${label}: ${code2}`);
	}
	eq([off.routeCalls, off.transports, off.sockets.length, off.db.prepare("SELECT COUNT(*) AS n FROM dispatch_notifications").get().n], [0, 0, 0, 0], "§3 ...no route call, no mail transport, no notice");
	eq(deps.mailbox ? deps.mailbox() : null, { user: "", pass: "" }, "§3 the mailbox: GMAIL_USER and its app password, no default");
	const den = await blockWorld({ env: { CARRIER_ACCOUNT_NUMBERS_DENY_SECRET: DENY_UNIT } });
	eq((den.seen.deps || {}).denyList, DENY_UNIT, "§3 the deny list read through its one spelling (lib/driver-instructions-runtime.js)");
	if (typeof deps.notify === "function") deps.notify({ title: "C.H. Robinson ETA digest: made-up notice", body: "Made-up body." });
	eq(off.db.prepare("SELECT type, title, body FROM dispatch_notifications").all(), [{ type: "chr-attention", title: "C.H. Robinson ETA digest: made-up notice", body: "Made-up body." }],
		"§3 notify(): one in-app notice of the CHR type (Super Admins only)");
	eq(off.sockets.map((s) => [s.room, s.event, s.payload && s.payload.type]), [["super-admin", "dispatch-notification", "chr-attention"]], "§3 ...told to the super-admin room only");

	// Shadow: the tick behind startsJob(), a few minutes after boot.
	const sh = await blockWorld({ env: { ...ENV_SHADOW, GMAIL_USER: MAILBOX.user, GMAIL_APP_PASSWORD: MAILBOX.pass } });
	eq([sh.startsJob, sh.timeouts.map((t) => t.ms), sh.intervals.length], [["C.H. Robinson ETA digest"], [Job.BOOT_DELAY_MS], 0], "§3 shadow: startsJob(\"C.H. Robinson ETA digest\"), the first tick a few minutes after boot");
	if (sh.timeouts[0]) sh.timeouts[0].fn();
	await settle();
	eq(sh.intervals.map((t) => t.ms), [Job.TICK_MS], "§3 ...then a tick a minute");
	eq((sh.seen.deps || {}).mailbox(), { user: MAILBOX.user, pass: MAILBOX.pass }, "§3 ...with the mailbox outside a replica");
	const shNo = await blockWorld({ env: ENV_SHADOW, startsJobAnswer: false });
	eq([shNo.startsJob, shNo.timeouts.length], [["C.H. Robinson ETA digest"], 0], "§3 an import (startsJob() no): no timer");

	// A replica.
	const rep = await blockWorld({ env: { ...ENV_LIVE, GMAIL_USER: MAILBOX.user, GMAIL_APP_PASSWORD: MAILBOX.pass }, replica: { off() {} }, startsJobAnswer: false });
	eq([(rep.seen.deps || {}).settings.mode, rep.startsJob, rep.timeouts.length, (rep.seen.deps || {}).mailbox().pass], ["off", [], 0, ""], "§3 a replica: live set, read as off; no job asked for; no mailbox password");
	eq((await rep.get(Job.PREVIEW_PATH, SA)).status, 404, "§3 ...the preview 404");
	const repPrev = await blockWorld({ env: { CHR_ETA_DIGEST_PREVIEW_ENABLED: "true" }, replica: { off() {} }, startsJobAnswer: false });
	const pv = await repPrev.get(Job.PREVIEW_PATH, SA);
	eq([pv.status, /html/.test(pv.type), repPrev.startsJob, repPrev.timeouts.length, repPrev.transports], [200, true, [], 0, 0], "§3 ...with CHR_ETA_DIGEST_PREVIEW_ENABLED: the preview answers; still no job, no timer, no mail");
	await closeAll();

	// The route snapshot: one new line, the preview.
	const fixture = fs.readFileSync(path.join(__dirname, "fixtures", "route-snapshot.txt"), "utf8").split("\n");
	const lines = fixture.filter((l) => /chr-eta-digest|eta-digest/i.test(l));
	eq(lines.length, 1, "§3 the route snapshot lists one digest route");
	ok(lines.length === 1 && lines[0].startsWith(`GET ${Job.PREVIEW_PATH} · `) && lines[0].includes("(lib mount)") && lines[0].includes("etaDigestPreview@"),
		"§3 ...GET preview, the lib's handler behind the role gate", lines[0]);
	eq(fixture.filter((l) => /setTimeout|setInterval/.test(l) && /eta-digest/i.test(l)), [], "§3 ...and importing the server starts no digest timer");
}

// ------------------------------------------------------------------ §4 / §5
async function addressingChecks() {
	section("§4 shadow never addresses CHR");
	const sh = world({ env: ENV_SHADOW });
	const r = await sh.tick();
	eq([r.claimed, r.state], [true, "sent"], "§4 shadow: the 07:30 slot is claimed and sent");
	const m = sh.mailer.sent[0] || {};
	eq([sh.mailer.sent.length, m.to, m.cc, m.envelope], [1, INTERNAL, undefined, { from: MAILBOX.user, to: [INTERNAL] }], "§4 ...one mail: To the internal inbox, no Cc, the envelope exactly that");
	ok(!recipientsOf(m).some((a) => /chrobinson\.com/i.test(a)), "§4 ...no CHR address in To, Cc or the envelope");
	ok(String(m.subject).startsWith(D.PREVIEW_PREFIX) && /Internal only/.test(m.html) && /Internal only/.test(m.text), "§4 ...the preview subject and the internal copy (HTML and text)");
	eq([m.disableFileAccess, m.disableUrlAccess, m.from], [true, true, { name: Send.FROM_NAME, address: MAILBOX.user }], "§4 ...file and URL access off, from the mailbox");
	const run = sh.run();
	eq([run.mode, run.state, run.row_count, run.message_id === m.messageId, Boolean(run.finished_at)], ["shadow", "sent", 3, true, true], "§4 ...the row: shadow, sent, 3 rows, the Message-ID the mail carried");
	const late = world({ env: ENV_SHADOW, sheet: [row("#123456789", "In Transit", NAMES.a, { "Drop-off Appointment": "12/04/2026 10:00" })] });
	await late.tick();
	const lm = late.mailer.sent[0] || {};
	eq([lm.to, lm.cc, lm.envelope && lm.envelope.to, late.run().late_count], [INTERNAL, undefined, [INTERNAL], 1], "§4 a late row in shadow: still the internal inbox alone");
	const shCh = world({ env: { ...ENV_SHADOW, CHR_ETA_DIGEST_TO: CHR_TO } });
	await shCh.tick();
	ok(shCh.mailer.sent.length === 1 && !recipientsOf(shCh.mailer.sent[0]).some((a) => /chrobinson/i.test(a)), "§4 shadow with a CHR address set: CHR is still never addressed");

	section("§5 live: To CHR, Cc the internal inbox only when late");
	const lv = world({ env: ENV_LIVE });
	await lv.tick();
	const c = lv.mailer.sent[0] || {};
	eq([lv.mailer.sent.length, c.to, c.cc, c.envelope && c.envelope.to], [1, CHR_TO, undefined, [CHR_TO]], "§5 on time: one mail To the CHR address, no Cc");
	ok(!String(c.subject).startsWith(D.PREVIEW_PREFIX) && !/Internal only/.test(c.html) && !/Internal only/.test(c.text), "§5 ...CHR's copy: no preview subject, no internal section");
	const lvLate = world({ env: ENV_LIVE, sheet: [row("#123456789", "In Transit", NAMES.a, { "Drop-off Appointment": "12/04/2026 10:00" }), ...SHEET().slice(1)] });
	await lvLate.tick();
	const cl = lvLate.mailer.sent[0] || {};
	eq([lvLate.mailer.sent.length, cl.to, cl.cc, cl.envelope && cl.envelope.to, lvLate.run().late_count], [1, CHR_TO, [INTERNAL], [CHR_TO, INTERNAL], 1], "§5 a row behind its appointment: Cc the internal inbox, the envelope exactly To and Cc");
	eq(lvLate.db.prepare("SELECT username, role, action, entity, entity_id, details FROM audit_trail").all().map((a) => [a.username, a.role, a.action, a.entity_id, /chrobinson\.com with the internal inbox Cc'd/.test(a.details), a.details.includes(CHR_TO) || a.details.includes(INTERNAL)]),
		[["eta-digest", "system", "chr_eta_digest_sent", SLOT, true, false]], "§5 ...one system audit row naming the domain, never an address");
}

// ------------------------------------------------------------------ §6
async function refusalChecks() {
	section("§6 refusals");
	for (const bad of ["made-up.agent@example-broker.test", "made-up.agent@sub.chrobinson.com", "Made Up Agent <made-up.agent@chrobinson.com>"]) {
		const w = world({ env: { ...ENV_LIVE, CHR_ETA_DIGEST_TO: bad } });
		await w.tick();
		eq([w.mailer.transports.length, w.routeCalls.length, w.sheetReads, w.run().state, w.run().error_code, w.notices.length], [0, 0, 0, "held", "CHR_ADDRESS_REFUSED", 1],
			`§6 live with ${JSON.stringify(bad)}: held, nothing built or sent, one notice`);
		ok(!w.notices.concat(w.log.lines.map((l) => ({ title: l, body: "" }))).some((n) => `${n.title} ${n.body}`.includes(bad)), "§6 ...the notice and the log never quote the value");
	}
	const noInt = world({ env: { CHR_ETA_DIGEST_MODE: "live", CHR_ETA_DIGEST_TO: CHR_TO } });
	await noInt.tick();
	eq([noInt.mailer.transports.length, noInt.run().state, noInt.run().error_code, noInt.notices.length], [0, "held", "NO_INTERNAL_ADDRESS", 1], "§6 live with no internal address: held, one notice");
	const noIntSh = world({ env: { CHR_ETA_DIGEST_MODE: "shadow" } });
	await noIntSh.tick();
	eq([noIntSh.mailer.transports.length, noIntSh.run().state, noIntSh.run().error_code], [0, "held", "NO_INTERNAL_ADDRESS"], "§6 shadow with no internal address: held");
	const chrInt = world({ env: { ...ENV_SHADOW, CHR_ETA_DIGEST_INTERNAL_TO: "dispatch@chrobinson.com" } });
	await chrInt.tick();
	eq([chrInt.mailer.transports.length, chrInt.run().state, chrInt.run().error_code], [0, "held", "INTERNAL_ADDRESS_REFUSED"], "§6 an internal address on chrobinson.com: held, so shadow can never reach CHR");
	const noMb = world({ env: ENV_SHADOW, mailbox: { user: MAILBOX.user, pass: "" } });
	await noMb.tick();
	eq([noMb.mailer.transports.length, noMb.routeCalls.length, noMb.run().state, noMb.run().error_code, noMb.notices.length], [0, 0, "failed", "NO_MAILBOX", 1], "§6 no mailbox password (a replica's): failed, nothing built or sent");
	const broken = world({ env: ENV_SHADOW, deps: { getJobTrackingCached: async () => { throw new Error(`made-up failure naming ${NAMES.a}`); } } });
	await broken.tick();
	eq([broken.mailer.transports.length, broken.run().state, broken.run().error_code, broken.notices.length], [0, "failed", "BUILD_FAILED", 1], "§6 a failure inside the build: failed, nothing partial sent, one notice");
	ok(!NAME_PARTS_RE.test(broken.log.lines.join("\n")), "§6 ...the log line carries no data from the error", broken.log.lines);
}

// ------------------------------------------------------------------ §7
async function oncePerSlotChecks() {
	section("§7 one mail per slot");
	const w = world({ env: ENV_SHADOW });
	const [a, b] = await Promise.all([w.tick(), w.tick()]);
	await w.tick(NOW + 20 * 1000);
	eq([w.mailer.sent.length, a.claimed, b.ran], [1, true, false], "§7 two ticks in the same minute: one mail");
	const db = w.db;
	const mailerB = fakeMailer();
	const restarted = world({ env: ENV_SHADOW, db, mailer: mailerB });
	const r = await restarted.tick(NOW + 5 * MIN);
	eq([mailerB.transports.length, r.slot], [0, null], "§7 a restart after the send: the slot's row is found, nothing is due, nothing is sent");

	// Two processes on one database, ticking together.
	const shared = world({ env: ENV_SHADOW });
	const other = world({ env: ENV_SHADOW, db: shared.db, mailer: fakeMailer() });
	await Promise.all([shared.tick(), other.tick()]);
	eq(shared.mailer.sent.length + other.mailer.sent.length, 1, "§7 two processes ticking together: one mail");

	// A process that stops after the claim, before the send.
	const hung = world({ env: ENV_SHADOW, deps: { getJobTrackingCached: () => new Promise(() => {}) } });
	hung.tick();
	await settle();
	eq(hung.run() && [hung.run().state, hung.run().message_id], ["claimed", ""], "§7 a claim whose process stops before the send");
	const after = world({ env: ENV_SHADOW, db: hung.db, mailer: fakeMailer() });
	await after.tick(NOW + 2 * MIN);
	eq([after.mailer.transports.length, after.run().state], [0, "claimed"], "§7 ...the restarted process sends nothing for that slot");
	await after.tick(NOW + 62 * MIN);
	eq([after.mailer.transports.length, after.run().state, after.run().error_code, after.notices.length], [0, "failed", "INTERRUPTED", 1], "§7 ...an hour on: failed (INTERRUPTED: the send never began), one notice, never sent");

	// A process that stops during the send.
	const midSend = world({ env: ENV_SHADOW, mailer: fakeMailer({ hang: true }) });
	midSend.tick();
	await settle(60);
	ok(midSend.run() && midSend.run().state === "claimed" && /^<.+\.eta-digest@example\.test>$/.test(midSend.run().message_id), "§7 a claim whose process stops during the send: its Message-ID recorded before the call", midSend.run());
	const after2 = world({ env: ENV_SHADOW, db: midSend.db, mailer: fakeMailer() });
	await after2.tick(NOW + 62 * MIN);
	eq([after2.mailer.transports.length, after2.run().state, after2.run().error_code, after2.notices.map((n) => n.title)], [0, "unanswered", "INTERRUPTED", ["C.H. Robinson ETA digest: may have been sent"]],
		"§7 ...an hour on: unanswered (it may have gone), one notice, never sent again");

	// A lost answer.
	const lost = world({ env: ENV_SHADOW, mailer: fakeMailer({ sendError: Object.assign(new Error(`timeout for ${INTERNAL}`), { code: "ETIMEDOUT", timeoutType: "SOCKET_TIMEOUT" }) }) });
	await lost.tick();
	eq([lost.run().state, lost.run().error_code, lost.notices.map((n) => n.title)], ["unanswered", "ETIMEDOUT", ["C.H. Robinson ETA digest: may have been sent"]], "§7 a lost answer: unanswered, one notice");
	const before = lost.mailer.transports.length;
	await lost.tick(NOW + 3 * MIN);
	await lost.tick(NOW + 40 * MIN);
	eq(lost.mailer.transports.length, before, "§7 ...and that slot is never sent again");
	lost.mailer.sent.length = 0;
	const fresh = world({ env: ENV_SHADOW, db: lost.db, mailer: fakeMailer() });
	await fresh.tick(AFTERNOON);
	eq([fresh.mailer.sent.length, fresh.run(SLOT_PM).state], [1, "sent"], "§7 ...the next slot sends as usual");

	// A refusal before the message.
	const refused = world({ env: ENV_SHADOW, mailer: fakeMailer({ verifyError: Object.assign(new Error("made-up"), { code: "EAUTH" }) }) });
	await refused.tick();
	eq([refused.mailer.sent.length, refused.run().state, refused.run().error_code, refused.notices.length], [0, "failed", "EAUTH", 1], "§7 a login refused: failed with its code, one notice");
	await refused.tick(NOW + 2 * MIN);
	eq(refused.mailer.transports.length, 1, "§7 ...and not tried again for that slot");

	// The first run, and a slot 46 minutes old.
	const first = world({ env: ENV_SHADOW });
	await first.tick();
	eq(first.runs().map((x) => [x.slot_key, x.state, x.error_code]), [[YESTERDAY[0], "missed", "BEFORE_FIRST_RUN"], [YESTERDAY[1], "missed", "BEFORE_FIRST_RUN"], [SLOT, "sent", ""]],
		"§7 the first run: the slots before it recorded as such, the due one sent");
	const late = world({ env: ENV_SHADOW });
	late.db.prepare(`INSERT INTO ${Job.TABLE} (slot_key, mode, state, created_at, finished_at) VALUES (?, 'shadow', 'sent', '2026-12-03T13:31:00.000Z', '2026-12-03T13:31:05.000Z')`).run(YESTERDAY[0]);
	late.db.prepare(`INSERT INTO ${Job.TABLE} (slot_key, mode, state, created_at, finished_at) VALUES (?, 'shadow', 'sent', '2026-12-03T20:31:00.000Z', '2026-12-03T20:31:05.000Z')`).run(YESTERDAY[1]);
	const r46 = await late.tick(at("2026-12-04T14:16:00Z"));
	eq([late.mailer.transports.length, late.routeCalls.length, r46.slot, late.run().state, late.run().error_code], [0, 0, null, "missed", "CATCH_UP_PASSED"], "§7 a slot 46 minutes old: recorded missed, never built or sent");
	await late.tick(at("2026-12-04T14:20:00Z"));
	eq([late.mailer.transports.length, late.runs().filter((x) => x.slot_key === SLOT).length], [0, 1], "§7 ...and never later either");
	const r45 = world({ env: ENV_SHADOW });
	await r45.tick(at("2026-12-04T14:15:00Z"));
	eq([r45.mailer.sent.length, r45.run().state], [1, "sent"], "§7 45 minutes after the slot: still sent");
}

// ------------------------------------------------------------------ §8
async function denyChecks() {
	section("§8 the deny list holds");
	const w = world({ env: ENV_LIVE, denyList: DENY_UNIT, seedOpts: { units: { ...UNITS, 2: DENY_UNIT } } });
	await w.tick();
	const m = w.mailer.sent[0] || {};
	eq([w.mailer.sent.length, m.to, m.cc, m.envelope && m.envelope.to], [1, INTERNAL, undefined, [INTERNAL]], "§8 live, a protected number in a unit: only the internal note, never CHR's copy");
	ok(!recipientsOf(m).some((a) => /chrobinson/i.test(a)), "§8 ...CHR is not addressed");
	const all = [m.subject, m.html, m.text, ...w.notices.map((n) => `${n.title} ${n.body}`), ...w.log.lines, JSON.stringify(w.runs()), JSON.stringify(w.db.prepare("SELECT * FROM audit_trail").all())].join("\n");
	ok(!all.includes(DENY_UNIT), "§8 ...the note, the notice, the log, the row and the audit row never hold the matched text");
	eq([w.run().state, w.run().error_code, w.notices.map((n) => n.title)], ["held", "DENY_LIST_HIT", ["C.H. Robinson ETA digest: held"]], "§8 ...the row: held (DENY_LIST_HIT), one notice");
	ok(/\[HELD\]/.test(m.subject) && /Load 223456789/.test(m.text), "§8 ...the note names the row by load number");
	const sh = world({ env: ENV_SHADOW, denyList: DENY_UNIT, seedOpts: { units: { ...UNITS, 2: DENY_UNIT } } });
	await sh.tick();
	eq([sh.mailer.sent.length, sh.mailer.sent[0] && sh.mailer.sent[0].to, sh.run().state], [1, INTERNAL, "held"], "§8 shadow: the same note, held");
}

// ------------------------------------------------------------------ §9
async function nameChecks() {
	section("§9 no driver name anywhere it goes");
	const sheet = [
		...SHEET(),
		row("723456789", "In Transit", "Unknown Person", { "Drop-off Appointment": `12/04/2026 10:00 ask for ${NAMES.c}` }),
	];
	const w = world({
		env: { ...ENV_LIVE, CHR_ETA_DIGEST_GREETING: `Hello ${NAMES.c.split(" ")[0]},` },
		sheet,
		seedOpts: { units: { 1: "104", 2: "Quixote7", 3: "306" }, places: { 1: `${NAMES.a}, 742 Evergreen Terrace, Davenport, IA`, 2: "Zebulonville, IA", 3: "Ames, IA" } },
	});
	await w.tick();
	const lv = w.mailer.sent[0] || {};
	const sh = world({ env: { ...ENV_SHADOW, CHR_ETA_DIGEST_GREETING: `Hello ${NAMES.c.split(" ")[0]},` }, sheet, seedOpts: { units: { 1: "104", 2: "Quixote7", 3: "306" }, places: { 1: `${NAMES.a}, Davenport, IA`, 2: "Zebulonville, IA", 3: "Ames, IA" } } });
	await sh.tick();
	const si = sh.mailer.sent[0] || {};
	ok(lv.subject && si.subject, "§9 (check) both mails went", [lv.subject, si.subject]);
	const outputs = (x) => [x.mailer.sent.map((m) => [m.subject, m.html, m.text].join("\n")).join("\n"), ...x.log.lines, JSON.stringify(x.runs()),
		JSON.stringify(x.db.prepare("SELECT * FROM audit_trail").all()), JSON.stringify(x.db.prepare("SELECT * FROM dispatch_notifications").all())].join("\n");
	const out = `${outputs(w)}\n${outputs(sh)}`;
	eq((out.match(new RegExp(NAME_PARTS_RE.source, "gi")) || []).map((s) => s.toLowerCase()), [], "§9 no driver or contact name part in any subject, body, log line, row, audit row or notice");
	ok(!out.includes(PHONE) && !out.includes(MONEY) && !out.includes("742 Evergreen"), "§9 ...nor the planted phone, money or street");
	ok(!/@/.test(`${w.log.lines.join("\n")}${JSON.stringify(w.db.prepare("SELECT * FROM audit_trail").all())}`), "§9 ...and no address in a log line or audit row");
	const inputs = JSON.stringify([sheet, w.db.prepare("SELECT driver_name FROM drivers_directory").all(), w.db.prepare("SELECT unit_number FROM trucks").all(), w.db.prepare("SELECT geocoded_location FROM routemate_telemetry").all()]);
	ok(NAME_PARTS_RE.test(inputs) && inputs.includes(PHONE), "§9 (check) the same test finds the names in the runner's own inputs, so it has teeth");
	ok(/Hello,/.test(lv.text) && /Update to follow/.test(lv.text), "§9 (check) the greeting fell back to \"Hello,\" and the planted unit and city read \"Update to follow\"");
	ok(/Unit dropped \(person-shaped check\)/.test(si.text) && /Location dropped \(person-shaped check\)/.test(si.text), "§9 (check) the internal copy says why, without the value");
}

// ------------------------------------------------------------------ §10 / §11
async function followChecks() {
	section("§10 \"Update to follow\"");
	const UTF = D.UPDATE_TO_FOLLOW;
	const base = world({ env: ENV_SHADOW });
	const d0 = await base.job.build(NOW, NOW);
	eq(cellsOf(d0, "123456789"), { load: "123456789", unit: "104", status: "In Transit", location: "Davenport, IA", miles: "287", eta: "Today, 11:47 AM CST", notes: "" }, "§10 (check) a fresh fix and a route: the full In Transit row");
	eq(cellsOf(d0, "223456789"), { load: "223456789", unit: "205", status: "Assigned", location: "Des Moines, IA", miles: "412 (loaded)", eta: "Pickup ETA Today, 9:07 AM CST; delivery ETA: After pickup", notes: "" },
		"§10 (check) ...the Heading to Shipper row (a trailing country part read off the place)");
	eq(cellsOf(d0, "323456789"), { load: "323456789", unit: "306", status: "Assigned", location: "Ames, IA", miles: "412 (loaded)", eta: "7h 25m drive after loading", notes: "" }, "§10 (check) ...the At Shipper row");
	eq(d0.rows.map((r) => r.loadNumber), ["123456789", "223456789", "323456789"], "§10 (check) another broker's load and a delivered one are not listed");

	const stale = world({ env: ENV_SHADOW, seedOpts: { fixAge: { 1: 31, 2: 3, 3: 2 } } });
	const ds = await stale.job.build(NOW, NOW);
	eq([cellsOf(ds, "123456789").location, cellsOf(ds, "123456789").eta, cellsOf(ds, "123456789").miles, stale.routeCalls.filter((c) => c.leg === "delivery").length], [UTF, UTF, UTF, 0], "§10 a fix 31 minutes old: location, ETA and miles to follow; no route asked");
	const noDev = world({ env: ENV_SHADOW, deps: { deviceResolver: () => ({ vehicleForTruckAt: (id) => (id === 1 ? "" : DEVICE_OF[id]) }) } });
	const dn = await noDev.job.build(NOW, NOW);
	eq([cellsOf(dn, "123456789").location, cellsOf(dn, "123456789").eta, cellsOf(dn, "123456789").unit], [UTF, UTF, "104"], "§10 no device on the truck: to follow (the unit still shows)");
	const preLink = world({ env: ENV_SHADOW, seedOpts: { linkFrom: new Date(NOW - 4 * MIN).toISOString() } });
	const dl = await preLink.job.build(NOW, NOW);
	eq([cellsOf(dl, "123456789").location, cellsOf(dl, "123456789").eta, cellsOf(dl, "323456789").location], [UTF, UTF, "Ames, IA"], "§10 a fix from before the device's link (5 min old, linked 4 min ago): to follow; one after it shows");
	const seedLink = world({ env: ENV_SHADOW, seedOpts: { linkFrom: new Date(NOW - 4 * MIN).toISOString() } });
	seedLink.db.prepare("UPDATE eld_device_assignments SET assigned_by = 'system:seed'").run();
	eq(cellsOf(await seedLink.job.build(NOW, NOW), "123456789").location, "Davenport, IA", "§10 (check) ...a link the history seed opened is no link time: the fix shows");
	const nullRoute = world({ env: ENV_SHADOW, route: (from, to) => (legName(from, to) === "delivery" ? null : routeAnswer(from, to)) });
	const dr = await nullRoute.job.build(NOW, NOW);
	eq([cellsOf(dr, "123456789").location, cellsOf(dr, "123456789").eta, cellsOf(dr, "123456789").miles], ["Davenport, IA", UTF, UTF], "§10 a null route: the location shows, the ETA and its miles to follow");
	const throws = world({ env: ENV_SHADOW, route: () => { throw new Error("made-up"); } });
	eq(cellsOf(await throws.job.build(NOW, NOW), "123456789").eta, UTF, "§10 a route call that throws: to follow, never a guess");
	const noRec = world({ env: ENV_SHADOW, route: () => ({ routes: [{ durationMin: 10, distanceMiles: 5 }], recommendedIdx: 3 }) });
	eq(cellsOf(await noRec.job.build(NOW, NOW), "123456789").eta, UTF, "§10 an answer whose recommended route is missing: to follow");
	ok(/Routing unavailable \(delivery leg\)/.test((await nullRoute.job.build(NOW, NOW)).internal.text), "§10 ...the internal copy says why");

	section("§11 R1: the traffic-aware route, only the legs a row needs");
	const r1 = world({ env: ENV_SHADOW });
	await r1.job.build(NOW, NOW);
	eq(r1.routeCalls.map((c) => c.opts), r1.routeCalls.map(() => ({ alternatives: true })), "§11 every route call asks { alternatives: true }");
	eq(r1.routeCalls.map((c) => c.leg).sort(), ["delivery", "loaded", "loaded", "pickup"], "§11 In Transit: the delivery leg; Heading to Shipper: pickup and loaded; At Shipper: loaded. Nothing else");
	eq([cellsOf(d0, "123456789").miles, cellsOf(d0, "123456789").eta], ["287", "Today, 11:47 AM CST"], "§11 the recommended route's figures (the second of two), not the first's 999");
	const byStatus = async (status, ageMin = 5) => {
		const w = world({ env: ENV_SHADOW, sheet: [row("#123456789", status, NAMES.a)], seedOpts: { fixAge: { 1: ageMin, 2: 3, 3: 2 } } });
		await w.job.build(NOW, NOW);
		return w.routeCalls.map((c) => c.leg);
	};
	eq(await byStatus("Dispatched"), ["loaded"], "§11 Dispatched: the loaded leg only (no pickup leg)");
	eq(await byStatus("Assigned"), ["loaded"], "§11 Assigned: the loaded leg only");
	eq(await byStatus("Loading"), ["loaded"], "§11 Loading: the loaded leg only");
	eq(await byStatus("Heading to Shipper", 31), ["loaded"], "§11 Heading to Shipper with a stale fix: no pickup leg");
	eq(await byStatus("In Transit", -6), [], "§11 a fix stamped ahead of the clock: no leg from the truck");
	eq(await byStatus("At Receiver"), [], "§11 a status not listed: no leg at all");
	// The legs the job asks for give the same row as every leg would, for each status whose row reads them.
	for (const status of ["In Transit", "Heading to Shipper", "At Shipper", "Loading"]) {
		for (const fresh of [true, false]) {
			const fix = { lat: 41.5, lng: -90.5, atMs: NOW - (fresh ? 5 : 31) * MIN, city: "Davenport", state: "IA" };
			const load = (legs) => ({ row: row("123456789", status, NAMES.a), unit: "104", legs, fix, appointment: "12/04/2026 14:00", receiver: {} });
			const allLegs = { pickup: { minutes: 95, miles: 80 }, loaded: { minutes: 445, miles: 412 }, delivery: { minutes: 255, miles: 287 } };
			const need = Job.legsNeeded(status.toLowerCase(), fix, NOW);
			const only = Object.fromEntries(need.map((k) => [k, allLegs[k]]));
			const full = D.buildDigest({ nowMs: NOW, headers: HEADERS, loads: [load(allLegs)], denyList: DENY_NONE });
			const part = D.buildDigest({ nowMs: NOW, headers: HEADERS, loads: [load(only)], denyList: DENY_NONE });
			eq([part.rows[0].cells, part.rows[0].reasons], [full.rows[0].cells, full.rows[0].reasons], `§11 ${status}, ${fresh ? "fresh" : "stale"} fix: ${JSON.stringify(need)} give the same row as every leg`);
		}
	}
	eq(Job.legOfRoute({ routes: [{ durationMin: 500, distanceMiles: 400 }, { durationMin: 90, distanceMiles: 61 }], recommendedIdx: 1 }), { minutes: 90, miles: 61 }, "§11 legOfRoute(): the recommended route's minutes and miles");
	eq([Job.legOfRoute(null), Job.legOfRoute({ routes: [] }), Job.legOfRoute({ points: [], distanceMiles: 3, durationMin: 4 }), Job.legOfRoute({ routes: [{ durationMin: -1, distanceMiles: 2 }], recommendedIdx: 0 }), Job.legOfRoute({ routes: [{}], recommendedIdx: "0" })],
		[null, null, null, null, null], "§11 ...null for no answer, no routes, the lean shape, a negative figure, a bad index");
}

// ------------------------------------------------------------------ §12 / §13
async function zeroAndPreviewChecks() {
	section("§12 zero loads");
	for (const env of [ENV_SHADOW, ENV_LIVE]) {
		const w = world({ env, sheet: [row("423456789", "In Transit", NAMES.a, { Email: "made-up.agent@example-broker.test" }), row("523456789", "Delivered", NAMES.b)] });
		await w.tick();
		const m = w.mailer.sent[0] || {};
		eq([w.mailer.sent.length, m.to, m.cc, w.run().state, w.run().error_code, w.run().row_count, w.routeCalls.length], [1, INTERNAL, undefined, "suppressed", "NO_LOADS", 0, 0], `§12 ${env.CHR_ETA_DIGEST_MODE}: the internal note only (suppressed)`);
		ok(/No CHR loads Assigned or In Transit at 7:30 AM CST; nothing was sent to CHR\./.test(m.text), `§12 ${env.CHR_ETA_DIGEST_MODE}: ...its one line`);
	}

	section("§13 the preview");
	for (const env of [ENV_SHADOW, ENV_LIVE]) {
		const w = await world({ env }).serve();
		const sa = await w.get(Job.PREVIEW_PATH, SA);
		ok(sa.status === 200 && /html/.test(sa.type) && /Internal only/.test(sa.text) && sa.text.includes(D.escapeHtml(D.PREVIEW_PREFIX)) && /123456789/.test(sa.text), `§13 ${env.CHR_ETA_DIGEST_MODE}: a Super Admin gets the internal copy's HTML under the preview subject`, sa.status);
		eq(sa.cache, "no-store", `§13 ${env.CHR_ETA_DIGEST_MODE}: ...not cached`);
		for (const [label, user, code] of [["a Dispatcher", DISP, 403], ["a Driver", DRIVER, 403], ["an Investor", INVESTOR, 403], ["signed out", null, 401]]) {
			const r = await w.get(Job.PREVIEW_PATH, user);
			eq([r.status, /Internal only/.test(r.text)], [code, false], `§13 ${env.CHR_ETA_DIGEST_MODE}: ${label} ${code}, nothing built for them`);
		}
		eq([w.mailer.transports.length, w.db.prepare(`SELECT COUNT(*) AS n FROM ${Job.TABLE}`).get().n, w.db.prepare("SELECT COUNT(*) AS n FROM audit_trail").get().n, w.notices.length], [0, 0, 0, 0],
			`§13 ${env.CHR_ETA_DIGEST_MODE}: it sends nothing and writes no row, audit row or notice`);
		ok(/7:30 AM CST/.test(sa.text), `§13 ${env.CHR_ETA_DIGEST_MODE}: labelled with the slot under way`);
		await closeAll();
	}
	const ahead = world({ env: ENV_SHADOW });
	eq([ahead.job.previewSlot(at("2026-12-04T15:00:00Z")).key, ahead.job.previewSlot(at("2026-12-05T04:00:00Z")).key, ahead.job.previewSlot(at("2026-12-04T14:15:00Z")).key],
		[SLOT_PM, "2026-12-05T07:30 America/Chicago", SLOT], "§13 the preview's slot: the next one, or the one under way within its 45 minutes");
	const busy = await world({ env: ENV_SHADOW, deps: { getJobTrackingCached: () => new Promise(() => {}) } }).serve();
	const pending = busy.get(Job.PREVIEW_PATH, SA);
	await new Promise((r) => setTimeout(r, 50));
	const second = await busy.get(Job.PREVIEW_PATH, SA);
	eq([second.status, second.json && second.json.code], [429, "PREVIEW_BUSY"], "§13 one preview build at a time");
	void pending.catch(() => {});
	await closeAll();
}

// ------------------------------------------------------------------ §14 the sender
async function senderChecks() {
	section("§14 the sender");
	const msg = { user: MAILBOX.user, pass: MAILBOX.pass, to: INTERNAL, cc: [], subject: "Made-up subject", html: "<p>made up</p>", text: "made up", messageId: Send.newMessageId(MAILBOX.user) };
	ok(/^<[0-9a-f-]{36}\.eta-digest@example\.test>$/.test(msg.messageId), "§14 a Message-ID on the mailbox's own domain", msg.messageId);
	ok(/@logisx\.invalid>$/.test(Send.newMessageId("not an address")), "§14 ...and a placeholder domain without one");
	const m1 = fakeMailer();
	eq(await Send.createSender({ nodemailer: m1 })({ ...msg, cc: [CHR_TO.replace("chrobinson.com", "example.test")] }), { ok: true }, "§14 a message goes");
	const sent = m1.sent[0] || {};
	eq([m1.verified, m1.closed, sent.envelope, sent.cc, sent.text, sent.html, sent.messageId, sent.disableFileAccess, sent.disableUrlAccess, Object.keys(m1.transports[0]).sort()],
		[1, 1, { from: MAILBOX.user, to: [INTERNAL, "made-up.agent@example.test"] }, ["made-up.agent@example.test"], "made up", "<p>made up</p>", msg.messageId, true, true,
			["auth", "connectionTimeout", "greetingTimeout", "service", "socketTimeout"]],
		"§14 ...verified first, then sent: the envelope exactly To and Cc, HTML and text, the job's Message-ID, file and URL access off, the auto-invoice timeouts");
	for (const [label, over, code] of [
		["a display name in To", { to: `Made Up <${INTERNAL}>` }, "SEND_RECIPIENT"], ["two Cc", { cc: ["a@example.test", "b@example.test"] }, "SEND_RECIPIENT"],
		["Cc the To again", { cc: [INTERNAL.toUpperCase()] }, "SEND_RECIPIENT"], ["a list in To", { to: `${INTERNAL},other@example.test` }, "SEND_RECIPIENT"],
		["a line break in the subject", { subject: "Made-up\r\nBcc: other@example.test" }, "SEND_CONTENT"], ["no text part", { text: "" }, "SEND_CONTENT"],
		["no Message-ID", { messageId: "" }, "SEND_MESSAGE_ID"], ["no password", { pass: "" }, "SEND_MAILBOX"],
	]) {
		const m = fakeMailer();
		let err = null;
		try { await Send.createSender({ nodemailer: m })({ ...msg, ...over }); } catch (e) { err = e; }
		eq([err && err.code, err && err.outcome, m.transports.length], [code, "refused", 0], `§14 ${label}: refused before any connection`);
	}
	let noNm = null;
	try { await Send.createSender({})(msg); } catch (e) { noNm = e; }
	eq([noNm && noNm.code, noNm && noNm.outcome], ["SEND_SETUP", "refused"], "§14 no nodemailer: refused");
	for (const [label, opts, outcome, code] of [
		["the login refused", { verifyError: Object.assign(new Error(INTERNAL), { code: "EAUTH" }) }, "login", "EAUTH"],
		["the connection refused at verify", { verifyError: Object.assign(new Error(INTERNAL), { code: "ECONNECTION" }) }, "refused", "ECONNECTION"],
		["an envelope refused", { sendError: Object.assign(new Error(INTERNAL), { code: "EENVELOPE" }) }, "refused", "EENVELOPE"],
		["a socket timeout after the body", { sendError: Object.assign(new Error(INTERNAL), { code: "ETIMEDOUT", timeoutType: "SOCKET_TIMEOUT" }) }, "unknown", "ETIMEDOUT"],
		["a dropped connection while sending", { sendError: Object.assign(new Error(INTERNAL), { code: "ECONNECTION" }) }, "unknown", "ECONNECTION"],
		["a code that is not a code", { sendError: Object.assign(new Error(INTERNAL), { code: `x ${INTERNAL}` }) }, "unknown", "ERROR"],
	]) {
		const m = fakeMailer(opts);
		let err = null;
		try { await Send.createSender({ nodemailer: m })(msg); } catch (e) { err = e; }
		eq([err && err.code, err && err.outcome, err && err.message.includes("@"), m.closed], [code, outcome, false, 1], `§14 ${label}: ${outcome} (${code}), never the server's text; the transport closed`);
	}
	eq([Job.placeOf("Davenport, IA"), Job.placeOf("742 Evergreen Terrace, Davenport, IA 52801, USA"), Job.placeOf("Davenport"), Job.placeOf(""), Job.placeOf(null)],
		[{ city: "Davenport", state: "IA" }, { city: "Davenport", state: "IA 52801" }, { city: "", state: "" }, { city: "", state: "" }, { city: "", state: "" }], "§14 placeOf(): the two parts before a country part");
	let threw = null;
	try { Job.create({ db: makeDb(), settings: Job.readSettings({}), fetch: () => null }); } catch (e) { threw = e; }
	ok(threw && /fetch is not a dependency of this module/.test(threw.message), "§14 create() refuses a dependency it does not list (a network client)");
	eq(outbound, { fetch: 0, https: 0 }, "§14 nothing reached the network in the whole run");
}

// ------------------------------------------------------------------ §15
async function replicaChecks() {
	section("§15 the replica rules and the settings example");
	for (const n of ["CHR_ETA_DIGEST_TO", "CHR_ETA_DIGEST_INTERNAL_TO", "CHR_ETA_DIGEST_GREETING"]) {
		eq(replicaRules.classifySetting(n, "made-up", { readByApp: new Set([n]) }).rule, "production only: names a production target", `§15 ${n}: never copied to a replica`);
	}
	eq(replicaRules.classifySetting("CHR_ETA_DIGEST_MODE", "live", { readByApp: new Set(["CHR_ETA_DIGEST_MODE"]) }).rule, "production only: switches on an alert that sends", "§15 CHR_ETA_DIGEST_MODE: a send switch, never copied");
	eq(replicaRules.enableRefusal("CHR_ETA_DIGEST_PREVIEW_ENABLED"), null, "§15 replica:start --enable CHR_ETA_DIGEST_PREVIEW_ENABLED is accepted (the preview only)");
	const libSrc = fs.readFileSync(path.join(ROOT, "lib", "eta-digest-job.js"), "utf8");
	const read = replicaRules.namesReadBy([libSrc]);
	eq(["CHR_ETA_DIGEST_MODE", "CHR_ETA_DIGEST_TO", "CHR_ETA_DIGEST_INTERNAL_TO", "CHR_ETA_DIGEST_GREETING", "CHR_ETA_DIGEST_PREVIEW_ENABLED"].filter((n) => !read.has(n)), [],
		"§15 the module reads all five where the replica rules' scanner sees them");
	const example = fs.readFileSync(path.join(ROOT, ".env.example"), "utf8");
	eq(["CHR_ETA_DIGEST_MODE", "CHR_ETA_DIGEST_TO", "CHR_ETA_DIGEST_INTERNAL_TO", "CHR_ETA_DIGEST_GREETING", "CHR_ETA_DIGEST_PREVIEW_ENABLED"].filter((n) => !new RegExp(`^# ${n}=$`, "m").test(example)), [],
		"§15 the settings example lists each, with no value");
	ok(!/chrobinson\.com\b[^\n]*@|@chrobinson\.com/.test(example.slice(example.indexOf("C.H. Robinson ETA digest"))), "§15 ...and names no CHR address");
}

async function main() {
	await settingsChecks();
	await offChecks();
	await blockChecks();
	await addressingChecks();
	await refusalChecks();
	await oncePerSlotChecks();
	await denyChecks();
	await nameChecks();
	await followChecks();
	await zeroAndPreviewChecks();
	await senderChecks();
	await replicaChecks();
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
