"use strict";
// THE LOAD'S OWN TRACKING PAGE: its links (/track/<load>, GET /api/public/track/:loadId).
//
// A bare load number opens the page as it always has: status, stops, ETA and the
// assigned truck, never a driver's name. Two kinds of token, sent by the page in the
// X-Fleet-Track-Token header (each sits after the # of the page's address, so no
// server log, proxy or Referer sees it), may show the driver's name in place of the
// truck:
//
//   A PER-LOAD LINK (decision 69j). "Copy tracking link" on the dashboard (Dispatcher,
//   Super Admin) issues /track/<load>#<token>: 32 random bytes as 43 base64url
//   characters, a new one each copy, at most MAX_ACTIVE_PER_LOAD active per load. Only
//   its SHA-256 is stored (load_track_tokens), compared in constant time with that
//   load's active tokens; the token is in the issuing answer alone, never in a log line,
//   an audit row or any later answer. Either role revokes all of a load's links at once,
//   audited. With one, the page shows the load's driver while the load is at a tracker
//   stage before Delivered and the customer link's "Show driver names and hours of
//   service" is on: that one in-app switch turns off every driver name a customer sees,
//   and the link's emergency off (CUSTOMER_TRACK_LINK_ENABLED) does too. Off, a link
//   still copies and opens the page, with no name.
//
//   THE CUSTOMER LINK (decision 69i). The all-trucks page's own token, handed over by its
//   "Open this load's tracking page" after "#f=" (the page clears it from its address at
//   once): lib/customer-track-links.js listedDriver() decides (an active link, its names
//   switch on, a load its answer lists).
//
// A missing, malformed, unknown or revoked token, a delivered load or a name that fails
// its check leaves the answer the bare one, unchanged, so a bad token can't be told from
// none. Only the name is added (letters, spaces and . ' - as lib/fleet-track-detail.js
// driverNameOf() checks it), never a phone, an id or any other driver field. The token
// checks sit behind the public route's own rate limit.
//
// One ETA: for a load the customer link lists, the page shows the leg behind that
// link's ETA cell (sharedLeg(), from the link's last build), so the two pages agree.

const crypto = require("crypto");
const { TOKEN_HEADER, TOKEN_RE, newToken, hashToken, readSettings } = require("./customer-track-links");
const { driverNameOf } = require("./fleet-track-detail");

const TABLE = "load_track_tokens";
const ISSUE_PATH = "/api/loads/:loadId/track-link";
const REVOKE_PATH = "/api/loads/:loadId/track-links/revoke";
// The public route's own check on a Load ID, so every issued link can open the page.
const LOAD_ID_RE = /^[A-Za-z0-9\-_.#]{1,40}$/;
// Enough for every copy a load's customers need; it bounds each check's work.
const MAX_ACTIVE_PER_LOAD = 25;
const HEADER_KEY = TOKEN_HEADER.toLowerCase();
const DEP_NAMES = Object.freeze(["db", "now", "log"]);

const iso = (ms) => new Date(ms).toISOString();
// An error's class for a log line: its message can carry data.
const errorKind = (e) => (e && typeof e.name === "string" && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : "Error");
// A load as the public route keys it: trimmed, any case, one leading # dropped.
const loadKeyOf = (raw) => String(raw == null ? "" : raw).trim().toLowerCase().replace(/^#/, "");
const who = (by) => String(by || "").slice(0, 100);

function ensureSchema(db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS ${TABLE} (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			load_key TEXT NOT NULL,
			token_hash TEXT NOT NULL UNIQUE,
			created_at TEXT NOT NULL,
			created_by TEXT NOT NULL DEFAULT '',
			revoked_at TEXT NOT NULL DEFAULT '',
			revoked_by TEXT NOT NULL DEFAULT ''
		)
	`);
	db.exec(`CREATE INDEX IF NOT EXISTS idx_${TABLE}_load ON ${TABLE}(load_key, revoked_at)`);
}

// A new token for the load: { id, token }, or { full: true } at MAX_ACTIVE_PER_LOAD. The token
// is answered once, here: only its hash is kept.
function issueToken(db, loadKey, by, nowMs) {
	const token = newToken();
	return db.transaction(() => {
		const active = db.prepare(`SELECT COUNT(*) AS n FROM ${TABLE} WHERE load_key = ? AND revoked_at = ''`).get(loadKey).n;
		if (active >= MAX_ACTIVE_PER_LOAD) return { full: true };
		const id = Number(db.prepare(`INSERT INTO ${TABLE} (load_key, token_hash, created_at, created_by) VALUES (?, ?, ?, ?)`)
			.run(loadKey, hashToken(token), iso(nowMs), who(by)).lastInsertRowid);
		return { id, token };
	})();
}

// Does `token` open the load? Each of the load's active hashes is compared in constant time.
function tokenOpensLoad(db, loadKey, token) {
	if (typeof token !== "string" || !TOKEN_RE.test(token) || !loadKey) return false;
	const want = Buffer.from(hashToken(token), "hex");
	let found = false;
	for (const row of db.prepare(`SELECT token_hash FROM ${TABLE} WHERE load_key = ? AND revoked_at = ''`).all(loadKey)) {
		const have = Buffer.from(String(row.token_hash), "hex");
		if (have.length === want.length && crypto.timingSafeEqual(have, want)) found = true;
	}
	return found;
}

// Every active token of the load revoked; how many.
function revokeAll(db, loadKey, by, nowMs) {
	return db.prepare(`UPDATE ${TABLE} SET revoked_at = ?, revoked_by = ? WHERE load_key = ? AND revoked_at = ''`)
		.run(iso(nowMs), who(by), loadKey).changes;
}

// The token a request sent in the header, or null. The header only: a token in a query
// string would reach access logs.
function tokenOf(req) {
	const raw = req && req.headers && typeof req.headers === "object" ? req.headers[HEADER_KEY] : undefined;
	return typeof raw === "string" && TOKEN_RE.test(raw) ? raw : null;
}

function create(deps) {
	const d = deps && typeof deps === "object" ? deps : {};
	for (const k of Object.keys(d)) {
		if (!DEP_NAMES.includes(k)) throw new Error(`load-track-links: ${String(k).slice(0, 40)} is not a dependency of this module`);
	}
	const { db } = d;
	if (!db || typeof db.prepare !== "function") throw new Error("load-track-links: db is required");
	const clock = typeof d.now === "function" ? d.now : () => Date.now();
	const log = d.log || console;
	ensureSchema(db);
	// lib/customer-track-links.js create(), handed in once it is made (server.js builds it later).
	let customerLink = null;

	function connect(link) {
		customerLink = link && typeof link.listedDriver === "function" && typeof link.sharedLeg === "function" ? link : null;
	}

	// The driver's name this request may see, or null. `active`: the load is at a tracker
	// stage before Delivered. A per-load link's name follows the customer link's names switch
	// (read here, as stored) and its emergency off, so with no customer link connected there is none.
	async function nameFor(req, { loadKey, active = false, driverName = "" } = {}) {
		const token = tokenOf(req);
		if (!token || !customerLink) return null;
		try {
			if (active === true && customerLink.enabled === true && readSettings(db).showDriverAndHours === true && tokenOpensLoad(db, loadKey, token)) {
				return driverNameOf(driverName);
			}
		} catch (e) {
			log.error(`[load-track-link] a load's links could not be read (${errorKind(e)})`);
			return null;
		}
		const name = await customerLink.listedDriver(token, loadKey);
		return typeof name === "string" && name ? name : null;
	}

	// The customer link's leg for a load it lists, or null (lib/customer-track-links.js sharedLeg()).
	function sharedLeg(loadKey) {
		if (!customerLink) return null;
		try {
			return customerLink.sharedLeg(loadKey);
		} catch (e) {
			log.error(`[load-track-link] the customer link's leg could not be read (${errorKind(e)})`);
			return null;
		}
	}

	// The dashboard's two routes. `findLoad(req, loadId, keyOf)` -> { found, loadId (as stored),
	// withheld }: server.js's own Job Tracking read and Load ID rules, matching rows by keyOf().
	function mount(app, { requireRole, refuseCrossOrigin, limiter, logAudit, findLoad } = {}) {
		if (typeof requireRole !== "function") throw new Error("load-track-links: mount needs requireRole");
		if (typeof refuseCrossOrigin !== "function") throw new Error("load-track-links: mount needs refuseCrossOrigin");
		if (typeof limiter !== "function") throw new Error("load-track-links: mount needs limiter");
		if (typeof logAudit !== "function") throw new Error("load-track-links: mount needs logAudit");
		if (typeof findLoad !== "function") throw new Error("load-track-links: mount needs findLoad");
		const staff = requireRole("Super Admin", "Dispatcher");
		const actor = (req) => String((req.session && req.session.user && req.session.user.username) || "");

		// The load the path names, as stored, or null after an answer.
		async function loadOf(req, res) {
			const sent = String(req.params.loadId || "").trim();
			if (!LOAD_ID_RE.test(sent)) {
				res.status(400).json({ error: "This load ID can't open the tracking page.", code: "INVALID_LOAD_ID" });
				return null;
			}
			let load;
			try {
				load = await findLoad(req, sent, loadKeyOf);
			} catch (e) {
				log.error(`[load-track-link] a load could not be checked (${errorKind(e)})`);
				res.status(503).json({ error: "This load couldn't be checked right now. Try again.", code: "LOAD_UNVERIFIED", retryable: true });
				return null;
			}
			if (!load || load.found !== true || typeof load.loadId !== "string" || !LOAD_ID_RE.test(load.loadId.trim())) {
				res.status(404).json({ error: "No such load.", code: "LOAD_NOT_FOUND" });
				return null;
			}
			// The page is keyed on the Load ID itself, so one served withheld has no link (as the dashboard shows).
			if (load.withheld === true) {
				res.status(403).json({ error: "Ask a Super Admin for this link.", code: "LOAD_ID_WITHHELD" });
				return null;
			}
			return { loadId: load.loadId.trim(), key: loadKeyOf(load.loadId) };
		}

		// A new link for the load. The answer is the only time its token is shown, so it is never cached.
		app.post(ISSUE_PATH, staff, refuseCrossOrigin, limiter, async function loadTrackLinkIssue(req, res) {
			res.set("Cache-Control", "no-store");
			const load = await loadOf(req, res);
			if (!load) return undefined;
			try {
				const made = issueToken(db, load.key, actor(req), clock());
				if (made.full) {
					return res.status(409).json({ error: `This load has ${MAX_ACTIVE_PER_LOAD} active tracking links. Revoke them to make a new one.`, code: "TOO_MANY_LINKS" });
				}
				logAudit(req, "load_track_link_issue", "load", load.loadId, "Tracking link issued: it shows the driver's name until the load is delivered, while driver names are on");
				return res.status(201).json({ path: `/track/${encodeURIComponent(load.loadId)}#${made.token}` });
			} catch (e) {
				log.error(`[load-track-link] a link could not be issued (${errorKind(e)})`);
				return res.status(500).json({ error: "The link could not be made.", code: "LINK_WRITE_FAILED" });
			}
		});

		// Every link the load has, revoked at once.
		app.post(REVOKE_PATH, staff, refuseCrossOrigin, limiter, async function loadTrackLinksRevoke(req, res) {
			const load = await loadOf(req, res);
			if (!load) return undefined;
			try {
				const revoked = revokeAll(db, load.key, actor(req), clock());
				logAudit(req, "load_track_links_revoke", "load", load.loadId, `${revoked} tracking link${revoked === 1 ? "" : "s"} revoked`);
				return res.json({ revoked });
			} catch (e) {
				log.error(`[load-track-link] the links could not be revoked (${errorKind(e)})`);
				return res.status(500).json({ error: "The links could not be revoked.", code: "LINK_WRITE_FAILED" });
			}
		});
	}

	return { connect, nameFor, sharedLeg, mount };
}

module.exports = {
	TABLE,
	ISSUE_PATH,
	REVOKE_PATH,
	LOAD_ID_RE,
	MAX_ACTIVE_PER_LOAD,
	DEP_NAMES,
	loadKeyOf,
	ensureSchema,
	issueToken,
	tokenOpensLoad,
	revokeAll,
	tokenOf,
	create,
};
