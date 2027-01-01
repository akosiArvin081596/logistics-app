#!/usr/bin/env node
/**
 * scripts/test-investor-document-scope.js: which load and legal documents an Investor lists and opens.
 *
 * Behind the in-app switch "Investor document privacy" (lib/investor-document-privacy-switch.js, off
 * until a Super Admin turns it on; off answers exactly as before). On, a load document (GET
 * /api/investor/documents and the uploads root) belongs to the investor its load's Owner ID names; a
 * blank Owner ID goes to the owner of the truck the load's driver held that day; any other load, and
 * one not on Job Tracking, is office only. So is a load whose Job Tracking rows don't all give one
 * investor, one whose truck changed owner on or after its day, one with a blank Owner ID and no
 * readable pickup, and one whose Owner ID is not a whole number. The document kinds do not change.
 * On, a legal document's file (/uploads/legal/) opens for a Super Admin, a Dispatcher and the
 * investor whose truck or profile it is filed on: exactly the files GET /api/legal-documents lists
 * him. A driver opens his documents through the app's own document routes, not by this path.
 *
 * Real: the routes, the uploads guards and every app.use("/uploads...") mount, lifted from server.js
 * and run over HTTP in front of a real express.static; the switch module and the rule in lib/.
 * Fixture: an in-memory database and a Job Tracking read holding made-up people, trucks and loads.
 *
 *   §1 each investor lists and opens his own loads' documents and no other
 *   §2 the company name plays no part
 *   §3 the full matrix, and a second move changes nothing filed
 *   §4 the kinds and columns are unchanged; the 500-row cap counts his own rows
 *   §5 the switch off answers exactly as before
 *   §6 "could not check" is a retryable 503, the same for every file name
 *   §7 the day a load counts on, in four time zones and on a DST day
 *   §8 source pins and the portal's line
 *   §9 mutants: each protective clause removed flips its section
 *   §10 the count report: read-only, counts by investor id only
 *   §11 a load number on several rows; a truck that changed owner; an Owner ID that is no number;
 *       a cancelled or deleted load
 *   §12 legal files: on, off, "could not check", and their mutants
 *
 * Run:      node scripts/test-investor-document-scope.js              (exits 1 on any failure)
 * Base:     SERVER_JS=<a copy of the base server.js> node scripts/test-investor-document-scope.js
 * Off dump: node scripts/test-investor-document-scope.js --off-dump   (every switch-off answer, to diff)
 */

"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const { createRequire } = require("module");
const express = require("express");
const Database = require("better-sqlite3");
const { serverSource } = require("./lib/server-source");
const lift = require("./lib/server-lift");
const SWITCH = require("../lib/investor-document-privacy-switch");
const { keepEveryRow } = require("../lib/job-tracking-every-row");

const ROOT = path.join(__dirname, "..");
const MODE = ["--tz-child", "--off-dump"].find((m) => process.argv.includes(m)) || "";
const serverRequire = createRequire(path.join(ROOT, "server.js"));

let passed = 0;
let failed = 0;
function ok(name, cond, detail) {
	if (cond) passed++; else failed++;
	console.log(cond ? `ok    ${name}` : `FAIL  ${name}${detail ? `  [${detail}]` : ""}`);
}
const section = (title) => console.log(`\n${title}`);
function die(msg) { console.error(`FAIL  ${msg}`); process.exit(1); }

// ---------------------------------------------------------------------------
// Lifting
// ---------------------------------------------------------------------------
const SRC = serverSource();
const { decls } = lift.indexDeclarations(SRC);
const LIST_HEAD = 'app.get("/api/investor/documents", requireRole("Super Admin", "Investor"), async (req, res) => {';
if (SRC.split(`\n${LIST_HEAD}`).length !== 2) die("expected exactly one GET /api/investor/documents");
const LEGAL_HEAD = 'app.get("/api/legal-documents", requireRole("Super Admin", "Investor"), (req, res) => {';
if (SRC.split(`\n${LEGAL_HEAD}`).length !== 2) die("expected exactly one GET /api/legal-documents");
// Every /uploads mount, in file order: the order is part of the guard.
const MOUNTS = SRC.match(/^app\.use\("\/uploads(?:.*\);$|[\s\S]*?^\}.*;$)/gm) || [];
if (MOUNTS.length !== 4) die(`found ${MOUNTS.length} /uploads mounts, expected 4`);
const PROVIDED = [
	"app", "express", "path", "fs", "db", "DATA_DIR", "__dirname", "require", "console", "getJobTrackingCached", "loadBelongsToDriver",
	"rateconViewGate", "investorDocumentPrivacy", "guardDriverSignedDoc", "guardInvestorSignedDoc", "guardInvoicePdf", "guardDrugTestFile",
	"guardExpenseReceipt", "guardChatAttachment",
];
// Nothing that serves, schedules, mails or reaches Google may come along.
const DENIED = ["server", "io", "getSheets", "sendEmail", "transporter", "SPREADSHEET_ID", "KEY_FILE", "startsJob", "sessionMiddleware", "getDrive"];
const ROOTS = ["requireAuth", "requireRole", "uploadsPathGuard", "uploadMissLimiter", "guardRootLoadDocument", "investorDocumentScope", "INLINE_SAFE_UPLOAD_EXTS"];
const LIFTED = lift.closure(SRC, { roots: ROOTS, routes: [LIST_HEAD, LEGAL_HEAD], provided: PROVIDED, denied: DENIED });
const LIB_FILE = path.join(ROOT, "lib", "investor-document-scope.js");
const BASE_PARTS = {
	decl: [...new Set(LIFTED.names.map((n) => decls.get(n)))].sort((a, b) => a.start - b.start).map((d) => d.text).join("\n"),
	routes: `${MOUNTS.join("\n")}\n${lift.liftRoute(SRC, LIST_HEAD)}\n${lift.liftRoute(SRC, LEGAL_HEAD)}`,
	lib: fs.existsSync(LIB_FILE) ? fs.readFileSync(LIB_FILE, "utf8") : "",
};

// ---------------------------------------------------------------------------
// The made-up world
// ---------------------------------------------------------------------------
const MIRA = "Mira Testline";   // drives TEST-B1 (investor B), then TEST-A1 (investor A)
const OTTO = "Otto Stayput";    // drives TEST-B1 after Mira leaves it
const NOLA = "Nola Sampledrive"; // drives TEST-S1 throughout, sold by B to A
const PELL = "Pell Madeup";      // drives TEST-S2 throughout, whose owner change has an unreadable time
const A = 501;
const B = 502;
const C = 503;                  // an investor with no trucks and no documents
const U = {
	sa: { id: 1, role: "Super Admin", username: "super_admin_test" },
	disp: { id: 2, role: "Dispatcher", username: "dispatch_test" },
	mira: { id: 10, role: "Driver", username: "mira_test", driverName: MIRA },
	a: { id: A, role: "Investor", username: "inv_alder_test" },
	b: { id: B, role: "Investor", username: "inv_birch_test" },
	c: { id: C, role: "Investor", username: "inv_cedar_test" },
};
const INVESTORS = [["A", U.a], ["B", U.b], ["C", U.c]];
const COMPANY = { [A]: "Alder Test Haul LLC", [B]: "Birch Test Freight LLC", [C]: "" };
const TRUCK = { a1: 21, b1: 22, sold: 23, soldNoTime: 24, company: 25 };
const SOLD_AT = "2026-10-05T03:30:00.000Z";   // 11:30 PM on October 4, the business day

const JT_HEADERS = ["Load ID", "Driver", "Job Status", "Pickup Appointment", "Assigned Date", "Owner ID"];
// [load id, driver, status, pickup, assigned, Owner ID cell, the owner the rule must give]
const LOADS = [
	["L-B1", MIRA, "Delivered", "2026-09-10", "2026-09-09", "502", B],
	["L-B2", MIRA, "Delivered", "2026-09-20", "2026-09-19", "", B],
	["L-B3", MIRA, "Delivered", "2026-09-25", "2026-09-24", "502", B],
	["L-B5", MIRA, "Delivered", "2026-10-14T23:30", "2026-10-13", "", B],      // the evening before the move
	["L-B6", MIRA, "Delivered", "2026-10-22", "2026-10-21", "502", B],         // B's load, hauled while Mira held A's truck
	["L-BM", MIRA, "Delivered", "2026-10-15", "2026-10-14", "", A],            // the move day
	["L-A1", MIRA, "Dispatched", "2026-10-20", "2026-10-19", "501", A],
	["L-A2", MIRA, "Delivered", "2026-10-25", "2026-10-24", "", A],
	["L-A3", MIRA, "Delivered", "2026-11-01", "2026-10-31", "", A],            // the DST day
	["L-U1", MIRA, "Delivered", "", "2026-10-26", "", null],                   // no pickup, the date left after Mira's move to A's truck
	["L-U2", MIRA, "Delivered", "", "2026-10-13", "", null],                   // ...and before it
	["L-U3", OTTO, "Delivered", "TBD", "2026-10-26", "", null],                // a pickup that is no date, the driver of one truck only
	["L-O1", OTTO, "Delivered", "2026-10-20", "2026-10-19", "502", B],
	["L-C0", MIRA, "Delivered", "2026-09-12", "2026-09-11", "0", 0],           // a company truck
	["L-X", MIRA, "Delivered", "2026-08-01", "2026-07-31", "", null],          // no dated truck that day
	// More rows of these are in ABOVE and BELOW.
	["L-T1", MIRA, "Delivered", "2026-10-20", "2026-10-19", "501", null],      // B's row below
	["L-T2", MIRA, "Delivered", "2026-10-20", "2026-10-19", "501", null],      // B's row above
	["L-T3", MIRA, "Delivered", "2026-10-20", "2026-10-19", "501", null],      // B's cancelled "#" copy below
	["L-T4", MIRA, "Delivered", "2026-10-20", "2026-10-19", "501", null],      // B's cancelled "#" copy above
	["L-T5", MIRA, "Delivered", "2026-09-20", "2026-09-19", "502", B],         // B's own cancelled "#" copy above
	["L-T6", MIRA, "Delivered", "2026-09-20", "2026-09-19", "", B],            // B's own row below, Owner ID filled
	["L-T7", MIRA, "Delivered", "2026-10-20", "2026-10-19", "501", null],      // a row above that names no one
	["L-T8", MIRA, "Delivered", "2026-10-20", "2026-10-19", "501", null],      // the company's row above
	["L-T9", MIRA, "Delivered", "2026-10-20", "2026-10-19", "502", null],      // A's row above and A's row below
	["L-S1", NOLA, "Delivered", "2026-10-03", "2026-10-02", "", null],         // the day before the sale
	["L-S2", NOLA, "Delivered", "2026-10-04", "2026-10-03", "", null],         // the day of the sale: two owners
	["L-S3", NOLA, "Delivered", "2026-10-05", "2026-10-04", "", A],            // the day after
	["L-S4", NOLA, "Delivered", "2026-10-03", "2026-10-02", "502", B],         // before the sale, Owner ID filled
	["L-S5", PELL, "Delivered", "2026-10-20", "2026-10-19", "", null],         // no telling when that truck was sold
	["L-S6", PELL, "Delivered", "2026-10-20", "2026-10-19", "502", B],
	["L-S7", NOLA, "Delivered", "", "2026-10-12", "", null],                   // no pickup, and the date left is after the sale
	["L-S8", NOLA, "Delivered", "TBD", "2026-10-12", "", null],                // a pickup that is no date
	["L-S9", NOLA, "Delivered", "", "2026-10-12", "501", A],                   // no pickup, Owner ID filled
	["L-N1", MIRA, "Delivered", "2026-10-20", "2026-10-19", "501 / 502", null],
	["L-N2", MIRA, "Delivered", "2026-10-20", "2026-10-19", "501x", null],
	["L-N3", MIRA, "Delivered", "2026-10-20", "2026-10-19", "502.7", null],
	["L-N4", MIRA, "Delivered", "2026-10-20", "2026-10-19", " 501 ", A],
	["L-N5", MIRA, "Delivered", "2026-10-20", "2026-10-19", "none", null],
	["L-K1", MIRA, "Cancelled", "2026-10-20", "2026-10-19", "501", A],         // cancelled, still on the sheet
	["L-K2", MIRA, "Cancelled", "2026-10-20", "2026-10-19", "", A],
	["L-K3", MIRA, "Delivered", "2026-10-20", "2026-10-19", "501", A],         // deleted in the app, still on the sheet
];
const ABOVE = [
	["L-T2", MIRA, "Delivered", "2026-10-20", "2026-10-19", "502"],
	["#L-T4", MIRA, "Cancelled", "2026-10-20", "2026-10-19", "502"],
	["#L-T5", MIRA, "Cancelled", "2026-09-20", "2026-09-19", "502"],
	["L-T7", MIRA, "Delivered", "2026-08-01", "2026-07-31", ""],
	["L-T8", MIRA, "Delivered", "2026-10-20", "2026-10-19", "0"],
	["L-T9", MIRA, "Delivered", "2026-10-20", "2026-10-19", "501"],
	["", MIRA, "Delivered", "2026-10-20", "2026-10-19", "501"],                // no Load ID
];
const BELOW = [
	["L-T1", MIRA, "Delivered", "2026-10-20", "2026-10-19", "502"],
	["#L-T3", MIRA, "Cancelled", "2026-10-20", "2026-10-19", "502"],
	["L-T6", MIRA, "Delivered", "2026-09-20", "2026-09-19", "502"],
	["L-T9", MIRA, "Delivered", "2026-10-20", "2026-10-19", "501"],
];
// Why each office-only load above is one, as the count report groups them.
const HELD_ROWS = ["l-t1", "l-t2", "l-t3", "l-t4", "l-t7", "l-t8", "l-t9"];
const HELD_SOLD = ["l-s1", "l-s2", "l-s5"];
const HELD_UNDATED = ["l-u1", "l-u2", "l-u3", "l-s7", "l-s8"];
const HELD_NUMBER = ["l-n1", "l-n2", "l-n3", "l-n5"];
const HELD = [...HELD_ROWS, ...HELD_SOLD, ...HELD_UNDATED, ...HELD_NUMBER];
const keyOf = (id) => String(id == null ? "" : id).trim().toLowerCase().replace(/^#/, "");
const OWNER = new Map(LOADS.map((l) => [keyOf(l[0]), l[6]]));
OWNER.set(keyOf("L-Z"), null);   // documents only: no Job Tracking row
OWNER.set("", null);             // documents filed under no load
const NOT_TRACKED = ["l-z", ""];
const LOADS_OF = (owner) => new Set([...OWNER].filter(([, o]) => o === owner).map(([k]) => k));
const everyRow = (headers = JT_HEADERS) => [...ABOVE, ...LOADS, ...BELOW].map((l, i) => Object.fromEntries([["_rowIndex", i + 2], ...headers.map((h, j) => [h, l[j]])]));
const deduplicateLoads = new Function(`${decls.get("deduplicateLoads").text}\nreturn deduplicateLoads;`)();
// As getJobTrackingCached() answers: one row a load (the bottom one), with every row kept beside it.
function jobTracking(headers = JT_HEADERS) {
	const read = { headers: [...headers], data: everyRow(headers) };
	keepEveryRow(read, read.data);
	read.data = deduplicateLoads(read.data, read.headers);
	return read;
}

// documents: [load_id as stored, filed driver, type, file name, deleted]
const DOCS = [];
let seq = 1788000000000;
const fileFor = (load, type) => `${String(load).replace(/[^A-Za-z0-9-]/g, "")}_${type}_${seq++}.pdf`;
function addDoc(load, driver, type, deleted = null, name = fileFor(load, type)) {
	DOCS.push([load, driver, type, name, deleted]);
	return name;
}
for (const l of LOADS) for (const type of ["POD", "BOL", "Receipt", "Other"]) addDoc(l[0] === "L-B3" ? "#L-B3" : l[0], l[1], type);
addDoc("L-Z", MIRA, "POD");
const F_NO_LOAD = addDoc("", MIRA, "POD");
const F_RATECON = addDoc("L-B1", MIRA, "RATECON");
const F_DELETED = addDoc("L-A1", MIRA, "POD", "2026-10-21T00:00:00Z");
const F_SHARED = addDoc("L-A1", MIRA, "BOL");          // one name, rows on A's and B's loads
addDoc("L-B1", MIRA, "BOL", null, F_SHARED);
addDoc("L-A2", "", "Other");                           // filed under no one, on A's load
const ALL_FILES = [...new Set(DOCS.map((d) => d[3]))];
const LIVE = DOCS.filter((d) => !d[4] && d[2] !== "RATECON");
const ownersOfFile = (name) => new Set(LIVE.filter((d) => d[3] === name).map((d) => OWNER.get(keyOf(d[0]))).filter(Boolean));
const fileOn = (load) => DOCS.find((d) => keyOf(d[0]) === keyOf(load))[3];
// One minute apart, so the list's order is fixed.
const stampOf = (i) => new Date(Date.UTC(2026, 10, 2, 12, i)).toISOString().slice(0, 19);

const DDL = [
	"CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT, updated_by TEXT)",
	"CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, role TEXT, company_name TEXT DEFAULT '', full_name TEXT DEFAULT '')",
	"CREATE TABLE investors (id INTEGER PRIMARY KEY, user_id INTEGER UNIQUE)",
	"CREATE TABLE trucks (id INTEGER PRIMARY KEY, unit_number TEXT UNIQUE, make TEXT DEFAULT '', model TEXT DEFAULT '', owner_id INTEGER DEFAULT 0, assigned_driver TEXT DEFAULT '', driver_pay_daily REAL DEFAULT 0, routemate_vehicle_id TEXT DEFAULT '')",
	"CREATE TABLE truck_assignments (id INTEGER PRIMARY KEY AUTOINCREMENT, truck_id INTEGER, driver_name TEXT DEFAULT '', start_date TEXT DEFAULT '', end_date TEXT DEFAULT '')",
	"CREATE TABLE carrier_driver_history (id INTEGER PRIMARY KEY AUTOINCREMENT, carrier_name TEXT NOT NULL, driver_name TEXT NOT NULL, started_at TEXT, ended_at TEXT)",
	`CREATE TABLE drivers_directory (id INTEGER PRIMARY KEY, driver_name TEXT NOT NULL, carrier_name TEXT DEFAULT '', state TEXT, city TEXT, zip TEXT, address TEXT,
		trucks TEXT, hazmat TEXT, phone TEXT, cell TEXT, email TEXT, dot TEXT, mc TEXT, rating TEXT, status TEXT DEFAULT 'active')`,
	`CREATE TABLE documents (id INTEGER PRIMARY KEY AUTOINCREMENT, load_id TEXT NOT NULL, driver TEXT NOT NULL, type TEXT NOT NULL, file_name TEXT NOT NULL,
		drive_url TEXT DEFAULT '', uploaded_at DATETIME, deleted_at DATETIME DEFAULT NULL)`,
	`CREATE TABLE audit_trail (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, user_id INTEGER NOT NULL, username TEXT NOT NULL, role TEXT NOT NULL,
		action TEXT NOT NULL, entity TEXT NOT NULL, entity_id TEXT DEFAULT '', details TEXT DEFAULT '', created_at DATETIME DEFAULT CURRENT_TIMESTAMP, via TEXT DEFAULT '')`,
	"CREATE TABLE deleted_loads (id INTEGER PRIMARY KEY AUTOINCREMENT, load_id TEXT NOT NULL, row_index INTEGER DEFAULT 0, deleted_at DATETIME DEFAULT CURRENT_TIMESTAMP, deleted_by TEXT DEFAULT '')",
	`CREATE TABLE legal_documents (id INTEGER PRIMARY KEY, truck_id INTEGER DEFAULT 0, doc_type TEXT DEFAULT 'Other', file_url TEXT DEFAULT '', uploaded_at DATETIME,
		investor_id INTEGER DEFAULT 0, driver_id INTEGER DEFAULT 0, visible_to_driver INTEGER NOT NULL DEFAULT 0)`,
];
const INVESTOR_ROW = { [A]: 61, [B]: 62, [C]: 63 };
// Legal documents: [name, type, truck, investor row, driver, visible to the driver, whose it is].
const LEGAL = [
	["truck_21_Registration_1.pdf", "Registration", TRUCK.a1, 0, 0, 0, A],
	["truck_21_Driver_s_License_2.pdf", "Driver's License", TRUCK.a1, 0, 0, 0, A],
	["truck_22_Registration_3.pdf", "Registration", TRUCK.b1, 0, 0, 0, B],
	["truck_22_Medical_Card_4.pdf", "Medical Card", TRUCK.b1, 0, 0, 1, B],
	["investor_61_Tax_5.pdf", "Tax", 0, INVESTOR_ROW[A], 0, 0, A],
	["investor_62_Tax_6.pdf", "Tax", 0, INVESTOR_ROW[B], 0, 0, B],
	["driver_1_Medical_Card_7.pdf", "Medical Card", 0, 0, 1, 1, null],        // shared with Mira, who drives A's truck
	["truck_25_Registration_8.pdf", "Registration", TRUCK.company, 0, 0, 0, null],
];
const LEGAL_NAMES = LEGAL.map((l) => l[0]);
const [LEGAL_A, , LEGAL_B] = LEGAL_NAMES;
const LEGAL_NO_ROW = "truck_21_Other_9.pdf";       // on disk, with no row
const LEGAL_MISSING = "truck_21_Other_10.pdf";     // neither
const LEGAL_NESTED = "sub/truck_21_Registration_1.pdf";
// On disk under these spellings only where the file system ignores letter case.
const LEGAL_ODD = [`/uploads/LEGAL/${LEGAL_A}`, `/uploads/legal/${LEGAL_A.toUpperCase()}`, `/uploads/legal/${LEGAL_NESTED}`, `/uploads/legal/${LEGAL_A}/`,
	`/uploads/legal/sub%2F${LEGAL_A}`, "/uploads/legal", "/uploads/legal/", "/uploads/legal/sub/"];
const LEGAL_QUERIES = ["", `?truck_id=${TRUCK.a1}`, `?truck_id=${TRUCK.b1}`, `?truckId=${TRUCK.company}`, "?unit_number=test-b1", `?investor_id=${INVESTOR_ROW[B]}`, "?driver_id=1"];
const NO_RECORD = { id: 504, role: "Investor", username: "inv_dogwood_test" };   // no trucks, no investor record
const addLegalRow = (db, url) => db.prepare("INSERT INTO legal_documents (truck_id, file_url, uploaded_at) VALUES (?, ?, ?)").run(TRUCK.a1, url, stampOf(30));
const legalNamesOf = (id) => LEGAL.filter((l) => l[6] === id).map((l) => l[0]);
const legalListed = (r) => ((r.json && r.json.documents) || []).map((d) => d.file_url.replace("/uploads/legal/", ""));
// Lines of guardLegalDocument() and investorLegalDocumentScope() the mutants remove.
const LEGAL_CANT_TELL = "if (sentIfLoadOwnershipUnverified(res, on)) return;";
const LEGAL_OFF = "if (!on) return next();";
const LEGAL_FLAT = 'if (!file || file.includes("/") || `/uploads${norm}` !== url) return res.status(404).end();';
const LEGAL_TRUCKS = "if (truckIds.length) {";
const LEGAL_PROFILE = "if (investorId) {";

const audit = (db, timestamp, truck, action = "update_truck_owner", entity = "truck") => db.prepare(
	"INSERT INTO audit_trail (timestamp, user_id, username, role, action, entity, entity_id, details) VALUES (?, 1, 'super_admin_test', 'Super Admin', ?, ?, ?, 'made up')").run(timestamp, action, entity, String(truck));

function seed(db) {
	for (const sql of DDL) db.exec(sql);
	const run = (sql, ...rows) => { const s = db.prepare(sql); for (const r of rows) s.run(...r); };
	run("INSERT INTO users (id, username, role, company_name) VALUES (?, ?, ?, ?)", ...Object.values(U).map((u) => [u.id, u.username, u.role, COMPANY[u.id] || ""]));
	run("INSERT INTO investors (id, user_id) VALUES (?, ?)", ...[A, B, C].map((id) => [INVESTOR_ROW[id], id]));
	run("INSERT INTO trucks (id, unit_number, owner_id, assigned_driver) VALUES (?, ?, ?, ?)", [TRUCK.a1, "TEST-A1", A, MIRA], [TRUCK.b1, "TEST-B1", B, OTTO],
		[TRUCK.sold, "TEST-S1", A, NOLA], [TRUCK.soldNoTime, "TEST-S2", B, PELL], [TRUCK.company, "TEST-C1", 0, ""]);
	run("INSERT INTO deleted_loads (load_id, deleted_by) VALUES (?, ?)", ["L-K3", "super_admin_test"]);
	audit(db, SOLD_AT, TRUCK.sold);
	audit(db, "2026-09-02T15:00:00.000Z", TRUCK.sold);
	audit(db, "sometime in October", TRUCK.soldNoTime);
	// Neither is an owner change of TEST-A1.
	audit(db, "2026-12-01T15:00:00.000Z", TRUCK.a1, "update_truck_driver");
	audit(db, "2026-12-01T15:00:00.000Z", TRUCK.a1, "update_truck_owner", "expense");
	const MOVE = "2026-10-15T12:00:00.000Z";
	run("INSERT INTO truck_assignments (truck_id, driver_name, start_date, end_date) VALUES (?, ?, ?, ?)",
		[TRUCK.b1, MIRA, "2026-09-01T12:00:00.000Z", MOVE], [TRUCK.a1, MIRA, MOVE, ""], [TRUCK.b1, OTTO, MOVE, ""],
		[TRUCK.sold, NOLA, "2026-09-01T12:00:00.000Z", ""], [TRUCK.soldNoTime, PELL, "2026-09-01T12:00:00.000Z", ""]);
	run("INSERT INTO carrier_driver_history (carrier_name, driver_name, started_at, ended_at) VALUES (?, ?, ?, ?)",
		[COMPANY[B], MIRA, "2026-09-01T12:00:00.000Z", MOVE], [COMPANY[A], MIRA, MOVE, null], [COMPANY[B], OTTO, MOVE, null]);
	run("INSERT INTO drivers_directory (id, driver_name, carrier_name) VALUES (?, ?, ?)", [1, MIRA, COMPANY[A]], [2, OTTO, COMPANY[B]]);
	run("INSERT INTO documents (load_id, driver, type, file_name, drive_url, uploaded_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
		...DOCS.map((d, i) => [d[0], d[1], d[2], d[3], `/uploads/${d[3]}`, stampOf(i), d[4]]));
	run("INSERT INTO legal_documents (doc_type, truck_id, investor_id, driver_id, visible_to_driver, file_url, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
		...LEGAL.map((l, i) => [...l.slice(1, 6), `/uploads/legal/${l[0]}`, stampOf(i)]));
	return db;
}
const setSwitch = (db, value, key = SWITCH.SETTINGS_KEY) =>
	db.prepare("INSERT OR REPLACE INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, '', '')").run(key, value);
const ON = '{"enabled":true}';

// ---------------------------------------------------------------------------
// The app
// ---------------------------------------------------------------------------
const agent = new http.Agent({ keepAlive: false, maxSockets: Infinity });
const servers = [];
const tmpDirs = [];
const tmpDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "investor-doc-scope-")); tmpDirs.push(d); return d; };
const viewerGate = serverRequire("./lib/ratecon-pdf-route").viewerGate(serverRequire("./lib/listed-accounts").parseListedAccountIds(undefined));
const body = (name) => `BODY:${name}`;
const FILES_DIR = tmpDir();
fs.mkdirSync(path.join(FILES_DIR, "uploads", "legal", "sub"), { recursive: true });
for (const name of ALL_FILES) fs.writeFileSync(path.join(FILES_DIR, "uploads", name), body(name));
for (const name of [...LEGAL_NAMES, LEGAL_NO_ROW, LEGAL_NESTED]) fs.writeFileSync(path.join(FILES_DIR, "uploads", "legal", name), body(name));

// stored: the switch's app_settings value (null = no row). The switch is on unless a case says otherwise.
async function build({ stored = ON, jtFails = false, parts = BASE_PARTS } = {}) {
	const db = seed(new Database(":memory:"));
	if (stored !== null) setSwitch(db, stored);
	const app = express();
	app.use((req, res, next) => {
		const raw = req.headers["x-test-user"];
		req.session = raw ? { user: JSON.parse(raw) } : {};
		next();
	});
	const logs = [];
	const clock = { now: Date.UTC(2026, 10, 3) };
	const quiet = { log() {}, info() {}, warn: (...a) => logs.push(a.join(" ")), error: (...a) => logs.push(a.join(" ")) };
	const jt = jobTracking();
	const state = { jtFails, jt, reads: 0 };
	const stub = (name) => (req, res) => { res.setHeader("X-Test-Guard", name); res.status(404).end(); };
	const ruleModule = () => { const m = { exports: {} }; new Function("module", "exports", parts.lib)(m, m.exports); return m.exports; };
	const deps = {
		app, express, path, fs, db, DATA_DIR: FILES_DIR, __dirname: FILES_DIR, console: quiet,
		require: (m) => (m === "./lib/investor-document-scope" ? ruleModule() : serverRequire(m)),
		getJobTrackingCached: async () => { state.reads++; if (state.jtFails) throw new Error("made-up Sheets outage"); return state.jt; },
		loadBelongsToDriver: async (loadId, driverName) => {
			const row = jt.data.find((r) => keyOf(r["Load ID"]) === keyOf(loadId));
			return !!row && row.Driver === driverName;
		},
		rateconViewGate: viewerGate,
		investorDocumentPrivacy: SWITCH.create({ db, logAudit() {}, notifyChange() {}, log: quiet, clock: () => clock.now }),
		guardDriverSignedDoc: stub("signed"), guardInvestorSignedDoc: stub("investor-signed"), guardInvoicePdf: stub("invoices"),
		guardDrugTestFile: stub("onboarding"), guardExpenseReceipt: stub("receipts"), guardChatAttachment: stub("chat"),
	};
	const names = Object.keys(deps);
	const mod = new Function(...names, `${parts.decl}\n${parts.routes}\nreturn { uploadMissCounts };`)(...names.map((n) => deps[n]));
	const server = http.createServer(app);
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	servers.push(server);
	const get = (urlPath, user) => new Promise((resolve, reject) => {
		http.get({ host: "127.0.0.1", port: server.address().port, path: urlPath, agent, headers: user ? { "x-test-user": JSON.stringify(user) } : {} }, (res) => {
			const chunks = [];
			res.on("data", (c) => chunks.push(c));
			res.on("end", () => {
				const text = Buffer.concat(chunks).toString("utf8");
				let json = null;
				try { json = JSON.parse(text); } catch { json = null; }
				resolve({ status: res.statusCode, headers: res.headers, text, json });
			});
		}).on("error", reject);
	});
	const raw = (urlPath, user) => { mod.uploadMissCounts.clear(); return get(urlPath, user); };
	const file = (name, user) => raw(`/uploads/${encodeURIComponent(name)}`, user);
	const legal = (name, user) => raw(`/uploads/legal/${name}`, user);
	return { get, raw, file, legal, db, logs, clock, state };
}

async function listed(T, user, query = "") {
	const r = await T.get(`/api/investor/documents${query}`, user);
	const docs = r.json && Array.isArray(r.json.documents) ? r.json.documents : [];
	return { status: r.status, docs, r, loads: new Set(docs.map((d) => keyOf(d.load_id))), files: new Set(docs.map((d) => d.file_name)) };
}
const opens = async (T, user, name) => { const r = await T.file(name, user); return r.status === 200 && r.text === body(name); };
// The drivers whose documents each investor lists with the switch off.
const FILED_UNDER = { [A]: [MIRA, NOLA], [B]: [MIRA, OTTO, PELL], [C]: [] };
const setEq = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));
const show = (s) => JSON.stringify([...s].sort());
const UNVERIFIED = (r) => r.status === 503 && !!r.json && r.json.code === "LOAD_OWNERSHIP_UNVERIFIED" && r.json.retryable === true && r.headers["retry-after"] === "5" && !("documents" in r.json);

// Every answer an investor, the office and a driver get, for a byte comparison.
async function everyAnswer(T) {
	const out = [];
	const keep = (r) => [r.status, r.headers["content-type"] || "", r.headers["cache-control"] || "", r.headers["retry-after"] || "", r.text];
	for (const u of Object.values(U)) {
		for (const q of ["", `?as_user_id=${A}`, "?as_user_id=999"]) out.push([u.username, `list${q}`, ...keep(await T.get(`/api/investor/documents${q}`, u))]);
		for (const name of [...ALL_FILES, "L-A1_POD_1.pdf"]) out.push([u.username, name, ...keep(await T.file(name, u))]);
		for (const q of LEGAL_QUERIES) out.push([u.username, `legal list${q}`, ...keep(await T.get(`/api/legal-documents${q}`, u))]);
		for (const p of [...[...LEGAL_NAMES, LEGAL_NO_ROW, LEGAL_MISSING].map((n) => `/uploads/legal/${n}`), ...LEGAL_ODD]) out.push([u.username, p, ...keep(await T.raw(p, u))]);
	}
	return out;
}

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------
async function main() {
	const T = await build();

	section("§1 each investor lists and opens his own loads' documents, and no other (switch on)");
	for (const [who, u] of INVESTORS) {
		const l = await listed(T, u);
		ok(`§1 ${who} lists exactly his loads' documents (${LOADS_OF(u.id).size} loads)`, l.status === 200 && setEq(l.loads, LOADS_OF(u.id)), show(l.loads));
	}
	{
		const a = await listed(T, U.a);
		ok("§1 a company truck's load, a load with no dated truck and one not on Job Tracking are office only",
			![...a.loads, ...(await listed(T, U.b)).loads].some((k) => ["l-c0", "l-x", "l-z"].includes(k)));
		ok("§1 a filled Owner ID decides, whoever's truck the driver held that day (L-B6 is B's)", !a.loads.has("l-b6"), show(a.loads));
		const refusal = await T.file(fileOn("L-B1"), U.a);
		ok("§1 a file on another investor's load answers 404 with no body", refusal.status === 404 && refusal.text === "", `${refusal.status}`);
	}

	section("§2 the company name plays no part (switch on)");
	{
		const runs = [];
		for (const name of [COMPANY[B], "", "Birch Renamed Test LLC"]) {
			T.db.prepare("UPDATE users SET company_name = ? WHERE id = ?").run(name, B);
			runs.push(await listed(T, U.b));
		}
		T.db.prepare("UPDATE users SET company_name = ? WHERE id = ?").run(COMPANY[B], B);
		ok("§2 B lists his past loads' documents after the driver left, '#L-B3' included", setEq(runs[0].loads, LOADS_OF(B)), show(runs[0].loads));
		ok("§2 ...byte for byte the same with his company name blank, and with another name",
			setEq(runs[1].loads, LOADS_OF(B)) && runs[1].r.text === runs[0].r.text && runs[2].r.text === runs[0].r.text);
	}

	section("§3 the full matrix, and a second move changes nothing filed (switch on)");
	async function matrix(label) {
		const wrong = [];
		for (const name of ALL_FILES) {
			for (const [who, u] of INVESTORS) if ((await opens(T, u, name)) !== ownersOfFile(name).has(u.id)) wrong.push(`${who} ${name}`);
		}
		ok(`§3 ${label}: a root file opens exactly for the investor who owns one of its loads (${ALL_FILES.length} files x 3)`, wrong.length === 0, `${wrong.length} wrong: ${wrong.slice(0, 3).join("; ")}`);
		return [(await listed(T, U.a)).r.text, (await listed(T, U.b)).r.text];
	}
	const before = await matrix("after the first move");
	ok("§3 one file name on two investors' loads opens for both, and not for the third",
		(await opens(T, U.a, F_SHARED)) && (await opens(T, U.b, F_SHARED)) && !(await opens(T, U.c, F_SHARED)));
	{
		const MOVE = "2026-11-05T12:00:00.000Z";
		T.db.prepare("UPDATE truck_assignments SET end_date = ? WHERE truck_id = ? AND driver_name = ?").run(MOVE, TRUCK.a1, MIRA);
		T.db.prepare("INSERT INTO truck_assignments (truck_id, driver_name, start_date) VALUES (?, ?, ?)").run(TRUCK.b1, MIRA, MOVE);
		T.db.prepare("UPDATE trucks SET assigned_driver = CASE id WHEN ? THEN ? ELSE '' END").run(TRUCK.b1, MIRA);
		T.db.prepare("UPDATE carrier_driver_history SET ended_at = ? WHERE carrier_name = ?").run(MOVE, COMPANY[A]);
		T.db.prepare("INSERT INTO carrier_driver_history (carrier_name, driver_name, started_at) VALUES (?, ?, ?)").run(COMPANY[B], MIRA, MOVE);
		T.db.prepare("UPDATE drivers_directory SET carrier_name = ? WHERE driver_name = ?").run(COMPANY[B], MIRA);
	}
	const after = await matrix("after a second move (Mira back on B's truck)");
	ok("§3 the second move changed neither list by a byte", after[0] === before[0] && after[1] === before[1]);

	section("§4 the kinds and columns are unchanged (switch on)");
	{
		const a = await listed(T, U.a);
		const b = await listed(T, U.b);
		const kinds = (l, load) => new Set(l.docs.filter((d) => keyOf(d.load_id) === keyOf(load)).map((d) => d.type));
		const FOUR = new Set(["POD", "BOL", "Receipt", "Other"]);
		ok("§4 each sees a POD, a BOL, a Receipt and an Other on his load", setEq(kinds(a, "L-A2"), FOUR) && setEq(kinds(b, "L-B1"), FOUR), `${show(kinds(a, "L-A2"))} ${show(kinds(b, "L-B1"))}`);
		ok("§4 a rate con and a soft-deleted document are neither listed nor opened, by their load's owner either",
			!b.files.has(F_RATECON) && !a.files.has(F_DELETED) && !(await opens(T, U.b, F_RATECON)) && !(await opens(T, U.a, F_DELETED)));
		ok("§4 the same columns in the same order, newest first", a.docs.length > 0 && Object.keys(a.docs[0]).join() === "id,load_id,driver,type,file_name,drive_url,uploaded_at" &&
			a.docs.every((d, i) => !i || d.uploaded_at <= a.docs[i - 1].uploaded_at));
		const sa = await listed(T, U.sa);
		ok("§4 a Super Admin lists every live document but rate cons, as before", sa.status === 200 && sa.docs.length === LIVE.length, `${sa.docs.length}`);
		ok("§4 a Super Admin previewing A gets A's list", (await listed(T, U.sa, `?as_user_id=${A}`)).r.text === a.r.text);
		ok("§4 a Super Admin and a Dispatcher open a document of any load; a Driver his own load's", (await opens(T, U.sa, fileOn("L-X"))) && (await opens(T, U.disp, fileOn("L-X"))) && (await opens(T, U.mira, fileOn("L-A1"))));
	}
	const manyFor = async (parts) => {
		const M = await build({ parts });
		const add = M.db.prepare("INSERT INTO documents (load_id, driver, type, file_name, uploaded_at) VALUES ('L-B1', ?, 'Other', ?, '2026-12-01T00:00:00')");
		for (let i = 0; i < 510; i++) add.run(MIRA, `L-B1_Other_${i}.pdf`);
		return { a: await listed(M, U.a), b: await listed(M, U.b) };
	};
	{
		const m = await manyFor(BASE_PARTS);
		ok("§4 the 500-row cap counts his own rows: 510 newer documents of B's leave A's list whole, and B gets 500", setEq(m.a.loads, LOADS_OF(A)) && m.b.docs.length === 500, `${show(m.a.loads)} ${m.b.docs.length}`);
	}

	section("§5 the switch off answers exactly as before");
	{
		// Today's answer, worked out here: live, not a rate con, filed under one of his drivers.
		const drivers = FILED_UNDER;
		const today = (id) => JSON.stringify({ documents: DOCS.map((d, i) => ({ d, i })).filter(({ d }) => LIVE.includes(d) && drivers[id].includes(d[1])).reverse()
			.map(({ d, i }) => ({ id: i + 1, load_id: d[0], driver: d[1], type: d[2], file_name: d[3], drive_url: `/uploads/${d[3]}`, uploaded_at: `${stampOf(i)}Z` })) });
		const O = await build({ stored: null });
		for (const [who, u] of INVESTORS) ok(`§5 no row stored: ${who}'s list is today's, byte for byte`, (await listed(O, u)).r.text === today(u.id));
		const wrong = [];
		for (const name of ALL_FILES) {
			for (const [who, u] of INVESTORS) if ((await opens(O, u, name)) !== LIVE.some((d) => d[3] === name && drivers[u.id].includes(d[1]))) wrong.push(`${who} ${name}`);
		}
		ok("§5 ...and each root file opens as today, by the filed driver", wrong.length === 0, `${wrong.length} wrong: ${wrong.slice(0, 3).join("; ")}`);
		const reference = JSON.stringify(await everyAnswer(O));
		ok("§5 ...without reading Job Tracking or logging anything", O.state.reads === 0 && O.logs.length === 0, `${O.state.reads} reads, ${O.logs.length} lines`);
		ok("§5 stored off: every answer is byte-identical to no row stored", JSON.stringify(await everyAnswer(await build({ stored: '{"enabled":false}' }))) === reference);
		const S1 = await build({ stored: null });
		setSwitch(S1.db, ON, "investorDocuments.privacy");
		ok("§5 an on stored under the switch's first key is not on: byte-identical to no row stored", JSON.stringify(await everyAnswer(S1)) === reference);
	}

	section("§6 what can't be checked is a retryable 503, the same for every file name");
	const refusedAlike = async (X, label) => {
		const list = await listed(X, U.a);
		ok(`§6 ${label}: the list answers 503 LOAD_OWNERSHIP_UNVERIFIED, retryable, with no documents`, UNVERIFIED(list.r), `${list.status} ${list.r.text.slice(0, 80)}`);
		const files = [];
		for (const name of [fileOn("L-A1"), fileOn("L-B1"), "L-A1_POD_1.pdf"]) files.push(await X.file(name, U.a));
		ok(`§6 ${label}: a file of his, another investor's and a name with no file all answer that same 503`,
			files.every((r) => UNVERIFIED(r) && r.text === files[0].text), files.map((r) => r.status).join());
		ok(`§6 ${label}: a Super Admin, a Dispatcher and a Driver are unaffected`,
			(await listed(X, U.sa)).docs.length === LIVE.length && (await opens(X, U.sa, fileOn("L-A1"))) && (await opens(X, U.disp, fileOn("L-A1"))) && (await opens(X, U.mira, fileOn("L-A1"))));
	};
	{
		const jtDown = await build({ jtFails: true });
		await refusedAlike(jtDown, "Job Tracking can't be read");
		jtDown.state.jtFails = false;
		ok("§6 ...and once it can be read again, the list is back", setEq((await listed(jtDown, U.a)).loads, LOADS_OF(A)));
		const noColumn = await build();
		noColumn.state.jt = { headers: ["Driver"], data: [{ Driver: MIRA }] };
		await refusedAlike(noColumn, "Job Tracking has no Load ID column");
		const noTrucks = await build();
		noTrucks.db.exec("ALTER TABLE trucks RENAME TO trucks_gone");
		ok("§6 the trucks can't be read: the same 503, for the list and for a file", UNVERIFIED((await listed(noTrucks, U.a)).r) && UNVERIFIED(await noTrucks.file(fileOn("L-A1"), U.a)));
		const noAssignments = await build();
		noAssignments.db.exec("ALTER TABLE truck_assignments RENAME TO truck_assignments_gone");
		await refusedAlike(noAssignments, "the truck assignments can't be read");
		const noAudit = await build();
		noAudit.db.exec("ALTER TABLE audit_trail RENAME TO audit_trail_gone");
		ok("§6 the owner changes can't be read: the same 503, for the list and for a file", UNVERIFIED((await listed(noAudit, U.a)).r) && UNVERIFIED(await noAudit.file(fileOn("L-A1"), U.a)));
	}
	for (const [label, breakIt] of [
		["the switch can't be read", (X) => X.db.exec("ALTER TABLE app_settings RENAME TO app_settings_gone")],
		["the switch's row is damaged", (X) => setSwitch(X.db, "{not json")],
	]) {
		const X = await build();
		breakIt(X);
		await refusedAlike(X, label);
		ok(`§6 ${label}: one log line for all of it, with no name, file or load`, X.logs.length === 1 && /investor-document-privacy/.test(X.logs[0]) && !/L-A1|inv_|Mira|\.pdf|Haul/.test(X.logs[0]), JSON.stringify(X.logs));
		X.clock.now += 60_000;
		await listed(X, U.a);
		ok(`§6 ${label}: and one more a minute later`, X.logs.length === 2, `${X.logs.length}`);
	}

	section("§7 the day a load counts on: four time zones, the move day, the evening before, the DST day");
	for (const tz of ["America/New_York", "America/Chicago", "UTC", "Asia/Manila"]) {
		const out = spawnSync(process.execPath, [__filename, "--tz-child"], { encoding: "utf8", env: { ...process.env, TZ: tz }, timeout: 120000 });
		let got = { a: [], b: [] };
		try { got = JSON.parse(String(out.stdout || "").trim().split("\n").pop()); } catch { /* reported below */ }
		ok(`§7 TZ=${tz}: L-BM and L-A3 are A's, L-B5 is B's, and so is every other load of theirs`, setEq(new Set(got.a), LOADS_OF(A)) && setEq(new Set(got.b), LOADS_OF(B)),
			`A ${JSON.stringify(got.a)} B ${JSON.stringify(got.b)} ${String(out.stderr || "").slice(0, 120)}`);
	}

	section("§8 source pins and the portal's line");
	{
		const text = (n) => (decls.get(n) || { text: "" }).text;
		const route = lift.liftRoute(SRC, LIST_HEAD);
		const rule = text("guardRootLoadDocument").slice(text("guardRootLoadDocument").indexOf('user.role === "Investor"'));
		const CALL = "await investorDocumentScope(user.id)";
		ok("§8 the list and the root guard await one scope, the guard before it reads any documents row",
			route.includes(CALL) && rule.includes(CALL) && rule.indexOf(CALL) < rule.indexOf("FROM documents WHERE file_name"));
		const DAY = "const day = dayOf(moneySheetDate(pickupCol ? r[pickupCol] : null)) || dayOf(moneySheetDate(dateCol ? r[dateCol] : null));";
		ok("§8 a blank Owner ID picks the load's day exactly as the payout ledger's dated rule does", SRC.split(DAY).length === 3, `${SRC.split(DAY).length - 1} copies`);
		const PICKUP = "const pickupCol = findCol(headers, /pickup.*appo|pickup.*date/i);";
		ok("§8 ...and looks for a pickup in the very column that day is read from", ["documentBlankRowOwner", "blankOwnerRowResolver"].every((n) => text(n).split(PICKUP).length === 2));
		const onRule = ["investorDocumentLoadKeys", "documentBlankRowOwner", "blankOwnerRowResolver"].map(text);
		ok("§8 the rule reads no driver set, Carrier Database, carrier history or company name",
			onRule.every(Boolean) && !!BASE_PARTS.lib && !/getInvestorDriverSet|getCarrierDBFromSQLite|carrier_driver_history|company_name/.test([...onRule, BASE_PARTS.lib].join("\n").replace(/\/\/[^\n]*/g, "")));
		const LINE = "Couldn't load your documents. Try again.";
		const portal = fs.readFileSync(path.join(ROOT, "client/src/components/investor/DocumentPortal.vue"), "utf8");
		const shown = portal.indexOf('v-else-if="loadError"');
		ok("§8 a failed load shows the portal's own line, ahead of \"No documents found.\"", portal.includes(LINE) && shown > 0 && shown < portal.indexOf("No documents found."));
		ok("§8 ...and it is listed in docs/investor-portal-copy.md", fs.readFileSync(path.join(ROOT, "docs/investor-portal-copy.md"), "utf8").includes(LINE));
	}

	await heldBack();
	await legalFiles();

	section("§9 mutants: each protective clause removed flips its section");
	const mutant = async (label, key, from, to, probe, opts = {}) => {
		if (!BASE_PARTS[key].includes(from)) { ok(`MUTANT ${label}`, false, "its anchor is not in this server.js"); return; }
		const parts = { ...BASE_PARTS, [key]: BASE_PARTS[key].replace(from, to) };
		ok(`MUTANT ${label}`, await probe(opts.partsOnly ? parts : await build({ ...opts, parts })));
	};
	const aSeesB = async (M) => [...(await listed(M, U.a)).loads].some((k) => OWNER.get(k) === B);
	await mutant("the switch-off rule used with the switch on: §1 fails", "decl", "if (!on) {", "if (true) {", aSeesB);
	await mutant("the Owner ID branch dropped: §1 fails on L-B6", "lib", "if (text) return", "if (false) return", async (M) => (await listed(M, U.a)).loads.has("l-b6"));
	await mutant("the dated rule dropped: §1 fails on L-B2", "decl", "ownerOfBlankRow: documentBlankRowOwner(jt.headers || []),", "ownerOfBlankRow: () => null,",
		async (M) => !(await listed(M, U.b)).loads.has("l-b2"));
	await mutant("the membership filter dropped: §1 and §3 fail", "decl", "keep: (row) => keys.has(normalizeLoadId(row.load_id)),", "keep: () => true,",
		async (M) => (await aSeesB(M)) && (await opens(M, U.a, fileOn("L-B1"))));
	await mutant("the root guard skipping the filter: §3 fails", "decl", "rows.some((r) => !scope.keep || scope.keep(r))", "rows.length", async (M) => opens(M, U.a, fileOn("L-B1")));
	await mutant("rows read before the scope: §6 fails (a missing name answers 404, not the 503)", "decl", "const scope = await investorDocumentScope(user.id);",
		'if (!db.prepare("SELECT id FROM documents WHERE file_name = ?").all(file).length) return res.status(404).end();\n\t\t\tconst scope = await investorDocumentScope(user.id);',
		async (M) => (await M.file("L-A1_POD_1.pdf", U.a)).status === 404, { jtFails: true });
	await mutant("an unreadable switch taken as off: §6 fails", "decl", "if (on === null) return { unverified: true };", "", async (M) => (await listed(M, U.a)).status === 200, { stored: "{not json" });
	await mutant("the 500-row cap applied before the filter: §4 fails", "routes", '${scope.keep ? "" : "LIMIT 500"}', "LIMIT 500", async (parts) => (await manyFor(parts)).a.docs.length === 0, { partsOnly: true });

	await mutant("the bottom row deciding a load on several rows: §11 fails", "lib", "owners.has(key) && owners.get(key) !== owner ? HELD.ROWS_DIFFER : owner", "owner", async (M) => (await listed(M, U.b)).loads.has("l-t1"));
	await mutant("only the kept row read: §11 fails", "decl", "data: everyJobTrackingRow(jt)", "data: jt.data", async (M) => (await listed(M, U.b)).loads.has("l-t1"));
	await mutant("a disagreement forgotten by the next row: §11 fails", "lib", "owners.get(key) !== owner ? HELD.ROWS_DIFFER", "owners.get(key) !== HELD.ROWS_DIFFER && owners.get(key) !== owner ? HELD.ROWS_DIFFER", async (M) => (await listed(M, U.a)).loads.has("l-t9"));
	await mutant("a row with no Load ID read: §11 fails", "lib", "if (!key) continue;", "", async (M) => opens(M, U.a, F_NO_LOAD));
	await mutant("the owner changes left out: §11 fails", "decl", "truck && changedSince(truck.id, day)", "false", async (M) => { const l = (await listed(M, U.a)).loads; return l.has("l-s1") && l.has("l-s2"); });
	await mutant("a load with no readable pickup given by another date: §11 fails, both ways", "decl", "? ownerOnTheDay(row) : investorDocumentRule.HELD.NO_PICKUP", "? ownerOnTheDay(row) : ownerOnTheDay(row)",
		async (M) => (await listed(M, U.a)).loads.has("l-u1") && ["l-u2", "l-u3"].every(((l) => (k) => l.has(k))((await listed(M, U.b)).loads)));
	await mutant("unreadable assignments taken as none: §6 fails", "decl", "\thaulAssignmentsStmt.all();\n\tconst held", "\tconst held", async (M) => {
		M.db.exec("ALTER TABLE truck_assignments RENAME TO truck_assignments_gone");
		return (await listed(M, U.a)).status === 200;
	});
	await mutant("a change on the load's day left out: §11 fails", "lib", "(d) => d >= day", "(d) => d > day", async (M) => { const l = (await listed(M, U.a)).loads; return l.has("l-s2") && !l.has("l-s1"); });
	await mutant("an unreadable time taken as long ago: §11 fails", "lib", "dayOfStamp(r.timestamp) || ANY_DAY", 'dayOfStamp(r.timestamp) || ""', async (M) => (await listed(M, U.b)).loads.has("l-s5"));
	await mutant("the first digits of an Owner ID taken: §11 fails", "lib", "/^\\d+$/.test(text) ? Number(text) : HELD.OWNER_ID_UNREADABLE", "parseInt(text) || 0", async (M) => (await listed(M, U.a)).loads.has("l-n1"));

	const opensLegal = async (M, user, name) => (await M.legal(name, user)).status === 200;
	await mutant("the legal folder left unguarded: §12 fails", "decl", '{ dir: "/legal/", guard: guardLegalDocument, nested: true },', "", async (M) => (await opensLegal(M, U.a, LEGAL_B)) && opensLegal(M, U.mira, LEGAL_B));
	await mutant("the legal rule dropped, any filed document opens: §12 fails", "decl", "WHERE ld.file_url = ? AND ${scope.sql}`).get(url, ...scope.params)", "WHERE ld.file_url = ?`).get(url)", async (M) => opensLegal(M, U.a, LEGAL_B));
	await mutant("the file name left out of the legal rule: §12 fails", "decl", "WHERE ld.file_url = ? AND ${scope.sql}`).get(url, ...scope.params)", "WHERE ${scope.sql}`).get(...scope.params)", async (M) => opensLegal(M, U.a, LEGAL_B));
	await mutant("a Driver judged as an investor: §12 fails", "decl", 'if (user.role !== "Investor") return res.status(404).end();', 'if (user.role === "Driver") return next();\n\tif (user.role !== "Investor") return res.status(404).end();', async (M) => opensLegal(M, U.mira, LEGAL_A));
	await mutant("\"can't tell\" taken as off: §12 fails", "decl", LEGAL_CANT_TELL, "", async (M) => opensLegal(M, U.a, LEGAL_B), { stored: "{not json" });
	await mutant("the off answer dropped: §12 fails", "decl", LEGAL_OFF, "", async (M) => !(await opensLegal(M, U.a, LEGAL_B)), { stored: null });
	await mutant("rows read before the switch: §12 fails (a missing name answers 404, not the 503)", "decl", LEGAL_CANT_TELL,
		`if (!db.prepare("SELECT id FROM legal_documents WHERE file_url = ?").get(url)) return res.status(404).end();\n\t${LEGAL_CANT_TELL}`, async (M) => (await M.legal(LEGAL_MISSING, U.a)).status === 404, { stored: "{not json" });
	await mutant("the flat-path check dropped: §12 fails", "decl", LEGAL_FLAT, "", async (M) => {
		addLegalRow(M.db, `/uploads/legal/${LEGAL_NESTED}`);
		return opensLegal(M, U.a, LEGAL_NESTED);
	});
	await mutant("the truck half of the legal rule dropped: §12 fails", "decl", LEGAL_TRUCKS, "if (false) {", async (M) => !(await opensLegal(M, U.a, LEGAL_A)));
	await mutant("the profile half of the legal rule dropped: §12 fails", "decl", LEGAL_PROFILE, "if (false) {", async (M) => !(await opensLegal(M, U.a, "investor_61_Tax_5.pdf")));
	await mutant("no investor record taken as record 0: §12 fails", "decl", LEGAL_PROFILE, "if (true) {", async (M) => opensLegal(M, NO_RECORD, "driver_1_Medical_Card_7.pdf"));

	section("§10 the count report: read-only, counts by investor id only");
	reportSection();
}

// Loads that can't be given to one investor for certain are office only (switch on).
async function heldBack() {
	section("§11 a load number on several rows, a sold truck, an Owner ID that is no number, a cancelled or deleted load (switch on)");
	const T = await build();
	const lists = { A: (await listed(T, U.a)).loads, B: (await listed(T, U.b)).loads };
	const none = (keys) => keys.filter((k) => lists.A.has(k) || lists.B.has(k));
	const refused = async (load) => (await T.file(fileOn(load), U.a)).status === 404 && (await T.file(fileOn(load), U.b)).status === 404;
	const nobody = async (label, ...keys) => ok(`§11 ${label}: office only, listed and opened by neither investor`, !none(keys).length && (await Promise.all(keys.map(refused))).every(Boolean), show(none(keys)));
	await nobody("two rows of one load number naming two investors, in both orders", "l-t1", "l-t2");
	await nobody("...one of them a cancelled \"#\" copy, in both orders", "l-t3", "l-t4");
	await nobody("...one of them naming no one, or the company", "l-t7", "l-t8");
	await nobody("...with a third row naming the first one's investor again", "l-t9");
	ok("§11 a row with no Load ID gives its investor no document filed under no load",
		!lists.A.has("") && !lists.B.has("") && !(await opens(T, U.a, F_NO_LOAD)) && (await opens(T, U.sa, F_NO_LOAD)), show(lists.A));
	ok("§11 rows that all give one investor (a cancelled \"#\" copy; one by Owner ID, one by truck): still theirs",
		lists.B.has("l-t5") && lists.B.has("l-t6") && (await opens(T, U.b, fileOn("L-T5"))) && (await opens(T, U.b, fileOn("L-T6"))), show(lists.B));
	await nobody("a blank Owner ID on a truck whose owner changed after the load's day", "l-s1");
	await nobody("...or on that day, by the business clock (11:30 PM, the next day in UTC)", "l-s2");
	ok("§11 ...changed before the load's day: the owner's", lists.A.has("l-s3") && (await opens(T, U.a, fileOn("L-S3"))) && !lists.B.has("l-s3"), show(lists.A));
	ok("§11 ...a filled Owner ID decides, whenever the truck was sold", lists.B.has("l-s4") && lists.B.has("l-s6"), show(lists.B));
	await nobody("a truck's owner change with an unreadable time", "l-s5");
	await nobody("a blank Owner ID and no readable pickup, whichever investor's truck the date left falls on", "l-u1", "l-u2");
	await nobody("...a pickup that is no date (\"TBD\"), a driver who only ever had one truck, a truck that was sold", "l-u3", "l-s7", "l-s8");
	ok("§11 ...a filled Owner ID still decides", lists.A.has("l-s9") && !lists.B.has("l-s9"), show(lists.A));
	for (const [what, rename] of [["the date left is the last status update", (h) => (h === "Assigned Date" ? "Status Update Date" : h)], ["the sheet has no pickup column", (h) => (h === "Pickup Appointment" ? "Notes" : h)]]) {
		const X = await build();
		X.state.jt = jobTracking(JT_HEADERS.map(rename));
		const both = [...(await listed(X, U.a)).loads, ...(await listed(X, U.b)).loads];
		ok(`§11 ...the same when ${what}`, !both.some((k) => HELD_UNDATED.includes(k)) && both.includes("l-s9"), both.join());
	}
	{
		const X = await build();
		audit(X.db, "2026-10-21T15:00:00.000Z", "??");
		const a = (await listed(X, U.a)).loads;
		ok("§11 an owner change that names no truck counts for every truck, up to its day", !a.has("l-bm") && a.has("l-a2") && a.has("l-a1"), show(a));
	}
	await nobody("an Owner ID that is not a whole number (\"501 / 502\", \"501x\", \"502.7\", \"none\")", ...HELD_NUMBER);
	ok("§11 ...one with spaces around it is read", lists.A.has("l-n4"), show(lists.A));
	ok("§11 a cancelled or deleted load still on Job Tracking stays with its own investor, and no other", ["l-k1", "l-k2", "l-k3"].every((k) => lists.A.has(k) && !lists.B.has(k)) && (await opens(T, U.a, fileOn("L-K1"))) && (await opens(T, U.a, fileOn("L-K3"))), show(lists.A));
	ok("§11 only the documents read owner changes: the payout ledger's index is as it was",
		SRC.split("documentBlankRowOwner(").length === 4 && !/audit_trail/.test(["buildHeldTruckIndex", "blankOwnerRowResolver", "buildHaulTruckResolver"].map((n) => (decls.get(n) || { text: "audit_trail" }).text).join()));
}

// The files under /uploads/legal/, and that they are exactly the ones the investor's legal list shows.
async function legalFiles() {
	section("§12 legal files: an investor opens those of his own trucks and profile, and no other (switch on)");
	const ALL = [...LEGAL_NAMES, LEGAL_NO_ROW];
	const opened = async (X, user) => {
		const names = [];
		for (const name of ALL) { const r = await X.legal(name, user); if (r.status === 200 && r.text === body(name)) names.push(name); }
		return new Set(names);
	};
	const refused = (r) => r.status === 404 && r.text === "";
	const T = await build();
	for (const [who, u] of [...INVESTORS, ["one with no trucks and no record", NO_RECORD]]) {
		const mine = new Set(legalNamesOf(u.id));
		const list = await T.get("/api/legal-documents", u);
		const got = await opened(T, u);
		ok(`§12 investor ${who}: opens exactly his own legal files (${mine.size})`, setEq(got, mine), show(got));
		ok(`§12 investor ${who}: ...the same files his list shows, no more and no fewer`, list.status === 200 && setEq(new Set(legalListed(list)), got), show(legalListed(list)));
	}
	for (const [what, name] of [["another investor's", LEGAL_B], ["one shared with a driver", "driver_1_Medical_Card_7.pdf"], ["a company truck's", "truck_25_Registration_8.pdf"],
		["a file with no row", LEGAL_NO_ROW], ["a name with no file", LEGAL_MISSING]]) {
		const r = await T.legal(name, U.a);
		ok(`§12 ${what}: 404 with no body`, refused(r), `${r.status} ${r.text.slice(0, 40)}`);
	}
	addLegalRow(T.db, `/uploads/legal/${LEGAL_NESTED}`);
	const odd = [];
	for (const p of LEGAL_ODD) if (!refused(await T.raw(p, U.a))) odd.push(p);
	ok("§12 a nested path (even one with a row of his), another letter case, a trailing slash and the folder itself: 404 with no body", odd.length === 0, odd.join(" "));
	ok("§12 a Super Admin and a Dispatcher open every legal file, one with no row included", (await opened(T, U.sa)).size === ALL.length && (await opened(T, U.disp)).size === ALL.length);
	ok("§12 ...and get 404 for a name with no file", refused(await T.legal(LEGAL_MISSING, U.sa)) && refused(await T.legal(LEGAL_MISSING, U.disp)));
	for (const [who, u] of [["a Driver, for the file shared with him included,", U.mira], ["any other role", { id: 90, role: "Accountant", username: "odd_role_test" }], ["a session with no role", { id: 91, username: "no_role_test" }]]) {
		const all = [];
		for (const name of [...ALL, LEGAL_MISSING]) all.push(await T.legal(name, u));
		ok(`§12 ${who} gets 404 with no body for every legal file`, all.every(refused), all.map((r) => r.status).join());
	}
	ok("§12 signed out: 401", (await T.legal(LEGAL_A, null)).status === 401);
	T.db.prepare("UPDATE trucks SET owner_id = ? WHERE id = ?").run(B, TRUCK.a1);
	ok("§12 a truck given to another investor takes its legal files along, in the list and in the folder",
		!(await opened(T, U.a)).has(LEGAL_A) && (await opened(T, U.b)).has(LEGAL_A) && legalListed(await T.get("/api/legal-documents", U.b)).includes(LEGAL_A) && !legalListed(await T.get("/api/legal-documents", U.a)).includes(LEGAL_A));

	section("§12 the legal list answers the same with the switch on, off and unreadable");
	const answers = [];
	for (const stored of [ON, null, "{not json"]) {
		const X = await build({ stored });
		const out = [];
		for (const u of [...Object.values(U), NO_RECORD]) for (const q of LEGAL_QUERIES) { const r = await X.get(`/api/legal-documents${q}`, u); out.push([u.username, q, r.status, r.text]); }
		answers.push(JSON.stringify(out));
	}
	ok("§12 byte for byte, for every role and query", answers[0] === answers[1] && answers[1] === answers[2]);
	const one = await (await build()).get(`/api/legal-documents?truck_id=${TRUCK.a1}`, U.a);
	ok("§12 one truck's view lists that truck's documents, newest first", legalListed(one).join() === [...LEGAL_NAMES.slice(0, 2)].reverse().join(), legalListed(one).join());

	section("§12 the switch off: the legal answers are the ones before this change");
	const O = await build({ stored: null });
	const before = [];
	for (const u of [...Object.values(U), NO_RECORD]) before.push((await opened(O, u)).size === ALL.length && refused(await O.legal(LEGAL_MISSING, u)) && (await O.legal(LEGAL_NESTED, u)).status === 200);
	ok("§12 with the switch off the guard changes no answer, for any role or file", before.every(Boolean), before.join());
	ok("§12 ...and signed out it is still 401", (await O.legal(LEGAL_A, null)).status === 401);
	ok("§12 ...with nothing logged", O.logs.length === 0, JSON.stringify(O.logs));

	section("§12 what can't be checked is a retryable 503, the same for every legal path");
	const alike = async (X, label, users) => {
		for (const u of users) {
			const all = [];
			for (const p of [LEGAL_A, LEGAL_B, LEGAL_NO_ROW, LEGAL_MISSING].map((n) => `/uploads/legal/${n}`)) all.push(await X.raw(p, u));
			ok(`§12 ${label}: ${u.username} gets that same 503 for his file, another's, one with no row and a missing name`, all.every((r) => UNVERIFIED(r) && r.text === all[0].text), all.map((r) => r.status).join());
		}
		ok(`§12 ${label}: a Super Admin and a Dispatcher still open it`, (await X.legal(LEGAL_A, U.sa)).status === 200 && (await X.legal(LEGAL_A, U.disp)).status === 200);
		ok(`§12 ${label}: nothing logged names a file or a person`, !/truck_|inv_|Mira|\.pdf|Haul/.test(X.logs.join()), JSON.stringify(X.logs));
	};
	const damaged = await build({ stored: "{not json" });
	await alike(damaged, "the switch's row is damaged", [U.a, U.c, U.mira]);
	ok("§12 ...and for a nested path and another letter case", UNVERIFIED(await damaged.legal(LEGAL_NESTED, U.a)) && UNVERIFIED(await damaged.raw(LEGAL_ODD[0], U.a)));
	const noTable = await build();
	noTable.db.exec("ALTER TABLE app_settings RENAME TO app_settings_gone");
	await alike(noTable, "the switch can't be read", [U.a, U.mira]);
	const noRows = await build();
	noRows.db.exec("ALTER TABLE legal_documents RENAME TO legal_documents_gone");
	await alike(noRows, "on, and the legal documents can't be read", [U.a]);

	section("§12 source pins");
	const text = (n) => (decls.get(n) || { text: "" }).text;
	const CALL = "investorLegalDocumentScope(user.id)";
	ok("§12 the legal list and the legal guard ask one rule, and nothing else does",
		lift.liftRoute(SRC, LEGAL_HEAD).includes(CALL) && text("guardLegalDocument").includes(CALL) && SRC.split("investorLegalDocumentScope(").length === 4);
}

function reportSection() {
	const script = path.join(ROOT, "scripts", "investor-document-scope-report.js");
	if (!fs.existsSync(script)) { ok("§10 scripts/investor-document-scope-report.js exists", false); return; }
	const dir = tmpDir();
	const dbFile = path.join(dir, "made-up.db");
	const seeded = new Database(dbFile);
	seeded.pragma("journal_mode = WAL");   // as the app keeps it
	seed(seeded).close();
	const values = path.join(dir, "values.json");
	const jt = jobTracking();
	fs.writeFileSync(values, JSON.stringify({ values: [jt.headers, ...everyRow().map((r) => jt.headers.map((h) => r[h]))] }));
	const state = () => crypto.createHash("sha256").update(fs.readFileSync(dbFile)).digest("hex") + fs.readdirSync(dir).sort().join();
	const before = state();
	const out = spawnSync(process.execPath, [script, `--db=${dbFile}`, `--values-json=${values}`], { encoding: "utf8", timeout: 120000 });
	const stdout = String(out.stdout || "");
	ok("§10 it exits 0 and writes nothing: the database is byte-identical, with no file beside it", out.status === 0 && state() === before, `exit ${out.status} ${String(out.stderr || "").slice(0, 160)}`);
	// The made-up world's own answer, worked out here, not by the script.
	const drivers = FILED_UNDER;
	const want = [A, B, C].map((id) => {
		const old = LIVE.filter((d) => drivers[id].includes(d[1]));
		const now = LIVE.filter((d) => OWNER.get(keyOf(d[0])) === id);
		return `investor ${id}: list keeps ${old.filter((d) => now.includes(d)).length}, list stops ${old.filter((d) => !now.includes(d)).length}, ` +
			`list gains ${now.filter((d) => !old.includes(d)).length}; legal keeps ${LEGAL.filter((l) => l[6] === id).length}, legal stops 0`;
	});
	const none = (pred) => LIVE.filter((d) => pred(OWNER.get(keyOf(d[0])), keyOf(d[0]))).length;
	want.unshift("investor document scope report (read only; counts by investor id)");
	want.push(`documents on no investor's load: company ${none((o) => o === 0)}, no dated truck ${none((o, k) => k === "l-x")}, held back ${none((o, k) => HELD.includes(k))}, not on Job Tracking ${none((o, k) => NOT_TRACKED.includes(k))}`);
	want.push(`loads held back for the office: rows that disagree ${HELD_ROWS.length}, truck owner changed on or after the day ${HELD_SOLD.length}, no readable pickup ${HELD_UNDATED.length}, Owner ID not a whole number ${HELD_NUMBER.length}`);
	const byTruck = LOADS.filter((l) => l[6] > 0 && (l[5] === "" || l[0] === "L-T6")).length;
	want.push(`loads given to an investor by their truck's owner (an owner change with no audit record would not show): ${byTruck}`);
	ok("§10 it prints exactly the made-up world's counts, and nothing else: no name, company, load, file or truck", stdout.trim() === want.join("\n"), stdout.slice(0, 600));
	fs.writeFileSync(`${dbFile}-wal`, "made up");
	const live = spawnSync(process.execPath, [script, `--db=${dbFile}`, `--values-json=${values}`], { encoding: "utf8", timeout: 60000 });
	ok("§10 a database in use (a -wal beside it) is refused (exit 2): only a finished copy is read", live.status === 2 && !live.stdout && /copy/.test(live.stderr), `exit ${live.status} ${live.stderr}`);
	const bad = spawnSync(process.execPath, [script, `--db=${path.join(dir, "missing.db")}`, `--values-json=${values}`], { encoding: "utf8", timeout: 60000 });
	ok("§10 a missing database is refused (exit 2), never created", bad.status === 2 && !fs.existsSync(path.join(dir, "missing.db")), `exit ${bad.status}`);
}

async function childMode() {
	if (MODE === "--off-dump") {
		for (const row of await everyAnswer(await build({ stored: null }))) process.stdout.write(`${JSON.stringify(row)}\n`);
		return;
	}
	const T = await build();
	process.stdout.write(`${JSON.stringify({ a: [...(await listed(T, U.a)).loads], b: [...(await listed(T, U.b)).loads] })}\n`);
}

const cleanUp = () => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); };
(MODE ? childMode() : main()).then(() => {
	for (const s of servers) s.close();
	agent.destroy();
	cleanUp();
	if (!MODE) console.log(failed ? `\n${failed} failed, ${passed} passed` : `\nall ${passed} passed`);
	process.exitCode = failed ? 1 : 0;
}).catch((err) => {
	console.error("FAIL  runner crashed:", err && err.stack ? err.stack : err);
	cleanUp();
	process.exit(1);
});
