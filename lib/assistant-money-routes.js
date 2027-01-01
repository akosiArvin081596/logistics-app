"use strict";
// The money side of Settings > Assistant access: the money switch, and the phone keys that sign
// money approvals (lib/assistant-device-keys.js, lib/assistant-money-guard.js).
//   POST /api/assistant/device-keys/pending      the assistant only (on its allowlist): a key
//                                                for its own account, pending, with a pairing code
//   POST /api/assistant/device-keys/:id/approve  a signed-in browser only: the key's own named
//                                                Super Admin, with the code, the fingerprint the
//                                                phone shows, and the password
//   POST /api/assistant/device-keys/:id/revoke   a signed-in browser only
//   GET  /api/admin/assistant/money              the switch and the keys
//   PUT  /api/admin/assistant/money/settings     the switch
// Every change is audited with the key's label and fingerprint, never the key or the code.

const A = require("./assistant-auth");
const K = require("./assistant-device-keys");
const M = require("./assistant-money-guard");

const BASE = "/api/admin/assistant/money";
const KEYS = "/api/assistant/device-keys";
const NOTIFY_DOMAIN = "assistant";
const ID_RE = /^\d{1,12}$/;
const PASSWORD_MAX = 200;
const APPROVE_WINDOW_MS = 15 * 60 * 1000;
const APPROVE_LIMIT = 10;

const WORDS = Object.freeze({
	DEVICE_KEY_LABEL_INVALID: [400, `Name the phone: up to ${K.LABEL_MAX} letters, digits and spaces.`],
	DEVICE_KEY_INVALID: [400, "The key must be a P-256 public key (SPKI DER, base64)."],
	DEVICE_KEY_EXISTS: [409, "This phone key is already pending or active."],
	DEVICE_KEY_PENDING_LIMIT: [409, `There are already ${K.MAX_PENDING} phones waiting; approve one or wait 10 minutes.`],
	DEVICE_KEY_NOT_FOUND: [404, "No such phone key."],
	DEVICE_KEY_NOT_YOURS: [403, "Only the account the phone was paired for can approve it."],
	DEVICE_KEY_EXPIRED: [409, "The pairing code expired. Pair the phone again."],
	DEVICE_KEY_NOT_PENDING: [409, "This phone key is not waiting for approval."],
	DEVICE_KEY_APPROVAL_REFUSED: [401, "The code or the password is wrong."],
	DEVICE_KEY_FINGERPRINT_MISMATCH: [400, "The fingerprint doesn't match this key. Copy it from the phone's own screen; if it still differs, don't approve, and revoke the key."],
	DEVICE_KEY_FINGERPRINT_REQUIRED: [400, "Enter the 16-character fingerprint the phone shows."],
	DEVICE_KEY_LIMIT: [409, `An account can have at most ${K.MAX_ACTIVE} active phones. Revoke one first.`],
	DEVICE_KEY_NAMED_ADMIN_ONLY: [403, "Sign in with your own named Super Admin account (not the shared login) to approve a phone."],
	ASSISTANT_ONLY: [403, "Phones are paired through the assistant."],
});

const errorKind = (e) => (e && typeof e.name === "string" && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : "Error");
const word = (on) => (on ? "on" : "off");

function answer(res, code, extra = {}) {
	const [status, error] = WORDS[code];
	res.set("Cache-Control", "no-store");
	return res.status(status).json({ error, code, ...extra });
}

// The approve route's own count, per signed-in account, on top of the five-try void.
function approveLimiterOptions() {
	return {
		windowMs: APPROVE_WINDOW_MS,
		limit: APPROVE_LIMIT,
		keyGenerator: (req) => `assistant-device-key-approve:u${Number(req.session && req.session.user && req.session.user.id) || 0}`,
		message: { error: "Too many tries. Try again in a few minutes.", code: "DEVICE_KEY_RATE_LIMITED" },
		standardHeaders: true,
		legacyHeaders: false,
	};
}

// For the pending route: the assistant's bearer request only, never a browser session.
function assistantOnly(req, res, next) {
	if (!req.assistant) return answer(res, "ASSISTANT_ONLY");
	return next();
}

function create(deps = {}) {
	const { db, auth, logAudit, logAuditRefusal, notifyChange, verifyPassword, log = console, clock = () => Date.now() } = deps;
	if (!db) throw new Error("assistant-money-routes: create needs db");
	if (!auth || typeof auth.browserOnly !== "function") throw new Error("assistant-money-routes: create needs the assistant-auth instance");
	if (typeof logAudit !== "function" || typeof logAuditRefusal !== "function") throw new Error("assistant-money-routes: create needs logAudit and logAuditRefusal");
	if (typeof notifyChange !== "function") throw new Error("assistant-money-routes: create needs notifyChange");
	if (typeof verifyPassword !== "function") throw new Error("assistant-money-routes: create needs verifyPassword");

	const actorName = (req) => String((req.session && req.session.user && req.session.user.username) || "");
	const keyText = (row) => `Phone key #${row.id} "${row.label}" (fingerprint ${row.fingerprint})`;
	function tell() {
		try {
			notifyChange(NOTIFY_DOMAIN);
		} catch (e) {
			log.error(`[assistant] open screens could not be told (${errorKind(e)})`);
		}
	}
	const state = () => ({
		settings: M.readSettings(db) || { enabled: false, updatedAt: null, updatedBy: null },
		keys: K.list(db, clock()),
		limits: { pendingMinutes: K.PENDING_MS / 60000, maxPending: K.MAX_PENDING, maxActive: K.MAX_ACTIVE, maxAttempts: K.MAX_ATTEMPTS },
	});
	const idOf = (req) => (ID_RE.test(String(req.params.id)) ? Number(req.params.id) : null);

	function mount(app, { requireRole, refuseCrossOrigin, approveLimiter } = {}) {
		if (typeof requireRole !== "function") throw new Error("assistant-money-routes: mount needs requireRole");
		if (typeof refuseCrossOrigin !== "function") throw new Error("assistant-money-routes: mount needs refuseCrossOrigin");
		if (typeof approveLimiter !== "function") throw new Error("assistant-money-routes: mount needs approveLimiter");
		const superAdmin = requireRole("Super Admin");
		const browserOnly = auth.browserOnly;

		app.get(BASE, superAdmin, browserOnly, function assistantMoneyRead(req, res) {
			res.set("Cache-Control", "no-store");
			try {
				return res.json(state());
			} catch (e) {
				log.error(`[assistant] the money settings could not be read (${errorKind(e)})`);
				return res.status(500).json({ error: "The assistant's money settings could not be read.", code: "ASSISTANT_READ_FAILED" });
			}
		});

		app.put(`${BASE}/settings`, superAdmin, browserOnly, refuseCrossOrigin, function assistantMoneySwitchWrite(req, res) {
			res.set("Cache-Control", "no-store");
			const parsed = A.settingsPatch(req.body);
			if (parsed.error) return res.status(400).json({ error: parsed.error, code: "INVALID_SETTINGS" });
			try {
				const before = M.readSettings(db);
				if (!before) return res.status(500).json({ error: "The setting could not be read, so it was not changed.", code: "SETTINGS_READ_FAILED" });
				if (before.enabled === parsed.enabled) return res.json({ ...state(), changed: false });
				M.writeSettings(db, parsed.enabled, actorName(req), clock());
				logAudit(req, "assistant_money_settings", "app_settings", M.SETTINGS_KEY, `Assistant money approvals: ${word(before.enabled)} -> ${word(parsed.enabled)}`);
				tell();
				return res.json({ ...state(), changed: true });
			} catch (e) {
				log.error(`[assistant] the money switch could not be saved (${errorKind(e)})`);
				return res.status(500).json({ error: "The setting could not be saved.", code: "SETTINGS_WRITE_FAILED" });
			}
		});

		// The pairing code is in this answer only (for the phone to show); the row keeps its hash.
		app.post(`${KEYS}/pending`, superAdmin, assistantOnly, refuseCrossOrigin, function assistantDeviceKeyPending(req, res) {
			res.set("Cache-Control", "no-store");
			const body = req.body && typeof req.body === "object" ? req.body : {};
			try {
				const made = K.createPending(db, { userId: Number(req.session.user.id), label: body.label, publicKey: body.publicKey, by: A.viaOf(req.assistant), nowMs: clock() });
				if (!made.ok) return answer(res, made.refusal);
				logAudit(req, "assistant_device_key_pending", "assistant_device_key", String(made.id),
					`${keyText({ id: made.id, label: made.label, fingerprint: made.fingerprint })} waiting for approval until ${made.expiresAt}`);
				tell();
				return res.status(201).json({ id: made.id, code: made.code, expiresAt: made.expiresAt, fingerprint: made.fingerprint });
			} catch (e) {
				log.error(`[assistant] a phone key could not be saved (${errorKind(e)})`);
				return res.status(500).json({ error: "The phone key could not be saved.", code: "DEVICE_KEY_SAVE_FAILED" });
			}
		});

		app.post(`${KEYS}/:id/approve`, superAdmin, browserOnly, refuseCrossOrigin, approveLimiter, async function assistantDeviceKeyApprove(req, res) {
			res.set("Cache-Control", "no-store");
			const id = idOf(req);
			if (id === null) return res.status(400).json({ error: "Name a phone key by its number.", code: "INVALID_ID" });
			const body = req.body && typeof req.body === "object" ? req.body : {};
			if (typeof body.password !== "string" || !body.password || body.password.length > PASSWORD_MAX) {
				return res.status(400).json({ error: "Enter your password.", code: "PASSWORD_REQUIRED" });
			}
			// The phone computes and shows its own key's fingerprint; typing it back is what ties the
			// pending key to that phone, since the code itself came through the assistant.
			if (typeof body.fingerprint !== "string" || !body.fingerprint.trim() || body.fingerprint.length > 64) return answer(res, "DEVICE_KEY_FINGERPRINT_REQUIRED");
			try {
				// The same named-account test the assistant's tokens use: not the shared login, not disabled.
				const me = A.actorFor(db, Number(req.session.user.id));
				if (!me) return answer(res, "DEVICE_KEY_NAMED_ADMIN_ONLY");
				const row = K.rowById(db, id);
				if (!row) return answer(res, "DEVICE_KEY_NOT_FOUND");
				if (row.user_id !== me.id) return answer(res, "DEVICE_KEY_NOT_YOURS");
				const st = K.stateOf(row, clock());
				if (st === "expired") return answer(res, "DEVICE_KEY_EXPIRED");
				if (st !== "pending") return answer(res, "DEVICE_KEY_NOT_PENDING");
				const user = db.prepare("SELECT password_hash FROM users WHERE id = ?").get(me.id);
				let passwordOk = false;
				try {
					passwordOk = Boolean(user && user.password_hash) && (await verifyPassword(body.password, user.password_hash)) === true;
				} catch {
					passwordOk = false;
				}
				// After the await: approvePending() reads the row again with its write.
				const r = K.approvePending(db, { id, userId: me.id, code: body.code, fingerprint: body.fingerprint, passwordOk, by: me.username, nowMs: clock() });
				if (!r.ok) {
					if (r.refusal === "DEVICE_KEY_APPROVAL_REFUSED" || r.refusal === "DEVICE_KEY_FINGERPRINT_MISMATCH") {
						logAuditRefusal(req, "assistant_device_key_blocked", "assistant_device_key", String(id), `${r.refusal}: ${keyText(row)}`, r.refusal);
						if (r.voided) {
							logAudit(req, "assistant_device_key_voided", "assistant_device_key", String(id), `${keyText(row)} voided after ${K.MAX_ATTEMPTS} wrong fingerprints, codes or passwords`);
							tell();
						}
						return answer(res, r.refusal, { attemptsLeft: r.attemptsLeft, voided: r.voided });
					}
					return answer(res, r.refusal);
				}
				logAudit(req, "assistant_device_key_enrolled", "assistant_device_key", String(id), `${keyText(r.row)} enrolled for ${me.username}`);
				tell();
				return res.json({ ok: true, ...state() });
			} catch (e) {
				log.error(`[assistant] a phone key could not be approved (${errorKind(e)})`);
				return res.status(500).json({ error: "The phone key could not be approved.", code: "DEVICE_KEY_APPROVE_FAILED" });
			}
		});

		app.post(`${KEYS}/:id/revoke`, superAdmin, browserOnly, refuseCrossOrigin, function assistantDeviceKeyRevoke(req, res) {
			res.set("Cache-Control", "no-store");
			const id = idOf(req);
			if (id === null) return res.status(400).json({ error: "Name a phone key by its number.", code: "INVALID_ID" });
			try {
				const row = K.rowById(db, id);
				if (!row) return answer(res, "DEVICE_KEY_NOT_FOUND");
				if (!K.revoke(db, id, actorName(req), clock())) return res.json({ changed: false, ...state() });
				logAudit(req, "assistant_device_key_revoked", "assistant_device_key", String(id), `${keyText(row)} revoked`);
				tell();
				return res.json({ changed: true, ...state() });
			} catch (e) {
				log.error(`[assistant] a phone key could not be revoked (${errorKind(e)})`);
				return res.status(500).json({ error: "The phone key could not be revoked.", code: "DEVICE_KEY_REVOKE_FAILED" });
			}
		});
	}

	return { mount, state };
}

module.exports = { BASE, KEYS, NOTIFY_DOMAIN, WORDS, approveLimiterOptions, assistantOnly, create };
