#!/usr/bin/env node
// AI receipt sorting, the pass, the switch and the routes (plan §3, §4, §6; PR 3):
// lib/receipt-sort-pass.js and lib/receipt-sort-switch.js over a made-up world built from
// server.js's own DDL, with server.js's own requireRole, refuseCrossOrigin, logAudit, month
// locks, close grace and Personal-line check (lifted). The rules, the reader and the
// receipt_sorts table are fakes shaped by lib/receipt-sort-contract.js (PR 1 and PR 2 are
// built beside this one).
//
//   §1  Off (no row, a stored off, a value that doesn't parse): no read, no judge, no write
//   §2  the write-set: one Suggest pass changes only receipt_sorts (+ the switch's own
//       app_settings row and its one audit row); a second pass changes nothing
//   §3  never judged: a person decided it (status record, status row, bulk row), a locked
//       month, a live Personal line, an owner-operator; a person's write during the read wins
//   §4  read caps per pass and per day, newest first
//   §5  an unavailable reader, no key, or a brief failure past the reader's tries (a 503) waits
//       without writing and a later pass sorts; a read that fails its shape check is a look
//   §6  backlogDays (added at the lead's request): 3 days old picked, 20 days old with 14
//       not, 0 picks only receipts filed after the switch first left Off; each pick says backlog
//   §7  the switch: Super Admin only, X-Requested-With, On refused (409 SORT_ON_NOT_BUILT)
//       without apply, bounds, one audit row per change, none for a no-op, leftOffAt kept
//   §8  the routes: status, list, decided (200, 409, 404, 400), Dispatcher 403
//   §9  the pass requires neither the rules nor the reader module; no value is spliced into SQL
//   §10 a suspected duplicate (lib/receipt-duplicates.js) is a look DUPLICATE with no read; a vendor
//       difference, a pair kept on purpose or a Rejected other side sorts as usual; a decided other
//       side still counts; a duplicate check that throws records nothing until a later pass
//   §11 a receipt that fails briefly ("transient") on every try waits on passes 1 and 2 and is a look
//       UNREAD on its 3rd, the pass going on to the next; each try counts against the day's cap;
//       an outage (unavailable, no key) stores no try
//
// Made-up data only. A base run: --root=<a copy of the base's lib/ parent> reads lib/ from it.
//   node scripts/test-receipt-sort-pass.js      # exits 1 on any failure
"use strict";

process.env.APP_TIMEZONE = "America/New_York";

const fs = require("fs");
const path = require("path");
const { createRequire } = require("module");
const { serverSource } = require("./lib/server-source");
const { closure } = require("./lib/server-lift");

const HERE = path.join(__dirname, "..");
const rootArg = process.argv.find((a) => a.startsWith("--root="));
const ROOT = rootArg ? path.resolve(rootArg.slice("--root=".length)) : HERE;
const Database = require(path.join(HERE, "node_modules", "better-sqlite3"));
const express = require(path.join(HERE, "node_modules", "express"));
const appTime = require(path.join(HERE, "lib", "app-time.js"));
const personalExpense = require(path.join(HERE, "lib", "personal-expense.js"));
const fuelPass = require(path.join(HERE, "lib", "receipt-auto-approve-pass.js"));
const duplicates = require(path.join(HERE, "lib", "receipt-duplicates.js"));
const C = require(path.join(ROOT, "lib", "receipt-sort-contract.js"));
const optional = (p) => {
	try { return require(p); } catch (e) { return { missing: String(e.message).split("\n")[0] }; }
};
const PASS = optional(path.join(ROOT, "lib", "receipt-sort-pass.js"));
const SWITCH = optional(path.join(ROOT, "lib", "receipt-sort-switch.js"));

let passed = 0;
const failures = [];
function eq(actual, expected, label) {
	const a = JSON.stringify(actual);
	const e = JSON.stringify(expected);
	if (a === e) { passed++; console.log(`  ok    ${label}`); return true; }
	failures.push(label);
	console.log(`  FAIL  ${label} — expected ${e}, got ${a}`);
	return false;
}
const ok = (cond, label) => eq(Boolean(cond), true, label);
async function section(title, fn) {
	console.log(`\n§ ${title}`);
	try {
		if (PASS.missing || SWITCH.missing) throw new Error(`module missing: ${PASS.missing || SWITCH.missing}`);
		await fn();
	} catch (e) {
		ok(false, `${title}: the section ran (${String(e && e.message).split("\n")[0]})`);
	}
}

// ── server.js: tables and helpers as it has them ───────────────────────────────
const SRC = serverSource();
// The CREATE TABLE statement alone (no trigger or index written beside it).
function createSql(name) {
	const m = SRC.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${name} \\(([\\s\\S]*?)\\n\\t\\)`));
	if (m) return `CREATE TABLE ${name} (${m[1]}\n)`;
	const a = SRC.indexOf(`CREATE TABLE IF NOT EXISTS ${name} (`);
	if (a < 0) throw new Error(`server.js creates no ${name} table`);
	return SRC.slice(a, SRC.indexOf("`", a));
}
const altersFor = (t) => [...SRC.matchAll(new RegExp(`ALTER TABLE ${t} ADD COLUMN [^"\`]+`, "g"))].map((m) => m[0]);
// Every table the settlement money reads, so the write-set test can see a stray write.
const MONEY_TABLES = ["expenses", "audit_trail", "app_settings", "users", "trucks", "truck_assignments", "period_locks", "investor_config",
	"investor_payouts", "investor_payout_history", "invoices", "invoice_correction_lines", "invoice_paid_days", "financials_ledger_items",
	"financials_ledger_freezes", "fuel_events", "maintenance_fund", "compliance_fees", "pay_rate_history"];
const SORTS_DDL = `CREATE TABLE IF NOT EXISTS receipt_sorts (
	id INTEGER PRIMARY KEY AUTOINCREMENT, expense_id INTEGER NOT NULL, mode TEXT NOT NULL, rules_version TEXT NOT NULL,
	read_json TEXT, verdict TEXT NOT NULL, personal_cents INTEGER NOT NULL DEFAULT 0, reasons TEXT NOT NULL DEFAULT '[]',
	created_at TEXT NOT NULL, decided_by TEXT, decided_at TEXT, applied_at TEXT, undone_at TEXT, UNIQUE (expense_id, rules_version))`;
const HELPERS = ["requireRole", "refuseCrossOrigin", "logAudit", "expenseRowPeriodLocked", "expensePostedPeriod", "personalLiveExpenseIds",
	"normalizeDriverName", "isPastGrace", "settlementGraceDays"];
const QUIET = { log() {}, info() {}, warn() {}, error() {} };
let LIFT = null;
function liftHelpers(db) {
	if (!LIFT) LIFT = closure(SRC, { roots: HELPERS, provided: ["db", "console", "process", "require"], denied: ["app", "server", "io", "getJobTrackingCached", "sheets", "getSheets"] });
	return new Function("db", "console", "process", "require", `${LIFT.text}\nreturn { ${HELPERS.join(", ")} };`)(db, QUIET, { env: {} }, createRequire(path.join(HERE, "server.js")));
}

// ── the made-up world ──────────────────────────────────────────────────────────
// The real clock: server.js's close-grace check reads it, and 28 days' grace keeps every made-up month open.
const NOW = Date.now();
const D = 24 * 3600 * 1000;
const sqlStamp = (ms) => new Date(ms).toISOString().replace("T", " ").slice(0, 19);
const ADMIN = { id: 1, username: "made_up_admin", role: "Super Admin" };
const DISPATCHER = { id: 2, username: "made_up_dispatcher", role: "Dispatcher" };

async function world({ apply = null } = {}) {
	const db = new Database(":memory:");
	for (const t of MONEY_TABLES) db.exec(createSql(t));
	for (const sql of altersFor("expenses")) { try { db.exec(sql); } catch { /* a duplicate */ } }
	db.exec(personalExpense.SCHEMA_SQL);
	fuelPass.ensureSchema(db);
	db.exec("CREATE TABLE owner_operators (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL UNIQUE)");
	db.prepare("INSERT INTO users (id, username, password_hash, role, driver_name) VALUES (1, 'made_up_admin', 'x', 'Super Admin', ''), (2, 'made_up_dispatcher', 'x', 'Dispatcher', '')").run();
	// server.js adds owner_id to investor_config in a migration, not in its CREATE TABLE.
	db.exec("ALTER TABLE investor_config ADD COLUMN owner_id INTEGER NOT NULL DEFAULT 0");
	// The longest grace: no made-up receipt's month is due for close.
	db.prepare("INSERT INTO investor_config (owner_id, key, value) VALUES (0, 'settlement_grace_days', '28')").run();
	const G = liftHelpers(db);
	const w = { db, G, now: NOW, reads: [], judged: [], schemaCalls: 0, readMode: "good", readModeFor: {}, lines: {}, readHook: null, notified: [], duplicateThrows: false };
	const deps = {
		db,
		judge: (input) => { w.judged.push(input); return fakeJudge(input); },
		readReceiptLines: async (uri) => {
			const id = Number(/made-up-(\d+)/.exec(uri)[1]);
			w.reads.push(id);
			if (w.readHook) await w.readHook(id);
			// One receipt can answer differently from the rest (§11).
			const mode = w.readModeFor[id] || w.readMode;
			if (mode === "throw") throw Object.assign(new Error("made-up"), { code: "MADE_UP" });
			if (mode !== "good") return { ok: false, error: mode };
			return goodRead(db, id, w.lines[id]);
		},
		ensureSortSchema: (d) => { w.schemaCalls++; d.exec(SORTS_DDL); },
		receiptUri: (photo) => (photo ? { uri: `file:${photo}` } : { error: "NO_PHOTO" }),
		expenseRowPeriodLocked: G.expenseRowPeriodLocked,
		expensePostedPeriod: G.expensePostedPeriod,
		monthDue: (p) => G.isPastGrace(p, G.settlementGraceDays()),
		personalLiveIds: G.personalLiveExpenseIds,
		normalizeDriverName: G.normalizeDriverName,
		logAudit: G.logAudit,
		notifyChange: (d) => w.notified.push(d),
		// server.js passes lib/receipt-duplicates.js's own; the runner can make it throw.
		findDuplicateGroups: (list, opts) => {
			if (w.duplicateThrows) throw Object.assign(new Error("made-up"), { code: "MADE_UP_DUP" });
			return duplicates.findDuplicateGroups(list, opts);
		},
		clock: () => new Date(w.now),
		log: QUIET,
	};
	if (apply) deps.apply = apply;
	w.pass = PASS.create(deps);
	const app = express();
	app.use(express.json());
	app.use((req, res, next) => { const u = req.headers["x-test-user"]; req.session = u ? { user: JSON.parse(u) } : {}; next(); });
	w.pass.mount(app, { requireRole: G.requireRole, refuseCrossOrigin: G.refuseCrossOrigin });
	w.server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
	w.base = `http://127.0.0.1:${w.server.address().port}`;
	w.call = async (method, p, { body, user = ADMIN, xrw = true } = {}) => {
		const headers = { "content-type": "application/json" };
		if (user) headers["x-test-user"] = JSON.stringify(user);
		if (xrw) headers["x-requested-with"] = "XMLHttpRequest";
		const r = await fetch(`${w.base}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
		return { status: r.status, body: await r.json().catch(() => null) };
	};
	w.close = () => new Promise((r) => w.server.close(r));
	return w;
}

// The rules, as the contract shapes them: no read -> look UNREAD; any "other" -> look OTHER_LINE.
function fakeJudge({ read, receipt }) {
	if (!read || read.ok !== true) return { verdict: "look", personalCents: 0, reasons: ["UNREAD"], rulesVersion: C.RULES_VERSION };
	if (read.lines.some((l) => l.category === "other")) return { verdict: "look", personalCents: 0, reasons: ["OTHER_LINE"], rulesVersion: C.RULES_VERSION };
	const personal = read.lines.filter((l) => C.PERSONAL.includes(l.category)).reduce((s, l) => s + l.cents, 0);
	const verdict = personal === 0 ? "approve" : personal >= receipt.amountCents ? "personal" : "approve_personal";
	return { verdict, personalCents: Math.min(personal, receipt.amountCents), reasons: [], rulesVersion: C.RULES_VERSION };
}
function goodRead(db, id, lines) {
	const r = db.prepare("SELECT amount, date FROM expenses WHERE id = ?").get(id);
	const cents = Math.round(r.amount * 100);
	return { ok: true, isReceipt: true, confidence: "high", date: r.date, totalCents: cents, taxCents: null,
		lines: lines || [{ text: "Diesel #2", cents, category: "diesel", confidence: "high", gallons: 80, taxCents: null }] };
}

function addReceipt(w, id, { ageDays = 2, ...over } = {}) {
	const createdMs = NOW - ageDays * D;
	const row = { id, timestamp: new Date(createdMs).toISOString(), driver: `Sample Driver ${id}`, load_id: "", type: "Fuel", amount: 412.5,
		description: "", date: appTime.appDay(new Date(createdMs)), photo_data: `/uploads/receipts/made-up-${id}.jpg`, status: "Pending",
		created_at: sqlStamp(createdMs), gallons: 80, owner_id: 100, truck_unit: `T-${id}`, vendor: "Made-up Fuel Stop", posted_period: "", ...over };
	const cols = Object.keys(row);
	w.db.prepare(`INSERT INTO expenses (${cols.join(", ")}) VALUES (${cols.map((c) => `@${c}`).join(", ")})`).run(row);
}
// The switch left Off `daysAgo` days back, through the route as a Super Admin would.
async function switchOn(w, { daysAgo = 5, ...more } = {}) {
	w.now = NOW - daysAgo * D;
	const r = await w.call("PUT", "/api/admin/receipt-sort", { body: { mode: "suggest", ...more } });
	w.now = NOW;
	return r;
}
const rows = (db, sql, ...p) => db.prepare(sql).all(...p);
function dump(db) {
	const out = {};
	for (const { name } of rows(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")) {
		out[name] = rows(db, `SELECT * FROM "${name}" ORDER BY rowid`);
	}
	return out;
}
const changedTables = (a, b) => Object.keys(b).filter((t) => JSON.stringify(a[t]) !== JSON.stringify(b[t]));
const sortedIds = (w) => rows(w.db, "SELECT expense_id FROM receipt_sorts ORDER BY expense_id").map((r) => r.expense_id);

async function main() {
	await section("1. Off: no read, no judge, no write", async () => {
		for (const [label, value] of [["no row", null], ["a stored off", '{"mode":"off"}'], ["a value that doesn't parse", "{not json"]]) {
			const w = await world();
			if (value) w.db.prepare("INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES ('receiptSort.settings', ?, '', 'x')").run(value);
			addReceipt(w, 11);
			const before = dump(w.db);
			eq(await w.pass.run(), { skipped: "off" }, `${label}: the pass says off`);
			eq(changedTables(before, dump(w.db)), [], `${label}: no table changes`);
			eq([w.reads.length, w.judged.length], [0, 0], `${label}: no read, no judge`);
			eq(w.pass.settings().mode, "off", `${label}: reads as off`);
			await w.close();
		}
		eq(PASS.startLine({ mode: "off" }), "[receipt-sort] off", "the start-up line says off");
	});

	await section("2. the write-set: Suggest changes only receipt_sorts (+ the switch row and its audit row)", async () => {
		const w = await world();
		const { db } = w;
		addReceipt(w, 21);
		addReceipt(w, 22, { type: "Food", amount: 14.25, gallons: 0, ageDays: 1 });
		addReceipt(w, 23, { status: "Approved", status_by_role: "Super Admin", status_by_name: "made_up_admin" });
		addReceipt(w, 24, { posted_period: "2025-01" });
		addReceipt(w, 25, { amount: 30 });
		db.prepare("INSERT INTO period_locks (period, status, finalized_at) VALUES ('2025-01', 'locked', '2025-02-15T05:00:00.000Z')").run();
		db.prepare("INSERT INTO investor_payouts (owner_id, period, amount, due_date) VALUES (201, '2025-01', 1234.5, '2025-02-15')").run();
		db.prepare(`INSERT INTO expense_personal (expense_id, kind, cents, receipt_cents, cost_period, in_place, book_date, week_start, created_at, created_by, created_by_id, created_role)
			VALUES (25, 'deduct', 3000, 3000, '2026-12', 1, '2026-12-13', '2026-12-07', '2026-12-13T10:00:00Z', 'made_up_admin', 1, 'Super Admin')`).run();
		db.prepare(`INSERT INTO receipt_auto_reviews (expense_id, rules_version, mode, verdict, first_seen_at) VALUES (21, 'v1', 'shadow', 'approve', '2026-12-13T10:00:00Z')`).run();
		w.G.logAudit({ session: { user: ADMIN } }, "made_up_action", "expense", "21", "an earlier made-up row");
		const b0 = dump(db);
		eq((await switchOn(w)).status, 200, "the switch goes to suggest");
		const b1 = dump(db);
		eq(changedTables(b0, b1), ["app_settings", "audit_trail"], "the switch change writes app_settings and audit_trail only");
		eq(b1.audit_trail.slice(b0.audit_trail.length).map((a) => `${a.action}:${a.entity_id}:${a.username}`), ["receipt_sort_settings:receiptSort.settings:made_up_admin"], "…one audit row, the Super Admin's");
		const counts = await w.pass.run();
		const b2 = dump(db);
		eq(changedTables(b1, b2), ["receipt_sorts"], "one Suggest pass changes only receipt_sorts");
		eq(sortedIds(w), [21, 22], "…one row each for the two open receipts");
		const r21 = db.prepare("SELECT * FROM receipt_sorts WHERE expense_id = 21").get();
		eq([r21.mode, r21.rules_version, r21.verdict, r21.personal_cents, r21.reasons, r21.decided_at, r21.applied_at], ["suggest", C.RULES_VERSION, "approve", 0, "[]", null, null], "…the row holds mode, version, verdict, cents, reasons; undecided, unapplied");
		eq(JSON.parse(r21.read_json).lines[0].category, "diesel", "…and the read");
		eq(w.judged.find((j) => j.receipt.id === 21).fuelVerdict, "approve", "the fuel pass's verdict reaches the rules");
		eq(w.judged.find((j) => j.receipt.id === 22).fuelVerdict, null, "…none when that pass hasn't judged it");
		eq([counts.sorted, counts.reads, counts.picks.length], [2, 2, 2], "the pass's result counts two sorted, two reads");
		await w.pass.run();
		eq(changedTables(b2, dump(db)), [], "a second pass changes nothing and reads nothing again");
		eq(w.reads.length, 2, "…no second read");
		await w.close();
	});

	await section("3. never judged: a person decided it, a locked month, a live Personal line, an owner-operator", async () => {
		const w = await world();
		const { db } = w;
		await switchOn(w);
		addReceipt(w, 31);
		addReceipt(w, 32, { status_by_role: "Super Admin", status_by_name: "made_up_admin" });
		addReceipt(w, 33);
		w.G.logAudit({ session: { user: DISPATCHER } }, "update_expense_status", "expense", "33", "status Approved -> Pending");
		addReceipt(w, 34);
		w.G.logAudit({ session: { user: ADMIN } }, "bulk_update_expense_status", "expense", "", "status -> Pending on 1 of 1 expense(s): 34");
		addReceipt(w, 35, { posted_period: "2025-01" });
		db.prepare("INSERT INTO period_locks (period, status, finalized_at) VALUES ('2025-01', 'locked', '2025-02-15T05:00:00.000Z')").run();
		addReceipt(w, 36);
		db.prepare(`INSERT INTO expense_personal (expense_id, kind, cents, receipt_cents, cost_period, in_place, book_date, week_start, created_at, created_by, created_by_id, created_role)
			VALUES (36, 'deduct', 500, 41250, '2026-12', 1, '2026-12-13', '2026-12-07', '2026-12-13T10:00:00Z', 'made_up_admin', 1, 'Super Admin')`).run();
		addReceipt(w, 37, { driver: "Sample Owner Driver" });
		db.prepare("INSERT INTO users (id, username, password_hash, role, driver_name) VALUES (7, 'made_up_oo', 'x', 'Driver', 'Sample Owner Driver')").run();
		db.prepare("INSERT INTO owner_operators (user_id) VALUES (7)").run();
		addReceipt(w, 38);
		w.readHook = (id) => {
			if (id === 38) db.prepare("UPDATE expenses SET status = 'Rejected', status_by_role = 'Dispatcher', status_by_name = 'made_up_dispatcher' WHERE id = 38").run();
		};
		await w.pass.run();
		eq(w.judged.map((j) => j.receipt.id).sort(), [31, 38], "only 31 and 38 reach the rules");
		eq(w.reads.sort(), [31, 38], "…and only they are read");
		eq(sortedIds(w), [31], "a person's Reject during the read wins: no row for 38");
		await w.close();
	});

	await section("4. read caps per pass and per day, newest first", async () => {
		const w = await world();
		await switchOn(w, { daysAgo: 10, readsPerPass: 2, readsPerDay: 3 });
		for (const [id, age] of [[41, 5], [42, 4], [43, 3], [44, 2], [45, 1]]) addReceipt(w, id, { ageDays: age });
		const p1 = await w.pass.run();
		eq([p1.reads, p1.deferred, w.reads], [2, 3, [45, 44]], "pass 1: two reads, newest first, three deferred");
		const p2 = await w.pass.run();
		eq([p2.reads, p2.deferred, w.reads.slice(2)], [1, 2, [43]], "pass 2: the day's third read only");
		const before = dump(w.db);
		const p3 = await w.pass.run();
		eq([p3.reads, p3.deferred], [0, 2], "pass 3: the day's cap holds");
		eq(changedTables(before, dump(w.db)), [], "…and writes nothing");
		w.now = NOW + D;
		const p4 = await w.pass.run();
		eq([p4.reads, w.reads.slice(3)], [2, [42, 41]], "the next day reads again");
		eq(w.pass.status().counts.sorted, 5, "every receipt sorted once in all");
		await w.close();
	});

	await section("5. an unavailable reader or a brief failure (503) waits without writing; a failed read is a look", async () => {
		// "transient": the reader's answer to a 503, a timeout or a network error after its tries.
		for (const mode of ["unavailable", "no_key", "transient"]) {
			const w = await world();
			await switchOn(w);
			addReceipt(w, 51);
			addReceipt(w, 52, { ageDays: 1 });
			w.readMode = mode;
			const before = dump(w.db);
			const r = await w.pass.run();
			// A brief failure's try is stored (§11); an outage stores nothing.
			eq(changedTables(before, dump(w.db)), mode === "transient" ? ["receipt_sort_tries"] : [], `${mode}: no sort row${mode === "transient" ? ", one try stored" : ", no table changes"}`);
			eq([r.reads, r.waiting, r.deferred, w.judged.length], [1, 1, 1, 0], `${mode}: one read tried, the rest wait, nothing judged`);
			eq(w.pass.health.lastSkip, `reader_${mode}`, `${mode}: the health says why`);
			w.readMode = "good";
			await w.pass.run();
			eq(sortedIds(w), [51, 52], `${mode}: a later pass sorts both`);
			await w.close();
		}
		for (const mode of ["failed", "throw"]) {
			const w = await world();
			await switchOn(w);
			addReceipt(w, 53);
			w.readMode = mode;
			await w.pass.run();
			const r = w.db.prepare("SELECT verdict, reasons, read_json FROM receipt_sorts WHERE expense_id = 53").get();
			eq([r.verdict, r.reasons, JSON.parse(r.read_json)], ["look", '["UNREAD"]', { ok: false, error: "failed" }], `${mode}: recorded as look UNREAD`);
			await w.close();
		}
		const w = await world();
		await switchOn(w);
		addReceipt(w, 54, { photo_data: "" });
		const r = await w.pass.run();
		eq([r.reads, r.noPhoto, sortedIds(w)], [0, 1, [54]], "no photo: no read, recorded for D");
		await w.close();
	});

	await section("6. backlogDays (lead's request): the backlog, its edge and 0", async () => {
		const w = await world();
		await switchOn(w, { daysAgo: 1 });
		eq(w.pass.settings().backlogDays, 14, "the default is 14 days");
		addReceipt(w, 61, { ageDays: 3 });
		addReceipt(w, 62, { ageDays: 20 });
		addReceipt(w, 63, { ageDays: 0.5 });
		const r = await w.pass.run();
		eq(sortedIds(w), [61, 63], "a Pending receipt 3 days old is picked; 20 days old with 14 is not");
		eq(r.picks, [{ expenseId: 63, backlog: false, outcome: "sorted" }, { expenseId: 61, backlog: true, outcome: "sorted" }], "newest first; each pick says whether it came from the backlog");
		eq(r.backlogSorted, 1, "…one backlog sort");
		await w.close();
		const z = await world();
		await switchOn(z, { daysAgo: 1, backlogDays: 0 });
		addReceipt(z, 64, { ageDays: 3 });
		addReceipt(z, 65, { ageDays: 0.5 });
		await z.pass.run();
		eq(sortedIds(z), [65], "backlogDays 0 picks only receipts filed after the switch first left Off");
		eq((await z.call("PUT", "/api/admin/receipt-sort", { body: { backlogDays: 32 } })).status, 400, "backlogDays over 31 is refused");
		eq((await z.call("PUT", "/api/admin/receipt-sort", { body: { backlogDays: 31 } })).body.backlogDays, 31, "…31 is taken");
		await z.close();
	});

	await section("7. the switch: Super Admin only, CSRF header, On refused, bounds, audit", async () => {
		const w = await world();
		const audits = () => rows(w.db, "SELECT action, details FROM audit_trail WHERE action = 'receipt_sort_settings' ORDER BY id");
		eq((await w.call("PUT", "/api/admin/receipt-sort", { body: { mode: "suggest" }, user: DISPATCHER })).status, 403, "a Dispatcher can't set it");
		eq((await w.call("GET", "/api/admin/receipt-sort", { user: DISPATCHER })).status, 403, "…or read it");
		eq((await w.call("GET", "/api/admin/receipt-sort", { user: null })).status, 401, "no session: 401");
		ok((await w.call("PUT", "/api/admin/receipt-sort", { body: { mode: "suggest" }, xrw: false })).status >= 400, "a PUT without X-Requested-With is refused");
		const on = await w.call("PUT", "/api/admin/receipt-sort", { body: { mode: "on" } });
		eq([on.status, on.body.code], [409, "SORT_ON_NOT_BUILT"], "On is refused while there is no apply");
		for (const body of [{ mode: "fast" }, { readsPerPass: 0 }, { readsPerDay: 101 }, { capsCents: { food: 100 } }, { capsCents: { showers: 30.5 } }, { intervalMin: 5 }, { extra: 1 }, {}, [1]]) {
			eq((await w.call("PUT", "/api/admin/receipt-sort", { body })).status, 400, `refused: ${JSON.stringify(body)}`);
		}
		eq([w.pass.settings().mode, audits().length], ["off", 0], "nothing refused is stored or audited");
		const s1 = await w.call("PUT", "/api/admin/receipt-sort", { body: { mode: "suggest", capsCents: { showers: 2500 } } });
		eq([s1.status, s1.body.mode, s1.body.capsCents.showers, s1.body.capsCents.repairs, s1.body.changed], [200, "suggest", 2500, 75000, true], "suggest and one cap are stored; the others keep their default");
		eq(audits().map((a) => a.details), ["AI receipt sorting: mode off -> suggest; showers cap 3000 -> 2500 cents"], "…one audit row naming each change");
		eq(w.notified, ["expenses"], "…and open screens are told");
		const left = s1.body.leftOffAt;
		ok(left, "leftOffAt is set when the switch first leaves Off");
		eq((await w.call("PUT", "/api/admin/receipt-sort", { body: { mode: "suggest" } })).body.changed, false, "a no-op change is not a change");
		eq(audits().length, 1, "…and writes no audit row");
		w.now = NOW + D;
		await w.call("PUT", "/api/admin/receipt-sort", { body: { mode: "off" } });
		const again = await w.call("PUT", "/api/admin/receipt-sort", { body: { mode: "suggest" } });
		eq(again.body.leftOffAt, left, "leftOffAt stays the first time it left Off");
		await w.close();
		const built = await world({ apply: () => 0 });
		eq((await built.call("PUT", "/api/admin/receipt-sort", { body: { mode: "on" } })).body.mode, "on", "with an apply, On is taken (PR 5's wiring)");
		await built.close();
	});

	await section("8. the routes: status, list, decided", async () => {
		const w = await world();
		await switchOn(w);
		addReceipt(w, 81, { type: "Food", amount: 12.34, gallons: 0 });
		w.lines[81] = [{ text: "Made-up sandwich", cents: 1234, category: "food", confidence: "high", gallons: null, taxCents: null }];
		addReceipt(w, 82, { ageDays: 1 });
		await w.pass.run();
		const st = await w.call("GET", "/api/admin/receipt-sort");
		eq([st.status, st.body.mode, st.body.onBuilt, st.body.rulesVersion, st.body.counts], [200, "suggest", false, C.RULES_VERSION,
			{ sorted: 2, open: 2, decided: 0, approve: 1, personal: 1, approve_personal: 0, look: 0 }], "GET: the switch and its counts");
		eq(st.body.readsToday, 2, "…and the day's reads");
		const list = await w.call("GET", "/api/admin/receipt-sort/list");
		eq([list.status, list.body.status, list.body.rows.map((r) => r.expenseId)], [200, "open", [82, 81]], "list: the open rows, newest first");
		const r81 = list.body.rows.find((r) => r.expenseId === 81);
		eq([r81.verdict, r81.personalCents, r81.reasons, r81.read.lines[0].category, r81.expense.amountCents, r81.expense.status], ["personal", 1234, [], "food", 1234, "Pending"], "…each with its verdict, cents, read and receipt");
		ok(!("photo_data" in r81.expense) && !JSON.stringify(r81).includes("/uploads/"), "…and no photo path");
		const d1 = await w.call("PUT", `/api/admin/receipt-sort/${r81.id}/decided`, { body: { action: "confirm" } });
		eq([d1.status, d1.body.expenseId, d1.body.action, d1.body.decidedBy], [200, 81, "confirm", "made_up_admin"], "decided: 200 with who");
		eq((await w.call("PUT", `/api/admin/receipt-sort/${r81.id}/decided`, { body: { action: "confirm" } })).status, 409, "…a second time 409");
		eq((await w.call("PUT", "/api/admin/receipt-sort/9999/decided", { body: { action: "confirm" } })).status, 404, "…an unknown row 404");
		eq((await w.call("PUT", `/api/admin/receipt-sort/${r81.id}/decided`, { body: { action: "skip" } })).status, 400, "…an unknown action 400");
		eq((await w.call("PUT", `/api/admin/receipt-sort/${r81.id}/decided`, { body: { action: "confirm" }, user: DISPATCHER })).status, 403, "…a Dispatcher 403");
		eq((await w.call("GET", "/api/admin/receipt-sort/list", { user: DISPATCHER })).status, 403, "list: a Dispatcher 403");
		eq(rows(w.db, "SELECT entity_id, details FROM audit_trail WHERE action = 'receipt_sort_decided'").map((a) => a.entity_id), ["81"], "the decision is audited once");
		eq((await w.call("GET", "/api/admin/receipt-sort/list?status=decided")).body.rows.map((r) => r.expenseId), [81], "list ?status=decided");
		eq((await w.call("GET", "/api/admin/receipt-sort/list?status=all&limit=1")).body.rows.length, 1, "list ?status=all&limit=1");
		eq(w.db.prepare("SELECT status FROM expenses WHERE id = 81").get().status, "Pending", "marking decided moves no receipt");
		await w.close();
	});

	await section("9. the pass requires neither PR 1 nor PR 2; no value is spliced into SQL", async () => {
		const src = fs.readFileSync(path.join(ROOT, "lib", "receipt-sort-pass.js"), "utf8") + fs.readFileSync(path.join(ROOT, "lib", "receipt-sort-switch.js"), "utf8");
		ok(!/require\([^)]*receipt-sort-(rules|read)/.test(src), "no require of lib/receipt-sort-rules.js or lib/receipt-sort-read.js");
		const spliced = [...src.matchAll(/prepare\(`[^`]*\$\{([^}]*)\}/g)].map((m) => m[1].trim());
		eq(spliced, ['byTruck ? "truck_unit = ?" : "driver = ?"'], "the only splice into SQL picks a column, never a value");
		ok(Object.isFrozen(C.DEFAULT_SETTINGS) && C.DEFAULT_SETTINGS.mode === "off", "the contract ships Off");
	});

	await section("10. a suspected duplicate goes to D without a read", async () => {
		const w = await world();
		await switchOn(w);
		const food = { type: "Food", amount: 14.25, gallons: 0 };
		// The same $14.25 food receipt filed twice (no merchant on either copy): truck, day and amount agree.
		addReceipt(w, 101, { ...food, truck_unit: "T-500" });
		addReceipt(w, 102, { ...food, truck_unit: "T-500" });
		// The same truck, day and amount at two different merchants: two purchases.
		addReceipt(w, 103, { ...food, truck_unit: "T-600", vendor_normalized: "MADE-UP STOP A" });
		addReceipt(w, 104, { ...food, truck_unit: "T-600", vendor_normalized: "MADE-UP STOP B" });
		// A pair a person kept on purpose at filing.
		addReceipt(w, 105, { ...food, truck_unit: "T-700" });
		addReceipt(w, 106, { ...food, truck_unit: "T-700" });
		w.G.logAudit({ session: { user: ADMIN } }, "expense_duplicate_override", "expense", "106", "made-up: kept as a separate purchase");
		// A $400 repair whose first copy a person already approved: the second still looks.
		const repair = { type: "Maintenance", amount: 400, gallons: 0 };
		addReceipt(w, 107, { ...repair, truck_unit: "T-800", status: "Approved", status_by_role: "Super Admin", status_by_name: "made_up_admin" });
		addReceipt(w, 108, { ...repair, truck_unit: "T-800" });
		// A Rejected first copy is not spend, so the second sorts as usual.
		addReceipt(w, 109, { ...repair, truck_unit: "T-900", status: "Rejected", status_by_role: "Dispatcher", status_by_name: "made_up_dispatcher" });
		addReceipt(w, 110, { ...repair, truck_unit: "T-900" });
		const r = await w.pass.run();
		eq(sortedIds(w), [101, 102, 103, 104, 105, 106, 108, 110], "every open receipt gets one row");
		eq(rows(w.db, "SELECT expense_id, verdict, personal_cents, reasons, read_json FROM receipt_sorts WHERE verdict = 'look' ORDER BY expense_id")
			.map((x) => [x.expense_id, x.verdict, x.personal_cents, x.reasons, x.read_json]),
		[[101, "look", 0, '["DUPLICATE"]', "null"], [102, "look", 0, '["DUPLICATE"]', "null"], [108, "look", 0, '["DUPLICATE"]', "null"]],
		"both copies of the food receipt, and the repair's second copy, are look DUPLICATE with no read");
		eq(w.reads.slice().sort((a, b) => a - b), [103, 104, 105, 106, 110], "only the receipts that are not suspected are read");
		eq(rows(w.db, "SELECT verdict FROM receipt_sorts WHERE expense_id IN (103, 104, 105, 106, 110)").map((x) => x.verdict), Array(5).fill("approve"),
			"a vendor difference, a pair kept on purpose and a Rejected other copy sort as usual");
		ok(w.judged.length === 5 && w.judged.every((j) => j.duplicateSuspected === false), "the rules hear duplicateSuspected false for each receipt read");
		eq([r.duplicates, r.reads, r.look, r.duplicateCheckFailed], [3, 5, 3, 0], "the pass's counts");
		eq(w.pass.status().readsToday, 5, "a suspected pair costs no reads against the day's cap");
		await w.close();

		const z = await world();
		await switchOn(z);
		addReceipt(z, 111);
		addReceipt(z, 112, { ageDays: 1 });
		z.duplicateThrows = true;
		const before = dump(z.db);
		const t = await z.pass.run();
		eq(changedTables(before, dump(z.db)), [], "a duplicate check that throws: no table changes");
		eq([z.reads.length, z.judged.length, t.duplicateCheckFailed, t.picks.map((p) => p.outcome)], [0, 0, 2, ["duplicate_check_failed", "duplicate_check_failed"]],
			"…no read, no judge, each pick says why");
		z.duplicateThrows = false;
		await z.pass.run();
		eq(sortedIds(z), [111, 112], "a later pass sorts both");
		await z.close();
	});

	await section("11. a receipt that fails briefly on every try is a look UNREAD on its 3rd; each try counts against the day", async () => {
		// The stored tries by receipt, or null when there is no table to store them in.
		const tries = (x) => (rows(x.db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'receipt_sort_tries'").length
			? rows(x.db, "SELECT expense_id FROM receipt_sort_tries ORDER BY id").map((r) => r.expense_id) : null);
		const w = await world();
		await switchOn(w, { daysAgo: 10, readsPerPass: 4, readsPerDay: 4 });
		addReceipt(w, 121, { ageDays: 1 });
		addReceipt(w, 122, { ageDays: 2 });
		addReceipt(w, 123, { ageDays: 3 });
		// The newest receipt answers "transient" every time; the others read fine.
		w.readModeFor[121] = "transient";
		for (const n of [1, 2]) {
			const r = await w.pass.run();
			eq([sortedIds(w), r.reads, r.waiting, r.deferred], [[], 1, 1, 2], `pass ${n}: one try, no sort row, the rest wait`);
			eq(w.pass.health.lastSkip, "reader_transient", `pass ${n}: the health says reader_transient`);
			eq(tries(w), Array(n).fill(121), `pass ${n}: the try is stored`);
		}
		eq(w.pass.status().readsToday, 2, "the two tries count as the day's reads");
		const r3 = await w.pass.run();
		eq(w.reads, [121, 121, 121, 122], "pass 3: the 3rd try, then the next receipt is read in the same pass");
		const row = w.db.prepare("SELECT verdict, reasons, read_json FROM receipt_sorts WHERE expense_id = 121").get();
		eq(row && [row.verdict, row.reasons, JSON.parse(row.read_json)], ["look", '["UNREAD"]', { ok: false, error: "failed" }], "pass 3: 121 is recorded as look UNREAD");
		eq(w.db.prepare("SELECT verdict FROM receipt_sorts WHERE expense_id = 122").get(), { verdict: "approve" }, "pass 3: 122 is sorted");
		eq([r3.reads, r3.failedReads, r3.deferred, tries(w)], [2, 1, 1, [121, 121]], "pass 3: three tries plus one read reach the day's cap of 4, so 123 waits");
		const before = dump(w.db);
		const r4 = await w.pass.run();
		eq([r4.reads, r4.deferred, w.pass.status().readsToday], [0, 1, 4], "pass 4: the day's cap holds");
		eq(changedTables(before, dump(w.db)), [], "…and writes nothing");
		w.now = NOW + D;
		await w.pass.run();
		eq(sortedIds(w), [121, 122, 123], "the next day reads 123");
		await w.close();

		// An outage of the whole reader is not one receipt's: no try is stored and none counts toward the 3.
		for (const mode of ["unavailable", "no_key"]) {
			const z = await world();
			await switchOn(z);
			addReceipt(z, 124);
			addReceipt(z, 125, { ageDays: 1 });
			z.readMode = mode;
			const before = dump(z.db);
			for (let n = 0; n < 4; n++) await z.pass.run();
			eq([changedTables(before, dump(z.db)), z.reads, z.pass.status().readsToday], [[], [125, 125, 125, 125], 0], `${mode}: four passes write nothing, store no try and count no read`);
			z.readMode = "transient";
			await z.pass.run();
			eq([sortedIds(z), tries(z)], [[], [125]], `${mode}: a brief failure after it is the receipt's 1st try`);
			await z.close();
		}
	});

	console.log(`\n${passed} passed, ${failures.length} failed`);
	if (failures.length) {
		for (const f of failures) console.log(`  - ${f}`);
		process.exit(1);
	}
}

main().catch((e) => { console.error(e); process.exit(1); });
