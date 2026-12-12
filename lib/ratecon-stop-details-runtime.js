// Every rate-con detail, per stop, on the server (lib/ratecon-stop-details.js holds the rules):
//   - the Super Admin's in-app switch: app_settings "ratecon.stopDetails", off until turned on, audited,
//     and in effect only while the carrier-number deny list is loaded (CARRIER_ACCOUNT_NUMBERS_DENY_SECRET,
//     read through the caller): no number reaches the sheet, and no line a driver, unchecked. Off, the
//     extraction, the sheet cells and every screen are exactly as before;
//   - what the drag-and-drop extraction keeps between the review and the create (in memory, 30 min, by
//     the PDF's hash), and the per-load record the create writes (ratecon_stop_details), new rate cons only;
//   - the routes: the switch (Super Admin), dispatch's load details (Super Admin, Dispatcher) and the
//     driver's own assigned load (Driver, or a Super Admin previewing). Every route answers 404 while the
//     switch is off.
// Nothing here calls Sheets, n8n, Drive or Gmail, nor Gemini but through the stop details' own call the
// extract hands in (lib/ratecon-stop-details-gemini.js); the caller passes the Job Tracking read.
"use strict";

const sd = require("./ratecon-stop-details");
const di = require("./driver-instructions");
const brokerContact = require("./broker-contact");

const SETTINGS_KEY = "ratecon.stopDetails";
const SETTINGS_PATH = "/api/admin/ratecon-stop-details/settings";
const STAFF_ROUTE = "/api/loads/:loadId/stop-details";
const DRIVER_ROUTE = "/api/driver/loads/:loadId/stop-details";
const NOTIFY_DOMAIN = "ratecon-stop-details";
const AUDIT_ACTION = "ratecon_stop_details_settings";
const DENY_LIST_NOT_LOADED = "DENY_LIST_NOT_LOADED";
// The switch-on extract's time, the 24-field read and the stop details' call together: under the
// dropzone's 90 s wait (client/src/components/shared/RateConDropzone.vue EXTRACT_TIMEOUT_MS).
const EXTRACT_BUDGET_MS = 85 * 1000;
// Below this, the stop details' call can't finish: it is not started.
const MIN_STOP_DETAILS_MS = 20 * 1000;
// Said in the review when the stop details aren't read: the cells are then today's.
const MISSED_WARNINGS = Object.freeze({
	failed: "The rate con's stop details couldn't be read this time, so Pickup Info and Drop-off Info will hold only the numbers above, and no stop details will be kept for this load.",
	none: "No stop details were found on this rate con, so Pickup Info and Drop-off Info will hold only the numbers above, and no stop details will be kept for this load.",
});

const SCHEMA_SQL = `
	CREATE TABLE IF NOT EXISTS ratecon_stop_details (
		load_key TEXT PRIMARY KEY,
		load_id TEXT NOT NULL,
		details TEXT NOT NULL,
		amounts TEXT NOT NULL DEFAULT '[]',
		source TEXT NOT NULL DEFAULT 'ratecon-drop',
		created_at TEXT NOT NULL,
		created_by TEXT NOT NULL DEFAULT ''
	)
`;

const OFF = Object.freeze({ enabled: false, updatedAt: null, updatedBy: null });
const errorKind = (e) => String((e && (e.kind || e.code || e.name)) || "error").slice(0, 40);
const normKey = (id) => String(id == null ? "" : id).trim().toLowerCase().replace(/^#/, "").slice(0, 80);

// The switch as stored, with who set it last, or null when app_settings can't be read. Only a stored
// { enabled: true } is on.
function readSettings(db) {
	let row;
	try {
		row = db.prepare("SELECT value, updated_at, updated_by FROM app_settings WHERE key = ?").get(SETTINGS_KEY);
	} catch {
		return null;
	}
	let v = null;
	try {
		v = row ? JSON.parse(row.value) : null;
	} catch {
		v = null;
	}
	return {
		enabled: Boolean(v && typeof v === "object" && v.enabled === true),
		updatedAt: (row && row.updated_at) || null,
		updatedBy: (row && row.updated_by) || null,
	};
}

function writeSettings(db, enabled, by, nowMs) {
	db.prepare(`INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
		.run(SETTINGS_KEY, JSON.stringify({ enabled: enabled === true }), new Date(nowMs).toISOString(), String(by || "").slice(0, 100));
}

// A settings body -> { enabled } or { error }: exactly { enabled: true | false }.
function settingsPatch(body) {
	if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "Send the setting as an object." };
	const keys = Object.keys(body);
	if (keys.length !== 1 || keys[0] !== "enabled") return { error: "Send enabled as true or false, and nothing else." };
	if (typeof body.enabled !== "boolean") return { error: "The switch is true or false." };
	return { enabled: body.enabled };
}

// The money a review's fields name: kept with the record, so a driver's view withholds the load's own
// amounts even after the sheet's Payment changes.
function amountsOf(fields) {
	const f = fields || {};
	return ["Rate", "Total Rate"].map((k) => (f[k] == null ? "" : String(f[k]).slice(0, 40))).filter((v) => v.trim());
}

function create(deps = {}) {
	const {
		db,
		logAudit,
		notifyChange,
		denyList = () => "",
		readJobTracking,
		withheldRe,
		loadBelongsToDriver,
		sentIfLoadOwnershipUnverified,
		loadIdFor,
		log = console,
		clock = () => Date.now(),
	} = deps;
	if (!db) throw new Error("ratecon-stop-details: create needs db");
	if (typeof logAudit !== "function") throw new Error("ratecon-stop-details: create needs logAudit");
	if (typeof notifyChange !== "function") throw new Error("ratecon-stop-details: create needs notifyChange");
	if (!(withheldRe instanceof RegExp)) throw new Error("ratecon-stop-details: create needs withheldRe");
	// server.js loadIdFor(): a path holding a withheld load's opaque key names that load (the WITHHELD
	// LOAD KEYS rule). Required, so a wiring without it fails at start instead of reading keys as IDs.
	if (typeof loadIdFor !== "function") throw new Error("ratecon-stop-details: create needs loadIdFor");
	db.exec(SCHEMA_SQL);

	const denyLoaded = () => {
		try {
			return di.denyListConfigured(denyList());
		} catch {
			return false;
		}
	};
	// In effect: switched on AND the deny list loaded. Asked on every request, so a change applies at once.
	function isOn() {
		const s = readSettings(db);
		return Boolean(s && s.enabled) && denyLoaded();
	}
	function settings() {
		const s = readSettings(db) || { ...OFF };
		const loaded = denyLoaded();
		return { ...s, denyListLoaded: loaded, effective: s.enabled && loaded };
	}

	// ------------------------------------------------------------ the extraction and the create
	// The deny-pass context of a reading, from the reading itself (no sheet row exists yet): its own
	// amounts, its broker contact, its Load Number and its two addresses.
	function readingContext(fields) {
		const f = fields || {};
		const text = (k) => (f[k] == null ? "" : String(f[k]));
		return di.buildContext({
			denyList: denyList(),
			amounts: amountsOf(f),
			contactEntries: [
				["Broker Contact Name", text("Broker Name")], ["Phone Number", text("Broker Phone")],
				["Email", text("Broker Email")], ["Email", text("Documents Email")],
			].filter(([, v]) => v.trim()),
			loadId: text("Load Number"),
			pickupAddress: text("Pickup Address"),
			dropoffAddress: text("Drop-off Address"),
		});
	}
	// Whether one number may reach the sheet: lib/driver-instructions.js's reference rules (a deny-list
	// number, a carrier identifier, an amount, a phone or an email is left out).
	const keepFor = (ctx) => (v) => di.driverReference(v, "other_reference", ctx) !== "";

	// The extract's clock, started before its 24-field read: what is left of EXTRACT_BUDGET_MS.
	function startBudget() {
		const started = clock();
		return { left: () => EXTRACT_BUDGET_MS - (clock() - started) };
	}

	// The extract route, switch on, once the 24 fields are read: the stop details' own call
	// (`read(timeoutMs)`), started only while MIN_STOP_DETAILS_MS of the budget is left and never waited
	// for past it. Never throws, "unavailable" included: the 24 fields are read and go on as read.
	// Answers { details (bounded, not yet masked) or null, outcome: "read" | "none" | "failed" | "skipped" }.
	async function readAfterFields({ read, budget }) {
		const left = budget && typeof budget.left === "function" ? budget.left() : EXTRACT_BUDGET_MS;
		if (!(left >= MIN_STOP_DETAILS_MS)) {
			log.warn("[ratecon-stop-details] too little time left to read the stop details; the 24 fields go on alone");
			return { details: null, outcome: "skipped" };
		}
		let timer = null;
		try {
			const call = Promise.resolve().then(() => read(Math.min(sd.GEMINI_CALL.timeoutMs, left)));
			call.catch(() => {});
			const deadline = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error("stop_details_budget")), left); });
			const details = sd.normalizeStopDetails(await Promise.race([call, deadline]));
			return details ? { details, outcome: "read" } : { details: null, outcome: "none" };
		} catch (err) {
			log.warn(`[ratecon-stop-details] the stop details couldn't be read (${errorKind(err)}); the 24 fields go on alone`);
			return { details: null, outcome: "failed" };
		} finally {
			clearTimeout(timer);
		}
	}

	// The review's warning for a reading that keeps no stop details: none on the rate con, or any other
	// outcome (failed, skipped, or read but not keepable; the log says which).
	function missedWarning(outcome) {
		return outcome === "none" ? MISSED_WARNINGS.none : MISSED_WARNINGS.failed;
	}

	// The extract route, switch on: the 24 fields as read, plus, only when the stop details were read, the
	// review's list fields (the numbers they add to today's cells, deny-checked) and the details for the
	// stash, every deny-list number and carrier-number shape withheld (maskForStorage()). Without details,
	// or when they can't be masked, the fields are exactly as read. Never throws.
	// Answers { fields, details, left, view(role) }; `left` counts the numbers left out.
	function fromReading(rawFields, rawDetails) {
		const fields = { ...(rawFields || {}) };
		const none = { fields, details: null, left: 0, view: () => null };
		try {
			const read = sd.normalizeStopDetails(rawDetails);
			if (!read) return none;
			const ctx = readingContext(fields);
			const details = sd.maskForStorage(read, ctx);
			if (!details) return none;
			const count = (d) => d.stops.reduce((n, s) => n + s.numbers.stop.length + s.numbers.appointment.length + s.numbers.reference.length, 0);
			const listed = sd.listFields(details, fields, keepFor(ctx));
			return {
				fields: { ...fields, ...listed.fields },
				details,
				left: listed.left + count(read) - count(details),
				view: (role) => (role === "Super Admin" ? sd.superAdminView(details) : sd.dispatcherView(details, ctx)),
			};
		} catch (e) {
			log.error(`[ratecon-stop-details] the stop details couldn't be kept (${errorKind(e)}); the 24 fields go on alone`);
			return none;
		}
	}

	// The create route: today's cells plus the review's added numbers, only while the switch is on and the
	// review's stop details were read (its fields carry the list fields); otherwise null, and the cells are
	// built exactly as before. { pickupInfo, dropoffInfo, left }.
	function sheetCells(fields) {
		if (!isOn() || !sd.hasListFields(fields)) return null;
		return sd.infoCells(fields, keepFor(readingContext(fields)));
	}

	// The reading's stop details between the review and the create, by the PDF's hash.
	const stash = brokerContact.createRateConStash();

	// After the Job Tracking append of every create. `active` (the all-numbers cells were written): the
	// held reading becomes this load's record, masked again before it is kept. Otherwise, or with nothing
	// to keep, any older record under this Load ID (a load deleted and created again) is cleared, so no
	// load shows another's details. Answers "kept", "none" (read, nothing to keep), "expired" (no reading
	// held: 30 minutes, or a restart) or "cleared".
	function recordCreate({ loadId, stashKey, fields, by, active }) {
		const key = normKey(loadId);
		if (!key) return "cleared";
		const held = active ? stash.get(stashKey) : null;
		const details = held && held.details ? sd.maskForStorage(held.details, readingContext(fields)) : null;
		if (!details) {
			db.prepare("DELETE FROM ratecon_stop_details WHERE load_key = ?").run(key);
			return !active ? "cleared" : held ? "none" : "expired";
		}
		db.prepare(`INSERT INTO ratecon_stop_details (load_key, load_id, details, amounts, source, created_at, created_by)
			VALUES (?, ?, ?, ?, 'ratecon-drop', ?, ?)
			ON CONFLICT(load_key) DO UPDATE SET load_id = excluded.load_id, details = excluded.details, amounts = excluded.amounts,
				source = excluded.source, created_at = excluded.created_at, created_by = excluded.created_by`)
			.run(key, String(loadId).trim().slice(0, 80), JSON.stringify(details), JSON.stringify(amountsOf(fields)),
				new Date(clock()).toISOString(), String(by || "").slice(0, 100));
		return "kept";
	}

	// A record for a load that has none, from a rate con read after the load was created (the emailed
	// rate cons' sweep, the re-read's Apply): masked again before it is kept, never over an existing
	// record. Answers true when it was added. Throws without the deny list, so nothing unmasked is kept.
	function addRecord({ loadId, details, amounts = [], source, by, at }) {
		const key = normKey(loadId);
		const masked = key ? sd.maskForStorage(details, di.buildContext({ denyList: denyList() })) : null;
		if (!masked) return false;
		const kept = (Array.isArray(amounts) ? amounts : []).filter((v) => typeof v === "string" && v.trim()).map((v) => v.slice(0, 40)).slice(0, 10);
		return db.prepare(`INSERT INTO ratecon_stop_details (load_key, load_id, details, amounts, source, created_at, created_by)
			VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(load_key) DO NOTHING`)
			.run(key, String(loadId).trim().slice(0, 80), JSON.stringify(masked), JSON.stringify(kept), String(source || "").slice(0, 40),
				String(at || new Date(clock()).toISOString()).slice(0, 40), String(by || "").slice(0, 100)).changes === 1;
	}

	// The keys of every load that has a record.
	function recordKeys() {
		return new Set(db.prepare("SELECT load_key FROM ratecon_stop_details").all().map((r) => r.load_key));
	}

	function record(loadId) {
		const key = normKey(loadId);
		if (!key) return null;
		const row = db.prepare("SELECT load_id, details, amounts, created_at FROM ratecon_stop_details WHERE load_key = ?").get(key);
		if (!row) return null;
		const details = sd.parseStored(row.details);
		if (!details) return null;
		let amounts = [];
		try {
			const a = JSON.parse(row.amounts);
			amounts = Array.isArray(a) ? a.filter((v) => typeof v === "string").slice(0, 10) : [];
		} catch { /* no amounts kept */ }
		return { details, amounts, createdAt: row.created_at || null };
	}

	// ------------------------------------------------------------ reading a load
	// The deny-pass context of a load on the sheet: the row's Payment and the record's amounts, the row's
	// broker contact, its Load ID and its addresses. Throws when Job Tracking can't be read.
	async function loadContext(loadId, rec) {
		const jt = await readJobTracking();
		const headers = Array.isArray(jt && jt.headers) ? jt.headers : [];
		const col = (re) => headers.find((h) => re.test(String(h == null ? "" : h))) || null;
		const idCol = col(/load.?id|job.?id/i);
		const key = normKey(loadId);
		let row = null;
		for (const r of (jt && jt.data) || []) if (idCol && normKey(r[idCol]) === key) row = r;
		const cell = (re) => {
			const c = col(re);
			return c && row ? String(row[c] == null ? "" : row[c]) : "";
		};
		return di.buildContext({
			denyList: denyList(),
			amounts: [...rec.amounts, cell(/^\s*(?:rate|amount|revenue|pay|payment|charge)\s*$/i)].filter(Boolean),
			contactEntries: row
				? headers.filter((h) => withheldRe.test(String(h == null ? "" : h))).map((h) => [h, String(row[h] == null ? "" : row[h])]).filter(([, v]) => v.trim())
				: [],
			loadId: row && idCol ? String(row[idCol]).trim() : String(loadId),
			pickupAddress: cell(/pickup.*addr|origin.*addr|shipper.*addr/i),
			dropoffAddress: cell(/drop.*addr|dest.*addr|receiver.*addr|delivery.*addr/i),
		});
	}

	const notFound = (res) => res.status(404).json({ error: "Not found" });
	const none = (res) => res.status(404).json({ error: "No stop details are kept for this load.", code: "STOP_DETAILS_NONE" });
	const unreadable = (res) => res.status(503).json({ error: "The load's details couldn't be read. Try again.", code: "STOP_DETAILS_UNVERIFIED", retryable: true });
	// Both routes read the path's Load ID only here, through loadIdFor() (a withheld load's key -> its ID).
	const routeLoadId = (req) => String(loadIdFor(req, req.params.loadId == null ? "" : String(req.params.loadId)) || "").slice(0, 80);

	async function staffHandler(req, res) {
		res.set("Cache-Control", "no-store");
		const loadId = routeLoadId(req);
		const rec = record(loadId);
		if (!rec) return none(res);
		if (req.session.user.role === "Super Admin") return res.json({ ...sd.superAdminView(rec.details), createdAt: rec.createdAt });
		let ctx;
		try {
			ctx = await loadContext(loadId, rec);
		} catch (e) {
			log.error(`[ratecon-stop-details] the load could not be read (${errorKind(e)})`);
			return unreadable(res);
		}
		if (!isOn()) return notFound(res);
		return res.json({ ...sd.dispatcherView(rec.details, ctx), createdAt: rec.createdAt });
	}

	// Every caller but a Super Admin reads only a load the sheet assigns to him now: 403 otherwise, a
	// retryable 503 when that can't be checked (loadBelongsToDriver() answers true, false or null).
	async function refusedAsNotOwner(req, res, loadId) {
		const user = req.session.user;
		if (user.role === "Super Admin") return false;
		const owned = typeof loadBelongsToDriver === "function" ? await loadBelongsToDriver(loadId, user.driverName) : null;
		if (owned === null) {
			if (typeof sentIfLoadOwnershipUnverified === "function" && sentIfLoadOwnershipUnverified(res, null)) return true;
			res.status(503).json({ error: "Couldn't verify this load right now. Try again.", code: "LOAD_OWNERSHIP_UNVERIFIED", retryable: true });
			return true;
		}
		if (owned !== true) {
			res.status(403).json({ error: "This load is not assigned to you" });
			return true;
		}
		return false;
	}

	async function driverHandler(req, res) {
		res.set("Cache-Control", "no-store");
		const loadId = routeLoadId(req);
		if (await refusedAsNotOwner(req, res, loadId)) return;
		const first = record(loadId);
		if (!first) return none(res);
		let ctx;
		try {
			ctx = await loadContext(loadId, first);
		} catch (e) {
			log.error(`[ratecon-stop-details] the load could not be read (${errorKind(e)})`);
			return unreadable(res);
		}
		// Asked again as the last await, so the answer follows a current assignment.
		if (await refusedAsNotOwner(req, res, loadId)) return;
		if (!isOn()) return notFound(res);
		const rec = record(loadId);
		if (!rec) return none(res);
		return res.json({ ...sd.driverView(rec.details, ctx), createdAt: rec.createdAt });
	}

	function route(handler) {
		return async (req, res) => {
			try {
				await handler(req, res);
			} catch (e) {
				if (res.headersSent) return;
				// A context without the deny list: the switch is not in effect after all.
				if (e && e.code === "DRIVER_INSTRUCTIONS_CONTEXT") return notFound(res);
				log.error(`[ratecon-stop-details] route failed (${errorKind(e)})`);
				res.status(500).json({ error: "The stop details couldn't be loaded." });
			}
		};
	}

	function mount(app, { requireRole, refuseCrossOrigin } = {}) {
		if (typeof requireRole !== "function") throw new Error("ratecon-stop-details: mount needs requireRole");
		if (typeof refuseCrossOrigin !== "function") throw new Error("ratecon-stop-details: mount needs refuseCrossOrigin");
		const superAdmin = requireRole("Super Admin");
		const actor = (req) => String((req.session && req.session.user && req.session.user.username) || "");
		const word = (on) => (on ? "on" : "off");
		const gate = (req, res, next) => (isOn() ? next() : notFound(res));

		app.get(SETTINGS_PATH, superAdmin, function rateconStopDetailsSwitchRead(req, res) {
			res.set("Cache-Control", "no-store");
			if (!readSettings(db)) return res.status(500).json({ error: "The setting could not be read.", code: "SETTINGS_READ_FAILED" });
			return res.json(settings());
		});

		// The switch: audited on each change, and open screens follow. It goes on only while the deny
		// list is loaded; off is always allowed.
		app.put(SETTINGS_PATH, superAdmin, refuseCrossOrigin, function rateconStopDetailsSwitchWrite(req, res) {
			res.set("Cache-Control", "no-store");
			const parsed = settingsPatch(req.body);
			if (parsed.error) return res.status(400).json({ error: parsed.error, code: "INVALID_SETTINGS" });
			try {
				const before = readSettings(db);
				if (!before) return res.status(500).json({ error: "The setting could not be read, so it was not changed.", code: "SETTINGS_READ_FAILED" });
				if (parsed.enabled && !denyLoaded()) {
					return res.status(409).json({
						error: "The carrier-number deny list isn't loaded on this server, so the stop details can't go on.",
						code: DENY_LIST_NOT_LOADED,
					});
				}
				if (before.enabled === parsed.enabled) return res.json({ ...settings(), changed: false });
				writeSettings(db, parsed.enabled, actor(req), clock());
				logAudit(req, AUDIT_ACTION, "app_settings", SETTINGS_KEY, `Rate-con stop details: ${word(before.enabled)} -> ${word(parsed.enabled)}`);
				// Saved and audited already: a socket that can't be told doesn't undo the change.
				try {
					notifyChange(NOTIFY_DOMAIN);
				} catch (e) {
					log.error(`[ratecon-stop-details] open screens could not be told (${errorKind(e)})`);
				}
				return res.json({ ...settings(), changed: true });
			} catch (e) {
				log.error(`[ratecon-stop-details] the switch could not be saved (${errorKind(e)})`);
				return res.status(500).json({ error: "The setting could not be saved.", code: "SETTINGS_WRITE_FAILED" });
			}
		});

		app.get(STAFF_ROUTE, gate, requireRole("Super Admin", "Dispatcher"), route(staffHandler));
		app.get(DRIVER_ROUTE, gate, requireRole("Super Admin", "Driver"), route(driverHandler));
	}

	return { isOn, denyLoaded, settings, startBudget, readAfterFields, missedWarning, fromReading, sheetCells, stash, recordCreate, addRecord, recordKeys, record, mount, LIST_FIELDS: sd.LIST_FIELDS };
}

module.exports = {
	EXTRACT_BUDGET_MS,
	MIN_STOP_DETAILS_MS,
	MISSED_WARNINGS,
	SETTINGS_KEY,
	SETTINGS_PATH,
	STAFF_ROUTE,
	DRIVER_ROUTE,
	NOTIFY_DOMAIN,
	AUDIT_ACTION,
	DENY_LIST_NOT_LOADED,
	SCHEMA_SQL,
	create,
	readSettings,
	settingsPatch,
	normKey,
};
