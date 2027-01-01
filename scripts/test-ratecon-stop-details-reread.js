#!/usr/bin/env node
/**
 * scripts/test-ratecon-stop-details-reread.js: rate-con stop details for loads created without them: the
 * emailed rate cons' sweep, and the re-read of loads in progress (Preview, Apply).
 *
 *   §1 the rules: which loads the re-read reads (not delivered, Assigned Date in an open month, no date in a
 *      closed month, no record yet), what a reading may keep, Apply's body, the CSV.
 *   §2 the budget, shared by the re-read and the sweep: 6 readings every 15 minutes, 60 a day, one call per
 *      rate con; paused 30 minutes after a 429 (then 60), and while load ingestion met one.
 *   §3 Preview, with the switch off: only eligible loads are read (a delivered load, a closed month's and an
 *      unassigned one never downloaded or read); every reading pending, no record written, nothing served to
 *      dispatch or a driver; the reasons; never a rate con read twice; the CSV.
 *   §4 Apply: only the loads chosen, add-only, one audited system change per load and the Apply's own row;
 *      skips a load that gained a record, was delivered, fell in a closed month, got a newer rate con or a
 *      reading after the preview shown; idempotent; nothing else written; records kept with the switch off
 *      are served only once it is on; the Apply log entry on the panel.
 *   §5 the emailed rate cons' sweep: off with the switch off; on, only a new file of an open load first seen
 *      after the switch went on with no record, kept masked and audited; never read twice; a file waiting
 *      for its load; the shared budget.
 *   §6 the routes and the wiring: Super Admin only (401/403), same-origin writes, the deny list, the timer.
 *   §7 file names, the CSV's contact, an unreadable folder, an old month.
 *   §8 every reading is the stop details' own call (server.js's rateconStopDetailsReader), never the
 *      24-field extractor: one request per rate con, the stop-details request; a refused key pauses.
 *
 * Every world runs server.js's own wiring block as written, with server.js's requireRole,
 * refuseCrossOrigin, logAudit, loadIdFor and month rules lifted, and server.js's own stop-details reader
 * built as written, over HTTP on 127.0.0.1; Drive, Gemini's HTTP answers and the sheet are fakes.
 * Made-up loads, places, numbers and people only; the deny value is invented.
 *   node scripts/test-ratecon-stop-details-reread.js
 *   SERVER_ROOT=<a copy of a base checkout> node scripts/test-ratecon-stop-details-reread.js   # a base: fails
 */
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createRequire } = require("module");
const Database = require("better-sqlite3");
const express = require("express");
const { closure } = require("./lib/server-lift");

const HERE = path.join(__dirname, "..");
const ROOT = process.env.SERVER_ROOT ? path.resolve(process.env.SERVER_ROOT) : HERE;
const SRC = require("./lib/server-source").serverSource();
const hereRequire = createRequire(path.join(HERE, "server.js"));
const load = (rel) => { try { return require(path.join(ROOT, rel)); } catch { return null; } };

let pass = 0;
const failures = [];
function ok(name, cond, detail) {
	if (cond) { pass++; return true; }
	failures.push(name);
	console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
	return false;
}
function eq(name, actual, expected) {
	const a = JSON.stringify(actual);
	const e = JSON.stringify(expected);
	return ok(name, a === e, `expected ${e}, got ${a}`);
}
const section = (t) => console.log(`\n── ${t}`);
async function guard(name, fn) {
	try { await fn(); } catch (err) { ok(name, false, `threw: ${err && err.stack ? err.stack.split("\n").slice(0, 3).join(" | ") : err}`); }
}

const rules = load("lib/ratecon-stop-details-reread.js");
const rrLib = load("lib/ratecon-stop-details-reread-runtime.js");
const sdLib = load("lib/ratecon-stop-details.js");
const sdRuntime = load("lib/ratecon-stop-details-runtime.js");
const diRuntime = load("lib/driver-instructions-runtime.js");
const di = load("lib/driver-instructions.js");
const rateconNormalize = load("lib/ratecon-normalize.js");

const QUIET = { log() {}, info() {}, warn() {}, error() {} };
// Invented: the deny-list value, the folder, n8n's account.
const DENY = "88812345";
const FOLDER = "qa-folder-1234567";
const UPLOADER = "n8n-qa@example.invalid";
const WITHHELD_RE = /broker|phone|e-?mail|contact|\bfax\b|mobile|\bcell\b/i;
const SA = { id: 1, username: "qa_super_admin", role: "Super Admin" };
const DISP = { id: 2, username: "qa_dispatcher", role: "Dispatcher" };
const DRIVER = { id: 3, username: "qa_driver", role: "Driver", driverName: "Driver QA One" };
const INVESTOR = { id: 4, username: "qa_investor", role: "Investor" };
const T0 = Date.parse("2026-12-10T15:00:00.000Z");
const MIN = 60 * 1000;
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const hasDeny = (v) => JSON.stringify(v == null ? "" : v).replace(/\D/g, "").includes(DENY);

// ------------------------------------------------------------------ made-up loads and rate cons
const HEADERS = ["Load ID", "Driver", "Job Status", "Assigned Date", "Pickup Info", "Pickup Address", "Pickup Appointment", "Drop-off Info",
	"Drop-off Address", "Drop-off Appointment", "Payment", "Broker Contact Name", "Phone Number", "Email"];
const puOf = (id) => `48201${id.replace(/\D/g, "").slice(-5)}`;
function loadRow(id, o = {}) {
	return {
		"Load ID": id, Driver: o.driver ?? "Driver QA One", "Job Status": o.status ?? "In Transit", "Assigned Date": o.assigned ?? "12/02/2026",
		"Pickup Info": `Test Mill REF/PU#: ${puOf(id)}`, "Pickup Address": "100 Test Mill Rd, Springfield, IL 62701",
		"Pickup Appointment": o.pickupAppt ?? "12/04/2026 08:00", "Drop-off Info": "Sample Box Plant", "Drop-off Address": "200 Sample Ave, Riverton, WY 82501",
		"Drop-off Appointment": o.dropAppt ?? "12/06/2026 14:00", Payment: o.payment ?? "$1,200.00",
		"Broker Contact Name": "Pat Example", "Phone Number": "555-010-0142", Email: "agent@example.invalid",
	};
}
// A minimal PDF whose only text object prints `text` (the driver-instructions runner's shape).
function pdfWith(text) {
	const page = Buffer.from(`BT /F1 10 Tf 72 720 Td (${text.replace(/[()\\]/g, "")}) Tj ET`, "latin1");
	return Buffer.concat([Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${page.length} >>\nstream\n`, "latin1"), page, Buffer.from("\nendstream\nendobj\ntrailer\n<< >>\n%%EOF\n", "latin1")]);
}
const rcText = (id, { total = "$1,200.00", city = "Springfield, IL" } = {}) => `Rate Confirmation Carrier Load Confirmation Load ${id} Shipper Test Mill ${city} `
	+ `Pickup Number ${puOf(id)} Consignee Sample Box Plant Riverton, WY Delivery Number DEL-0000-42 Total Rate ${total} Trailer Dry Van Equipment Freight`;
let scanSeq = 0;
// A scanned rate con: no text the built-in reader can read.
function scannedPdf() {
	scanSeq++;
	const body = Buffer.from(Array.from({ length: 24 }, (_, i) => (i * 7 + scanSeq) % 250));
	return Buffer.concat([Buffer.from("%PDF-1.4\n1 0 obj\n<< /Length 24 >>\nstream\n", "latin1"), body, Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1")]);
}
let fileSeq = 0;
function driveFile(name, bytes, { at = T0 - 2 * 24 * 60 * MIN, owner = UPLOADER, mime = "application/pdf", md5 } = {}) {
	fileSeq++;
	return {
		meta: {
			id: `qa-file-${fileSeq}`, name, mimeType: mime, size: String(bytes.length), md5Checksum: md5 || `md5-${fileSeq}`,
			createdTime: new Date(at).toISOString(), owners: [{ emailAddress: owner }], lastModifyingUser: { emailAddress: owner },
		},
		bytes,
	};
}
// What the stop details' own call reads for a load (lib/ratecon-stop-details.js RESPONSE_SCHEMA), or null.
function answerFor(id, over = {}) {
	const details = {
		stops: [
			{
				type: "pickup", name: "Test Mill", address: "100 Test Mill Rd\nSpringfield, IL 62701", stopNumbers: [`${puOf(id)}/ SAMPLE12345`], appointmentNumbers: ["900000001"],
				referenceNumbers: ["REF-0001"], lines: [{ commodity: "Paper rolls", weight: "43,500 lb", units: "Bale", count: "1" }], instructions: ["Check in at the guard shack."],
			},
			{ type: "delivery", name: "Sample Box Plant", address: "200 Sample Ave, Riverton, WY 82501", stopNumbers: ["DEL-0000-42"], instructions: ["Receiving hours 22:00 - 05:00."] },
		],
		equipment: "Van - Min L=53 W=102 H=110",
		customerRequirements: "Hard hats and safety vests are required on site.\nTwo straps per bundle.",
		shipmentIssues: ["Shipment issues: 555-010-0110."],
		...(over.details || {}),
	};
	return over.none ? null : details;
}
// A Gemini answer that fails: the HTTP status and body the fake call answers with.
const failing = (status, body) => ({ failing: { status, body } });
const quota = () => failing(429, '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}');
const broken = () => failing(500, '{"error":{"code":500,"status":"INTERNAL"}}');
const refused = () => failing(403, '{"error":{"code":403,"status":"PERMISSION_DENIED"}}');

// ------------------------------------------------------------------ the world: server.js's wiring, as written
const BLOCK_START = "// <ratecon-stop-details-reread-wiring>";
const BLOCK_END = "// </ratecon-stop-details-reread-wiring>";
function wiringBlock() {
	const a = SRC.indexOf(BLOCK_START);
	const b = SRC.indexOf(BLOCK_END);
	if (a < 0 || b < 0) throw new Error("server.js has no <ratecon-stop-details-reread-wiring> block");
	return SRC.slice(a, b + BLOCK_END.length);
}
// server.js's one stop-details reader (its <ratecon-stop-details-wiring>), as written: its refusal hook
// sets the pause load ingestion and the driver-instructions sweep share, here the world's own marker.
const READER_RE = /^const rateconStopDetailsReader = require\("\.\/lib\/ratecon-stop-details-gemini"\)\.createStopDetailsReader\(\{\n[\s\S]*?\n\}\);$/m;
function readerStatement() {
	const m = READER_RE.exec(SRC);
	if (!m) throw new Error("server.js builds no rateconStopDetailsReader");
	const text = m[0].replace("rateConGeminiUnavailableAt = Date.now()", "__ingestionSet()");
	if (text === m[0]) throw new Error("the reader's refusal hook isn't where the runner expects it");
	return text;
}
const ddl = (name) => {
	const m = new RegExp(`CREATE TABLE IF NOT EXISTS ${name} \\([\\s\\S]*?\\n\\t\\)`).exec(SRC);
	if (!m) throw new Error(`server.js has no ${name} table`);
	return m[0];
};
const blockRequire = (p) => (p.startsWith("./") ? require(path.join(ROOT, p)) : hereRequire(p));
// server.js's own guards, audit row and month rules, lifted for one database.
function lifted(db, proc) {
	const roots = ["requireRole", "refuseCrossOrigin", "logAudit", "loadIdFor", "assignedDateColumn", "sheetCellMonths", "loadRowAccountingMonths",
		"periodWriteLocked", "periodLocksReadable", "lockedPeriodsDesc"];
	const PROVIDED = ["db", "console", "process", "require", "rateconNormalize"];
	const lift = closure(SRC, { roots, provided: PROVIDED, denied: ["app", "server", "io", "getJobTrackingCached", "REPLICA"] });
	return new Function(...PROVIDED, `${lift.text}\nreturn { ${lift.names.join(", ")} };`)(db, QUIET, proc, blockRequire, rateconNormalize);
}

const openServers = [];
async function world({ rows = [], files = [], answers = {}, deny = DENY, env = {}, locks = [], dropped = [], noUploader = false } = {}) {
	const block = wiringBlock();
	const clocked = block.replace("\tlog: console,\n});", "\tlog: console,\n\tclock: __clock,\n});").replace(/\brateConGeminiUnavailableAt\b/g, "__ingestionAt()");
	if (clocked === block || !clocked.includes("clock: __clock")) throw new Error("the wiring block's create() call isn't where the runner expects it");
	const db = new Database(":memory:");
	for (const t of ["audit_trail", "period_locks", "app_settings"]) db.exec(ddl(t));
	db.exec("CREATE TABLE documents (id INTEGER PRIMARY KEY AUTOINCREMENT, load_id TEXT NOT NULL, driver TEXT NOT NULL DEFAULT '', type TEXT NOT NULL, file_name TEXT NOT NULL, drive_file_id TEXT DEFAULT '', drive_url TEXT DEFAULT '', uploaded_at DATETIME DEFAULT CURRENT_TIMESTAMP, deleted_at DATETIME DEFAULT NULL)");
	db.exec("CREATE TABLE deleted_loads (id INTEGER PRIMARY KEY AUTOINCREMENT, load_id TEXT NOT NULL, row_index INTEGER DEFAULT 0, deleted_at DATETIME DEFAULT CURRENT_TIMESTAMP, deleted_by TEXT DEFAULT '')");
	// A table nothing here may touch: Apply changes nothing else on a load.
	db.exec("CREATE TABLE qa_untouched (id INTEGER PRIMARY KEY, v TEXT)");
	db.prepare("INSERT INTO qa_untouched (v) VALUES ('as made')").run();
	for (const mk of locks) db.prepare("INSERT INTO period_locks (period, status, finalized_at) VALUES (?, 'locked', '2026-12-01T05:00:00Z')").run(mk);
	const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rr-reread-"));
	const w = {
		db, dataDir, rows: rows.map((r) => ({ ...r })), files: [...files], answers: { ...answers }, pdfs: new Map(), now: T0, ingestionAt: 0,
		calls: { gemini: [], extractor: 0, list: [], download: [], meta: [], sheet: 0, invalidate: 0 }, told: [], jobs: [], intervals: [], driveFails: false, sheetFails: false,
	};
	for (const f of w.files) if (f.loadId) w.pdfs.set(sha(f.bytes), f.loadId);
	for (const d of dropped) {
		fs.mkdirSync(path.join(dataDir, "uploads", "rate-cons"), { recursive: true });
		fs.writeFileSync(path.join(dataDir, "uploads", "rate-cons", `${d.loadId}.pdf`), d.bytes);
		db.prepare("INSERT INTO documents (load_id, type, file_name, drive_url) VALUES (?, 'RATECON', ?, ?)").run(d.loadId, `${d.loadId}.pdf`, `/uploads/rate-cons/${d.loadId}.pdf`);
		w.pdfs.set(sha(d.bytes), d.loadId);
	}
	const proc = { env: { CARRIER_ACCOUNT_NUMBERS_DENY_SECRET: deny, RATECON_DRIVE_FOLDER_ID: FOLDER, ...(noUploader ? {} : { RATECON_DRIVE_UPLOADER_EMAIL: UPLOADER }), ...env } };
	const G = lifted(db, proc);
	const drive = {
		files: {
			list: async (params) => {
				w.calls.list.push(params.q);
				if (w.driveFails) throw new Error("drive down");
				const since = /createdTime >= '([^']+)'/.exec(params.q || "");
				const until = /createdTime < '([^']+)'/.exec(params.q || "");
				const out = w.files.filter((f) => !f.meta.trashed && (!since || f.meta.createdTime >= since[1]) && (!until || f.meta.createdTime < until[1]))
					.sort((a, b) => a.meta.createdTime.localeCompare(b.meta.createdTime));
				if (/desc/.test(params.orderBy || "")) out.reverse();
				return { data: { files: out.map((f) => ({ ...f.meta })) } };
			},
			get: async (params) => {
				const f = w.files.find((x) => x.meta.id === params.fileId);
				if (params.alt === "media") {
					w.calls.download.push(params.fileId);
					if (!f) throw new Error("not found");
					return { data: f.bytes.buffer.slice(f.bytes.byteOffset, f.bytes.byteOffset + f.bytes.length) };
				}
				w.calls.meta.push(params.fileId);
				if (!f) throw new Error("not found");
				return { data: { ...f.meta } };
			},
		},
	};
	const getDrive = async () => { if (w.driveFails) throw new Error("drive down"); return drive; };
	const getJobTrackingCached = async () => {
		w.calls.sheet++;
		if (w.sheetFails) throw new Error("sheets down");
		return { headers: [...HEADERS], data: w.rows.map((r, i) => ({ ...r, _rowIndex: i + 2 })) };
	};
	// Gemini over HTTP, as the stop-details reader calls it: each request noted (whether it is exactly the
	// stop-details request for that PDF), the load's answer as Gemini wraps it, or a failing status.
	const fakeFetch = async (url, init = {}) => {
		const body = JSON.parse(String(init.body || "{}"));
		const part = (((body.contents || [])[0] || {}).parts || [])[0] || {};
		const base64 = String((part.inline_data && part.inline_data.data) || "");
		const id = w.pdfs.get(sha(Buffer.from(base64, "base64"))) || "";
		w.calls.gemini.push({ id, url: String(url), stopDetailsRequest: !!sdLib && init.body === JSON.stringify(sdLib.geminiRequestBody(base64)) });
		let a = w.answers[id] === undefined ? answerFor(id) : w.answers[id];
		if (typeof a === "function") a = a(id);
		if (a && a.failing) return { ok: false, status: a.failing.status, text: async () => a.failing.body };
		return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(a) }] } }] }) };
	};
	const reader = new Function("require", "fetch", "GEMINI_API_KEY", "GEMINI_OCR_MODEL", "__ingestionSet", `"use strict";\n${readerStatement()}\nreturn rateconStopDetailsReader;`)(
		blockRequire, fakeFetch, "qa-gemini-key", "qa-model", () => { w.ingestionAt = w.now; });
	// The 24-field extractor: no reading may reach it.
	const extractor = async () => {
		w.calls.extractor++;
		throw new Error("the 24-field extractor");
	};
	const app = express();
	app.use(express.json());
	app.use((req, res, next) => {
		const u = req.headers["x-test-user"];
		req.session = u ? { user: JSON.parse(u) } : {};
		next();
	});
	const routes = [];
	const spy = {};
	for (const verb of ["get", "put", "post", "delete", "patch", "use"]) spy[verb] = (p, ...h) => { routes.push(`${verb.toUpperCase()} ${p}`); return app[verb](p, ...h); };
	const clock = () => w.now;
	const stopDetails = sdRuntime.create({
		db, logAudit: G.logAudit, notifyChange: (d) => w.told.push(d), denyList: () => proc.env.CARRIER_ACCOUNT_NUMBERS_DENY_SECRET, readJobTracking: getJobTrackingCached,
		withheldRe: WITHHELD_RE, loadBelongsToDriver: async () => true, sentIfLoadOwnershipUnverified: () => false, loadIdFor: G.loadIdFor, clock, log: QUIET,
	});
	stopDetails.mount(spy, { requireRole: G.requireRole, refuseCrossOrigin: G.refuseCrossOrigin });
	const driverInstructions = diRuntime.create({
		db, env: proc.env, log: QUIET, now: clock, getDrive, getJobTracking: getJobTrackingCached, getSideSheets: async () => ({ payments: [], jobDetails: [] }),
		brokerWithheldRe: WITHHELD_RE, logAudit: G.logAudit, logAuditRefusal: () => {},
	});
	const before = routes.length;
	const scope = {
		db, rateconStopDetails: stopDetails, driverInstructions, process: proc, require: blockRequire, runRateConGemini: extractor,
		rateconStopDetailsReader: reader, GEMINI_API_KEY: "qa-gemini-key", getDrive, getJobTrackingCached, jtCacheInvalidate: () => { w.calls.invalidate++; },
		assignedDateColumn: G.assignedDateColumn, sheetCellMonths: G.sheetCellMonths, loadRowAccountingMonths: G.loadRowAccountingMonths, periodWriteLocked: G.periodWriteLocked,
		lockedPeriodsDesc: G.lockedPeriodsDesc, appMonthKey: () => "2026-12", periodLocksReadable: G.periodLocksReadable, loadIdFor: G.loadIdFor,
		notifyChange: (d) => w.told.push(d), path, DATA_DIR: dataDir,
		console: QUIET, app: spy, requireRole: G.requireRole, refuseCrossOrigin: G.refuseCrossOrigin,
		startsJob: (name) => { w.jobs.push(name); return true; }, setInterval: (fn, ms) => { w.intervals.push(ms); return 0; },
		__clock: clock, __ingestionAt: () => w.ingestionAt,
	};
	const made = new Function(...Object.keys(scope), `"use strict";\n${clocked}\nreturn { rateconStopDetailsReread, rateconRereadRowMonths, rateconRereadMonthState };`)(...Object.values(scope));
	w.rr = made.rateconStopDetailsReread;
	w.rowMonths = made.rateconRereadRowMonths;
	w.monthState = made.rateconRereadMonthState;
	w.stopDetails = stopDetails;
	w.blockRoutes = routes.slice(before);
	w.G = G;
	w.proc = proc;
	const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
	openServers.push(server);
	w.base = `http://127.0.0.1:${server.address().port}`;
	w.call = async (method, url, { user = SA, body, headers = {} } = {}) => {
		const h = { ...headers };
		if (user) h["x-test-user"] = JSON.stringify(user);
		if (body !== undefined) h["content-type"] = "application/json";
		if (method !== "GET" && !Object.keys(h).some((k) => k.toLowerCase() === "x-requested-with")) h["X-Requested-With"] = "XMLHttpRequest";
		const resp = await fetch(`${w.base}${url}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
		const text = await resp.text();
		let json = null;
		try { json = JSON.parse(text); } catch { json = null; }
		return { status: resp.status, json, text, type: resp.headers.get("content-type") || "", disposition: resp.headers.get("content-disposition") || "" };
	};
	w.state = async () => (await w.call("GET", rrLib.STATE_PATH)).json;
	w.preview = async () => { const r = await w.call("POST", rrLib.PREVIEW_PATH, { body: {} }); await w.rr.idle(); return r; };
	w.pass = async () => { await w.rr.tick(); };
	w.apply = async (body, user = SA) => w.call("POST", rrLib.APPLY_PATH, { body, user });
	w.switchOn = async () => w.call("PUT", sdRuntime.SETTINGS_PATH, { body: { enabled: true } });
	w.switchOff = async () => w.call("PUT", sdRuntime.SETTINGS_PATH, { body: { enabled: false } });
	w.records = () => db.prepare("SELECT load_id, details, amounts, source, created_at, created_by FROM ratecon_stop_details ORDER BY load_id").all();
	w.byId = (st, id) => (st.loads || []).find((l) => l.loadId === id) || null;
	w.downloadsOf = (id) => w.calls.download.filter((fid) => w.files.some((f) => f.meta.id === fid && f.loadId === id)).length;
	w.geminiFor = (id) => w.calls.gemini.filter((c) => c.id === id).length;
	w.addFile = (f) => { w.files.push(f); if (f.loadId) w.pdfs.set(sha(f.bytes), f.loadId); return f; };
	return w;
}
// A folder file of a load, readable, with its load tagged for the fake Gemini.
const fileOf = (id, opts = {}) => Object.assign(driveFile(opts.name || `Load ${id}.pdf`, opts.bytes || pdfWith(rcText(id, opts.text || {})), opts), { loadId: id });

// ------------------------------------------------------------------ §1
function rulesSection() {
	section("§1 the rules");
	if (!ok("lib/ratecon-stop-details-reread.js exists", !!rules)) return;
	const months = { a: ["2026-12"], all: ["2026-12"] };
	const state = (mk) => (mk === "2026-11" ? "closed" : mk > "2026-12" ? "future" : "open");
	const L = (key, o = {}) => ({ key, loadId: key.toUpperCase(), open: o.open !== false, status: o.status || "In Transit", row: { m: o.m || months } });
	const monthsOf = (row) => ({ assigned: row.m.a, all: row.m.all });
	const out = rules.classifyLoads([
		L("qa1"), L("qa2", { open: false, status: "Delivered" }), L("qa3", { open: false, status: "Cancelled" }),
		L("qa4", { m: { a: ["2026-11"], all: ["2026-11"] } }), L("qa5", { m: { a: [], all: [] } }), L("qa6", { m: { a: null, all: null } }),
		L("qa7", { m: { a: ["2026-12"], all: ["2026-11", "2026-12"] } }), L("qa8", { m: { a: ["2027-01"], all: ["2027-01"] } }),
		L("qa9", { open: false, status: "Delivered", m: { a: ["2026-11"], all: ["2026-11"] } }), L("qa10"),
	], { recorded: new Set(["qa10"]), monthsOf, monthState: state });
	eq("which loads: eligible; delivered and cancelled in an open month listed; a closed month, no Assigned Date, an unreadable date, a pickup in a closed month, a later month; a closed month's delivered load and a load with a record not listed",
		out.map((c) => [c.key, c.state, c.reason]),
		[["qa1", "eligible", ""], ["qa2", "skipped", "delivered"], ["qa3", "skipped", "cancelled"], ["qa4", "skipped", "closed_month"], ["qa5", "skipped", "no_assigned_date"],
			["qa6", "skipped", "month_unreadable"], ["qa7", "skipped", "closed_month"], ["qa8", "skipped", "not_open_month"]]);
	eq("the sweep's month rule: a new load may have no Assigned Date; no date in a closed month; none unreadable",
		[rules.sweepMonthReason({ assigned: [], all: [] }, state), rules.sweepMonthReason({ assigned: [], all: ["2026-11"] }, state), rules.sweepMonthReason({ assigned: null, all: null }, state)],
		["", "closed_month", "month_unreadable"]);
	if (!di || !sdLib) return;
	const ctx = di.buildContext({ denyList: DENY });
	const good = rules.judgeReading(answerFor("QA1"), ctx);
	eq("a reading with a pickup and a delivery: kept, every number whole", [good.outcome, good.details.stops[0].numbers.stop], ["gain", [puOf("QA1"), "SAMPLE12345"]]);
	eq("no stop details, or none that hold anything: empty", [rules.judgeReading(answerFor("QA1", { none: true }), ctx).outcome, rules.judgeReading({ stops: [] }, ctx).outcome], ["read_empty", "read_empty"]);
	const partial = answerFor("QA1");
	partial.stops.pop();
	eq("the delivery missing: partial, nothing kept", [rules.judgeReading(partial, ctx).outcome, rules.judgeReading(partial, ctx).details], ["read_partial", null]);
	const denied = answerFor("QA1", { details: { customerRequirements: `Quote ${DENY} at the gate.` } });
	denied.stops[0].referenceNumbers = ["REF-0001", DENY];
	const dj = rules.judgeReading(denied, ctx);
	eq("a deny-list number in a number and in a text: a hit, masked in what may be kept", [dj.outcome, dj.hits, hasDeny(dj.details)], ["deny_list_hit", 2, false]);
	ok("...the carrier-number shape counts too", rules.judgeReading(answerFor("QA1", { details: { equipment: "Van, carrier T1234567" } }), ctx).outcome === "deny_list_hit");
	eq("Apply's body: all or Load IDs, with the preview's time, and nothing else",
		[rules.applyChoice({ all: true, shownAt: "2026-12-10T15:00:00.000Z" }), rules.applyChoice({ loadIds: ["QA1", " QA1 ", "QA2"], shownAt: "2026-12-10T15:00:00Z" }).loadIds,
			!!rules.applyChoice({ all: true }).error, !!rules.applyChoice({ loadIds: [], shownAt: "2026-12-10T15:00:00Z" }).error,
			!!rules.applyChoice({ all: true, loadIds: ["QA1"], shownAt: "2026-12-10T15:00:00Z" }).error, !!rules.applyChoice({ all: true, shownAt: "yesterday" }).error,
			!!rules.applyChoice({ loadIds: ["x".repeat(81)], shownAt: "2026-12-10T15:00:00Z" }).error, !!rules.applyChoice([1]).error],
		[{ all: true, shownAt: "2026-12-10T15:00:00.000Z" }, ["QA1", "QA2"], true, true, true, true, true, true]);
	const g = rules.gainOf(good.details);
	eq("what a load would gain: counts per kind, the gear lines, the equipment",
		[g.stops, g.pickups, g.deliveries, g.numbers, g.lines, g.instructions, g.gear, g.equipment, g.requirements],
		[2, 1, 1, { stop: 3, appointment: 1, reference: 1 }, 1, 2, ["Hard hats and safety vests are required on site."], "Van - Min L=53 W=102 H=110", true]);
	eq("an audit row's counts hold no rate-con text", JSON.stringify(rules.auditCounts(good.details)).match(/Test Mill|Hard hats|Van -/), null);
	const csv = rules.previewCsv([
		{ loadId: "QA1", status: "pending", month: "2026-12", file: { name: "=Load QA1.pdf", source: "drive" }, readAt: "2026-12-10T15:00:00.000Z", gain: g, stops: rules.stopsOf(good.details) },
		{ loadId: "QA2", status: "skipped", reason: "no_rate_con", month: "2026-12", file: null },
	]);
	const lines = csv.trim().split("\r\n");
	eq("the CSV: the header, one row per stop of a reading, one row for a load left out", [lines[0], lines.length], [rules.CSV_HEADER.map((h) => `"${h}"`).join(","), 4]);
	ok("...each stop's numbers by kind, as read", lines[1].includes(`"${puOf("QA1")}; SAMPLE12345","900000001","REF-0001"`) && lines[2].includes('"DEL-0000-42"'), lines[1]);
	ok("...a cell starting with \"=\" can't run as a formula", lines[1].includes("\"'=Load QA1.pdf\""), lines[1]);
	ok("...the reason in words", lines[3].includes('"Left out","No rate con found for the load"'), lines[3]);
}

// ------------------------------------------------------------------ §2
async function budgetSection() {
	section("§2 the budget, shared");
	if (!ok("lib/ratecon-stop-details-reread-runtime.js exists", !!rrLib && !!sdRuntime && !!diRuntime)) return;
	const ids = Array.from({ length: 8 }, (_, i) => `QA7720${String(i + 1).padStart(2, "0")}`);
	const w = await world({ rows: ids.map((id) => loadRow(id)), files: ids.map((id) => fileOf(id)) });
	await w.preview();
	let st = await w.state();
	eq("8 loads to read: 6 read in the first 15 minutes, one Gemini call each, the stop-details request; 2 wait for a slot",
		[w.calls.gemini.length, w.calls.gemini.every((c) => c.stopDetailsRequest), st.totals.gained, st.totals.waiting, st.run.status, st.budget.windowUsed, st.budget.dayUsed],
		[6, true, 6, 2, "running", 6, 6]);
	eq("...the waiting loads say why", st.loads.filter((l) => l.status === "waiting").map((l) => l.waiting), ["budget", "budget"]);
	w.now += 5 * MIN;
	await w.pass();
	eq("5 minutes on: still no slot, nothing more read, and the preview (its time too) as it was", [w.calls.gemini.length, (await w.state()).run.updatedAt], [6, st.run.updatedAt]);
	w.now += 11 * MIN;
	await w.pass();
	st = await w.state();
	eq("past the 15 minutes: the other 2 read, the preview done", [w.calls.gemini.length, st.totals.gained, st.run.status], [8, 8, "done"]);
	eq("no load read twice", ids.map((id) => w.geminiFor(id)), ids.map(() => 1));

	// 60 a day: the day's count, whatever the window.
	const d = await world({ rows: [loadRow("QA772101")], files: [fileOf("QA772101")] });
	const day = require(path.join(ROOT, "lib", "app-time.js")).appDay(new Date(T0));
	for (let i = 0; i < 60; i++) d.db.prepare("INSERT INTO ratecon_stop_details_calls (at, day, purpose, outcome) VALUES (?, ?, 'reread', 'ok')").run(new Date(T0 - 5 * 60 * MIN).toISOString(), day);
	await d.preview();
	st = await d.state();
	eq("60 readings already today: nothing read, the load waits", [d.calls.gemini.length, st.budget.dayUsed, d.byId(st, "QA772101").waiting], [0, 60, "budget"]);

	// A 429: paused 30 minutes, then 60 after a second one; nothing read meanwhile.
	const q = await world({ rows: ["QA772201", "QA772202", "QA772203"].map((id) => loadRow(id)), files: ["QA772201", "QA772202", "QA772203"].map((id) => fileOf(id)),
		answers: { QA772201: quota } });
	await q.preview();
	st = await q.state();
	eq("a 429 on the first reading: paused 30 minutes, the other loads not read, all waiting",
		[q.calls.gemini.length, st.budget.pausedUntil, st.loads.map((l) => [l.loadId, l.status, l.waiting])],
		[1, new Date(T0 + 30 * MIN).toISOString(), [["QA772201", "waiting", "paused"], ["QA772202", "waiting", "paused"], ["QA772203", "waiting", "paused"]]]);
	ok("...the call is counted and marked", q.db.prepare("SELECT outcome FROM ratecon_stop_details_calls").all().map((r) => r.outcome).join() === "quota");
	q.now += 20 * MIN;
	await q.pass();
	eq("20 minutes on: still paused, no call", q.calls.gemini.length, 1);
	q.now += 11 * MIN;
	await q.pass();
	st = await q.state();
	eq("past the pause: one call, a second 429, paused 60 minutes now", [q.calls.gemini.length, st.budget.pausedUntil], [2, new Date(T0 + 31 * MIN + 60 * MIN).toISOString()]);
	q.answers.QA772201 = undefined;
	q.now += 61 * MIN;
	await q.pass();
	st = await q.state();
	eq("past it: the three read, the preview done", [q.calls.gemini.length, st.totals.gained, st.run.status], [5, 3, "done"]);

	// Load ingestion met a 429 in the last 30 minutes: the shared key is ingestion's.
	const g = await world({ rows: [loadRow("QA772301")], files: [fileOf("QA772301")] });
	g.ingestionAt = T0 - 10 * MIN;
	await g.preview();
	st = await g.state();
	eq("ingestion's 429 ten minutes ago: nothing read, the load waits for it", [g.calls.gemini.length, st.budget.ingestionPaused, g.byId(st, "QA772301").waiting], [0, true, "ingestion_paused"]);
	g.now += 21 * MIN;
	await g.pass();
	eq("thirty minutes after it: read", g.calls.gemini.length, 1);

	// A reading that fails is tried again, three times in all, then left out.
	const f = await world({ rows: [loadRow("QA772401")], files: [fileOf("QA772401")], answers: { QA772401: broken } });
	await f.preview();
	st = await f.state();
	eq("a failed reading: the load waits for another try", [f.calls.gemini.length, f.byId(st, "QA772401").status, f.byId(st, "QA772401").waiting], [1, "waiting", "retry"]);
	await f.pass();
	await f.pass();
	st = await f.state();
	eq("three failed tries: left out, read_failed, never tried again", [f.calls.gemini.length, f.byId(st, "QA772401").reason, st.run.status], [3, "read_failed", "done"]);
	await f.pass();
	eq("...a fourth pass reads nothing", f.calls.gemini.length, 3);
}

// ------------------------------------------------------------------ §3
// The mixed world: every reason a load in progress is read or left out.
function mixedWorld(extra = {}) {
	const rows = [
		loadRow("QA771001"),
		loadRow("QA771002", { status: "Delivered", assigned: "12/01/2026" }),
		loadRow("QA771003", { assigned: "11/20/2026", pickupAppt: "11/22/2026 08:00", dropAppt: "11/24/2026 14:00" }),
		loadRow("QA771004", { assigned: "", driver: "" }),
		loadRow("QA771005"),
		loadRow("QA771006"),
		loadRow("QA771007"),
		loadRow("QA771008"),
		loadRow("QA771009"),
		loadRow("QA771010"),
		loadRow("QA771011"),
		loadRow("QA771012"),
		loadRow("QA771013", { status: "Delivered", assigned: "11/03/2026", pickupAppt: "11/04/2026 08:00", dropAppt: "11/05/2026 14:00" }),
		loadRow("QA771014"),
		loadRow("QA771018"),
		loadRow("QA771016"),
		loadRow("QA771017", { status: "Cancelled", assigned: "12/05/2026" }),
	];
	const partial = answerFor("QA771009");
	partial.stops.pop();
	const denied = answerFor("QA771011");
	denied.stops[0].referenceNumbers = ["REF-0001", DENY];
	const files = [
		fileOf("QA771001"),
		fileOf("QA771002"), fileOf("QA771003"), fileOf("QA771004"), fileOf("QA771013"), fileOf("QA771014"), fileOf("QA771017"),
		Object.assign(driveFile("Loads QA771006 and QA771007.pdf", pdfWith(rcText("QA771006"))), { loadId: "QA771006" }),
		fileOf("QA771008", { text: { total: "$3,333.00", city: "Dover, DE" } }),
		fileOf("QA771009"), fileOf("QA771010"), fileOf("QA771011"), fileOf("QA771016"),
		// A scan: no text to match its load by.
		Object.assign(driveFile("Load QA771018.pdf", scannedPdf()), { loadId: "QA771018" }),
		// Not n8n's: never a load's rate con.
		Object.assign(driveFile("Load QA771005.pdf", pdfWith(rcText("QA771005")), { owner: "someone@example.invalid" }), { loadId: "QA771005" }),
	];
	return {
		rows, files,
		answers: { QA771009: partial, QA771010: answerFor("QA771010", { none: true }), QA771011: denied, ...(extra.answers || {}) },
		dropped: [{ loadId: "QA771012", bytes: pdfWith(rcText("QA771012")) }],
		locks: ["2026-11"],
		...extra.world,
	};
}
// The mixed world, with the record QA771014 already has (an earlier create): out of the re-read's scope.
async function mixed(extra = {}) {
	const w = await world(mixedWorld(extra));
	w.stopDetails.addRecord({ loadId: "QA771014", details: sdLib.normalizeStopDetails(answerFor("QA771014")), source: "ratecon-drop", by: "qa" });
	// The records anything else added.
	w.added = () => w.records().filter((r) => r.load_id !== "QA771014");
	return w;
}

async function previewSection() {
	section("§3 Preview, with the switch off");
	if (!rrLib || !sdRuntime || !diRuntime) { ok("the runtimes exist", false); return; }
	const w = await mixed();
	const recordBefore = w.records();
	const r = await w.call("POST", rrLib.PREVIEW_PATH, { body: {} });
	await w.rr.idle();
	eq("Preview with the switch off: 202, a run started", [r.status, r.json && r.json.started, r.json && r.json.switchOn], [202, true, false]);
	const st = await w.state();
	const show = (id) => { const l = w.byId(st, id); return l ? [l.status, l.reason || l.waiting || ""] : null; };
	eq("each load's outcome", ["QA771001", "QA771002", "QA771003", "QA771004", "QA771005", "QA771006", "QA771007", "QA771008", "QA771009", "QA771010", "QA771011", "QA771012", "QA771013", "QA771014", "QA771016", "QA771017", "QA771018"].map(show), [
		["pending", ""], ["skipped", "delivered"], ["skipped", "closed_month"], ["skipped", "no_assigned_date"], ["skipped", "no_rate_con"],
		["skipped", "ambiguous_match"], ["skipped", "ambiguous_match"], ["skipped", "not_confirmed"], ["skipped", "read_partial"], ["skipped", "read_empty"],
		["skipped", "deny_list_hit"], ["pending", ""], null, null, ["pending", ""], ["skipped", "cancelled"], ["skipped", "scanned"],
	]);
	eq("a delivered load, a closed month's, an unassigned one, a cancelled one and one with a record: never downloaded, never read",
		["QA771002", "QA771003", "QA771004", "QA771013", "QA771014", "QA771017"].map((id) => [w.downloadsOf(id), w.geminiFor(id)]), Array(6).fill([0, 0]));
	eq("a rate con that doesn't match its load's own details: downloaded, never sent to Gemini", [w.downloadsOf("QA771008"), w.geminiFor("QA771008")], [1, 0]);
	eq("a scanned rate con in the folder: downloaded, never sent to Gemini (the stop details' call reads no load number to match it by)",
		[w.downloadsOf("QA771018"), w.geminiFor("QA771018"), show("QA771018")], [1, 0, ["skipped", "scanned"]]);
	eq("the dropped copy is read from the app's own archive, not the folder", [w.geminiFor("QA771012"), w.byId(st, "QA771012").file], [1, { name: "QA771012.pdf", source: "dropped", created: w.byId(st, "QA771012").file.created }]);
	eq("Preview writes no record: the table as it was", w.records(), recordBefore);
	const runtimeSrc = fs.readFileSync(path.join(ROOT, "lib", "ratecon-stop-details-reread-runtime.js"), "utf8");
	ok("...and no sheet cell: neither the wiring nor the runtime holds a sheet writer or n8n (code only, comments dropped)",
		!/getSheets|values\.(update|append|batchUpdate|clear)|spreadsheets\.|n8n/i.test(`${wiringBlock()}\n${runtimeSrc}`.replace(/^\s*\/\/.*$/gm, "")));
	const totals = st.totals;
	eq("the totals: eligible (undelivered, open month), read, gained, waiting, skipped by reason",
		[totals.eligible, totals.read, totals.gained, totals.waiting, Object.fromEntries(totals.skipped.map((s) => [s.reason, s.count]).sort())],
		[11, 6, 3, 0, { ambiguous_match: 2, cancelled: 1, closed_month: 1, delivered: 1, deny_list_hit: 1, no_assigned_date: 1, no_rate_con: 1, not_confirmed: 1, read_empty: 1, read_partial: 1, scanned: 1 }]);
	const p = w.byId(st, "QA771001");
	eq("a pending load, ready to check by hand: its rate con's file name, every number of each stop by kind, the gains",
		[p.file.name, p.file.source, p.stops.map((s) => [s.seq, s.kind, s.numbers]), p.gain.numbers, p.gain.gear, p.gain.equipment],
		["Load QA771001.pdf", "drive", [[1, "pickup", { stop: [puOf("QA771001"), "SAMPLE12345"], appointment: ["900000001"], reference: ["REF-0001"] }], [2, "delivery", { stop: ["DEL-0000-42"], appointment: [], reference: [] }]],
			{ stop: 3, appointment: 1, reference: 1 }, ["Hard hats and safety vests are required on site."], "Van - Min L=53 W=102 H=110"]);
	ok("the deny-list number appears in no answer, CSV or kept reading", !hasDeny(st) && !hasDeny(w.db.prepare("SELECT details FROM ratecon_stop_details_reads").all()) && !hasDeny((await w.call("GET", rrLib.EXPORT_PATH)).text));
	eq("the budget used is said", [st.budget.windowUsed, st.budget.windowMax, st.budget.dayUsed, st.budget.dayMax], [6, 6, 6, 60]);
	// The pending readings reach nobody: the switch on, dispatch's and the driver's routes still have nothing.
	await w.switchOn();
	const staff = await w.call("GET", "/api/loads/QA771001/stop-details", { user: DISP });
	const drv = await w.call("GET", "/api/driver/loads/QA771001/stop-details", { user: DRIVER });
	const sa = await w.call("GET", "/api/loads/QA771001/stop-details", { user: SA });
	eq("a pending reading is served to no one (switch on): dispatch, the driver and a Super Admin get no record",
		[staff.status, staff.json && staff.json.code, drv.status, drv.json && drv.json.code, sa.status], [404, "STOP_DETAILS_NONE", 404, "STOP_DETAILS_NONE", 404]);
	await w.switchOff();
	// Idempotent: a second Preview reads nothing already read.
	const calls = w.calls.gemini.length;
	const downloads = w.calls.download.length;
	const again = await w.preview();
	const st2 = await w.state();
	eq("a second Preview: a new run, no rate con read or downloaded again, the same outcomes",
		[again.json.started, w.calls.gemini.length - calls, w.calls.download.length - downloads, st2.totals.gained, st2.run.status], [true, 0, 0, 3, "done"]);
	// The same bytes under a newer file name (a re-sent email), in the next window: downloaded once to
	// see, never read again.
	const resent = w.addFile(Object.assign(driveFile("Fwd Load QA771001.pdf", w.files.find((f) => f.loadId === "QA771001").bytes, { at: T0 - 60 * MIN }), { loadId: "QA771001" }));
	w.now += 16 * MIN;
	await w.preview();
	const st3 = await w.state();
	eq("the same rate con re-sent: its reading stands, no second Gemini call", [w.calls.download.filter((x) => x === resent.meta.id).length, w.geminiFor("QA771001"), w.byId(st3, "QA771001").status], [1, 1, "pending"]);
	// The CSV: a Super Admin's, the panel's columns.
	const csv = await w.call("GET", rrLib.EXPORT_PATH);
	const lines = csv.text.trim().split("\r\n");
	const rowsWanted = st3.loads.reduce((n, l) => n + (l.status === "pending" ? l.stops.length : 1), 0);
	eq("Export preview (CSV): an attachment, the header, one row per stop of each pending reading and one per other load",
		[csv.status, /text\/csv/.test(csv.type), /attachment; filename="rate-con-re-read-preview-2026-12-10\.csv"/.test(csv.disposition), lines[0].startsWith('"Load ID","Status","Why"'), lines.length - 1, rowsWanted],
		[200, true, true, true, 18, 18]);
	ok("...a pending stop's row carries its numbers as the panel shows them", lines.some((l) => l.startsWith('"QA771001","Would gain"') && l.includes(`"${puOf("QA771001")}; SAMPLE12345","900000001","REF-0001"`)));
}

// ------------------------------------------------------------------ §4
async function applySection() {
	section("§4 Apply");
	if (!rrLib || !sdRuntime || !diRuntime) { ok("the runtimes exist", false); return; }
	const w = await mixed();
	await w.preview();
	let st = await w.state();
	const shownAt = st.run.updatedAt;
	const untouched = () => w.db.prepare("SELECT v FROM qa_untouched").all();
	const auditOf = (action) => w.db.prepare("SELECT user_id, username, role, entity, entity_id, details FROM audit_trail WHERE action = ? ORDER BY id").all(action);
	const tableCounts = () => Object.fromEntries(w.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()
		.map((t) => [t.name, w.db.prepare(`SELECT COUNT(*) AS n FROM "${t.name}"`).get().n]));
	eq("a body without the preview's time: 400, nothing written", [(await w.apply({ loadIds: ["QA771001"] })).status, w.added().length], [400, 0]);
	const unread = await w.apply({ loadIds: ["QA771009", "QA771010", "QA771011", "QA771008", "QA771005"], shownAt });
	eq("a partial, an empty, a deny-list hit, an unmatched or an unfound reading is never published",
		[unread.json.published, unread.json.skipped.map((s) => s.reason), w.added().length], [[], ["not_pending", "not_pending", "not_pending", "not_pending", "not_pending"], 0]);
	const countsBefore = tableCounts();
	const one = await w.apply({ loadIds: ["QA771001"], shownAt });
	eq("Apply ticked: only the load chosen is published", [one.status, one.json.published, one.json.skipped], [200, ["QA771001"], []]);
	const countsAfter = tableCounts();
	eq("...the only tables Apply wrote: the record, its reading's ledger row, the Apply's log and the audit rows",
		Object.keys(countsAfter).filter((t) => countsAfter[t] !== countsBefore[t]).sort(), ["audit_trail", "ratecon_stop_details", "ratecon_stop_details_runs"]);
	const rec = w.added();
	eq("...its record: from the reading, masked, read time kept, applied by the Super Admin; no other load has one",
		[rec.map((r) => r.load_id), rec[0].source, rec[0].created_by, hasDeny(rec), JSON.parse(rec[0].details).stops.length, rec[0].created_at === w.byId(st, "QA771001").readAt],
		[["QA771001"], "reread", "qa_super_admin", false, 2, true]);
	const sys = auditOf("ratecon_stop_details_reread_apply");
	eq("...one audit row, a system change, naming who applied, counts only",
		sys.map((a) => [a.user_id, a.role, a.entity, a.entity_id, JSON.parse(a.details).appliedBy, JSON.parse(a.details).stops]), [[0, "system", "ratecon_stop_details", "QA771001", "qa_super_admin", 2]]);
	ok("...no rate-con text in it", !/Test Mill|Hard hats|SAMPLE|Riverton/.test(sys[0].details), sys[0].details);
	eq("...and every Apply's own row, by the Super Admin (the one that published nothing too)",
		auditOf("ratecon_stop_details_reread_apply_run").map((a) => [a.username, a.role, JSON.parse(a.details).published]), [["qa_super_admin", "Super Admin", 0], ["qa_super_admin", "Super Admin", 1]]);
	st = await w.state();
	eq("the Apply log entry on the panel: who, when, the loads published", [st.lastApply.by, st.lastApply.at, st.lastApply.published, w.byId(st, "QA771001").status],
		["qa_super_admin", new Date(T0).toISOString(), ["QA771001"], "published"]);
	// The switch off: kept, served to no one; on: served, masked.
	const off = await w.call("GET", "/api/loads/QA771001/stop-details", { user: SA });
	await w.switchOn();
	const on = await w.call("GET", "/api/loads/QA771001/stop-details", { user: SA });
	const onDisp = await w.call("GET", "/api/loads/QA771001/stop-details", { user: DISP });
	eq("applied with the switch off: not served; once it is on, served (masked) to dispatch",
		[off.status, on.status, onDisp.status, on.json && on.json.stops && on.json.stops[0].numbers.stop, hasDeny(on.json)], [404, 200, 200, [puOf("QA771001"), "SAMPLE12345"], false]);
	await w.switchOff();
	// Idempotent and add-only.
	const again = await w.apply({ loadIds: ["QA771001"], shownAt });
	eq("the same Apply again: nothing published, no second record or audit row", [again.json.published, again.json.skipped.map((s) => s.reason), w.added().length, auditOf("ratecon_stop_details_reread_apply").length],
		[[], ["not_pending"], 1, 1]);
	// A record the load gained meanwhile is never overwritten.
	w.stopDetails.addRecord({ loadId: "QA771012", details: sdLib.normalizeStopDetails({ stops: [{ type: "pickup", name: "Kept as it was", stopNumbers: ["KEEP-1"] }, { type: "delivery", name: "Kept", stopNumbers: ["KEEP-2"] }] }), source: "ratecon-drop", by: "qa" });
	const kept = w.db.prepare("SELECT * FROM ratecon_stop_details WHERE load_id = 'QA771012'").get();
	// Delivered meanwhile; a newer rate con meanwhile.
	w.rows.find((r) => r["Load ID"] === "QA771016")["Job Status"] = "Delivered";
	const res = await w.apply({ all: true, shownAt });
	eq("Apply all, after a load gained a record and another was delivered: both left out, with their reasons",
		[res.json.published, res.json.skipped.map((s) => [s.loadId, s.reason]).sort()], [[], [["QA771012", "has_record"], ["QA771016", "delivered"]]]);
	eq("...the record the load already had: byte for byte as it was", w.db.prepare("SELECT * FROM ratecon_stop_details WHERE load_id = 'QA771012'").get(), kept);
	eq("...nothing else in the database changed", untouched(), [{ v: "as made" }]);

	// A second world: a newer rate con, a preview that changed, a closed month, an unreadable folder or sheet.
	const v = await mixed();
	await v.preview();
	const vs = await v.state();
	v.addFile(fileOf("QA771001", { name: "Load QA771001 revised.pdf", at: T0 - 30 * MIN, bytes: pdfWith(`${rcText("QA771001")} Revised`) }));
	const newer = await v.apply({ loadIds: ["QA771001"], shownAt: vs.run.updatedAt });
	eq("a newer rate con in the folder after the preview: left out", newer.json.skipped.map((s) => s.reason), ["rate_con_changed"]);
	const stale = await v.apply({ loadIds: ["QA771012"], shownAt: new Date(T0 - 60 * MIN).toISOString() });
	eq("a preview other than the one the server holds: 409 PREVIEW_CHANGED, nothing written, the current preview in the answer",
		[stale.status, stale.json.code, v.added().length, stale.json.state && stale.json.state.run.updatedAt], [409, "PREVIEW_CHANGED", 0, vs.run.updatedAt]);
	const plain = await v.apply({ loadIds: ["QA771016"], shownAt: vs.run.updatedAt.replace(".000Z", "Z") });
	eq("the preview's time written without milliseconds is the same time", [plain.status, plain.json.published], [200, ["QA771016"]]);
	v.db.prepare("INSERT INTO period_locks (period, status, finalized_at) VALUES ('2026-12', 'locked', '2026-12-10T14:00:00Z')").run();
	const closed = await v.apply({ loadIds: ["QA771012"], shownAt: vs.run.updatedAt });
	eq("its month closed meanwhile: left out, nothing written", [closed.json.skipped.map((s) => s.reason), v.added().length], [["closed_month"], 1]);
	v.db.prepare("DELETE FROM period_locks WHERE period = '2026-12'").run();
	v.files = v.files.filter((f) => f.meta.name !== "Load QA771001 revised.pdf");
	v.driveFails = true;
	const blind = await v.apply({ loadIds: ["QA771001", "QA771012"], shownAt: vs.run.updatedAt });
	eq("the folder can't be checked for a newer rate con: the folder's reading left out, the dropped copy's published",
		[blind.json.published, blind.json.skipped.map((s) => [s.loadId, s.reason])], [["QA771012"], [["QA771001", "drive_unreadable"]]]);
	v.driveFails = false;
	v.sheetFails = true;
	const noSheet = await v.apply({ all: true, shownAt: vs.run.updatedAt });
	eq("Job Tracking unreadable: 503, nothing published", [noSheet.status, noSheet.json.code, v.added().length], [503, "SHEET_UNREADABLE", 2]);
	eq("...Apply reads Job Tracking fresh each time", v.calls.invalidate >= 1, true);
}

// ------------------------------------------------------------------ §4b
async function shownOnlySection() {
	section("§4b Apply publishes only what the preview on screen lists");
	if (!rrLib || !sdRuntime || !diRuntime) { ok("the runtimes exist", false); return; }
	const w = await mixed();
	await w.preview();
	const readOf = (id) => w.db.prepare("SELECT id, state FROM ratecon_stop_details_reads WHERE load_id = ? ORDER BY id").all(id);
	// A pending reading of a load the preview lists as left out (an earlier run's, or one written aside).
	const details = JSON.stringify(sdLib.normalizeStopDetails(answerFor("QA771005")));
	w.db.prepare(`INSERT INTO ratecon_stop_details_reads (load_key, load_id, file_ref, purpose, state, details, amounts, read_at, updated_at)
		VALUES ('qa771005', 'QA771005', 'drive:qa-aside', 'reread', 'pending', ?, '[]', ?, ?)`).run(details, new Date(T0 - 5 * MIN).toISOString(), new Date(T0).toISOString());
	let st = await w.state();
	eq("the panel lists QA771005 as left out (no rate con), whatever the ledger holds", w.byId(st, "QA771005").status, "skipped");
	const all = await w.apply({ all: true, shownAt: st.run.updatedAt });
	eq("Apply all publishes exactly the readings the preview lists as pending, never a pending row it doesn't list",
		[all.json.published.sort(), w.added().map((r) => r.load_id).sort()], [["QA771001", "QA771012", "QA771016"], ["QA771001", "QA771012", "QA771016"]]);
	const ticked = await w.apply({ loadIds: ["QA771005"], shownAt: st.run.updatedAt });
	eq("...nor when that load is ticked", [ticked.json.published, ticked.json.skipped.map((s) => s.reason), w.added().length], [[], ["not_pending"], 3]);
	const again = await w.apply({ all: true, shownAt: st.run.updatedAt });
	eq("Apply all again: the published ones aren't listed any more, so nothing is sent or written", [again.json.published, again.json.skipped, w.added().length], [[], [], 3]);

	// A load whose newer rate con reads partial: left out, and its earlier pending reading set aside.
	const s = await mixed();
	await s.preview();
	const first = readOf("QA771001");
	const partial = answerFor("QA771001");
	partial.stops.pop();
	s.answers.QA771001 = partial;
	s.addFile(fileOf("QA771001", { name: "Load QA771001 rev.pdf", at: T0 - 20 * MIN, bytes: pdfWith(`${rcText("QA771001")} Rev`) }));
	s.now += 16 * MIN;
	await s.preview();
	st = await s.state();
	eq("a newer rate con reading partial: the load left out, its earlier pending reading set aside",
		[s.byId(st, "QA771001").status, s.byId(st, "QA771001").reason, s.db.prepare("SELECT state FROM ratecon_stop_details_reads WHERE id = ?").get(first[0].id).state],
		["skipped", "read_partial", "superseded"]);
	const stale = await s.apply({ loadIds: ["QA771001"], shownAt: st.run.updatedAt });
	const staleAll = await s.apply({ all: true, shownAt: st.run.updatedAt });
	eq("...never published, ticked or with Apply all", [stale.json.skipped.map((x) => x.reason), staleAll.json.published.includes("QA771001"), s.added().some((r) => r.load_id === "QA771001")],
		[["not_pending"], false, false]);

	// The reading's own file trashed, renamed to name two loads, or no longer n8n's: left out.
	const f = await mixed();
	await f.preview();
	st = await f.state();
	const fileFor = (id) => f.files.find((x) => x.loadId === id && x.meta.name === `Load ${id}.pdf`);
	fileFor("QA771001").meta.trashed = true;
	fileFor("QA771016").meta.name = "Loads QA771016 and QA771005.pdf";
	const res = await f.apply({ loadIds: ["QA771001", "QA771016"], shownAt: st.run.updatedAt });
	eq("its own file trashed: rate_con_gone; renamed to name two loads: ambiguous_match; nothing published",
		[res.json.published, res.json.skipped.map((x) => [x.loadId, x.reason])], [[], [["QA771001", "rate_con_gone"], ["QA771016", "ambiguous_match"]]]);
	fileFor("QA771001").meta.trashed = false;
	fileFor("QA771001").meta.owners = [{ emailAddress: "someone@example.invalid" }];
	const owner = await f.apply({ loadIds: ["QA771001"], shownAt: st.run.updatedAt });
	eq("...its owner no longer n8n's account: rate_con_gone", owner.json.skipped.map((x) => x.reason), ["rate_con_gone"]);
	eq("...no record written for any of them", f.added().length, 0);

	// The preview moving on while the Super Admin looks (another Preview, another load): Apply refuses, then
	// publishes from the one now shown.
	const m = await mixed();
	await m.preview();
	const seen = (await m.state()).run.updatedAt;
	m.rows.push(loadRow("QA771019"));
	m.addFile(fileOf("QA771019"));
	m.now += 16 * MIN;
	await m.preview();
	const moved = (await m.state()).run.updatedAt;
	const refused = await m.apply({ all: true, shownAt: seen });
	eq("the preview changed after it was shown: 409, nothing published", [moved !== seen, refused.status, refused.json.code, m.added().length], [true, 409, "PREVIEW_CHANGED", 0]);
	const fresh = await m.apply({ all: true, shownAt: moved });
	eq("...the preview now shown: its four pending readings published", [fresh.status, fresh.json.published.sort()], [200, ["QA771001", "QA771012", "QA771016", "QA771019"]]);
}

// ------------------------------------------------------------------ §5
async function sweepSection() {
	section("§5 the emailed rate cons' sweep");
	if (!rrLib || !sdRuntime || !diRuntime) { ok("the runtimes exist", false); return; }
	const OLD = "QA773001";
	const w = await world({ rows: [loadRow(OLD), loadRow("QA773009", { status: "Delivered" })], files: [fileOf(OLD)] });
	await w.pass();
	eq("the switch off: no folder listing, no reading", [w.calls.list.length, w.calls.gemini.length], [0, 0]);
	w.now += 10 * MIN;
	await w.switchOn();
	const onAt = w.now;
	w.now += 2 * MIN;
	// After the switch went on: a new load with its rate con; a new email for the old load; a new load not yet on the sheet;
	// a delivered load's; one not from n8n's account; one named for two loads; one not a PDF.
	const NEW = "QA773002";
	const LATER = "QA773003";
	const denied = answerFor(NEW);
	denied.stops[0].instructions = ["Check in at the guard shack.", `Quote ${DENY} at the gate.`];
	w.answers[NEW] = denied;
	w.rows.push(loadRow(NEW, { assigned: "" }));
	w.addFile(fileOf(NEW, { at: onAt + MIN }));
	w.addFile(fileOf(OLD, { name: `Load ${OLD} rev.pdf`, at: onAt + MIN, bytes: pdfWith(`${rcText(OLD)} Revised`) }));
	w.addFile(fileOf(LATER, { at: onAt + MIN }));
	w.addFile(fileOf("QA773009", { at: onAt + MIN }));
	const stranger = w.addFile(Object.assign(driveFile(`Load ${NEW} copy.pdf`, pdfWith(rcText(NEW)), { at: onAt + MIN, owner: "someone@example.invalid" }), { loadId: NEW }));
	w.addFile(driveFile(`Loads ${NEW} and ${OLD}.pdf`, pdfWith(rcText(NEW)), { at: onAt + MIN }));
	w.addFile(driveFile(`Load ${NEW}.xlsx`, Buffer.from("not a pdf"), { at: onAt + MIN, mime: "application/vnd.ms-excel" }));
	await w.pass();
	const recs = w.records();
	eq("the sweep keeps one record: the new load's, from its new rate con, masked", [recs.map((r) => [r.load_id, r.source]), hasDeny(recs)], [[[NEW, "drive-sweep"]], false]);
	ok("...the deny-list number withheld in place in the kept text", JSON.parse(recs[0].details).stops[0].instructions.some((t) => t.includes("[number withheld]")));
	eq("...one Gemini call, the stop-details request", w.calls.gemini.map((c) => [c.id, c.stopDetailsRequest]), [[NEW, true]]);
	const notes = Object.fromEntries(w.db.prepare("SELECT drive_file_id, state, note FROM ratecon_stop_details_sweep_files").all().map((r) => [w.files.find((f) => f.meta.id === r.drive_file_id).meta.name, `${r.state}:${r.note}`]));
	eq("each file's outcome: the old load's email left for the re-read, the later load waits, the rest left out", notes, {
		[`Load ${NEW}.pdf`]: "done:kept", [`Load ${OLD} rev.pdf`]: "done:predates_switch", [`Load ${LATER}.pdf`]: "waiting:no_load_yet", "Load QA773009.pdf": "done:delivered",
		[`Load ${NEW} copy.pdf`]: "done:uploader_mismatch", [`Loads ${NEW} and ${OLD}.pdf`]: "done:ambiguous_match", [`Load ${NEW}.xlsx`]: "done:not_pdf",
	});
	eq("...a file not from n8n's account is never downloaded", w.calls.download.includes(stranger.meta.id), false);
	eq("...the kept record is audited as a system change, counts only", w.db.prepare("SELECT user_id, role, entity_id, details FROM audit_trail WHERE action = 'ratecon_stop_details_sweep'").all()
		.map((a) => [a.user_id, a.role, a.entity_id, /Test Mill|guard shack/.test(a.details)]), [[0, "system", NEW, false]]);
	const served = await w.call("GET", `/api/loads/${NEW}/stop-details`, { user: SA });
	eq("...and served at once (the switch is on)", [served.status, hasDeny(served.json)], [200, false]);
	// The later load reaches the sheet; its file waits by its ledger row, retried by id after the window moved on.
	w.rows.push(loadRow(LATER, { assigned: "" }));
	w.now += 30 * MIN;
	await w.pass();
	eq("a file that waited for its load: read once the load is on the sheet, past the sweep's window", [w.records().map((r) => r.load_id), w.geminiFor(LATER)], [[NEW, LATER], 1]);
	const calls = w.calls.gemini.length;
	w.now += 5 * MIN;
	await w.pass();
	eq("the next sweeps read nothing again", w.calls.gemini.length, calls);
	// The budget is shared: a Preview that used the window leaves the sweep waiting.
	const b = await world({ rows: Array.from({ length: 6 }, (_, i) => loadRow(`QA77310${i}`)), files: Array.from({ length: 6 }, (_, i) => fileOf(`QA77310${i}`)) });
	await b.pass();
	await b.switchOn();
	b.now += MIN;
	await b.preview();
	eq("a Preview reads 6: the window is spent", b.calls.gemini.length, 6);
	b.rows.push(loadRow("QA773200", { assigned: "" }));
	b.addFile(fileOf("QA773200", { at: b.now }));
	b.now += MIN;
	await b.pass();
	const waitNote = b.db.prepare("SELECT state, note FROM ratecon_stop_details_sweep_files").all().map((r) => `${r.state}:${r.note}`);
	eq("...the sweep's new rate con waits for a slot, unread", [b.calls.gemini.length, waitNote, b.records().length], [6, ["waiting:budget"], 0]);
	b.now += 15 * MIN;
	await b.pass();
	eq("...and is read in the next window", [b.calls.gemini.length, b.records().map((r) => r.load_id)], [7, ["QA773200"]]);

	// The switch, or a month, changing while Gemini reads: asked again with the write.
	const c = await world({ rows: [loadRow("QA773300")], files: [] });
	await c.pass();
	await c.switchOn();
	c.now += MIN;
	const OFF = "QA773301";
	const SHUT = "QA773302";
	c.rows.push(loadRow(OFF, { assigned: "" }), loadRow(SHUT, { assigned: "" }));
	c.addFile(fileOf(OFF, { at: c.now }));
	c.addFile(fileOf(SHUT, { at: c.now + 1000 }));
	c.answers[OFF] = (id) => {
		c.db.prepare("UPDATE app_settings SET value = ? WHERE key = ?").run(JSON.stringify({ enabled: false }), sdRuntime.SETTINGS_KEY);
		return answerFor(id);
	};
	c.now += MIN;
	await c.pass();
	const offRow = c.db.prepare("SELECT state, purpose FROM ratecon_stop_details_reads WHERE load_id = ?").get(OFF);
	const offFiles = Object.fromEntries(c.db.prepare("SELECT drive_file_id, state, note FROM ratecon_stop_details_sweep_files").all()
		.map((r) => [c.files.find((f) => f.meta.id === r.drive_file_id).loadId, `${r.state}:${r.note}`]));
	eq("the switch turned off while a rate con was read: no record; the reading kept for the re-read's Preview; the next file waits",
		[c.records().length, offRow, offFiles], [0, { state: "pending", purpose: "sweep" }, { [OFF]: "done:switched_off", [SHUT]: "waiting:switched_off" }]);
	const d = await world({ rows: [loadRow("QA773400")], files: [] });
	await d.pass();
	await d.switchOn();
	d.now += MIN;
	const MID = "QA773401";
	d.rows.push(loadRow(MID, { assigned: "" }));
	d.addFile(fileOf(MID, { at: d.now }));
	d.answers[MID] = (id) => {
		d.db.prepare("INSERT INTO period_locks (period, status, finalized_at) VALUES ('2026-12', 'locked', '2026-12-10T15:00:00Z')").run();
		return answerFor(id);
	};
	d.now += MIN;
	await d.pass();
	const shut = d.db.prepare("SELECT state, reason FROM ratecon_stop_details_reads WHERE load_id = ?").get(MID);
	eq("its month closed while the rate con was read: no record, the reading left out as closed_month",
		[d.calls.gemini.length, d.records().length, shut], [1, 0, { state: "skipped", reason: "closed_month" }]);
}

// ------------------------------------------------------------------ §6
async function routesSection() {
	section("§6 the routes and the wiring");
	if (!rrLib || !sdRuntime || !diRuntime) { ok("the runtimes exist", false); return; }
	const w = await mixed();
	eq("server.js mounts the four routes", w.blockRoutes.sort(), [`GET ${rrLib.STATE_PATH}`, `GET ${rrLib.EXPORT_PATH}`, `POST ${rrLib.APPLY_PATH}`, `POST ${rrLib.PREVIEW_PATH}`].sort());
	eq("...and starts one 5-minute pass through startsJob, with the deny list loaded", [w.jobs, w.intervals], [["rate-con stop details: emailed rate cons and the re-read"], [5 * 60 * 1000]]);
	const shownAt = new Date(T0).toISOString();
	const tries = [
		["GET", rrLib.STATE_PATH, undefined], ["GET", rrLib.EXPORT_PATH, undefined], ["POST", rrLib.PREVIEW_PATH, {}], ["POST", rrLib.APPLY_PATH, { all: true, shownAt }],
	];
	for (const [method, url, body] of tries) {
		const anon = await w.call(method, url, { user: null, body });
		const others = [];
		for (const u of [DISP, DRIVER, INVESTOR]) others.push((await w.call(method, url, { user: u, body })).status);
		eq(`${method} ${url}: 401 without a session, 403 for a Dispatcher, a Driver, an Investor`, [anon.status, ...others], [401, 403, 403, 403]);
	}
	eq("nothing read or written by a refused caller", [w.calls.gemini.length, w.calls.list.length, w.added().length], [0, 0, 0]);
	const cross = await w.call("POST", rrLib.PREVIEW_PATH, { body: {}, headers: { "Sec-Fetch-Site": "cross-site" } });
	const crossApply = await w.call("POST", rrLib.APPLY_PATH, { body: { all: true, shownAt }, headers: { "Sec-Fetch-Site": "cross-site", Origin: "https://evil.example.invalid" } });
	eq("a write from another site: 403 CROSS_SITE_REFUSED", [cross.status, cross.json && cross.json.code, crossApply.status], [403, "CROSS_SITE_REFUSED", 403]);
	const noHeader = await w.call("POST", rrLib.PREVIEW_PATH, { body: {}, headers: { "X-Requested-With": "" } });
	eq("a write without X-Requested-With: 403", noHeader.status, 403);
	eq("nothing started by a refused write", [(await w.state()).run.status, w.calls.gemini.length], ["none", 0]);
	const nd = await world({ ...mixedWorld(), deny: "" });
	const pv = await nd.call("POST", rrLib.PREVIEW_PATH, { body: {} });
	const ap = await nd.call("POST", rrLib.APPLY_PATH, { body: { all: true, shownAt } });
	const ndState = await nd.state();
	eq("without the deny list: Preview and Apply 409 DENY_LIST_NOT_LOADED, the panel says so, no pass started",
		[pv.status, pv.json.code, ap.status, ap.json.code, ndState.denyListLoaded, nd.jobs.length, nd.calls.gemini.length], [409, "DENY_LIST_NOT_LOADED", 409, "DENY_LIST_NOT_LOADED", false, 0, 0]);
	// The months a load's dates fall in, by server.js's own rules.
	eq("a row's months: the Assigned Date's, and every date's; null where one can't be placed",
		[w.rowMonths(HEADERS, loadRow("QA1")), w.rowMonths(HEADERS, loadRow("QA1", { assigned: "" })).assigned, w.rowMonths(HEADERS, loadRow("QA1", { assigned: "soon" })).assigned],
		[{ assigned: ["2026-12"], all: ["2026-12"] }, [], null]);
	// No folder settings: only the dropped copy is read.
	const nf = await world({ ...mixedWorld(), noUploader: true });
	await nf.preview();
	const nfs = await nf.state();
	eq("without n8n's account set: the folder isn't read; the dropped copy is", [nf.calls.list.length, nfs.driveConfigured, nf.byId(nfs, "QA771012").status, nf.byId(nfs, "QA771001").reason],
		[0, false, "pending", "drive_off"]);
	// The month rule: open only after the newest locked month and up to this one.
	eq("months: before or at the newest lock closed (with or without a lock row), after it open, past this month future",
		["2026-09", "2026-10", "2026-11", "2026-12", "2027-01"].map((mk) => w.monthState(mk)), ["closed", "closed", "closed", "open", "future"]);
	const unlocked = await world({ rows: [loadRow("QA1")] });
	eq("...with no month locked at all, every month up to this one is open", ["2026-09", "2026-12"].map((mk) => unlocked.monthState(mk)), ["open", "open"]);
	// The write limiter: 30 writes per Super Admin in 15 minutes, both POSTs counted together.
	const lim = await world({ rows: [loadRow("QA1")] });
	const statuses = [];
	for (let i = 0; i < 30; i++) statuses.push((await lim.apply({ loadIds: [] })).status);
	const over = await lim.apply({ loadIds: [] });
	const overPreview = await lim.call("POST", rrLib.PREVIEW_PATH, { body: {} });
	const other = await lim.apply({ loadIds: [] }, { id: 9, username: "qa_super_admin_two", role: "Super Admin" });
	eq("the write limiter: 30 writes answered, the 31st 429 RATE_LIMITED, Preview too; another Super Admin's own count",
		[statuses.every((s) => s === 400), over.status, over.json && over.json.code, overPreview.status, other.status], [true, 429, "RATE_LIMITED", 429, 400]);
}

// ------------------------------------------------------------------ §7
async function hygieneSection() {
	section("§7 file names, the CSV's contact, an unreadable folder, an old month");
	if (!rrLib || !sdRuntime || !diRuntime) { ok("the runtimes exist", false); return; }
	// A file name (an email's subject) holding the deny-list number, and a stop holding contact.
	const NAMED = "QA776001";
	const contact = answerFor(NAMED, { details: { equipment: "Van; questions to dock.desk@example.invalid" } });
	contact.stops[0].name = "Test Mill dock 555-010-0177";
	const w = await world({
		rows: [loadRow(NAMED)], answers: { [NAMED]: contact },
		files: [fileOf(NAMED, { name: `Load ${NAMED} carrier ${DENY}.pdf` })],
	});
	await w.preview();
	const st = await w.state();
	const csv = (await w.call("GET", rrLib.EXPORT_PATH)).text;
	const ledgerName = w.db.prepare("SELECT file_name FROM ratecon_stop_details_reads WHERE load_id = ?").get(NAMED).file_name;
	eq("a deny-list number in the file name: withheld in what is kept, shown and exported",
		[w.byId(st, NAMED).status, w.byId(st, NAMED).file.name, ledgerName, hasDeny(st), csv.replace(/\D/g, "").includes(DENY)],
		["pending", `Load ${NAMED} carrier [number withheld].pdf`, `Load ${NAMED} carrier [number withheld].pdf`, false, false]);
	ok("the CSV withholds contact in its text cells; the panel's Super Admin answer keeps the reading as read",
		!/555-010-0177|dock\.desk@/.test(csv) && /\[contact withheld\]/.test(csv) && JSON.stringify(st).includes("555-010-0177"), csv.split("\r\n")[1]);
	ok("...and keeps each number and time whole", csv.includes(`"${puOf(NAMED)}; SAMPLE12345"`) && csv.includes(`"${w.byId(st, NAMED).readAt}"`));

	// The folder unreadable in one pass: its loads wait (noted), the dropped copy is read, the run goes on.
	const f = await world({
		rows: [loadRow("QA776101"), loadRow("QA776102")], files: [fileOf("QA776101")],
		dropped: [{ loadId: "QA776102", bytes: pdfWith(rcText("QA776102")) }],
	});
	f.driveFails = true;
	await f.preview();
	let fs1 = await f.state();
	eq("the folder can't be listed: its load waits (not left out), the dropped copy is read, the run keeps going, noted",
		[f.byId(fs1, "QA776101").status, f.byId(fs1, "QA776101").waiting, f.byId(fs1, "QA776102").status, fs1.run.status, fs1.run.note],
		["waiting", "drive_unreadable", "pending", "running", "drive_unreadable"]);
	f.driveFails = false;
	f.now += 5 * MIN;
	await f.pass();
	fs1 = await f.state();
	eq("...the next pass reads it and the run ends", [f.byId(fs1, "QA776101").status, fs1.run.status, fs1.run.note], ["pending", "done", ""]);

	// An old month with no lock row, before the newest locked one: closed, never read.
	const o = await world({
		rows: [loadRow("QA776201", { assigned: "10/15/2026", pickupAppt: "10/16/2026 08:00", dropAppt: "10/18/2026 14:00" }), loadRow("QA776202")],
		files: [fileOf("QA776201"), fileOf("QA776202")], locks: ["2026-11"],
	});
	await o.preview();
	const os1 = await o.state();
	eq("October without a lock row, November locked: the October load is a closed month's, never downloaded or read",
		[o.byId(os1, "QA776201").status, o.byId(os1, "QA776201").reason, o.downloadsOf("QA776201"), o.geminiFor("QA776201"), o.byId(os1, "QA776202").status],
		["skipped", "closed_month", 0, 0, "pending"]);
}

// ------------------------------------------------------------------ §8
async function readerSection() {
	section("§8 every reading is the stop details' own call");
	const code = wiringBlock().replace(/^\s*\/\/.*$/gm, "");
	ok("the wiring reads each rate con through server.js's stop-details reader, never the 24-field extractor or its normalizer (code only)",
		/\breadStopDetails: \(base64\) => rateconStopDetailsReader\(base64\),/.test(code) && !/runRateConGemini|GEMINI_EXTRA|normalizeRateConFields/.test(code),
		(code.match(/\bread\w*: [^\n]*/g) || []).join(" | "));
	if (!rrLib || !sdRuntime || !diRuntime || !sdLib) { ok("the runtimes exist", false); return; }
	// A Preview over a folder rate con and a dropped copy, then the sweep over a new load's emailed one.
	const w = await world({ rows: [loadRow("QA778001"), loadRow("QA778002")], files: [fileOf("QA778001")], dropped: [{ loadId: "QA778002", bytes: pdfWith(rcText("QA778002")) }] });
	await w.preview();
	await w.switchOn();
	w.now += MIN;
	w.rows.push(loadRow("QA778003", { assigned: "" }));
	w.addFile(fileOf("QA778003", { at: w.now }));
	w.now += MIN;
	await w.pass();
	const st = await w.state();
	eq("Preview and the sweep: one Gemini request per rate con, each exactly the stop-details request, to the reader's model; the 24-field extractor never called",
		[w.calls.gemini.map((c) => [c.id, c.stopDetailsRequest, /\/models\/qa-model:generateContent$/.test(c.url)]), w.calls.extractor],
		[[["QA778001", true, true], ["QA778002", true, true], ["QA778003", true, true]], 0]);
	const recs = w.records();
	eq("...the two re-read readings pending, the new load's record kept by the sweep with the load's Payment as its amount (the call reads no pay)",
		[w.byId(st, "QA778001").status, w.byId(st, "QA778002").status, recs.map((r) => [r.load_id, r.source, JSON.parse(r.amounts)])],
		["pending", "pending", [["QA778003", "drive-sweep", ["$1,200.00"]]]]);
	// A key Google refuses: the pause load ingestion and the driver-instructions sweep share is set, as
	// after the drag-and-drop's call, and the re-read waits too.
	const r = await world({ rows: [loadRow("QA778101"), loadRow("QA778102")], files: [fileOf("QA778101"), fileOf("QA778102")], answers: { QA778101: refused } });
	await r.preview();
	const rs = await r.state();
	eq("a refused key: the shared pause set, the re-read paused 30 minutes, nothing more read",
		[r.ingestionAt, rs.budget.pausedUntil, r.calls.gemini.length, r.byId(rs, "QA778102").waiting, r.calls.extractor], [T0, new Date(T0 + 30 * MIN).toISOString(), 1, "paused", 0]);
}

(async () => {
	await guard("§1", async () => rulesSection());
	await guard("§2", budgetSection);
	await guard("§3", previewSection);
	await guard("§4", applySection);
	await guard("§4b", shownOnlySection);
	await guard("§5", sweepSection);
	await guard("§6", routesSection);
	await guard("§7", hygieneSection);
	await guard("§8", readerSection);
	for (const s of openServers) s.close();
	console.log(`\ntest-ratecon-stop-details-reread: ${pass} passed, ${failures.length} failed`);
	process.exit(failures.length ? 1 : 0);
})();
