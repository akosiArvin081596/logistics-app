#!/usr/bin/env node
// Read-only "what would change" count for the in-app switch "Investor document privacy", step 0 of
// its switch-on: for each Investor account, by numeric id only, how many load
// documents his Document Portal keeps, stops listing and newly lists once the
// documents follow the load's owner, and how many of the legal documents his
// portal lists today stay his under the legal rule (his trucks and his profile) or
// stop. Then how many documents sit on no investor's load, how many loads are held
// back for the office and why, and how many go to an investor by their truck's owner
// alone: those rest on trucks.owner_id, so an owner change that left no audit record
// would not show.
//
//   node scripts/investor-document-scope-report.js --db=<app.db> --sheets-json=<replica sheets.json> [--json]
//   node scripts/investor-document-scope-report.js --db=<app.db> --values-json=<saved values.get> [--json]
//   node scripts/investor-document-scope-report.js --db=<app.db> --sheet-id=<id> [--key=<service-account key file>] [--json]
//
// --db is a finished copy (scripts/backup-db.js makes one). It is read into memory and
// never opened in place: SQLite leaves -wal and -shm files beside a WAL database it
// opens, even read-only. One with such a file beside it is in use or half copied, and
// is refused; so is a missing file, never created. --sheet-id
// reads Job Tracking with the spreadsheets.readonly scope (scripts/lib/ledger-world.js
// sheetFor()), the only form that reads a key file or the network. The rules are
// server.js's own, lifted at run time (scripts/lib/server-lift.js): the switch-off
// scope (getInvestorDriverSet()), the switch-on load rule (lib/investor-document-scope.js
// with blankOwnerRowResolver() and documentHeldTruckIndex()). The two legal queries are below.
// Prints counts and investor ids only: no name, load, file, truck or company.
// Writes nothing. Exit 0; 2 on a refused argument or input; 1 on any other failure.

"use strict";

const fs = require("fs");
const path = require("path");
const ratecon = require("../lib/ratecon-load");
const scopeRule = require("../lib/investor-document-scope");
const { closure } = require("./lib/server-lift");
const { serverSource } = require("./lib/server-source");

const { normalizeLoadId } = ratecon;
const ROOT = path.join(__dirname, "..");
const KNOWN_ARGS = new Set(["db", "sheets-json", "values-json", "sheet-id", "key", "json"]);
const SHEET_ARGS = ["sheets-json", "values-json", "sheet-id"];
const SHEET_ID_RE = /^[A-Za-z0-9_-]{20,200}$/;
// The server code the report reads with. Nothing that reaches Google, the mailer,
// the HTTP server or the sheet cache may come along.
const LIFT_ROOTS = [
	"parseSheet", "findCol", "getInvestorDriverSet", "getCarrierDBFromSQLite", "RATECON_DOCUMENT_SQL",
	"LOAD_PANEL_DOCUMENT_FILTER", "documentHeldTruckIndex", "blankOwnerRowResolver",
];
// What GET /api/legal-documents lists for an Investor, and the rule for the switch on: a
// document of one of his trucks or of his profile, never one with neither.
const LEGAL_LISTED_SQL = `SELECT id FROM legal_documents WHERE file_url LIKE '/uploads/legal/%'
	AND (truck_id IN (SELECT id FROM trucks WHERE owner_id = ?) OR investor_id = (SELECT id FROM investors WHERE user_id = ?))`;
const LEGAL_HIS_SQL = `SELECT id FROM legal_documents WHERE file_url LIKE '/uploads/legal/%'
	AND ((truck_id > 0 AND truck_id IN (SELECT id FROM trucks WHERE owner_id = ?))
	OR (investor_id > 0 AND investor_id IN (SELECT id FROM investors WHERE user_id = ?)))`;
const LIFT_DENIED = ["app", "io", "server", "getSheets", "sheets", "SPREADSHEET_ID", "KEY_FILE", "sendEmail", "transporter", "getDrive", "jtCacheInvalidate", "getJobTrackingCached"];
const LIFT_MODULES = new Set(["./lib/app-time", "./lib/financials-calc", "./lib/investor-document-scope", "./lib/load-haul", "./lib/ratecon-load"]);

function refused(msg) {
	const e = new Error(msg);
	e.refused = true;
	return e;
}

function parseArgs(argv) {
	const out = {};
	for (const a of argv) {
		const m = /^--([a-z-]{1,20})(?:=(.*))?$/.exec(a);
		if (!m) throw refused(`unknown argument ${JSON.stringify(String(a).slice(0, 40))}`);
		if (!KNOWN_ARGS.has(m[1])) throw refused(`unknown argument --${m[1]}`);
		out[m[1]] = m[2] === undefined ? true : m[2];
	}
	return out;
}

// Every refusal that needs no file, before anything is opened.
function checkArgs(args) {
	if (typeof args.db !== "string" || !args.db) throw refused("--db=<app.db> is required");
	for (const k of [...SHEET_ARGS, "key"]) {
		if (args[k] === true || args[k] === "") throw refused(`--${k} needs a value`);
	}
	if (args.json !== undefined && args.json !== true) throw refused("--json takes no value");
	if (SHEET_ARGS.filter((k) => args[k] !== undefined).length !== 1) throw refused("give exactly one of --sheets-json, --values-json or --sheet-id");
	if (args["sheet-id"] !== undefined && !SHEET_ID_RE.test(args["sheet-id"])) throw refused("--sheet-id: name the sheet by its ID; there is no default sheet");
	if (args.key !== undefined && args["sheet-id"] === undefined) throw refused("--key is for --sheet-id only");
}

// The copy at --db, held in memory: nothing is written beside it or anywhere else.
function openCopy(file) {
	let bytes;
	try {
		const real = fs.realpathSync(file);
		for (const suffix of ["-wal", "-shm", "-journal"]) {
			if (fs.existsSync(real + suffix)) throw refused(`the database has a ${suffix} file beside it, so it may be in use: give a finished copy (scripts/backup-db.js makes one)`);
		}
		bytes = fs.readFileSync(real);
	} catch (e) {
		if (e.refused) throw e;
		throw refused(`cannot read the database: ${e && e.code ? e.code : "it could not be read"}`);
	}
	// Bytes 18 and 19 of the header say WAL (2), which a database in memory can't be; 1 is the
	// rollback journal. With no -wal beside it the file holds every page either way.
	if (bytes.length > 100 && bytes[18] === 2 && bytes[19] === 2) bytes[18] = bytes[19] = 1;
	const Database = require(path.join(ROOT, "node_modules", "better-sqlite3"));
	try {
		const db = new Database(bytes, { readonly: true });
		db.prepare("SELECT COUNT(*) FROM sqlite_master").get();
		return db;
	} catch (e) {
		throw refused(`cannot open the database: ${String(e.message).slice(0, 120)}`);
	}
}

function valuesOf(doc, flag) {
	const values = (doc && doc.values) || (doc && doc.data && doc.data.values);
	if (!Array.isArray(values)) throw refused(`${flag} holds no values.get answer ({ values: [...] })`);
	return values;
}

// The Job Tracking values from the one sheet argument given.
async function readValues(args) {
	if (args["sheet-id"] !== undefined) {
		// The only path that reads a key file or the network (spreadsheets.readonly).
		const { sheetFor } = require("./lib/ledger-world");
		return valuesOf(await sheetFor({ "sheet-id": args["sheet-id"], key: args.key }, ROOT), "--sheet-id");
	}
	const file = String(args["values-json"] !== undefined ? args["values-json"] : args["sheets-json"]);
	// A refusal names the file and the reason only: a parse error would quote the file's text.
	let raw;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch (e) {
		throw refused(`cannot read ${path.basename(file)}: ${e && e.code ? e.code : "it could not be read"}`);
	}
	let doc;
	try {
		doc = JSON.parse(raw);
	} catch {
		throw refused(`cannot read ${path.basename(file)}: it is not valid JSON`);
	}
	if (args["values-json"] !== undefined) return valuesOf(doc, "--values-json");
	if (!doc || doc.format !== 1 || !doc.spreadsheets || typeof doc.spreadsheets !== "object") {
		throw refused("--sheets-json is not a replica Sheets working copy (format 1)");
	}
	const mains = Object.values(doc.spreadsheets).filter((b) => b && b.role === "main");
	if (mains.length !== 1) throw refused(`--sheets-json must hold exactly one main spreadsheet, found ${mains.length}`);
	const tabs = Array.isArray(mains[0].sheets) ? mains[0].sheets : [];
	const title = (t) => String((t && t.properties && t.properties.title) || "");
	const tab = tabs.find((t) => title(t) === "Job Tracking") || tabs.find((t) => title(t).toLowerCase() === "job tracking");
	if (!tab || !Array.isArray(tab.values)) throw refused("the main spreadsheet has no Job Tracking tab");
	return tab.values;
}

// The rules as server.js has them, bound to the copy.
function liftServer(db, root = ROOT) {
	const src = serverSource({ root });
	const lifted = closure(src, { roots: LIFT_ROOTS, provided: ["require", "db", "console"], denied: LIFT_DENIED });
	const liftedRequire = (m) => {
		if (!LIFT_MODULES.has(m)) throw new Error(`lifted code required ${m}, which the report does not load`);
		return require(path.join(root, m));
	};
	const silent = { log() {}, info() {}, warn() {}, error() {} };
	return new Function("require", "db", "console", `"use strict";\n${lifted.text}\nreturn { ${LIFT_ROOTS.join(", ")} };`)(liftedRequire, db, silent);
}

function buildReport({ values, db, helpers = liftServer(db) }) {
	const parsed = helpers.parseSheet({ values });
	const headers = parsed.headers;
	const loadIdCol = helpers.findCol(headers, /load.?id|job.?id/i);
	if (!loadIdCol) throw refused("the Job Tracking values have no Load ID column");
	// Every row, as the server reads them: a load number on several rows is only an owner's when all agree.
	const jt = { headers, data: parsed.data };
	const deps = { findCol: helpers.findCol, normalizeLoadId, ownerOfBlankRow: helpers.blankOwnerRowResolver(headers, helpers.documentHeldTruckIndex()) };
	const owners = scopeRule.loadOwners(jt, deps);

	const investors = db.prepare("SELECT id FROM users WHERE role = 'Investor' ORDER BY id").all().map((r) => Number(r.id)).filter((id) => id > 0);
	const isInvestor = new Set(investors);
	const docs = db.prepare(`SELECT id, load_id FROM documents WHERE ${helpers.LOAD_PANEL_DOCUMENT_FILTER}`).all();
	const cdb = helpers.getCarrierDBFromSQLite();
	const cDriverCol = helpers.findCol(cdb.headers, /driver/i) || cdb.headers[0];
	const cCarrierCol = helpers.findCol(cdb.headers, /carrier/i);

	const rows = [];
	for (const id of investors) {
		// Switch off: today's scope, the driver set (investorDocumentScope()'s off branch).
		const drivers = [...helpers.getInvestorDriverSet(id, cdb.data, cDriverCol, cCarrierCol)];
		const before = new Set(drivers.length
			? db.prepare(`SELECT id FROM documents WHERE LOWER(driver) IN (${drivers.map(() => "?").join(",")}) AND deleted_at IS NULL AND NOT (${helpers.RATECON_DOCUMENT_SQL})`).all(...drivers).map((r) => r.id)
			: []);
		// Switch on: the documents on his loads.
		const keys = scopeRule.investorLoadKeys(jt, id, deps) || new Set();
		const after = new Set(docs.filter((d) => keys.has(normalizeLoadId(d.load_id))).map((d) => d.id));
		const legalListed = db.prepare(LEGAL_LISTED_SQL).all(id, id).map((r) => r.id);
		const legalHis = new Set(db.prepare(LEGAL_HIS_SQL).all(id, id).map((r) => r.id));
		rows.push({
			investor: id,
			listKeeps: [...before].filter((x) => after.has(x)).length,
			listStops: [...before].filter((x) => !after.has(x)).length,
			listGains: [...after].filter((x) => !before.has(x)).length,
			legalKeeps: legalListed.filter((x) => legalHis.has(x)).length,
			legalStops: legalListed.filter((x) => !legalHis.has(x)).length,
		});
	}

	// Documents on no investor's load, by why.
	const HELD = scopeRule.HELD;
	const isHeld = new Set(Object.values(HELD));
	const noInvestor = { company: 0, noDatedTruck: 0, heldBack: 0, notOnJobTracking: 0 };
	for (const d of docs) {
		const owner = owners.get(normalizeLoadId(d.load_id));
		if (owner === undefined) noInvestor.notOnJobTracking++;
		else if (isHeld.has(owner)) noInvestor.heldBack++;
		else if (owner === null) noInvestor.noDatedTruck++;
		else if (!isInvestor.has(owner)) noInvestor.company++;
	}
	const count = (why) => [...owners.values()].filter((o) => o === why).length;
	const heldLoads = { rowsDiffer: count(HELD.ROWS_DIFFER), truckOwnerChanged: count(HELD.OWNER_CHANGED), ownerIdUnreadable: count(HELD.OWNER_ID_UNREADABLE) };
	// The loads that would name no investor if a blank Owner ID gave no owner.
	const byOwnerId = scopeRule.loadOwners(jt, { ...deps, ownerOfBlankRow: () => null });
	const loadsByTruckOwner = [...owners].filter(([key, owner]) => isInvestor.has(owner) && byOwnerId.get(key) !== owner).length;
	return { investors: rows, noInvestor, heldLoads, loadsByTruckOwner };
}

function printText(r) {
	const out = ["investor document scope report (read only; counts by investor id)"];
	for (const x of r.investors) {
		out.push(`investor ${x.investor}: list keeps ${x.listKeeps}, list stops ${x.listStops}, list gains ${x.listGains}; legal keeps ${x.legalKeeps}, legal stops ${x.legalStops}`);
	}
	out.push(`documents on no investor's load: company ${r.noInvestor.company}, no dated truck ${r.noInvestor.noDatedTruck}, held back ${r.noInvestor.heldBack}, not on Job Tracking ${r.noInvestor.notOnJobTracking}`);
	out.push(`loads held back for the office: rows that disagree ${r.heldLoads.rowsDiffer}, truck owner changed on or after the day ${r.heldLoads.truckOwnerChanged}, Owner ID not a whole number ${r.heldLoads.ownerIdUnreadable}`);
	out.push(`loads given to an investor by their truck's owner (an owner change with no audit record would not show): ${r.loadsByTruckOwner}`);
	return out.join("\n");
}

async function main(argv) {
	const args = parseArgs(argv);
	checkArgs(args);
	const db = openCopy(String(args.db));
	try {
		const values = await readValues(args);
		const report = buildReport({ values, db });
		process.stdout.write(`${args.json ? JSON.stringify(report) : printText(report)}\n`);
	} finally {
		db.close();
	}
}

if (require.main === module) {
	main(process.argv.slice(2)).then(() => process.exit(0), (e) => {
		process.stderr.write(`investor-document-scope-report: ${e && e.refused ? e.message : "failed (nothing was written)"}\n`);
		process.exit(e && e.refused ? 2 : 1);
	});
}

module.exports = { buildReport, printText, parseArgs, checkArgs };
