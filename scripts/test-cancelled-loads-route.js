#!/usr/bin/env node
// GET /api/admin/cancelled-loads, the Super Admin "Cancelled loads" list, run as
// server.js registers it (lifted through scripts/lib/server-source.js and
// server-lift.js) over a made-up sheet and a read-only SQLite, and its in-app
// switch (lib/cancelled-loads-switch.js) as server.js wires it.
//
//   §1  the role gate: 401 without a session; Dispatcher, Driver, Investor 403,
//       switch on and off; neither the sheet, SQLite nor the switch is read
//   §2  the switch off: no row (the default), a stored off, a value that doesn't
//       read, an unreadable table, and CANCELLED_LOADS_PAGE_ENABLED="true" alone:
//       a Super Admin gets 404 FEATURE_OFF before any sheet read or record query;
//       the switch is asked on each request and the setting is no longer read
//   §3  which loads: cancelled in the deduplicated view only (the money filter's
//       parity), the bottom copy, "also deleted"
//   §4  which record, through the route's own reads
//   §5  times and Eastern days
//   §6  the shared login
//   §7  Load IDs: every one through shownLoadId(req, ...); as stored for a Super Admin
//   §8  the rate con: #570's gate object and its sentences, no file reference
//   §9  view only: server.js registers one GET; the route writes nothing to
//       SQLite, the sheet, the cache or the audit log
//   §10 failures: 503 SHEET_UNREADABLE or RECORDS_UNREADABLE, never a page of
//       blanks; 500 for anything else
//   §11 parameterized SQL only, and a mutant that re-admits Dispatcher is caught
//   §12 the switch as server.js wires it (its <cancelled-loads-switch-wiring>
//       block, with server.js's requireRole, refuseCrossOrigin and logAudit, over
//       HTTP): reading and setting it are Super Admin only; the PUT needs
//       X-Requested-With and same origin and takes exactly { enabled: boolean };
//       a change is stored with who made it, audited once and announced, and the
//       list follows at once; a value that doesn't read, or no table, is off
//   §13 the Data issues panel: the client's path, event and words match the
//       server's, and the page renders it in its own section
//
// Made-up data only. A base run: SERVER_ROOT=<a checkout> reads its server.js and lib/.
//   node scripts/test-cancelled-loads-route.js      # exits 1 on any failure
"use strict";

// Before lib/app-time.js is first read: the business zone the route's days are in.
process.env.APP_TIMEZONE = "America/New_York";

const fs = require("fs");
const path = require("path");
const { createRequire } = require("module");
const { pathToFileURL } = require("url");
const { serverSource } = require("./lib/server-source");
const { closure } = require("./lib/server-lift");

const HERE = path.join(__dirname, "..");
const ROOT = process.env.SERVER_ROOT ? path.resolve(process.env.SERVER_ROOT) : HERE;
const Database = require(path.join(HERE, "node_modules", "better-sqlite3"));
const express = require(path.join(HERE, "node_modules", "express"));
const { viewerGate, MESSAGES } = require(path.join(ROOT, "lib", "ratecon-pdf-route.js"));
const { fromSetting } = require(path.join(ROOT, "lib", "listed-accounts.js"));
const serverRequire = createRequire(path.join(ROOT, "server.js"));

// Loaded here rather than at the top of a section, so a checkout without it
// still runs every other section and fails only where the switch is needed.
let SW = null;
let SW_ERROR = "";
try {
	SW = require(path.join(ROOT, "lib", "cancelled-loads-switch.js"));
} catch (err) {
	SW_ERROR = String(err && err.message).split("\n")[0];
}

let pass = 0;
const failures = [];
function eq(actual, expected, label) {
	const a = JSON.stringify(actual);
	const e = JSON.stringify(expected);
	if (a === e) { pass++; return true; }
	failures.push(`${label}\n      expected ${e}\n      actual   ${a}`);
	return false;
}
function ok(cond, label) { return eq(Boolean(cond), true, label); }
// A section that throws (the route missing, a lift that fails) fails as a whole.
async function section(title, fn) {
	console.log(`\n${title}`);
	try {
		await fn();
	} catch (err) {
		failures.push(`${title}\n      threw: ${String(err && err.message).split("\n")[0]}`);
	}
}

const SRC = serverSource();
const ROUTE_PATH = "/api/admin/cancelled-loads";
const SETTINGS_PATH = "/api/admin/cancelled-loads/settings";
const SETTINGS_KEY = "cancelledLoads.page";
const HEAD = `app.get("${ROUTE_PATH}", requireRole("Super Admin"), async (req, res) => {`;
const OFF = { error: "The cancelled loads list is switched off on this server.", code: "FEATURE_OFF" };
// Nothing that writes, sends or reaches Google may come along with the route.
const DENIED = ["getSheets", "sheets", "SPREADSHEET_ID", "io", "server", "jtCacheInvalidate", "sendEmail", "transporter", "getDrive",
	"logAudit", "logAuditRefusal", "recordStatusChange", "insertDispatchNotification", "insertNotification", "notifyChange"];
const libRequire = (m) => {
	if (!/^\.\/lib\/[\w.-]+$/.test(m)) throw new Error(`lifted code required ${m}, which this runner does not load`);
	return require(path.join(ROOT, m));
};
const quiet = { warn() {}, error() {} };
const QUIET_CONSOLE = { log() {}, info() {}, warn() {}, error() {} };

// A table as server.js creates it.
function createSql(name) {
	const a = SRC.indexOf(`CREATE TABLE IF NOT EXISTS ${name} (`);
	if (a < 0) throw new Error(`server.js creates no ${name} table`);
	return SRC.slice(a, SRC.indexOf("`", a));
}

// parseSheet(), deduplicateLoads(), excludeDroppedLoads() and CANCELED_STATUS_RE as the server runs them.
function liftHelpers() {
	const names = ["parseSheet", "deduplicateLoads", "excludeDroppedLoads", "CANCELED_STATUS_RE"];
	const lifted = closure(SRC, { roots: names, provided: ["require", "getDeletedLoadIds"], denied: ["db", "app", "io", "server", "getSheets"] });
	const noDeletedRead = () => { throw new Error("the runner passes its own deleted set"); };
	return new Function("require", "getDeletedLoadIds", `"use strict";\n${lifted.text}\nreturn { ${names.join(", ")} };`)(libRequire, noDeletedRead);
}
const H = liftHelpers();

// ── the made-up sheet, frozen as the shared cache would be ───────────────────
const HEADERS = ["Load ID", "Job Status", "Driver", "Pickup Address", "Drop-off Address", "Pickup Appointment", "Status Update Date"];
const R = (id, status, driver = "") => [id, status, driver, "1 Made-up Way, Peoria, IL 61602", "2 Made-up Ave, Gary, IN 46402", "10/18/2026 08:00", "10/18/2026 09:00:00"];
const ROWS = [
	R("LD-RTE-0001", "Cancelled"), // 2: Cancel button with a reason
	R("LD-RTE-0002", "canceled"), // 3: Cancel button before reasons, the shared login
	R("LD-RTE-0003", " CANCEL "), // 4: status override
	R("LD-RTE-0004", "Cancelled", "Made-up Driver D"), // 5: driver status screen with its audit row
	R("LD-RTE-0005", "Cancelled", "Made-up Driver E"), // 6: a manual history row alone
	R("LD-RTE-0006", "Cancelled"), // 7: no record
	R("LD-RTE-0007", "Cancelled"), // 8: re-dispatched after its cancel
	R("LD-RTE-0008", "Cancelled"), // 9: an audit-only cancel
	R("LD-RTE-0009", "Cancelled"), // 10: twins 59 s apart
	R("LD-RTE-0010", "Cancelled"), // 11: 61 s apart
	R("LD-RTE-0011", "Cancelled"), // 12: a later audit row that doesn't parse
	R("LD-RTE-0012", "Dispatched", "Made-up Driver F"), // 13: live, with an old cancel record
	R("LD-RTE-0013", "Dispatched"), // 14: an earlier copy
	R("#LD-RTE-0013", "Cancelled"), // 15: the bottom copy wins
	R("LD-RTE-0014", "Cancelled"), // 16: also soft-deleted
	R("LD-RTE-0015", "Cancelled"), // 17: 11:30 PM EDT Oct 30
	R("LD-RTE-0016", "Cancelled"), // 18: 1:30 AM EDT Nov 1
	R("LD-RTE-0017", "Cancelled"), // 19: 1:30 AM EST Nov 1
	R("LD-RTE-0018", "Cancelled"), // 20: history at 2026-10-29 18:05:00, " Super_Admin "
	R("LD-RTE-0019", "Delivered"), // 21
];
function deepFreeze(o) {
	if (o && typeof o === "object" && !Object.isFrozen(o)) {
		Object.freeze(o);
		for (const v of Object.values(o)) deepFreeze(v);
	}
	return o;
}
const PARSED = H.parseSheet({ values: [HEADERS, ...ROWS] });
const JT = deepFreeze({ headers: PARSED.headers, data: H.deduplicateLoads(PARSED.data, PARSED.headers) });

// ── the read-only SQLite ──────────────────────────────────────────────────────
// The record tables the route reads besides the audit log.
const RECORD_TABLES_SQL = `
	CREATE TABLE load_status_history (id INTEGER PRIMARY KEY AUTOINCREMENT, load_id TEXT NOT NULL, old_status TEXT DEFAULT '', new_status TEXT NOT NULL,
		source TEXT NOT NULL DEFAULT 'manual', actor TEXT DEFAULT '', changed_at DATETIME DEFAULT CURRENT_TIMESTAMP, reason TEXT DEFAULT '');
	CREATE TABLE deleted_loads (id INTEGER PRIMARY KEY AUTOINCREMENT, load_id TEXT NOT NULL, row_index INTEGER DEFAULT 0, deleted_at DATETIME DEFAULT CURRENT_TIMESTAMP, deleted_by TEXT DEFAULT '');
	CREATE TABLE load_coordinates (load_id TEXT PRIMARY KEY, pickup_address TEXT DEFAULT '', dropoff_address TEXT DEFAULT '');
`;
const REAL = new Database(":memory:");
REAL.exec(`${RECORD_TABLES_SQL}
	CREATE TABLE audit_trail (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, user_id INTEGER NOT NULL, username TEXT NOT NULL,
		role TEXT NOT NULL, action TEXT NOT NULL, entity TEXT NOT NULL, entity_id TEXT DEFAULT '', details TEXT DEFAULT '', created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
`);
{
	const h = REAL.prepare("INSERT INTO load_status_history (load_id, new_status, source, actor, changed_at, reason) VALUES (?, ?, ?, ?, ?, ?)");
	h.run("ld-rte-0001", "Cancelled", "cancel", "made-up-admin", "2026-10-20 14:00:00", "Broker called it off (made-up)");
	h.run("ld-rte-0002", "Cancelled", "cancel", "super_admin", "2026-07-01 15:00:00", "");
	h.run("ld-rte-0003", "Cancelled", "override", "made-up-dispatcher", "2026-07-02 16:00:00", "");
	h.run("ld-rte-0004", "Cancelled", "manual", "Made-up Driver D", "2026-07-03 17:00:00", "");
	h.run("ld-rte-0005", "Cancelled", "manual", "Made-up Driver E", "2026-07-04 18:00:00", "");
	h.run("ld-rte-0007", "Cancelled", "cancel", "made-up-admin", "2026-09-01 12:00:00", "First cancel (made-up)");
	h.run("ld-rte-0007", "Dispatched", "dispatch", "made-up-dispatcher", "2026-09-02 12:00:00", "");
	h.run("ld-rte-0009", "Cancelled", "cancel", "made-up-admin", "2026-09-04 10:00:00", "History reason 0009 (made-up)");
	h.run("ld-rte-0010", "Cancelled", "cancel", "made-up-admin", "2026-09-05 10:00:00", "History reason 0010 (made-up)");
	h.run("ld-rte-0011", "Cancelled", "cancel", "made-up-admin", "2026-09-06 10:00:00", "Reason 0011 (made-up)");
	h.run("ld-rte-0012", "Cancelled", "cancel", "made-up-admin", "2026-08-10 10:00:00", "Old cancel (made-up)");
	h.run("ld-rte-0014", "Cancelled", "cancel", "made-up-admin", "2026-08-11 10:00:00", "Reason 0014 (made-up)");
	h.run("ld-rte-0015", "Cancelled", "cancel", "made-up-admin", "2026-10-31 03:30:00", "");
	h.run("ld-rte-0016", "Cancelled", "cancel", "made-up-admin", "2026-11-01 05:30:00", "");
	h.run("ld-rte-0017", "Cancelled", "cancel", "made-up-admin", "2026-11-01 06:30:00", "");
	h.run("ld-rte-0018", "Cancelled", "cancel", " Super_Admin ", "2026-10-29 18:05:00", "");
	const a = REAL.prepare("INSERT INTO audit_trail (timestamp, user_id, username, role, action, entity, entity_id, details) VALUES (?, 7, ?, ?, ?, ?, ?, ?)");
	a.run("2026-10-20T14:00:00.400Z", "made-up-admin", "Super Admin", "cancel_load", "load", "LD-RTE-0001", "Cancelled load LD-RTE-0001 (driver: Made-up Driver A) — reason: Broker called it off (made-up)");
	a.run("2026-07-02T15:59:59.800Z", "made-up-dispatcher", "Dispatcher", "status_override", "load", "LD-RTE-0003", "Override \"Dispatched\" → \"Cancelled\" by made-up-dispatcher: Shipper closed for the week (made-up)");
	a.run("2026-07-03T16:59:59.500Z", "made-up-dispatcher", "Dispatcher", "update_status", "load", "LD-RTE-0004", "Status changed to \"Cancelled\" for load LD-RTE-0004 (driver: Made-up Driver D)");
	a.run("2026-09-01T12:00:00.300Z", "made-up-admin", "Super Admin", "cancel_load", "load", "LD-RTE-0007", "Cancelled load LD-RTE-0007 — reason: First cancel (made-up)");
	a.run("2026-09-02T12:00:00.200Z", "made-up-dispatcher", "Dispatcher", "dispatch_load", "load", "LD-RTE-0007", "Assigned driver Made-up Driver G to load LD-RTE-0007");
	a.run("2026-09-03T13:14:15.678Z", "made-up-admin", "Super Admin", "cancel_load", "load", "#LD-RTE-0008", "Cancelled load #LD-RTE-0008 — reason: Duplicate of another load (made-up)");
	a.run("2026-09-04T10:00:59.000Z", "made-up-admin-2", "Super Admin", "cancel_load", "load", "LD-RTE-0009", "Cancelled load LD-RTE-0009 — reason: Audit reason 0009 (made-up)");
	a.run("2026-09-05T10:01:01.000Z", "made-up-admin-2", "Super Admin", "cancel_load", "load", "LD-RTE-0010", "Cancelled load LD-RTE-0010 — reason: Audit reason 0010 (made-up)");
	a.run("2026-09-06T10:00:00.250Z", "made-up-admin", "Super Admin", "cancel_load", "load", "LD-RTE-0011", "Cancelled load LD-RTE-0011 — reason: Reason 0011 (made-up)");
	a.run("2026-09-06T12:00:00.000Z", "made-up-dispatcher", "Dispatcher", "status_override", "load", "LD-RTE-0011", "Override of an unexpected shape (made-up)");
	a.run("2026-09-07T10:00:00.000Z", "made-up-admin", "Super Admin", "cancel_load", "sheet_row", "LD-RTE-0006", "Another entity (made-up)");
	REAL.prepare("INSERT INTO deleted_loads (load_id, deleted_by) VALUES (?, ?)").run("#ld-rte-0014", "made-up-admin");
	REAL.prepare("INSERT INTO load_coordinates (load_id, pickup_address, dropoff_address) VALUES (?, ?, ?)").run("ld-rte-0001", "100 Made-up Rd, Springfield, IL 62701", "");
}
REAL.pragma("query_only = ON");
const prepared = [];
let failSql = null;
const DB = {
	prepare(sql) {
		prepared.push(String(sql));
		if (failSql && failSql.test(sql)) throw new Error("made-up table outage");
		return REAL.prepare(sql);
	},
};

// ── the stubs ─────────────────────────────────────────────────────────────────
let sheetCalls = 0;
let sheetFail = false;
const getJobTrackingCached = async () => {
	sheetCalls++;
	if (sheetFail) throw new Error("made-up sheet outage");
	return JT;
};
let gateNow = null;
const setGate = (raw) => { gateNow = viewerGate(fromSetting("RATECON_PDF_VIEWER_IDS", raw, quiet)); };
setGate(undefined);
// The route is handed one gate object for good; which list it reads changes per case.
const GATE = { refusal: (user) => gateNow.refusal(user) };

// The switch the route asks, over a settings table of its own: `stored` is the
// value column as written, NO_ROW none, NO_TABLE no app_settings at all. Every
// statement it prepares is counted.
const NO_ROW = Symbol("no row");
const NO_TABLE = Symbol("no table");
const ON_VALUE = JSON.stringify({ enabled: true });
function makeSwitch(stored) {
	const sdb = new Database(":memory:");
	if (stored !== NO_TABLE) sdb.exec(createSql("app_settings"));
	if (typeof stored === "string") {
		sdb.prepare("INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)").run(SETTINGS_KEY, stored, "2026-12-01T15:00:00.000Z", "made-up-admin");
	}
	const reads = [];
	const counted = { prepare(sql) { reads.push(String(sql)); return sdb.prepare(sql); } };
	const sw = SW ? SW.create({ db: counted, logAudit: () => {}, notifyChange: () => {}, log: quiet }) : { isOn: () => false };
	return { sw, reads };
}

// The lifted route depends only on the source, its head and what is provided, so
// each shape is lifted once however many worlds use it.
const lifts = new Map();
function liftList(src, head, provided) {
	const key = `${src === SRC ? "server.js" : "a mutant"}|${head}|${provided.join(",")}`;
	if (!lifts.has(key)) lifts.set(key, closure(src, { routes: [head], provided, denied: DENIED }));
	return lifts.get(key);
}

function buildWorld({ stored = ON_VALUE, env = {}, src = SRC, head = HEAD, shower = null } = {}) {
	const extra = shower ? { shownLoadId: shower.shownLoadId, routeShownLoadIdIndex: shower.routeShownLoadIdIndex } : {};
	const provided = ["app", "db", "process", "require", "getJobTrackingCached", "rateconViewGate", "cancelledLoadsSwitch", ...Object.keys(extra)];
	const lifted = liftList(src, head, provided);
	const registered = [];
	const app = {};
	for (const m of ["get", "post", "put", "patch", "delete", "use", "all"]) app[m] = (p, ...h) => { registered.push({ method: m.toUpperCase(), path: p, handlers: h }); };
	const { sw, reads } = makeSwitch(stored);
	const scope = { app, db: DB, process: { env: { ...env } }, require: libRequire, getJobTrackingCached, rateconViewGate: GATE, cancelledLoadsSwitch: sw, ...extra };
	new Function(...Object.keys(scope), `"use strict";\n${lifted.text}`)(...Object.values(scope));
	return { registered, text: lifted.text, switchReads: reads };
}

const SA = { id: 7, username: "made-up-admin", role: "Super Admin" };
const SA_LISTED = { id: 9, username: "made-up-owner", role: "Super Admin" };
const SHARED = { id: 1, username: "super_admin", role: "Super Admin" };
const SA_NO_ID = { username: "made-up-admin", role: "Super Admin" };
const DISPATCHER = { id: 11, username: "made-up-dispatcher", role: "Dispatcher" };
const DRIVER = { id: 12, username: "made-up-driver", role: "Driver", driverName: "Made-up Driver A" };
const INVESTOR = { id: 13, username: "made-up-investor", role: "Investor" };

async function call(world, user) {
	const reg = world.registered.find((r) => r.method === "GET" && r.path === ROUTE_PATH);
	if (!reg) throw new Error(`GET ${ROUTE_PATH} is not registered`);
	const req = { method: "GET", path: ROUTE_PATH, url: ROUTE_PATH, originalUrl: ROUTE_PATH, route: { path: ROUTE_PATH }, headers: {}, session: user ? { user } : {} };
	const res = { statusCode: 200, body: undefined, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }, set() { return this; } };
	for (const handler of reg.handlers) {
		let advanced = false;
		await handler(req, res, () => { advanced = true; });
		if (!advanced) break;
	}
	return { status: res.statusCode, body: res.body };
}
// The route logs what it refused; the runner keeps those lines out of its output.
async function quietly(fn) {
	const saved = console.error;
	console.error = () => {};
	try { return await fn(); } finally { console.error = saved; }
}
const byId = (loads) => new Map((loads || []).map((l) => [l.hasLoadId ? l.loadId : `(row ${l.rowIndex})`, l]));
const pick = (row, keys) => (row ? Object.fromEntries(keys.map((k) => [k, row[k]])) : null);
const WHO = ["recordedBy", "cancelledAt", "cancelledBy", "cancelledByRole", "reason"];
const BLANK = (recordedBy) => ({ recordedBy, cancelledAt: "", cancelledBy: "", cancelledByRole: "", reason: "" });
const ROUTE_TEXT = (() => {
	const at = SRC.indexOf(`\n${HEAD}`);
	return at === -1 ? "" : SRC.slice(at + 1, SRC.indexOf("\n});\n", at + 1) + 4);
})();

// ── the switch as server.js wires it, over HTTP ───────────────────────────────
const BLOCK_START = "// <cancelled-loads-switch-wiring>";
const BLOCK_END = "// </cancelled-loads-switch-wiring>";

// server.js's own requireRole, refuseCrossOrigin and logAudit, writing to `db`.
function liftGuards(db) {
	const PROVIDED = ["db", "console", "process", "require"];
	const lift = closure(SRC, { roots: ["requireRole", "refuseCrossOrigin", "logAudit"], provided: PROVIDED, denied: ["app", "server", "io", "getJobTrackingCached", "REPLICA"] });
	return new Function(...PROVIDED, `${lift.text}\nreturn { ${lift.names.join(", ")} };`)(db, QUIET_CONSOLE, { env: {} }, serverRequire);
}

// One app: a session stand-in, server.js's wiring block run as written, and the
// list route as server.js registers it, asking the switch that block made.
async function switchWorld() {
	const db = new Database(":memory:");
	db.exec(createSql("app_settings"));
	db.exec(createSql("audit_trail"));
	db.exec(RECORD_TABLES_SQL);
	const G = liftGuards(db);
	const notified = [];
	const app = express();
	app.use(express.json());
	app.use((req, res, next) => {
		const u = req.headers["x-test-user"];
		req.session = u ? { user: JSON.parse(u) } : {};
		next();
	});
	const routes = [];
	const spy = {};
	for (const verb of ["get", "put", "post", "delete", "patch", "use", "all"]) spy[verb] = (p, ...h) => { routes.push(`${verb.toUpperCase()} ${p}`); return app[verb](p, ...h); };
	const block = SRC.slice(SRC.indexOf(BLOCK_START), SRC.indexOf(BLOCK_END) + BLOCK_END.length);
	const blockScope = {
		require: serverRequire,
		db,
		logAudit: G.logAudit,
		notifyChange: (d) => notified.push(d),
		requireRole: G.requireRole,
		refuseCrossOrigin: G.refuseCrossOrigin,
		app: spy,
	};
	const made = new Function(...Object.keys(blockScope), `${block}\nreturn { cancelledLoadsSwitch };`)(...Object.values(blockScope));
	const lifted = liftList(SRC, HEAD, ["app", "db", "process", "require", "getJobTrackingCached", "rateconViewGate", "cancelledLoadsSwitch"]);
	const listScope = {
		app: spy,
		db,
		// The retired setting, set to on: the list must not follow it.
		process: { env: { CANCELLED_LOADS_PAGE_ENABLED: "true" } },
		require: libRequire,
		getJobTrackingCached,
		rateconViewGate: GATE,
		cancelledLoadsSwitch: made.cancelledLoadsSwitch,
	};
	new Function(...Object.keys(listScope), `"use strict";\n${lifted.text}`)(...Object.values(listScope));
	const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
	return { db, notified, routes, server, base: `http://127.0.0.1:${server.address().port}` };
}

async function httpCall(w, method, url, { user = null, headers = {}, body, raw } = {}) {
	const h = { ...headers };
	if (user) h["x-test-user"] = JSON.stringify(user);
	if (body !== undefined) h["content-type"] = "application/json";
	if (method !== "GET" && !Object.keys(h).some((k) => k.toLowerCase() === "x-requested-with")) h["X-Requested-With"] = "XMLHttpRequest";
	const sent = raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body);
	const resp = await fetch(`${w.base}${url}`, { method, headers: h, body: sent });
	const text = await resp.text();
	let json = null;
	try { json = JSON.parse(text); } catch { json = null; }
	return { status: resp.status, json };
}

let ON = null;
let OFF_WORLD = null;
let main = null;

(async () => {
	await section("§1  the role gate", async () => {
		ON = buildWorld();
		OFF_WORLD = buildWorld({ stored: NO_ROW });
		for (const [label, world] of [["switch on", ON], ["switch off", OFF_WORLD]]) {
			const before = { sheet: sheetCalls, sql: prepared.length, asked: world.switchReads.length };
			const anon = await call(world, null);
			eq([anon.status, anon.body && anon.body.error], [401, "Not authenticated"], `§1 ${label}: no session is 401`);
			for (const user of [DISPATCHER, DRIVER, INVESTOR]) {
				const r = await call(world, user);
				eq([r.status, r.body && r.body.error], [403, "Forbidden"], `§1 ${label}: a ${user.role} is 403`);
			}
			eq([sheetCalls, prepared.length, world.switchReads.length], [before.sheet, before.sql, before.asked],
				`§1 ${label}: neither the sheet, SQLite nor the switch is read for a refused caller`);
		}
		ok(ON.registered.length === 1 && OFF_WORLD.registered.length === 1, "§1 the route registers whether the switch is on or off");
	});

	await section("§2  the switch off", async () => {
		ok(SW !== null, `§2 lib/cancelled-loads-switch.js loads${SW_ERROR ? ` (it threw: ${SW_ERROR})` : ""}`);
		const offCase = async (world, label) => {
			const before = { sheet: sheetCalls, sql: prepared.length, asked: world.switchReads.length };
			const r = await call(world, SA);
			eq([r.status, r.body], [404, OFF], `§2 ${label}: a Super Admin gets 404 FEATURE_OFF`);
			eq([sheetCalls - before.sheet, prepared.length - before.sql], [0, 0], `§2 ${label}: ...before any sheet read or record query`);
			return world.switchReads.length - before.asked;
		};
		eq(await offCase(OFF_WORLD, "no row (the default)"), 1, "§2 ...the switch is asked on the request itself, once");
		await offCase(buildWorld({ stored: NO_ROW, env: { CANCELLED_LOADS_PAGE_ENABLED: "true" } }), "no row and CANCELLED_LOADS_PAGE_ENABLED=\"true\"");
		await offCase(buildWorld({ stored: JSON.stringify({ enabled: false }) }), "stored off");
		for (const [label, value] of [["text that isn't JSON", "{not json"], ["enabled as text", "{\"enabled\":\"true\"}"], ["enabled as 1", "{\"enabled\":1}"],
			["a bare true", "true"], ["a list", "[true]"], ["null", "null"], ["empty", ""]]) {
			await offCase(buildWorld({ stored: value }), `a stored value that doesn't read as on (${label})`);
		}
		await offCase(buildWorld({ stored: NO_TABLE }), "app_settings can't be read");
		const envOff = await call(buildWorld({ env: { CANCELLED_LOADS_PAGE_ENABLED: "false" } }), SA);
		eq(envOff.status, 200, "§2 the switch on and CANCELLED_LOADS_PAGE_ENABLED=\"false\": the list answers (the setting is not an emergency off)");
		ok(!/CANCELLED_LOADS_PAGE_ENABLED/.test(SRC), "§2 server.js no longer names CANCELLED_LOADS_PAGE_ENABLED");
	});

	await section("§3  which loads", async () => {
		main = await call(ON, SA);
		eq(main.status, 200, "§3 a Super Admin gets the list");
		eq(Object.keys(main.body || {}).sort(), ["count", "loads", "rateCon"], "§3 the answer is { loads, count, rateCon }");
		const loads = main.body.loads;
		eq([main.body.count, loads.length], [17, 17], "§3 17 cancelled loads, and count says so");
		const live = H.excludeDroppedLoads(JT.data, JT.headers, new Set());
		const dropped = JT.data.filter((r) => !live.includes(r)).map((r) => r._rowIndex).sort((a, b) => a - b);
		eq(loads.map((l) => l.rowIndex).sort((a, b) => a - b), dropped, "§3 exactly the rows excludeDroppedLoads() drops for status");
		const m = byId(loads);
		ok(m.has("LD-RTE-0002") && m.has("LD-RTE-0003"), "§3 \"canceled\" and \" CANCEL \" count");
		ok(!m.has("LD-RTE-0012"), "§3 a live load with an old cancel record is not listed");
		ok(!m.has("LD-RTE-0019"), "§3 a delivered load is not listed");
		eq(pick(m.get("#LD-RTE-0013"), ["rowIndex", "recordedBy"]), { rowIndex: 15, recordedBy: "none" }, "§3 a load whose bottom copy is cancelled is listed");
		eq(loads.filter((l) => l.alsoDeleted).map((l) => l.loadId), ["LD-RTE-0014"], "§3 \"also deleted\" comes from deleted_loads");
		ok(/Springfield, IL/.test(m.get("LD-RTE-0001").pickup) && /Gary, IN/.test(m.get("LD-RTE-0001").dropoff),
			"§3 the route's cities come from resolveCityState(): the geocoded pickup, the sheet's drop-off");
		ok(/Peoria, IL/.test(m.get("LD-RTE-0006").pickup), "§3 ...and the sheet's pickup when nothing is geocoded");
		eq(m.get("LD-RTE-0006").pickupAt, "10/18/2026 08:00", "§3 the pickup appointment cell, as stored");
	});

	await section("§4  which record", async () => {
		const m = byId(main.body.loads);
		const got = (id) => pick(m.get(id), WHO);
		eq(got("LD-RTE-0001"), { recordedBy: "cancel-button", cancelledAt: "2026-10-20T14:00:00Z", cancelledBy: "made-up-admin", cancelledByRole: "Super Admin", reason: "Broker called it off (made-up)" },
			"§4 a Cancel button cancel with its reason");
		eq(m.get("LD-RTE-0001").driver, "Made-up Driver A", "§4 the driver recorded with the cancel");
		eq(got("LD-RTE-0002"), { recordedBy: "cancel-button", cancelledAt: "2026-07-01T15:00:00Z", cancelledBy: "super_admin", cancelledByRole: "", reason: "" },
			"§4 a Cancel button cancel before reasons were kept: time and account, reason blank");
		eq(got("LD-RTE-0003"), { recordedBy: "status-override", cancelledAt: "2026-07-02T16:00:00Z", cancelledBy: "made-up-dispatcher", cancelledByRole: "Dispatcher", reason: "Shipper closed for the week (made-up)" },
			"§4 a status override: the reason from the audit text");
		eq(got("LD-RTE-0004"), { recordedBy: "driver-status", cancelledAt: "2026-07-03T17:00:00Z", cancelledBy: "made-up-dispatcher", cancelledByRole: "Dispatcher", reason: "" },
			"§4 a driver status screen cancel with its update_status row: the account, no reason");
		eq(got("LD-RTE-0005"), { recordedBy: "driver-status", cancelledAt: "2026-07-04T18:00:00Z", cancelledBy: "", cancelledByRole: "", reason: "" },
			"§4 a manual history row without its audit row: the account is blank");
		eq(got("LD-RTE-0006"), BLANK("none"), "§4 no events: \"none\" (an audit row on another entity is not read)");
		eq(got("LD-RTE-0007"), BLANK("changed-after"), "§4 re-dispatched after the cancel: \"changed-after\"");
		eq(got("LD-RTE-0008"), { recordedBy: "cancel-button", cancelledAt: "2026-09-03T13:14:15Z", cancelledBy: "made-up-admin", cancelledByRole: "Super Admin", reason: "Duplicate of another load (made-up)" },
			"§4 an audit-only cancel_load, keyed by \"#\" + ID, is still shown");
		eq(pick(m.get("LD-RTE-0009"), ["cancelledAt", "cancelledBy", "reason"]), { cancelledAt: "2026-09-04T10:00:00Z", cancelledBy: "made-up-admin-2", reason: "History reason 0009 (made-up)" },
			"§4 twins 59 s apart merge");
		eq(pick(m.get("LD-RTE-0010"), ["cancelledAt", "cancelledBy", "reason"]), { cancelledAt: "2026-09-05T10:01:01Z", cancelledBy: "made-up-admin-2", reason: "Audit reason 0010 (made-up)" },
			"§4 61 s apart they don't");
		eq(got("LD-RTE-0011"), BLANK("changed-after"), "§4 an unparseable audit row later than the cancel: not recorded");
	});

	await section("§5  times and Eastern days", async () => {
		const m = byId(main.body.loads);
		eq(pick(m.get("LD-RTE-0015"), ["cancelledAt", "cancelledDay"]), { cancelledAt: "2026-10-31T03:30:00Z", cancelledDay: "2026-10-30" }, "§5 2026-10-31T03:30:00Z is Oct 30 in the business zone");
		eq(m.get("LD-RTE-0016").cancelledDay, "2026-11-01", "§5 2026-11-01T05:30:00Z (EDT) is Nov 1");
		eq(m.get("LD-RTE-0017").cancelledDay, "2026-11-01", "§5 2026-11-01T06:30:00Z (EST) is Nov 1");
		eq(m.get("LD-RTE-0018").cancelledAt, "2026-10-29T18:05:00Z", "§5 history changed_at 2026-10-29 18:05:00 is 2026-10-29T18:05:00Z");
	});

	await section("§6  the shared login", async () => {
		const m = byId(main.body.loads);
		eq(pick(m.get("LD-RTE-0018"), ["cancelledBy", "cancelledBySharedLogin"]), { cancelledBy: "Super_Admin", cancelledBySharedLogin: true }, "§6 \" Super_Admin \" is the shared login");
		eq(m.get("LD-RTE-0002").cancelledBySharedLogin, true, "§6 super_admin is the shared login");
		eq(m.get("LD-RTE-0001").cancelledBySharedLogin, false, "§6 a named account is not");
	});

	await section("§7  Load IDs", async () => {
		const m = byId(main.body.loads);
		ok(m.has("#LD-RTE-0013") && m.has("LD-RTE-0001"), "§7 as a Super Admin, each Load ID is as stored (the real shownLoadId())");
		const calls = [];
		const withholding = buildWorld({
			shower: {
				shownLoadId: (who, raw, opts) => { calls.push({ who, raw, opts }); return "Load (contact withheld)"; },
				routeShownLoadIdIndex: (jt) => ({ madeUpIndexOf: jt === JT }),
			},
		});
		const r = await call(withholding, SA);
		ok(r.status === 200 && r.body.loads.filter((l) => l.hasLoadId).every((l) => l.loadId === "Load (contact withheld)"), "§7 with a withholding shower, every Load ID is its text");
		ok(!/ld-rte/i.test(JSON.stringify(r.body)), "§7 ...and no raw ID appears anywhere in the answer");
		ok(calls.length === 17 && calls.every((c) => c.who && c.who.session && c.who.session.user === SA && c.opts && c.opts.row && c.opts.index && c.opts.index.madeUpIndexOf === true),
			"§7 the shower is given the request, the row and the route's own index for every load");
		ok(ROUTE_TEXT.includes("shownLoadId(req, raw, { row, index })"), "§7 the source names every load as shownLoadId(req, ...)");
	});

	await section("§8  the rate con", async () => {
		const rc = async (raw, user) => { setGate(raw); const r = await call(ON, user); setGate(undefined); return r.body && r.body.rateCon; };
		eq(await rc(undefined, SA), { canView: true, note: "" }, "§8 the setting unset: every Super Admin may view");
		eq(await rc("9", SA_LISTED), { canView: true, note: "" }, "§8 a listed account may view");
		eq(await rc("9", SA), { canView: false, note: MESSAGES.viewRestricted }, "§8 another Super Admin: no, with the owner sentence");
		eq(await rc("9", SHARED), { canView: false, note: MESSAGES.viewRestricted }, "§8 the shared login: no");
		eq(await rc("made-up", SA_LISTED), { canView: false, note: MESSAGES.viewRestricted }, "§8 an invalid setting: nobody");
		eq(await rc("9", SA_NO_ID), { canView: false, note: MESSAGES.signInAgain }, "§8 a session without an account id: sign in again");
		eq(MESSAGES.viewRestricted, "Viewing rate cons is limited to the owner.", "§8 (the owner sentence)");
		ok(main.body.loads.every((l) => Object.keys(l).every((k) => !/url|path|drive(?!r)|file/i.test(k))), "§8 no row names a file, path or Drive id");
		ok(ROUTE_TEXT.includes("rateconViewGate.refusal(req.session.user)"), "§8 the route asks #570's gate object itself");
		ok(ROUTE_TEXT && !/\/uploads|ratecon\.pdf|drive_file|drive_url|file_name|documents/i.test(ROUTE_TEXT), "§8 the route names no file, upload or rate-con path");
	});

	await section("§9  view only", async () => {
		const lines = SRC.split("\n").filter((l) => /^app\.[a-z]+\(/.test(l) && l.includes("cancelled-loads"));
		eq(lines.map((l) => l.slice(0, l.indexOf(","))), [`app.get("${ROUTE_PATH}"`], "§9 server.js registers one route that names cancelled loads, a GET (the switch's routes are its lib's, §12)");
		ok(prepared.length > 0 && prepared.every((s) => /^\s*SELECT\b/i.test(s)), "§9 every statement the route ran is a SELECT, on a handle that refuses writes");
		ok(Object.isFrozen(JT) && Object.isFrozen(JT.data[0]), "§9 the cached sheet the route read was frozen, and it answered 200: nothing was written to it");
		ok(DENIED.every((n) => !new RegExp(`\\b${n}\\(`).test(ROUTE_TEXT)), "§9 no audit row, notice, status record, sheet write or cache reset");
	});

	await section("§10 failures", async () => {
		await quietly(async () => {
			sheetFail = true;
			const s = await call(ON, SA);
			sheetFail = false;
			eq([s.status, s.body && s.body.code, s.body && "loads" in s.body], [503, "SHEET_UNREADABLE", false], "§10 an unreadable sheet: 503 SHEET_UNREADABLE, no rows");
			ok(!/made-up sheet outage/.test(JSON.stringify(s.body)), "§10 ...without the error's text");
			for (const table of ["load_status_history", "audit_trail", "deleted_loads"]) {
				failSql = new RegExp(`FROM ${table}\\b`);
				const r = await call(ON, SA);
				failSql = null;
				eq([r.status, r.body && r.body.code, r.body && "loads" in r.body], [503, "RECORDS_UNREADABLE", false], `§10 ${table} unreadable: 503 RECORDS_UNREADABLE, never a page of "Not recorded"`);
			}
			const broken = buildWorld({ shower: { shownLoadId: () => { throw new Error("made-up failure"); }, routeShownLoadIdIndex: () => null } });
			const e = await call(broken, SA);
			eq([e.status, e.body], [500, { error: "The cancelled loads could not be listed." }], "§10 anything else: 500 with a fixed sentence");
		});
	});

	await section("§11 parameterized SQL, and a mutant", async () => {
		ok(ROUTE_TEXT.length > 0 && !/\b(SELECT|INSERT|UPDATE|DELETE|REPLACE)\b/.test(ROUTE_TEXT), "§11 the route holds no SQL of its own: its statements are recordQueries()'");
		const prepares = ROUTE_TEXT.match(/db\.prepare\([^)]*\)/g) || [];
		ok(prepares.length > 0 && prepares.every((p) => p === "db.prepare(s.sql)"), "§11 every statement is prepared from recordQueries()' text, its keys bound as parameters");
		const mutantHead = HEAD.replace('requireRole("Super Admin")', 'requireRole("Super Admin", "Dispatcher")');
		const mutant = buildWorld({ src: SRC.replace(HEAD, mutantHead), head: mutantHead });
		const r = await call(mutant, DISPATCHER);
		ok(r.status !== 403, `§11 a mutant that re-admits Dispatcher answers ${r.status}, so §1's 403 check catches it`);
	});

	await section("§12 the switch, as server.js wires it", async () => {
		const once = SRC.split(BLOCK_START).length === 2 && SRC.split(BLOCK_END).length === 2 && SRC.indexOf(BLOCK_END) > SRC.indexOf(BLOCK_START);
		if (!ok(once, "§12 server.js has one <cancelled-loads-switch-wiring> block")) return;
		const headAt = SRC.indexOf(`\n${HEAD}`);
		ok(SRC.indexOf(BLOCK_END) < headAt && headAt < SRC.indexOf('\napp.get("*", '), "§12 ...above the list it switches, and above the SPA catch-all");
		eq([SW && SW.SETTINGS_KEY, SW && SW.SETTINGS_PATH, SW && SW.NOTIFY_DOMAIN], [SETTINGS_KEY, SETTINGS_PATH, "dashboard"],
			"§12 the switch's app_settings key, its path, and the event open screens (the Active Loads link) follow");
		const w = await switchWorld();
		try {
			eq(w.routes, [`GET ${SETTINGS_PATH}`, `PUT ${SETTINGS_PATH}`, `GET ${ROUTE_PATH}`], "§12 the block mounts GET and PUT settings; the list is server.js's own GET");
			const row = () => w.db.prepare("SELECT value, updated_at, updated_by FROM app_settings WHERE key = ?").get(SETTINGS_KEY) || null;
			const audits = () => w.db.prepare("SELECT username, role, action, entity, entity_id, details FROM audit_trail ORDER BY id").all();

			const reads = [];
			for (const u of [SA, DISPATCHER, DRIVER, INVESTOR, null]) reads.push((await httpCall(w, "GET", SETTINGS_PATH, { user: u })).status);
			eq(reads, [200, 403, 403, 403, 401], "§12 GET settings: a Super Admin 200; Dispatcher, Driver and Investor 403; signed out 401");
			eq((await httpCall(w, "GET", SETTINGS_PATH, { user: SA })).json, { enabled: false, updatedAt: null, updatedBy: null }, "§12 ...off and never changed, until a Super Admin turns it on");
			const listBefore = await httpCall(w, "GET", ROUTE_PATH, { user: SA });
			eq([listBefore.status, listBefore.json], [404, OFF], "§12 no row, with CANCELLED_LOADS_PAGE_ENABLED=\"true\" in the environment: the list answers 404 FEATURE_OFF");

			const refused = [];
			for (const u of [DISPATCHER, DRIVER, INVESTOR, null]) refused.push((await httpCall(w, "PUT", SETTINGS_PATH, { user: u, body: { enabled: true } })).status);
			eq(refused, [403, 403, 403, 401], "§12 PUT settings: Dispatcher, Driver and Investor 403; signed out 401");
			const noXrw = await httpCall(w, "PUT", SETTINGS_PATH, { user: SA, body: { enabled: true }, headers: { "X-Requested-With": "" } });
			const cross = await httpCall(w, "PUT", SETTINGS_PATH, { user: SA, body: { enabled: true }, headers: { "sec-fetch-site": "cross-site" } });
			const sibling = await httpCall(w, "PUT", SETTINGS_PATH, { user: SA, body: { enabled: true }, headers: { "sec-fetch-site": "same-site" } });
			eq([noXrw.status, noXrw.json && noXrw.json.code, cross.status, cross.json && cross.json.code, sibling.status, sibling.json && sibling.json.code],
				[403, "CSRF_HEADER_REQUIRED", 403, "CROSS_SITE_REFUSED", 403, "CROSS_SITE_REFUSED"],
				"§12 ...a Super Admin without X-Requested-With, from another site, or from a sibling site: 403");
			const bad = [];
			for (const body of [{}, { enabled: "true" }, { enabled: 1 }, { enabled: null }, { enabled: true, extra: true }, { on: true }, [true]]) {
				const r = await httpCall(w, "PUT", SETTINGS_PATH, { user: SA, body });
				bad.push([r.status, r.json && r.json.code]);
			}
			const text = await httpCall(w, "PUT", SETTINGS_PATH, { user: SA, headers: { "content-type": "text/plain" }, raw: "enabled=true" });
			bad.push([text.status, text.json && text.json.code]);
			eq(bad, Array(8).fill([400, "INVALID_SETTINGS"]), "§12 ...anything but exactly { enabled: true | false } as JSON: 400 INVALID_SETTINGS");
			eq([row(), audits().length, w.notified.length], [null, 0, 0], "§12 ...and no refusal stored the switch, wrote an audit row or told open screens");

			const on = await httpCall(w, "PUT", SETTINGS_PATH, { user: SA, body: { enabled: true } });
			eq([on.status, on.json && on.json.enabled, on.json && on.json.updatedBy, on.json && on.json.changed], [200, true, "made-up-admin", true],
				"§12 a Super Admin turns it on: 200, naming the account");
			ok(on.json && typeof on.json.updatedAt === "string" && /Z$/.test(on.json.updatedAt) && Number.isFinite(Date.parse(on.json.updatedAt)), "§12 ...and when, as an ISO time");
			const stored = row();
			eq(stored && [JSON.parse(stored.value), stored.updated_by, stored.updated_at], [{ enabled: true }, "made-up-admin", on.json && on.json.updatedAt],
				"§12 ...stored in app_settings with updated_by and updated_at");
			eq(audits(), [{ username: "made-up-admin", role: "Super Admin", action: "cancelled_loads_page_settings", entity: "app_settings", entity_id: SETTINGS_KEY, details: "Cancelled loads list: off -> on" }],
				"§12 ...one audit row, written by server.js's logAudit");
			eq(w.notified, ["dashboard"], "§12 ...and open screens are told once (dashboard:changed)");
			const listOn = await httpCall(w, "GET", ROUTE_PATH, { user: SA });
			eq([listOn.status, listOn.json && listOn.json.count], [200, 17], "§12 then the list answers at once, with no restart");
			eq((await httpCall(w, "GET", ROUTE_PATH, { user: DISPATCHER })).status, 403, "§12 ...and still only for Super Admins");
			const readBack = (await httpCall(w, "GET", SETTINGS_PATH, { user: SA })).json;
			eq(readBack, { enabled: true, updatedAt: stored && stored.updated_at, updatedBy: "made-up-admin" }, "§12 GET settings: on, when and who");

			const again = await httpCall(w, "PUT", SETTINGS_PATH, { user: SA, body: { enabled: true } });
			eq([again.status, again.json && again.json.changed, audits().length, w.notified.length], [200, false, 1, 1], "§12 the same value again: 200, nothing written, no audit row, no notice");
			const off = await httpCall(w, "PUT", SETTINGS_PATH, { user: SA_LISTED, body: { enabled: false } });
			eq([off.status, off.json && off.json.enabled, off.json && off.json.updatedBy, off.json && off.json.changed], [200, false, "made-up-owner", true], "§12 another Super Admin turns it off");
			eq(audits().map((a) => [a.username, a.details]), [["made-up-admin", "Cancelled loads list: off -> on"], ["made-up-owner", "Cancelled loads list: on -> off"]],
				"§12 ...one audit row per change, each naming its account");
			eq(w.notified, ["dashboard", "dashboard"], "§12 ...and open screens are told again");
			const listOff = await httpCall(w, "GET", ROUTE_PATH, { user: SA });
			eq([listOff.status, listOff.json], [404, OFF], "§12 off again: the list answers 404 FEATURE_OFF");

			w.db.prepare("UPDATE app_settings SET value = ? WHERE key = ?").run("{not json", SETTINGS_KEY);
			const garbled = await httpCall(w, "GET", SETTINGS_PATH, { user: SA });
			eq([garbled.status, garbled.json && garbled.json.enabled, (await httpCall(w, "GET", ROUTE_PATH, { user: SA })).status], [200, false, 404],
				"§12 a stored value that doesn't parse reads as off, on the panel and for the list");
			w.db.exec("ALTER TABLE app_settings RENAME TO app_settings_gone");
			const unreadable = await quietly(() => httpCall(w, "GET", SETTINGS_PATH, { user: SA }));
			const putUnreadable = await quietly(() => httpCall(w, "PUT", SETTINGS_PATH, { user: SA, body: { enabled: true } }));
			const listUnreadable = await httpCall(w, "GET", ROUTE_PATH, { user: SA });
			eq([unreadable.status, unreadable.json && unreadable.json.code, putUnreadable.status, putUnreadable.json && putUnreadable.json.code, listUnreadable.status, audits().length, w.notified.length],
				[500, "SETTINGS_READ_FAILED", 500, "SETTINGS_READ_FAILED", 404, 2, 2],
				"§12 app_settings unreadable: GET and PUT settings answer 500 and change nothing, and the list stays off");
		} finally {
			w.server.closeAllConnections();
			await new Promise((resolve) => w.server.close(() => resolve()));
		}
	});

	await section("§13 the Data issues panel", async () => {
		const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
		const C = await import(pathToFileURL(path.join(ROOT, "client/src/lib/cancelledLoadsSwitch.js")).href);
		eq([C.SETTINGS_URL, C.CHANGED_EVENT], [SETTINGS_PATH, `${SW ? SW.NOTIFY_DOMAIN : "(no switch)"}:changed`], "§13 the panel asks the server's own path and hears the event the switch sends");
		eq([C.TITLE, C.BLURB, C.NEVER_CHANGED], ["Cancelled loads list", "Shows Super Admins every cancelled load with when, who and why. View only.", "Never changed (off)"], "§13 its words");
		eq(C.readSettings({ enabled: true, updatedAt: "2026-12-01T15:00:00.000Z", updatedBy: "made-up-admin", changed: true, extra: "made-up" }),
			{ enabled: true, updatedAt: "2026-12-01T15:00:00.000Z", updatedBy: "made-up-admin" }, "§13 the panel keeps only the switch, when and who");
		eq([C.readSettings(null), C.readSettings({ enabled: "true" }).enabled], [{ enabled: false, updatedAt: null, updatedBy: null }, false], "§13 ...and anything but enabled: true reads as off");
		eq([C.lastChangedText({ enabled: false, updatedAt: null, updatedBy: null }), C.lastChangedText(null)], ["Never changed (off)", "Never changed (off)"], "§13 never changed: \"Never changed (off)\"");
		eq(C.lastChangedText({ enabled: true, updatedAt: "2026-12-01T15:00:00.000Z", updatedBy: "made-up-admin" }, { label: (v) => `<${v}>`, when: (v) => `[${v}]` }),
			"Last changed by <made-up-admin> on [2026-12-01T15:00:00.000Z]", "§13 changed: \"Last changed by <account> on <date and time>\", in the page's own formats");
		const panel = read("client/src/components/shared/CancelledLoadsSwitchPanel.vue");
		ok(/api\.get\(SETTINGS_URL\)/.test(panel) && /api\.put\(SETTINGS_URL, \{ enabled: want \}\)/.test(panel),
			"§13 the panel reads with GET and sends exactly { enabled } with PUT, through useApi (which sends X-Requested-With)");
		ok(/useSocketRefresh\(CHANGED_EVENT, load\)/.test(panel), "§13 ...reads again when the server announces a change");
		ok(/label: actorLabel/.test(panel) && /fmtAppInstant\(/.test(panel), "§13 ...names the account as the shared-login rule does, and the time in the app zone");
		ok((panel.match(/err && err\.message/g) || []).length === 2, "§13 ...and a failed read or save shows the server's own words");
		const view = read("client/src/views/DataIssuesView.vue");
		ok(view.includes("import CancelledLoadsSwitchPanel from '../components/shared/CancelledLoadsSwitchPanel.vue'") && view.split("<CancelledLoadsSwitchPanel />").length === 2,
			"§13 Data issues imports the panel and renders it once");
		ok(/<section v-if="!focus" class="section">\s*<div class="section-title">\s*<div class="section-icon[^"]*">[^<]*<\/div>\s*Cancelled loads list\s*<\/div>\s*<CancelledLoadsSwitchPanel \/>/.test(view),
			"§13 ...in a section of its own, titled \"Cancelled loads list\"");
	});

	console.log(`\n${"=".repeat(64)}`);
	if (failures.length) {
		console.log(`FAILURES (${failures.length}):`);
		failures.forEach((f) => console.log(`  ✗ ${f}`));
		console.log(`\n${pass} passed, ${failures.length} failed`);
		process.exit(1);
	}
	console.log(`✓ ${pass} assertions passed`);
	process.exit(0);
})();
