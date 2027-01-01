// Rate-con stop details for loads created without them:
//   - the emailed rate cons' sweep: every 5 minutes, only while the stop-details switch is in effect
//     (lib/ratecon-stop-details-runtime.js), each new rate con in the Rate Confirmations folder for an
//     open load first seen after the switch went on, and with no record, is read once and kept masked
//     as the load's record;
//   - the re-read of loads in progress (Super Admin, Data issues): Preview reads the rate cons of loads
//     not yet delivered whose Assigned Date is in an open month and that have no record, and keeps each
//     reading pending, never served to dispatch or a driver; Apply publishes the readings a Super Admin
//     chose, add-only, one audited system change per load. Both work with the switch off (a record
//     then stays unseen until it goes on) and need the deny list loaded. Closed months are never read;
//   - one Gemini budget for both: 6 calls every 15 minutes, 60 a day, one at a time; paused 30 minutes
//     (doubling to 4 hours) after a 429 or a refused key, and while load ingestion met one.
// The folder, its uploader check and the load match are the driver-instructions sweep's (its backfill
// helpers, passed in as `matching`); a reading is the stop details' own Gemini call
// (lib/ratecon-stop-details-gemini.js, passed in as `readStopDetails`), one call per rate con, never the
// 24-field request. Nothing here writes a sheet cell or touches n8n. Ledgers, logs and audit rows hold
// codes and counts only.
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const rateLimit = require("express-rate-limit");
const sd = require("./ratecon-stop-details");
const di = require("./driver-instructions");
const driveIndex = require("./ratecon-drive-index");
const rules = require("./ratecon-stop-details-reread");
const { normKey } = require("./ratecon-stop-details-runtime");
const { MAX_PDF_BYTES } = require("./driver-instructions-runtime");
const appTime = require("./app-time");

const STATE_PATH = "/api/admin/ratecon-stop-details/reread";
const PREVIEW_PATH = `${STATE_PATH}/preview`;
const APPLY_PATH = `${STATE_PATH}/apply`;
const EXPORT_PATH = `${STATE_PATH}/export.csv`;
const NOTIFY_DOMAIN = "ratecon-stop-details-reread";
const TICK_MS = 5 * 60 * 1000;
const BUDGET = Object.freeze({ windowMs: 15 * 60 * 1000, perWindow: 6, perDay: 60 });
const PAUSE_FIRST_MS = 30 * 60 * 1000;
const PAUSE_MAX_MS = 4 * 60 * 60 * 1000;
const INGESTION_QUIET_MS = 30 * 60 * 1000;
const MAX_TRIES = 3;
const SWEEP_OVERLAP_MS = 10 * 60 * 1000;
const SWEEP_MAX_FILES = 200;
const WAITING_FILE_MS = 24 * 60 * 60 * 1000;
const WAITING_FILES_MAX = 20;
// The preview's folder listing: newest first, from a month before the earliest open month it reads.
const PREVIEW_MAX_FILES = 1000;
const PREVIEW_LOOKBACK_DAYS = 31;
const LIST_MAX = 1000;
const CALLS_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const WRITE_LIMIT = Object.freeze({ windowMs: 15 * 60 * 1000, max: 30 });
// A load seen in the first look after this table was made predates every switch-on.
const BASELINE_SEEN = "1970-01-01T00:00:00.000Z";
const SYSTEM = Object.freeze({ id: 0, username: "system: rate-con stop details", role: "system" });
const AUDIT_SQL = "INSERT INTO audit_trail (timestamp, user_id, username, role, action, entity, entity_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)";
const FILE_FIELDS = "id, name, mimeType, size, md5Checksum, createdTime, owners(emailAddress), lastModifyingUser(emailAddress)";
const DENY_LIST_NOT_LOADED = "DENY_LIST_NOT_LOADED";
// A Gemini call that never starts: no slot, or a pause.
const WAIT_CODES = new Set(["budget", "paused", "ingestion_paused"]);

const SCHEMA_SQL = `
	CREATE TABLE IF NOT EXISTS ratecon_stop_details_calls (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		at TEXT NOT NULL,
		day TEXT NOT NULL,
		purpose TEXT NOT NULL,
		outcome TEXT NOT NULL DEFAULT ''
	);
	CREATE INDEX IF NOT EXISTS idx_rsd_calls_at ON ratecon_stop_details_calls(at);
	CREATE TABLE IF NOT EXISTS ratecon_stop_details_reads (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		load_key TEXT NOT NULL,
		load_id TEXT NOT NULL,
		file_ref TEXT NOT NULL,
		file_name TEXT NOT NULL DEFAULT '',
		file_created TEXT NOT NULL DEFAULT '',
		md5 TEXT NOT NULL DEFAULT '',
		sha256 TEXT NOT NULL DEFAULT '',
		purpose TEXT NOT NULL,
		state TEXT NOT NULL,
		reason TEXT NOT NULL DEFAULT '',
		details TEXT NOT NULL DEFAULT '',
		amounts TEXT NOT NULL DEFAULT '[]',
		tries INTEGER NOT NULL DEFAULT 0,
		read_at TEXT NOT NULL DEFAULT '',
		updated_at TEXT NOT NULL,
		applied_at TEXT NOT NULL DEFAULT '',
		applied_by TEXT NOT NULL DEFAULT '',
		UNIQUE (load_key, file_ref)
	);
	CREATE INDEX IF NOT EXISTS idx_rsd_reads_state ON ratecon_stop_details_reads(state, load_key);
	CREATE TABLE IF NOT EXISTS ratecon_stop_details_sweep_files (
		drive_file_id TEXT PRIMARY KEY,
		created_time TEXT NOT NULL,
		state TEXT NOT NULL,
		note TEXT NOT NULL DEFAULT '',
		tries INTEGER NOT NULL DEFAULT 0,
		updated_at TEXT NOT NULL
	);
	CREATE TABLE IF NOT EXISTS ratecon_stop_details_seen (
		load_key TEXT PRIMARY KEY,
		first_seen TEXT NOT NULL
	);
	CREATE TABLE IF NOT EXISTS ratecon_stop_details_runs (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		kind TEXT NOT NULL,
		started_at TEXT NOT NULL,
		started_by TEXT NOT NULL DEFAULT '',
		status TEXT NOT NULL DEFAULT '',
		finished_at TEXT NOT NULL DEFAULT '',
		updated_at TEXT NOT NULL,
		note TEXT NOT NULL DEFAULT '',
		snapshot TEXT NOT NULL DEFAULT ''
	);
	CREATE INDEX IF NOT EXISTS idx_rsd_runs_kind ON ratecon_stop_details_runs(kind, id);
`;

const iso = (ms) => new Date(ms).toISOString();
const errorKind = (e) => String((e && (e.code || e.name)) || "error").slice(0, 40);
const sha256Of = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");
const codeError = (code) => Object.assign(new Error(code), { code });
// A 429, or a key Google refuses: every later call would meet the same answer.
const isQuota = (e) => !!e && (e.status === 429 || e.kind === "unavailable");
function jsonOf(text, fallback) {
	try {
		const v = JSON.parse(text);
		return v == null ? fallback : v;
	} catch {
		return fallback;
	}
}

const REQUIRED = ["db", "stopDetails", "matching", "denyList", "readStopDetails", "geminiConfigured", "getDrive", "driveConfig",
	"readJobTracking", "readJobTrackingFresh", "rowMonths", "monthState", "locksReadable", "loadIdFor", "notifyChange"];
const MATCHING = ["deletedKeys", "openLoadsOf", "candidatesFor", "uploaderOk", "textMatches", "download", "isPdfBytes", "pdfText", "pdfReadable"];

function create(deps = {}) {
	for (const name of REQUIRED) if (!deps[name]) throw new Error(`ratecon-stop-details-reread: create needs ${name}`);
	for (const name of MATCHING) if (typeof deps.matching[name] !== "function") throw new Error(`ratecon-stop-details-reread: matching needs ${name}`);
	const { db, stopDetails, matching, denyList, readStopDetails, geminiConfigured, getDrive, driveConfig, readJobTracking, readJobTrackingFresh,
		rowMonths, monthState, locksReadable, loadIdFor, notifyChange } = deps;
	const ingestionUnavailableAt = typeof deps.ingestionGeminiUnavailableAt === "function" ? deps.ingestionGeminiUnavailableAt : () => 0;
	const uploadsDir = deps.uploadsDir || "";
	const log = deps.log || console;
	const clock = deps.clock || (() => Date.now());
	db.exec(SCHEMA_SQL);

	const q = {
		callStart: db.prepare("INSERT INTO ratecon_stop_details_calls (at, day, purpose) VALUES (?, ?, ?)"),
		callEnd: db.prepare("UPDATE ratecon_stop_details_calls SET outcome = ? WHERE id = ?"),
		callsSince: db.prepare("SELECT COUNT(*) AS n FROM ratecon_stop_details_calls WHERE at >= ?"),
		callsOn: db.prepare("SELECT COUNT(*) AS n FROM ratecon_stop_details_calls WHERE day = ?"),
		callsRecent: db.prepare("SELECT at, outcome FROM ratecon_stop_details_calls ORDER BY id DESC LIMIT 12"),
		callsPrune: db.prepare("DELETE FROM ratecon_stop_details_calls WHERE at < ?"),
		readGet: db.prepare("SELECT * FROM ratecon_stop_details_reads WHERE load_key = ? AND file_ref = ?"),
		readById: db.prepare("SELECT * FROM ratecon_stop_details_reads WHERE id = ?"),
		readSame: db.prepare(`SELECT * FROM ratecon_stop_details_reads WHERE load_key = ? AND state NOT IN ('failed', 'duplicate', 'superseded')
			AND ((? != '' AND md5 = ?) OR (? != '' AND sha256 = ?)) ORDER BY id DESC LIMIT 1`),
		readPut: db.prepare(`INSERT INTO ratecon_stop_details_reads (load_key, load_id, file_ref, file_name, file_created, md5, sha256, purpose, state, reason, details, amounts, tries, read_at, updated_at)
			VALUES (@load_key, @load_id, @file_ref, @file_name, @file_created, @md5, @sha256, @purpose, @state, @reason, @details, @amounts, @tries, @read_at, @t)
			ON CONFLICT(load_key, file_ref) DO UPDATE SET load_id = excluded.load_id, file_name = excluded.file_name, file_created = excluded.file_created,
				md5 = excluded.md5, sha256 = excluded.sha256, purpose = excluded.purpose, state = excluded.state, reason = excluded.reason, details = excluded.details,
				amounts = excluded.amounts, tries = excluded.tries, read_at = excluded.read_at, updated_at = excluded.updated_at`),
		supersede: db.prepare("UPDATE ratecon_stop_details_reads SET state = 'superseded', updated_at = ? WHERE load_key = ? AND state = 'pending' AND file_ref != ?"),
		supersedeId: db.prepare("UPDATE ratecon_stop_details_reads SET state = 'superseded', updated_at = ? WHERE id = ? AND state = 'pending'"),
		runById: db.prepare("SELECT * FROM ratecon_stop_details_runs WHERE id = ?"),
		revive: db.prepare("UPDATE ratecon_stop_details_reads SET state = 'pending', updated_at = ? WHERE id = ? AND state = 'superseded'"),
		sweepRunsPrune: db.prepare("DELETE FROM ratecon_stop_details_runs WHERE kind = 'sweep' AND started_at < ?"),
		pending: db.prepare("SELECT * FROM ratecon_stop_details_reads WHERE state = 'pending' ORDER BY read_at DESC, id DESC"),
		applied: db.prepare("UPDATE ratecon_stop_details_reads SET state = 'applied', details = '', applied_at = ?, applied_by = ?, updated_at = ? WHERE id = ? AND state = 'pending'"),
		fileGet: db.prepare("SELECT * FROM ratecon_stop_details_sweep_files WHERE drive_file_id = ?"),
		filePut: db.prepare(`INSERT INTO ratecon_stop_details_sweep_files (drive_file_id, created_time, state, note, tries, updated_at) VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT(drive_file_id) DO UPDATE SET state = excluded.state, note = excluded.note, tries = excluded.tries, updated_at = excluded.updated_at`),
		filesWaiting: db.prepare("SELECT drive_file_id FROM ratecon_stop_details_sweep_files WHERE state = 'waiting' AND tries < ? AND created_time >= ? ORDER BY created_time LIMIT ?"),
		seenCount: db.prepare("SELECT COUNT(*) AS n FROM ratecon_stop_details_seen"),
		seenAdd: db.prepare("INSERT OR IGNORE INTO ratecon_stop_details_seen (load_key, first_seen) VALUES (?, ?)"),
		seenGet: db.prepare("SELECT first_seen FROM ratecon_stop_details_seen WHERE load_key = ?"),
		runAdd: db.prepare("INSERT INTO ratecon_stop_details_runs (kind, started_at, started_by, status, finished_at, updated_at, note, snapshot) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"),
		runSave: db.prepare("UPDATE ratecon_stop_details_runs SET status = ?, finished_at = ?, updated_at = ?, note = ?, snapshot = ? WHERE id = ?"),
		runLast: db.prepare("SELECT * FROM ratecon_stop_details_runs WHERE kind = ? ORDER BY id DESC LIMIT 1"),
		sweepLastDone: db.prepare("SELECT started_at FROM ratecon_stop_details_runs WHERE kind = 'sweep' AND status = 'done' ORDER BY id DESC LIMIT 1"),
		sweepKeptSince: db.prepare("SELECT COUNT(*) AS n FROM ratecon_stop_details_reads WHERE purpose = 'sweep' AND state = 'kept' AND read_at >= ?"),
	};
	const DOCUMENT_COPY_SQL = `SELECT id, file_name, uploaded_at FROM documents WHERE load_id IN (?, ?) AND UPPER(type) = 'RATECON'
		AND drive_url = '/uploads/rate-cons/' || file_name AND deleted_at IS NULL ORDER BY uploaded_at DESC, id DESC LIMIT 1`;
	let auditStmt = null;
	// The audit row of a system change or of the Super Admin's Apply, in the caller's transaction, so a
	// record is never kept without its row.
	function audit(user, action, loadId, details) {
		if (!auditStmt) auditStmt = db.prepare(AUDIT_SQL);
		auditStmt.run(iso(clock()), Number(user.id) || 0, String(user.username || SYSTEM.username).slice(0, 100), String(user.role || "system").slice(0, 40),
			action, "ratecon_stop_details", String(loadId || "").slice(0, 80), JSON.stringify(details));
	}
	const tell = () => {
		try {
			notifyChange(NOTIFY_DOMAIN);
		} catch (e) {
			log.error(`[ratecon-stop-details] open screens could not be told (${errorKind(e)})`);
		}
	};
	const denyLoaded = () => stopDetails.denyLoaded();
	const denyCtx = () => di.buildContext({ denyList: denyList() });
	// A file name is an email's subject: a deny-list number in it is withheld before it is kept or shown.
	const maskName = (name) => di.maskDenied(String(name == null ? "" : name).slice(0, 300), denyCtx()).replace(/\n/g, " ");
	const drive = () => {
		const c = driveConfig() || {};
		return { folderId: String(c.folderId || ""), uploaderEmail: String(c.uploaderEmail || "") };
	};
	const driveReady = () => { const c = drive(); return !!c.folderId && !!c.uploaderEmail; };

	// -------------------------------------------------------------- the budget, shared by both
	let inFlight = 0;
	function budget(t = clock()) {
		const windowUsed = q.callsSince.get(iso(t - BUDGET.windowMs)).n;
		const dayUsed = q.callsOn.get(appTime.appDay(new Date(t))).n;
		let quota = 0;
		let lastQuota = "";
		for (const c of q.callsRecent.all()) {
			if (!c.outcome) continue;
			if (c.outcome !== "quota") break;
			quota++;
			if (!lastQuota) lastQuota = c.at;
		}
		const pausedUntil = quota ? Date.parse(lastQuota) + Math.min(PAUSE_FIRST_MS * 2 ** Math.min(quota - 1, 8), PAUSE_MAX_MS) : 0;
		const ingestion = Number(ingestionUnavailableAt()) || 0;
		const ingestionPaused = ingestion > 0 && t - ingestion < INGESTION_QUIET_MS;
		const block = t < pausedUntil ? "paused" : ingestionPaused ? "ingestion_paused"
			: windowUsed >= BUDGET.perWindow || dayUsed >= BUDGET.perDay || inFlight > 0 ? "budget" : "";
		return { windowUsed, windowMax: BUDGET.perWindow, dayUsed, dayMax: BUDGET.perDay, pausedUntil: pausedUntil > t ? iso(pausedUntil) : null, ingestionPaused, block };
	}
	// One Gemini call within the budget, logged before it starts so a restart mid-call still counts it.
	async function callGemini(purpose, base64) {
		const t = clock();
		const b = budget(t);
		if (b.block) throw codeError(b.block);
		const id = q.callStart.run(iso(t), appTime.appDay(new Date(t)), purpose).lastInsertRowid;
		inFlight++;
		try {
			const answer = await readStopDetails(base64);
			q.callEnd.run("ok", id);
			return answer;
		} catch (e) {
			q.callEnd.run(isQuota(e) ? "quota" : "error", id);
			throw e;
		} finally {
			inFlight--;
		}
	}

	// -------------------------------------------------------------- the sheet
	// Job Tracking as read, or SHEET_UNREADABLE: nothing is read or published from a sheet that wasn't.
	async function readSheet(fresh = false) {
		let jt;
		try {
			jt = await (fresh ? readJobTrackingFresh() : readJobTracking());
		} catch {
			throw codeError("SHEET_UNREADABLE");
		}
		if (!jt || !Array.isArray(jt.headers) || !Array.isArray(jt.data)) throw codeError("SHEET_UNREADABLE");
		return loadsOf(jt);
	}
	function loadsOf(jt) {
		const headers = jt.headers;
		const deleted = matching.deletedKeys();
		const loads = matching.openLoadsOf(jt, deleted);
		const idCol = headers.find((h) => /load.?id|job.?id/i.test(String(h == null ? "" : h)));
		const rows = new Map();
		if (idCol) for (const r of jt.data) { const k = normKey(r[idCol]); if (k) rows.set(k, r); }
		const byKey = new Map();
		for (const f of loads.known) if (!f.deleted) byKey.set(normKey(f.key), f);
		const entries = [...byKey.entries()].map(([key, f]) => ({ key, loadId: f.loadId, open: f.open, status: f.status, row: rows.get(key) || {}, facts: f }));
		return { headers, loads, entries, byKey: new Map(entries.map((e) => [e.key, e])) };
	}
	// Every load on the sheet gets the time it was first seen; the loads of the very first look count as
	// older than any switch-on. The sweep reads only loads first seen after the switch went on.
	function observe(sheet) {
		const first = q.seenCount.get().n === 0;
		const at = first ? BASELINE_SEEN : iso(clock());
		db.transaction(() => { for (const e of sheet.entries) q.seenAdd.run(e.key, at); })();
	}
	const monthsOf = (headers) => (row) => {
		try {
			return rowMonths(headers, row);
		} catch {
			return { assigned: null, all: null };
		}
	};

	// -------------------------------------------------------------- the rate con
	// The copy a Super Admin or Dispatcher dropped for the load (the driver-instructions re-read's rule:
	// linked as /uploads/rate-cons/<file name>, not removed), or null.
	function droppedCopy(loadId) {
		if (!uploadsDir) return null;
		try {
			const id = String(loadId || "").trim();
			const doc = db.prepare(DOCUMENT_COPY_SQL).get(id, `#${id}`);
			if (!doc) return null;
			const dir = path.resolve(uploadsDir, "rate-cons");
			const file = path.resolve(dir, path.basename(String(doc.file_name || "")));
			if (!file.startsWith(dir + path.sep) || !fs.existsSync(file) || fs.statSync(file).size > MAX_PDF_BYTES) return null;
			// SQLite's CURRENT_TIMESTAMP is UTC without a zone: sent on as ISO-8601 with its Z.
			const uploaded = String(doc.uploaded_at || "");
			const created = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(uploaded) ? `${uploaded.replace(" ", "T")}Z` : uploaded;
			return { kind: "doc", ref: `doc:${doc.id}`, name: maskName(path.basename(file)), created, md5: "", read: () => fs.readFileSync(file) };
		} catch {
			return null;
		}
	}
	// Why a folder file can't be the load's rate con, or "".
	function unusable(file, uploader) {
		if (!file || file.mimeType !== "application/pdf") return "not_pdf";
		const size = Number(file.size);
		if (!(size > 0 && size <= MAX_PDF_BYTES)) return "not_pdf";
		return matching.uploaderOk(file, uploader) ? "" : "uploader_mismatch";
	}
	// Only a plain ISO time goes into a Drive query (a stored createdTime included).
	const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
	async function listFolder(client, folderId, { since = "", until = "", newestFirst = false, cap }) {
		const terms = [`'${folderId}' in parents`, "trashed = false"];
		if (ISO_TIME_RE.test(since)) terms.push(`createdTime >= '${since}'`);
		if (ISO_TIME_RE.test(until)) terms.push(`createdTime < '${until}'`);
		const files = [];
		let pageToken;
		do {
			const resp = await client.files.list({
				q: terms.join(" and "), fields: `nextPageToken, files(${FILE_FIELDS})`, orderBy: newestFirst ? "createdTime desc" : "createdTime",
				pageSize: 100, pageToken, supportsAllDrives: true, includeItemsFromAllDrives: true,
			});
			const data = (resp && resp.data) || {};
			for (const f of Array.isArray(data.files) ? data.files : []) if (f && typeof f.id === "string" && files.length < cap) files.push(f);
			pageToken = files.length < cap && typeof data.nextPageToken === "string" ? data.nextPageToken : undefined;
		} while (pageToken);
		return files;
	}
	// Each open load's folder files, newest first: a file is a load's when its name names that open load
	// and no other (the driver-instructions sweep's candidatesFor()); one naming several is ambiguous.
	function filesByLoad(files, loads, uploader) {
		const out = new Map();
		const at = (key) => { if (!out.has(key)) out.set(key, { files: [], ambiguous: 0 }); return out.get(key); };
		for (const f of files) {
			if (unusable(f, uploader)) continue;
			const named = matching.candidatesFor(String(f.name || "").slice(0, 300), loads);
			if (named.length === 1) at(normKey(named[0].key)).files.push(f);
			else for (const l of named) at(normKey(l.key)).ambiguous++;
		}
		for (const v of out.values()) v.files.sort((a, b) => String(b.createdTime || "").localeCompare(String(a.createdTime || "")));
		return out;
	}
	const driveSource = (f) => ({ kind: "drive", ref: `drive:${f.id}`, id: f.id, name: maskName(f.name), created: String(f.createdTime || ""), md5: typeof f.md5Checksum === "string" ? f.md5Checksum.slice(0, 64) : "" });

	// -------------------------------------------------------------- one reading
	// The money kept with a record, so a driver's view withholds it even after the sheet changes: the
	// load's Payment as the sheet has it at the reading (the stop details' call reads no pay).
	const amountsFor = (e) => {
		const v = String((e.facts && e.facts.sheetPayment) || "").slice(0, 40);
		return v.trim() ? [v] : [];
	};
	function putRead(e, src, purpose, fields) {
		const prev = q.readGet.get(e.key, src.ref);
		const row = {
			load_key: e.key, load_id: String(e.loadId).slice(0, 80), file_ref: src.ref, file_name: String(src.name || "").slice(0, 300),
			file_created: String(src.created || "").slice(0, 40), md5: src.md5 || "", sha256: "", purpose, state: "skipped", reason: "",
			details: "", amounts: "[]", tries: prev ? prev.tries : 0, read_at: prev ? prev.read_at : "", t: iso(clock()), ...fields,
		};
		q.readPut.run(row);
		return q.readGet.get(e.key, src.ref);
	}
	// Reads `src` for load `e` within the budget. Answers { wait } (nothing spent, try later), { row }
	// (the ledger row written: pending for the re-read's gain, skipped or failed), or { gain } for the
	// sweep to keep. Never throws for a rate con that can't be read.
	async function readOne(e, src, purpose, client) {
		const first = budget();
		if (first.block) return { wait: first.block };
		const prev = q.readGet.get(e.key, src.ref);
		const fail = () => ({ row: putRead(e, src, purpose, { state: "failed", reason: "read_failed", tries: (prev ? prev.tries : 0) + 1 }) });
		let buffer;
		try {
			buffer = src.kind === "doc" ? src.read() : await matching.download(client, src.id);
		} catch {
			return fail();
		}
		if (!matching.isPdfBytes(buffer) || buffer.length > MAX_PDF_BYTES) return { row: putRead(e, src, purpose, { reason: "not_pdf" }) };
		const sha = sha256Of(buffer);
		const same = q.readSame.get(e.key, "", "", sha, sha);
		if (same && same.file_ref !== src.ref) {
			// The same bytes under another file: read once, never again. This file's row points at that reading.
			putRead(e, src, purpose, { sha256: sha, state: "duplicate", reason: String(same.id) });
			return { row: same };
		}
		// A folder file is matched to its load by its own text before it is read. A scan can't be: the stop
		// details' call reads no load number of its own to match it by, so it is left out unread.
		if (src.kind === "drive") {
			const text = matching.pdfText(buffer);
			if (!matching.pdfReadable(text, buffer.length)) return { row: putRead(e, src, purpose, { sha256: sha, reason: "scanned" }) };
			if (!matching.textMatches(e.facts, text, src.name)) return { row: putRead(e, src, purpose, { sha256: sha, reason: "not_confirmed" }) };
		}
		let answer;
		try {
			answer = await callGemini(purpose, buffer.toString("base64"));
		} catch (err) {
			if (WAIT_CODES.has(err && err.code)) return { wait: err.code };
			if (isQuota(err)) return { wait: "paused" };
			log.warn(`[ratecon-stop-details] a rate con could not be read (${errorKind(err)})`);
			return fail();
		}
		const readAt = iso(clock());
		const j = rules.judgeReading(answer, denyCtx());
		const skipped = (reason) => ({ row: putRead(e, src, purpose, { sha256: sha, reason, read_at: readAt }) });
		if (j.outcome === "read_empty" || j.outcome === "read_partial") return skipped(j.outcome);
		if (purpose === "reread" && j.outcome === "deny_list_hit") return skipped("deny_list_hit");
		const amounts = amountsFor(e);
		const kept = { sha256: sha, details: JSON.stringify(j.details), amounts: JSON.stringify(amounts), read_at: readAt };
		if (purpose === "sweep") return { gain: { ...kept, outcome: j.outcome, details: j.details, amounts } };
		const row = db.transaction(() => {
			const r = putRead(e, src, purpose, { ...kept, state: "pending" });
			q.supersede.run(iso(clock()), e.key, src.ref);
			return r;
		})();
		return { row };
	}

	// -------------------------------------------------------------- the emailed rate cons' sweep
	async function sweep() {
		if (!stopDetails.isOn() || !driveReady() || !geminiConfigured()) return { ran: false, note: "off" };
		const onAt = Date.parse(stopDetails.settings().updatedAt || "");
		if (!Number.isFinite(onAt)) return { ran: false, note: "off" };
		const t = clock();
		const cfg = drive();
		const runId = q.runAdd.run("sweep", iso(t), SYSTEM.username, "running", "", iso(t), "", "").lastInsertRowid;
		const stats = { listed: 0, kept: 0 };
		let note = "";
		try {
			const last = q.sweepLastDone.get();
			const lastMs = last ? Date.parse(last.started_at) : NaN;
			const since = iso(Math.max(onAt, (Number.isFinite(lastMs) ? lastMs : onAt) - SWEEP_OVERLAP_MS));
			const client = await getDrive();
			const files = await listFolder(client, cfg.folderId, { since, cap: SWEEP_MAX_FILES });
			const listed = new Set(files.map((f) => f.id));
			for (const r of q.filesWaiting.all(MAX_TRIES, iso(t - WAITING_FILE_MS), WAITING_FILES_MAX)) {
				if (listed.has(r.drive_file_id)) continue;
				try {
					const meta = await client.files.get({ fileId: r.drive_file_id, fields: `${FILE_FIELDS}, trashed`, supportsAllDrives: true });
					if (meta && meta.data && !meta.data.trashed) files.push(meta.data);
				} catch { /* gone: left as it is */ }
			}
			stats.listed = files.length;
			const sheet = await readSheet();
			observe(sheet);
			const recorded = stopDetails.recordKeys();
			// Once the budget, a pause or the switch stops the sweep, every file left waits by its ledger
			// row, so the next sweep retries it even after its window has moved on.
			for (const file of files) {
				if (!note && !stopDetails.isOn()) note = "switched_off";
				if (note) { holdFile(file, note); continue; }
				const out = await sweepFile(file, { cfg, client, sheet, recorded, onAt });
				if (out === "kept") stats.kept++;
				if (out === "budget" || out === "paused") note = out;
			}
		} catch (e) {
			note = note || `failed_${errorKind(e)}`;
		}
		const done = !note.startsWith("failed");
		q.runSave.run(done ? "done" : "failed", iso(clock()), iso(clock()), note, JSON.stringify(stats), runId);
		if (stats.kept || !done) log.log(`[ratecon-stop-details] sweep: ${stats.listed} listed, ${stats.kept} kept${note ? `, ${note}` : ""}`);
		if (stats.kept) tell();
		return { ran: true, note, ...stats };
	}

	function holdFile(file, code) {
		const prev = q.fileGet.get(file.id);
		if (prev && prev.state === "done") return;
		q.filePut.run(file.id, String(file.createdTime || iso(clock())).slice(0, 40), "waiting", code, prev ? prev.tries : 0, iso(clock()));
	}
	// One folder file: answers a code. Every file ends with a ledger row, so a later sweep whose window
	// has moved on still retries the ones waiting (for their load to appear, for a slot, or after a
	// failure, three tries in 24 hours).
	async function sweepFile(file, { cfg, client, sheet, recorded, onAt }) {
		const prev = q.fileGet.get(file.id);
		if (prev && prev.state === "done") return "seen";
		const mark = (state, code, tried = false) => {
			q.filePut.run(file.id, String(file.createdTime || iso(clock())).slice(0, 40), state, code, (prev ? prev.tries : 0) + (tried ? 1 : 0), iso(clock()));
			return code;
		};
		const bad = unusable(file, cfg.uploaderEmail);
		if (bad) return mark("done", bad);
		const name = String(file.name || "").slice(0, 300);
		const named = matching.candidatesFor(name, sheet.loads);
		if (named.length > 1) return mark("done", "ambiguous_match");
		if (!named.length) {
			const known = sheet.loads.known.some((l) => driveIndex.filenameCarriesLoadIdBounded(name, l.loadId));
			const created = Date.parse(file.createdTime);
			return !known && Number.isFinite(created) && clock() - created < WAITING_FILE_MS ? mark("waiting", "no_load_yet") : mark("done", known ? "delivered" : "no_open_load");
		}
		const e = sheet.byKey.get(normKey(named[0].key));
		if (!e) return mark("done", "not_on_sheet");
		if (recorded.has(e.key)) return mark("done", "has_record");
		const seen = q.seenGet.get(e.key);
		if (!seen || !(Date.parse(seen.first_seen) >= onAt)) return mark("done", "predates_switch");
		const month = rules.sweepMonthReason(monthsOf(sheet.headers)(e.row), monthState);
		if (month) return mark("done", month);
		const src = driveSource(file);
		const read = q.readGet.get(e.key, src.ref);
		if (read && read.state !== "failed") return mark("done", "already_read");
		if (read && read.tries >= MAX_TRIES) return mark("done", "read_failed");
		if (src.md5 && q.readSame.get(e.key, src.md5, src.md5, "", "")) return mark("done", "already_read");
		const out = await readOne(e, src, "sweep", client);
		if (out.wait) {
			mark("waiting", out.wait);
			return out.wait === "budget" ? "budget" : "paused";
		}
		if (out.row) {
			if (out.row.state === "failed") return mark(out.row.tries >= MAX_TRIES ? "done" : "waiting", "read_failed", true);
			return mark("done", out.row.reason || out.row.state, true);
		}
		const g = out.gain;
		// The switch and the months are asked again with the write: either can change while Gemini reads.
		const verdict = db.transaction(() => {
			if (!stopDetails.isOn()) {
				// Kept for the re-read's Preview instead, as the re-read keeps a reading (a deny-list hit left out).
				const clean = g.outcome === "gain";
				putRead(e, src, "sweep", clean
					? { sha256: g.sha256, state: "pending", details: JSON.stringify(g.details), amounts: JSON.stringify(g.amounts), read_at: g.read_at }
					: { sha256: g.sha256, reason: "deny_list_hit", read_at: g.read_at });
				if (clean) q.supersede.run(iso(clock()), e.key, src.ref);
				return "switched_off";
			}
			const closed = rules.sweepMonthReason(monthsOf(sheet.headers)(e.row), monthState);
			if (closed) {
				putRead(e, src, "sweep", { sha256: g.sha256, reason: closed, read_at: g.read_at });
				return closed;
			}
			const added = stopDetails.addRecord({ loadId: e.loadId, details: g.details, amounts: g.amounts, source: "drive-sweep", by: SYSTEM.username, at: g.read_at });
			putRead(e, src, "sweep", { sha256: g.sha256, state: added ? "kept" : "skipped", reason: added ? "" : "has_record", read_at: g.read_at });
			if (added) audit(SYSTEM, "ratecon_stop_details_sweep", e.loadId, { from: "drive", ...rules.auditCounts(g.details) });
			return added ? "kept" : "has_record";
		})();
		return mark("done", verdict, true);
	}

	// -------------------------------------------------------------- the re-read: Preview
	const lastRun = (kind) => q.runLast.get(kind) || null;
	function startPreview(user) {
		const run = lastRun("preview");
		if (run && run.status === "running") return run;
		const t = iso(clock());
		q.runAdd.run("preview", t, String((user && user.username) || "").slice(0, 100), "running", "", t, "", "");
		return lastRun("preview");
	}
	// Written only when it changed, so its time (the `shownAt` an Apply must carry) moves only with what the
	// panel shows. Answers whether it was written.
	function savePreview(run, status, note, list) {
		const snapshot = JSON.stringify({ loads: list.slice(0, LIST_MAX) });
		const cur = q.runById.get(run.id);
		if (cur && cur.status === status && cur.note === note && cur.snapshot === snapshot) return false;
		const t = iso(clock());
		q.runSave.run(status, status === "done" ? t : "", t, note, snapshot, run.id);
		return true;
	}
	// The readings the preview shows as pending, by load: the only ones Apply may publish.
	function shownPending(run) {
		const out = new Map();
		const snap = run ? jsonOf(run.snapshot, {}) : {};
		for (const i of Array.isArray(snap.loads) ? snap.loads : []) {
			if (i && i.status === "pending" && Number(i.readId) > 0 && typeof i.key === "string" && i.key) out.set(i.key, { loadId: String(i.loadId || ""), readId: Number(i.readId) });
		}
		return out;
	}

	// One pass of a running preview: the loads in scope as the sheet says now, each one's rate con, and
	// as many readings as the budget allows; the run ends when no load is left waiting.
	async function previewStep() {
		const run = lastRun("preview");
		if (!run || run.status !== "running") return;
		const keep = jsonOf(run.snapshot, {});
		const kept = Array.isArray(keep.loads) ? keep.loads : [];
		if (!denyLoaded()) return savePreview(run, "running", "deny_list", kept);
		if (!locksReadable()) return savePreview(run, "running", "locks_unreadable", kept);
		let sheet;
		try {
			sheet = await readSheet();
		} catch {
			return savePreview(run, "running", "sheet_unreadable", kept);
		}
		observe(sheet);
		const classified = rules.classifyLoads(sheet.entries, { recorded: stopDetails.recordKeys(), monthsOf: monthsOf(sheet.headers), monthState });
		const eligible = classified.filter((c) => c.state === "eligible");
		const cfg = drive();
		let client = null;
		let byLoad = null;
		// The folder unreadable this pass: its loads wait for the next one (noted); nothing is left out for it.
		let driveDown = false;
		const needsFolder = eligible.some((c) => !droppedCopy(sheet.byKey.get(c.key).loadId));
		if (needsFolder && driveReady()) {
			try {
				client = await getDrive();
				const earliest = eligible.map((c) => c.month).filter(Boolean).sort()[0] || appTime.appDay(new Date(clock())).slice(0, 7);
				const since = iso(Date.parse(`${earliest}-01T00:00:00Z`) - PREVIEW_LOOKBACK_DAYS * 86400000);
				byLoad = filesByLoad(await listFolder(client, cfg.folderId, { since, newestFirst: true, cap: PREVIEW_MAX_FILES }), sheet.loads, cfg.uploaderEmail);
			} catch (e) {
				driveDown = true;
				log.warn(`[ratecon-stop-details] the Rate Confirmations folder could not be listed (${errorKind(e)})`);
			}
		}
		const note = driveDown ? "drive_unreadable" : "";
		const list = classified.map((c) => ({ ...c, eligible: c.state === "eligible", read: false, status: c.state === "eligible" ? "waiting" : "skipped", waiting: "", file: null, readId: 0, readAt: "" }));
		const at = (item, row) => {
			item.readId = row.id;
			item.readAt = row.read_at;
			item.read = !!row.read_at;
			item.waiting = "";
			if (row.state === "pending") { item.status = "pending"; item.reason = ""; return; }
			if (row.state === "failed" && row.tries < MAX_TRIES) { item.status = "waiting"; item.waiting = "retry"; return; }
			item.status = "skipped";
			item.reason = row.state === "failed" ? "read_failed" : row.state === "applied" ? "has_record" : row.reason || "read_empty";
		};
		const queue = [];
		for (const item of list) {
			if (!item.eligible) continue;
			const e = sheet.byKey.get(item.key);
			let src = droppedCopy(e.loadId);
			if (!src && driveDown) {
				item.waiting = "drive_unreadable";
				continue;
			}
			if (!src) {
				const mine = byLoad ? byLoad.get(item.key) : null;
				if (mine && mine.files.length) src = driveSource(mine.files[0]);
				else {
					item.status = "skipped";
					item.reason = !driveReady() ? "drive_off" : mine && mine.ambiguous ? "ambiguous_match" : "no_rate_con";
					continue;
				}
			}
			item.file = { name: src.name, source: src.kind === "doc" ? "dropped" : "drive", created: src.created };
			let row = q.readGet.get(item.key, src.ref) || (src.md5 ? q.readSame.get(item.key, src.md5, src.md5, "", "") : null);
			if (row && row.state === "duplicate") row = q.readById.get(Number(row.reason)) || null;
			// The load's rate con is again one read before (a newer file went away): that reading stands.
			if (row && row.state === "superseded") {
				const t = iso(clock());
				db.transaction(() => { q.revive.run(t, row.id); q.supersede.run(t, item.key, row.file_ref); })();
				row = q.readById.get(row.id);
			}
			if (row) at(item, row);
			else item.waiting = "queued";
			if (item.status === "waiting") queue.push({ item, e, src });
		}
		// No slot now: the loads to read say so before the preview is saved, so an idle pass changes nothing.
		const blocked = queue.length ? budget().block : "";
		if (blocked) for (const { item } of queue) item.waiting = blocked;
		if (savePreview(run, "running", note, list)) tell();
		for (const { item, e, src } of blocked ? [] : queue) {
			const out = await readOne(e, src, "reread", client);
			if (out.wait) {
				for (const rest of queue) if (rest.item.status === "waiting") rest.item.waiting = out.wait;
				break;
			}
			at(item, out.row);
			if (savePreview(run, "running", note, list)) tell();
		}
		// A pending reading the preview no longer shows (its load left out, or a newer rate con taken) is set
		// aside; one whose load waits for the folder stays as it is.
		const shown = new Set(list.filter((i) => i.status === "pending").map((i) => i.readId));
		const onHold = new Set(list.filter((i) => i.waiting === "drive_unreadable").map((i) => i.key));
		const t = iso(clock());
		db.transaction(() => { for (const r of q.pending.all()) if (!shown.has(r.id) && !onHold.has(r.load_key)) q.supersedeId.run(t, r.id); })();
		const waiting = list.some((i) => i.status === "waiting");
		if (savePreview(run, waiting ? "running" : "done", note, list)) tell();
	}

	// -------------------------------------------------------------- the re-read: Apply
	// Whether each reading's rate con is still the load's: the dropped copy unchanged; the folder file still
	// listed (not trashed), still a PDF from n8n's account naming this load and no other, and no newer one
	// for the load. Answers a Map key -> why the reading may not be published.
	async function sourcesChanged(rows, sheet) {
		const out = new Map();
		const folderRows = rows.filter((r) => r.file_ref.startsWith("drive:"));
		for (const r of rows.filter((x) => x.file_ref.startsWith("doc:"))) {
			const copy = droppedCopy(r.load_id);
			let same = false;
			try { same = !!copy && copy.ref === r.file_ref && sha256Of(copy.read()) === r.sha256; } catch { same = false; }
			if (!same) out.set(r.load_key, "rate_con_changed");
		}
		if (!folderRows.length) return out;
		const cfg = drive();
		if (!driveReady()) { for (const r of folderRows) out.set(r.load_key, "drive_off"); return out; }
		try {
			const since = folderRows.map((r) => r.file_created).filter(Boolean).sort()[0] || "";
			const client = await getDrive();
			const listed = await listFolder(client, cfg.folderId, { since, newestFirst: true, cap: PREVIEW_MAX_FILES });
			const usable = listed.filter((f) => !unusable(f, cfg.uploaderEmail));
			const namesLoads = (f) => matching.candidatesFor(String(f.name || "").slice(0, 300), sheet.loads).map((l) => normKey(l.key));
			for (const r of folderRows) {
				const id = r.file_ref.slice("drive:".length);
				let own = listed.find((f) => f.id === id) || null;
				if (!own) {
					// Past the listing's cap, asked by its id; a trashed file is gone.
					try {
						const meta = await client.files.get({ fileId: id, fields: `${FILE_FIELDS}, trashed`, supportsAllDrives: true });
						own = meta && meta.data && !meta.data.trashed ? meta.data : null;
					} catch { own = null; }
				}
				const named = own ? namesLoads(own) : [];
				const newer = usable.some((f) => f.id !== id && String(f.createdTime || "") > r.file_created && !(r.md5 && f.md5Checksum === r.md5) && namesLoads(f).includes(r.load_key));
				const why = !own || unusable(own, cfg.uploaderEmail) ? "rate_con_gone" : named.length > 1 ? "ambiguous_match"
					: named[0] !== r.load_key ? "rate_con_gone" : newer ? "rate_con_changed" : "";
				if (why) out.set(r.load_key, why);
			}
		} catch (e) {
			log.warn(`[ratecon-stop-details] the Rate Confirmations folder could not be checked before Apply (${errorKind(e)})`);
			for (const r of folderRows) out.set(r.load_key, "drive_unreadable");
		}
		return out;
	}

	let applying = false;
	// Apply publishes only readings the preview on screen shows as pending: "all" is exactly those, a ticked
	// load its own. A preview changed since the Super Admin looked (`shownAt`) refuses the whole Apply.
	async function apply(req, choice) {
		const user = req.session.user;
		const by = String(user.username || "").slice(0, 100);
		const run = lastRun("preview");
		if (!run || run.updated_at !== choice.shownAt) throw codeError("PREVIEW_CHANGED");
		const sheet = await readSheet(true);
		const skipped = [];
		const shown = shownPending(run);
		const listed = (s) => { const r = q.readById.get(s.readId); return !!r && r.state === "pending"; };
		// "All" is the panel's list: the preview's pending readings not yet published.
		const asked = choice.all ? [...shown.entries()].filter(([, s]) => listed(s)).map(([key, s]) => ({ loadId: s.loadId, key }))
			: choice.loadIds.map((id) => ({ loadId: id, key: normKey(loadIdFor(req, id)) }));
		const wanted = [];
		for (const w of asked) {
			if (!w.key) skipped.push({ loadId: w.loadId, reason: "not_pending" });
			else if (!wanted.some((x) => x.key === w.key)) wanted.push(w);
		}
		const readingOf = (key) => { const s = shown.get(key); return s ? q.readById.get(s.readId) || null : null; };
		const changed = await sourcesChanged(wanted.map((w) => readingOf(w.key)).filter((r) => r && r.state === "pending"), sheet);
		// After the last await: the preview still the one on screen, the records and the months as they are
		// now; then each load's record, its ledger row and its audit row together, or none of them.
		const still = lastRun("preview");
		if (!still || still.id !== run.id || still.updated_at !== choice.shownAt) throw codeError("PREVIEW_CHANGED");
		const recorded = stopDetails.recordKeys();
		const classified = new Map(rules.classifyLoads(sheet.entries, { recorded, monthsOf: monthsOf(sheet.headers), monthState }).map((c) => [c.key, c]));
		const published = [];
		for (const w of wanted) {
			const row = readingOf(w.key);
			const c = classified.get(w.key);
			const reason = !row || row.state !== "pending" ? "not_pending" : recorded.has(w.key) ? "has_record" : !sheet.byKey.has(w.key) ? "not_on_sheet"
				: !c ? "has_record" : c.state !== "eligible" ? c.reason : changed.get(w.key) || "";
			if (reason) { skipped.push({ loadId: row ? row.load_id : w.loadId, reason }); continue; }
			const t = iso(clock());
			const result = db.transaction(() => {
				const current = q.readById.get(row.id);
				if (!current || current.state !== "pending") return "not_pending";
				const details = sd.parseStored(current.details);
				if (!details) return "read_empty";
				const added = stopDetails.addRecord({ loadId: current.load_id, details, amounts: jsonOf(current.amounts, []), source: "reread", by, at: current.read_at });
				if (!added) return "has_record";
				q.applied.run(t, by, t, current.id);
				audit(SYSTEM, "ratecon_stop_details_reread_apply", current.load_id, {
					appliedBy: by, from: current.file_ref.startsWith("doc:") ? "dropped" : "drive", readAt: current.read_at, ...rules.auditCounts(details),
				});
				return "";
			})();
			if (result) skipped.push({ loadId: row.load_id, reason: result });
			else published.push(row.load_id);
		}
		const t = iso(clock());
		const entry = { published, skipped: skipped.map((s) => ({ ...s, text: rules.reasonText(s.reason) })) };
		db.transaction(() => {
			q.runAdd.run("apply", t, by, "done", t, t, "", JSON.stringify(entry));
			audit(user, "ratecon_stop_details_reread_apply_run", "", { published: published.length, skipped: skipped.length, loads: published.slice(0, 200) });
		})();
		log.log(`[ratecon-stop-details] re-read applied: ${published.length} published, ${skipped.length} left out`);
		tell();
		return { at: t, by, ...entry };
	}

	// -------------------------------------------------------------- the panel's answer
	function state() {
		const settings = stopDetails.settings();
		const run = lastRun("preview");
		const snap = run ? jsonOf(run.snapshot, {}) : {};
		const loads = (Array.isArray(snap.loads) ? snap.loads : []).map((i) => {
			const out = {
				loadId: i.loadId, status: i.status, reason: i.reason || "", reasonText: i.status === "skipped" ? rules.reasonText(i.reason) : "",
				waiting: i.waiting || "", waitingText: i.status === "waiting" ? rules.waitingText(i.waiting) : "", month: i.month || "",
				eligible: !!i.eligible, read: !!i.read, file: i.file || null, readAt: i.readAt || "",
			};
			if (i.status === "pending" && i.readId) {
				const row = q.readById.get(i.readId);
				if (row && row.state === "pending") {
					const details = sd.parseStored(row.details);
					out.gain = rules.gainOf(details);
					out.stops = rules.stopsOf(details);
				} else {
					out.status = row && row.state === "applied" ? "published" : "skipped";
					if (out.status === "skipped") { out.reason = "not_pending"; out.reasonText = rules.reasonText("not_pending"); }
				}
			}
			return out;
		});
		const last = lastRun("apply");
		const applied = last ? jsonOf(last.snapshot, {}) : null;
		const sweepRun = lastRun("sweep");
		const b = budget();
		return {
			denyListLoaded: denyLoaded(),
			switchOn: !!settings.effective,
			geminiConfigured: !!geminiConfigured(),
			driveConfigured: driveReady(),
			run: run ? { status: run.status, startedAt: run.started_at, startedBy: run.started_by, finishedAt: run.finished_at || null, updatedAt: run.updated_at, note: run.note || "" }
				: { status: "none", startedAt: null, startedBy: null, finishedAt: null, updatedAt: null, note: "" },
			totals: rules.totalsOf(loads),
			budget: { windowUsed: b.windowUsed, windowMax: b.windowMax, dayUsed: b.dayUsed, dayMax: b.dayMax, pausedUntil: b.pausedUntil, ingestionPaused: b.ingestionPaused },
			loads,
			lastApply: last && applied ? { at: last.started_at, by: last.started_by, published: Array.isArray(applied.published) ? applied.published : [], skipped: Array.isArray(applied.skipped) ? applied.skipped : [] } : null,
			sweep: { on: !!settings.effective && driveReady(), lastAt: sweepRun ? sweepRun.started_at : null, keptToday: q.sweepKeptSince.get(iso(clock() - 24 * 3600 * 1000)).n },
		};
	}

	// -------------------------------------------------------------- the background pass
	let ticking = null;
	let again = false;
	// Every pass looks at the sheet first, so a load's first-seen time is set before the sweep asks it.
	async function tickOnce() {
		if (!denyLoaded()) return;
		try {
			observe(await readSheet());
		} catch { /* the next pass looks again */ }
		try {
			await sweep();
		} catch (e) {
			log.error(`[ratecon-stop-details] the sweep failed (${errorKind(e)})`);
		}
		try {
			await previewStep();
		} catch (e) {
			log.error(`[ratecon-stop-details] the preview pass failed (${errorKind(e)})`);
		}
		const old = iso(clock() - CALLS_KEEP_MS);
		q.callsPrune.run(old);
		q.sweepRunsPrune.run(old);
	}
	// One pass at a time; a request during one asks for one more after it.
	function tick() {
		if (ticking) { again = true; return ticking; }
		ticking = (async () => {
			try {
				do { again = false; await tickOnce(); } while (again);
			} finally {
				ticking = null;
			}
		})();
		return ticking;
	}

	// -------------------------------------------------------------- the routes (Super Admin)
	function mount(app, { requireRole, refuseCrossOrigin } = {}) {
		if (typeof requireRole !== "function") throw new Error("ratecon-stop-details-reread: mount needs requireRole");
		if (typeof refuseCrossOrigin !== "function") throw new Error("ratecon-stop-details-reread: mount needs refuseCrossOrigin");
		const superAdmin = requireRole("Super Admin");
		// After requireRole, keyed by the signed-in user: only a Super Admin spends a slot.
		const writeLimiter = rateLimit({
			windowMs: WRITE_LIMIT.windowMs, max: WRITE_LIMIT.max, keyGenerator: (req) => `u:${req.session.user.id}`,
			message: { error: "Too many re-read requests. Try again in a few minutes.", code: "RATE_LIMITED" }, standardHeaders: true, legacyHeaders: false,
		});
		const denyRefusal = (res) => res.status(409).json({ error: "The carrier-number deny list isn't loaded on this server, so rate cons can't be read or published.", code: DENY_LIST_NOT_LOADED });
		const locksRefusal = (res) => res.status(503).json({ error: "The closed months can't be read right now, so nothing was read or published. Try again.", code: "PERIOD_LOCK_UNREADABLE", retryable: true });
		const failed = (res, e, what) => {
			log.error(`[ratecon-stop-details] ${what} failed (${errorKind(e)})`);
			if (!res.headersSent) res.status(500).json({ error: `The re-read ${what} couldn't be done.` });
		};

		app.get(STATE_PATH, superAdmin, function rateconRereadState(req, res) {
			res.set("Cache-Control", "no-store");
			try {
				return res.json(state());
			} catch (e) {
				return failed(res, e, "state");
			}
		});

		app.post(PREVIEW_PATH, superAdmin, refuseCrossOrigin, writeLimiter, function rateconRereadPreview(req, res) {
			res.set("Cache-Control", "no-store");
			try {
				if (!denyLoaded()) return denyRefusal(res);
				if (!geminiConfigured()) return res.status(503).json({ error: "Rate cons can't be read on this server (no Gemini key).", code: "READ_UNAVAILABLE" });
				if (!locksReadable()) return locksRefusal(res);
				const before = lastRun("preview");
				const run = startPreview(req.session.user);
				const started = !before || before.id !== run.id;
				tick().catch(() => {});
				tell();
				return res.status(202).json({ started, ...state() });
			} catch (e) {
				return failed(res, e, "preview");
			}
		});

		app.post(APPLY_PATH, superAdmin, refuseCrossOrigin, writeLimiter, async function rateconRereadApply(req, res) {
			res.set("Cache-Control", "no-store");
			const choice = rules.applyChoice(req.body);
			if (choice.error) return res.status(400).json({ error: choice.error, code: "INVALID_CHOICE" });
			if (!denyLoaded()) return denyRefusal(res);
			if (!locksReadable()) return locksRefusal(res);
			if (applying) return res.status(409).json({ error: "An Apply is already running. Try again in a moment.", code: "APPLY_BUSY" });
			applying = true;
			try {
				const result = await apply(req, choice);
				return res.json({ ...result, state: state() });
			} catch (e) {
				if (e && e.code === "PREVIEW_CHANGED") {
					return res.status(409).json({ error: "The preview changed while you were looking at it, so nothing was published. Look at it again, then apply.", code: "PREVIEW_CHANGED", state: state() });
				}
				if (e && e.code === "SHEET_UNREADABLE") {
					return res.status(503).json({ error: "Job Tracking couldn't be read, so nothing was published. Try again.", code: "SHEET_UNREADABLE", retryable: true });
				}
				return failed(res, e, "apply");
			} finally {
				applying = false;
			}
		});

		app.get(EXPORT_PATH, superAdmin, function rateconRereadExport(req, res) {
			try {
				const csv = rules.previewCsv(state().loads);
				res.set("Cache-Control", "no-store");
				res.set("Content-Type", "text/csv; charset=utf-8");
				res.set("Content-Disposition", `attachment; filename="rate-con-re-read-preview-${appTime.appDay(new Date(clock()))}.csv"`);
				return res.send(csv);
			} catch (e) {
				return failed(res, e, "export");
			}
		});
	}

	// `idle()`: the pass a request started, done (the runners wait on it).
	return { tick, idle: () => ticking || Promise.resolve(), sweep, previewStep, state, mount, budget: (t) => budget(t), tickMs: TICK_MS };
}

module.exports = {
	STATE_PATH,
	PREVIEW_PATH,
	APPLY_PATH,
	EXPORT_PATH,
	NOTIFY_DOMAIN,
	TICK_MS,
	BUDGET,
	PAUSE_FIRST_MS,
	PAUSE_MAX_MS,
	MAX_TRIES,
	SYSTEM,
	SCHEMA_SQL,
	DENY_LIST_NOT_LOADED,
	create,
};
