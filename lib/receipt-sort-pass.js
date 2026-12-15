"use strict";
// AI receipt sorting, the pass (plan §3, §6): every intervalMin, each Pending receipt filed since
// the switch first left Off is read once by the AI reader, judged by the sort rules and recorded
// as one receipt_sorts row. Suggest writes nothing else: no status, no Personal line, no audit
// row. The rules, the reader, the table and the On writes come in as deps, so this module
// requires neither lib/receipt-sort-rules.js nor lib/receipt-sort-read.js.

const { RULES_VERSION, VERDICTS, REASONS, DEFAULT_SETTINGS } = require("./receipt-sort-contract");
const sortSwitch = require("./receipt-sort-switch");
const { personDecidedIds } = require("./receipt-auto-approve-pass");
const appTime = require("./app-time");

const PASS_NAME = "receipt-sort";
const PATH = "/api/admin/receipt-sort";
// After the fuel pass's first run (7 min), so the two never read Gemini together at boot.
const FIRST_PASS_DELAY_MS = 11 * 60 * 1000;
const PASS_DEADLINE_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const LIST_LIMIT = { fallback: 100, hi: 500 };
const DECIDE_ACTIONS = Object.freeze(["confirm", "approve", "personal", "reject"]);
const NEEDS = ["judge", "readReceiptLines", "ensureSortSchema", "receiptUri", "expenseRowPeriodLocked", "expensePostedPeriod",
	"monthDue", "personalLiveIds", "normalizeDriverName", "logAudit", "notifyChange"];

const str = (v) => (v == null ? "" : String(v)).trim();
const idOf = (v) => {
	const n = Number(v);
	return Number.isInteger(n) && n > 0 ? n : null;
};
// SQLite's CURRENT_TIMESTAMP has no zone and is UTC.
const STAMP_RE = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?)(Z|[+-]\d{2}:\d{2})?$/;
const stampMs = (v) => {
	const m = STAMP_RE.exec(str(v));
	return m ? Date.parse(`${m[1]}T${m[2]}${m[3] || "Z"}`) : NaN;
};
function parseJson(text, fallback) {
	try {
		const v = JSON.parse(text);
		return v == null ? fallback : v;
	} catch {
		return fallback;
	}
}
const errKind = (e) => String((e && (e.code || e.kind)) || "ERROR").slice(0, 40);

// What the rules returned, or null when it breaks the contract.
function checkVerdict(v, receiptCents) {
	if (!v || typeof v !== "object" || !VERDICTS.includes(v.verdict)) return null;
	const cents = v.personalCents;
	if (!Number.isInteger(cents) || cents < 0 || cents > Math.max(0, receiptCents)) return null;
	if (!Array.isArray(v.reasons) || v.reasons.length > 20 || !v.reasons.every((r) => REASONS.includes(r))) return null;
	if (v.verdict === "look" ? !v.reasons.length : (v.verdict === "approve") !== (cents === 0)) return null;
	return { verdict: v.verdict, personalCents: v.verdict === "look" ? 0 : cents, reasons: [...v.reasons] };
}

function startLine(s) {
	if (!s) return `[${PASS_NAME}] the switch could not be read: no pass runs until it can`;
	if (s.mode === "off") return `[${PASS_NAME}] off`;
	return `[${PASS_NAME}] ${s.mode === "on" ? "on (sorting as suggest until On is built)" : "suggest"}, every ${s.intervalMin} min; `
		+ `reads ${s.readsPerPass} a pass, ${s.readsPerDay} a day; backlog ${s.backlogDays} days`;
}

function create(deps = {}) {
	const { db, judge, readReceiptLines, apply } = deps;
	if (!db) throw new Error("receipt-sort-pass: create needs db");
	for (const k of NEEDS) if (typeof deps[k] !== "function") throw new Error(`receipt-sort-pass: create needs ${k}`);
	const clock = deps.clock || (() => new Date());
	const log = deps.log || console;
	const appDay = deps.appDay || ((d) => appTime.businessDayOf(d));
	deps.ensureSortSchema(db);
	const sw = sortSwitch.create({ db, logAudit: deps.logAudit, notifyChange: deps.notifyChange, onBuilt: typeof apply === "function", log, clock });
	const health = { lastPassAt: "", lastSkip: "", lastError: "", last: null };
	let running = false;

	const tableExists = (name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
	const tell = () => {
		try {
			deps.notifyChange(sortSwitch.NOTIFY_DOMAIN);
		} catch (e) {
			log.error(`[${PASS_NAME}] open screens could not be told (${errKind(e)})`);
		}
	};

	// A closed month, or one due for close, is never judged.
	function monthsOpen(row) {
		if (deps.expenseRowPeriodLocked(row)) return false;
		return !deps.monthDue(deps.expensePostedPeriod(row)) && !deps.monthDue(str(row.date).slice(0, 7));
	}

	// Owner-operators are skipped, as lib/receipt-auto-approve-pass.js decides it: a table that
	// can't be read skips every receipt, a name matching two accounts is skipped, no table finds none.
	function ownerOperatorTest() {
		if (!tableExists("owner_operators")) return () => false;
		let ooUsers;
		let accounts;
		try {
			ooUsers = new Set(db.prepare("SELECT user_id FROM owner_operators").all().map((r) => Number(r.user_id)));
			accounts = db.prepare("SELECT id, driver_name FROM users").all();
		} catch {
			return () => true;
		}
		return (driver) => {
			const key = deps.normalizeDriverName(driver);
			if (!key) return false;
			const hits = accounts.filter((a) => deps.normalizeDriverName(a.driver_name) === key);
			return hits.length > 1 || (hits.length === 1 && ooUsers.has(Number(hits[0].id)));
		};
	}

	// Reads spent today: rows of the last two days whose read was attempted, on the app's day.
	function readsToday(day) {
		const since = new Date(clock().getTime() - 2 * DAY_MS).toISOString();
		return db.prepare("SELECT created_at, read_json FROM receipt_sorts WHERE created_at >= ?").all(since)
			.filter((r) => parseJson(r.read_json, null) && appDay(new Date(stampMs(r.created_at))) === day).length;
	}

	// A Pending receipt nobody has set, filed after the switch first left Off or within the last
	// backlogDays (a backlog pick), both months open, not an owner-operator's, no live Personal
	// line, not yet sorted under this rules version. Newest first, so the day's cap reaches them first.
	function candidates(s, facts, nowMs) {
		const baselineMs = Date.parse(s.leftOffAt || "");
		if (!Number.isFinite(baselineMs)) return [];
		const fromMs = Math.min(baselineMs, nowMs - s.backlogDays * DAY_MS);
		const rows = db.prepare(`SELECT e.id, e.type, e.status, COALESCE(e.status_by_role, '') AS status_by_role, e.amount, e.gallons,
			e.date, e.driver, e.truck_unit, e.owner_id, e.vendor, e.created_at, e.posted_period, e.photo_data
			FROM expenses e
			WHERE e.status = 'Pending' AND COALESCE(e.status_by_role, '') = ''
			AND NOT EXISTS (SELECT 1 FROM receipt_sorts s WHERE s.expense_id = e.id AND s.rules_version = ?)`).all(RULES_VERSION)
			.map((c) => ({ ...c, createdMs: stampMs(c.created_at) }));
		const kept = rows.filter((c) => (c.createdMs > baselineMs || (s.backlogDays > 0 && c.createdMs >= fromMs))
			&& !facts.personDecided.has(c.id) && monthsOpen(c) && !facts.isOwnerOperator(c.driver));
		const personal = deps.personalLiveIds(kept.map((c) => c.id));
		return kept.filter((c) => !personal.has(c.id))
			.map((c) => ({ ...c, backlog: !(c.createdMs > baselineMs) }))
			.sort((a, b) => b.createdMs - a.createdMs || b.id - a.id);
	}

	// The fuel pass's verdict for this receipt, when that pass has judged it.
	function fuelVerdict(id, facts) {
		if (!facts.fuelReviews) return null;
		const r = db.prepare("SELECT verdict FROM receipt_auto_reviews WHERE expense_id = ?").get(id);
		return r ? r.verdict : null;
	}

	// The truck's (else the driver's) fuel gallons that day, Rejected receipts left out.
	function dieselGallonsThatDay(c) {
		const byTruck = str(c.truck_unit) !== "";
		const r = db.prepare(`SELECT COALESCE(SUM(gallons), 0) AS g FROM expenses WHERE type = 'Fuel' AND date = ?
			AND COALESCE(status, '') <> 'Rejected' AND ${byTruck ? "truck_unit = ?" : "driver = ?"}`)
			.get(str(c.date), byTruck ? c.truck_unit : c.driver);
		return Number(r && r.g) || 0;
	}

	function judgeOne(c, read, s, facts) {
		const receiptCents = Math.round(Number(c.amount) * 100);
		const receipt = Object.freeze({ id: c.id, type: c.type, amountCents: receiptCents, amount: c.amount, date: c.date,
			driver: c.driver, truckUnit: c.truck_unit || "", vendor: c.vendor || "", gallons: c.gallons });
		const settings = Object.freeze({ capsCents: Object.freeze({ ...s.capsCents }), defSharePct: s.defSharePct });
		let out = null;
		try {
			out = checkVerdict(judge({ read, receipt, fuelVerdict: fuelVerdict(c.id, facts), dieselGallonsThatDay: dieselGallonsThatDay(c), settings }), receiptCents);
		} catch (e) {
			log.error(`[${PASS_NAME}] the rules failed on expense ${c.id}: ${errKind(e)}`);
		}
		// A verdict the rules couldn't give is one D looks at.
		return out || { verdict: "look", personalCents: 0, reasons: ["UNREAD"] };
	}

	// One row, its conditions re-read after the last await: a person or a lock since wins.
	function record(c, read, v, nowIso) {
		return db.transaction(() => {
			const row = db.prepare(`SELECT id, status, COALESCE(status_by_role, '') AS status_by_role, date, posted_period, created_at
				FROM expenses WHERE id = ?`).get(c.id);
			if (!row || row.status !== "Pending" || row.status_by_role !== "" || !monthsOpen(row)) return 0;
			if (personDecidedIds(db, c.id).has(c.id) || deps.personalLiveIds([c.id]).has(c.id)) return 0;
			return db.prepare(`INSERT OR IGNORE INTO receipt_sorts (expense_id, mode, rules_version, read_json, verdict, personal_cents, reasons, created_at)
				VALUES (?, 'suggest', ?, ?, ?, ?, ?, ?)`)
				.run(c.id, RULES_VERSION, JSON.stringify(read), v.verdict, v.personalCents, JSON.stringify(v.reasons), nowIso).changes;
		})();
	}

	async function sortAll(s) {
		const startMs = clock().getTime();
		const day = appDay(new Date(startMs));
		const facts = { personDecided: personDecidedIds(db), isOwnerOperator: ownerOperatorTest(), fuelReviews: tableExists("receipt_auto_reviews") };
		const list = candidates(s, facts, startMs);
		const counts = { candidates: list.length, sorted: 0, approve: 0, personal: 0, approve_personal: 0, look: 0,
			reads: 0, failedReads: 0, deferred: 0, waiting: 0, noPhoto: 0, notRecorded: 0, backlogSorted: 0 };
		// Each pick and whether it came from the backlog (filed before the switch first left Off):
		// On's writes (PR 5) apply only to receipts filed after On first went on.
		const picks = [];
		const pick = (c, outcome) => picks.push({ expenseId: c.id, backlog: c.backlog, outcome });
		let today = readsToday(day);
		let thisPass = 0;
		let down = "";
		for (const c of list) {
			const du = deps.receiptUri(c.photo_data);
			let read = null;
			if (du && !du.error && du.uri) {
				if (down || thisPass >= s.readsPerPass || today >= s.readsPerDay || clock().getTime() - startMs > PASS_DEADLINE_MS) {
					counts.deferred++;
					pick(c, "deferred");
					continue;
				}
				thisPass++;
				today++;
				counts.reads++;
				try {
					read = await readReceiptLines(du.uri);
				} catch (e) {
					log.error(`[${PASS_NAME}] read failed for expense ${c.id}: ${errKind(e)}`);
					read = null;
				}
				if (!read || typeof read !== "object" || read.ok !== true) {
					// An outage or no key: wait for a later pass, writing nothing for this receipt.
					if (read && (read.error === "unavailable" || read.error === "no_key")) {
						down = read.error;
						counts.waiting++;
						pick(c, "waiting");
						continue;
					}
					counts.failedReads++;
					read = { ok: false, error: "failed" };
				}
			} else {
				counts.noPhoto++;
			}
			const v = judgeOne(c, read, s, facts);
			if (record(c, read, v, clock().toISOString())) {
				counts.sorted++;
				counts[v.verdict]++;
				if (c.backlog) counts.backlogSorted++;
				pick(c, "sorted");
			} else {
				counts.notRecorded++;
				pick(c, "not_recorded");
			}
		}
		if (down) {
			health.lastSkip = `reader_${down}`;
			log.error(`[${PASS_NAME}] the reader is ${down === "no_key" ? "without a key" : "unavailable"}; waiting for a later pass`);
		}
		if (counts.sorted) tell();
		return { ...counts, picks };
	}

	// One pass. Off reads nothing and writes nothing. On's writes come with PR 5: until the
	// wiring passes `apply`, any mode but Off sorts as Suggest.
	async function run() {
		if (running) return { skipped: "running" };
		const s = sw.settings();
		if (!s) {
			health.lastSkip = "settings_unreadable";
			return { skipped: "settings_unreadable" };
		}
		if (s.mode === "off") return { skipped: "off" };
		if (deps.closeRunning && deps.closeRunning()) {
			health.lastSkip = "close_running";
			return { skipped: "close_running" };
		}
		running = true;
		try {
			const counts = await sortAll(s);
			health.lastPassAt = clock().toISOString();
			health.lastError = "";
			health.last = counts;
			return counts;
		} catch (e) {
			health.lastError = errKind(e);
			throw e;
		} finally {
			running = false;
		}
	}

	function status() {
		const s = sw.settings();
		if (!s) return null;
		const counts = { sorted: 0, open: 0, decided: 0, approve: 0, personal: 0, approve_personal: 0, look: 0 };
		for (const r of db.prepare(`SELECT verdict, COALESCE(decided_at, '') <> '' AS decided, COUNT(*) AS n
			FROM receipt_sorts GROUP BY verdict, decided`).all()) {
			counts.sorted += r.n;
			counts[r.decided ? "decided" : "open"] += r.n;
			if (r.verdict in counts) counts[r.verdict] += r.n;
		}
		return { ...s, onBuilt: sw.onBuilt, rulesVersion: RULES_VERSION, counts, readsToday: readsToday(appDay(clock())),
			lastPassAt: health.lastPassAt, lastSkip: health.lastSkip, lastError: health.lastError };
	}

	// The queue: open (not yet decided) by default, newest receipt first, with the read and the receipt's
	// own fields. No photo: the screen loads it through the existing guarded receipt route.
	function list(query = {}) {
		const which = ["open", "decided", "all"].includes(query.status) ? query.status : "open";
		const n = /^\d{1,4}$/.test(str(query.limit)) ? Math.min(LIST_LIMIT.hi, Math.max(1, Number(query.limit))) : LIST_LIMIT.fallback;
		const rows = db.prepare(`SELECT s.id, s.expense_id, s.mode, s.rules_version, s.read_json, s.verdict, s.personal_cents, s.reasons,
			s.created_at, COALESCE(s.decided_by, '') AS decided_by, COALESCE(s.decided_at, '') AS decided_at,
			e.id AS e_id, e.driver, e.date, e.amount, e.type, e.vendor, e.status, e.truck_unit
			FROM receipt_sorts s LEFT JOIN expenses e ON e.id = s.expense_id
			WHERE ? = 'all' OR (? = 'open') = (COALESCE(s.decided_at, '') = '')
			ORDER BY COALESCE(e.created_at, '') DESC, s.id DESC LIMIT ?`).all(which, which, n);
		return {
			mode: (sw.settings() || { mode: "off" }).mode,
			status: which,
			rows: rows.map((r) => ({
				id: r.id, expenseId: r.expense_id, mode: r.mode, rulesVersion: r.rules_version,
				verdict: r.verdict, personalCents: r.personal_cents, reasons: parseJson(r.reasons, []), read: parseJson(r.read_json, null),
				createdAt: r.created_at, decidedBy: r.decided_by || null, decidedAt: r.decided_at || null,
				expense: r.e_id == null ? null : { driver: r.driver || "", date: r.date || "", amountCents: Math.round(Number(r.amount) * 100),
					type: r.type || "", vendor: r.vendor || "", status: r.status || "", truckUnit: r.truck_unit || "" },
			})),
		};
	}

	// D's Confirm (or his own call) is done through today's routes; this marks the row decided.
	function decide(idParam, body, req) {
		const id = idOf(idParam);
		if (!id) return { status: 400, body: { error: "No such sort row.", code: "INVALID_ID" } };
		if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 || !DECIDE_ACTIONS.includes(body.action)) {
			return { status: 400, body: { error: `Send { action } as one of ${DECIDE_ACTIONS.join(", ")}.`, code: "INVALID_DECISION" } };
		}
		const user = (req.session && req.session.user) || {};
		const by = str(user.username).slice(0, 100) || "unknown";
		const nowIso = clock().toISOString();
		const out = db.transaction(() => {
			const row = db.prepare("SELECT id, expense_id, verdict, COALESCE(decided_at, '') AS decided_at FROM receipt_sorts WHERE id = ?").get(id);
			if (!row) return { status: 404, body: { error: "No such sort row.", code: "SORT_NOT_FOUND" } };
			const n = db.prepare("UPDATE receipt_sorts SET decided_by = ?, decided_at = ? WHERE id = ? AND COALESCE(decided_at, '') = ''").run(by, nowIso, id).changes;
			if (!n) return { status: 409, body: { error: "This receipt's sort was already decided.", code: "ALREADY_DECIDED" } };
			deps.logAudit(req, "receipt_sort_decided", "expense", row.expense_id, `AI sort #${id} (${row.verdict}, ${RULES_VERSION}) decided: ${body.action}`);
			return { status: 200, body: { id, expenseId: row.expense_id, action: body.action, decidedBy: by, decidedAt: nowIso } };
		})();
		if (out.status === 200) tell();
		return out;
	}

	// Four Super Admin routes; the writes also need refuseCrossOrigin (X-Requested-With, same origin).
	function mount(app, { requireRole, refuseCrossOrigin } = {}) {
		if (typeof requireRole !== "function") throw new Error("receipt-sort-pass: mount needs requireRole");
		if (typeof refuseCrossOrigin !== "function") throw new Error("receipt-sort-pass: mount needs refuseCrossOrigin");
		const superAdmin = requireRole("Super Admin");
		const send = (res, out) => res.status(out.status).json(out.body);
		const guarded = (what, fn) => (req, res) => {
			res.set("Cache-Control", "no-store");
			try {
				fn(req, res);
			} catch (e) {
				log.error(`[${PASS_NAME}] ${what} failed: ${errKind(e)}`);
				res.status(500).json({ error: `The ${what} failed.`, code: "RECEIPT_SORT_FAILED" });
			}
		};
		app.get(PATH, superAdmin, guarded("switch read", (req, res) => {
			const s = status();
			return s ? res.json(s) : res.status(500).json({ error: "The setting could not be read.", code: "SETTINGS_READ_FAILED" });
		}));
		app.put(PATH, superAdmin, refuseCrossOrigin, guarded("switch change", (req, res) => send(res, sw.update(req.body, req))));
		app.get(`${PATH}/list`, superAdmin, guarded("list read", (req, res) => res.json(list(req.query || {}))));
		app.put(`${PATH}/:id/decided`, superAdmin, refuseCrossOrigin, guarded("decision", (req, res) => send(res, decide(req.params.id, req.body, req))));
	}

	// The timer: first after a delay, then every intervalMin as the switch says at the time.
	function start({ setTimeout: st = setTimeout } = {}) {
		const next = () => {
			const s = sw.settings();
			st(tick, (s ? s.intervalMin : DEFAULT_SETTINGS.intervalMin) * 60 * 1000);
		};
		function tick() {
			run().catch((e) => log.error(`[${PASS_NAME}] pass failed: ${errKind(e)}`)).finally(next);
		}
		st(tick, FIRST_PASS_DELAY_MS);
	}

	return { run, status, list, decide, mount, start, health, settings: sw.settings, update: sw.update };
}

module.exports = { PASS_NAME, PATH, FIRST_PASS_DELAY_MS, PASS_DEADLINE_MS, DECIDE_ACTIONS, create, startLine, checkVerdict };
