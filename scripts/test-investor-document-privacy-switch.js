#!/usr/bin/env node
/**
 * The in-app switch "Investor document privacy" (lib/investor-document-privacy-switch.js), run as
 * server.js wires it: its wiring block over HTTP, with server.js's own requireRole,
 * refuseCrossOrigin and logAudit.
 *
 *   §1 reading it: Super Admin only; off with no row, a row that doesn't parse, or no table.
 *   §2 changing it: Super Admin only, with X-Requested-With, same origin, exactly { enabled: boolean };
 *      no refusal stores, audits or announces anything; a change is stored, audited once, announced.
 *   §3 the emergency off (INVESTOR_DOCUMENT_PRIVACY_OFF): forces off, never on, and keeps what is stored.
 *   §4 nothing else in the app reads the switch.
 *   §5 the "Investor privacy" panel on Investor Portals asks the server's path and hears its event.
 *
 * Made-up data and an in-memory database only.
 * Run: node scripts/test-investor-document-privacy-switch.js   # exits 1 on failure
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

const ROOT = path.join(__dirname, "..");
const SRC = serverSource();
const serverRequire = createRequire(path.join(ROOT, "server.js"));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const QUIET = { log() {}, info() {}, warn() {}, error() {} };

const PATHNAME = "/api/admin/investor-document-privacy/settings";
const KEY = "investorDocuments.privacy";
const ENV_OFF = "INVESTOR_DOCUMENT_PRIVACY_OFF";
const START = "// <investor-document-privacy-switch-wiring>";
const END = "// </investor-document-privacy-switch-wiring>";
const BLOCK = SRC.includes(START) && SRC.includes(END) ? SRC.slice(SRC.indexOf(START), SRC.indexOf(END)) : "";

const SA = { id: 1, username: "made-up-admin", role: "Super Admin" };
const OTHERS = [
	{ id: 2, username: "made-up-dispatcher", role: "Dispatcher" },
	{ id: 3, username: "made-up-driver", role: "Driver", driverName: "Mira Testline" },
	{ id: 4, username: "made-up-investor", role: "Investor", companyName: "Alder Test Haul LLC" },
	null,
];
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

// One app over the wiring block as written; without the block it has no route, so every case fails.
async function withWorld(env, fn) {
	const db = new Database(":memory:");
	db.exec(createSql("app_settings"));
	db.exec(createSql("audit_trail"));
	const provided = ["db", "console", "process", "require"];
	const lift = closure(SRC, { roots: ["requireRole", "refuseCrossOrigin", "logAudit"], provided, denied: ["app", "server", "io", "REPLICA"] });
	const guards = new Function(...provided, `${lift.text}\nreturn { requireRole, refuseCrossOrigin, logAudit };`)(db, QUIET, { env: {} }, serverRequire);
	const notified = [];
	const app = express();
	app.use(express.json());
	app.use((req, res, next) => {
		const u = req.headers["x-test-user"];
		req.session = u ? { user: JSON.parse(u) } : {};
		next();
	});
	const scope = { app, db, require: serverRequire, process: { env }, console: QUIET, notifyChange: (d) => notified.push(d), ...guards };
	const sw = new Function(...Object.keys(scope), `${BLOCK}\nreturn typeof investorDocumentPrivacy === "undefined" ? null : investorDocumentPrivacy;`)(...Object.values(scope));
	const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
	const call = async (method, user, body, headers = {}) => {
		const h = { "X-Requested-With": "XMLHttpRequest", "content-type": "application/json", ...headers };
		if (user) h["x-test-user"] = JSON.stringify(user);
		const r = await fetch(`http://127.0.0.1:${server.address().port}${PATHNAME}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
		return { status: r.status, json: await r.json().catch(() => null) };
	};
	const w = {
		db, notified, call,
		isOn: () => (sw ? sw.isOn() : "(no switch)"),
		store: (value) => db.prepare("INSERT OR REPLACE INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, '', '')").run(KEY, value),
		stored: () => (db.prepare("SELECT value FROM app_settings WHERE key = ?").get(KEY) || {}).value || null,
		audits: () => db.prepare("SELECT username, role, action, entity, entity_id, details FROM audit_trail ORDER BY id").all(),
	};
	try {
		await fn(w);
	} finally {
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
		eq((await w.call("GET", SA)).json, NEVER, "§1 off by default, never changed");
		eq(w.isOn(), false, "§1 ...and isOn() is off");
		for (const value of ["{not json", "null", '{"enabled":"true"}', '{"enabled":1}', "true"]) {
			w.store(value);
			const r = await w.call("GET", SA);
			eq([r.status, r.json && r.json.enabled, w.isOn()], [200, false, false], `§1 a stored ${value} reads as off`);
		}
		w.store('{"enabled":true}');
		eq(w.isOn(), true, "§1 only a stored enabled: true is on");
		w.db.exec("ALTER TABLE app_settings RENAME TO app_settings_gone");
		const get = await w.call("GET", SA);
		const put = await w.call("PUT", SA, { enabled: true });
		eq([w.isOn(), get.status, get.json && get.json.code, put.status, put.json && put.json.code, w.audits().length],
			[false, 500, "SETTINGS_READ_FAILED", 500, "SETTINGS_READ_FAILED", 0], "§1 a setting that can't be read is off; GET and PUT say so and change nothing");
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
		ok(on.json && Number.isFinite(Date.parse(on.json.updatedAt)), "§2 ...and when");
		eq(w.audits(), [{ username: SA.username, role: SA.role, action: "investor_document_privacy_settings", entity: "app_settings", entity_id: KEY, details: "Investor document privacy: off -> on" }],
			"§2 ...one audit row");
		eq([w.notified, w.isOn()], [["investors"], true], "§2 ...open screens told once, and isOn() follows at once");
		const again = await w.call("PUT", SA, { enabled: true });
		eq([again.status, again.json && again.json.changed, w.audits().length, w.notified.length], [200, false, 1, 1], "§2 the same value again: no change, no audit row, no notice");
		const off = await w.call("PUT", SA, { enabled: false });
		eq([off.json && off.json.enabled, w.isOn(), w.audits().map((a) => a.details)], [false, false, ["Investor document privacy: off -> on", "Investor document privacy: on -> off"]],
			"§2 turned off again: off at once, with its own audit row");
	}));

	await section("§3 the emergency off", async () => {
		for (const value of ["true", "1", "yes", "on", " TRUE "]) {
			await withWorld({ [ENV_OFF]: value }, async (w) => {
				eq((await w.call("GET", SA)).json, { ...NEVER, envOff: true }, `§3 ${ENV_OFF}="${value}": the answer says so`);
				const put = await w.call("PUT", SA, { enabled: true });
				eq([put.status, put.json && put.json.envOff, w.stored(), w.isOn()], [200, true, '{"enabled":true}', false], `§3 ..."${value}": off even with the in-app switch stored on`);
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

	await section("§4 server.js", async () => {
		eq([SRC.split(START).length, SRC.split(END).length], [2, 2], "§4 one wiring block");
		ok(BLOCK && SRC.indexOf(END) < SRC.indexOf('\napp.get("*", '), "§4 ...above the SPA catch-all");
		const outside = BLOCK ? SRC.replace(BLOCK, "") : "investorDocumentPrivacy (no block)";
		eq((outside.match(/investorDocumentPrivacy|INVESTOR_DOCUMENT_PRIVACY|investorDocuments\.privacy/g) || []).length, 0, "§4 nothing outside the block reads the switch");
	});

	await section("§5 the panel", async () => {
		const SW = require(path.join(ROOT, "lib", "investor-document-privacy-switch.js"));
		const C = await import(pathToFileURL(path.join(ROOT, "client/src/lib/investorPrivacy.js")).href);
		eq([C.SETTINGS_URL, C.CHANGED_EVENT], [PATHNAME, `${SW.NOTIFY_DOMAIN}:changed`], "§5 the panel asks the server's path and hears its event");
		eq([C.readSettings(null), C.readSettings({ enabled: "true", envOff: "true" })], [NEVER, NEVER], "§5 anything but true reads as off, and as no emergency off");
		eq(C.readSettings({ enabled: true, envOff: true, updatedAt: "2026-12-01T15:00:00.000Z", updatedBy: "made-up-admin", changed: true }),
			{ enabled: true, updatedAt: "2026-12-01T15:00:00.000Z", updatedBy: "made-up-admin", envOff: true }, "§5 it keeps the switch, who, when and the emergency off");
		ok(C.ENV_OFF_NOTE.includes(ENV_OFF), "§5 the emergency-off note names the setting");
		const panel = read("client/src/components/investors/InvestorPrivacyPanel.vue");
		ok(panel.includes("api.put(SETTINGS_URL, { enabled: want })") && panel.includes("useSocketRefresh(CHANGED_EVENT, load)") && /v-if="state\.envOff"/.test(panel),
			"§5 the panel sends exactly { enabled }, follows a change and shows the emergency off");
		eq(read("client/src/views/InvestorPortalsView.vue").split("<InvestorPrivacyPanel />").length, 2, "§5 Investor Portals shows it once");
		ok(/path: '\/investor-portals',[^}]*roles: \['Super Admin'\]/.test(read("client/src/router/index.js")), "§5 ...a Super Admin page");
	});

	console.log(`\n${"=".repeat(64)}`);
	if (failures.length) {
		console.log(`FAILURES (${failures.length}):`);
		failures.forEach((f) => console.log(`  ✗ ${f}`));
		console.log(`\n${pass} passed, ${failures.length} failed`);
		process.exit(1);
	}
	console.log(`✓ ${pass} assertions passed`);
})();
