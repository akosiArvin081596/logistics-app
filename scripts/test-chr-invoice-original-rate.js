#!/usr/bin/env node
/**
 * Tests for lib/chr-invoice-original-rate.js: C.H. Robinson invoices bill the original rate when a
 * re-issued rate con is lower only by its DVIR lines (the engine's own cases are in
 * scripts/test-broker-invoice-draft-engine.js §12).
 *
 *   §1 decide(): kept (the DVIR lines are the drop), held (they disagree, none on a readable rate
 *      con, or none readable), and today's rule (not CHR, a rise, an equal total, a drop no DVIR
 *      size explains, figures that aren't whole cents); readingOf() on bytes it can't read.
 *   §2 the switch: off with no row and with a row it can't parse; settingsPatch(); the routes as
 *      mounted (Super Admin first, the cross-origin guard on the write); a change is saved,
 *      audited once and announced; the same value is no change; a bad body is 400.
 *   §3 server.js: one wiring block, the engine handed the switch, and the dry run's echo
 *      (the total's seed blanked while a held total waits, the figures only when the rule applies).
 *   §4 the client: the switch's URL and event match the server's; the review's line, word for
 *      word; the modal and Data issues use them.
 *
 * In-memory SQLite and made-up figures only.
 * Run: node scripts/test-chr-invoice-original-rate.js   # exits 1 on failure
 */
"use strict";

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { pathToFileURL } = require("url");
const Database = require("better-sqlite3");

const ROOT = path.join(__dirname, "..");
const MODULE = path.join(ROOT, "lib", "chr-invoice-original-rate.js");
if (!fs.existsSync(MODULE)) {
	console.log("FAIL  lib/chr-invoice-original-rate.js does not exist");
	process.exit(1);
}
const M = require(MODULE);
const SRC = require("./lib/server-source").serverSource();
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

let pass = 0;
const failures = [];
function eq(actual, expected, label) {
	const a = JSON.stringify(actual), e = JSON.stringify(expected);
	if (a === e) { pass++; return; }
	failures.push(`${label}\n      expected ${e}\n      actual   ${a}`);
}
function ok(cond, label) { eq(!!cond, true, label); }
function section(t) { console.log(`\n${t}`); }

const READ = (cents, count) => ({ readable: true, cents, count });

(async () => {
	// ===================================================================== §1
	section("1. decide() and readingOf()");
	{
		const base = { chrLoad: true, rateconCents: 161010, sheetCents: 168010 };
		const v = (o) => {
			const d = M.decide({ ...base, ...o });
			return d ? [d.verdict, d.reason] : null;
		};
		eq(M.decide({ ...base, reading: READ(7000, 2) }),
			{ verdict: "kept", reason: "dvir_lines", originalCents: 168010, rateconCents: 161010, dropCents: 7000, dvirCents: 7000, dvirCount: 2 },
			"§1 two $35.00 DVIR lines that are exactly the drop: kept, with every figure");
		eq(v({ rateconCents: 164510, reading: READ(7000, 2) }), ["held", "disagrees"], "§1 DVIR lines that aren't the drop: held");
		eq(v({ rateconCents: 164510, reading: READ(0, 0) }), ["held", "no_dvir_line"], "§1 a $35.00 drop and no DVIR line on a readable rate con: held");
		eq(v({ reading: null }), ["held", "unread"], "§1 a $70.00 drop and no reading: held");
		eq(v({ reading: { readable: false, cents: 0, count: 0 } }), ["held", "unread"], "§1 a $70.00 drop on an unreadable rate con: held");
		eq(v({ rateconCents: 157510, reading: null }), null, "§1 a $105.00 drop with no reading (over two lines): today's rule");
		eq(v({ rateconCents: 158010, reading: READ(0, 0) }), null, "§1 a $100.00 drop: today's rule");
		eq(v({ chrLoad: false, reading: READ(7000, 2) }), null, "§1 not a CHR load: today's rule");
		eq(v({ chrLoad: "yes", reading: READ(7000, 2) }), null, "§1 only chrLoad true counts");
		eq(v({ rateconCents: 170000, reading: READ(7000, 2) }), null, "§1 a rate con above Payment: today's rule");
		eq(v({ rateconCents: 168010, reading: READ(7000, 2) }), null, "§1 an equal total: today's rule");
		eq(v({ rateconCents: 1610.1, reading: READ(7000, 2) }), null, "§1 a figure that isn't whole cents: today's rule");
		eq(v({ sheetCents: 0, reading: READ(7000, 2) }), null, "§1 no Payment: today's rule");
		eq(M.decide(), null, "§1 nothing at all: today's rule");
		eq([M.readingOf(null), M.readingOf(Buffer.alloc(0))], [null, null], "§1 readingOf() with no bytes is null");
		eq(M.readingOf(Buffer.from("not a pdf at all")), { readable: false, cents: 0, count: 0 }, "§1 readingOf() on bytes with no text reads nothing");
		const esc = (s) => s.replace(/[\\()]/g, (c) => `\\${c}`);
		const lines = ["Carrier Rate Confirmation for a test load.", "Pickup at Test Shipper, delivery appointment at Test Consignee.", "Equipment: van; trailer as booked; weight 20,000 lbs.",
			"Missing Pre-Trip DVIR Inspection", "1.00", "-$35.00", "-$35.00", "Total:", "$505.00"];
		const z = zlib.deflateSync(Buffer.from(`BT /F1 10 Tf 72 720 Td ${lines.map((l) => `(${esc(l)}) Tj 0 -14 Td`).join(" ")} ET`, "latin1"));
		const pdf = Buffer.concat([Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${z.length} /Filter /FlateDecode >>\nstream\n`, "latin1"), z, Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1")]);
		eq(M.readingOf(pdf), READ(3500, 1), "§1 readingOf() reads a made-up rate con's one DVIR line");
	}

	// ===================================================================== §2
	section("2. the switch");
	{
		const schema = (SRC.match(/CREATE TABLE IF NOT EXISTS app_settings \([\s\S]*?\n\t\)/) || [""])[0];
		ok(schema, "§2 server.js's app_settings schema is found");
		const makeDb = () => {
			const db = new Database(":memory:");
			db.exec(schema);
			return db;
		};
		eq(M.SETTINGS_KEY, "invoice.chrOriginalRate", "§2 the app_settings key");
		const db = makeDb();
		eq(M.readSettings(db), { enabled: false, updatedAt: null, updatedBy: null }, "§2 no row: off");
		db.prepare("INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, '', '')").run(M.SETTINGS_KEY, "{not json");
		eq(M.readSettings(db).enabled, false, "§2 a row that doesn't parse: off");
		db.prepare("UPDATE app_settings SET value = ? WHERE key = ?").run(JSON.stringify({ enabled: "true" }), M.SETTINGS_KEY);
		eq(M.readSettings(db).enabled, false, "§2 only a stored enabled: true is on");
		const broken = new Database(":memory:");
		eq(M.readSettings(broken), null, "§2 no app_settings table: null (can't be read)");
		eq(M.create({ db: broken, logAudit() {}, notifyChange() {} }).isOn(), false, "§2 ...and isOn() is off");

		for (const [body, wantErr] of [[{ enabled: true }, false], [{ enabled: false }, false], [{ enabled: "true" }, true], [{}, true], [{ enabled: true, extra: 1 }, true], [null, true], [[true], true]]) {
			eq(Boolean(M.settingsPatch(body).error), wantErr, `§2 settingsPatch(${JSON.stringify(body)}) ${wantErr ? "refuses" : "takes"} it`);
		}

		const audits = [];
		const notices = [];
		const w = makeDb();
		const sw = M.create({ db: w, logAudit: (req, action, entity, id, details) => audits.push([action, entity, id, details]), notifyChange: (d) => notices.push(d), clock: () => Date.parse("2026-12-10T15:00:00Z"), log: { error() {} } });
		const routes = {};
		const SUPER = function superAdminGuard() {};
		const CROSS = function crossOriginGuard() {};
		const app = {};
		for (const verb of ["get", "put"]) app[verb] = (p, ...h) => { routes[`${verb.toUpperCase()} ${p}`] = h; };
		sw.mount(app, { requireRole: (...roles) => { eq(roles, ["Super Admin"], "§2 the routes ask for Super Admin"); return SUPER; }, refuseCrossOrigin: CROSS });
		eq(Object.keys(routes).sort(), [`GET ${M.SETTINGS_PATH}`, `PUT ${M.SETTINGS_PATH}`], "§2 a GET and a PUT on the settings path");
		eq([routes[`GET ${M.SETTINGS_PATH}`][0] === SUPER, routes[`PUT ${M.SETTINGS_PATH}`][0] === SUPER, routes[`PUT ${M.SETTINGS_PATH}`][1] === CROSS],
			[true, true, true], "§2 Super Admin first on both; the write behind the cross-origin guard");
		const call = (verb, body) => {
			const handlers = routes[`${verb} ${M.SETTINGS_PATH}`];
			const out = { status: 200, json: null };
			const res = { set() { return res; }, status(s) { out.status = s; return res; }, json(j) { out.json = j; return res; } };
			handlers[handlers.length - 1]({ body, session: { user: { username: "made_up_admin" } } }, res);
			return out;
		};
		eq(call("GET").json, { enabled: false, updatedAt: null, updatedBy: null }, "§2 GET: off before anyone sets it");
		const on = call("PUT", { enabled: true });
		eq([on.status, on.json.enabled, on.json.changed, on.json.updatedBy, on.json.updatedAt], [200, true, true, "made_up_admin", "2026-12-10T15:00:00.000Z"], "§2 PUT true: saved, with who and when");
		eq(audits, [["invoice_chr_original_rate_settings", "app_settings", "invoice.chrOriginalRate", "C.H. Robinson invoices at the original rate: off -> on"]], "§2 ...one audit row naming the change");
		eq(notices, ["invoice-settings"], "§2 ...and open screens told");
		eq(sw.isOn(), true, "§2 isOn() follows at once");
		const again = call("PUT", { enabled: true });
		eq([again.json.changed, audits.length, notices.length], [false, 1, 1], "§2 the same value again: no change, no audit, no notice");
		eq(call("PUT", { enabled: "yes" }).status, 400, "§2 a bad body is 400");
		eq([call("PUT", { enabled: false }).json.enabled, sw.isOn(), audits.length], [false, false, 2], "§2 PUT false: off, audited");
	}

	// ===================================================================== §3
	section("3. server.js");
	{
		const block = SRC.match(/\/\/ <chr-invoice-original-rate-wiring>[\s\S]*?\/\/ <\/chr-invoice-original-rate-wiring>/g) || [];
		eq(block.length, 1, "§3 one wiring block");
		ok(block[0] && block[0].includes('require("./lib/chr-invoice-original-rate").create({ db, logAudit, notifyChange })')
			&& block[0].includes("chrInvoiceOriginalRate.mount(app, { requireRole, refuseCrossOrigin })"), "§3 ...creating the switch and mounting its routes");
		const engineAt = SRC.indexOf('const brokerInvoiceDraft = require("./lib/broker-invoice-draft").create({');
		const engineArgs = SRC.slice(engineAt, SRC.indexOf("\n});", engineAt));
		ok(engineAt > SRC.indexOf("<chr-invoice-original-rate-wiring>") && engineArgs.includes('chrOriginalRateOn: () => require("./lib/chr-invoice-original-rate").isOnIn(db),'),
			"§3 the button's engine is handed the switch's own read of app_settings");
		const db3 = new Database(":memory:");
		db3.exec((SRC.match(/CREATE TABLE IF NOT EXISTS app_settings \([\s\S]*?\n\t\)/) || [""])[0]);
		const before = M.isOnIn(db3);
		db3.prepare("INSERT INTO app_settings (key, value) VALUES (?, ?)").run(M.SETTINGS_KEY, JSON.stringify({ enabled: true }));
		eq([before, M.isOnIn(db3), M.isOnIn(new Database(":memory:"))], [false, true, false], "§3 isOnIn(): off, then on once stored, and off when it can't be read");
		ok(SRC.includes("totalAmount: needsTotal || needsTotalConfirm ? null : totalAmount,"), "§3 the dry run blanks the total's seed while a held total waits");
		ok(/\.\.\.\(chrRate \? \{\s*needsTotalConfirm,\s*chrOriginalRate: \{/.test(SRC), "§3 the figures are echoed only when the rule applies");
	}

	// ===================================================================== §4
	section("4. the client");
	{
		const C = await import(pathToFileURL(path.join(ROOT, "client", "src", "lib", "chrOriginalRate.js")).href);
		eq([C.SETTINGS_URL, C.CHANGED_EVENT], [M.SETTINGS_PATH, `${M.NOTIFY_DOMAIN}:changed`], "§4 the panel's URL and event are the server's");
		const kept = { verdict: "kept", originalTotal: "$1,680.10", rateconTotal: "$1,610.10", dropTotal: "$70.00", dvirTotal: "$70.00", dvirCount: 2 };
		eq(C.originalRateLine(kept), "Billed at the original rate $1,680.10; the revised rate con shows $1,610.10 after $70.00 of DVIR lines.", "§4 the kept line, word for word");
		eq(C.originalRateLine({ ...kept, verdict: "held", rateconTotal: "$1,645.10" }),
			"The original rate is $1,680.10; the revised rate con shows $1,645.10, and its DVIR lines don't confirm the difference. Type the total to bill.", "§4 the held line, word for word");
		eq([C.originalRateLine(null), C.originalRateLine({ ...kept, verdict: "other" }), C.originalRateLine({ ...kept, originalTotal: "<b>1</b>" })], ["", "", ""],
			"§4 no echo, an unknown verdict or a figure that isn't money: no line");
		eq(C.readSettings({ enabled: "true" }).enabled, false, "§4 the panel reads only enabled: true as on");
		const modal = read("client/src/components/dashboard/InvoiceDraftPreviewModal.vue");
		ok(modal.includes("import { originalRateLine } from '../../lib/chrOriginalRate.js'") && modal.includes("originalRateLine(pv.value.chrOriginalRate)")
			&& modal.includes('data-testid="idp-chr-original-rate"'), "§4 the review shows the line from the dry run's echo");
		const issues = read("client/src/views/DataIssuesView.vue");
		ok(issues.includes("<ChrOriginalRateSwitchPanel />") && issues.includes("import ChrOriginalRateSwitchPanel from '../components/shared/ChrOriginalRateSwitchPanel.vue'"),
			"§4 Data issues shows the switch");
		ok(read("client/src/components/shared/ChrOriginalRateSwitchPanel.vue").includes("from '../../lib/chrOriginalRate.js'"), "§4 ...through the same lib");
	}
})().catch((e) => failures.push(`threw: ${e && e.stack}`)).then(() => {
	console.log(`\n${"=".repeat(64)}`);
	if (failures.length) {
		console.log(`FAILURES (${failures.length}):`);
		failures.forEach((f) => console.log(`  ✗ ${f}`));
		console.log(`\n${pass} passed, ${failures.length} failed`);
		process.exit(1);
	}
	console.log(`✓ ${pass} assertions passed`);
});
