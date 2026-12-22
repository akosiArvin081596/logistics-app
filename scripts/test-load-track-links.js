#!/usr/bin/env node
/**
 * The load tracker's links (decisions 69i and 69j): lib/load-track-links.js, server.js's
 * <load-track-links-wiring> block, GET /api/public/track/:loadId lifted whole
 * (scripts/lib/server-lift.js), and the customer link's two answers for that page
 * (lib/customer-track-links.js listedDriver() and sharedLeg()). Every request goes to a
 * real Express app on 127.0.0.1.
 *
 *   §1 a per-load link ("Copy tracking link"): 201 with 32 random bytes as 43 base64url
 *      characters after the #, only the SHA-256 stored; with it the page shows the
 *      driver's name in place of the truck; a new token each copy; at most 25 active per
 *      load; revoke all at once, audited; after delivery the name is gone; the name only
 *      while "Show driver names and hours of service" is on (off: the bare answer, byte
 *      for byte, a copy still made; on again: the name again) and the customer link is
 *      not switched off on the server
 *   §2 a bad token's answer is the bare one, byte for byte: none, empty, malformed,
 *      unknown, revoked, another load's, in the query string; a delivered, cancelled or
 *      driverless load; a Driver cell that is no plain name
 *   §3 the customer link's token (Q1): the name only while the link is active, its names
 *      switch is on and its answer lists the load; each condition refuses on its own;
 *      nothing but the name is added
 *   §4 no token or hash in any later answer, log line or audit row; only the name is added
 *   §5 the gates: Super Admin and Dispatcher only (401/403), X-Requested-With and
 *      same-origin, a bad ID 400, an unknown load 404, a withheld Load ID 403 for a
 *      Dispatcher, a sheet that can't be read 503; the issuing limiter after the role
 *      gate (429); the public route's own limiter before every token check (429)
 *   §6 one ETA: a load the customer link lists shows the leg behind the link's ETA cell,
 *      with no Routes call for it, but never from a fix past the page's own 3 hours, and
 *      for a moving truck never past 2 hours (read again at the request); a truck
 *      stopped on evidence gets its drive left and no clock time, inside the 3-hour
 *      window too; one zero-speed reading is no stop
 *   §7 server.js: the instance beside the route, the block, the order of each route's
 *      handlers, the route snapshot, the constant-time compare
 *
 * Made-up data only (loads 300000101..., drivers "Pat Example" and so on). In-memory
 * SQLite with server.js's own tables; fetch to anything but the loopback listener is
 * refused and counted. A base run: SERVER_ROOT=<a checkout> reads its server.js and lib/.
 * Run: node scripts/test-load-track-links.js
 */
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const https = require("https");
const { createRequire } = require("module");

const HERE = path.join(__dirname, "..");
const ROOT = process.env.SERVER_ROOT ? path.resolve(process.env.SERVER_ROOT) : HERE;
const SRC = require("./lib/server-source").serverSource();
const { closure } = require("./lib/server-lift");
const serverRequire = createRequire(path.join(ROOT, "server.js"));
const Database = require(path.join(HERE, "node_modules", "better-sqlite3"));
const express = require(path.join(HERE, "node_modules", "express"));
const RATE_LIMIT = require(path.join(HERE, "node_modules", "express-rate-limit"));
const libOf = (name) => (fs.existsSync(path.join(ROOT, "lib", `${name}.js`)) ? serverRequire(`./lib/${name}`) : null);
const LTL = libOf("load-track-links");
const CTL = libOf("customer-track-links");
const LTL_SRC = LTL ? fs.readFileSync(path.join(ROOT, "lib", "load-track-links.js"), "utf8") : "";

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
globalThis.fetch = () => { outbound.fetch++; throw new Error("network refused in test-load-track-links"); };
const refuseHttps = () => { outbound.https++; throw new Error("network refused in test-load-track-links"); };
https.request = refuseHttps;
https.get = refuseHttps;

// ------------------------------------------------------------------ made-up data
const MIN = 60 * 1000;
const HEADER = "X-Fleet-Track-Token";
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;
const LOADS = Object.freeze({
	listed: "300000101", // In Transit; the customer link lists it
	other: "300000102", // In Transit; the link doesn't list it; its truck at a light
	delivered: "300000103",
	noDriver: "300000104",
	cancelled: "300000105",
	parked: "300000106", // In Transit; the truck stopped 2 h 30 min, on evidence
	badName: "300000107", // a Driver cell that is no plain name
	longParked: "300000108", // In Transit; the truck stopped 4 h 30 min (past the page's 3 hours)
	withheld: "QA-555-010-0161", // a Load ID holding a phone: served withheld to a Dispatcher
});
const PAT = "Pat Example";
const QUINN = "Quinn Sample";
const RORY = "Rory Parked";
const SKY = "Sky Restful";
const HEADERS = ["Load ID", "Status", "Driver", "Pickup Address", "Drop-off Address", "Origin Lat", "Origin Lng", "Dest Lat", "Dest Lng", "Drop-off Appointment"];
const SHEET = [
	[LOADS.listed, "In Transit", PAT],
	[LOADS.other, "In Transit", QUINN],
	[LOADS.delivered, "Delivered", PAT],
	[LOADS.noDriver, "Dispatched", ""],
	[LOADS.cancelled, "Cancelled", PAT],
	[LOADS.parked, "In Transit", RORY],
	[LOADS.badName, "In Transit", "Pat Example 555-010-0199"],
	[LOADS.withheld, "In Transit", PAT],
	[LOADS.longParked, "In Transit", SKY],
].map(([id, status, driver]) => [id, status, driver, "Pickupton, TX 75001", "Dropville, OK 74101", "32.0", "-97.0", "35.0", "-96.0", ""]);
const TRUCKS = Object.freeze({
	[PAT]: { id: 7, routemate_vehicle_id: "DEV-7", unit_number: "9301" },
	[QUINN]: { id: 9, routemate_vehicle_id: "DEV-9", unit_number: "9309" },
	[RORY]: { id: 8, routemate_vehicle_id: "DEV-8", unit_number: "9308" },
	[SKY]: { id: 10, routemate_vehicle_id: "DEV-10", unit_number: "9310" },
});
const SA = Object.freeze({ id: 1, username: "made_up_admin", role: "Super Admin" });
const DISP = Object.freeze({ id: 2, username: "made_up_dispatcher", role: "Dispatcher" });
const DRIVER = Object.freeze({ id: 3, username: "made_up_driver", role: "Driver" });
const INVESTOR = Object.freeze({ id: 4, username: "made_up_investor", role: "Investor" });
// The page's own route, and the customer link's leg (lib/customer-track-links.js sharedLeg()).
const OWN = Object.freeze({ distanceMiles: 210.5, durationMin: 199 });
const LINK_LEG = Object.freeze({ minutes: 255, miles: 287.4 });

// ------------------------------------------------------------------ server.js, lifted
const PUBLIC_HEAD = 'app.get("/api/public/track/:loadId", trackPublicLimiter, async (req, res) => {';
const PROVIDED = ["app", "db", "console", "process", "require", "getSheets", "SPREADSHEET_ID", "getRoute", "findTruckForDriverStamp", "computeStatusPhases",
	"trackPublicLimiter", "loadTrackLinks"];
const LIFT = closure(SRC, {
	roots: ["requireRole", "refuseCrossOrigin", "logAudit", "loadIdFor", "shownLoadId", "shownLoadIdIndex", "findCol"],
	routes: [PUBLIC_HEAD],
	provided: PROVIDED,
	denied: ["server", "io", "transporter", "sendEmail", "etaDigest", "customerTrackLinks", "getJobTrackingCached"],
});
const LIMITER_LIFT = closure(SRC, { roots: ["trackPublicLimiter"], provided: ["rateLimit"] });
const BLOCK_START = "// <load-track-links-wiring>";
const BLOCK_END = "// </load-track-links-wiring>";
const BLOCK = SRC.split(BLOCK_START).length === 2 && SRC.split(BLOCK_END).length === 2 && SRC.indexOf(BLOCK_END) > SRC.indexOf(BLOCK_START)
	? SRC.slice(SRC.indexOf(BLOCK_START), SRC.indexOf(BLOCK_END) + BLOCK_END.length) : null;

const createSql = (name) => {
	const a = SRC.indexOf(`CREATE TABLE IF NOT EXISTS ${name} (`);
	if (a < 0) throw new Error(`server.js creates no ${name} table`);
	return SRC.slice(a, SRC.indexOf("`", a));
};
const altersOf = (name) => [...SRC.matchAll(new RegExp(`db\\.exec\\((["\`])(ALTER TABLE ${name} ADD COLUMN [^"\`]+)\\1\\)`, "g"))].map((m) => m[2]);
const TABLES = ["app_settings", "audit_trail", "users", "trucks", "load_coordinates", "routemate_telemetry", "eld_device_assignments", "driver_locations", "load_status_history"];

function makeDb() {
	const db = new Database(":memory:");
	for (const t of TABLES) {
		db.exec(createSql(t));
		for (const a of altersOf(t)) {
			try { db.exec(a); } catch { /* a column the CREATE already has */ }
		}
	}
	return db;
}
// SQLite's own CURRENT_TIMESTAMP form (UTC), as fetched_at holds the server's receipt time.
const sqliteStamp = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
function seed(db, nowMs) {
	const fix = db.prepare(`INSERT INTO routemate_telemetry (routemate_vehicle_id, latitude, longitude, speed, location_date_ms, dropped_reason, source, fetched_at)
		VALUES (?, ?, ?, ?, ?, '', 'routemate', ?)`);
	const at = (ageMin) => nowMs - ageMin * MIN;
	// Truck 7 driving; truck 9 at a light (one zero-speed reading, a minute old); truck 8 parked
	// since 3 h 5 min ago, its newest fix 2 h 30 min old.
	fix.run("DEV-7", 33.0, -96.5, 25, at(10), sqliteStamp(at(10) + 30 * 1000));
	fix.run("DEV-9", 33.5, -96.7, 0, at(1), sqliteStamp(at(1) + 30 * 1000));
	// Oldest first, as a feed writes them (the tracker reads a device's last row).
	for (let m = 185; m >= 150; m -= 5) fix.run("DEV-8", 34.0, -96.2, 0, at(m), sqliteStamp(at(m) + 30 * 1000));
	for (let m = 305; m >= 270; m -= 5) fix.run("DEV-10", 34.4, -96.1, 0, at(m), sqliteStamp(at(m) + 30 * 1000));
	const link = db.prepare("INSERT INTO eld_device_assignments (truck_id, routemate_vehicle_id, assigned_from, assigned_until, assigned_by) VALUES (?, ?, ?, '', 'made_up_admin')");
	for (const t of Object.values(TRUCKS)) link.run(t.id, t.routemate_vehicle_id, new Date(nowMs - 3 * 24 * 60 * MIN).toISOString());
}
function quietLog() {
	const lines = [];
	const push = (...a) => lines.push(a.map(String).join(" "));
	return { lines, log: push, info: push, warn: push, error: push };
}

// The customer link's build, as lib/eta-digest-job.js hands it: three listed In Transit loads.
// `listedAgeMin`: how old the moving truck's fix is at the build.
function digestRows(atMs, { listedAgeMin = 10 } = {}) {
	const row = (load, driver, { fixAgeMs, speed, stoppedSinceMs = null, onTime }) => ({
		loadNumber: load, statusClass: "in_transit", jobStatus: "In Transit",
		cells: { load, unit: "9301", status: "In Transit", location: "Sampleton, TX", miles: "287", eta: speed > 3 ? "Today, 11:47 AM CST" : "Stopped · 4h 15m drive left", notes: "" },
		fixAgeMs, position: { lat: 33.0, lng: -96.5 },
		page: {
			driverName: driver, pickupAddress: "100 Test Rd, Pickupton, TX 75001", dropoffAddress: "200 Sample Ave, Dropville, OK 74101",
			pickupAppointment: "", deliveryAppointment: "", origin: null, dest: null,
			fix: { lat: 33.0, lng: -96.5, atMs: atMs - fixAgeMs, city: "Sampleton", state: "TX", speed, stoppedSinceMs, moveUnseen: false },
			legs: { delivery: { ...LINK_LEG } }, onTime, tokens: [],
		},
	});
	return [
		row(LOADS.listed, PAT, { fixAgeMs: listedAgeMin * MIN, speed: 25, onTime: true }),
		row(LOADS.parked, RORY, { fixAgeMs: 150 * MIN, speed: 0, stoppedSinceMs: atMs - 185 * MIN, onTime: false }),
		row(LOADS.longParked, SKY, { fixAgeMs: 270 * MIN, speed: 0, stoppedSinceMs: atMs - 305 * MIN, onTime: null }),
	];
}

// ------------------------------------------------------------------ a world
const openServers = [];
const passThrough = (req, res, next) => next();
// `tokenReads` counts each read of a load's tokens.
function countingDb(db, w) {
	return new Proxy(db, {
		get(target, p) {
			if (p === "prepare") {
				return (sql) => {
					if (/FROM load_track_tokens WHERE load_key = \? AND revoked_at = ''/.test(String(sql)) && /SELECT token_hash/.test(String(sql))) w.tokenReads++;
					return target.prepare(sql);
				};
			}
			const v = target[p];
			return typeof v === "function" ? v.bind(target) : v;
		},
	});
}
// `names`: "Show driver names and hours of service" as a Super Admin left it (every customer-facing name follows it).
// `linkEnabled`: CUSTOMER_TRACK_LINK_ENABLED, the customer link's emergency off (on unless set off).
async function world({ publicLimiter = passThrough, sheetFails = false, names = true, linkEnabled = true } = {}) {
	const w = { routeCalls: [], tokenReads: 0, builds: 0, log: quietLog(), nowMs: Date.now() };
	w.db = makeDb();
	seed(w.db, w.nowMs);
	w.ltl = LTL ? LTL.create({ db: countingDb(w.db, w), log: w.log }) : null;
	w.digest = {
		denyListLoaded: true,
		denyHits: () => false,
		build: async (atMs) => { w.builds++; return { rows: digestRows(atMs), flags: { held: false } }; },
	};
	w.app = express();
	w.app.use(express.json());
	w.app.use((req, res, next) => {
		const u = req.headers["x-test-user"];
		req.session = u ? { user: JSON.parse(u) } : {};
		next();
	});
	const getSheets = async () => ({ spreadsheets: { values: { batchGet: async () => ({ data: { valueRanges: [{ values: [HEADERS, ...SHEET.map((r) => r.slice())] }] } }) } } });
	const getRoute = async (from, to) => {
		w.routeCalls.push([from, to]);
		return { points: [{ latitude: from.latitude, longitude: from.longitude }, { latitude: to.latitude, longitude: to.longitude }], ...OWN };
	};
	const deps = {
		app: w.app, db: w.db, console: w.log, process: { env: {} }, require: serverRequire, getSheets, SPREADSHEET_ID: "made-up-sheet", getRoute,
		findTruckForDriverStamp: (name) => TRUCKS[String(name || "").trim()] || null,
		computeStatusPhases: () => [], trackPublicLimiter: publicLimiter, loadTrackLinks: w.ltl,
	};
	w.H = new Function(...PROVIDED, `${LIFT.text}\nreturn { ${LIFT.names.join(", ")} };`)(...PROVIDED.map((k) => deps[k]));
	w.ctl = CTL ? CTL.create({ db: w.db, enabled: linkEnabled, digest: w.digest, logAudit: w.H.logAudit, log: w.log }) : null;
	if (w.ctl) w.ctl.mount(w.app, { requireRole: w.H.requireRole, refuseCrossOrigin: w.H.refuseCrossOrigin, publicLimiter: passThrough, answerLimiter: passThrough, previewLimiter: passThrough });
	if (CTL && names) CTL.writeSettings(w.db, { showDriverAndHours: true, showIdleTrucks: false }, "made_up_admin", Date.now());
	w.jt = { headers: HEADERS.slice(), data: SHEET.map((r) => Object.fromEntries(HEADERS.map((h, i) => [h, r[i]]))) };
	if (BLOCK) {
		const scope = {
			loadTrackLinks: w.ltl, customerTrackLinks: w.ctl, app: w.app, requireRole: w.H.requireRole, refuseCrossOrigin: w.H.refuseCrossOrigin,
			logAudit: w.H.logAudit, rateLimit: RATE_LIMIT, ipKeyGenerator: RATE_LIMIT.ipKeyGenerator, loadIdFor: w.H.loadIdFor,
			getJobTrackingCached: async () => {
				if (sheetFails) throw new Error("made-up sheet outage");
				return w.jt;
			},
			findCol: w.H.findCol, shownLoadId: w.H.shownLoadId, shownLoadIdIndex: w.H.shownLoadIdIndex,
		};
		new Function(...Object.keys(scope), BLOCK)(...Object.values(scope));
	}
	w.app.get("*", (req, res) => res.status(200).type("html").send("<!doctype html><title>made-up app page</title>"));
	w.server = await new Promise((resolve) => { const s = w.app.listen(0, "127.0.0.1", () => resolve(s)); });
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
	if (token !== undefined) h[HEADER] = token;
	if (body !== undefined) h["content-type"] = "application/json";
	if (method !== "GET" && !Object.keys(h).some((k) => k.toLowerCase() === "x-requested-with")) h["X-Requested-With"] = "XMLHttpRequest";
	const resp = await realFetch(`${w.base}${url}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
	const text = await resp.text();
	let json = null;
	try { json = JSON.parse(text); } catch { json = null; }
	return { status: resp.status, json, text, cache: resp.headers.get("cache-control") || "", policy: resp.headers.get("ratelimit-policy") || "" };
}
const track = (w, load, token, more = {}) => call(w, "GET", `/api/public/track/${encodeURIComponent(load)}${more.query || ""}`, token === undefined ? {} : { token });
const issue = (w, load, user = DISP, more = {}) => call(w, "POST", `/api/loads/${encodeURIComponent(load)}/track-link`, { user, body: {}, ...more });
const revoke = (w, load, user = DISP, more = {}) => call(w, "POST", `/api/loads/${encodeURIComponent(load)}/track-links/revoke`, { user, body: {}, ...more });
// The token an issuing answer holds, or (no route) a made-up one, so every later case still runs.
const tokenOf = (r) => {
	const t = String((r && r.json && r.json.path) || "").split("#")[1] || "";
	return TOKEN_SHAPE.test(t) ? t : crypto.randomBytes(32).toString("base64url");
};
const sha256 = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");
const rowsOf = (w, sql, ...args) => {
	try { return w.db.prepare(sql).all(...args); } catch { return null; }
};
const audits = (w) => w.db.prepare("SELECT action, entity, entity_id, details FROM audit_trail ORDER BY id").all();
const named = (r) => (r && r.json && typeof r.json.driverName === "string" ? r.json.driverName : null);
function keysDeep(v, out = []) {
	if (Array.isArray(v)) v.forEach((x) => keysDeep(x, out));
	else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { out.push(k); keysDeep(x, out); }
	return out;
}
// The customer link's token and its names switch, as a Super Admin's screen sets them.
function fleetLink(w, { names = true } = {}) {
	if (!CTL) return { id: 0, token: crypto.randomBytes(32).toString("base64url") };
	const made = CTL.createLink(w.db, "chr", "made_up_admin", Date.now());
	CTL.writeSettings(w.db, { showDriverAndHours: names, showIdleTrucks: false }, "made_up_admin", Date.now());
	return made;
}
const setNames = (w, on) => CTL && CTL.writeSettings(w.db, { showDriverAndHours: on, showIdleTrucks: false }, "made_up_admin", Date.now());

// ------------------------------------------------------------------ §1
async function perLoadChecks() {
	section("§1 a per-load link");
	const w = await world();
	const bare = await track(w, LOADS.listed);
	const first = await issue(w, LOADS.listed, DISP);
	const t1 = tokenOf(first);
	eq([first.status, /^\/track\/300000101#[A-Za-z0-9_-]{43}$/.test(String(first.json && first.json.path)), Buffer.from(t1, "base64url").length, first.cache],
		[201, true, 32, "no-store"], "§1 Copy tracking link (a Dispatcher): 201, /track/<load># then 43 base64url characters (32 random bytes), the answer never cached");
	const stored = rowsOf(w, "SELECT * FROM load_track_tokens") || [];
	eq(stored.map((r) => [r.load_key, r.token_hash, r.created_by, r.revoked_at]), [[LOADS.listed, sha256(t1), DISP.username, ""]],
		"§1 one row: the load, the token's SHA-256, who copied it; the token itself in no column");
	ok(!JSON.stringify(stored).includes(t1), "§1 ...the token text is in no row");
	const withT1 = await track(w, LOADS.listed, t1);
	eq([withT1.status, named(withT1), withT1.json && withT1.json.truckUnit, withT1.json && "fromCustomerLink" in withT1.json, bare.json && bare.json.truckUnit, bare.json && "driverName" in bare.json],
		[200, PAT, "", false, "9301", false], "§1 with the token: the driver's name in place of the truck; the bare answer keeps \"Truck 9301\" and has no name");
	const second = await issue(w, LOADS.listed, SA);
	const t2 = tokenOf(second);
	eq([second.status, t2 !== t1, named(await track(w, LOADS.listed, t2)), named(await track(w, LOADS.listed, t1))], [201, true, PAT, PAT],
		"§1 each copy: a new token (a Super Admin may copy too), and both open the name");
	const revoked = await revoke(w, LOADS.listed, DISP);
	eq([revoked.status, revoked.json, named(await track(w, LOADS.listed, t1)), named(await track(w, LOADS.listed, t2))], [200, { revoked: 2 }, null, null],
		"§1 revoke (a Dispatcher): every link of the load at once; neither token opens the name now");
	eq((rowsOf(w, "SELECT revoked_by FROM load_track_tokens ORDER BY id") || []).map((r) => r.revoked_by), [DISP.username, DISP.username], "§1 ...each row records who revoked it");
	eq((await revoke(w, LOADS.listed, SA)).json, { revoked: 0 }, "§1 ...a second revoke: nothing left (0)");
	const third = await issue(w, LOADS.listed, DISP);
	eq(named(await track(w, LOADS.listed, tokenOf(third))), PAT, "§1 a copy after the revoke opens the name again");
	eq(audits(w).map((r) => [r.action, r.entity, r.entity_id]), [
		["load_track_link_issue", "load", LOADS.listed], ["load_track_link_issue", "load", LOADS.listed],
		["load_track_links_revoke", "load", LOADS.listed], ["load_track_links_revoke", "load", LOADS.listed], ["load_track_link_issue", "load", LOADS.listed],
	], "§1 every copy and every revoke is audited, under the load");
	eq(audits(w).map((r) => r.details).filter((d) => /revoked/.test(d)), ["2 tracking links revoked", "0 tracking links revoked"], "§1 ...a revoke's row says how many");
	// The cap: at most 25 active per load, so each check's work stays bounded.
	const cap = await world();
	const capStatus = [];
	for (let i = 0; i < 26; i++) capStatus.push((await issue(cap, LOADS.other, SA)).status);
	const over = await issue(cap, LOADS.other, DISP);
	eq([capStatus.slice(0, 25).every((s) => s === 201), capStatus[25], over.json && over.json.code], [true, 409, "TOO_MANY_LINKS"],
		"§1 the 26th active link for one load: 409 TOO_MANY_LINKS (25 work)");
	await revoke(cap, LOADS.other, DISP);
	eq((await issue(cap, LOADS.other, DISP)).status, 201, "§1 ...revoked, a load can have links again");
	// Delivered: the name only until then (the same load, its Job Status cell now Delivered).
	SHEET.find((r) => r[0] === LOADS.listed)[1] = "Delivered";
	const after = await world();
	const at = tokenOf(await issue(after, LOADS.listed, DISP));
	const dBare = await track(after, LOADS.listed);
	const dTok = await track(after, LOADS.listed, at);
	SHEET.find((r) => r[0] === LOADS.listed)[1] = "In Transit";
	eq([dTok.status, dTok.text === dBare.text, dBare.json && dBare.json.status], [200, true, "Delivered"], "§1 the load delivered: its token's answer is the bare one (no name)");
	// The one in-app switch: "Show driver names and hours of service" turns off every name a customer sees.
	const sw = await world();
	const st = tokenOf(await issue(sw, LOADS.listed, DISP));
	const swBare = await track(sw, LOADS.listed);
	const swOn = await track(sw, LOADS.listed, st);
	eq([named(swOn), swOn.json && swOn.json.truckUnit], [PAT, ""], "§1 the names switch on: a per-load link shows the driver's name");
	setNames(sw, false);
	const swOff = await track(sw, LOADS.listed, st);
	const offCopy = await issue(sw, LOADS.listed, DISP);
	const offCopyAnswer = await track(sw, LOADS.listed, tokenOf(offCopy));
	eq([named(swOn), swOff.status, swOff.text === swBare.text, offCopy.status, offCopyAnswer.text === swBare.text],
		[PAT, 200, true, 201, true], "§1 switched off: the same token's answer is the bare one, byte for byte; a copy is still made and shows no name");
	setNames(sw, true);
	eq([named(swOff), named(await track(sw, LOADS.listed, st)), named(await track(sw, LOADS.listed, tokenOf(offCopy)))], [null, PAT, PAT],
		"§1 switched off, then on again: both links show the name again (the links were never touched)");
	const offWorld = await world({ names: false });
	const ot = tokenOf(await issue(offWorld, LOADS.listed, DISP));
	const otBare = await track(offWorld, LOADS.listed);
	const otNever = await track(offWorld, LOADS.listed, ot);
	setNames(offWorld, true);
	const otOn = await track(offWorld, LOADS.listed, ot);
	eq([named(otOn), otNever.text === otBare.text], [PAT, true],
		"§1 never switched on (its default, off): the bare answer; switched on: the name, read at each request");
	// The customer link's emergency off (CUSTOMER_TRACK_LINK_ENABLED) hides a per-load link's name too.
	const em = await world({ linkEnabled: false });
	const emIssue = await issue(em, LOADS.listed, DISP);
	const emBare = await track(em, LOADS.listed);
	const emTok = await track(em, LOADS.listed, tokenOf(emIssue));
	eq([named(swOn), emIssue.status, emTok.status, emTok.text === emBare.text], [PAT, 201, 200, true],
		"§1 the customer link switched off on the server, names switch on: a per-load link still copies, and its answer is the bare one");
}

// ------------------------------------------------------------------ §2
async function bareChecks() {
	section("§2 a bad token's answer is the bare one");
	const w = await world();
	const good = tokenOf(await issue(w, LOADS.listed, DISP));
	const otherLoads = tokenOf(await issue(w, LOADS.other, DISP));
	const bare = await track(w, LOADS.listed);
	const withGood = await track(w, LOADS.listed, good);
	const revokedToken = tokenOf(await issue(w, LOADS.listed, SA));
	// Revoking every link of the load revokes the good one too: the good token is re-issued after.
	await revoke(w, LOADS.listed, SA);
	const good2 = tokenOf(await issue(w, LOADS.listed, DISP));
	const opened = named(await track(w, LOADS.listed, good2)) === PAT && named(withGood) === PAT;
	const cases = [
		["no header", undefined],
		["an empty header", ""],
		["42 characters", good2.slice(0, 42)],
		["44 characters", `${good2}A`],
		["a character outside base64url", `${good2.slice(0, 42)}!`],
		["an unknown well-formed token", crypto.randomBytes(32).toString("base64url")],
		["a revoked token", revokedToken],
		["another load's token", otherLoads],
	];
	for (const [label, token] of cases) {
		const r = await track(w, LOADS.listed, token);
		eq([opened, r.status, r.text === bare.text], [true, 200, true], `§2 ${label}: the bare answer, byte for byte (a good token opens the name)`);
	}
	const inQuery = await track(w, LOADS.listed, undefined, { query: `?token=${good2}` });
	eq([opened, inQuery.text === bare.text], [true, true], "§2 the token in the query string: ignored, the bare answer");
	// Loads the name never shows on, each with a token issued for it.
	for (const [label, load] of [["a delivered load", LOADS.delivered], ["a cancelled load", LOADS.cancelled], ["a load with no driver", LOADS.noDriver],
		["a Driver cell that is no plain name (it holds a phone)", LOADS.badName]]) {
		const t = tokenOf(await issue(w, load, SA));
		const a = await track(w, load);
		const b = await track(w, load, t);
		eq([opened, a.status, b.text === a.text, /555-010-0199/.test(b.text)], [true, 200, true, false], `§2 ${label}: its own token's answer is the bare one`);
	}
	eq([bare.cache, withGood.cache], ["no-store", "no-store"], "§2 every answer, bare or named: no-store, so no browser or proxy keeps a name");
}

// ------------------------------------------------------------------ §3
async function customerLinkChecks() {
	section("§3 the customer link's token (Q1)");
	const w = await world();
	const link = fleetLink(w);
	const bare = await track(w, LOADS.listed);
	const all = await track(w, LOADS.listed, link.token);
	const opened = named(all) === PAT;
	eq([all.status, named(all), all.json && all.json.truckUnit, all.json && "fromCustomerLink" in all.json], [200, PAT, "", false],
		"§3 an active link's token, its names switch on, a load its answer lists: the driver's name, nothing else added (the page clears its \"#f=\" hand-off itself)");
	setNames(w, false);
	const off = await track(w, LOADS.listed, link.token);
	eq([opened, off.text === bare.text], [true, true], "§3 names switch off: the bare answer (names only with the switch on)");
	setNames(w, true);
	eq(named(await track(w, LOADS.listed, link.token)), PAT, "§3 ...on again: the name");
	const notListed = await track(w, LOADS.other, link.token);
	const otherBare = await track(w, LOADS.other);
	eq([opened, notListed.text === otherBare.text], [true, true], "§3 a load the link's answer doesn't list: the bare answer");
	const delivered = await track(w, LOADS.delivered, link.token);
	eq([opened, delivered.text === (await track(w, LOADS.delivered)).text], [true, true], "§3 ...a delivered load (the link lists none): the bare answer");
	if (CTL) CTL.revokeLink(w.db, link.id, "made_up_admin", Date.now());
	const revokedLink = await track(w, LOADS.listed, link.token);
	eq([opened, revokedLink.text === bare.text], [true, true], "§3 the link revoked: its token's answer is the bare one");
	// A regenerated link: the new token opens the name, the old one never again.
	const w2 = await world();
	const a = fleetLink(w2);
	const b = fleetLink(w2);
	eq([named(await track(w2, LOADS.listed, b.token)), named(await track(w2, LOADS.listed, a.token))], [PAT, null], "§3 regenerated: the new token opens the name, the old one doesn't");
	// The name is the one the link's own answer shows for that row.
	const fleet = await call(w2, "GET", "/api/public/fleet-track", { token: b.token });
	const fleetRow = ((fleet.json && fleet.json.rows) || []).find((r) => r.cells && r.cells.load === LOADS.listed) || {};
	eq([fleet.status, fleetRow.driver, named(await track(w2, LOADS.listed, b.token))], [200, PAT, PAT], "§3 ...the same name the link's own table shows for the load");
	// A per-load token never opens the all-trucks page.
	const perLoad = tokenOf(await issue(w2, LOADS.listed, DISP));
	eq((await call(w2, "GET", "/api/public/fleet-track", { token: perLoad })).status, 404, "§3 a per-load token on the all-trucks page: its one 404");
}

// ------------------------------------------------------------------ §4
async function secrecyChecks() {
	section("§4 no token or hash anywhere after its issuing answer");
	const w = await world();
	const link = fleetLink(w);
	const tokens = [link.token];
	const issued = [];
	for (const load of [LOADS.listed, LOADS.other, LOADS.parked]) issued.push(await issue(w, load, DISP));
	tokens.push(...issued.map(tokenOf));
	const later = [];
	for (const t of tokens) for (const load of [LOADS.listed, LOADS.other, LOADS.parked, LOADS.delivered]) later.push(await track(w, load, t));
	later.push(await revoke(w, LOADS.other, DISP));
	later.push(await call(w, "GET", "/api/public/fleet-track", { token: link.token }));
	const hashes = tokens.map(sha256);
	const text = [...later.map((r) => r.text), ...w.log.lines, JSON.stringify(audits(w))].join("\n");
	eq([...tokens, ...hashes].filter((s) => text.includes(s)).length, 0, "§4 no token or SHA-256 in any later answer, log line or audit row");
	eq(issued.map((r) => r.text.includes(tokenOf(r))), [true, true, true], "§4 (check) each issuing answer does hold its own token: the scan above has teeth");
	ok(!JSON.stringify(rowsOf(w, "SELECT * FROM load_track_tokens") || [{ none: tokens[1] }]).includes(tokens[1]), "§4 the table holds hashes only");
	const bare = await track(w, LOADS.listed);
	const one = await track(w, LOADS.listed, tokens[1]);
	const viaLink = await track(w, LOADS.listed, link.token);
	const added = (r) => keysDeep(r.json).filter((k) => !keysDeep(bare.json).includes(k)).sort();
	const changed = (r) => Object.keys(bare.json || {}).filter((k) => JSON.stringify((r.json || {})[k]) !== JSON.stringify(bare.json[k])).sort();
	eq([added(one), changed(one), added(viaLink), changed(viaLink)], [["driverName"], ["truckUnit"], ["driverName"], ["truckUnit"]],
		"§4 only the driver's name is added (and the truck dropped for it): no phone, id or other driver field");
	ok(typeof named(one) === "string" && /^[A-Za-z][A-Za-z .'-]{0,59}$/.test(named(one)), "§4 ...the name is letters, spaces and . ' - only", named(one));
}

// ------------------------------------------------------------------ §5
async function gateChecks() {
	section("§5 the gates");
	const w = await world();
	const byRole = [];
	for (const u of [DRIVER, INVESTOR, null]) {
		byRole.push((await issue(w, LOADS.listed, u)).status, (await revoke(w, LOADS.listed, u)).status);
	}
	eq(byRole, [403, 403, 403, 403, 401, 401], "§5 a Driver or Investor: 403; signed out: 401 (both routes)");
	const noXrw = await issue(w, LOADS.listed, DISP, { headers: { "X-Requested-With": "" } });
	const cross = await issue(w, LOADS.listed, DISP, { headers: { "sec-fetch-site": "cross-site" } });
	const crossRevoke = await revoke(w, LOADS.listed, DISP, { headers: { "sec-fetch-site": "cross-site" } });
	eq([noXrw.status, cross.status, cross.json && cross.json.code, crossRevoke.status], [403, 403, "CROSS_SITE_REFUSED", 403],
		"§5 without X-Requested-With: 403; cross-site: 403 (server.js's refuseCrossOrigin)");
	eq((rowsOf(w, "SELECT COUNT(*) AS n FROM load_track_tokens") || [{ n: -1 }])[0].n, 0, "§5 ...none of the refused requests wrote a link");
	const bad = await issue(w, "bad id!", SA);
	const unknown = await issue(w, "399999999", SA);
	const withheldDisp = await issue(w, LOADS.withheld, DISP);
	const withheldSa = await issue(w, LOADS.withheld, SA);
	eq([bad.status, bad.json && bad.json.code, unknown.status, unknown.json && unknown.json.code, withheldDisp.status, withheldDisp.json && withheldDisp.json.code, withheldSa.status],
		[400, "INVALID_LOAD_ID", 404, "LOAD_NOT_FOUND", 403, "LOAD_ID_WITHHELD", 201],
		"§5 a bad ID 400; an unknown load 404; a Load ID served withheld to a Dispatcher 403 (as the dashboard hides the button), a Super Admin's 201");
	ok(!/555-010-0161|QA-555/i.test(withheldDisp.text), "§5 ...the refusal names no Load ID");
	const down = await world({ sheetFails: true });
	const sheet = await issue(down, LOADS.listed, DISP);
	eq([sheet.status, sheet.json && sheet.json.code, sheet.json && sheet.json.retryable], [503, "LOAD_UNVERIFIED", true], "§5 Job Tracking can't be read: 503, retryable");
	// The issuing limiter: 30 a minute for each signed-in user, after the role gate.
	const lim = await world();
	const statuses = [];
	for (let i = 0; i < 30; i++) statuses.push((await revoke(lim, LOADS.listed, DISP)).status);
	const limited = await issue(lim, LOADS.listed, DISP);
	const otherUser = await issue(lim, LOADS.listed, SA);
	const driverAfter = await issue(lim, LOADS.listed, DRIVER);
	eq([statuses.every((s) => s === 200), limited.status, limited.json && limited.json.code, limited.policy, otherUser.status, driverAfter.status],
		[true, 429, "RATE_LIMITED", "30;w=60", 201, 403], "§5 the 31st write in a minute from one user: 429 (30 a 60-second window); another user unaffected; a Driver is refused by role first");
	// The public route's own limiter (server.js's trackPublicLimiter) runs before any token is read.
	const limiter = new Function("rateLimit", `${LIMITER_LIFT.text}\nreturn trackPublicLimiter;`)(RATE_LIMIT);
	const pw = await world({ publicLimiter: limiter });
	const pt = tokenOf(await issue(pw, LOADS.listed, DISP));
	const polls = [];
	for (let i = 0; i < 60; i++) polls.push((await track(pw, LOADS.listed, i % 2 ? pt : crypto.randomBytes(32).toString("base64url"))).status);
	const reads = pw.tokenReads;
	const sixtyFirst = await track(pw, LOADS.listed, pt);
	eq([polls.every((s) => s === 200), reads > 0, sixtyFirst.status, sixtyFirst.policy, pw.tokenReads === reads], [true, true, 429, "60;w=900", true],
		"§5 the public route: 60 requests in 15 minutes from one address, then 429 before any token is read (a good token too)");
}

// ------------------------------------------------------------------ §6
async function etaChecks() {
	section("§6 one ETA, and the stop rule");
	const own = await world();
	const o = await track(own, LOADS.listed);
	eq(o.json && o.json.eta && [o.json.eta.distanceMiles, o.json.eta.minutesRemaining, o.json.eta.stopped], [OWN.distanceMiles, OWN.durationMin, undefined],
		"§6 (check) no customer-link build: the page's own route from the fix");
	const w = await world();
	const link = fleetLink(w);
	const fleet = await call(w, "GET", "/api/public/fleet-track", { token: link.token });
	const callsBefore = w.routeCalls.length;
	const shared = await track(w, LOADS.listed);
	const e = (shared.json && shared.json.eta) || {};
	const arrival = Date.parse(e.expectedAt);
	eq([fleet.status, e.distanceMiles, e.minutesRemaining, e.onTime, e.stopped, Number.isFinite(arrival) && Math.abs(arrival - (Date.now() + LINK_LEG.minutes * MIN)) < 2 * MIN],
		[200, LINK_LEG.miles, LINK_LEG.minutes, true, undefined, true],
		"§6 a load the customer link lists, its build under 2 minutes old: the leg behind the link's ETA cell (miles, minutes, the verdict), on any request, bare too");
	const fromFix = w.routeCalls.slice(callsBefore).filter(([from]) => from.latitude === 33.0 && from.longitude === -96.5);
	eq(fromFix.length, 0, "§6 ...and no Routes call from the truck's fix for it (the lane's own line is still drawn)");
	eq([shared.json && shared.json.distanceMiles, shared.json && shared.json.etaMinutes], [LINK_LEG.miles, LINK_LEG.minutes], "§6 ...the map's figures are the same leg's");
	// A truck stopped on evidence, its newest fix 2 h 30 min old: drive left, no clock time.
	const p = await world();
	const parked = await track(p, LOADS.parked);
	const pe = (parked.json && parked.json.eta) || null;
	eq(pe && [pe.stopped, pe.expectedAt, pe.arrivalLocal, pe.minutesRemaining, pe.distanceMiles, pe.onTime], [true, null, null, OWN.durationMin, OWN.distanceMiles, null],
		"§6 parked on evidence (2 h 30 min): \"stopped\" with the drive left and the miles, no clock time, never on time");
	eq([parked.json && parked.json.etaMinutes, parked.json && parked.json.distanceMiles, parked.json && parked.json.lastPing && typeof parked.json.lastPing.at],
		[null, OWN.distanceMiles, "string"], "§6 ...the map's chip gets the miles and no countdown; the point is still served (inside the 3 hours)");
	// The same truck through the customer link's build: its leg, and only "late" from it.
	const pl = fleetLink(p);
	await call(p, "GET", "/api/public/fleet-track", { token: pl.token });
	const ps = await world();
	const psLink = fleetLink(ps);
	await call(ps, "GET", "/api/public/fleet-track", { token: psLink.token });
	const viaLink = (await track(ps, LOADS.parked)).json;
	const ve = (viaLink && viaLink.eta) || {};
	eq([ve.stopped, ve.expectedAt, ve.minutesRemaining, ve.distanceMiles, ve.onTime], [true, null, LINK_LEG.minutes, LINK_LEG.miles, false],
		"§6 ...through the link's build: the same leg as the table, and \"late\" when it can't make the appointment even leaving now");
	// Parked past the page's own 3 hours: the table still shows its drive left, the page shares none of it.
	const far = (await track(ps, LOADS.longParked)).json || {};
	eq([ve.minutesRemaining, far.eta, far.lastPing, far.distanceMiles, far.etaMinutes], [LINK_LEG.minutes, null, null, null, null],
		"§6 a listed truck parked 4 h 30 min: no shared leg, no point, no miles on the load's own page (open to anyone with the number), as before");
	// One zero-speed reading a minute old (a truck at a light): no stop, a clock-time ETA.
	const light = (await track(own, LOADS.other)).json;
	eq(light && light.eta && [light.eta.stopped, typeof light.eta.expectedAt], [undefined, "string"], "§6 a single zero-speed reading is no stop: a clock-time ETA as before");
	const delivered = (await track(own, LOADS.delivered)).json;
	eq(delivered && delivered.eta, null, "§6 (unchanged) a delivered load has no ETA");
	// The 2-hour rule read again at the request: the build is up to 2 minutes old, and a moving
	// truck's fix can pass 2 hours in between (the customer link's own clock, made up here).
	const clock = { t: Date.now() };
	const db2 = makeDb();
	const ctl2 = CTL ? CTL.create({
		db: db2, enabled: true, logAudit: () => {}, log: quietLog(), now: () => clock.t,
		digest: { denyListLoaded: true, denyHits: () => false, build: async (atMs) => ({ rows: digestRows(atMs, { listedAgeMin: 119 }), flags: { held: false } }) },
	}) : null;
	const hasLeg = (load) => (ctl2 && typeof ctl2.sharedLeg === "function" ? Boolean(ctl2.sharedLeg(load)) : null);
	if (ctl2 && typeof ctl2.listedDriver === "function") {
		const l2 = CTL.createLink(db2, "chr", "made_up_admin", clock.t);
		CTL.writeSettings(db2, { showDriverAndHours: true, showIdleTrucks: false }, "made_up_admin", clock.t);
		await ctl2.listedDriver(l2.token, LOADS.listed);
	}
	const atBuild = [hasLeg(LOADS.listed), hasLeg(LOADS.parked)];
	clock.t += 90 * 1000;
	eq([atBuild, [hasLeg(LOADS.listed), hasLeg(LOADS.parked)]], [[true, true], [false, true]],
		"§6 the link's leg read again at the request: a moving truck's fix 1 h 59 min old at the build, past 2 hours 90 s later, gives no ETA; a stopped truck's still does");
}

// ------------------------------------------------------------------ §7
async function sourceChecks() {
	section("§7 server.js and the module");
	const routeAt = SRC.indexOf(`\n${PUBLIC_HEAD}`);
	const instance = SRC.indexOf('\nconst loadTrackLinks = require("./lib/load-track-links").create({ db });\n');
	ok(instance > 0 && instance < routeAt, "§7 the instance is made beside GET /api/public/track/:loadId, above it, from the database alone");
	ok(BLOCK !== null, "§7 server.js has one <load-track-links-wiring> block");
	const ctlEnd = SRC.indexOf("// </customer-track-links-wiring>");
	const catchAll = SRC.indexOf('\napp.get("*"');
	ok(BLOCK !== null && ctlEnd > 0 && SRC.indexOf(BLOCK_START) > ctlEnd && SRC.indexOf(BLOCK_END) < catchAll,
		"§7 ...after the customer link's block (whose customerTrackLinks it connects), above the SPA catch-all");
	ok(BLOCK !== null && /loadTrackLinks\.connect\(customerTrackLinks\);/.test(BLOCK) && /findLoad: async \(req, sent, keyOf\) => \{\n\t\tconst raw = loadIdFor\(req, sent\);/.test(BLOCK),
		"§7 ...it connects the customer link and reads a withheld load's key through loadIdFor()");
	const w = await world();
	const stackOf = (method, p) => {
		const layer = ((w.app._router && w.app._router.stack) || []).find((l) => l.route && l.route.path === p && l.route.methods[method]);
		return layer ? layer.route.stack.map((l) => l.handle) : [];
	};
	const issueStack = stackOf("post", "/api/loads/:loadId/track-link");
	const revokeStack = stackOf("post", "/api/loads/:loadId/track-links/revoke");
	eq([issueStack.length, revokeStack.length, issueStack[1] === w.H.refuseCrossOrigin, typeof (issueStack[2] && issueStack[2].resetKey), issueStack[3] && issueStack[3].name, revokeStack[3] && revokeStack[3].name],
		[4, 4, true, "function", "loadTrackLinkIssue", "loadTrackLinksRevoke"], "§7 each route: the role gate, same-origin, the limiter, then the handler");
	const snapshot = fs.readFileSync(path.join(ROOT, "scripts", "fixtures", "route-snapshot.txt"), "utf8").split("\n");
	const lines = (p) => snapshot.filter((l) => l.startsWith(p));
	eq([lines("POST /api/loads/:loadId/track-link · ").length, lines("POST /api/loads/:loadId/track-links/revoke · ").length,
		lines("POST /api/loads/:loadId/track-link · ").every((l) => l.includes("loadTrackLinkIssue@") && l.includes("(lib mount)"))], [1, 1, true],
		"§7 the route snapshot lists both routes");
	ok(/crypto\.timingSafeEqual\(/.test(LTL_SRC) && !/token_hash\s*=\s*\?/.test(LTL_SRC) && /SELECT token_hash FROM \$\{TABLE\} WHERE load_key = \? AND revoked_at = ''/.test(LTL_SRC),
		"§7 a token is checked by comparing hashes with crypto.timingSafeEqual, never by an SQL match on the hash");
	ok(Boolean(LTL) && LTL.MAX_ACTIVE_PER_LOAD === 25 && String(LTL.LOAD_ID_RE) === String(/^[A-Za-z0-9\-_.#]{1,40}$/)
		&& SRC.includes('if (!rawId || !/^[A-Za-z0-9\\-_.#]{1,40}$/.test(rawId)) {'), "§7 a link is issued only for a Load ID the public route itself accepts");
}

async function main() {
	for (const [name, fn] of [["§1", perLoadChecks], ["§2", bareChecks], ["§3", customerLinkChecks], ["§4", secrecyChecks], ["§5", gateChecks], ["§6", etaChecks], ["§7", sourceChecks]]) {
		try {
			await fn();
		} catch (e) {
			failures.push(`${name} stopped: ${String((e && e.message) || e).slice(0, 300)}`);
		}
	}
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
