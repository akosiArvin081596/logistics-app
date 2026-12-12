"use strict";
// The Super Admin side of the assistant (lib/assistant-auth.js): its on/off switch and its tokens,
// on Settings > Assistant access. Signed-in browsers only: a bearer request is refused here even
// though the allowlist already leaves these routes out. Every change is audited by id, never with
// a token's value, and open screens follow through notifyChange("assistant").

const A = require("./assistant-auth");

const BASE = "/api/admin/assistant";
const NOTIFY_DOMAIN = "assistant";
const ID_RE = /^\d{1,12}$/;

const errorKind = (e) => (e && typeof e.name === "string" && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : "Error");
const word = (on) => (on ? "on" : "off");

function create(deps = {}) {
	const { db, auth, logAudit, notifyChange, log = console, clock = () => Date.now() } = deps;
	if (!db) throw new Error("assistant-routes: create needs db");
	if (!auth || typeof auth.browserOnly !== "function") throw new Error("assistant-routes: create needs the assistant-auth instance");
	if (typeof logAudit !== "function") throw new Error("assistant-routes: create needs logAudit");
	if (typeof notifyChange !== "function") throw new Error("assistant-routes: create needs notifyChange");

	const actorName = (req) => String((req.session && req.session.user && req.session.user.username) || "");
	// Saved and audited already: a socket that can't be told doesn't undo the change.
	function tell() {
		try {
			notifyChange(NOTIFY_DOMAIN);
		} catch (e) {
			log.error(`[assistant] open screens could not be told (${errorKind(e)})`);
		}
	}

	function state() {
		return {
			settings: A.readSettings(db) || { enabled: false, updatedAt: null, updatedBy: null },
			tokens: A.listTokens(db),
			actors: A.actorChoices(db),
			limits: { ...A.LIMITS },
		};
	}

	function mount(app, { requireRole, refuseCrossOrigin } = {}) {
		if (typeof requireRole !== "function") throw new Error("assistant-routes: mount needs requireRole");
		if (typeof refuseCrossOrigin !== "function") throw new Error("assistant-routes: mount needs refuseCrossOrigin");
		const superAdmin = requireRole("Super Admin");
		const browserOnly = auth.browserOnly;

		app.get(BASE, superAdmin, browserOnly, function assistantAccessRead(req, res) {
			res.set("Cache-Control", "no-store");
			try {
				return res.json(state());
			} catch (e) {
				log.error(`[assistant] the access page could not be read (${errorKind(e)})`);
				return res.status(500).json({ error: "The assistant's access could not be read.", code: "ASSISTANT_READ_FAILED" });
			}
		});

		app.put(`${BASE}/settings`, superAdmin, browserOnly, refuseCrossOrigin, function assistantSwitchWrite(req, res) {
			res.set("Cache-Control", "no-store");
			const parsed = A.settingsPatch(req.body);
			if (parsed.error) return res.status(400).json({ error: parsed.error, code: "INVALID_SETTINGS" });
			try {
				const before = A.readSettings(db);
				if (!before) return res.status(500).json({ error: "The setting could not be read, so it was not changed.", code: "SETTINGS_READ_FAILED" });
				if (before.enabled === parsed.enabled) return res.json({ ...state(), changed: false });
				A.writeSettings(db, parsed.enabled, actorName(req), clock());
				logAudit(req, "assistant_settings", "app_settings", A.SETTINGS_KEY, `Assistant access: ${word(before.enabled)} -> ${word(parsed.enabled)}`);
				tell();
				return res.json({ ...state(), changed: true });
			} catch (e) {
				log.error(`[assistant] the switch could not be saved (${errorKind(e)})`);
				return res.status(500).json({ error: "The setting could not be saved.", code: "SETTINGS_WRITE_FAILED" });
			}
		});

		// The token is in this answer only; the page shows it once.
		app.post(`${BASE}/tokens`, superAdmin, browserOnly, refuseCrossOrigin, function assistantTokenCreate(req, res) {
			res.set("Cache-Control", "no-store");
			const body = req.body && typeof req.body === "object" ? req.body : {};
			const name = A.cleanName(body.name);
			if (!name) return res.status(400).json({ error: `Name the token: up to ${A.NAME_MAX} letters, digits and spaces.`, code: "INVALID_NAME" });
			const actingUserId = Number(body.actingUserId);
			const actor = Number.isSafeInteger(actingUserId) ? A.actorFor(db, actingUserId) : null;
			if (!actor) return res.status(400).json({ error: "Pick a named Super Admin for the token to act as.", code: "INVALID_ACTING_USER" });
			try {
				const made = A.createToken(db, { name, actingUserId: actor.id, by: actorName(req), nowMs: clock() });
				logAudit(req, "assistant_token_create", "service_token", String(made.id), `Assistant token #${made.id} "${name}" created, acting as ${actor.username}`);
				tell();
				return res.status(201).json({ id: made.id, token: made.token, ...state() });
			} catch (e) {
				log.error(`[assistant] a token could not be made (${errorKind(e)})`);
				return res.status(500).json({ error: "The token could not be made.", code: "TOKEN_CREATE_FAILED" });
			}
		});

		app.post(`${BASE}/tokens/:id/revoke`, superAdmin, browserOnly, refuseCrossOrigin, function assistantTokenRevoke(req, res) {
			res.set("Cache-Control", "no-store");
			if (!ID_RE.test(String(req.params.id))) return res.status(400).json({ error: "Name a token by its number.", code: "INVALID_ID" });
			const id = Number(req.params.id);
			try {
				const row = A.tokenRow(db, id);
				if (!row) return res.status(404).json({ error: "No such token.", code: "NOT_FOUND" });
				if (!A.revokeToken(db, id, actorName(req), clock())) return res.json({ changed: false, ...state() });
				logAudit(req, "assistant_token_revoke", "service_token", String(id), `Assistant token #${id} "${row.name}" revoked`);
				tell();
				return res.json({ changed: true, ...state() });
			} catch (e) {
				log.error(`[assistant] a token could not be revoked (${errorKind(e)})`);
				return res.status(500).json({ error: "The token could not be revoked.", code: "TOKEN_REVOKE_FAILED" });
			}
		});

		// The old token stops at once; the new one, with the same name and account, is in this answer only.
		app.post(`${BASE}/tokens/:id/regenerate`, superAdmin, browserOnly, refuseCrossOrigin, function assistantTokenRegenerate(req, res) {
			res.set("Cache-Control", "no-store");
			if (!ID_RE.test(String(req.params.id))) return res.status(400).json({ error: "Name a token by its number.", code: "INVALID_ID" });
			const id = Number(req.params.id);
			try {
				const row = A.tokenRow(db, id);
				if (!row || row.revoked_at !== "") return res.status(404).json({ error: "No such active token.", code: "NOT_FOUND" });
				if (!A.actorFor(db, row.acting_user_id)) return res.status(409).json({ error: "The token's account can't act now; revoke it and make a new one.", code: "INVALID_ACTING_USER" });
				const made = A.regenerateToken(db, id, actorName(req), clock());
				if (!made) return res.status(404).json({ error: "No such active token.", code: "NOT_FOUND" });
				logAudit(req, "assistant_token_regenerate", "service_token", String(made.id), `Assistant token #${id} "${row.name}" replaced by #${made.id}`);
				tell();
				return res.status(201).json({ id: made.id, token: made.token, revokedId: made.revokedId, ...state() });
			} catch (e) {
				log.error(`[assistant] a token could not be regenerated (${errorKind(e)})`);
				return res.status(500).json({ error: "The token could not be regenerated.", code: "TOKEN_REGENERATE_FAILED" });
			}
		});
	}

	return { mount, state };
}

module.exports = { BASE, NOTIFY_DOMAIN, create };
