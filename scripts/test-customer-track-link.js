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
 *      or a blank Email's
 *   §4 what is served: the agreed keys only; no driver, phone, rate, note or
 *      broker contact; no token or hash in an audit row; noindex and no-store
 *   §5 the rows by status, as the digest builds them; stale at 31 minutes; late
 *   §6 the rate limit: the 61st request in 15 minutes from one address is 429,
 *      before any token is read
 *   §7 the switch, an emergency off-switch on unless set off: on with no link,
 *      every request gets the one 404; off, the public answer is that 404 and
 *      the admin routes 404 FEATURE_OFF behind the role gate; server.js's block
 *   §8 the deny list: none 503; the digest held 503; a Load ID holding it never
 *      listed; a hit anywhere in the answer 503
 *   §9 Google Routes: each leg reused for 10 minutes; at the day's cap, no call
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
const LIB_FILE = path.join(ROOT, "lib", "customer-track-links.js");
const CTL = fs.existsSync(LIB_FILE) ? require(LIB_FILE) : null;
const LIB_SRC = CTL ? fs.readFileSync(LIB_FILE, "utf8") : "";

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
const ROW_KEYS = ["cells", "statusClass", "late", "stale", "fixAgeMinutes", "position", "trackUrl"];
const CELL_KEYS = D.COLUMNS.map(([k]) => k);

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
const NAME_PARTS_RE = /canary|testdriver|madeup|otherdriver|zebulon|quixote|quincy|loadingdriver|ophelia|assigneddriver|percival|dispatcheddriver|rosalind|latedriver|bartholomew|hiddendriver|ulysses|notruckdriver|contactperson/gi;
// A made-up deny list that matches nothing here; and one that a unit or a Load ID carries.
const DENY_NONE = "99911122233";
const DENY_HIT = "70001112";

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
const deviceOf = (id) => `RM-MADEUP-${id}`;
const truckOfName = (name) => {
	const id = Object.keys(FLEET).find((k) => FLEET[k][0].toLowerCase() === String(name).trim().toLowerCase());
	return id ? Number(id) : null;
};

const HEADERS = ["Load ID", "Status", "Driver", "Email", "Broker Contact Name", "Driver Phone", "Notes", "Pickup Address", "Drop-off Address", "Drop-off Appointment", "Payment"];
const sheetRow = ([loadId, status, truck, over = {}]) => ({
	"Load ID": loadId, Status: status, Driver: truck ? FLEET[truck][0] : "", Email: CHR_EMAIL, "Broker Contact Name": CONTACT, "Driver Phone": PHONE, Notes: NOTE,
	"Pickup Address": "100 Test Rd, Pickupton, IA 50010", "Drop-off Address": "200 Sample Ave, Dropville, IL 60431", "Drop-off Appointment": "12/04/2026 14:00", Payment: MONEY, ...over,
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
const TABLES = ["app_settings", "server_state", "audit_trail", "dispatch_notifications", "deleted_loads", "load_coordinates", "routemate_telemetry", "trucks", "eld_device_assignments", "drivers_directory"];
const PROVIDED = ["db", "console", "process", "require"];
const LIFT = closure(SRC, {
	roots: ["requireRole", "refuseCrossOrigin", "logAudit", "eldDeviceLinkedSinceMs", "resolveGeofencePoints", "liveJobTrackingView"],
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
function seed(db, { units = {}, fixes = {} } = {}) {
	for (const [id, [name, unit, ageMin, place, lat, lng]] of Object.entries(FLEET)) {
		db.prepare("INSERT INTO trucks (id, unit_number) VALUES (?, ?)").run(Number(id), units[id] || unit);
		db.prepare("INSERT INTO eld_device_assignments (truck_id, routemate_vehicle_id, assigned_from, assigned_until, assigned_by) VALUES (?, ?, ?, '', 'made_up_admin')")
			.run(Number(id), deviceOf(id), "2026-11-01T00:00:00.000Z");
		db.prepare("INSERT INTO drivers_directory (driver_name, phone) VALUES (?, ?)").run(name, PHONE);
		const [fLat, fLng] = fixes[id] || [lat, lng];
		const stampMs = NOW - ageMin * MIN;
		db.prepare(`INSERT INTO routemate_telemetry (routemate_vehicle_id, latitude, longitude, speed, location_date_ms, dropped_reason, source, geocoded_location, fetched_at)
			VALUES (?, ?, ?, 20, ?, '', 'routemate', ?, ?)`).run(deviceOf(id), fLat, fLng, stampMs, place, sqliteStamp(stampMs + 30 * 1000));
	}
	db.prepare("INSERT INTO drivers_directory (driver_name, phone) VALUES (?, ?)").run(NO_TRUCK, PHONE);
	for (const [loadId, p] of Object.entries(POINTS)) {
		db.prepare("INSERT INTO load_coordinates (load_id, origin_lat, origin_lng, dest_lat, dest_lng) VALUES (?, ?, ?, ?, ?)").run(loadId, p.origin.lat, p.origin.lng, p.dest.lat, p.dest.lng);
	}
	db.prepare("INSERT INTO deleted_loads (load_id, deleted_by) VALUES (?, 'made_up_admin')").run(DELETED);
}

// ------------------------------------------------------------------ a world
const openServers = [];
function world({ denyList = DENY_NONE, sheet = SHEET(), units = {}, fixes = {}, enabled = true, routesPerDay, page = true } = {}) {
	const w = { clock: NOW, sheetReads: 0, routeCalls: [], mails: 0, notices: 0 };
	w.log = quietLog();
	w.db = makeDb();
	w.H = liftInto(w.db, w.log);
	seed(w.db, { units, fixes });
	w.cache = deepFreeze({ headers: HEADERS.slice(), data: sheet.map((r) => ({ ...r })) });
	w.job = Job.create({
		db: w.db,
		// The digest's own mode stays off: the page builds through build(), which sends nothing.
		settings: Job.readSettings({}, { replica: false }),
		denyList,
		now: () => w.clock,
		getJobTrackingCached: async () => { w.sheetReads++; return w.cache; },
		liveJobTrackingView: w.H.liveJobTrackingView,
		truckResolver: () => ({ forDriverAt: (name, ms) => (Number.isFinite(ms) && truckOfName(name) ? { truck_id: truckOfName(name), unit: "ignored" } : null) }),
		deviceResolver: () => ({ vehicleForTruckAt: (id) => (FLEET[id] ? deviceOf(id) : "") }),
		linkedSinceMs: w.H.eldDeviceLinkedSinceMs,
		stopPointsFor: w.H.resolveGeofencePoints,
		route: async (from, to, opts) => {
			const c = legCall(from, to);
			w.routeCalls.push({ ...c, opts });
			return LEG[c.leg] ? { routes: [{ durationMin: 999, distanceMiles: 999 }, { ...LEG[c.leg] }], recommendedIdx: 1 } : null;
		},
		sendMail: async () => { w.mails++; throw new Error("no mail in this runner"); },
		mailbox: () => ({ user: "", pass: "" }),
		notify: () => { w.notices++; },
		logAudit: w.H.logAudit,
		log: w.log,
	});
	if (page) {
		w.page = CTL.create({ db: w.db, enabled, digest: w.job, logAudit: w.H.logAudit, now: () => w.clock, log: w.log, ...(routesPerDay === undefined ? {} : { routesPerDay }) });
	}
	return w;
}

// A real Express app on 127.0.0.1: the session from a test header, server.js's
// JSON body parser, `mountAll` registering through a spy, then an SPA catch-all.
async function serve(w, mountAll = (app) => w.page.mount(app, { requireRole: w.H.requireRole, refuseCrossOrigin: w.H.refuseCrossOrigin, publicLimiter: (req, res, next) => next() })) {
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
	ok(!/hiddenville/i.test(r.text) && !/pickupton|dropville/i.test(r.text), "§3 ...nor their truck's town, nor any load's addresses");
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
	eq(rows.filter((x) => JSON.stringify(Object.keys(x)) !== JSON.stringify(ROW_KEYS)).map((x) => Object.keys(x)), [], "§4 every row: exactly cells, statusClass, late, stale, fixAgeMinutes, position, trackUrl");
	eq(rows.filter((x) => JSON.stringify(Object.keys(x.cells)) !== JSON.stringify(CELL_KEYS) || !Object.values(x.cells).every((v) => typeof v === "string")).length, 0,
		"§4 ...its cells the seven columns, every one a string");
	const out = [r.text, ...w.log.lines, JSON.stringify(w.db.prepare("SELECT * FROM audit_trail").all())].join("\n");
	eq((out.match(NAME_PARTS_RE) || []).map((s) => s.toLowerCase()), [], "§4 no driver or contact name part in the answer, a log line or an audit row");
	eq([PHONE, "555-0199", "555-0123", MONEY, "1,234", "1234.56", "gate code", "night guard", "Made-up Agent", "@"].filter((s) => r.text.includes(s)), [],
		"§4 ...nor the planted phones, rate, note, broker contact or any email address");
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
		["100000002", "pre_pickup", "Assigned"],
		["100000003", "at_pickup", "Assigned"],
		["100000004", "at_pickup", "Assigned"],
		["100000005", "not_started", "Assigned"],
		["100000006", "not_started", "Assigned"],
		["100000013", "not_started", "Assigned"],
	], "§5 In Transit first, then the Assigned group, each by load number, with the digest's class and status");
	eq(rowOf(r, "100000001"), {
		cells: { load: "100000001", unit: "104", status: "In Transit", location: "Sampleton, IA", miles: "287", eta: "Today, 11:47 AM CST", notes: "" },
		statusClass: "in_transit", late: false, stale: false, fixAgeMinutes: 5, position: { lat: 41.52, lng: -90.58 }, trackUrl: "/track/100000001",
	}, "§5 In Transit: the town of its fix, miles and ETA from the routed leg, its fix's coordinates and age, the load's own tracker");
	const late = rowOf(r, "100000007") || {};
	eq([late.late, late.cells && late.cells.notes, late.cells && late.cells.eta], [true, "Behind appointment", "Today, 11:47 AM CST"], "§5 an ETA after the appointment: late (the page shows it red)");
	const pre = rowOf(r, "100000002") || {};
	eq(pre.cells, { load: "100000002", unit: "205", status: "Assigned", location: "Testburg, IA", miles: "412 (loaded)", eta: "Pickup ETA Today, 9:07 AM CST; delivery ETA: After pickup", notes: "" },
		"§5 Heading to Shipper: the pickup ETA from the truck, the loaded miles");
	eq([rowOf(r, "100000003"), rowOf(r, "100000004"), rowOf(r, "100000005")].map((x) => x && [x.cells.location, x.cells.eta, x.position, x.fixAgeMinutes, x.stale]), [
		["Mockford, IA", "7h 25m drive after loading", { lat: 42.13, lng: -93.41 }, 2, false],
		["Fakeston, IA", "7h 25m drive after loading", { lat: 41.9, lng: -93.05 }, 4, false],
		["Examplecity, IA", "Pickup ETA to follow", { lat: 41.7, lng: -92.5 }, 6, false],
	], "§5 At Shipper, Loading and Assigned show their truck's town and position too (as the digest does)");
	const stale = rowOf(r, "100000006") || {};
	eq([stale.stale, stale.fixAgeMinutes, stale.position, stale.cells && stale.cells.location, stale.cells && stale.cells.eta, stale.cells && stale.cells.miles],
		[true, 31, null, UTF, "Pickup ETA to follow", "412 (loaded)"], "§5 a fix 31 minutes old: stale, its age, no position and no town");
	const none = rowOf(r, "100000013") || {};
	eq([none.stale, none.fixAgeMinutes, none.position, none.cells && none.cells.unit, none.cells && none.cells.location], [false, null, null, UTF, UTF],
		"§5 no truck: no fix age, no position, unit and town to follow");
	eq(rows.filter((x) => x.position && x.cells.location === UTF).length, 0, "§5 a position only where the town shows, so a marker always matches its row");
	eq(rows.map((x) => x.trackUrl), rows.map((x) => `/track/${x.cells.load}`), "§5 every row links to the load's own tracker");
	eq(CTL.POSITION_CLASSES.slice().sort(), ["at_pickup", "in_transit", "not_started", "pre_pickup"], "§5 the statuses that show a position: one named constant, every listed class today");
	const digest = await w.job.build(NOW);
	const assigned = digest.rows.find((x) => x.loadNumber === "100000005");
	const narrowed = CTL.pageRow(assigned, ["in_transit"]);
	eq([narrowed.cells.location, narrowed.position, narrowed.stale, narrowed.fixAgeMinutes, narrowed.cells.eta], [UTF, null, false, null, "Pickup ETA to follow"],
		"§5 narrowed to In Transit, an Assigned row shows no town, position or fix age");
}

// ------------------------------------------------------------------ server.js's block
const BLOCK_START = "// <customer-track-links-wiring>";
const BLOCK_END = "// </customer-track-links-wiring>";
const BLOCK = SRC.split(BLOCK_START).length === 2 && SRC.split(BLOCK_END).length === 2 && SRC.indexOf(BLOCK_END) > SRC.indexOf(BLOCK_START)
	? SRC.slice(SRC.indexOf(BLOCK_START), SRC.indexOf(BLOCK_END) + BLOCK_END.length) : null;

// server.js's block run as written: the digest job is this runner's, every other name server.js's own.
async function blockWorld({ env = {} } = {}) {
	const w = world({ page: false });
	w.seen = {};
	const real = serverRequire("./lib/customer-track-links");
	const spied = { ...real, create: (deps) => { w.seen.deps = deps; return real.create(deps); } };
	const scope = {
		require: (p) => (p === "./lib/customer-track-links" ? spied : serverRequire(p)),
		db: w.db,
		process: { env: { ...env } },
		console: w.log,
		etaDigest: w.job,
		logAudit: w.H.logAudit,
		requireRole: w.H.requireRole,
		refuseCrossOrigin: w.H.refuseCrossOrigin,
		rateLimit: RATE_LIMIT,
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
	ok(stack.length === 2 && typeof stack[0].resetKey === "function", "§6 the public route: the rate limiter first, then the answer", stack.map((h) => h.name));
	const statuses = [];
	for (let i = 0; i < 60; i++) statuses.push((await call(w, "GET", PUBLIC, { token: "not-a-token" })).status);
	const limited = await call(w, "GET", PUBLIC, { token: "not-a-token" });
	const limitedGood = await call(w, "GET", PUBLIC, { token });
	eq([statuses.every((s) => s === 404), limited.status, limited.text, limitedGood.status, limitedGood.text], [true, 429, JSON.stringify({ error: "rate_limited" }), 429, JSON.stringify({ error: "rate_limited" })],
		"§6 60 requests from one address in 15 minutes are answered; the 61st is 429, a good token too");
	eq(limited.policy, "60;w=900", "§6 ...60 requests a 900-second window");
	eq([w.sheetReads, w.routeCalls.length, w.db.prepare("SELECT last_used_at FROM customer_track_links").get().last_used_at], [0, 0, ""],
		"§6 ...the limited good token never reached the token check: nothing built, its last use not recorded");
	const fixture = fs.readFileSync(path.join(__dirname, "fixtures", "route-snapshot.txt"), "utf8").split("\n");
	const pub = fixture.filter((l) => l.startsWith(`GET ${PUBLIC} `));
	ok(pub.length === 1 && pub[0].startsWith(`GET ${PUBLIC} · limiter · `) && pub[0].includes("(lib mount)"), "§6 the route snapshot: the public route, the limiter first", pub);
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
	eq(Object.keys(deps).sort(), ["db", "digest", "enabled", "log", "logAudit"], "§7 create() gets exactly its listed dependencies");
	ok(deps.digest === dflt.job && deps.logAudit === dflt.H.logAudit && deps.db === dflt.db && deps.enabled === true, "§7 ...the ETA digest job, server.js's logAudit and database; unset is on");
	eq(dflt.registered.map(([verb, p]) => `${verb} ${p}`).sort(), [`get ${ADMIN}`, `get ${PAGE}`, `get ${PUBLIC}`, `post ${ADMIN}`, `post ${ADMIN}/:id/revoke`].sort(),
		"§7 ...its five routes, mounted whatever the switch, so off they answer for themselves");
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
		const saRevoke = await call(w, "POST", `${ADMIN}/${link.id}/revoke`, { user: SA });
		eq([saGet, saPost, saRevoke].map((x) => [x.status, x.json && x.json.code, /json/.test(x.type)]), [[404, "FEATURE_OFF", true], [404, "FEATURE_OFF", true], [404, "FEATURE_OFF", true]],
			`§7 ${label}: the admin routes answer a Super Admin 404 FEATURE_OFF (JSON, never the app page)`);
		const byRole = [];
		for (const u of [DISP, DRIVER, INVESTOR, null]) {
			byRole.push((await call(w, "GET", ADMIN, { user: u })).status, (await call(w, "POST", ADMIN, { user: u, body: { customer: "chr", regenerate: true } })).status);
		}
		eq(byRole, [403, 403, 403, 403, 403, 403, 401, 401], `§7 ${label}: ...behind the role gate: Dispatcher, Driver and Investor 403, signed out 401`);
		eq([w.sheetReads, w.routeCalls.length, w.db.prepare("SELECT COUNT(*) AS n FROM customer_track_links WHERE revoked_at = ''").get().n, w.db.prepare("SELECT last_used_at FROM customer_track_links").get().last_used_at],
			[0, 0, 1, ""], `§7 ${label}: ...no sheet read, no Routes call, nothing written`);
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
	eq([CTL.LEG_REUSE_MS, CTL.ROUTES_PER_DAY, CTL.PAGE_CACHE_MS], [10 * MIN, 1000, MIN], "§9 a leg is reused for 10 minutes, 1,000 calls a business day at most, the page cached a minute");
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
	eq([rowOf(p3, "100000001"), rowOf(p3, "100000002")].map((x) => x && [x.cells.eta, x.cells.miles]), [[UTF, UTF], [UTF, UTF]],
		"§9 ...those legs read \"Update to follow\", never a guess");
	w.clock = NOW + 24 * 60 * MIN;
	await call(w, "GET", PUBLIC, { token });
	ok(w.routeCalls.length > FIRST_LEGS.length, "§9 the next business day: calls resume", w.routeCalls.length);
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
