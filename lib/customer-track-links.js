"use strict";
// THE CUSTOMER TRACKING LINK: one secret link per customer (C.H. Robinson only)
// to /track-fleet, a live web copy of the CHR ETA digest's rows. The rows come
// from lib/eta-digest-job.js build() and lib/eta-digest.js, the email's own
// rules, so the email and the page always say the same thing.
//
// THE TOKEN: 32 random bytes as 43 base64url characters, after the # of the
// link, so no server log, proxy or Referer sees it; the page sends it in the
// X-Fleet-Track-Token header. Only its SHA-256 is stored, and a lookup compares
// it with every active link in constant time. A missing, malformed, unknown or
// revoked token, and the switch off, all get the same 404, so the page answers
// only while a Super Admin's link is active. CUSTOMER_TRACK_LINK_ENABLED (server.js)
// is the emergency off-switch: on unless "false", "0", "no" or "off".
//
// WHAT IS SERVED: the digest's columns and each row's cells, status class, late
// and stale marks, fix age, the fix's coordinates (only where the location cell
// names the place) and a link to the load's own tracker; never a driver field,
// a reason, an internal flag or a Job Tracking cell. No deny list, a digest the
// email would hold, or a deny-list hit anywhere in the answer: 503.
//
// SPEND: the page is built at most once a minute for every viewer (one build at
// a time, the answer cached 60 seconds); each Google Routes leg is reused for 10
// minutes and at most ROUTES_PER_DAY are asked for a business day. Past that a
// leg reads "Update to follow", as the digest shows any leg it has no route for.

const crypto = require("crypto");
const D = require("./eta-digest");
const { appDay } = require("./app-time");

const TABLE = "customer_track_links";
const CUSTOMERS = Object.freeze({ chr: Object.freeze({ key: "chr", name: "C.H. Robinson" }) });
const PUBLIC_PATH = "/api/public/fleet-track";
const PAGE_PATH = "/track-fleet";
const ADMIN_PATH = "/api/admin/customer-track-links";
const TOKEN_HEADER = "X-Fleet-Track-Token";
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const MIN_MS = 60 * 1000;
const PAGE_CACHE_MS = MIN_MS;
const REFRESH_SECONDS = 60;
const LEG_REUSE_MS = 10 * MIN_MS;
const ROUTES_PER_DAY = 1000;
// A link's last use is written at most this often: otherwise every answer would write.
const LAST_USED_EVERY_MS = 5 * MIN_MS;
const LIST_LIMIT = 10;
const NOTE = "ETAs don't include required breaks.";
// The statuses whose truck position the page shows (the location cell and the map
// marker), as the digest's classes: not_started is Dispatched and Assigned, pre_pickup
// Heading to Shipper, at_pickup At Shipper and Loading. Narrow it here; nothing else decides.
const POSITION_CLASSES = Object.freeze(["in_transit", "at_pickup", "pre_pickup", "not_started"]);
const LOAD_NUMBER_RE = /^\d{9}$/;
const NOT_FOUND = Object.freeze({ error: "not_found" });
const UNAVAILABLE = Object.freeze({ error: "unavailable" });
const FAILED = Object.freeze({ error: "failed" });
const FEATURE_OFF = Object.freeze({ error: "Not found", code: "FEATURE_OFF" });
const DEP_NAMES = Object.freeze(["db", "enabled", "digest", "logAudit", "now", "log", "routesPerDay"]);

const iso = (ms) => new Date(ms).toISOString();
const isoSeconds = (ms) => iso(ms).replace(/\.\d{3}Z$/, "Z");
const isCustomer = (key) => typeof key === "string" && Object.prototype.hasOwnProperty.call(CUSTOMERS, key);
// An error's class for a log line: its message can carry data.
const errorKind = (e) => (e && typeof e.name === "string" && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : "Error");

// ------------------------------------------------------------------ links

const newToken = () => crypto.randomBytes(32).toString("base64url");
const hashToken = (token) => crypto.createHash("sha256").update(String(token), "utf8").digest("hex");

function ensureSchema(db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS ${TABLE} (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			customer TEXT NOT NULL,
			token_hash TEXT NOT NULL UNIQUE,
			created_at TEXT NOT NULL,
			created_by TEXT NOT NULL DEFAULT '',
			revoked_at TEXT NOT NULL DEFAULT '',
			revoked_by TEXT NOT NULL DEFAULT '',
			last_used_at TEXT NOT NULL DEFAULT ''
		)
	`);
	// One active link per customer: a new one revokes the old in the same transaction.
	db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_${TABLE}_active ON ${TABLE}(customer) WHERE revoked_at = ''`);
}

// The active link a token opens, or null. Every active link is compared, each in
// constant time, so how long a refusal takes says nothing about a stored hash.
function findLink(db, token) {
	if (typeof token !== "string" || !TOKEN_RE.test(token)) return null;
	const want = Buffer.from(hashToken(token), "hex");
	let found = null;
	for (const row of db.prepare(`SELECT id, customer, token_hash FROM ${TABLE} WHERE revoked_at = ''`).all()) {
		const have = Buffer.from(String(row.token_hash), "hex");
		const same = have.length === want.length && crypto.timingSafeEqual(have, want);
		if (same && !found && isCustomer(row.customer)) found = { id: row.id, customer: row.customer };
	}
	return found;
}

const linkActive = (db, id) => Boolean(db.prepare(`SELECT 1 AS one FROM ${TABLE} WHERE id = ? AND revoked_at = ''`).get(id));

function touch(db, link, nowMs) {
	db.prepare(`UPDATE ${TABLE} SET last_used_at = ? WHERE id = ? AND revoked_at = '' AND (last_used_at = '' OR last_used_at <= ?)`)
		.run(iso(nowMs), link.id, iso(nowMs - LAST_USED_EVERY_MS));
}

// A new link for `customer`, revoking its active one in the same transaction.
// The token is answered once, here: only its hash is kept.
function createLink(db, customer, by, nowMs) {
	if (!isCustomer(customer)) throw new Error("customer-track-links: unknown customer");
	const token = newToken();
	const at = iso(nowMs);
	const who = String(by || "").slice(0, 100);
	const made = db.transaction(() => {
		const revoked = db.prepare(`SELECT id FROM ${TABLE} WHERE customer = ? AND revoked_at = '' ORDER BY id`).all(customer).map((r) => r.id);
		db.prepare(`UPDATE ${TABLE} SET revoked_at = ?, revoked_by = ? WHERE customer = ? AND revoked_at = ''`).run(at, who, customer);
		const id = Number(db.prepare(`INSERT INTO ${TABLE} (customer, token_hash, created_at, created_by) VALUES (?, ?, ?, ?)`)
			.run(customer, hashToken(token), at, who).lastInsertRowid);
		return { id, revoked };
	})();
	return { ...made, token };
}

function revokeLink(db, id, by, nowMs) {
	return db.prepare(`UPDATE ${TABLE} SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at = ''`)
		.run(iso(nowMs), String(by || "").slice(0, 100), id).changes === 1;
}

const LINK_COLUMNS = "id, customer, created_at, created_by, revoked_at, revoked_by, last_used_at";
const linkRow = (db, id) => db.prepare(`SELECT ${LINK_COLUMNS} FROM ${TABLE} WHERE id = ?`).get(id) || null;
// A link as the admin page sees it: never its hash.
function linkView(row) {
	return {
		id: row.id,
		customer: row.customer,
		customerName: isCustomer(row.customer) ? CUSTOMERS[row.customer].name : "",
		active: row.revoked_at === "",
		createdAt: row.created_at || null,
		createdBy: row.created_by || null,
		revokedAt: row.revoked_at || null,
		revokedBy: row.revoked_by || null,
		lastUsedAt: row.last_used_at || null,
	};
}
function listLinks(db, customer, limit = LIST_LIMIT) {
	return db.prepare(`SELECT ${LINK_COLUMNS} FROM ${TABLE} WHERE customer = ? ORDER BY id DESC LIMIT ?`).all(customer, limit).map(linkView);
}

// ------------------------------------------------------------------ the page

// One digest row as the page serves it: the digest's cells as they are, and the
// position, stale mark and fix age only for a status in `classes`.
function pageRow(row, classes = POSITION_CLASSES) {
	const r = row && typeof row === "object" ? row : {};
	const cells = {};
	for (const [k] of D.COLUMNS) cells[k] = r.cells && r.cells[k] != null ? String(r.cells[k]) : D.UPDATE_TO_FOLLOW;
	const shown = classes.includes(r.statusClass);
	if (!shown) cells.location = D.UPDATE_TO_FOLLOW;
	const p = r.position;
	const placed = shown && cells.location !== D.UPDATE_TO_FOLLOW && Boolean(p) && Number.isFinite(p.lat) && Number.isFinite(p.lng);
	return {
		cells,
		statusClass: r.statusClass,
		late: r.late === true,
		stale: shown && r.stale === true,
		fixAgeMinutes: shown && Number.isFinite(r.fixAgeMs) && r.fixAgeMs >= 0 ? Math.floor(r.fixAgeMs / MIN_MS) : null,
		position: placed ? { lat: p.lat, lng: p.lng } : null,
		trackUrl: LOAD_NUMBER_RE.test(cells.load) ? `/track/${cells.load}` : null,
	};
}

function pageBody(digest, builtAtMs, classes = POSITION_CLASSES) {
	return {
		updatedAt: isoSeconds(builtAtMs),
		refreshSeconds: REFRESH_SECONDS,
		note: NOTE,
		columns: D.COLUMNS.map(([k, label]) => [k, label]),
		rows: (Array.isArray(digest && digest.rows) ? digest.rows : []).map((r) => pageRow(r, classes)),
	};
}

const pointKey = (p) => `${Number(p.latitude).toFixed(4)},${Number(p.longitude).toFixed(4)}`;

// The page's Google Routes legs (build()'s `leg`): each reused for `reuseMs`, at most
// `perDay` calls a business day. A reused truck leg keeps its routed arrival (its
// minutes shrink as time passes), so the ETA doesn't drift later between calls.
function createLegReuse({ reuseMs = LEG_REUSE_MS, perDay = ROUTES_PER_DAY, dayOf = appDay } = {}) {
	const kept = new Map();
	let day = "";
	let asked = 0;
	return async function pageLeg(c, ask) {
		const key = [c.loadNumber, c.name, c.fromTruck ? `truck ${c.unit}` : pointKey(c.from), pointKey(c.to)].join("\u0000");
		const hit = kept.get(key);
		const age = hit ? c.nowMs - hit.atMs : NaN;
		if (hit && age >= 0 && age < reuseMs) {
			if (!hit.leg || !c.fromTruck) return hit.leg;
			return { minutes: Math.max(0, hit.leg.minutes - age / MIN_MS), miles: hit.leg.miles };
		}
		const today = dayOf(c.nowMs);
		if (today !== day) {
			day = today;
			asked = 0;
			for (const [k, v] of kept) if (c.nowMs - v.atMs >= reuseMs) kept.delete(k);
		}
		if (asked >= perDay) return null;
		asked++;
		const leg = await ask();
		kept.set(key, { atMs: c.nowMs, leg });
		return leg;
	};
}

// ------------------------------------------------------------------ the routes

function create(deps) {
	const d = deps && typeof deps === "object" ? deps : {};
	for (const k of Object.keys(d)) {
		if (!DEP_NAMES.includes(k)) throw new Error(`customer-track-links: ${String(k).slice(0, 40)} is not a dependency of this module`);
	}
	const { db, digest, logAudit } = d;
	if (!db || typeof db.prepare !== "function") throw new Error("customer-track-links: db is required");
	if (!digest || typeof digest.build !== "function" || typeof digest.denyHits !== "function") {
		throw new Error("customer-track-links: digest (lib/eta-digest-job.js create()) is required");
	}
	if (typeof logAudit !== "function") throw new Error("customer-track-links: logAudit is required");
	const enabled = d.enabled === true;
	const clock = typeof d.now === "function" ? d.now : () => Date.now();
	const log = d.log || console;
	const legs = createLegReuse({ perDay: Number.isInteger(d.routesPerDay) && d.routesPerDay >= 0 ? d.routesPerDay : ROUTES_PER_DAY });
	ensureSchema(db);
	if (!enabled) {
		log.log("[customer-track-link] off (CUSTOMER_TRACK_LINK_ENABLED): every tracking link answers 404");
	} else if (!digest.denyListLoaded && db.prepare(`SELECT 1 AS one FROM ${TABLE} WHERE revoked_at = ''`).get()) {
		log.warn("[customer-track-link] a tracking link is active but the CHR deny list is not loaded: it answers 503 until it is");
	}

	// Customer -> its last answer { atMs, status, body }, and the build under way.
	const cache = new Map();
	const building = new Map();

	async function buildFor(customer) {
		const atMs = clock();
		const built = await digest.build(atMs, { leg: legs });
		const body = pageBody(built, atMs);
		// The digest's own hold, then the whole answer against the deny list: it carries
		// coordinates and times that the digest's copies don't.
		const held = !built || !built.flags || built.flags.held === true || digest.denyHits(JSON.stringify(body));
		const answer = held ? { status: 503, body: UNAVAILABLE } : { status: 200, body };
		cache.set(customer, { atMs, ...answer });
		return answer;
	}
	function answerFor(customer) {
		let p = building.get(customer);
		if (!p) {
			p = buildFor(customer).finally(() => building.delete(customer));
			building.set(customer, p);
		}
		return p;
	}

	async function customerFleetTrack(req, res) {
		res.set("Cache-Control", "no-store");
		res.set("X-Robots-Tag", "noindex, nofollow");
		if (!enabled) return res.status(404).json(NOT_FOUND);
		// Every database read sits in a try: Express 4 doesn't catch an async handler's throw, and
		// with no unhandledRejection handler a database fault here would end the whole process.
		let link;
		try {
			// The header only: a token in a query string would reach access logs.
			link = findLink(db, req.get(TOKEN_HEADER));
		} catch (e) {
			log.error(`[customer-track-link] a link could not be read (${errorKind(e)})`);
			return res.status(500).json(FAILED);
		}
		if (!link) return res.status(404).json(NOT_FOUND);
		const nowMs = clock();
		try {
			touch(db, link, nowMs);
		} catch (e) {
			log.error(`[customer-track-link] a link's last use could not be recorded (${errorKind(e)})`);
		}
		if (!digest.denyListLoaded) return res.status(503).json(UNAVAILABLE);
		const hit = cache.get(link.customer);
		if (hit && nowMs - hit.atMs >= 0 && nowMs - hit.atMs < PAGE_CACHE_MS) return res.status(hit.status).json(hit.body);
		let answer;
		try {
			answer = await answerFor(link.customer);
		} catch (e) {
			log.error(`[customer-track-link] the page could not be built (${errorKind(e)})`);
			return res.status(500).json(FAILED);
		}
		// Revoked while the page was being built: refused like any revoked link.
		let active;
		try {
			active = linkActive(db, link.id);
		} catch (e) {
			log.error(`[customer-track-link] a link could not be re-read (${errorKind(e)})`);
			return res.status(500).json(FAILED);
		}
		if (!active) return res.status(404).json(NOT_FOUND);
		return res.status(answer.status).json(answer.body);
	}

	function mount(app, { requireRole, refuseCrossOrigin, publicLimiter } = {}) {
		if (typeof requireRole !== "function") throw new Error("customer-track-links: mount needs requireRole");
		if (typeof refuseCrossOrigin !== "function") throw new Error("customer-track-links: mount needs refuseCrossOrigin");
		if (typeof publicLimiter !== "function") throw new Error("customer-track-links: mount needs publicLimiter");
		// The limiter runs before the token is read, so a client guessing tokens is stopped first.
		app.get(PUBLIC_PATH, publicLimiter, customerFleetTrack);
		// The fleet page's HTML, which the SPA catch-all sends next, stays out of search indexes.
		app.get(PAGE_PATH, function fleetTrackPageHeaders(req, res, next) {
			res.set("X-Robots-Tag", "noindex, nofollow");
			next();
		});

		const superAdmin = requireRole("Super Admin");
		const flagGate = function customerTrackLinkFlagGate(req, res, next) {
			return enabled ? next() : res.status(404).json(FEATURE_OFF);
		};
		const actor = (req) => String((req.session && req.session.user && req.session.user.username) || "");
		const customer = CUSTOMERS.chr;

		app.get(ADMIN_PATH, superAdmin, flagGate, function customerTrackLinksList(req, res) {
			try {
				const links = listLinks(db, customer.key);
				return res.json({
					enabled: true,
					customer: { key: customer.key, name: customer.name },
					denyListLoaded: digest.denyListLoaded === true,
					active: links.find((l) => l.active) || null,
					links,
				});
			} catch (e) {
				log.error(`[customer-track-link] the links could not be read (${errorKind(e)})`);
				return res.status(500).json({ error: "The links could not be read.", code: "LINKS_READ_FAILED" });
			}
		});

		// Create, or with { regenerate: true } replace the active link. The answer is the only
		// time the token is shown, so it is never cached.
		app.post(ADMIN_PATH, superAdmin, refuseCrossOrigin, flagGate, function customerTrackLinkCreate(req, res) {
			res.set("Cache-Control", "no-store");
			const body = req.body && typeof req.body === "object" ? req.body : {};
			if (!isCustomer(body.customer)) return res.status(400).json({ error: "Unknown customer.", code: "UNKNOWN_CUSTOMER" });
			try {
				const active = db.prepare(`SELECT id FROM ${TABLE} WHERE customer = ? AND revoked_at = ''`).get(body.customer);
				if (active && body.regenerate !== true) {
					return res.status(409).json({ error: "This customer already has a link. Regenerate it to replace it.", code: "LINK_EXISTS" });
				}
				const made = createLink(db, body.customer, actor(req), clock());
				const name = CUSTOMERS[body.customer].name;
				const regenerated = made.revoked.length > 0;
				logAudit(req, regenerated ? "customer_track_link_regenerate" : "customer_track_link_create", "customer_track_link", String(made.id),
					regenerated ? `${name} tracking link ${made.id} created; link ${made.revoked.join(", ")} revoked` : `${name} tracking link ${made.id} created`);
				return res.status(201).json({ link: linkView(linkRow(db, made.id)), path: `${PAGE_PATH}#${made.token}`, regenerated });
			} catch (e) {
				log.error(`[customer-track-link] a link could not be created (${errorKind(e)})`);
				return res.status(500).json({ error: "The link could not be created.", code: "LINK_WRITE_FAILED" });
			}
		});

		app.post(`${ADMIN_PATH}/:id/revoke`, superAdmin, refuseCrossOrigin, flagGate, function customerTrackLinkRevoke(req, res) {
			const id = /^\d{1,12}$/.test(String(req.params.id)) ? Number(req.params.id) : 0;
			const row = id > 0 ? linkRow(db, id) : null;
			if (!row) return res.status(404).json({ error: "No such link.", code: "LINK_NOT_FOUND" });
			if (row.revoked_at) return res.status(409).json({ error: "This link is already revoked.", code: "ALREADY_REVOKED" });
			try {
				if (!revokeLink(db, id, actor(req), clock())) return res.status(409).json({ error: "This link is already revoked.", code: "ALREADY_REVOKED" });
				const name = isCustomer(row.customer) ? CUSTOMERS[row.customer].name : "A customer";
				logAudit(req, "customer_track_link_revoke", "customer_track_link", String(id), `${name} tracking link ${id} revoked`);
				return res.json({ link: linkView(linkRow(db, id)) });
			} catch (e) {
				log.error(`[customer-track-link] a link could not be revoked (${errorKind(e)})`);
				return res.status(500).json({ error: "The link could not be revoked.", code: "LINK_WRITE_FAILED" });
			}
		});
	}

	return { enabled, mount };
}

module.exports = {
	TABLE,
	CUSTOMERS,
	PUBLIC_PATH,
	PAGE_PATH,
	ADMIN_PATH,
	TOKEN_HEADER,
	TOKEN_RE,
	PAGE_CACHE_MS,
	REFRESH_SECONDS,
	LEG_REUSE_MS,
	ROUTES_PER_DAY,
	LAST_USED_EVERY_MS,
	NOTE,
	POSITION_CLASSES,
	DEP_NAMES,
	newToken,
	hashToken,
	ensureSchema,
	findLink,
	createLink,
	revokeLink,
	listLinks,
	pageRow,
	pageBody,
	createLegReuse,
	create,
};
