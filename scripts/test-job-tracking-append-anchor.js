#!/usr/bin/env node
/**
 * scripts/test-job-tracking-append-anchor.js: where a create route's new Job
 * Tracking row lands, what follows when Google writes it in the wrong place, and
 * the Data Issues list of rows out of place.
 *
 *   §1 lib/sheet-append-landing.js: the anchored range ('Job Tracking'!A:B);
 *      Google's answer read with the tab quoted or not; column A on the row
 *      after the table passes; column X, column U, a row that isn't the next one
 *      and no range at all fail; the words that follow name no other cell and no
 *      person, and leave out a Load ID holding a phone.
 *   §2 lib/job-tracking-stray-rows.js: a row written from X, a row with values
 *      but no Load ID, a clean tab (none), a tab it can't judge, the caps.
 *   §3 the source: both routes append with the anchored range and judge the
 *      answer; no values.append in server.js or lib/ sends a bare tab.
 *   §4 POST /api/data (New Job, the Data Manager's Add Row), lifted
 *      (scripts/lib/availability-world.js): a good answer as today; a misplaced
 *      one gives the audit row, one email, one Super Admin notice and the 500.
 *   §5 POST /api/loads/from-ratecon, lifted whole: the same, and the steps after
 *      the append still run.
 *   §6 GET /api/admin/job-tracking-stray-rows, lifted: the role gate, the list,
 *      the "none" answer, an unreadable sheet, reads only.
 *   §7 the client: the queue's normalizer and registry entry, the section's
 *      read, and the three create screens showing the server's sentence.
 *
 * Made-up loads, people and places only. No network: the availability world's
 * HTTP server listens on 127.0.0.1 for the run only.
 * Run: node scripts/test-job-tracking-append-anchor.js
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const { createRequire } = require("module");
const W = require("./lib/availability-world");
const { closure, liftRoute } = require("./lib/server-lift");
const { schemaDb } = require("./lib/work-days-world");

const ROOT = path.join(__dirname, "..");
const SRC = require("./lib/server-source").serverSource();
const rootRequire = createRequire(path.join(ROOT, "server.js"));
const R = W.createRunner("test-job-tracking-append-anchor");
const { ok, eq, section } = R;

const load = (rel) => { try { return { mod: require(path.join(ROOT, rel)), error: "" }; } catch (e) { return { mod: null, error: e.message }; } };
const LANDING = load("lib/sheet-append-landing.js");
const STRAY = load("lib/job-tracking-stray-rows.js");
const landing = LANDING.mod;
const stray = STRAY.mod;
const read = (rel) => { try { return fs.readFileSync(path.join(ROOT, rel), "utf8"); } catch { return ""; } };
const QUIET = { log() {}, info() {}, warn() {}, error() {} };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "logisx-append-anchor-"));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));

const ANCHOR = "'Job Tracking'!A:B";
const NOTICE_TYPE = "sheet-row-misplaced";
const MAILBOX = "ops@example.invalid";
const POST_HEAD = 'app.post("/api/data", requireRole("Super Admin"), async (req, res) => {';
const RC_HEAD = 'app.post("/api/loads/from-ratecon", requireRole("Super Admin", "Dispatcher"), rateConLimiter, async (req, res) => {';
const STRAY_HEAD = 'app.get("/api/admin/job-tracking-stray-rows", requireRole("Super Admin"), strayRowsLimiter, async (req, res) => {';
const lifted = (head) => { try { return liftRoute(SRC, head); } catch { return ""; } };
const answer = (updatedRange, tableRange) => ({ ...(tableRange ? { tableRange } : {}), updates: { updatedRange } });
const verdictOf = (v) => ({ ok: v.ok, reason: v.reason });
// The person's sentence: saved, in the wrong place, the office told, not to be created again.
const sentenceOk = (s) => /saved in the wrong place/.test(String(s)) && /office has been alerted/.test(String(s)) && /don't create it again/.test(String(s));
const notices = (db) => db.prepare("SELECT * FROM dispatch_notifications WHERE type = ? ORDER BY id").all(NOTICE_TYPE);
const audits = (db, action) => db.prepare("SELECT * FROM audit_trail WHERE action = ? ORDER BY id").all(action);
const detailsOf = (row) => { try { return JSON.parse(row.details); } catch { return {}; } };
const tabOf = (range) => {
	const s = String(range);
	const t = s.lastIndexOf("!") < 0 ? s : s.slice(0, s.lastIndexOf("!"));
	return /^'.*'$/.test(t) ? t.slice(1, -1).replace(/''/g, "'") : t;
};

// ------------------------------------------------------------------ §1 the landing helper
function landingSection() {
	section("§1 lib/sheet-append-landing.js");
	ok("lib/sheet-append-landing.js loads", !!landing, LANDING.error);
	if (!landing) return;
	eq("the anchored range: the tab quoted, columns A and B", landing.anchorRange("Job Tracking"), ANCHOR);
	eq("an apostrophe in a tab name is doubled", landing.anchorRange("O'Neil Loads"), "'O''Neil Loads'!A:B");
	const v = landing.landingVerdict;
	eq("column A on the row after the table, the tab quoted: ok",
		verdictOf(v(answer("'Job Tracking'!A740:Z740", "'Job Tracking'!A1:Z739"))), { ok: true, reason: "" });
	eq("...the tab unquoted: ok", verdictOf(v(answer("Job Tracking!A740:Z740", "Job Tracking!A1:Z739"))), { ok: true, reason: "" });
	eq("...one cell, no table named (nothing to compare the row with): ok", verdictOf(v(answer("Job Tracking!A2"))), { ok: true, reason: "" });
	eq("...a tab name holding \"!\" is read past", verdictOf(v(answer("'Loads!Main'!A5:C5", "'Loads!Main'!A1:C4"))), { ok: true, reason: "" });
	const x = v(answer("'Job Tracking'!X740:AW740", "'Job Tracking'!X739:AW739"));
	eq("written from column X: not ok, named by its first cell", [x.ok, x.reason, x.startCell], [false, "not_column_a", "X740"]);
	const u = v(answer("Job Tracking!U12:AT12", "Job Tracking!U1:AT11"));
	eq("written from column U, the tab unquoted: not ok", [u.ok, u.reason, u.startCell], [false, "not_column_a", "U12"]);
	const gap = v(answer("'Job Tracking'!A745:Z745", "'Job Tracking'!A1:Z739"));
	eq("column A, but not the row after the table: not ok", [gap.ok, gap.reason, gap.expectedRow], [false, "not_next_row", 740]);
	const top = v(answer("'Job Details'!A1:E1"));
	eq("row 1 with no table named (A and B blank everywhere): not ok, over the header row", [top.ok, top.reason, top.startCell], [false, "header_row", "A1"]);
	eq("...and row 1 is refused even beside a table Google names", verdictOf(v(answer("Job Tracking!A1:Z1", "Job Tracking!A1:Z1"))), { ok: false, reason: "header_row" });
	eq("no updatedRange: not ok, nobody can say where it went", verdictOf(v({ updates: {} })), { ok: false, reason: "no_range" });
	eq("...nor any answer at all", verdictOf(v(null)), { ok: false, reason: "no_range" });
	eq("...nor a range with no cells", verdictOf(v(answer("Job Tracking"))), { ok: false, reason: "no_range" });
	eq("parseRange reads one cell", landing.parseRange("Job Tracking!C3"), { startColumn: "C", startRow: 3, endColumn: "C", endRow: 3 });

	const rep = landing.misplacedReport({ sheet: "Job Tracking", loadId: "771200301", verdict: x });
	eq("the 500's body: a plain sentence and its code", [sentenceOk(rep.answer.error), rep.answer.code], [true, "SHEET_ROW_MISPLACED"]);
	eq("the email's subject names the load and the tab", rep.email.subject, "Load 771200301 was saved in the wrong place in Job Tracking");
	ok("...its body the cells Google named", rep.email.html.includes("X740") && rep.email.html.includes("X740:AW740") && rep.email.html.includes("X739:AW739"), rep.email.html);
	eq("the notice is the Super Admin type, and its metadata names no load (a tap opens no load page)",
		[rep.notice.type, Object.keys(rep.notice.metadata).sort()], [NOTICE_TYPE, ["reason", "sheet", "updatedRange"]]);
	ok("...its body says where Google wrote it and that nothing was moved", /X740/.test(rep.notice.body) && /Nothing was moved/.test(rep.notice.body), rep.notice.body);
	eq("the audit row holds the tab, the Load ID and the range", [detailsOf(rep.audit).sheet, detailsOf(rep.audit).loadId, detailsOf(rep.audit).updatedRange],
		["Job Tracking", "771200301", "'Job Tracking'!X740:AW740"]);
	const phone = landing.misplacedReport({ sheet: "Job Tracking", loadId: "555-010-0142", verdict: x });
	ok("a Load ID holding a phone stays out of the email and the notice",
		![phone.email.subject, phone.email.html, phone.notice.title, phone.notice.body].some((t) => t.includes("555-010-0142")), phone.email.subject);
	eq("...and is kept in the audit row", detailsOf(phone.audit).loadId, "555-010-0142");
	const wrongRow = landing.misplacedReport({ sheet: "Job Tracking", loadId: "771200301", verdict: gap });
	ok("column A on the wrong row: the sentence doesn't claim the load is hidden, and the notice names the row to check",
		sentenceOk(wrongRow.answer.error) && !/won't show/.test(wrongRow.answer.error) && /row 745/.test(wrongRow.notice.body), `${wrongRow.answer.error} | ${wrongRow.notice.body}`);
	const header = landing.misplacedReport({ sheet: "Job Tracking", loadId: "771200301", verdict: top });
	ok("over the header row: the sentence and the notice say so",
		sentenceOk(header.answer.error) && /over its header row/.test(header.answer.error) && /over the header row/.test(header.notice.body), `${header.answer.error} | ${header.notice.body}`);
	const none = landing.misplacedReport({ sheet: "Job Tracking", loadId: "771200301", verdict: v({ updates: {} }) });
	ok("no range: the sentence says the sheet didn't say where", /didn't say where/.test(none.answer.error) && /don't create it again/.test(none.answer.error), none.answer.error);
	const other = landing.misplacedReport({ sheet: "Payments Table", loadId: "", verdict: x });
	eq("another tab: a row, not a load", [/^The row was saved in the wrong place/.test(other.answer.error), /don't add it again/.test(other.answer.error), other.email.subject],
		[true, true, "A new row was saved in the wrong place in Payments Table"]);
	const odd = landing.misplacedReport({ sheet: "Loads\r\nBcc: someone@example.invalid <b>", loadId: "", verdict: x });
	ok("a tab name can't break the subject line or the email's markup", !/[\r\n]/.test(odd.email.subject) && odd.email.html.includes("&lt;b&gt;") && !odd.email.html.includes("<b>Bcc"), odd.email.subject);
}

// ------------------------------------------------------------------ §2 the finder
function strayLibSection() {
	section("§2 lib/job-tracking-stray-rows.js");
	ok("lib/job-tracking-stray-rows.js loads", !!stray, STRAY.error);
	if (!stray) return;
	const H = W.HEADERS;
	const loadRow = (id) => W.jtRow({ id, status: "Unassigned" });
	// A load written 23 columns right: Contract ID in X, its Load ID in Y, its Payment in AL.
	const shifted = [...Array(23).fill(""), ...loadRow("771200401")];
	const noId = W.jtRow({ id: "" });
	const noted = [...loadRow("771200402"), "", "a note past the last column"];
	const r = stray.findStrayRows([H, loadRow("771200400"), shifted, [], noId, noted]);
	eq("a row written from X: listed with its row, its columns and the load number found in Y",
		r.rows[0] && [r.rows[0].row, r.rows[0].columns[0], r.rows[0].columns[r.rows[0].columns.length - 1], r.rows[0].loadIdLike, r.rows[0].loadIdLikeColumn, r.rows[0].pastHeaders, r.rows[0].noLoadId],
		[3, "X", "AL", "771200401", "Y", true, true]);
	eq("a row with values but no Load ID: listed, nothing past the headers", r.rows[1] && [r.rows[1].row, r.rows[1].pastHeaders, r.rows[1].noLoadId, r.rows[1].loadIdLike], [5, false, true, ""]);
	eq("a load with a value past the last column: listed with its own Load ID", r.rows[2] && [r.rows[2].row, r.rows[2].loadId, r.rows[2].pastHeaders, r.rows[2].noLoadId], [6, "771200402", true, false]);
	eq("the blank row and the clean load are not listed; the tab's shape is said", [r.total, r.rows.length, r.lastHeaderColumn, r.loadIdColumn, r.rowsScanned], [3, 3, "Z", "B", 5]);
	ok("no cell is returned but the Load ID and the load number found", !JSON.stringify(r).includes("Dry van") && !JSON.stringify(r).includes("C-771200401") && !JSON.stringify(r).includes("$1,500.00"));
	const clean = stray.findStrayRows([H, loadRow("771200410"), loadRow("771200411")]);
	eq("a clean tab: none", [clean.readable, clean.rows, clean.total, clean.truncated], [true, [], 0, false]);
	const shape = stray.findStrayRows([["Contract ID", "Driver"], ["C-1", "Test Driver"]]);
	eq("a tab with no Load ID column is not judged, never read as clean", [shape.readable, shape.code], [false, "JOB_TRACKING_SHAPE"]);
	eq("...nor one with no header row", stray.findStrayRows([]).readable, false);
	const many = stray.findStrayRows([H, ...Array.from({ length: stray.MAX_ROWS + 5 }, () => noId)]);
	eq("past the cap: the list stops, the count doesn't", [many.rows.length, many.total, many.truncated], [stray.MAX_ROWS, stray.MAX_ROWS + 5, true]);
	const wide = stray.findStrayRows([H, [...Array(stray.MAX_COLUMNS + 10)].map(() => "x")]);
	eq("a very wide row: its columns listed to the cap, all of them counted", [wide.rows[0].columns.length, wide.rows[0].columnCount], [stray.MAX_COLUMNS, stray.MAX_COLUMNS + 10]);
}

// ------------------------------------------------------------------ §3 the source
function appendCalls(text, file) {
	const out = [];
	const re = /\.values\.append\(/g;
	let m;
	while ((m = re.exec(text))) {
		const lineStart = text.lastIndexOf("\n", m.index) + 1;
		if (text.slice(lineStart, m.index).includes("//")) continue;
		const r = /\n\s*range:\s*([^\n]*)/.exec(text.slice(m.index, m.index + 600));
		out.push({ file, range: r ? r[1].trim() : "(no range)" });
	}
	return out;
}
function sourceSection() {
	section("§3 the source: both routes append with the anchored range; no bare tab is appended to");
	const post = lifted(POST_HEAD);
	const rc = lifted(RC_HEAD);
	ok("POST /api/data appends to the tab it resolved, anchored on A:B", post.includes("range: sheetAppendLanding.anchorRange(sheetName),"));
	ok("POST /api/loads/from-ratecon appends to Job Tracking, anchored on A:B", rc.includes('range: sheetAppendLanding.anchorRange("Job Tracking"),'));
	const libs = fs.readdirSync(path.join(ROOT, "lib")).filter((f) => /\.(c|m)?js$/.test(f));
	const calls = [...appendCalls(SRC, "the server's source"), ...libs.flatMap((f) => appendCalls(read(`lib/${f}`), `lib/${f}`))];
	ok("every values.append in server.js and lib/ sends the anchored range, none a bare tab",
		calls.length === 2 && calls.every((c) => /^sheetAppendLanding\.anchorRange\(/.test(c.range)), JSON.stringify(calls));
	const at = (s, needle) => s.indexOf(needle);
	ok("POST /api/data judges Google's answer after the append, and answers the 500 before its success",
		at(post, "sheetAppendLanding.landingVerdict(response.data)") > at(post, "await sheets.spreadsheets.values.append(")
		&& at(post, "if (misplaced) return res.status(500).json(misplaced);") > at(post, "landingVerdict(") && at(post, "if (misplaced) return") < at(post, "success: true"));
	ok("from-ratecon judges it after the append; the steps after still run, then the 500",
		at(rc, "sheetAppendLanding.landingVerdict(appendResp.data)") > at(rc, "await sheets.spreadsheets.values.append(")
		&& at(rc, "res.status(500).json(misplaced);") > at(rc, 'upsertByKey("Payments Table"') && at(rc, "res.status(500).json(misplaced);") < at(rc, "success: true"));
	const types = (SRC.match(/\nconst SUPER_ADMIN_ONLY_NOTICE_TYPES = Object\.freeze\(\[[^\]\n]*\]\);/) || [""])[0];
	ok("the misplaced-row notice is a Super Admin-only notice type", types.includes(`"${NOTICE_TYPE}"`) && (!landing || landing.NOTICE_TYPE === NOTICE_TYPE), types);
}

// ------------------------------------------------------------------ §4 POST /api/data
const URL_JT = "/api/data?sheet=Job%20Tracking";
// A new load as New Job sends it: dates in an open month, so the append's month guard lets it through.
const newRow = (id) => W.jtRow({ id, pickup: "10/20/2026 08:00", dropoff: "10/21/2026 17:00", status: "Unassigned", assigned: "10/15/2026" });
// The world's append, answering `answerFor(row number)` as Google would.
function misplace(w, answerFor) {
	const tab = w.sheet.tabs["Job Tracking"];
	w.sheet.api.spreadsheets.values.append = async ({ range, requestBody }) => {
		for (const r of requestBody.values) tab.push(r.map((c) => (c == null ? "" : String(c))));
		w.sheet.log.writes.push({ range, values: requestBody.values, append: true });
		return { data: answerFor(tab.length) };
	};
}
const ranges = (w) => w.sheet.log.writes.filter((x) => x.append).map((x) => x.range);
const misplacedEmits = (emits) => emits.filter((e) => e.event === "dispatch-notification" && e.payload && e.payload.type === NOTICE_TYPE).map((e) => e.room);

async function postDataSection() {
	section("§4 POST /api/data (New Job, the Data Manager's Add Row), lifted");
	{
		const w = await W.startWorld({ routes: ["dataPost"] });
		const r = await w.call("POST", URL_JT, { body: { values: newRow("771200501") } });
		eq("a good answer: 200 as today, the append sent to 'Job Tracking'!A:B, no misplaced row, no email, no notice",
			[r.status, r.body && r.body.success, ranges(w), audits(w.db, "create_sheet_row").length, audits(w.db, "create_sheet_row_misplaced").length, w.emails.length, notices(w.db).length],
			[200, true, [ANCHOR], 1, 0, 0, 0]);
		await w.close();
	}
	{
		const w = await W.startWorld({ routes: ["dataPost"] });
		misplace(w, (n) => answer(`'Job Tracking'!X${n}:AW${n}`, `'Job Tracking'!X1:AW${n - 1}`));
		const r = await w.call("POST", URL_JT, { body: { values: newRow("771200502") } });
		eq("written from X: 500 with the code, and the sentence says it was saved in the wrong place and the office was alerted",
			[r.status, r.body && r.body.code, sentenceOk(r.body && r.body.error)], [500, "SHEET_ROW_MISPLACED", true]);
		const mis = audits(w.db, "create_sheet_row_misplaced");
		const d = mis[0] ? detailsOf(mis[0]) : {};
		eq("the create_sheet_row row stays and one create_sheet_row_misplaced row joins it: who, the tab, Google's range, the Load ID",
			[audits(w.db, "create_sheet_row").length, mis.length, mis[0] && mis[0].username, d.sheet, d.updatedRange, d.loadId],
			[1, 1, "super_admin", "Job Tracking", "'Job Tracking'!X6:AW6", "771200502"]);
		eq("one email, to the alert mailbox, naming the load", w.emails.map((e) => [e.to, e.subject]), [[MAILBOX, "Load 771200502 was saved in the wrong place in Job Tracking"]]);
		const html = (w.emails[0] && w.emails[0].html) || "";
		ok("...and no other cell of the row, and no person", html.includes("X6:AW6") && !html.includes("Dry van") && !html.includes("C-771200502") && !html.includes("$1,500.00") && !html.includes("super_admin"), html);
		eq("one Super Admin notice, stored and sent live to the super-admin room only", [notices(w.db).length, misplacedEmits(w.emits)], [1, ["super-admin"]]);
		await w.close();
	}
	{
		const w = await W.startWorld({ routes: ["dataPost"] });
		misplace(w, () => answer("'Job Tracking'!A9:Z9", "'Job Tracking'!A1:Z5"));
		const r = await w.call("POST", URL_JT, { body: { values: newRow("771200503") } });
		const mis = audits(w.db, "create_sheet_row_misplaced");
		eq("column A but not the row after the table: 500, audited as not the next row, one email, one notice",
			[r.status, mis.length && detailsOf(mis[0]).reason, w.emails.length, notices(w.db).length], [500, "not_next_row", 1, 1]);
		await w.close();
	}
	{
		const w = await W.startWorld({ routes: ["dataPost"] });
		misplace(w, () => answer("'Job Tracking'!A1:Z1"));
		const r = await w.call("POST", URL_JT, { body: { values: newRow("771200505") } });
		const mis = audits(w.db, "create_sheet_row_misplaced");
		eq("row 1 with no table named: 500, audited as over the header row, one email, one notice",
			[r.status, mis.length && detailsOf(mis[0]).reason, w.emails.length, notices(w.db).length], [500, "header_row", 1, 1]);
		await w.close();
	}
	{
		const w = await W.startWorld({ routes: ["dataPost"] });
		misplace(w, () => ({ updates: {} }));
		const r = await w.call("POST", URL_JT, { body: { values: newRow("771200504") } });
		eq("no range in Google's answer: 500 saying the sheet didn't say where, audited, one email, one notice",
			[r.status, /didn't say where/.test(r.body && r.body.error), audits(w.db, "create_sheet_row_misplaced").length, w.emails.length, notices(w.db).length],
			[500, true, 1, 1, 1]);
		await w.close();
	}
}

// ------------------------------------------------------------------ §5 POST /api/loads/from-ratecon
const RC_PROVIDED = ["app", "db", "fs", "path", "require", "console", "process", "requireRole", "rateConLimiter", "io", "notifyChange",
	"upsertLoadCoordsStmt", "getSheets", "getDrive", "geocodeAddress", "jtCacheInvalidate", "SPREADSHEET_ID", "GOOGLE_MAPS_API_KEY",
	"RATECON_DRIVE_FOLDER_ID", "DATA_DIR", "fetch", "driverInstructions", "deletedLoadRestore", "sendEmail"];
let RC_TEXT = "";
let RC_ERROR = "";
try { RC_TEXT = closure(SRC, { routes: [RC_HEAD], provided: RC_PROVIDED, denied: ["server", "auth", "google", "sheetsClient", "transporter"] }).text; }
catch (e) { RC_ERROR = e.message; }

// The route over a fresh database and sheet; `answerFor(row number)` is Google's answer to the append.
function rateCon(answerFor) {
	const db = schemaDb();
	const tabs = {
		"Job Tracking": [W.HEADERS.slice()],
		"Payments Table": [["Contract ID", " Job ID", "Invoice Number", "Payment Amount"]],
		"Job Details": [["", "Distance", "Rate Per Mile", "Details", "Payment"]],
	};
	const appends = [];
	const updates = [];
	const sheets = { spreadsheets: { values: {
		get: async ({ range }) => ({ data: { values: (tabs[tabOf(range)] || []).map((r) => r.slice()) } }),
		append: async ({ range, requestBody }) => {
			appends.push(range);
			const rows = tabs[tabOf(range)];
			rows.push(requestBody.values[0].slice());
			return { data: answerFor(rows.length) };
		},
		update: async ({ range }) => { updates.push(range); return { data: {} }; },
		batchUpdate: async () => ({ data: {} }),
	} } };
	const emails = [];
	const emits = [];
	const routes = {};
	const deps = {
		app: { post: (p, ...h) => { routes[p] = h[h.length - 1]; } },
		db, fs, path, require: rootRequire, console: QUIET,
		process: { env: { GMAIL_USER: MAILBOX, GMAIL_APP_PASSWORD: "app-password-under-test" } },
		requireRole: () => (req, res, next) => next(), rateConLimiter: (req, res, next) => next(),
		io: { to: (room) => ({ emit: (event, payload) => emits.push({ room, event, payload }), except: () => ({ emit() {} }) }), emit() {} },
		notifyChange() {}, upsertLoadCoordsStmt: { run() {} },
		getSheets: async () => sheets, getDrive: async () => { throw new Error("no Drive in a test"); },
		geocodeAddress: async () => null, jtCacheInvalidate() {}, SPREADSHEET_ID: "sheet-under-test", GOOGLE_MAPS_API_KEY: "",
		RATECON_DRIVE_FOLDER_ID: "", DATA_DIR: fs.mkdtempSync(path.join(tmp, "data-")), fetch: async () => { throw new Error("no network in a test"); },
		driverInstructions: { annotateDashboardRows() {}, afterDropzone() { return null; } },
		deletedLoadRestore: { onCreate: () => null, clearBeforeAppend: () => null },
		sendEmail: async (to, subject, html) => { emails.push({ to, subject, html }); return true; },
	};
	new Function(...RC_PROVIDED, `"use strict";\n${RC_TEXT}`)(...RC_PROVIDED.map((n) => deps[n]));
	const post = async (loadNumber) => {
		const out = { status: 200, body: null };
		const closers = [];
		const res = { status(c) { out.status = c; return res; }, json(b) { out.body = b; return res; }, on(ev, fn) { if (ev === "close") closers.push(fn); } };
		const fields = { "Load Number": loadNumber, Rate: "$1,250.00", "Broker Name": "Example Brokerage Test",
			"Pickup Address": "100 Test Way, Dallas, TX 75201", "Drop-off Address": "200 Sample Rd, Austin, TX 78701" };
		await routes["/api/loads/from-ratecon"]({ body: { fields, pdfBase64: "", fileName: "" }, session: { user: { id: 1, role: "Super Admin", username: "super_admin" } } }, res);
		for (const fn of closers) fn();
		return out;
	};
	return { post, db, appends, updates, emails, emits };
}

async function rateConSection() {
	section("§5 POST /api/loads/from-ratecon, lifted whole");
	ok("from-ratecon lifts", !!RC_TEXT, RC_ERROR);
	if (!RC_TEXT) return;
	{
		const w = rateCon((n) => answer(`'Job Tracking'!A${n}:Z${n}`, `'Job Tracking'!A1:Z${n - 1}`));
		const r = await w.post("771200601");
		eq("a good answer: 200 as today, the append sent to 'Job Tracking'!A:B, no misplaced row, no email, no notice",
			[r.status, r.body && r.body.success, r.body && r.body.rowIndex, w.appends, audits(w.db, "create_sheet_row_misplaced").length, w.emails.length, notices(w.db).length],
			[200, true, 2, [ANCHOR], 0, 0, 0]);
	}
	{
		const w = rateCon((n) => answer(`Job Tracking!A${n}:Z${n}`));
		const r = await w.post("771200602");
		eq("...the tab unquoted in Google's answer, no table named: 200, the append anchored, no email",
			[r.status, r.body && r.body.success, w.appends, w.emails.length], [200, true, [ANCHOR], 0]);
	}
	{
		const w = rateCon((n) => answer(`'Job Tracking'!X${n}:AW${n}`, `'Job Tracking'!X1:AW${n - 1}`));
		const r = await w.post("771200603");
		eq("written from X: 500 with the code and the sentence", [r.status, r.body && r.body.code, sentenceOk(r.body && r.body.error)], [500, "SHEET_ROW_MISPLACED", true]);
		const mis = audits(w.db, "create_sheet_row_misplaced");
		const d = mis[0] ? detailsOf(mis[0]) : {};
		eq("one create_sheet_row_misplaced row: who, the tab, Google's range, the Load ID",
			[mis.length, mis[0] && mis[0].username, d.sheet, d.updatedRange, d.loadId], [1, "super_admin", "Job Tracking", "'Job Tracking'!X2:AW2", "771200603"]);
		eq("one email to the alert mailbox, one notice stored, sent live to the super-admin room only",
			[w.emails.map((e) => e.to), notices(w.db).length, misplacedEmits(w.emits)], [[MAILBOX], 1, ["super-admin"]]);
		ok("...the email names no broker and no other cell", w.emails[0] && !/Example Brokerage Test|1,250|Test Way|Sample Rd/.test(w.emails[0].html + w.emails[0].subject), w.emails[0] && w.emails[0].html);
		eq("the 500 comes after the steps that follow the append: the Payments Table and Job Details rows, the load's own audit row",
			[r.status, w.updates.map(tabOf).sort(), audits(w.db, "create_load_ratecon").length], [500, ["Job Details", "Payments Table"], 1]);
	}
	{
		const w = rateCon((n) => answer(`'Job Tracking'!U${n}:AT${n}`, `'Job Tracking'!U1:AT${n - 1}`));
		const r = await w.post("771200604");
		eq("written from U: 500, audited, one email", [r.status, audits(w.db, "create_sheet_row_misplaced").length, w.emails.length], [500, 1, 1]);
	}
}

// ------------------------------------------------------------------ §6 the Data Issues route
const STRAY_PROVIDED = ["app", "require", "console", "process", "getSheets", "SPREADSHEET_ID", "strayRowsLimiter"];
let STRAY_TEXT = "";
let STRAY_ERROR = "";
try { STRAY_TEXT = closure(SRC, { routes: [STRAY_HEAD], provided: STRAY_PROVIDED, denied: ["server", "io", "db"] }).text; }
catch (e) { STRAY_ERROR = e.message; }

function strayRoute(values, { fail = false } = {}) {
	const calls = [];
	const sheets = { spreadsheets: { values: { get: async (p) => { calls.push(p.range); if (fail) throw new Error("made-up Sheets outage"); return { data: { values } }; } } } };
	const chains = {};
	const deps = {
		app: { get: (p, ...chain) => { chains[p] = chain; } }, require: rootRequire, console: QUIET, process: { env: {} },
		getSheets: async () => sheets, SPREADSHEET_ID: "sheet-under-test", strayRowsLimiter: (req, res, next) => next(),
	};
	new Function(...STRAY_PROVIDED, `"use strict";\n${STRAY_TEXT}`)(...STRAY_PROVIDED.map((n) => deps[n]));
	const chain = chains["/api/admin/job-tracking-stray-rows"];
	const run = async (user) => {
		const req = { method: "GET", query: {}, params: {}, body: {}, headers: {}, session: user ? { user } : {} };
		const res = { statusCode: 200, body: undefined, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
		for (const mw of chain.slice(0, -1)) {
			let nexted = false;
			await mw(req, res, () => { nexted = true; });
			if (!nexted) return { status: res.statusCode, body: res.body };
		}
		await chain[chain.length - 1](req, res, () => {});
		return { status: res.statusCode, body: res.body };
	};
	return { run, calls };
}

async function strayRouteSection() {
	section("§6 GET /api/admin/job-tracking-stray-rows, lifted");
	ok("the route lifts", !!STRAY_TEXT, STRAY_ERROR);
	if (!STRAY_TEXT) return;
	const H = W.HEADERS;
	const shifted = [...Array(23).fill(""), ...W.jtRow({ id: "771200701" })];
	const sheet = [H, W.jtRow({ id: "771200700" }), shifted, W.jtRow({ id: "" })];
	const sa = { id: 1, role: "Super Admin", username: "super_admin" };
	{
		const s = strayRoute(sheet);
		const r = await s.run(sa);
		eq("a Super Admin: 200, the row written from X and the row with no Load ID",
			[r.status, r.body && r.body.total, r.body && r.body.rows.map((x) => [x.row, x.loadIdLike, x.pastHeaders, x.noLoadId])],
			[200, 2, [[3, "771200701", true, true], [4, "", false, true]]]);
		eq("...from one read of the whole tab", s.calls, ["Job Tracking"]);
	}
	for (const [label, user, code] of [["a Dispatcher", { id: 2, role: "Dispatcher", username: "dispatch_t" }, 403], ["a Driver", { id: 10, role: "Driver", username: "drv_test" }, 403],
		["an Investor", { id: 5, role: "Investor", username: "inv_test" }, 403], ["no session", null, 401]]) {
		const s = strayRoute(sheet);
		const r = await s.run(user);
		eq(`${label}: ${code}, and the sheet isn't read`, [r.status, s.calls.length], [code, 0]);
	}
	{
		const r = await strayRoute([H, W.jtRow({ id: "771200710" })]).run(sa);
		eq("a clean tab: 200 with none", [r.status, r.body && r.body.rows, r.body && r.body.total], [200, [], 0]);
	}
	{
		const r = await strayRoute(sheet, { fail: true }).run(sa);
		eq("an unreadable sheet: 502 in plain words, no stack", [r.status, r.body && r.body.error], [502, "The Job Tracking sheet couldn't be read. Try again."]);
	}
	{
		const r = await strayRoute([["Contract ID", "Driver"], ["C-1", "Test Driver"]]).run(sa);
		eq("a tab with no Load ID column: 502, never \"none\"", [r.status, r.body && r.body.code], [502, "JOB_TRACKING_SHAPE"]);
	}
	const route = lifted(STRAY_HEAD);
	ok("the route only reads: no Sheets write in it", !!route && !/\.(append|update|batchUpdate|clear)\(/.test(route));
	ok("its limiter is mounted after the role gate", route.startsWith('app.get("/api/admin/job-tracking-stray-rows", requireRole("Super Admin"), strayRowsLimiter,'));
}

// ------------------------------------------------------------------ §7 the client
async function clientSection() {
	section("§7 the client");
	let m = null;
	try { m = await import(pathToFileURL(path.join(ROOT, "client", "src", "lib", "dataIssues.js")).href); } catch (e) { ok("client/src/lib/dataIssues.js loads", false, e.message); }
	if (m) {
		const q = (m.ISSUE_QUEUES || []).find((x) => x.key === "jtrows");
		ok("the queue is registered last, loads on mount, with its own clear phrase",
			!!q && m.ISSUE_QUEUES[m.ISSUE_QUEUES.length - 1] === q && !q.manual && q.clear === "no Job Tracking row is out of place");
		ok("strayRowsReport is exported", typeof m.strayRowsReport === "function");
		if (typeof m.strayRowsReport === "function") {
			eq("no answer is null, never \"none\"", m.strayRowsReport(null), null);
			eq("an empty list reads as none", m.strayRowsReport({ rows: [], total: 0 }).rows, []);
			const cols = ["X", "Y", "Z", "AA", "AB", "AC", "AD", "AE", "AF", "AG", "AH", "AI", "AJ", "AK", "AL", "AM", "AN", "AO", "AP", "AQ", "AR", "AS", "AT", "AU", "AV", "AW"];
			const rep = m.strayRowsReport({
				rows: [
					{ row: 739, columns: cols, columnCount: 26, loadId: "", loadIdLike: "771200401", loadIdLikeColumn: "Y", pastHeaders: true, noLoadId: true },
					{ row: 741, columns: ["A", "C", "L", "O"], columnCount: 4, loadId: "", loadIdLike: "", loadIdLikeColumn: "", pastHeaders: false, noLoadId: true },
				],
				total: 2, truncated: false, lastHeaderColumn: "Z",
			});
			eq("a row written from X reads as one run, with the load number found",
				[rep.rows[0].row, rep.rows[0].columnsText, rep.rows[0].loadIdText, rep.rows[0].whyText],
				[739, "X–AW", "none; 771200401 in column Y", "values past the last column and no Load ID"]);
			eq("a row with values but no Load ID", [rep.rows[1].columnsText, rep.rows[1].loadIdText, rep.rows[1].whyText], ["A, C, L, O", "none", "no Load ID"]);
			eq("the server's count leads, and held-back columns are counted", [rep.total, m.columnsText(["A", "B"], 3)], [2, "A–B and 3 more"]);
		}
	}
	const view = read("client/src/views/DataIssuesView.vue");
	ok("Data Issues reads the list on mount, beside the other checks",
		/const loadStrayRows = \(\) => fetchQueue\('jtrows', '\/api\/admin\/job-tracking-stray-rows'\)/.test(view) && /loadPeriodLock\(\), loadStrayRows\(\)\]\)/.test(view));
	ok("...in its own section, through the shared status box (\"All clear\" when there is none)", /<QueueStatus\s+:state="st\.jtrows"\s+:clear="Q\.jtrows\.clear"/.test(view));

	// The three create screens, against the server's own 500.
	const body = landing ? landing.misplacedReport({ sheet: "Job Tracking", loadId: "771200301", verdict: landing.landingVerdict(answer("'Job Tracking'!X9:AW9")) }).answer : null;
	ok("the server's misplaced answer carries the code the screens test", !!body && body.code === "SHEET_ROW_MISPLACED");
	const code = "SHEET_ROW_MISPLACED";
	// Each create screen closes on that code (a retry's duplicate check reads column B and can't see
	// the shifted row) and shows the server's sentence for 15 s, ahead of its own error text.
	const branch = (src) => {
		const at = src.indexOf(`if (err && err.code === '${code}') {`);
		return at < 0 ? { at, text: "" } : { at, text: src.slice(at, src.indexOf("\n    }\n", at)) };
	};
	const dm = read("client/src/views/DataManagerView.vue");
	const dmB = branch(dm);
	ok("Data Manager: on that code the Add form closes and the server's sentence shows for 15 s",
		/showModal\.value = false\s*\n\s*toast\(err\.message, 'error', 15000\)\s*\n\s*return/.test(dmB.text) && dmB.at < dm.indexOf("toast((err && err.message) || 'Failed to add row', 'error')"), dmB.text);
	const nj = read("client/src/views/NewJobView.vue");
	const njB = branch(nj);
	ok("New Job: on that code the form closes (back to the dashboard) and the server's sentence shows for 15 s",
		/toast\(err\.message, 'error', 15000\)\s*\n\s*router\.push\('\/dashboard'\)\s*\n\s*return/.test(njB.text) && njB.at > 0 && njB.at < nj.indexOf("errorMsg.value = err.message || 'Failed to create job.'"), njB.text);
	const rc = read("client/src/components/shared/RateConReviewModal.vue");
	const rcB = branch(rc);
	ok("the rate-con review: on that code it closes and the server's sentence shows for 15 s",
		/toast\(err\.message, 'error', 15000\)\s*\n\s*emit\('update:open', false\)\s*\n\s*return/.test(rcB.text) && rcB.at > 0 && rcB.at < rc.indexOf("submitError.value = messageFor(err)"), rcB.text);
}

(async () => {
	try {
		landingSection();
		strayLibSection();
		sourceSection();
		await R.guard("§4 POST /api/data", postDataSection);
		await R.guard("§5 from-ratecon", rateConSection);
		await R.guard("§6 the Data Issues route", strayRouteSection);
		await R.guard("§7 the client", clientSection);
	} finally {
		await R.finish();
	}
})();
