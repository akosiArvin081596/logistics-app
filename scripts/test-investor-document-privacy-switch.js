#!/usr/bin/env node
/**
 * The in-app switch "Investor document privacy" (lib/investor-document-privacy-switch.js), run as
 * server.js wires it: its wiring block over HTTP, with server.js's own requireRole,
 * refuseCrossOrigin and logAudit.
 *
 *   §1 reading it: Super Admin only; off with no row; a damaged row or no table is "can't tell"
 *      (isOn() is null), logged at most once a minute; a value stored under the first key is not read.
 *   §2 changing it: Super Admin only, with X-Requested-With, same origin, exactly { enabled: boolean };
 *      no refusal stores, audits or announces anything; a change is stored, audited once, announced.
 *   §3 the emergency off (INVESTOR_DOCUMENT_PRIVACY_OFF): forces off, never on, and keeps what is stored.
 *   §4 its only readers: the investor's load documents (investorDocumentScope), the legal files
 *      (guardLegalDocument) and the truck list (GET /api/trucks).
 *   §5 the "Investor privacy" panel on Investor Portals asks the server's path and hears its event.
 *   §6 GET /api/trucks: on, or can't tell, an Investor's list and a Super Admin's preview of one have
 *      no Notes key and nothing else changes; staff lists, and every list while it is off, keep it.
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
const { closure, indexDeclarations } = require("./lib/server-lift");
const availability = require("./lib/availability-world");

const ROOT = path.join(__dirname, "..");
const SRC = serverSource();
const serverRequire = createRequire(path.join(ROOT, "server.js"));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const QUIET = { log() {}, info() {}, warn() {}, error() {} };

const PATHNAME = "/api/admin/investor-document-privacy/settings";
const KEY = "investorDocuments.privacy.v2";
const FIRST_KEY = "investorDocuments.privacy";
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
	const sw = new Function(...Object.keys(scope), `${BLOCK}\nreturn typeof investorDocumentPrivacy === "undefined" ? null : investorDocumentPrivacy;`)(...Object.values(scope));
	const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
	const call = async (method, user, body, headers = {}) => {
		const h = { "X-Requested-With": "XMLHttpRequest", "content-type": "application/json", ...headers };
		if (user) h["x-test-user"] = JSON.stringify(user);
		const r = await fetch(`http://127.0.0.1:${server.address().port}${PATHNAME}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
		return { status: r.status, json: await r.json().catch(() => null) };
	};
	const w = {
		db, notified, logged, call,
		isOn: () => (sw ? sw.isOn() : "(no switch)"),
		store: (value, key = KEY) => db.prepare("INSERT OR REPLACE INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, '', '')").run(key, value),
		stored: () => (db.prepare("SELECT value FROM app_settings WHERE key = ?").get(KEY) || {}).value || null,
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
		eq((await w.call("GET", SA)).json, NEVER, "§1 off by default, never changed");
		eq(w.isOn(), false, "§1 ...and isOn() is off");
		w.store('{"enabled":true}', FIRST_KEY);
		eq([(await w.call("GET", SA)).json, w.isOn(), w.logged], [NEVER, false, []], "§1 an on stored under the first key reads as off, never changed");
		w.store('{"enabled":true}');
		eq([w.isOn(), (await w.call("GET", SA)).json.enabled], [true, true], "§1 a stored enabled: true is on");
		w.store('{"enabled":false}');
		eq([w.isOn(), w.logged], [false, []], "§1 a stored enabled: false is off");
		for (const value of ["{not json", "null", '{"enabled":"true"}', '{"enabled":1}', "true"]) {
			w.store(value);
			const r = await w.call("GET", SA);
			eq([r.status, r.json && r.json.enabled, w.isOn()], [200, null, null], `§1 a damaged row, ${value}: the answer is neither on nor off, and isOn() can't tell`);
		}
		eq([w.logged.length, /^\[investor-document-privacy\] /.test(w.logged[0] || "")], [1, true], "§1 ...one log line for all of them");
		eq(w.audits(), [], "§1 ...and reading it repairs nothing by itself");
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
				w.store("{not json");
				eq([w.isOn(), w.logged], [false, []], `§3 ..."${value}": off without reading the stored row`);
				w.db.exec("DELETE FROM app_settings");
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
		const body = (name) => (indexDeclarations(SRC).decls.get(name) || { text: "" }).text;
		const reads = (text) => (text.replace(/\/\/[^\n]*/g, "").match(/investorDocumentPrivacy|INVESTOR_DOCUMENT_PRIVACY|investorDocuments\.privacy/g) || []).length;
		const truckListAt = SRC.indexOf('\napp.get("/api/trucks", ');
		const truckList = SRC.slice(truckListAt, SRC.indexOf("\n});\n", truckListAt));
		eq([reads(outside), reads(body("investorDocumentScope")), reads(body("guardLegalDocument")), reads(truckList)], [3, 1, 1, 1],
			"§4 outside the block three places read the switch: investorDocumentScope(), guardLegalDocument() and GET /api/trucks");
		eq((outside.replace(/\/\/[^\n]*/g, "").match(/\binvestorDocumentScope\(/g) || []).length, 3, "§4 ...asked by the documents list and the root-file guard only");
		ok(BLOCK && !/nothing reads it/i.test(BLOCK), "§4 ...and the wiring comment says so");
	});

	await section("§5 the panel", async () => {
		const SW = require(path.join(ROOT, "lib", "investor-document-privacy-switch.js"));
		const C = await import(pathToFileURL(path.join(ROOT, "client/src/lib/investorPrivacy.js")).href);
		eq([C.SETTINGS_URL, C.CHANGED_EVENT], [PATHNAME, `${SW.NOTIFY_DOMAIN}:changed`], "§5 the panel asks the server's path and hears its event");
		const FINE = { ...NEVER, damaged: false };
		eq([C.readSettings(null), C.readSettings({ enabled: "true", envOff: "true" })], [FINE, FINE], "§5 anything but true reads as off, and as no emergency off");
		eq(C.readSettings({ ...NEVER, enabled: null }), { ...NEVER, damaged: true }, "§5 neither on nor off reads as damaged");
		eq([{ enabled: true }, { enabled: false }, { enabled: null }].map((a) => C.stateWord(C.readSettings(a))), ["On", "Off", "Damaged"], "§5 ...and shows as Damaged, never as Off");
		ok(/can't tell/i.test(C.DAMAGED_NOTE) && C.DAMAGED_NOTE.includes(C.REPAIR_LABEL) && /can't open/i.test(C.DAMAGED_EFFECT), "§5 ...the note says what that means for investors and names the repair");
		eq(C.readSettings({ enabled: true, envOff: true, updatedAt: "2026-12-01T15:00:00.000Z", updatedBy: "made-up-admin", changed: true }),
			{ enabled: true, updatedAt: "2026-12-01T15:00:00.000Z", updatedBy: "made-up-admin", envOff: true, damaged: false }, "§5 it keeps the switch, who, when and the emergency off");
		ok(C.ENV_OFF_NOTE.includes(ENV_OFF), "§5 the emergency-off note names the setting");
		ok(/only the load documents of their own loads/i.test(C.BLURB) && /Arvin approves/.test(C.BLURB) && !/nothing uses/i.test(C.BLURB), "§5 the panel says what turning it on does, and that Arvin approves it");
		const panel = read("client/src/components/investors/InvestorSwitchRow.vue");
		ok(/<InvestorSwitchRow v-for="s in SWITCHES"/.test(read("client/src/components/investors/InvestorPrivacyPanel.vue")) && (C.SWITCHES || []).filter((s) => s.url === PATHNAME && s.title === C.TITLE && s.blurb === C.BLURB && s.envOffNote === C.ENV_OFF_NOTE && s.damagedEffect === C.DAMAGED_EFFECT).length === 1,
			"§5 the panel shows this switch once, with these words");
		ok(panel.includes("api.put(props.setting.url, { enabled })") && panel.includes("useSocketRefresh(CHANGED_EVENT, load)") && /v-if="state\.envOff"/.test(panel),
			"§5 the panel sends exactly { enabled }, follows a change and shows the emergency off");
		ok(/v-if="loaded && state\.damaged"/.test(panel) && /@click="save\(false\)"/.test(panel) && /:disabled="busy \|\| !loaded \|\| state\.damaged"/.test(panel) && panel.includes("stateWord(state)"),
			"§5 a damaged setting gets its own note and a button that saves it as off; the switch waits for that");
		eq(read("client/src/views/InvestorPortalsView.vue").split("<InvestorPrivacyPanel />").length, 2, "§5 Investor Portals shows it once");
		ok(/path: '\/investor-portals',[^}]*roles: \['Super Admin'\]/.test(read("client/src/router/index.js")), "§5 ...a Super Admin page");
	});

	await section("§6 the truck list", async () => {
		const { sa, disp, inv } = availability.USERS;
		const PREVIEW = `/api/trucks?as_user_id=${inv.id}`;
		const NOTE = "Made-up internal note";
		// Two trucks of the investor's: #91 with notes, #33 with none.
		const withTrucks = async (env, fn) => {
			const world = await availability.startWorld({ routes: ["trucks"], env });
			try {
				world.db.prepare("UPDATE trucks SET notes = ? WHERE id = ?").run(NOTE, availability.TRUCK.t91);
				const get = async (user, url = "/api/trucks") => {
					const r = await world.call("GET", url, { user });
					return { status: r.status, trucks: (r.body || {}).trucks || [], text: r.text };
				};
				await fn({
					world, get,
					store: (value, key = KEY) => world.db.prepare("INSERT OR REPLACE INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, '', '')").run(key, value),
					lists: async () => ({ sa: await get(sa), disp: await get(disp), inv: await get(inv), preview: await get(sa, PREVIEW) }),
				});
			} finally {
				await world.close();
			}
		};
		const notes = (r) => [r.status, ...r.trucks.map((t) => [t.UnitNumber, "Notes" in t ? t.Notes : "(no key)"])];
		const KEPT = [200, ["LogisX-#33", ""], ["LogisX-#91", NOTE]];
		const LEFT_OUT = [200, ["LogisX-#33", "(no key)"], ["LogisX-#91", "(no key)"]];
		// A list as sent, but for the Notes keys: every other field, its value and its place.
		const without = (r) => JSON.stringify(r.trucks.map(({ Notes, ...rest }) => rest));

		await withTrucks({}, async (w) => {
			const off = await w.lists();
			for (const [who, r] of Object.entries(off)) eq(notes(r), KEPT, `§6 never set, ${who}: Notes on every truck, blank where there are none`);
			const fields = Object.keys(off.inv.trucks[0] || {});
			eq(fields.slice(fields.indexOf("Notes") - 1, fields.indexOf("Notes") + 2), ["OwnerId", "Notes", "CreatedAt"], "§6 ...in its usual place in the row");
			w.store('{"enabled":false}');
			const texts = (l) => Object.values(l).map((r) => r.text);
			eq(texts(await w.lists()), texts(off), "§6 stored off: the same bytes as never set");
			w.store('{"enabled":true}', FIRST_KEY);
			w.store('{"enabled":true}', "investors.readOnly");
			eq(notes(await w.get(inv)), KEPT, "§6 the read-only switch and the first key don't decide it");
			w.world.db.prepare("DELETE FROM app_settings WHERE key = 'investors.readOnly'").run();

			for (const [label, spoil] of [
				["on", () => w.store('{"enabled":true}')],
				["can't tell, a damaged row", () => w.store("{not json")],
				["can't tell, no table", () => w.world.db.exec("ALTER TABLE app_settings RENAME TO app_settings_gone")],
			]) {
				spoil();
				const now = await w.lists();
				for (const who of ["inv", "preview"]) {
					eq(notes(now[who]), LEFT_OUT, `§6 ${label}, ${who}: 200 with both trucks and no Notes key on either`);
					ok(!now[who].text.includes(NOTE), `§6 ...${label}, ${who}: the note is nowhere in the answer`);
					eq(without(now[who]), without(off[who]), `§6 ...${label}, ${who}: every other field as before`);
				}
				eq([now.sa.text, now.disp.text], [off.sa.text, off.disp.text], `§6 ${label}: a Super Admin's and a Dispatcher's lists are the same bytes as off`);
			}
		});
		await withTrucks({ [ENV_OFF]: "true" }, async (w) => {
			w.store('{"enabled":true}');
			eq([notes(await w.get(inv)), notes(await w.get(sa, PREVIEW))], [KEPT, KEPT], "§6 the emergency off keeps Notes even with the switch stored on");
		});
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
