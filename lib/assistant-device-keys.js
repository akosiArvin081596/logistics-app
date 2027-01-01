"use strict";
// The phone keys that sign the assistant's money approvals (lib/assistant-money-guard.js). A key
// is P-256 (ES256), held in the phone's secure hardware; LogisX keeps only its public half. The
// assistant can add one only as pending, with a 6-digit pairing code; it becomes active only when
// its own named Super Admin, signed in on the web, types that code, the key's fingerprint as the
// phone itself shows it, and the password (lib/assistant-money-routes.js). Rows are never deleted:
// a key is voided, expired or revoked.

const crypto = require("crypto");

const TABLE = "assistant_device_keys";
const PENDING_MS = 10 * 60 * 1000;
const MAX_PENDING = 3;
const MAX_ACTIVE = 2;
const MAX_ATTEMPTS = 5;
const LABEL_MAX = 60;
// A P-256 SPKI DER is 91 bytes (124 base64 characters); anything much longer is not one.
const PUBLIC_KEY_MAX = 400;
const CODE_RE = /^\d{6}$/;

const iso = (ms) => new Date(ms).toISOString();

function ensureSchema(db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS ${TABLE} (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			user_id INTEGER NOT NULL,
			label TEXT NOT NULL,
			public_key TEXT NOT NULL,
			fingerprint TEXT NOT NULL,
			created_at TEXT NOT NULL,
			created_by TEXT NOT NULL DEFAULT '',
			code_salt TEXT NOT NULL DEFAULT '',
			code_hash TEXT NOT NULL DEFAULT '',
			pending_expires_at TEXT NOT NULL DEFAULT '',
			failed_attempts INTEGER NOT NULL DEFAULT 0,
			approved_at TEXT NOT NULL DEFAULT '',
			approved_by TEXT NOT NULL DEFAULT '',
			voided_at TEXT NOT NULL DEFAULT '',
			revoked_at TEXT NOT NULL DEFAULT '',
			revoked_by TEXT NOT NULL DEFAULT '',
			last_used_at TEXT NOT NULL DEFAULT ''
		)
	`);
	db.exec(`CREATE INDEX IF NOT EXISTS idx_${TABLE}_user ON ${TABLE}(user_id)`);
}

// A public key as the phone sends it (base64 SPKI DER) -> { der, b64, keyObject }, or null unless
// it is exactly an EC key on P-256. The stored form is the re-exported DER, so one key has one text.
function parsePublicKey(text) {
	if (typeof text !== "string" || !text || text.length > PUBLIC_KEY_MAX || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null;
	const raw = Buffer.from(text, "base64");
	if (raw.toString("base64") !== text) return null;
	let keyObject;
	try {
		keyObject = crypto.createPublicKey({ key: raw, format: "der", type: "spki" });
	} catch {
		return null;
	}
	const details = keyObject.asymmetricKeyDetails || {};
	if (keyObject.asymmetricKeyType !== "ec" || details.namedCurve !== "prime256v1") return null;
	const der = keyObject.export({ format: "der", type: "spki" });
	return { der, b64: der.toString("base64"), keyObject };
}

// What the screen and the audit trail name a key by: never the key itself.
const fingerprintOf = (der) => crypto.createHash("sha256").update(der).digest("hex").slice(0, 16);

// A label as typed: trimmed, 1 to LABEL_MAX letters, digits, spaces and . _ ' ( ) -.
function cleanLabel(v) {
	const s = typeof v === "string" ? v.trim() : "";
	return s && s.length <= LABEL_MAX && /^[\p{L}\p{N} ._'()-]+$/u.test(s) ? s : null;
}

const newCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, "0");
const hashCode = (salt, code) => crypto.createHash("sha256").update(`${salt}:${code}`, "utf8").digest("hex");

// Whether `code` is the row's pairing code, compared in constant time.
function codeMatches(row, code) {
	const valid = typeof code === "string" && CODE_RE.test(code);
	const want = Buffer.from(String(row.code_hash || ""), "hex");
	const have = Buffer.from(hashCode(String(row.code_salt || ""), valid ? code : ""), "hex");
	const same = want.length === have.length && want.length > 0 && crypto.timingSafeEqual(want, have);
	return valid && same;
}

// active, pending, expired (a pending key past its 10 minutes), voided or revoked.
function stateOf(row, nowMs) {
	if (row.revoked_at) return "revoked";
	if (row.approved_at) return "active";
	if (row.voided_at) return "voided";
	return Date.parse(row.pending_expires_at) > nowMs ? "pending" : "expired";
}

const rowById = (db, id) => (Number.isSafeInteger(id) && id > 0 ? db.prepare(`SELECT * FROM ${TABLE} WHERE id = ?`).get(id) || null : null);

const countIn = (db, userId, state, nowMs) => db.prepare(`SELECT * FROM ${TABLE} WHERE user_id = ? AND revoked_at = '' AND voided_at = ''`).all(userId)
	.filter((r) => stateOf(r, nowMs) === state).length;

// A new pending key for `userId`, with its pairing code. The code is in this answer only; the row
// keeps a salted hash of it. { ok, id, code, expiresAt, fingerprint, label } or { refusal }.
function createPending(db, { userId, label, publicKey, by, nowMs }) {
	const name = cleanLabel(label);
	if (!name) return { refusal: "DEVICE_KEY_LABEL_INVALID" };
	const key = parsePublicKey(publicKey);
	if (!key) return { refusal: "DEVICE_KEY_INVALID" };
	const fingerprint = fingerprintOf(key.der);
	return db.transaction(() => {
		const live = db.prepare(`SELECT * FROM ${TABLE} WHERE user_id = ? AND revoked_at = '' AND voided_at = ''`).all(userId)
			.filter((r) => ["pending", "active"].includes(stateOf(r, nowMs)));
		if (live.some((r) => r.fingerprint === fingerprint)) return { refusal: "DEVICE_KEY_EXISTS" };
		if (live.filter((r) => stateOf(r, nowMs) === "pending").length >= MAX_PENDING) return { refusal: "DEVICE_KEY_PENDING_LIMIT" };
		const code = newCode();
		const salt = crypto.randomBytes(16).toString("hex");
		const expiresAt = iso(nowMs + PENDING_MS);
		const id = Number(db.prepare(`INSERT INTO ${TABLE} (user_id, label, public_key, fingerprint, created_at, created_by, code_salt, code_hash, pending_expires_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(userId, name, key.b64, fingerprint, iso(nowMs), String(by || "").slice(0, 100), salt, hashCode(salt, code), expiresAt).lastInsertRowid);
		return { ok: true, id, code, expiresAt, fingerprint, label: name };
	})();
}

// The fingerprint the approver typed from the phone's own screen. The service relays the code, so
// only this ties the pending key to the key the phone holds.
function fingerprintMatches(row, text) {
	const typed = typeof text === "string" ? text.trim().toLowerCase() : "";
	return /^[0-9a-f]{16}$/.test(typed) && typed === row.fingerprint;
}

// The approve step, after the route has checked the password (an await): the row is read again
// here, in one transaction with its write. A wrong fingerprint, code or password counts; the fifth
// voids the key. { ok, row } or { refusal, voided? }.
function approvePending(db, { id, userId, code, fingerprint, passwordOk, by, nowMs }) {
	return db.transaction(() => {
		const row = rowById(db, id);
		if (!row) return { refusal: "DEVICE_KEY_NOT_FOUND" };
		if (row.user_id !== userId) return { refusal: "DEVICE_KEY_NOT_YOURS" };
		const state = stateOf(row, nowMs);
		if (state === "expired") return { refusal: "DEVICE_KEY_EXPIRED" };
		if (state !== "pending") return { refusal: "DEVICE_KEY_NOT_PENDING" };
		const fingerprintOk = fingerprintMatches(row, fingerprint);
		const codeOk = codeMatches(row, code);
		if (!(fingerprintOk && codeOk && passwordOk === true)) {
			const attempts = row.failed_attempts + 1;
			const voided = attempts >= MAX_ATTEMPTS;
			db.prepare(`UPDATE ${TABLE} SET failed_attempts = ?, voided_at = ? WHERE id = ?`).run(attempts, voided ? iso(nowMs) : "", id);
			const refusal = fingerprintOk ? "DEVICE_KEY_APPROVAL_REFUSED" : "DEVICE_KEY_FINGERPRINT_MISMATCH";
			return { refusal, voided, attemptsLeft: Math.max(0, MAX_ATTEMPTS - attempts), row };
		}
		if (countIn(db, userId, "active", nowMs) >= MAX_ACTIVE) return { refusal: "DEVICE_KEY_LIMIT" };
		db.prepare(`UPDATE ${TABLE} SET approved_at = ?, approved_by = ?, code_salt = '', code_hash = '' WHERE id = ?`).run(iso(nowMs), String(by || "").slice(0, 100), id);
		return { ok: true, row: rowById(db, id) };
	})();
}

// Revoke an active or pending key; true when this call changed it.
function revoke(db, id, by, nowMs) {
	return db.prepare(`UPDATE ${TABLE} SET revoked_at = ?, revoked_by = ?, code_salt = '', code_hash = '' WHERE id = ? AND revoked_at = '' AND voided_at = ''`)
		.run(iso(nowMs), String(by || "").slice(0, 100), id).changes === 1;
}

// The active key `keyId` of `userId`, with its KeyObject, or null (unknown, pending, expired,
// voided, revoked, another account's, or a stored key that no longer parses).
function activeKey(db, keyId, userId, nowMs) {
	if (!Number.isSafeInteger(keyId) || keyId <= 0 || !Number.isSafeInteger(userId)) return null;
	const row = rowById(db, keyId);
	if (!row || row.user_id !== userId || stateOf(row, nowMs) !== "active") return null;
	const key = parsePublicKey(row.public_key);
	return key ? { id: row.id, userId: row.user_id, label: row.label, fingerprint: row.fingerprint, keyObject: key.keyObject } : null;
}

function touch(db, id, nowMs) {
	db.prepare(`UPDATE ${TABLE} SET last_used_at = ? WHERE id = ?`).run(iso(nowMs), id);
}

// The keys as the Super Admin screen sees them: label, account, state and fingerprint, never the key.
// Every active and pending key is listed, so none loses its Revoke button; only the history (expired,
// voided, revoked) is capped at `limit`. A pending key's fingerprint is left out: the approver types
// it from the phone, and this screen must not offer one to copy.
function list(db, nowMs, limit = 100) {
	const live = `k.revoked_at = '' AND (k.approved_at <> '' OR (k.voided_at = '' AND k.pending_expires_at > ?))`;
	const head = `SELECT k.*, u.username FROM ${TABLE} k LEFT JOIN users u ON u.id = k.user_id`;
	const now = iso(nowMs);
	const rows = [
		...db.prepare(`${head} WHERE ${live} ORDER BY k.id DESC`).all(now),
		...db.prepare(`${head} WHERE NOT (${live}) ORDER BY k.id DESC LIMIT ?`).all(now, limit),
	].sort((a, b) => b.id - a.id);
	return rows.map((r) => ({
		id: r.id,
		label: r.label,
		userId: r.user_id,
		username: r.username || null,
		state: stateOf(r, nowMs),
		fingerprint: stateOf(r, nowMs) === "pending" ? null : r.fingerprint,
		createdAt: r.created_at || null,
		pendingExpiresAt: r.approved_at ? null : r.pending_expires_at || null,
		failedAttempts: r.failed_attempts,
		approvedAt: r.approved_at || null,
		approvedBy: r.approved_by || null,
		voidedAt: r.voided_at || null,
		revokedAt: r.revoked_at || null,
		revokedBy: r.revoked_by || null,
		lastUsedAt: r.last_used_at || null,
	}));
}

module.exports = {
	TABLE,
	PENDING_MS,
	MAX_PENDING,
	MAX_ACTIVE,
	MAX_ATTEMPTS,
	LABEL_MAX,
	ensureSchema,
	parsePublicKey,
	fingerprintOf,
	cleanLabel,
	codeMatches,
	fingerprintMatches,
	stateOf,
	rowById,
	createPending,
	approvePending,
	revoke,
	activeKey,
	touch,
	list,
};
