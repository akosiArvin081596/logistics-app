#!/usr/bin/env node
/**
 * The in-app switch "Investors can't change trucks or legal files" (lib/investor-read-only-switch.js), run as server.js
 * wires it: its wiring block over HTTP, with server.js's own requireRole, refuseCrossOrigin and logAudit.
 *
 *   §1 reading it: Super Admin only; off with no row; a damaged row or no table is "can't tell".
 *   §2 changing it: Super Admin only, with X-Requested-With, same origin, exactly { enabled: boolean };
 *      no refusal stores, audits or announces anything; a change is stored, audited once, announced.
 *   §3 the emergency off (INVESTOR_READ_ONLY_OFF): forces off, never on, and keeps what is stored.
 *   §4 the gate: on, an Investor's write is 403 INVESTOR_READ_ONLY; can't tell, a retryable 503; off,
 *      and for every other role, it does nothing. The first privacy switch never affects it.
 *   §5 server.js: the gate opens three routes and no others; GET /api/trucks tells an Investor.
 *   §6 the "Investor privacy" panel and the Trucks page.
 * The three routes themselves: test-truck-cost-amounts.js §4b, test-legal-documents-ownership.js §1b/§3b.
 *
 * Made-up data and in-memory databases only.
 * Run: node scripts/test-investor-read-only-switch.js   # exits 1 on failure
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { createRequire } = require("module");
const { pathToFileURL } = require("url");
const express = require("express");
const Database = require("better-sqlite3");
const { serverSource } = require("./lib/server-source");
const { closure } = require("./lib/server-lift");
const availability = require("./lib/availability-world");

const ROOT = path.join(__dirname, "..");
const SRC = serverSource();
const serverRequire = createRequire(path.join(ROOT, "server.js"));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const QUIET = { log() {}, info() {}, warn() {}, error() {} };

const PATHNAME = "/api/admin/investor-read-only/settings";
const KEY = "investors.readOnly";
const OTHER_KEY = "investorDocuments.privacy.v2";
const ENV_OFF = "INVESTOR_READ_ONLY_OFF";
const START = "// <investor-read-only-switch-wiring>";
const END = "// </investor-read-only-switch-wiring>";
const BLOCK = SRC.includes(START) && SRC.includes(END) ? SRC.slice(SRC.indexOf(START), SRC.indexOf(END)) : "";

const SA = { id: 1, username: "made-up-admin", role: "Super Admin" };
const DISPATCHER = { id: 2, username: "made-up-dispatcher", role: "Dispatcher" };
const DRIVER = { id: 3, username: "made-up-driver", role: "Driver", driverName: "Mira Testline" };
const INVESTOR = { id: 4, username: "made-up-investor", role: "Investor", companyName: "Alder Test Haul LLC" };
const OTHERS = [DISPATCHER, DRIVER, INVESTOR, null];
const NEVER = { enabled: false, updatedAt: null, updatedBy: null, envOff: false };

let pass = 0;
const failures = [];
function eq(actual, expected, label) {
	const a = JSON.stringify(actual), e = JSON.stringify(expected);
	if (a === e) { pass++; return; }
	failures.push(`${label}\n      expected ${e}\n      actual   ${a}`);
}
function ok(cond, label) { eq(Boolean(cond), true, label); }
async function section(title, fn) {
	console.log(`\n${title}`);
	try {
		await fn();
	} catch (err) {
		failures.push(`${title}\n      threw: ${String(err && err.message).split("\n")[0]}`);
	}
}

function createSql(name) {
	const at = SRC.indexOf(`CREATE TABLE IF NOT EXISTS ${name} (`);
	return SRC.slice(at, SRC.indexOf("`", at));
}

// One app over the wiring block as written, plus /gated: a route that only runs the gate and "writes".
async function withWorld(env, fn) {
	const db = new Database(":memory:");
	db.exec(createSql("app_settings"));
	db.exec(createSql("audit_trail"));
	const provided = ["db", "console", "process", "require"];
	const lift = closure(SRC, { roots: ["requireRole", "refuseCrossOrigin", "logAudit"], provided, denied: ["app", "server", "io", "REPLICA"] });
	const guards = new Function(...provided, `${lift.text}\nreturn { requireRole, refuseCrossOrigin, logAudit };`)(db, QUIET, { env: {} }, serverRequire);
	const notified = [];
	const logged = [];
	const app = express();
	app.use(express.json());
	app.use((req, res, next) => {
		const u = req.headers["x-test-user"];
		req.session = u ? { user: JSON.parse(u) } : {};
		next();
	});
	const scope = { app, db, require: serverRequire, process: { env }, console: QUIET, notifyChange: (d) => notified.push(d), ...guards };
	const realError = console.error; // the module logs to the process console
	const sw = new Function(...Object.keys(scope), `${BLOCK}\nreturn typeof investorReadOnly === "undefined" ? null : investorReadOnly;`)(...Object.values(scope));
	let writes = 0;
	app.post("/gated", guards.requireRole("Super Admin", "Dispatcher", "Driver", "Investor"), (req, res) => {
		if (sw && sw.refuseWrite(req, res)) return;
		writes++;
		res.json({ wrote: true });
	});
	const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
	const call = async (method, user, body, headers = {}, url = PATHNAME) => {
		const h = { "X-Requested-With": "XMLHttpRequest", "content-type": "application/json", ...headers };
		if (user) h["x-test-user"] = JSON.stringify(user);
		const r = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
		return { status: r.status, retryAfter: r.headers.get("retry-after"), json: await r.json().catch(() => null) };
	};
	const w = {
		db, notified, logged, call,
		gated: (user) => call("POST", user, {}, {}, "/gated"),
		writes: () => writes,
		isOn: () => (sw ? sw.isOn() : "(no switch)"),
		viewOnly: (user) => (sw ? sw.viewOnly(user) : "(no switch)"),
		store: (value, key = KEY) => db.prepare("INSERT OR REPLACE INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, '', '')").run(key, value),
		stored: (key = KEY) => (db.prepare("SELECT value FROM app_settings WHERE key = ?").get(key) || {}).value || null,
		audits: () => db.prepare("SELECT username, role, action, entity, entity_id, details FROM audit_trail ORDER BY id").all(),
	};
	try {
		console.error = (...a) => logged.push(a.join(" "));
		await fn(w);
	} finally {
		console.error = realError;
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		db.close();
	}
}

(async () => {
	await section("§1 reading the switch", () => withWorld({}, async (w) => {
		const statuses = [];
		for (const u of [SA, ...OTHERS]) statuses.push((await w.call("GET", u)).status);
		eq(statuses, [200, 403, 403, 403, 401], "§1 GET: a Super Admin 200; Dispatcher, Driver and Investor 403; signed out 401");
		eq([(await w.call("GET", SA)).json, w.isOn()], [NEVER, false], "§1 off by default, never changed");
		w.store('{"enabled":true}');
		eq([w.isOn(), (await w.call("GET", SA)).json.enabled], [true, true], "§1 a stored enabled: true is on");
		w.store('{"enabled":false}');
		eq([w.isOn(), w.logged], [false, []], "§1 a stored enabled: false is off");
		for (const value of ["{not json", "null", '{"enabled":"true"}', '{"enabled":1}', "true"]) {
			w.store(value);
			const r = await w.call("GET", SA);
			eq([r.status, r.json && r.json.enabled, w.isOn()], [200, null, null], `§1 a damaged row, ${value}: neither on nor off`);
		}
		eq([w.logged.length, /^\[investor-read-only\] /.test(w.logged[0] || "")], [1, true], "§1 ...one log line for all of them");
		const repaired = await w.call("PUT", SA, { enabled: false });
		eq([repaired.json && repaired.json.changed, w.stored(), w.isOn(), w.audits().length], [true, '{"enabled":false}', false, 1], "§1 saving off over a damaged row stores it, audited");
		w.db.exec("ALTER TABLE app_settings RENAME TO app_settings_gone");
		const get = await w.call("GET", SA);
		const put = await w.call("PUT", SA, { enabled: true });
		eq([w.isOn(), get.status, get.json && get.json.code, put.status, put.json && put.json.code, w.audits().length],
			[null, 500, "SETTINGS_READ_FAILED", 500, "SETTINGS_READ_FAILED", 1], "§1 with no table isOn() can't tell; GET and PUT say so and change nothing");
	}));

	await section("§2 changing the switch", () => withWorld({}, async (w) => {
		const refused = [];
		for (const u of OTHERS) refused.push((await w.call("PUT", u, { enabled: true })).status);
		eq(refused, [403, 403, 403, 401], "§2 PUT: Dispatcher, Driver and Investor 403; signed out 401");
		const noHeader = await w.call("PUT", SA, { enabled: true }, { "X-Requested-With": "" });
		eq([noHeader.status, noHeader.json && noHeader.json.code], [403, "CSRF_HEADER_REQUIRED"], "§2 without X-Requested-With: 403");
		const cross = await w.call("PUT", SA, { enabled: true }, { "sec-fetch-site": "cross-site" });
		eq([cross.status, cross.json && cross.json.code], [403, "CROSS_SITE_REFUSED"], "§2 from another site: 403");
		for (const body of [{}, { enabled: "true" }, { enabled: null }, { enabled: true, extra: 1 }, [true]]) {
			const r = await w.call("PUT", SA, body);
			eq([r.status, r.json && r.json.code], [400, "INVALID_SETTINGS"], `§2 ${JSON.stringify(body)}: 400`);
		}
		eq([w.stored(), w.audits(), w.notified, w.isOn()], [null, [], [], false], "§2 no refusal stored, audited or announced anything");

		const on = await w.call("PUT", SA, { enabled: true });
		eq([on.status, on.json && on.json.enabled, on.json && on.json.changed, on.json && on.json.updatedBy], [200, true, true, SA.username], "§2 a Super Admin turns it on: 200, naming the account");
		eq(w.audits(), [{ username: SA.username, role: SA.role, action: "investor_read_only_settings", entity: "app_settings", entity_id: KEY, details: "Investors can't change trucks or legal files: off -> on" }], "§2 ...one audit row");
		eq([w.notified, w.isOn(), w.stored(OTHER_KEY)], [["investors"], true, null], "§2 ...told once, on at once, and the first switch's row is untouched");
		const again = await w.call("PUT", SA, { enabled: true });
		eq([again.status, again.json && again.json.changed, w.audits().length, w.notified.length], [200, false, 1, 1], "§2 the same value again: no change, no audit row, no notice");
		const off = await w.call("PUT", SA, { enabled: false });
		eq([off.json && off.json.enabled, w.isOn(), w.audits().map((a) => a.details)], [false, false, ["Investors can't change trucks or legal files: off -> on", "Investors can't change trucks or legal files: on -> off"]], "§2 turned off again, with its own audit row");
	}));

	await section("§3 the emergency off", async () => {
		for (const value of ["true", "1", "yes", "on", " TRUE "]) {
			await withWorld({ [ENV_OFF]: value }, async (w) => {
				w.store("{not json");
				eq([w.isOn(), w.logged, (await w.gated(INVESTOR)).status], [false, [], 200], `§3 "${value}": off without reading the stored row`);
				const put = await w.call("PUT", SA, { enabled: true });
				eq([put.status, put.json && put.json.envOff, w.stored(), w.isOn(), (await w.gated(INVESTOR)).status, w.viewOnly(INVESTOR)],
					[200, true, '{"enabled":true}', false, 200, false], `§3 ..."${value}": off even with the in-app switch stored on`);
			});
		}
		for (const value of [undefined, "", "false", "0", "no", "off", "maybe"]) {
			await withWorld(value === undefined ? {} : { [ENV_OFF]: value }, async (w) => {
				eq([w.isOn(), (await w.call("GET", SA)).json], [false, NEVER], `§3 ${ENV_OFF}=${JSON.stringify(value)}: never turns it on`);
				w.store('{"enabled":true}');
				eq(w.isOn(), true, `§3 ...${JSON.stringify(value)}: the in-app switch decides`);
			});
		}
	});

	await section("§4 the gate", () => withWorld({}, async (w) => {
		const everyone = async () => { const out = []; for (const u of [SA, DISPATCHER, DRIVER, INVESTOR]) out.push((await w.gated(u)).status); return out; };
		eq([await everyone(), w.writes(), w.viewOnly(INVESTOR)], [[200, 200, 200, 200], 4, false], "§4 off: every role goes on to the route");
		w.store('{"enabled":true}', OTHER_KEY);
		eq([await everyone(), w.viewOnly(INVESTOR)], [[200, 200, 200, 200], false], "§4 the first switch on, this one off: still nothing refused");
		w.store('{"enabled":false}', OTHER_KEY);
		w.store('{"enabled":true}');
		eq([await everyone(), w.writes()], [[200, 200, 200, 403], 11], "§4 on, with the first switch off: an Investor is refused before the write; every other role goes on");
		const refused = await w.gated(INVESTOR);
		eq([refused.json && refused.json.code, /view-only/i.test((refused.json || {}).error || "")], ["INVESTOR_READ_ONLY", true], "§4 ...403 INVESTOR_READ_ONLY, in words");
		eq([SA, DISPATCHER, DRIVER, INVESTOR, null].map(w.viewOnly), [false, false, false, true, false], "§4 ...and only an Investor is told the account is view-only");
		for (const [label, spoil] of [["a damaged row", () => w.store("{not json")], ["no table", () => w.db.exec("ALTER TABLE app_settings RENAME TO app_settings_gone")]]) {
			spoil();
			const before = w.writes();
			const r = await w.gated(INVESTOR);
			eq([r.status, r.retryAfter, r.json && r.json.code, r.json && r.json.retryable, w.writes() - before, w.viewOnly(INVESTOR)],
				[503, "5", "INVESTOR_READ_ONLY_UNVERIFIED", true, 0, true], `§4 ${label}: a retryable 503 for an Investor, nothing written, no controls offered`);
			eq((await everyone()).slice(0, 3), [200, 200, 200], `§4 ...${label}: every other role goes on, unasked`);
		}
	}));

	await section("§5 server.js", async () => {
		eq([SRC.split(START).length, SRC.split(END).length], [2, 2], "§5 one wiring block");
		ok(BLOCK && SRC.indexOf(END) < SRC.indexOf('\napp.get("*", '), "§5 ...above the SPA catch-all");
		ok(BLOCK && !/investorDocumentPrivacy|INVESTOR_DOCUMENT_PRIVACY|investorDocuments/.test(BLOCK.replace(/\/\/[^\n]*/g, "")), "§5 ...that never names the first switch");
		const code = (BLOCK ? SRC.replace(BLOCK, "") : SRC).replace(/^\s*\/\/.*$/gm, "");
		for (const head of [
			'app.post("/api/trucks", requireRole("Super Admin", "Dispatcher", "Investor"), async (req, res) => {',
			'app.post("/api/legal-documents/upload", requireRole("Super Admin", "Investor"), async (req, res) => {',
			'app.delete("/api/legal-documents/:id", requireRole("Super Admin", "Investor"), (req, res) => {',
		]) {
			const at = code.indexOf(`\n${head}`);
			ok(at > 0 && code.slice(at + 1 + head.length).trimStart().startsWith("if (investorReadOnly.refuseWrite(req, res)) return;"), `§5 the gate is the first statement of ${head.slice(4, 44)}`);
		}
		eq([(code.match(/investorReadOnly\.refuseWrite\(/g) || []).length, (code.match(/\binvestorReadOnly\b/g) || []).length], [3, 4], "§5 three gated routes and one reader for the screens, no more");

		const world = await availability.startWorld({ routes: ["trucks"] });
		try {
			const { sa, disp, inv } = availability.USERS;
			const keys = async (user, q = "") => { const r = await world.call("GET", `/api/trucks${q}`, { user }); return [r.status, Object.keys(r.body || {}), (r.body || {}).readOnly]; };
			const OFF = [200, ["trucks", "dailyRateRule"], undefined];
			const store = (value) => world.db.prepare("INSERT OR REPLACE INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, '', '')").run(KEY, value);
			for (const u of [sa, disp, inv]) eq(await keys(u), OFF, `§5 GET /api/trucks, off, ${u.role}: the same keys as before`);
			store('{"enabled":true}');
			eq(await keys(inv), [200, ["trucks", "dailyRateRule", "readOnly"], true], "§5 GET /api/trucks, on: an Investor's answer says readOnly");
			for (const [u, q] of [[sa, ""], [disp, ""], [sa, "?as_user_id=5"]]) eq(await keys(u, q), OFF, `§5 ...and not ${u.role}'s${q ? ", previewing" : ""}`);
			store("{not json");
			eq((await keys(inv))[2], true, "§5 ...can't tell: readOnly, as the writes are refused");
		} finally {
			await availability.closeAll();
		}
	});

	await section("§6 the panel and the Trucks page", async () => {
		const SW = require(path.join(ROOT, "lib", "investor-read-only-switch.js"));
		const C = await import(pathToFileURL(path.join(ROOT, "client/src/lib/investorPrivacy.js")).href);
		eq((C.SWITCHES || []).map((s) => s.url), [C.SETTINGS_URL, PATHNAME], "§6 the panel holds two switches, the document one first");
		const mine = (C.SWITCHES || [])[1] || {};
		eq([mine.title, SW.SETTINGS_KEY, SW.SETTINGS_PATH, `${SW.NOTIFY_DOMAIN}:changed`], ["Investors can't change trucks or legal files", KEY, PATHNAME, C.CHANGED_EVENT], "§6 ...this one asks the server's path and hears its event");
		ok(/can't add a truck or upload or delete a legal document/i.test(mine.blurb) && /Arvin approves/.test(mine.blurb), "§6 ...says what turning it on does, and that Arvin approves it");
		ok(String(mine.envOffNote).includes(ENV_OFF) && /can't add a truck/i.test(mine.damagedEffect), "§6 ...its emergency-off note names the setting, and its damaged note the effect");
		eq([C.savedText?.("X", { enabled: true }), C.savedText?.("X", { enabled: false }), C.savedText?.("X", { enabled: true, envOff: true })],
			['"X" is on.', '"X" is off.', '"X" is saved as on, but the server keeps it off.'], "§6 the confirmation never says on while the server keeps it off");
		const table = read("client/src/components/trucks/TruckTable.vue");
		ok(/<LegalDocumentPortal [^>]*:read-only="readOnly"/.test(table) && /readOnly: \{ type: Boolean, default: false \}/.test(table), "§6 the Trucks page's truck dialog passes readOnly to its legal documents");
		ok(/<TruckTable[^>]*:read-only="store\.readOnly"/.test(read("client/src/views/TrucksView.vue")) && /this\.readOnly = data\.readOnly === true/.test(read("client/src/stores/trucks.js")), "§6 ...from GET /api/trucks");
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
