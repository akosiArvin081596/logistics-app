"use strict";
// The assistant: a bearer token that acts as one named Super Admin, on the routes in
// lib/assistant-allowlist.js only. assistantAuth() runs before sessionMiddleware; a request it
// passes carries a per-request plain req.session = { user }, so express-session skips it (no
// session row, no cookie) and every route's own guards run as they do for that account.
// Off until a Super Admin turns the switch on (lib/assistant-routes.js); off, it changes nothing.

const crypto = require("crypto");
const allowlist = require("./assistant-allowlist");
const signIn = require("./sign-in");
const accountDisable = require("./account-disable");
const moneyGuard = require("./assistant-money-guard");

const TABLE = "service_tokens";
const SETTINGS_KEY = "assistant.enabled";
// express-session's default cookie name; server.js sets no other.
const SESSION_COOKIE = "connect.sid";
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const BEARER_RE = /^Bearer ([A-Za-z0-9_-]{43})$/;
const APPROVAL_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const APPROVAL_HEADER = "x-assistant-approval-id";
const NAME_MAX = 60;
const LAST_USED_EVERY_MS = 60 * 1000;
const LIMIT_WINDOW_MS = 60 * 1000;
const LIMITS = Object.freeze({ read: 120, write: 20 });
const REFUSAL_ACTION = "assistant_refused";
// Routes that read the Authorization header for their own secret: a bearer request to them is
// theirs, never the assistant's. scripts/test-assistant-identity.js finds every reader in server.js.
const EXEMPT_PATHS = Object.freeze(["/api/eld/linxup/webhook", "/api/auth/setup"]);

const REFUSALS = Object.freeze({
	ASSISTANT_MIXED_AUTH: { status: 400, body: { error: "Send the bearer token without a session cookie.", code: "ASSISTANT_MIXED_AUTH" } },
	ASSISTANT_TOKEN_INVALID: { status: 401, body: { error: "Not authenticated", code: "ASSISTANT_TOKEN_INVALID" } },
	ASSISTANT_ACTOR_INVALID: { status: 401, body: { error: "The token's account can't act now.", code: "ASSISTANT_ACTOR_INVALID" } },
	ASSISTANT_ROUTE_NOT_ALLOWED: { status: 403, body: { error: "The assistant can't use this route.", code: "ASSISTANT_ROUTE_NOT_ALLOWED" } },
	ASSISTANT_MONEY_OFF: { status: 403, body: { error: "Money actions are off for the assistant.", code: "ASSISTANT_MONEY_OFF" } },
	ASSISTANT_APPROVAL_ID_REQUIRED: { status: 400, body: { error: "A write needs its approval id.", code: "ASSISTANT_APPROVAL_ID_REQUIRED" } },
	ASSISTANT_BODY_NOT_ALLOWED: { status: 403, body: { error: "The assistant can't ask this route for that.", code: "ASSISTANT_BODY_NOT_ALLOWED" } },
	ASSISTANT_BROWSER_ONLY: { status: 403, body: { error: "This route is for a signed-in Super Admin only.", code: "ASSISTANT_BROWSER_ONLY" } },
	ASSISTANT_AUTH_FAILED: { status: 500, body: { error: "The request could not be checked.", code: "ASSISTANT_AUTH_FAILED" } },
});

const iso = (ms) => new Date(ms).toISOString();
// An error's class for a log line: its message can carry data.
const errorKind = (e) => (e && typeof e.name === "string" && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : "Error");

function refuse(res, code) {
	const r = REFUSALS[code];
	res.set("Cache-Control", "no-store");
	return res.status(r.status).json(r.body);
}

// ------------------------------------------------------------------ tokens

const newToken = () => crypto.randomBytes(32).toString("base64url");
const hashToken = (token) => crypto.createHash("sha256").update(String(token), "utf8").digest("hex");

function ensureSchema(db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS ${TABLE} (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			name TEXT NOT NULL,
			token_hash TEXT NOT NULL UNIQUE,
			acting_user_id INTEGER NOT NULL,
			created_by TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL,
			revoked_at TEXT NOT NULL DEFAULT '',
			revoked_by TEXT NOT NULL DEFAULT '',
			last_used_at TEXT NOT NULL DEFAULT '',
			last_used_ip TEXT NOT NULL DEFAULT ''
		)
	`);
}

// The active token a bearer value names, or null. Every active row is compared, each in constant
// time, so how long a refusal takes says nothing about a stored hash.
function findToken(db, token) {
	if (typeof token !== "string" || !TOKEN_RE.test(token)) return null;
	const want = Buffer.from(hashToken(token), "hex");
	let found = null;
	for (const row of db.prepare(`SELECT id, acting_user_id, token_hash FROM ${TABLE} WHERE revoked_at = ''`).all()) {
		const have = Buffer.from(String(row.token_hash), "hex");
		const same = have.length === want.length && crypto.timingSafeEqual(have, want);
		if (same && !found) found = { id: row.id, actingUserId: row.acting_user_id };
	}
	return found;
}

function touch(db, id, ip, nowMs) {
	db.prepare(`UPDATE ${TABLE} SET last_used_at = ?, last_used_ip = ? WHERE id = ? AND revoked_at = '' AND (last_used_at = '' OR last_used_at <= ?)`)
		.run(iso(nowMs), String(ip || "").slice(0, 64), id, iso(nowMs - LAST_USED_EVERY_MS));
}

// A token's name as typed: trimmed, 1 to NAME_MAX letters, digits, spaces and . _ ' ( ) -.
function cleanName(v) {
	const s = typeof v === "string" ? v.trim() : "";
	return s.length <= NAME_MAX && /^[\p{L}\p{N} ._'()-]+$/u.test(s) ? s : null;
}

// A new token acting as `actingUserId`. The token is answered once, here: only its hash is kept.
function createToken(db, { name, actingUserId, by, nowMs }) {
	const token = newToken();
	const id = Number(db.prepare(`INSERT INTO ${TABLE} (name, token_hash, acting_user_id, created_by, created_at) VALUES (?, ?, ?, ?, ?)`)
		.run(name, hashToken(token), actingUserId, String(by || "").slice(0, 100), iso(nowMs)).lastInsertRowid);
	return { id, token };
}

function revokeToken(db, id, by, nowMs) {
	return db.prepare(`UPDATE ${TABLE} SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at = ''`)
		.run(iso(nowMs), String(by || "").slice(0, 100), id).changes === 1;
}

// The active token `id` revoked and a new one made with its name and account, in one transaction;
// null when `id` is not active.
function regenerateToken(db, id, by, nowMs) {
	return db.transaction(() => {
		const row = db.prepare(`SELECT id, name, acting_user_id FROM ${TABLE} WHERE id = ? AND revoked_at = ''`).get(id);
		if (!row) return null;
		revokeToken(db, row.id, by, nowMs);
		return { ...createToken(db, { name: row.name, actingUserId: row.acting_user_id, by, nowMs }), revokedId: row.id };
	})();
}

const tokenRow = (db, id) => db.prepare(`SELECT id, name, acting_user_id, created_by, created_at, revoked_at, revoked_by, last_used_at, last_used_ip FROM ${TABLE} WHERE id = ?`).get(id) || null;

// The tokens as the Super Admin screen sees them: never a hash.
function listTokens(db, limit = 100) {
	return db.prepare(`
		SELECT t.id, t.name, t.acting_user_id, u.username AS acting_username, t.created_by, t.created_at,
			t.revoked_at, t.revoked_by, t.last_used_at, t.last_used_ip
		FROM ${TABLE} t LEFT JOIN users u ON u.id = t.acting_user_id
		ORDER BY t.id DESC LIMIT ?`).all(limit).map((r) => ({
		id: r.id,
		name: r.name,
		actingUserId: r.acting_user_id,
		actingUsername: r.acting_username || null,
		active: r.revoked_at === "",
		createdAt: r.created_at || null,
		createdBy: r.created_by || null,
		revokedAt: r.revoked_at || null,
		revokedBy: r.revoked_by || null,
		lastUsedAt: r.last_used_at || null,
		lastUsedIp: r.last_used_ip || null,
	}));
}

// ------------------------------------------------------------------ the acting account

// The session user a request acts as, built as sign-in builds it, or null when the account can't
// act: gone, not a Super Admin, disabled, the shared login, or owing a password change.
function actorFor(db, userId) {
	if (!Number.isSafeInteger(userId) || userId <= 0) return null;
	const row = db.prepare("SELECT * FROM users WHERE id = ?").get(userId);
	if (!row || row.role !== "Super Admin" || accountDisable.isDisabledRow(row)) return null;
	if (signIn.isSharedLoginName(row.username) || row.must_change_password) return null;
	return {
		id: row.id,
		username: row.username,
		role: row.role,
		driverName: row.driver_name || "",
		email: row.email || "",
		fullName: row.full_name || "",
		companyName: row.company_name || "",
		mustChangePassword: false,
	};
}

// The accounts a token may act as: every named Super Admin that actorFor() accepts.
function actorChoices(db) {
	return db.prepare("SELECT id FROM users WHERE role = 'Super Admin' ORDER BY username COLLATE NOCASE").all()
		.map((r) => actorFor(db, r.id))
		.filter(Boolean)
		.map((u) => ({ id: u.id, username: u.username, fullName: u.fullName }));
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

// A settings body -> { enabled } or { error }: exactly { enabled: true | false }.
function settingsPatch(body) {
	if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "Send the setting as an object." };
	const keys = Object.keys(body);
	if (keys.length !== 1 || keys[0] !== "enabled") return { error: "Send enabled as true or false, and nothing else." };
	if (typeof body.enabled !== "boolean") return { error: "The switch is true or false." };
	return { enabled: body.enabled };
}

// ------------------------------------------------------------------ requests

// How a request reached its route, for audit_trail.via: '' for a browser session; `:k<id>` names
// the phone key whose signed approval a money request carried (lib/assistant-money-guard.js).
function viaOf(assistant) {
	if (!assistant || !Number.isSafeInteger(assistant.tokenId)) return "";
	return `assistant:t${assistant.tokenId}${assistant.approvalId ? `:a${assistant.approvalId}` : ""}${Number.isSafeInteger(assistant.keyId) ? `:k${assistant.keyId}` : ""}`;
}

// Whether a money entry may reach its route: only with the money switch on. There,
// assistantMoneyGuard (after assistantBodyRule) lets it through only on a signed approval.
function moneyAllowed(db) {
	return moneyGuard.isOn(db);
}

const hasSessionCookie = (req) => new RegExp(`(?:^|;)\\s*${SESSION_COOKIE.replace(".", "\\.")}=`).test(String(req.headers.cookie || ""));
// No regex: this runs on every path with an Authorization header, before any limiter. One trailing
// slash is what Express's non-strict routing accepts for these routes.
function isExemptPath(p) {
	const s = String(p || "").toLowerCase();
	return EXEMPT_PATHS.includes(s.endsWith("/") ? s.slice(0, -1) : s);
}
const isBearerAttempt = (header) => /^\s*bearer(\s|$)/i.test(String(header));

function limiterOptions(kind) {
	return {
		windowMs: LIMIT_WINDOW_MS,
		limit: LIMITS[kind],
		keyGenerator: (req) => `assistant:${kind}:t${req.assistant.tokenId}`,
		message: { error: "Too many requests. Try again in a minute.", code: "ASSISTANT_RATE_LIMITED" },
		standardHeaders: true,
		legacyHeaders: false,
	};
}

function create(deps = {}) {
	const { db, logAuditRefusal, readLimiter, writeLimiter, log = console, clock = () => Date.now(), isMoneyAllowed = () => moneyAllowed(db) } = deps;
	if (!db) throw new Error("assistant-auth: create needs db");
	if (typeof logAuditRefusal !== "function") throw new Error("assistant-auth: create needs logAuditRefusal");
	if (typeof readLimiter !== "function" || typeof writeLimiter !== "function") throw new Error("assistant-auth: create needs readLimiter and writeLimiter");

	const isOn = () => {
		const s = readSettings(db);
		return Boolean(s && s.enabled);
	};

	// A refusal row naming the acting account and the token, never the token's value.
	function auditRefusal(req, actor, code) {
		const who = { session: { user: actor }, assistant: req.assistant };
		const detail = `${code}: ${req.method} ${String(req.path || "").slice(0, 200)}`;
		logAuditRefusal(who, REFUSAL_ACTION, "service_token", String(req.assistant.tokenId), detail, code);
	}

	function assistantAuth(req, res, next) {
		const header = req.headers.authorization;
		if (header === undefined || isExemptPath(req.path)) return next();
		try {
			// Off, nothing changes for any request; on, only a Bearer header is the assistant's.
			if (!isBearerAttempt(header) || !isOn()) return next();
			if (hasSessionCookie(req)) return refuse(res, "ASSISTANT_MIXED_AUTH");
			const m = BEARER_RE.exec(String(header));
			const found = m ? findToken(db, m[1]) : null;
			if (!found) return refuse(res, "ASSISTANT_TOKEN_INVALID");
			const actor = actorFor(db, found.actingUserId);
			if (!actor) return refuse(res, "ASSISTANT_ACTOR_INVALID");
			const raw = req.headers[APPROVAL_HEADER];
			const approvalId = typeof raw === "string" && APPROVAL_ID_RE.test(raw) ? raw : "";
			req.assistant = { tokenId: found.id, approvalId, entry: null };
			// For assistantBodyRule(): not enumerable, so the record prints as its ids only.
			Object.defineProperty(req.assistant, "audit", {
				value: (code) => {
					try {
						auditRefusal(req, actor, code);
					} catch (e) {
						log.error(`[assistant] a refusal could not be recorded (${errorKind(e)})`);
					}
				},
			});
			const write = allowlist.isWrite(req.method);
			const limiter = write ? writeLimiter : readLimiter;
			return limiter(req, res, (err) => {
				if (err) return next(err);
				try {
					const entry = allowlist.match(req.method, req.path);
					if (!entry) {
						auditRefusal(req, actor, "ASSISTANT_ROUTE_NOT_ALLOWED");
						return refuse(res, "ASSISTANT_ROUTE_NOT_ALLOWED");
					}
					if (entry.money && !isMoneyAllowed(entry, req)) {
						auditRefusal(req, actor, "ASSISTANT_MONEY_OFF");
						return refuse(res, "ASSISTANT_MONEY_OFF");
					}
					if (write && !approvalId) return refuse(res, "ASSISTANT_APPROVAL_ID_REQUIRED");
					req.assistant.entry = entry;
					req.session = { user: actor };
					try {
						touch(db, found.id, req.ip, clock());
					} catch (e) {
						log.error(`[assistant] token #${found.id}: last use not saved (${errorKind(e)})`);
					}
					return next();
				} catch (e) {
					log.error(`[assistant] a request could not be checked (${errorKind(e)})`);
					return refuse(res, "ASSISTANT_AUTH_FAILED");
				}
			});
		} catch (e) {
			log.error(`[assistant] a request could not be checked (${errorKind(e)})`);
			return refuse(res, "ASSISTANT_AUTH_FAILED");
		}
	}

	return { assistantAuth, browserOnly, isOn };
}

// In front of each money route, after the body is parsed. A browser session passes untouched; an
// assistant request passes only on its own allowlist entry and that entry's body rule. A plain
// function (no create()) so a runner that lifts a money route from server.js gets it whole.
function assistantBodyRule(req, res, next) {
	const a = req.assistant;
	if (!a) return next();
	const e = a.entry;
	const sameRoute = Boolean(e && e.money && req.route && e.method === req.method && e.path === req.route.path);
	if (sameRoute && (!e.bodyRule || e.bodyRule(req.body))) return next();
	if (typeof a.audit === "function") a.audit("ASSISTANT_BODY_NOT_ALLOWED");
	return refuse(res, "ASSISTANT_BODY_NOT_ALLOWED");
}

// For the Super Admin routes that manage the assistant: a signed-in browser only.
function browserOnly(req, res, next) {
	if (req.assistant) return refuse(res, "ASSISTANT_BROWSER_ONLY");
	return next();
}

module.exports = {
	TABLE,
	SETTINGS_KEY,
	SESSION_COOKIE,
	APPROVAL_HEADER,
	NAME_MAX,
	LIMITS,
	LIMIT_WINDOW_MS,
	REFUSAL_ACTION,
	EXEMPT_PATHS,
	REFUSALS,
	ensureSchema,
	newToken,
	hashToken,
	findToken,
	cleanName,
	createToken,
	revokeToken,
	regenerateToken,
	tokenRow,
	listTokens,
	actorFor,
	actorChoices,
	readSettings,
	writeSettings,
	settingsPatch,
	viaOf,
	moneyAllowed,
	limiterOptions,
	assistantBodyRule,
	browserOnly,
	create,
};
