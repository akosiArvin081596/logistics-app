"use strict";
// The assistant's money actions (lib/assistant-allowlist.js, `money: true`) need a statement
// signed by a phone key (lib/assistant-device-keys.js) for that exact action, target and amount,
// minutes old and used once. assistantMoneyGuard sits on each money route after
// assistantBodyRule; a browser session passes untouched. It never changes an amount or a rule: the
// route's own checks (month locks, approved invoices, Personal weeks, factoring) still run after it.
// Its own switch, off by default, is independent of the assistant's (both must be on).

const crypto = require("crypto");
const deviceKeys = require("./assistant-device-keys");

const SETTINGS_KEY = "assistant.money_approvals.enabled";
const NONCE_TABLE = "assistant_used_nonces";
const STATEMENT_HEADER = "x-assistant-approval";
const SIGNATURE_HEADER = "x-assistant-signature";
// Header sizes are capped before anything is decoded.
const STATEMENT_MAX = 4096;
const SIGNATURE_MAX = 256;
const MAX_FUTURE_MS = 60 * 1000;
const MAX_LIFETIME_MS = 5 * 60 * 1000;
const NONCE_KEEP_MS = 24 * 60 * 60 * 1000;
const EVIDENCE_ACTION = "assistant_money_approval";
const REFUSAL_ACTION = "assistant_money_blocked";
const ENTITY = "assistant_approval";

const LOAD_TARGET = /^load:[^\u0000-\u001f\u007f]{1,100}$/;
// `extra`: the names an action's extra object holds, sorted.
const ACTIONS = Object.freeze({
	"invoice.approve": Object.freeze({ target: /^invoice:\d{1,12}$/, extra: Object.freeze(["payee", "week"]) }),
	"expense.personal": Object.freeze({ target: /^expense:\d{1,12}$/, extra: Object.freeze([]) }),
	"factoring.mark": Object.freeze({ target: LOAD_TARGET, extra: Object.freeze([]) }),
	"factoring.process": Object.freeze({ target: LOAD_TARGET, extra: Object.freeze([]) }),
});
const FIELDS = Object.freeze(["action", "amount_cents", "expires_at", "extra", "issued_at", "key_id", "nonce", "target", "v"]);
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const NONCE_RE = /^[A-Za-z0-9_-]{22}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const EXTRA_TEXT_MAX = 200;

const REFUSALS = Object.freeze({
	ASSISTANT_MONEY_OFF: { status: 403, error: "Money actions are off for the assistant." },
	APPROVAL_MALFORMED: { status: 400, error: "The signed approval is missing or not in its one exact form." },
	APPROVAL_KEY_INVALID: { status: 401, error: "The approval's phone key is not an active key of this account." },
	APPROVAL_SIGNATURE_INVALID: { status: 401, error: "The approval's signature does not verify." },
	APPROVAL_EXPIRED: { status: 401, error: "The approval is out of its time window; ask again." },
	APPROVAL_MISMATCH: { status: 403, error: "The approval is for another action or target." },
	APPROVAL_STALE: { status: 409, error: "The amount changed since it was approved; ask again." },
	APPROVAL_REPLAYED: { status: 409, error: "This approval was already used." },
	APPROVAL_CHECK_FAILED: { status: 500, error: "The approval could not be checked." },
});

const iso = (ms) => new Date(ms).toISOString();
const errorKind = (e) => (e && typeof e.name === "string" && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : "Error");
const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

function ensureSchema(db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS ${NONCE_TABLE} (
			nonce TEXT NOT NULL,
			key_id INTEGER NOT NULL,
			used_at TEXT NOT NULL,
			expires_at TEXT NOT NULL
		)
	`);
	db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_${NONCE_TABLE}_nonce ON ${NONCE_TABLE}(nonce)`);
	db.exec(`CREATE INDEX IF NOT EXISTS idx_${NONCE_TABLE}_expires ON ${NONCE_TABLE}(expires_at)`);
}

// ------------------------------------------------------------------ the switch

// Only a stored { enabled: true } is on; a missing or unreadable row is off.
function readSettings(db) {
	try {
		const row = db.prepare("SELECT value, updated_at, updated_by FROM app_settings WHERE key = ?").get(SETTINGS_KEY);
		const v = row ? JSON.parse(row.value) : null;
		return {
			enabled: Boolean(v && typeof v === "object" && v.enabled === true),
			updatedAt: (row && row.updated_at) || null,
			updatedBy: (row && row.updated_by) || null,
		};
	} catch {
		return null;
	}
}

function writeSettings(db, enabled, by, nowMs) {
	db.prepare(`INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
		.run(SETTINGS_KEY, JSON.stringify({ enabled: enabled === true }), iso(nowMs), String(by || "").slice(0, 100));
}

const isOn = (db) => {
	const s = readSettings(db);
	return Boolean(s && s.enabled);
};

// ------------------------------------------------------------------ the statement

// Sorted keys at every level, no spaces: the one byte form a statement may take.
function canonical(v) {
	if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
	if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
	return JSON.stringify(v);
}

// base64url with no padding, decoding to bytes that encode back to the same text, or null.
function strictB64url(text, max) {
	if (typeof text !== "string" || !text || text.length > max || !B64URL_RE.test(text)) return null;
	const bytes = Buffer.from(text, "base64url");
	return bytes.length && bytes.toString("base64url") === text ? bytes : null;
}

function validStatement(s) {
	if (!isPlainObject(s)) return false;
	const keys = Object.keys(s).sort();
	if (keys.length !== FIELDS.length || keys.some((k, i) => k !== FIELDS[i])) return false;
	const spec = ACTIONS[s.action];
	if (s.v !== 1 || typeof s.action !== "string" || !spec) return false;
	if (typeof s.target !== "string" || !spec.target.test(s.target)) return false;
	if (!Number.isSafeInteger(s.amount_cents) || s.amount_cents < 0) return false;
	if (!isPlainObject(s.extra)) return false;
	const extraKeys = Object.keys(s.extra).sort();
	if (extraKeys.length !== spec.extra.length || extraKeys.some((k, i) => k !== spec.extra[i])) return false;
	if (extraKeys.some((k) => typeof s.extra[k] !== "string" || s.extra[k].length > EXTRA_TEXT_MAX)) return false;
	const nonce = typeof s.nonce === "string" && NONCE_RE.test(s.nonce) ? strictB64url(s.nonce, 22) : null;
	if (!nonce || nonce.length !== 16) return false;
	for (const k of ["issued_at", "expires_at"]) if (!realTime(s[k])) return false;
	return Number.isSafeInteger(s.key_id) && s.key_id > 0;
}

// An ISO time that names a real instant: Date.parse rolls a day the calendar lacks (Feb 31) into
// the next month, so the text must come back unchanged from toISOString() (".000" may be left off).
function realTime(text) {
	if (typeof text !== "string" || !ISO_RE.test(text)) return false;
	const ms = Date.parse(text);
	if (!Number.isFinite(ms)) return false;
	const back = new Date(ms).toISOString();
	return back === text || back === text.replace(/Z$/, ".000Z");
}

// The two headers -> { ok, statement, bytes, signature, statementText, signatureText }, or
// { ok: false }. The decoded statement must already be canonical, byte for byte.
function parseApproval(statementText, signatureText) {
	if (typeof statementText !== "string" || typeof signatureText !== "string") return { ok: false };
	if (statementText.length > STATEMENT_MAX || signatureText.length > SIGNATURE_MAX) return { ok: false };
	const bytes = strictB64url(statementText, STATEMENT_MAX);
	const signature = strictB64url(signatureText, SIGNATURE_MAX);
	if (!bytes || !signature) return { ok: false };
	let statement;
	try {
		statement = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch {
		return { ok: false };
	}
	if (!validStatement(statement)) return { ok: false };
	if (!Buffer.from(canonical(statement), "utf8").equals(bytes)) return { ok: false };
	return { ok: true, statement, bytes, signature, statementText, signatureText };
}

// ECDSA P-256 over SHA-256, DER-encoded; any throw is a bad signature.
function verifySignature(keyObject, bytes, signature) {
	try {
		return crypto.verify("sha256", bytes, { key: keyObject, dsaEncoding: "der" }, signature) === true;
	} catch {
		return false;
	}
}

// issued at most 60 s ahead, not yet expired, and alive for at most 5 minutes.
function timeOk(statement, nowMs) {
	const issued = Date.parse(statement.issued_at);
	const expires = Date.parse(statement.expires_at);
	return issued <= nowMs + MAX_FUTURE_MS && expires > nowMs && expires > issued && expires - issued <= MAX_LIFETIME_MS;
}

const dollars = (cents) => `$${(cents / 100).toFixed(2)}`;

// ------------------------------------------------------------------ the guard

function create(deps = {}) {
	const { db, logAudit, logAuditRefusal, log = console, clock = () => Date.now(), keys = deviceKeys } = deps;
	if (!db) throw new Error("assistant-money-guard: create needs db");
	if (typeof logAudit !== "function" || typeof logAuditRefusal !== "function") throw new Error("assistant-money-guard: create needs logAudit and logAuditRefusal");
	const maxAuditId = () => Number((db.prepare("SELECT MAX(id) AS n FROM audit_trail").get() || {}).n) || 0;

	// A refusal: nothing written but its audit row, under assistant_money_blocked with its code.
	// `own`: a route's refusal ({ status, code, error, extra }) in place of one of the guard's.
	function refuse(req, res, code, target, own = null) {
		try {
			logAuditRefusal(req, REFUSAL_ACTION, ENTITY, String(target || ""), `${code}: ${req.method} ${String(req.path || "").slice(0, 200)}`, code);
		} catch (e) {
			log.error(`[assistant] a money refusal could not be recorded (${errorKind(e)})`);
		}
		const r = own || REFUSALS[code];
		res.set("Cache-Control", "no-store");
		return res.status(r.status).json({ error: r.error, code, ...((own && own.extra) || {}) });
	}

	// `action`: the route's one action. `targetOf(req)`: the target the URL or body names, or "" when
	// the request asks for anything but that action (so it is refused as a mismatch). `figure(req)`: what LogisX computes now, read the way the route reads it:
	// { cents, extra } or null (gone, or not in the state the action needs); it may be a promise.
	// It may instead return { refuse: { status, code, error, extra } }: a refusal of the route's own
	// that the assistant meets before its nonce is spent.
	function route({ action, targetOf, figure }) {
		if (!ACTIONS[action]) throw new Error(`assistant-money-guard: unknown action ${action}`);
		if (typeof targetOf !== "function" || typeof figure !== "function") throw new Error("assistant-money-guard: route needs targetOf and figure");

		return function assistantMoneyGuard(req, res, next) {
			const a = req.assistant;
			if (!a) return next();
			const fail = (e) => {
				log.error(`[assistant] a money approval could not be checked (${errorKind(e)})`);
				if (!res.headersSent) refuse(req, res, "APPROVAL_CHECK_FAILED", "");
			};
			try {
				const user = (req.session && req.session.user) || {};
				if (!isOn(db)) return refuse(req, res, "ASSISTANT_MONEY_OFF", "");
				const parsed = parseApproval(req.headers[STATEMENT_HEADER], req.headers[SIGNATURE_HEADER]);
				if (!parsed.ok) return refuse(req, res, "APPROVAL_MALFORMED", "");
				const st = parsed.statement;
				const key = keys.activeKey(db, st.key_id, Number(user.id), clock());
				if (!key) return refuse(req, res, "APPROVAL_KEY_INVALID", st.target);
				if (!verifySignature(key.keyObject, parsed.bytes, parsed.signature)) return refuse(req, res, "APPROVAL_SIGNATURE_INVALID", st.target);
				if (!timeOk(st, clock())) return refuse(req, res, "APPROVAL_EXPIRED", st.target);
				const target = String(targetOf(req) || "");
				if (st.action !== action || !target || st.target !== target) return refuse(req, res, "APPROVAL_MISMATCH", st.target);

				const settle = (fig) => {
					try {
						// After an await, the switch and the key are read again.
						if (!isOn(db)) return refuse(req, res, "ASSISTANT_MONEY_OFF", st.target);
						if (!keys.activeKey(db, st.key_id, Number(user.id), clock())) return refuse(req, res, "APPROVAL_KEY_INVALID", st.target);
						if (fig && fig.refuse) return refuse(req, res, String(fig.refuse.code), st.target, fig.refuse);
						if (!fig || fig.cents !== st.amount_cents || canonical(fig.extra || {}) !== canonical(st.extra)) return refuse(req, res, "APPROVAL_STALE", st.target);
						return burn(req, res, next, { st, parsed, key, action });
					} catch (e) {
						return fail(e);
					}
				};
				const f = figure(req);
				// A figure read without an await leaves no window before the route's own read.
				if (f && typeof f.then === "function") return f.then(settle, fail);
				return settle(f);
			} catch (e) {
				return fail(e);
			}
		};
	}

	// The nonce is burned and the evidence row written in one transaction, after every other check
	// and before the route runs: a route that then refuses leaves it burned (fails closed).
	function burn(req, res, next, { st, parsed, key, action }) {
		const nowMs = clock();
		const a = req.assistant;
		a.keyId = key.id;
		try {
			db.transaction(() => {
				db.prepare(`DELETE FROM ${NONCE_TABLE} WHERE expires_at < ?`).run(iso(nowMs - NONCE_KEEP_MS));
				db.prepare(`INSERT INTO ${NONCE_TABLE} (nonce, key_id, used_at, expires_at) VALUES (?, ?, ?, ?)`).run(st.nonce, key.id, iso(nowMs), iso(Date.parse(st.expires_at)));
				const before = maxAuditId();
				logAudit(req, EVIDENCE_ACTION, ENTITY, st.target,
					`Accepted the signed statement for ${action} ${st.target}, ${dollars(st.amount_cents)}, phone key #${key.id} (${key.fingerprint}); `
					+ `the route's own row records what happened. statement=${parsed.statementText} signature=${parsed.signatureText}`);
				if (maxAuditId() <= before) throw Object.assign(new Error("evidence row not written"), { name: "EvidenceError" });
				keys.touch(db, key.id, nowMs);
			})();
		} catch (e) {
			if (e && e.code === "SQLITE_CONSTRAINT_UNIQUE") return refuse(req, res, "APPROVAL_REPLAYED", st.target);
			log.error(`[assistant] a money approval could not be recorded (${errorKind(e)})`);
			return refuse(req, res, "APPROVAL_CHECK_FAILED", st.target);
		}
		// For the route's re-check before its write, where the figure can change after this read.
		req.assistantMoney = Object.freeze({
			action,
			target: st.target,
			expectedCents: st.amount_cents,
			keyId: key.id,
			stale: (r) => refuse(req, r, "APPROVAL_STALE", st.target),
		});
		return next();
	}

	return { route, isOn: () => isOn(db) };
}

module.exports = {
	SETTINGS_KEY,
	NONCE_TABLE,
	STATEMENT_HEADER,
	SIGNATURE_HEADER,
	STATEMENT_MAX,
	SIGNATURE_MAX,
	MAX_FUTURE_MS,
	MAX_LIFETIME_MS,
	NONCE_KEEP_MS,
	EVIDENCE_ACTION,
	REFUSAL_ACTION,
	ENTITY,
	ACTIONS,
	FIELDS,
	REFUSALS,
	ensureSchema,
	readSettings,
	writeSettings,
	isOn,
	canonical,
	parseApproval,
	verifySignature,
	timeOk,
	create,
};
