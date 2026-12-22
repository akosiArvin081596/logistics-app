#!/usr/bin/env node
/**
 * The CHR ETA digest job (lib/eta-digest-job.js), its sender
 * (lib/eta-digest-send.js) and server.js's <eta-digest-wiring> block.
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
 *   §10 "Update to follow": a fix too old for an ETA (its town stays), no
 *       device, a fix before the link, a null route; a truck parked for hours
 *       (RouteMate's fix, the newest the device has): its town, and reported
 *       stopped, its ETA; past 3 hours a fix must postdate the open link row
 *   §11 the traffic-aware route ({ alternatives: true }), the recommended
 *       route, only the legs a row needs; the tracking page's legs 4 at a time
 *       at most, the email's one at a time
 *   §12 zero loads: the internal note only
 *   §13 the preview: Super Admin 200, other roles 403, signed out 401; it writes
 *       and sends nothing
 *   §14 the sender: verify then send, the envelope, file and URL access off, the
 *       outcome; the pure helpers
 *   §15 the replica rules and the settings example
 *   §16 the clock read after the fixes; no deny list holds; the CHR connection's
 *       own values; only the claim's INSERT decides a send; RouteMate's place
 *       text ("5mi NW of Waco, TX"); live's internal copy when a row is flagged
 *   §17 which fix is read (never one stamped after the clock or ahead of its
 *       receipt; the newest; the 2-hour edge of a truck leg); a status cell such as
 *       "constructor"; a load left out for its Load ID in live; failures that
 *       say what failed; CHR's send recorded before the internal copy; the
 *       recipient backstop; the claim raced on one SQLite file; the timings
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
const RATE_LIMIT = require(path.join(ROOT, "node_modules", "express-rate-limit"));
const IP_KEY = RATE_LIMIT.ipKeyGenerator;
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

function makeDb(file = ":memory:") {
	const db = new Database(file);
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
// Truck 104's place in RouteMate's own form ("<distance> <bearing> of <town>, ST").
function seed(db, { fixAge = { 1: 5, 2: 3, 3: 2 }, places = { 1: "5mi NW of Davenport, IA", 2: "Des Moines, IA, USA", 3: "Ames, IA" }, units = UNITS, linkFrom = "2026-11-01T00:00:00.000Z" } = {}) {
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
		addFix(db, DEVICE_OF[id], NOW - ageMin * MIN, places[id], { lat: fix[id][0], lng: fix[id][1] });
		// A newer row the gate dropped: never read.
		addFix(db, DEVICE_OF[id], NOW - (ageMin - 1) * MIN, `${NAMES.a}, 742 Evergreen Terrace, Springfield, IL`, { lat: 0, lng: 0, dropped: "invalid_coords" });
	}
}
// SQLite's own CURRENT_TIMESTAMP form (UTC), as fetched_at holds the server's receipt time.
const sqliteStamp = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
// One telemetry row, received 30 seconds after its stamp unless `fetchedMs` says otherwise;
// moving (20 m/s) and written by RouteMate unless `speed` and `source` say otherwise.
function addFix(db, device, stampMs, place, { lat = 41.52, lng = -90.58, fetchedMs = stampMs + 30 * 1000, dropped = "", speed = 20, source = "routemate" } = {}) {
	db.prepare(`INSERT INTO routemate_telemetry (routemate_vehicle_id, latitude, longitude, speed, location_date_ms, dropped_reason, source, geocoded_location, fetched_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(device, lat, lng, speed, stampMs, dropped, source, place, sqliteStamp(fetchedMs));
}

// A nodemailer that records, with a knob for each failure.
// `hang` (true, or a test of the mail) never answers; `gate` (a promise) answers once it settles.
function fakeMailer({ verifyError = null, sendError = null, hang = false, gate = null } = {}) {
	const m = { transports: [], sent: [], verified: 0, closed: 0, started: 0 };
	m.createTransport = (opts) => {
		m.transports.push(opts);
		return {
			verify: async () => { m.verified++; if (verifyError) throw verifyError; return true; },
			sendMail: async (mail) => {
				m.started++;
				if (hang === true || (typeof hang === "function" && hang(mail))) await new Promise(() => {});
				if (gate) await gate;
				const err = typeof sendError === "function" ? sendError(mail) : sendError;
				if (err) throw err;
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
function world({ env = ENV_SHADOW, replica = false, db = null, seedOpts = {}, sheet = SHEET(), mailer = fakeMailer(), now = NOW, deps = {}, route = routeAnswer, mailbox = MAILBOX, denyList = DENY_NONE, settings = null } = {}) {
	const w = { routeCalls: [], notices: [], sheetReads: 0, clock: now, mailer, mailbox };
	w.log = quietLog();
	w.db = db || makeDb();
	w.H = db && db.__lift ? db.__lift : liftInto(w.db, w.log);
	w.db.__lift = w.H;
	if (!db) seed(w.db, seedOpts);
	w.cache = deepFreeze({ headers: HEADERS.slice(), data: sheet.map((r) => ({ ...r })) });
	w.settings = settings || Job.readSettings(env, { replica });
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
// Made-up CHR connection values, as the C.H. Robinson block's chrConnection holds them.
const CONNECTION = Object.freeze({ baseUrl: "", tokenUrl: "", clientId: "XQCLIENT99", clientSecret: "made-up-secret-canary-0002", carrierCode: "XQCODE7788" });
const DEPS_HANDED = ["db", "deviceResolver", "denyList", "denyExact", "getJobTrackingCached", "linkedSinceMs", "liveJobTrackingView", "log", "logAudit", "mailbox", "notify", "route", "sendMail",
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
		chrConnection: CONNECTION,
		rateLimit: RATE_LIMIT,
		ipKeyGenerator: IP_KEY,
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
	w.app = app;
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
// The preview route's handlers, in the order Express runs them.
const previewStack = (app) => {
	const layer = ((app._router && app._router.stack) || []).find((l) => l.route && l.route.path === Job.PREVIEW_PATH);
	return layer ? layer.route.stack.map((l) => l.handle) : [];
};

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
	eq(deps.denyExact, [CONNECTION.carrierCode, CONNECTION.clientId], "§3 the CHR connection's carrier code and client id are handed in as exact deny values");
	ok(![...off.log.lines, ...den.log.lines].some((l) => l.includes(CONNECTION.carrierCode) || l.includes(CONNECTION.clientId)), "§3 ...and never logged");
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
	// The limiter: after the role gate, ten previews a minute per account.
	const lim = await blockWorld({ env: ENV_SHADOW, startsJobAnswer: false });
	const stack = previewStack(lim.app);
	ok(stack.length === 3 && typeof stack[1].resetKey === "function" && stack[2].name === "etaDigestPreview", "§3 the preview's handlers: the role gate, then the rate limiter, then the preview", stack.map((h) => h.name));
	const tries = [];
	for (let i = 0; i < 11; i++) tries.push((await lim.get(Job.PREVIEW_PATH, SA)).status);
	const limited = await lim.get(Job.PREVIEW_PATH, SA);
	eq([tries.slice(0, 10).every((s) => s === 200), tries[10], limited.json && limited.json.code], [true, 429, "PREVIEW_RATE_LIMITED"], "§3 ...a Super Admin's 11th preview in a minute: 429");
	eq([(await lim.get(Job.PREVIEW_PATH, DISP)).status, (await lim.get(Job.PREVIEW_PATH, null)).status], [403, 401], "§3 ...a Dispatcher still meets the role gate (403), and signed out 401");
	eq([lim.routeCalls, lim.transports], [0, 0], "§3 ...with no deny list loaded: no route call, no mail");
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
		seedOpts: { units: { 1: "104", 2: "Quixote7", 3: "306" }, places: { 1: `${NAMES.a}, 742 Evergreen Terrace, Davenport, IA`, 2: "Zebulon, IA", 3: "Ames, IA" } },
	});
	await w.tick();
	const lv = w.mailer.sent[0] || {};
	const sh = world({ env: { ...ENV_SHADOW, CHR_ETA_DIGEST_GREETING: `Hello ${NAMES.c.split(" ")[0]},` }, sheet, seedOpts: { units: { 1: "104", 2: "Quixote7", 3: "306" }, places: { 1: `${NAMES.a}, Davenport, IA`, 2: "Zebulon, IA", 3: "Ames, IA" } } });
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
	const d0 = await base.job.build(NOW);
	eq(cellsOf(d0, "123456789"), { load: "123456789", unit: "104", status: "In Transit", location: "Davenport, IA", miles: "287", eta: "Today, 11:47 AM CST", notes: "" }, "§10 (check) a fresh fix and a route: the full In Transit row");
	eq(cellsOf(d0, "223456789"), { load: "223456789", unit: "205", status: "Assigned", location: "Des Moines, IA", miles: "After pickup", eta: "Pickup ETA Today, 9:07 AM CST; delivery ETA: After pickup", notes: "" },
		"§10 (check) ...the Heading to Shipper row (a trailing country part read off the place), no miles before pickup");
	eq(cellsOf(d0, "323456789"), { load: "323456789", unit: "306", status: "Assigned", location: "Ames, IA", miles: "After pickup", eta: "7h 25m drive after loading", notes: "" }, "§10 (check) ...the At Shipper row");
	eq(d0.rows.map((r) => r.loadNumber), ["123456789", "223456789", "323456789"], "§10 (check) another broker's load and a delivered one are not listed");
	eq(d0.rows.map((r) => r.jobStatus), ["In Transit", "Heading to Shipper", "At Shipper"], "§10 (check) each row's Job Status as the dashboard writes it");

	const stale = world({ env: ENV_SHADOW, seedOpts: { fixAge: { 1: 31, 2: 3, 3: 2 } } });
	const ds = await stale.job.build(NOW);
	eq([cellsOf(ds, "123456789").location, cellsOf(ds, "123456789").eta, cellsOf(ds, "123456789").miles, stale.routeCalls.filter((c) => c.leg === "delivery").length], ["Davenport, IA", "Today, 11:47 AM CST", "287", 1],
		"§10 a fix 31 minutes old: its town, and the ETA and miles from it (2 hours); the route asked");
	const old = world({ env: ENV_SHADOW, seedOpts: { fixAge: { 1: 125, 2: 3, 3: 2 } } });
	const dold = await old.job.build(NOW);
	eq([cellsOf(dold, "123456789").location, cellsOf(dold, "123456789").eta, cellsOf(dold, "123456789").miles, old.routeCalls.filter((c) => c.leg === "delivery").length], ["Davenport, IA", UTF, UTF, 0],
		"§10 a moving fix 2 h 5 min old: its town only; no ETA or miles, no route asked");
	const noDev = world({ env: ENV_SHADOW, deps: { deviceResolver: () => ({ vehicleForTruckAt: (id) => (id === 1 ? "" : DEVICE_OF[id]) }) } });
	const dn = await noDev.job.build(NOW);
	eq([cellsOf(dn, "123456789").location, cellsOf(dn, "123456789").eta, cellsOf(dn, "123456789").unit], [UTF, UTF, "104"], "§10 no device on the truck: to follow (the unit still shows)");
	const preLink = world({ env: ENV_SHADOW, seedOpts: { linkFrom: new Date(NOW - 4 * MIN).toISOString() } });
	const dl = await preLink.job.build(NOW);
	eq([cellsOf(dl, "123456789").location, cellsOf(dl, "123456789").eta, cellsOf(dl, "323456789").location], [UTF, UTF, "Ames, IA"], "§10 a fix from before the device's link (5 min old, linked 4 min ago): to follow; one after it shows");
	const seedLink = world({ env: ENV_SHADOW, seedOpts: { linkFrom: new Date(NOW - 4 * MIN).toISOString() } });
	seedLink.db.prepare("UPDATE eld_device_assignments SET assigned_by = 'system:seed'").run();
	eq(cellsOf(await seedLink.job.build(NOW), "123456789").location, "Davenport, IA", "§10 (check) ...a link the history seed opened is no link time: the fix shows");
	const nullRoute = world({ env: ENV_SHADOW, route: (from, to) => (legName(from, to) === "delivery" ? null : routeAnswer(from, to)) });
	const dr = await nullRoute.job.build(NOW);
	eq([cellsOf(dr, "123456789").location, cellsOf(dr, "123456789").eta, cellsOf(dr, "123456789").miles], ["Davenport, IA", UTF, UTF], "§10 a null route: the location shows, the ETA and its miles to follow");
	const throws = world({ env: ENV_SHADOW, route: () => { throw new Error("made-up"); } });
	eq(cellsOf(await throws.job.build(NOW), "123456789").eta, UTF, "§10 a route call that throws: to follow, never a guess");
	const noRec = world({ env: ENV_SHADOW, route: () => ({ routes: [{ durationMin: 10, distanceMiles: 5 }], recommendedIdx: 3 }) });
	eq(cellsOf(await noRec.job.build(NOW), "123456789").eta, UTF, "§10 an answer whose recommended route is missing: to follow");
	ok(/Routing unavailable \(delivery leg\)/.test((await nullRoute.job.build(NOW)).internal.text), "§10 ...the internal copy says why");

	// A truck parked 4 h 30 min whose newest fix is RouteMate's (an older Linxup row under the same device id).
	const parkedWorld = ({ rmAge = 270, lxAge = 360, rmSpeed = 0 } = {}) => {
		const w = world({ env: ENV_SHADOW, seedOpts: { fixAge: { 1: null, 2: 3, 3: 2 } } });
		addFix(w.db, DEVICE_OF[1], NOW - lxAge * MIN, "Oldtown, LA", { speed: 0, source: "linxup" });
		addFix(w.db, DEVICE_OF[1], NOW - rmAge * MIN, "3mi E of Parkedville, LA", { speed: rmSpeed, source: "routemate" });
		return w;
	};
	const pk = parkedWorld();
	const dpk = await pk.job.build(NOW);
	const rpk = dpk.rows.find((r) => r.loadNumber === "123456789") || {};
	eq([cellsOf(dpk, "123456789"), pk.routeCalls.filter((c) => c.leg === "delivery").length],
		[{ load: "123456789", unit: "104", status: "In Transit", location: "Parkedville, LA", miles: "287", eta: "Stopped · 4h 15m drive left", notes: "" }, 1],
		"§10 parked 4 h 30 min, RouteMate's fix the newest and reported stopped: its town, the miles left and the drive left from where it stands (no clock time)");
	eq([rpk.stale, rpk.reasons], [true, ["Stale ELD data, last seen 4h 30m ago"]], "§10 ...the internal copy still says how long the ELD has been quiet");
	ok(!/ago|stale/i.test(dpk.chr ? dpk.chr.text : "ago"), "§10 ...CHR's copy holds no age and no word of staleness");
	const pkMoving = await parkedWorld({ rmSpeed: 20 }).job.build(NOW);
	eq([cellsOf(pkMoving, "123456789").location, cellsOf(pkMoving, "123456789").eta], ["Parkedville, LA", UTF], "§10 ...its last report moving: the town, no ETA");
	// "Stopped" only on evidence read from the device's own fixes, never one speed reading.
	const trail = async (fixes) => {
		const w = world({ env: ENV_SHADOW, seedOpts: { fixAge: { 1: null, 2: 3, 3: 2 } } });
		for (const [ageMin, lat, lng, speed] of fixes) addFix(w.db, DEVICE_OF[1], NOW - ageMin * MIN, "Davenport, IA", { lat, lng, speed });
		const dg = await w.job.build(NOW);
		return cellsOf(dg, "123456789").eta;
	};
	// Every minute for 20 minutes at one spot, 0 m/s, the newest a minute old.
	eq(await trail(Array.from({ length: 21 }, (_, i) => [1 + i, 41.52, -90.58, 0])), "Stopped · 4h 15m drive left",
		"§10 fixes 20 minutes in one place (within GPS noise), the newest a minute old: \"Stopped\" and the drive left");
	// Driving east at 25 m/s, then one 0 m/s fix a minute ago at a light.
	eq(await trail([[1, 41.52, -90.58, 0], ...Array.from({ length: 10 }, (_, i) => [2 + i, 41.52, -90.6 - 0.02 * i, 25])]), "Today, 11:47 AM CST",
		"§10 a fresh 0 m/s fix after fixes moving: a clock-time ETA, not \"Stopped\"");
	// A device that only ever sends 0, its fixes moving about 1.7 km a minute.
	const zeros = Array.from({ length: 10 }, (_, i) => [1 + i, 41.52, -90.58 - 0.02 * i, 0]);
	eq(await trail(zeros), "Today, 11:47 AM CST", "§10 a device that only ever sends 0 while its fixes keep moving: not \"Stopped\"");
	eq(await trail(zeros.map(([a, ...rest]) => [a + 19, ...rest])), "Today, 11:47 AM CST", "§10 ...nor when it then goes quiet 20 minutes (its last move had no speed to show it)");
	// Driving at 25 m/s into a yard, the last fix there at 0 m/s, then quiet 20 minutes.
	eq(await trail([[20, 41.52, -90.58, 0], [21, 41.52, -90.62, 25], [22, 41.52, -90.66, 25]]), "Stopped · 4h 15m drive left",
		"§10 quiet 20 minutes after a stopped last fix (its move came with a speed): \"Stopped\"");
	const lxNewer = await parkedWorld({ rmAge: 270, lxAge: 60 }).job.build(NOW);
	eq(cellsOf(lxNewer, "123456789").location, "Oldtown, LA", "§10 the Linxup row the newer one: that town (the newest fix of the device, whoever wrote it)");

	// Past 3 hours an unknown link time no longer keeps a fix: it must postdate the open link row.
	const linkWorld = (linkAgoMin, fixAgoMin) => {
		const w = world({ env: ENV_SHADOW, seedOpts: { fixAge: { 1: null, 2: 3, 3: 2 }, linkFrom: new Date(NOW - linkAgoMin * MIN).toISOString() } });
		w.db.prepare("UPDATE eld_device_assignments SET assigned_by = 'system:seed'").run();
		addFix(w.db, DEVICE_OF[1], NOW - fixAgoMin * MIN, "Faketown, IA", { speed: 0 });
		return w;
	};
	const beforeRow = await linkWorld(240, 300).job.build(NOW);
	eq([cellsOf(beforeRow, "123456789").location, (beforeRow.rows.find((r) => r.loadNumber === "123456789") || {}).noFix], [UTF, true],
		"§10 a fix 5 hours old from before a seeded link row opened 4 hours ago: not read");
	eq(cellsOf(await linkWorld(240, 210).job.build(NOW), "123456789").location, "Faketown, IA", "§10 ...one 3 h 30 min old, after the row opened: read");
	eq(cellsOf(await linkWorld(120, 179).job.build(NOW), "123456789").location, "Faketown, IA", "§10 ...one 2 h 59 min old before it: read, as before (inside the per-load tracker's 3 hours)");
	const unreadable = linkWorld(240, 210);
	const realPrepare = unreadable.db.prepare.bind(unreadable.db);
	unreadable.db.prepare = (sql) => {
		if (/^SELECT assigned_from FROM eld_device_assignments/.test(sql)) throw new Error("SQLITE_IOERR: made-up disk fault");
		return realPrepare(sql);
	};
	const dun = await unreadable.job.build(NOW);
	unreadable.db.prepare = realPrepare;
	eq([cellsOf(dun, "123456789").location, unreadable.log.lines.some((l) => /a device link could not be read \(Error\)/.test(l))], [UTF, true],
		"§10 the link row unreadable: an old fix is not read, and the log says so in fixed words");

	section("§11 the traffic-aware route, only the legs a row needs");
	const r1 = world({ env: ENV_SHADOW });
	await r1.job.build(NOW);
	eq(r1.routeCalls.map((c) => c.opts), r1.routeCalls.map(() => ({ alternatives: true })), "§11 every route call asks { alternatives: true }");
	eq(r1.routeCalls.map((c) => c.leg).sort(), ["delivery", "loaded", "loaded", "pickup"], "§11 In Transit: the delivery leg; Heading to Shipper: pickup and loaded; At Shipper: loaded. Nothing else");
	eq([cellsOf(d0, "123456789").miles, cellsOf(d0, "123456789").eta], ["287", "Today, 11:47 AM CST"], "§11 the recommended route's figures (the second of two), not the first's 999");
	const byStatus = async (status, ageMin = 5) => {
		const w = world({ env: ENV_SHADOW, sheet: [row("#123456789", status, NAMES.a)], seedOpts: { fixAge: { 1: ageMin, 2: 3, 3: 2 } } });
		const dg = await w.job.build(NOW);
		return { legs: w.routeCalls.map((c) => c.leg), cells: cellsOf(dg, "123456789") };
	};
	for (const status of ["Dispatched", "Assigned"]) {
		const b = await byStatus(status);
		eq([b.legs, b.cells.status, b.cells.eta, b.cells.miles, b.cells.location], [["loaded"], "Assigned", "Pickup ETA to follow", "After pickup", "Davenport, IA"], `§11 ${status}: the loaded leg only (the page's haul line); "Pickup ETA to follow", miles after pickup`);
	}
	eq((await byStatus("Loading")).legs, ["loaded"], "§11 Loading: the loaded leg only");
	eq((await byStatus("Heading to Shipper", 31)).legs.sort(), ["loaded", "pickup"], "§11 Heading to Shipper with a fix 31 minutes old: the pickup leg too (2 hours)");
	eq((await byStatus("Heading to Shipper", 121)).legs, ["loaded"], "§11 Heading to Shipper with a moving fix 2 h 1 min old: no pickup leg");
	const ahead = await byStatus("In Transit", -6);
	eq([ahead.legs, ahead.cells.location, ahead.cells.eta], [[], D.UPDATE_TO_FOLLOW, D.UPDATE_TO_FOLLOW], "§11 a fix stamped ahead of the clock: no leg from the truck, location and ETA to follow");
	eq((await byStatus("At Receiver")).legs, [], "§11 a status not listed: no leg at all");
	// The most route calls in flight at once, over eight loads with one leg each.
	const mostInFlight = async (opts) => {
		const ids = Array.from({ length: 8 }, (_, i) => `62345678${i}`);
		let inFlight = 0;
		let most = 0;
		const route = async (from, to) => {
			most = Math.max(most, ++inFlight);
			await settle(3);
			inFlight--;
			return routeAnswer(from, to);
		};
		const w = world({ env: ENV_SHADOW, sheet: ids.map((id) => row(id, "Dispatched", NAMES.a)), route });
		for (const id of ids) w.db.prepare("INSERT INTO load_coordinates (load_id, origin_lat, origin_lng, dest_lat, dest_lng) VALUES (?, ?, ?, ?, ?)").run(id, PICKUP.lat, PICKUP.lng, DROP.lat, DROP.lng);
		await w.job.build(NOW, opts);
		return [w.routeCalls.length, most];
	};
	eq([await mostInFlight({ page: true }), await mostInFlight({})], [[8, 4], [8, 1]], "§11 eight legs: the tracking page's build asks 4 at a time at most, the email's exactly 1");
	// The legs the job asks for give the same row as every leg would, for every listed status.
	for (const status of ["In Transit", "Heading to Shipper", "At Shipper", "Loading", "Dispatched", "Assigned"]) {
		for (const [label, ageMin, speed] of [["fresh", 5, 20], ["31 minutes old", 31, 20], ["moving, 2 h 5 min old", 125, 20], ["stopped, 5 hours old", 300, 0], ["stopped, 73 hours old", 73 * 60, 0]]) {
			const fix = { lat: 41.5, lng: -90.5, atMs: NOW - ageMin * MIN, city: "Davenport", state: "IA", speed };
			const load = (legs) => ({ row: row("123456789", status, NAMES.a), unit: "104", legs, fix, appointment: "12/04/2026 14:00", receiver: {} });
			const allLegs = { pickup: { minutes: 95, miles: 80 }, loaded: { minutes: 445, miles: 412 }, delivery: { minutes: 255, miles: 287 } };
			const need = Job.legsNeeded(status.toLowerCase(), fix, NOW);
			const only = Object.fromEntries(need.map((k) => [k, allLegs[k]]));
			const full = D.buildDigest({ nowMs: NOW, headers: HEADERS, loads: [load(allLegs)], denyList: DENY_NONE });
			const part = D.buildDigest({ nowMs: NOW, headers: HEADERS, loads: [load(only)], denyList: DENY_NONE });
			eq([part.rows[0].cells, part.rows[0].reasons], [full.rows[0].cells, full.rows[0].reasons], `§11 ${status}, a fix ${label}: ${JSON.stringify(need)} give the same row as every leg`);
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
	void pending.catch(() => {});
	await new Promise((r) => setTimeout(r, 50));
	const second = await Promise.race([busy.get(Job.PREVIEW_PATH, SA), new Promise((r) => setTimeout(() => r({ status: "no answer in 2 s" }), 2000))]);
	eq([second.status, second.json && second.json.code], [429, "PREVIEW_BUSY"], "§13 one preview build at a time (a second request while one builds: 429 at once)");
	await closeAll();

	// At most one build a minute for the server; in between, the page built last.
	const cool = await world({ env: ENV_SHADOW }).serve();
	const p1 = await cool.get(Job.PREVIEW_PATH, SA);
	const calls1 = [cool.routeCalls.length, cool.sheetReads];
	cool.clock = NOW + 59 * 1000;
	const p2 = await cool.get(Job.PREVIEW_PATH, SA);
	eq([p2.status, p2.text === p1.text, [cool.routeCalls.length, cool.sheetReads]], [200, true, calls1], "§13 a second preview within a minute: the same page, no sheet read and no route call");
	cool.clock = NOW + 61 * 1000;
	await cool.get(Job.PREVIEW_PATH, SA);
	eq(cool.sheetReads, calls1[1] + 1, "§13 ...after a minute: built again");
	const held = await world({ env: ENV_SHADOW, denyList: "" }).serve();
	const hp = await held.get(Job.PREVIEW_PATH, SA);
	ok(hp.status === 200 && /CHR deny list not loaded/.test(hp.text) && !/123456789/.test(hp.text), "§13 no deny list loaded: the held note", hp.status);
	eq([held.routeCalls.length, held.sheetReads, held.mailer.transports.length], [0, 0, 0], "§13 ...with no sheet read and no route call");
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

// ------------------------------------------------------------------ §16
async function positionAndCopyChecks() {
	section("§16 the clock after the fixes; the deny list; the claim decides");
	// A fix written while the build reads: stamped at the clock as it is read.
	let ref = null;
	const live = world({ env: ENV_SHADOW, deps: { readFix: () => { ref.clock += 1000; return { lat: 41.52, lng: -90.58, atMs: ref.clock, city: "Davenport", state: "IA" }; } } });
	ref = live;
	const dg = await live.job.build(NOW);
	eq([cellsOf(dg, "123456789").location, cellsOf(dg, "123456789").eta, dg.flags.ahead], ["Davenport, IA", "Today, 11:47 AM CST", 0],
		"§16 a fix written during the build (after the first clock read): fresh, never ahead of the clock (nowMs is read after the fixes)");
	const noDeny = world({ env: ENV_LIVE, denyList: "" });
	await noDeny.tick();
	eq([noDeny.mailer.transports.length, noDeny.routeCalls.length, noDeny.sheetReads, noDeny.run().state, noDeny.run().error_code, noDeny.notices.length], [0, 0, 0, "held", "NO_DENY_LIST", 1],
		"§16 no deny list: held (NO_DENY_LIST) before anything is built; no route call, no mail, one notice");
	const exactOnly = world({ env: ENV_SHADOW, denyList: "", deps: { denyExact: [CONNECTION.carrierCode, CONNECTION.clientId] } });
	await exactOnly.tick();
	eq([exactOnly.mailer.transports.length, exactOnly.run().error_code], [0, "NO_DENY_LIST"], "§16 the connection's values with no deny list: still held");
	const exact = world({ env: ENV_LIVE, seedOpts: { units: { ...UNITS, 2: CONNECTION.carrierCode } }, deps: { denyExact: [CONNECTION.carrierCode, CONNECTION.clientId] } });
	await exact.tick();
	const em = exact.mailer.sent[0] || {};
	eq([exact.mailer.sent.length, em.to, exact.run().state, exact.run().error_code], [1, INTERNAL, "held", "DENY_LIST_HIT"], "§16 a unit holding the CHR carrier code: held, the internal note only, never CHR's copy");
	const dump = [em.subject, em.html, em.text, ...exact.log.lines, ...exact.notices.map((n) => `${n.title} ${n.body}`), JSON.stringify(exact.runs()), JSON.stringify(exact.db.prepare("SELECT * FROM audit_trail").all())].join("\n").toLowerCase();
	ok(!dump.includes(CONNECTION.carrierCode.toLowerCase()) && !dump.includes(CONNECTION.clientId.toLowerCase()), "§16 ...the value is in no mail, log line, notice, row or audit row");

	// dueSlot() fed claimed entries it does not recognise reads the slot as due
	// again: only the claim's INSERT decides, so it is sent once.
	const realDue = S.dueSlot;
	const once = world({ env: ENV_SHADOW });
	try {
		S.dueSlot = (o) => realDue({ ...o, claimed: [...o.claimed].map((key) => ({ key })) });
		await once.tick();
		const again = await once.tick(NOW + 30 * 1000);
		const third = await once.tick(NOW + 2 * MIN);
		eq([once.mailer.sent.length, again.slot, again.claimed, third.claimed], [1, SLOT, false, false], "§16 a slot read as due again: the claim INSERT conflicts, nothing more is sent");
	} finally {
		S.dueSlot = realDue;
	}

	section("§16 RouteMate's place text");
	const shown = (place) => D.buildDigest({
		nowMs: NOW, headers: HEADERS, denyList: DENY_NONE, personNames: Object.values(NAMES),
		loads: [{ row: row("123456789", "In Transit", NAMES.a), unit: "104", fix: { lat: 41.5, lng: -90.5, atMs: NOW - MIN, ...Job.placeOf(place) }, legs: { delivery: { minutes: 60, miles: 50 } }, appointment: "", receiver: {} }],
	}).rows[0].cells.location;
	for (const [place, want] of [
		["12mi SSW of Fakeville Springs, TX", "Fakeville Springs, TX"], ["0.5 km N of Faketown, OK", "Faketown, OK"], ["5MI nw OF Sampleton, TX", "Sampleton, TX"],
		["1234mi ENE of Faketown, OK, USA", "Faketown, OK"], ["7.25mi W  of  Faketown, OK", "Faketown, OK"], ["Faketown, OK", "Faketown, OK"],
		["742 Madeup Rd, Faketown, OK 73000", "Faketown, OK"],
		["12mi SSW Fakeville, TX", D.UPDATE_TO_FOLLOW], ["12345mi N of Faketown, OK", D.UPDATE_TO_FOLLOW], ["12mi NX of Faketown, OK", D.UPDATE_TO_FOLLOW],
		["12.345mi N of Faketown, OK", D.UPDATE_TO_FOLLOW], ["12 miles N of Faketown, OK", D.UPDATE_TO_FOLLOW], ["NW of Faketown, OK", D.UPDATE_TO_FOLLOW],
		["12mi N of, OK", D.UPDATE_TO_FOLLOW], ["12mi N of Faketown", D.UPDATE_TO_FOLLOW], ["3mi E of Zebulon, IA", D.UPDATE_TO_FOLLOW],
	]) {
		eq(shown(place), want, `§16 ${JSON.stringify(place)}: ${want}`);
	}
	const t0 = Date.now();
	Job.placeOf(`${"9".repeat(250)} mi N of ${"x".repeat(40)}, TX`);
	ok(Date.now() - t0 < 50, "§16 a long malformed place is read at once (bounded patterns)");

	section("§16 live: the internal copy when a row is flagged");
	const sentTo = (w) => w.mailer.sent.map((m) => [m.to, m.cc || [], /Internal only/.test(m.text)]);
	const toChr = (w) => w.mailer.sent.filter((m) => recipientsOf(m).some((a) => /chrobinson/i.test(a))).length;
	const clean = world({ env: ENV_LIVE });
	await clean.tick();
	eq([sentTo(clean), clean.run().note_message_id], [[[CHR_TO, [], false]], ""], "§16 a clean live run: CHR's copy only, no internal copy");
	for (const [label, opts] of [
		["a stale fix", { seedOpts: { fixAge: { 1: 31, 2: 3, 3: 2 } } }],
		["no ELD position", { deps: { deviceResolver: () => ({ vehicleForTruckAt: (id) => (id === 1 ? "" : DEVICE_OF[id]) }) } }],
		["a fix ahead of the clock", { seedOpts: { fixAge: { 1: -6, 2: 3, 3: 2 } } }],
		["no route", { route: (from, to) => (legName(from, to) === "delivery" ? null : routeAnswer(from, to)) }],
		["a dropped cell", { seedOpts: { units: { ...UNITS, 3: "Quixote9" } } }],
		["a load on two rows", { sheet: [...SHEET(), row("323456789", "Dispatched", NAMES.c)] }],
	]) {
		const w = world({ env: ENV_LIVE, ...opts });
		await w.tick();
		const r = w.run();
		eq([sentTo(w), toChr(w), r.state, Boolean(r.note_message_id) && r.note_message_id !== r.message_id], [[[CHR_TO, [], false], [INTERNAL, [], true]], 1, "sent", true],
			`§16 live, ${label}: CHR's copy, then the internal copy to the internal inbox alone; one mail to CHR`);
	}
	const withheld = world({ env: ENV_LIVE, denyList: "323456789", sheet: SHEET() });
	await withheld.tick();
	eq([sentTo(withheld).map((x) => x[0]), toChr(withheld)], [[CHR_TO, INTERNAL], 1], "§16 live, a load left out for a protected Load ID: the internal copy too");
	const lateOnly = world({ env: ENV_LIVE, sheet: [row("#123456789", "In Transit", NAMES.a, { "Drop-off Appointment": "12/04/2026 10:00" }), ...SHEET().slice(1)] });
	await lateOnly.tick();
	eq(sentTo(lateOnly), [[CHR_TO, [INTERNAL], false]], "§16 live, late only: CHR's copy with the Cc, no separate internal copy");
	const lateStale = world({ env: ENV_LIVE, sheet: [row("#123456789", "In Transit", NAMES.a, { "Drop-off Appointment": "12/04/2026 10:00" }), ...SHEET().slice(1)], seedOpts: { fixAge: { 1: 5, 2: 45, 3: 2 } } });
	await lateStale.tick();
	eq([sentTo(lateStale), toChr(lateStale)], [[[CHR_TO, [INTERNAL], false], [INTERNAL, [], true]], 1], "§16 live, late and a stale fix: the Cc and the internal copy");
	const shadowFlagged = world({ env: ENV_SHADOW, seedOpts: { fixAge: { 1: 31, 2: 3, 3: 2 } } });
	await shadowFlagged.tick();
	eq(sentTo(shadowFlagged), [[INTERNAL, [], true]], "§16 shadow, a stale fix: still one mail, the internal copy");
	const noteFails = world({ env: ENV_LIVE, seedOpts: { fixAge: { 1: 31, 2: 3, 3: 2 } }, mailer: fakeMailer({ sendError: (mail) => (mail.to === INTERNAL ? Object.assign(new Error(INTERNAL), { code: "EENVELOPE" }) : null) }) });
	await noteFails.tick();
	eq([noteFails.mailer.sent.map((m) => m.to), noteFails.run().state, noteFails.run().error_code, noteFails.notices.map((n) => n.title)],
		[[CHR_TO], "sent", "NOTE_FAILED", ["C.H. Robinson ETA digest: internal copy not sent"]], "§16 live, the internal copy refused: CHR's send stands (sent), NOTE_FAILED, one notice");
	await noteFails.tick(NOW + 2 * MIN);
	eq(noteFails.mailer.transports.length, 2, "§16 ...and nothing is sent again for that slot");
	const chrFails = world({ env: ENV_LIVE, seedOpts: { fixAge: { 1: 31, 2: 3, 3: 2 } }, mailer: fakeMailer({ sendError: (mail) => (mail.to === CHR_TO ? Object.assign(new Error(CHR_TO), { code: "ETIMEDOUT", timeoutType: "SOCKET_TIMEOUT" }) : null) }) });
	await chrFails.tick();
	eq([chrFails.mailer.transports.length, chrFails.run().state, chrFails.run().note_message_id], [1, "unanswered", ""], "§16 live, CHR's send unanswered: no internal copy after it (the notice says so)");
	const audit = clean.db.prepare("SELECT details FROM audit_trail").all().map((a) => a.details).join("\n");
	const auditN = world({ env: ENV_LIVE, seedOpts: { fixAge: { 1: 31, 2: 3, 3: 2 } } });
	await auditN.tick();
	ok(!/internal copy/.test(audit) && /the internal copy \(the flagged rows\) to the internal inbox/.test(auditN.db.prepare("SELECT details FROM audit_trail").all().map((a) => a.details).join("\n")), "§16 the audit rows say when the internal copy went");
}

// ------------------------------------------------------------------ §17
async function guardChecks() {
	section("§17 which fix is read");
	const UTF = D.UPDATE_TO_FOLLOW;
	const futureWorld = (clockMs) => {
		const w = world({ env: ENV_SHADOW, now: clockMs, seedOpts: { fixAge: { 1: null, 2: 3, 3: 2 } } });
		// A device clock 3 hours fast: a fix taken 20 minutes ago at Ames, stamped NOW + 3 h.
		addFix(w.db, DEVICE_OF[1], NOW + 3 * 60 * MIN, "Ames, IA", { lat: 42.03, lng: -93.62, fetchedMs: NOW - 20 * MIN });
		// The real fix, 10 minutes old, at Davenport.
		addFix(w.db, DEVICE_OF[1], NOW - 10 * MIN, "Davenport, IA", { fetchedMs: NOW - 10 * MIN + 30 * 1000 });
		return w;
	};
	const fNow = futureWorld(NOW);
	const cNow = cellsOf(await fNow.job.build(NOW), "123456789");
	eq([cNow.location, cNow.eta], ["Davenport, IA", "Today, 11:47 AM CST"], "§17 a fix stamped 3 h ahead beside a real one 10 minutes old: the real one");
	const fLater = futureWorld(NOW + 3 * 60 * MIN + 10 * MIN);
	const dLater = await fLater.job.build(NOW);
	const cLater = cellsOf(dLater, "123456789");
	eq([cLater.location, cLater.eta, dLater.rows.find((r) => r.loadNumber === "123456789").stale], ["Davenport, IA", UTF, true],
		"§17 ...once the clock passes its stamp with the truck quiet: never current (stamped ahead of its own receipt, so never read); the real one, 3 h 20 min old and moving, gives its town and no ETA");
	const early = world({ env: ENV_SHADOW, seedOpts: { fixAge: { 1: null, 2: 3, 3: 2 } } });
	addFix(early.db, DEVICE_OF[1], NOW - 10 * MIN, "Davenport, IA");
	// Received a minute ago, stamped 3 minutes from now: within its receipt allowance, after the clock.
	addFix(early.db, DEVICE_OF[1], NOW + 3 * MIN, "Faketown, IA", { fetchedMs: NOW - MIN });
	eq(cellsOf(await early.job.build(NOW), "123456789").location, "Davenport, IA", "§17 a fix stamped after the build's clock (though close to its receipt): not read; the newest before it is");
	const order = world({ env: ENV_SHADOW, seedOpts: { fixAge: { 1: null, 2: 3, 3: 2 } } });
	addFix(order.db, DEVICE_OF[1], NOW - 40 * MIN, "Faketown, IA");
	addFix(order.db, DEVICE_OF[1], NOW - 5 * MIN, "Davenport, IA");
	eq(cellsOf(await order.job.build(NOW), "123456789").location, "Davenport, IA", "§17 clean fixes 5 and 40 minutes old: the 5-minute fix");
	const skew = world({ env: ENV_SHADOW, seedOpts: { fixAge: { 1: null, 2: 3, 3: 2 } } });
	addFix(skew.db, DEVICE_OF[1], NOW - 2 * MIN, "Davenport, IA", { fetchedMs: NOW - 6 * MIN });
	eq(cellsOf(await skew.job.build(NOW), "123456789").location, "Davenport, IA", "§17 a fix stamped 4 minutes after its receipt (a device clock a little fast): read");
	const skew6 = world({ env: ENV_SHADOW, seedOpts: { fixAge: { 1: null, 2: 3, 3: 2 } } });
	addFix(skew6.db, DEVICE_OF[1], NOW - 40 * MIN, "Faketown, IA");
	addFix(skew6.db, DEVICE_OF[1], NOW - 2 * MIN, "Davenport, IA", { fetchedMs: NOW - 8 * MIN });
	eq(cellsOf(await skew6.job.build(NOW), "123456789").location, "Faketown, IA", "§17 ...6 minutes after it: never read (the 40-minute fix before it is the one read)");
	const H2 = 2 * 60 * MIN;
	eq([Job.legsNeeded("in transit", { atMs: NOW - H2 }, NOW), Job.legsNeeded("in transit", { atMs: NOW - H2 - 1 }, NOW), Job.legsNeeded("in transit", { atMs: NOW }, NOW), Job.legsNeeded("in transit", { atMs: NOW + 1 }, NOW)],
		[["delivery"], [], ["delivery"], []], "§17 a fix exactly 2 hours old asks for the truck leg; a millisecond older does not; one at the clock does; one ahead does not");
	eq([Job.legsNeeded("in transit", { atMs: NOW - H2 - 1, speed: 0 }, NOW), Job.legsNeeded("in transit", { atMs: NOW - 72 * 60 * MIN, speed: 0 }, NOW), Job.legsNeeded("in transit", { atMs: NOW - 72 * 60 * MIN - 1, speed: 0 }, NOW)],
		[["delivery"], ["delivery"], []], "§17 ...reported stopped: asked up to 72 hours, not a millisecond more");

	section("§17 sheet text used as a key");
	const keys = world({ env: ENV_SHADOW, sheet: [...SHEET(), ...["Constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"].map((s, i) => row(`92345678${i}`, s, NAMES.a))] });
	const kr = await keys.tick();
	eq([kr.state, keys.run().row_count, keys.routeCalls.length], ["sent", 3, 4], "§17 Job Status \"Constructor\", \"__proto__\", \"toString\", \"hasOwnProperty\", \"valueOf\": not listed, no throw, the rest sent");
	let protoLegs;
	try { protoLegs = ["constructor", "__proto__", "toString"].map((s) => Job.legsNeeded(s, { atMs: NOW }, NOW)); } catch (e) { protoLegs = `threw ${e.name}`; }
	eq(protoLegs, [[], [], []], "§17 legsNeeded() for such a status: no leg");

	section("§17 live: a CHR load left out for its Load ID");
	const nine = world({ env: ENV_LIVE, sheet: [...SHEET(), { ...row("12345678", "In Transit", NAMES.a), _rowIndex: 9 }] });
	await nine.tick();
	const nineNote = nine.mailer.sent[1] || {};
	const nineText = String(nineNote.text || "");
	eq([nine.mailer.sent.map((m) => m.to), /the Load ID is not 9 digits \(Job Tracking row 9\)/.test(nineText)], [[CHR_TO, INTERNAL], true], "§17 live: the internal copy goes too, naming the Job Tracking row");
	ok(nineText && !/\b12345678\b/.test(`${nineText}${nineNote.html}`) && !NAME_PARTS_RE.test(nineText.split("Internal only")[1] || ""), "§17 ...never the Load ID, and no driver data in the internal section", nineText.split("Internal only")[1]);

	section("§17 failures say what failed");
	const tf = world({ env: ENV_SHADOW, mailbox: null, deps: { mailbox: () => { throw new TypeError(`made-up failure naming ${INTERNAL} and ${NAMES.a}`); } } });
	const tr = await tf.tick();
	eq([tr.error, tf.run().state, tf.run().error_code, tf.mailer.transports.length], [true, "failed", "TICK_FAILED", 0], "§17 a failure after the claim (outside the slot's own checks): this process closes its claim as TICK_FAILED");
	ok(tf.notices.length === 1 && /the digest job failed before the send \(TypeError\)/.test(tf.notices[0].body) && !/server stopped/.test(tf.notices[0].body), "§17 ...its notice says the job failed (the error's class), not that the server stopped", tf.notices);
	ok(tf.log.lines.some((l) => l === "[eta-digest] tick failed (TypeError)") && !/@|canary|testdriver/i.test(tf.log.lines.join("\n")), "§17 ...one log line with the class only, never the message", tf.log.lines);
	const bf = world({ env: ENV_SHADOW, deps: { getJobTrackingCached: async () => { throw Object.assign(new RangeError(`made-up ${INTERNAL}`), { code: "E_MADE_UP" }); } } });
	await bf.tick();
	ok(bf.log.lines.includes(`[eta-digest] ${SLOT}: failed (BUILD_FAILED: RangeError/E_MADE_UP)`) && !bf.log.lines.join("\n").includes("@"), "§17 a build failure: logged with its class and code, never its message", bf.log.lines);
	ok(/could not be built \(RangeError\/E_MADE_UP\)/.test((bf.notices[0] || {}).body || ""), "§17 ...and its notice names the class");

	section("§17 live: CHR's send is recorded before the internal copy");
	const slow = world({ env: ENV_LIVE, seedOpts: { fixAge: { 1: 31, 2: 3, 3: 2 } }, mailer: fakeMailer({ hang: (mail) => mail.to === INTERNAL }) });
	slow.tick();
	await settle(80);
	const audits = slow.db.prepare("SELECT action, details FROM audit_trail").all();
	eq([slow.run().state, Boolean(slow.run().note_message_id), audits.map((a) => a.action), /the internal copy follows/.test((audits[0] || {}).details || "")], ["sent", true, ["chr_eta_digest_sent"], true],
		"§17 the internal copy still in flight: the slot is already sent and CHR's send has its audit row");
	const done = world({ env: ENV_LIVE, seedOpts: { fixAge: { 1: 31, 2: 3, 3: 2 } } });
	await done.tick();
	eq(done.db.prepare("SELECT action FROM audit_trail ORDER BY id").all().map((a) => a.action), ["chr_eta_digest_sent", "chr_eta_digest_note_sent"], "§17 ...and the internal copy gets its own row once it goes");

	section("§17 the recipient backstop");
	const badInt = world({ env: ENV_SHADOW, settings: Object.freeze({ ...Job.readSettings(ENV_SHADOW), internalTo: "dispatch@chrobinson.com" }) });
	await badInt.tick();
	eq([badInt.mailer.transports.length, badInt.run().state, badInt.run().error_code], [0, "held", "RECIPIENT_CHECK"], "§17 an internal address on chrobinson.com reaching the send: held by the last check, nothing sent");
	const badChr = world({ env: ENV_LIVE, settings: Object.freeze({ ...Job.readSettings(ENV_LIVE), to: "made-up.agent@example-broker.test" }) });
	await badChr.tick();
	eq([badChr.mailer.transports.length, badChr.run().state, badChr.run().error_code], [0, "held", "RECIPIENT_CHECK"], "§17 a CHR address off chrobinson.com reaching the send: held, nothing sent");

	section("§17 the claim, raced");
	const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "eta-digest-job-race-"));
	try {
		const file = path.join(dir, "race.db");
		const dbA = makeDb(file);
		let release;
		const gate = new Promise((r) => { release = r; });
		const a = world({ env: ENV_SHADOW, db: dbA, mailer: fakeMailer({ gate }) });
		seed(dbA);
		const aRun = a.tick();
		await settle(60);
		eq([a.mailer.started, a.run() && a.run().state], [1, "claimed"], "§17 (check) job A holds its send open, its claim still open");
		const b = world({ env: ENV_SHADOW, db: makeDb(file) });
		// Job B read the slot as due before A's claim landed: dueSlot() answers as it then would have.
		const realDue = S.dueSlot;
		let br;
		try {
			S.dueSlot = (o) => realDue({ ...o, claimed: [] });
			br = await b.tick(NOW + 10 * 1000);
		} finally {
			S.dueSlot = realDue;
		}
		eq([br.slot, br.claimed, b.mailer.transports.length, b.sheetReads], [SLOT, false, 0, 0], "§17 job B, on its own connection to the same file, takes the same slot as due meanwhile: its INSERT conflicts, nothing built or sent");
		release();
		await aRun;
		eq([a.mailer.sent.length, a.run().state], [1, "sent"], "§17 ...job A's one mail goes");
		b.db.close();
		dbA.close();
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
	// A claim another process closed (an hour on, as interrupted) is never finished again.
	let let2;
	const gate2 = new Promise((r) => { let2 = r; });
	const slowA = world({ env: ENV_SHADOW, mailer: fakeMailer({ gate: gate2 }) });
	const slowRun = slowA.tick();
	await settle(60);
	const other = world({ env: ENV_SHADOW, db: slowA.db, mailer: fakeMailer() });
	await other.tick(NOW + 62 * MIN);
	let2();
	const sr = await slowRun;
	eq([other.run().state, other.run().error_code, sr.state], ["unanswered", "INTERRUPTED", "lost_claim"], "§17 a send answered after another process recorded it interrupted: the row stays as recorded");

	section("§17 the tick's timings");
	eq([Job.TICK_MS, Job.BOOT_DELAY_MS], [60 * 1000, 3 * 60 * 1000], "§17 a tick a minute, the first 3 minutes after boot");
	ok(Job.BOOT_DELAY_MS + Job.TICK_MS < S.CATCH_UP_MS / 5, "§17 ...both well inside the 45-minute catch-up");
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
	await positionAndCopyChecks();
	await guardChecks();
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
