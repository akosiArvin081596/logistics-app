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
// is the emergency off-switch: on unless "false", "0", "no" or "off". While it is
// off a Super Admin can still list and revoke links, but not create one.
//
// THE SWITCH "Show driver names and hours of service" (app_settings SETTINGS_KEY,
// off unless a Super Admin turns it on; the env off-switch wins). Off, the table's
// columns are the digest's own and the answer holds no driver name and no hours
// field at all. On, the columns are ON_COLUMNS: the load's own driver (the Job
// Tracking Driver cell the digest reads, as lib/eta-digest.js checks it) in place
// of the unit, and each driver's hours of service from dispatch's ELD source
// (lib/fleet-track-hos.js). A build keeps both; what is served follows the
// switch at the moment of the answer, so turning it off hides the names at once.
//
// THE SWITCH "Show trucks without a load" (showIdleTrucks, beside the first; off
// unless a Super Admin turns it on). On, the answer also holds `idleTrucks`: the
// company's trucks with a driver and no load, each with its city and state, never
// how long ago that place was seen (lib/fleet-track-idle.js decides
// which). Names off, each shows its unit; on, its drivers and their hours clocks
// (never a duty status or the driving flag). The key exists only while the switch
// is on at the answer and the build was made with it on, so an older build never
// shows an empty list it didn't look for. The settings answer's read-only
// dayOffRuleActive says whether the list reads days off at all.
//
// THE DRIVERS EACH CUSTOMER'S LINK SHOWS (lib/customer-track-drivers.js): a list a Super
// Admin keeps per customer, so it outlives a Regenerate, read at the answer as the switches
// are. Once saved, "Trucks without a load" lists only trucks with a driver on it and names
// only those drivers; a list that can't be read lists none. The loads rows are never narrowed.
//
// THE PREVIEW (PREVIEW_PATH, Super Admin only): the answer the customer's active link gets
// now, made by the same steps from the same build, switches and list, recording no use. The
// link itself can't be shown again (only its hash is kept), so this shows what it opens.
//
// WHAT IS SERVED: the columns and each row's cells (the truck's last known town,
// the Job Status, "Not available" for what the digest has not got), status class,
// late mark, and the click panel's values: the fix's coordinates (only for a fix
// the per-load tracker would show, 3 hours at most: lib/eld-position.js
// publicTrackShowsFix()), moving or stopped, the on-time verdict, the stops' towns
// and appointments and the legs' lines (lib/fleet-track-detail.js detailOf()), and a
// link to the load's own tracker. Never a fix's age or a stale mark, a phone, a
// rate, a note cell, a reason, an internal flag or a Job Tracking cell as it is.
// No deny list, a digest the email would hold, or a deny-list hit anywhere in the
// answer: 503.
//
// SPEND: the page is built at most once a minute for every viewer (one build at
// a time, the answer cached 60 seconds); a Google Routes leg from the truck is
// reused for 10 minutes, one between stops for 60, and at most ROUTES_PER_DAY are
// asked for a business day, counted in server_state so a restart doesn't start the
// day again. Past that a leg reads "Not available", as the page shows any leg the
// digest has no route for.
// The legs' lines come from those same answers: they ask for nothing more.
//
// THE LOAD'S OWN PAGE (GET /api/public/track/:loadId, through lib/load-track-links.js)
// asks two things of this link, and neither is ever served by this module's routes:
// listedDriver(), the driver's name that page may show when it was opened from this
// link (its token, the names switch on, a load the link's answer lists: the name that
// row shows); and sharedLeg(), the In Transit leg behind a listed row's ETA, from a
// build under two minutes old, so the page shows the table's ETA. Neither asks Google
// for anything.

const crypto = require("crypto");
const D = require("./eta-digest");
const eldPosition = require("./eld-position");
const { hoursView, NOT_AVAILABLE_TEXT } = require("./fleet-track-hos");
const { POLYLINE_RE } = require("./polyline");
const { detailOf } = require("./fleet-track-detail");
const { NO_LOAD, LOCATION_NOT_AVAILABLE: NOT_AVAILABLE_LOCATION } = require("./fleet-track-idle");
const driverList = require("./customer-track-drivers");
const { appDay, appTimeZone } = require("./app-time");

const TABLE = "customer_track_links";
const CUSTOMERS = Object.freeze({ chr: Object.freeze({ key: "chr", name: "C.H. Robinson" }) });
const PUBLIC_PATH = "/api/public/fleet-track";
const PAGE_PATH = "/track-fleet";
const ADMIN_PATH = "/api/admin/customer-track-links";
const SETTINGS_PATH = `${ADMIN_PATH}/settings`;
const DRIVERS_PATH = `${ADMIN_PATH}/drivers`;
const PREVIEW_PATH = `${ADMIN_PATH}/preview`;
const SETTINGS_KEY = "customer_track_links.settings";
const NOTIFY_DOMAIN = "customer-track-links";
const TOKEN_HEADER = "X-Fleet-Track-Token";
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const MIN_MS = 60 * 1000;
const PAGE_CACHE_MS = MIN_MS;
const REFRESH_SECONDS = 60;
const LEG_REUSE_MS = 10 * MIN_MS;
// A leg between a load's own stops: neither end moves, only the traffic does.
const FIXED_LEG_REUSE_MS = 60 * MIN_MS;
const ROUTES_PER_DAY = 1000;
// The server_state row holding the day's count of those calls: { day, asked }.
const ROUTES_DAY_KEY = "customer_track_links.routes_day";
// A link's last use is written at most this often: otherwise every answer would write.
const LAST_USED_EVERY_MS = 5 * MIN_MS;
// The load's own page shares a build's leg only this long: while the link is open it is rebuilt each minute.
const SHARED_LEG_MAX_AGE_MS = 2 * PAGE_CACHE_MS;
const LIST_LIMIT = 10;
const NOTE = "ETAs don't include required breaks.";
const DRIVER_TO_FOLLOW = "Driver to follow";
// What the page shows for a value the digest has not got (the email's "Update to follow").
const PAGE_NOT_AVAILABLE = "Not available";
// The table with the switch on, in this order.
const ON_COLUMNS = Object.freeze([
	["load", "Load #"], ["driver", "Driver"], ["location", "Current location"], ["status", "Status"],
	["miles", "Miles remaining"], ["eta", "ETA"], ["hos", "Hours of service"],
]);
const DEFAULT_SETTINGS = Object.freeze({ showDriverAndHours: false, showIdleTrucks: false });
// The switches, each with the fixed words its audit line uses.
const SWITCHES = Object.freeze([
	["showDriverAndHours", "Show driver names and hours of service"],
	["showIdleTrucks", "Show trucks without a load"],
]);
const SWITCH_KEYS = Object.freeze(SWITCHES.map(([k]) => k));
// An idle row's keys, in this order: names off, then names on. Never how long ago a place was seen.
const IDLE_KEYS = Object.freeze(["unit", "location", "status"]);
const IDLE_ON_KEYS = Object.freeze(["driver", "location", "status", "hos"]);
// The statuses whose truck position the page shows (the location cell and the map
// marker), as the digest's classes: not_started is Dispatched and Assigned, pre_pickup
// Heading to Shipper, at_pickup At Shipper and Loading. Narrow it here; nothing else decides.
const POSITION_CLASSES = Object.freeze(["in_transit", "at_pickup", "pre_pickup", "not_started"]);
// The panel's lines: from the truck (to_receiver, to_shipper), or the shipper to the receiver.
const ROUTE_LEGS = Object.freeze(["to_receiver", "to_shipper", "loaded"]);
const LOAD_NUMBER_RE = /^\d{9}$/;
const NOT_FOUND = Object.freeze({ error: "not_found" });
const UNAVAILABLE = Object.freeze({ error: "unavailable" });
const FAILED = Object.freeze({ error: "failed" });
const FEATURE_OFF = Object.freeze({ error: "Not found", code: "FEATURE_OFF" });
const NO_ACTIVE_LINK = Object.freeze({ error: "This customer has no active link.", code: "NO_ACTIVE_LINK" });
const DEP_NAMES = Object.freeze(["db", "enabled", "digest", "hos", "idle", "logAudit", "notifyChange", "now", "log", "routesPerDay"]);

const iso = (ms) => new Date(ms).toISOString();
const isoSeconds = (ms) => iso(ms).replace(/\.\d{3}Z$/, "Z");
const isCustomer = (key) => typeof key === "string" && Object.prototype.hasOwnProperty.call(CUSTOMERS, key);
// An error's class for a log line: its message can carry data.
const errorKind = (e) => (e && typeof e.name === "string" && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : "Error");
const textOrNull = (v) => (typeof v === "string" && v ? v : null);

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
// The customer's active link as findLink() answers one (never its hash), or null: the preview's.
const activeLinkOf = (db, customer) => db.prepare(`SELECT id, customer FROM ${TABLE} WHERE customer = ? AND revoked_at = '' ORDER BY id DESC LIMIT 1`).get(customer) || null;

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

// ------------------------------------------------------------------ the switch

// The switches as stored, with who set one last. Anything unreadable reads as off.
function readSettings(db) {
	try {
		const row = db.prepare("SELECT value, updated_at, updated_by FROM app_settings WHERE key = ?").get(SETTINGS_KEY);
		const v = row ? JSON.parse(row.value) : null;
		const out = {};
		for (const k of SWITCH_KEYS) out[k] = Boolean(v && typeof v === "object" && v[k] === true);
		return { ...out, updatedAt: (row && row.updated_at) || null, updatedBy: (row && row.updated_by) || null };
	} catch {
		return { ...DEFAULT_SETTINGS, updatedAt: null, updatedBy: null };
	}
}

// Both switches are written each time, so a change to one keeps the other as stored.
function writeSettings(db, settings, by, nowMs) {
	const s = settings && typeof settings === "object" ? settings : {};
	const value = {};
	for (const k of SWITCH_KEYS) value[k] = s[k] === true;
	db.prepare(`INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
		.run(SETTINGS_KEY, JSON.stringify(value), iso(nowMs), String(by || "").slice(0, 100));
}

// A settings body -> { patch } or { error, field }: its own keys only, each a switch, each true or false.
function settingsPatch(body) {
	if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "Send the settings as an object.", field: null };
	const keys = Object.keys(body);
	if (!keys.length) return { error: "Send showDriverAndHours or showIdleTrucks as true or false.", field: null };
	const patch = {};
	for (const k of keys) {
		if (!SWITCH_KEYS.includes(k)) return { error: "That is not a tracking link setting.", field: String(k).slice(0, 40) };
		if (typeof body[k] !== "boolean") return { error: "The switch is true or false.", field: k };
		patch[k] = body[k];
	}
	return { patch };
}

// ------------------------------------------------------------------ the page

// One digest row as the page serves it. `names`: the switch is on, so the row
// carries its driver and hours (`hours(name)` answers lib/fleet-track-hos.js
// hoursView()); off, neither key exists. The town and moving or stopped only for
// a status in `classes` and a fix the town rule shows (72 hours); the position
// (a point) only within the per-load tracker's window. No fix age and no stale
// mark are served: the customer sees where the truck is, not how long ago. The
// Status cell is the Job Status as the dashboard writes it (the email keeps its
// "Assigned" group). A value the digest has not got reads "Not available"; no
// town reads "Location not available".
function pageRow(row, classes = POSITION_CLASSES, { names = false, hours = null } = {}) {
	const r = row && typeof row === "object" ? row : {};
	const det = r.detail && typeof r.detail === "object" ? r.detail : null;
	const digestCells = {};
	for (const [k] of D.COLUMNS) digestCells[k] = r.cells && r.cells[k] != null ? String(r.cells[k]) : D.UPDATE_TO_FOLLOW;
	const shown = classes.includes(r.statusClass);
	const ageMs = Number.isFinite(r.fixAgeMs) && r.fixAgeMs >= 0 ? r.fixAgeMs : null;
	const placeShown = shown && ageMs !== null && eldPosition.lastKnownPlaceShows(ageMs);
	const inWindow = shown && ageMs !== null && eldPosition.publicTrackShowsFix(ageMs);
	const townShown = placeShown && digestCells.location !== D.UPDATE_TO_FOLLOW;
	// The panel's fix, or (a row built without the panel) the location cell's own.
	const p = det ? det.fix : (townShown ? r.position : null);
	const placed = inWindow && Boolean(p) && Number.isFinite(p.lat) && Number.isFinite(p.lng);
	const notes = digestCells.notes === D.UPDATE_TO_FOLLOW ? "" : digestCells.notes;
	const pageCells = {};
	for (const [k, v] of Object.entries(digestCells)) pageCells[k] = v === D.UPDATE_TO_FOLLOW ? PAGE_NOT_AVAILABLE : v;
	pageCells.location = townShown ? digestCells.location : NOT_AVAILABLE_LOCATION;
	pageCells.notes = notes;
	if (typeof r.jobStatus === "string" && D.JOB_STATUSES.includes(r.jobStatus)) pageCells.status = r.jobStatus;
	const driver = det ? textOrNull(det.driver) : null;
	const hos = names ? (typeof hours === "function" && driver ? hours(driver) : { available: false, text: NOT_AVAILABLE_TEXT }) : null;
	const cells = names
		? { load: pageCells.load, driver: driver || DRIVER_TO_FOLLOW, location: pageCells.location, status: pageCells.status, miles: pageCells.miles, eta: pageCells.eta, hos: hos.text }
		: pageCells;
	// A line from the truck starts at its fix, so it is served only where the point itself is (3 hours).
	const route = (det && Array.isArray(det.route) ? det.route : [])
		.filter((l) => l && ROUTE_LEGS.includes(l.leg) && (l.leg === "loaded" || inWindow) && typeof l.path === "string" && POLYLINE_RE.test(l.path))
		.map((l) => ({ leg: l.leg, path: l.path }));
	const out = {
		cells,
		statusClass: r.statusClass,
		late: r.late === true,
		position: placed ? { lat: p.lat, lng: p.lng } : null,
		movement: placeShown && det && (det.movement === "moving" || det.movement === "stopped") ? det.movement : null,
		onTime: det && typeof det.onTime === "boolean" ? det.onTime : null,
		notes,
		origin: det ? textOrNull(det.origin) : null,
		destination: det ? textOrNull(det.destination) : null,
		pickupAppointment: det ? textOrNull(det.pickupAppointment) : null,
		deliveryAppointment: det ? textOrNull(det.deliveryAppointment) : null,
		route,
		trackUrl: LOAD_NUMBER_RE.test(digestCells.load) ? `/track/${digestCells.load}` : null,
	};
	if (names) {
		out.driver = cells.driver;
		out.hos = hos.available === true
			? {
				available: true, text: hos.text, needsBreak: hos.needsBreak === true, needsReset: hos.needsReset === true,
				drive: textOrNull(hos.drive), shift: textOrNull(hos.shift), cycle: textOrNull(hos.cycle),
				dutyStatus: textOrNull(hos.dutyStatus), driving: typeof hos.driving === "boolean" ? hos.driving : null,
			}
			: { available: false, text: NOT_AVAILABLE_TEXT };
	}
	return out;
}

// An hours answer cut to the clocks: never the duty status or the driving flag.
function clocksOnly(h) {
	if (!h || h.available !== true) return { available: false, text: NOT_AVAILABLE_TEXT };
	return {
		available: true, text: String(h.text || ""), needsBreak: h.needsBreak === true, needsReset: h.needsReset === true,
		drive: textOrNull(h.drive), shift: textOrNull(h.shift), cycle: textOrNull(h.cycle),
	};
}

// One truck without a load as the page serves it (lib/fleet-track-idle.js checked each
// value). Names off: its unit. On: its drivers in name order in place of the unit, and
// the hours of its one driver (a truck with two shows none rather than guess whose).
// The place's age decided which place shows; it is not served.
function idleRow(t, { names = false, hours = null } = {}) {
	const r = t && typeof t === "object" ? t : {};
	const location = typeof r.location === "string" && r.location ? r.location : NOT_AVAILABLE_LOCATION;
	const status = typeof r.status === "string" && r.status ? r.status : NO_LOAD;
	if (!names) return { unit: typeof r.unit === "string" && r.unit && r.unit !== D.UPDATE_TO_FOLLOW ? r.unit : PAGE_NOT_AVAILABLE, location, status };
	const drivers = (Array.isArray(r.drivers) ? r.drivers : []).filter((n) => typeof n === "string" && n);
	const h = drivers.length === 1 && typeof hours === "function" ? hours(drivers[0]) : null;
	return { driver: drivers.length ? drivers.join(" / ") : DRIVER_TO_FOLLOW, location, status, hos: clocksOnly(h) };
}

// `idle`: the build's trucks without a load ({ available, trucks }), served only when given.
function pageBody(digest, builtAtMs, classes = POSITION_CLASSES, opts = {}) {
	const names = opts && opts.names === true;
	const body = {
		updatedAt: isoSeconds(builtAtMs),
		refreshSeconds: REFRESH_SECONDS,
		note: NOTE,
		columns: (names ? ON_COLUMNS : D.COLUMNS).map(([k, label]) => [k, label]),
		rows: (Array.isArray(digest && digest.rows) ? digest.rows : []).map((r) => pageRow(r, classes, { names, hours: opts && opts.hours })),
	};
	const idle = opts && opts.idle && typeof opts.idle === "object" ? opts.idle : null;
	if (idle) {
		const available = idle.available === true && Array.isArray(idle.trucks);
		body.idleTrucks = { available, rows: available ? idle.trucks.map((t) => idleRow(t, { names, hours: opts.hours })) : [] };
	}
	return body;
}

// The leg behind an In Transit row's ETA cell, as the load's own page may show it:
// { minutes, miles, stopped, onTime, atMs, fixAtMs } (atMs: the build's clock the
// minutes count from), or null. The cell's own rule (lib/eta-digest.js): a fix that may
// give an ETA, a routed leg, stopped on evidence, and only "late" for a stopped truck.
function sharedLegOf(page, row) {
	const p = page && typeof page === "object" ? page : {};
	const r = row && typeof row === "object" ? row : {};
	const fix = p.fix && typeof p.fix === "object" ? p.fix : null;
	const leg = p.legs && typeof p.legs === "object" ? p.legs.delivery : null;
	const ageMs = Number.isFinite(r.fixAgeMs) && r.fixAgeMs >= 0 ? r.fixAgeMs : null;
	if (r.statusClass !== "in_transit" || !fix || !leg || ageMs === null || !D.etaFromFixAge(ageMs, fix)) return null;
	const minutes = Number(leg.minutes);
	const miles = Number(leg.miles);
	if (!Number.isFinite(minutes) || minutes < 0 || !Number.isFinite(miles) || miles < 0) return null;
	const atMs = Number(fix.atMs) + ageMs;
	return { minutes, miles, stopped: D.truckStopped(fix, atMs), onTime: p.onTime === true || p.onTime === false ? p.onTime : null, atMs, fixAtMs: Number(fix.atMs) };
}

const pointKey = (p) => `${Number(p.latitude).toFixed(4)},${Number(p.longitude).toFixed(4)}`;

// The day's Routes count in server_state, one row. read() answers null when the row can't be
// read; neither ever throws, and each failure is logged once. Prepared at each use:
// server_state is another module's table.
function routesDayCount({ db, log }) {
	const failed = new Set();
	const fail = (what, e) => {
		if (failed.has(what)) return;
		failed.add(what);
		log.error(`[customer-track-link] the day's Routes count could not be ${what} (${errorKind(e)}): this process's own count goes on`);
	};
	return {
		read(day) {
			let value;
			try {
				value = db.prepare("SELECT value FROM server_state WHERE key = ?").get(ROUTES_DAY_KEY)?.value;
			} catch (e) {
				fail("read", e);
				return null;
			}
			try {
				const v = JSON.parse(value);
				return v.day === day && Number.isInteger(v.asked) && v.asked > 0 ? v.asked : 0;
			} catch {
				return 0;
			}
		},
		write(day, asked, nowMs) {
			try {
				db.prepare(`INSERT INTO server_state (key, value, updated_at) VALUES (?, ?, ?)
					ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
					.run(ROUTES_DAY_KEY, JSON.stringify({ day, asked }), isoSeconds(nowMs));
			} catch (e) {
				fail("written", e);
			}
		},
	};
}
const MEMORY_COUNT = Object.freeze({ read: () => 0, write: () => {} });

// The page's Google Routes legs (build()'s `leg`): one from the truck reused for `reuseMs`,
// one between stops for `fixedReuseMs`, and no answer for `reuseMs` either way, so a failure
// doesn't blank a leg for the hour. At most `perDay` calls a business day, kept in `count`;
// while its row can't be read this process counts alone and writes nothing over it, then adds
// its calls to the stored ones. A reused truck leg keeps its routed arrival (its
// minutes shrink as time passes), so the ETA doesn't drift later between calls. A
// stopped truck's leg keeps its minutes: its drive left doesn't count down while it stands.
function createLegReuse({ reuseMs = LEG_REUSE_MS, fixedReuseMs = FIXED_LEG_REUSE_MS, perDay = ROUTES_PER_DAY, dayOf = appDay, count = MEMORY_COUNT } = {}) {
	const kept = new Map();
	let day = "";
	let asked = 0;
	let loaded = false;
	return async function pageLeg(c, ask) {
		const key = [c.loadNumber, c.name, c.fromTruck ? `truck ${c.unit}` : pointKey(c.from), pointKey(c.to)].join("\u0000");
		const hit = kept.get(key);
		const age = hit ? c.nowMs - hit.atMs : NaN;
		if (hit && age >= 0 && age < hit.forMs) {
			if (!hit.leg || !c.fromTruck || c.stopped === true) return hit.leg;
			return { ...hit.leg, minutes: Math.max(0, hit.leg.minutes - age / MIN_MS) };
		}
		const today = dayOf(c.nowMs);
		if (today !== day) {
			day = today;
			asked = 0;
			loaded = false;
			for (const [k, v] of kept) if (c.nowMs - v.atMs >= v.forMs) kept.delete(k);
		}
		if (!loaded) {
			const before = count.read(day);
			if (before !== null) {
				loaded = true;
				asked += before;
				if (asked > before) count.write(day, asked, c.nowMs);
			}
		}
		if (asked >= perDay) return null;
		asked++;
		if (loaded) count.write(day, asked, c.nowMs);
		const leg = await ask();
		kept.set(key, { atMs: c.nowMs, leg, forMs: leg && !c.fromTruck ? fixedReuseMs : reuseMs });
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
	if (d.hos !== undefined && (!d.hos || typeof d.hos.snapshot !== "function" || typeof d.hos.prime !== "function")) {
		throw new Error("customer-track-links: hos (lib/fleet-track-hos.js create()) has no snapshot()");
	}
	if (d.idle !== undefined && (!d.idle || typeof d.idle.rows !== "function")) {
		throw new Error("customer-track-links: idle (lib/fleet-track-idle.js create()) has no rows()");
	}
	const enabled = d.enabled === true;
	const hos = d.hos || null;
	const idle = d.idle || null;
	const notifyChange = typeof d.notifyChange === "function" ? d.notifyChange : () => {};
	const clock = typeof d.now === "function" ? d.now : () => Date.now();
	const log = d.log || console;
	const legs = createLegReuse({ perDay: Number.isInteger(d.routesPerDay) && d.routesPerDay >= 0 ? d.routesPerDay : ROUTES_PER_DAY, count: routesDayCount({ db, log }) });
	ensureSchema(db);
	if (!enabled) {
		log.log("[customer-track-link] off (CUSTOMER_TRACK_LINK_ENABLED): every tracking link answers 404");
	} else if (!digest.denyListLoaded && db.prepare(`SELECT 1 AS one FROM ${TABLE} WHERE revoked_at = ''`).get()) {
		log.warn("[customer-track-link] a tracking link is active but the CHR deny list is not loaded: it answers 503 until it is");
	}

	// Customer -> its last build { atMs, held, rows, hours, idle, answers }, and the build under way.
	// `idle` is null when the build didn't look for trucks without a load.
	const cache = new Map();
	const building = new Map();
	// Customer -> when its page started answering 503 (a held digest or a deny-list hit).
	const heldSince = new Map();
	// Bumped by every switch change, so a build begun before one isn't kept.
	let settingsVersion = 0;

	async function buildFor(customer) {
		const atMs = clock();
		const version = settingsVersion;
		const settings = readSettings(db);
		const withHours = settings.showDriverAndHours && hos !== null;
		const withIdle = settings.showIdleTrucks && idle !== null;
		if (withHours) hos.prime();
		const built = await digest.build(atMs, { leg: legs, page: true, ...(withIdle ? { idle } : {}) });
		let hours = null;
		if (withHours) {
			try {
				hours = await hos.snapshot();
			} catch (e) {
				log.error(`[customer-track-link] the hours could not be read (${errorKind(e)})`);
			}
		}
		// Each row's panel values, checked here; the raw `page` inputs go no further.
		const zone = appTimeZone();
		const rows = (built && Array.isArray(built.rows) ? built.rows : []).map((r) => {
			if (!r || typeof r !== "object" || !r.page) return r;
			const { page, ...rest } = r;
			return { ...rest, detail: detailOf(page, { cls: r.statusClass, fixAgeMs: r.fixAgeMs, zone }), shared: sharedLegOf(page, r) };
		});
		const model = {
			atMs,
			held: !built || !built.flags || built.flags.held === true,
			rows,
			hours,
			idle: withIdle && built && built.idle && typeof built.idle === "object" ? built.idle : null,
			answers: new Map(),
		};
		if (version === settingsVersion) cache.set(customer, model);
		return model;
	}
	function modelFor(customer) {
		let p = building.get(customer);
		if (!p) {
			const made = buildFor(customer).finally(() => {
				if (building.get(customer) === made) building.delete(customer);
			});
			p = made;
			building.set(customer, p);
		}
		return p;
	}

	// One fixed line when a customer's page starts or stops answering 503: never a value.
	function noteHeld(customer, held, atMs) {
		if (held && !heldSince.has(customer)) {
			heldSince.set(customer, atMs);
			log.warn("[customer-track-link] the page is held (the digest is held, or the deny list matched the answer): the customer sees \"temporarily unavailable\"");
		} else if (!held && heldSince.has(customer)) {
			heldSince.delete(customer);
			log.log("[customer-track-link] the page is served again");
		}
	}

	// The answer for a build, in the switches' and the customer's driver list's state now.
	// Each state is checked against the deny list once, whole, then kept with the build.
	function answerOf(customer, model, settings, list) {
		const names = settings.showDriverAndHours === true;
		const withIdle = settings.showIdleTrucks === true && model.idle !== null;
		const key = `${names ? "on" : "off"}|${withIdle ? `idle|${driverList.listKey(list)}` : "loads"}`;
		let answer = model.answers.get(key);
		if (!answer) {
			let held = model.held;
			let body = null;
			if (!held) {
				const hours = names ? (name) => hoursView(model.hours, name) : null;
				body = pageBody({ rows: model.rows }, model.atMs, POSITION_CLASSES, { names, hours, ...(withIdle ? { idle: driverList.narrowIdle(model.idle, list) } : {}) });
				held = digest.denyHits(JSON.stringify(body));
			}
			answer = held ? { status: 503, body: UNAVAILABLE } : { status: 200, body };
			model.answers.set(key, answer);
		}
		noteHeld(customer, answer.status === 503, model.atMs);
		return answer;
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
		return answerFor(link, res, { recordUse: true, gone: NOT_FOUND, stillActive: () => linkActive(db, link.id) });
	}

	// What `link`'s page answers: the public route's after its token check, and the preview's
	// for the active link (which records no use). `stillActive()` is asked again after a build,
	// and `gone` is the 404 when it says no.
	async function answerFor(link, res, { recordUse, gone, stillActive }) {
		const nowMs = clock();
		if (recordUse) {
			try {
				touch(db, link, nowMs);
			} catch (e) {
				log.error(`[customer-track-link] a link's last use could not be recorded (${errorKind(e)})`);
			}
		}
		if (!digest.denyListLoaded) return res.status(503).json(UNAVAILABLE);
		let model = cache.get(link.customer);
		if (!(model && nowMs - model.atMs >= 0 && nowMs - model.atMs < PAGE_CACHE_MS)) {
			try {
				model = await modelFor(link.customer);
			} catch (e) {
				log.error(`[customer-track-link] the page could not be built (${errorKind(e)})`);
				return res.status(500).json(FAILED);
			}
			// Revoked while the page was being built: refused like any revoked link.
			let active;
			try {
				active = stillActive();
			} catch (e) {
				log.error(`[customer-track-link] a link could not be re-read (${errorKind(e)})`);
				return res.status(500).json(FAILED);
			}
			if (!active) return res.status(404).json(gone);
		}
		let answer;
		try {
			answer = answerOf(link.customer, model, readSettings(db), driverList.readList(db, link.customer));
		} catch (e) {
			log.error(`[customer-track-link] the answer could not be made (${errorKind(e)})`);
			return res.status(500).json(FAILED);
		}
		return res.status(answer.status).json(answer.body);
	}

	// Q1, the load's own page opened from this link: the name the link's answer shows for
	// `loadNumber`, only while the token opens an active link, the names switch is on and
	// the answer lists that load; else, or on any fault, null. A build over a minute old
	// is made again, as the link's own route would make it for this token.
	async function listedDriver(token, loadNumber) {
		if (!enabled || typeof loadNumber !== "string" || !LOAD_NUMBER_RE.test(loadNumber)) return null;
		try {
			const link = findLink(db, token);
			if (!link || readSettings(db).showDriverAndHours !== true || !digest.denyListLoaded) return null;
			let model = cache.get(link.customer);
			const nowMs = clock();
			if (!(model && nowMs - model.atMs >= 0 && nowMs - model.atMs < PAGE_CACHE_MS)) {
				model = await modelFor(link.customer);
				if (!linkActive(db, link.id)) return null;
			}
			// The switch and the driver list as they are after the build, as the link's own answer reads them.
			const settings = readSettings(db);
			if (settings.showDriverAndHours !== true) return null;
			const answer = answerOf(link.customer, model, settings, driverList.readList(db, link.customer));
			const row = answer.status === 200 ? answer.body.rows.find((r) => r && r.cells && r.cells.load === loadNumber) : null;
			const name = row ? textOrNull(row.driver) : null;
			return name && name !== DRIVER_TO_FOLLOW ? name : null;
		} catch (e) {
			log.error(`[customer-track-link] the load page's name could not be checked (${errorKind(e)})`);
			return null;
		}
	}

	// One ETA for a listed load wherever it is read: the In Transit leg behind its ETA cell
	// (sharedLegOf()) from a build under SHARED_LEG_MAX_AGE_MS old, else null. Builds and asks
	// nothing, so an open load page never spends a Routes call for the link. Only from a fix
	// that page would show itself (3 hours): it is open to anyone with the load number. The
	// fix's age is read again now: past 2 hours a moving truck's leg is no longer an ETA.
	function sharedLeg(loadNumber) {
		if (!enabled || typeof loadNumber !== "string" || !LOAD_NUMBER_RE.test(loadNumber)) return null;
		const nowMs = clock();
		for (const model of cache.values()) {
			const age = nowMs - model.atMs;
			if (!(age >= 0 && age < SHARED_LEG_MAX_AGE_MS) || model.held) continue;
			const row = model.rows.find((r) => r && r.loadNumber === loadNumber);
			const fixAgeMs = row && row.shared ? nowMs - row.shared.fixAtMs : NaN;
			if (row && row.shared && eldPosition.publicTrackShowsFix(fixAgeMs) && (row.shared.stopped || eldPosition.fixAllowsEta(fixAgeMs))) {
				const { fixAtMs, ...leg } = row.shared;
				return leg;
			}
		}
		return null;
	}

	function mount(app, { requireRole, refuseCrossOrigin, publicLimiter, answerLimiter, previewLimiter } = {}) {
		if (typeof requireRole !== "function") throw new Error("customer-track-links: mount needs requireRole");
		if (typeof refuseCrossOrigin !== "function") throw new Error("customer-track-links: mount needs refuseCrossOrigin");
		if (typeof publicLimiter !== "function") throw new Error("customer-track-links: mount needs publicLimiter");
		if (typeof answerLimiter !== "function") throw new Error("customer-track-links: mount needs answerLimiter");
		if (typeof previewLimiter !== "function") throw new Error("customer-track-links: mount needs previewLimiter");
		// Both limiters run before the token is read, so a client guessing tokens is stopped first;
		// the one counting every request leads, so it counts the refusals too.
		app.get(PUBLIC_PATH, answerLimiter, publicLimiter, customerFleetTrack);
		// The fleet page's HTML, which the SPA catch-all sends next, stays out of search indexes.
		app.get(PAGE_PATH, function fleetTrackPageHeaders(req, res, next) {
			res.set("X-Robots-Tag", "noindex, nofollow");
			next();
		});

		const superAdmin = requireRole("Super Admin");
		// Only a new link waits for the switch: listing and revoking work while it is off.
		const flagGate = function customerTrackLinkFlagGate(req, res, next) {
			return enabled ? next() : res.status(404).json(FEATURE_OFF);
		};
		const actor = (req) => String((req.session && req.session.user && req.session.user.username) || "");
		const customer = CUSTOMERS.chr;
		// Read-only: whether the list leaves out a truck whose drivers are off today (only while driver availability is on).
		const dayOffRuleActive = idle !== null && idle.readsTimeOff === true;
		const settingsView = (s) => ({ showDriverAndHours: s.showDriverAndHours === true, showIdleTrucks: s.showIdleTrucks === true, dayOffRuleActive, updatedAt: s.updatedAt, updatedBy: s.updatedBy });
		// The driver list for the screen, or null when the directory can't be read: the links still list.
		const driversView = () => {
			try {
				return driverList.adminView(db, customer.key);
			} catch (e) {
				log.error(`[customer-track-link] the driver list could not be read (${errorKind(e)})`);
				return null;
			}
		};
		// Open Super Admin screens (the links page, the dashboard's shortcut) read again.
		const tell = () => {
			try {
				notifyChange(NOTIFY_DOMAIN);
			} catch (e) {
				log.error(`[customer-track-link] open screens could not be told (${errorKind(e)})`);
			}
		};

		app.get(ADMIN_PATH, superAdmin, function customerTrackLinksList(req, res) {
			try {
				const links = listLinks(db, customer.key);
				const since = heldSince.get(customer.key);
				return res.json({
					enabled,
					customer: { key: customer.key, name: customer.name },
					denyListLoaded: digest.denyListLoaded === true,
					active: links.find((l) => l.active) || null,
					links,
					settings: settingsView(readSettings(db)),
					drivers: driversView(),
					heldSince: since === undefined ? null : iso(since),
				});
			} catch (e) {
				log.error(`[customer-track-link] the links could not be read (${errorKind(e)})`);
				return res.status(500).json({ error: "The links could not be read.", code: "LINKS_READ_FAILED" });
			}
		});

		// The customer's page as its active link answers it now, for a Super Admin to see. The role
		// gate runs before the limiter; the answer holds no token or hash and records no use.
		app.get(PREVIEW_PATH, superAdmin, previewLimiter, async function customerTrackLinkPreview(req, res) {
			res.set("Cache-Control", "no-store");
			if (!enabled) return res.status(404).json(FEATURE_OFF);
			let link;
			try {
				link = activeLinkOf(db, customer.key);
			} catch (e) {
				log.error(`[customer-track-link] a link could not be read (${errorKind(e)})`);
				return res.status(500).json(FAILED);
			}
			if (!link) return res.status(404).json(NO_ACTIVE_LINK);
			// After a build, whichever link is active by then: a Regenerate meanwhile still has one.
			return answerFor(link, res, { recordUse: false, gone: NO_ACTIVE_LINK, stillActive: () => activeLinkOf(db, customer.key) !== null });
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
				tell();
				return res.status(201).json({ link: linkView(linkRow(db, made.id)), path: `${PAGE_PATH}#${made.token}`, regenerated });
			} catch (e) {
				log.error(`[customer-track-link] a link could not be created (${errorKind(e)})`);
				return res.status(500).json({ error: "The link could not be created.", code: "LINK_WRITE_FAILED" });
			}
		});

		app.post(`${ADMIN_PATH}/:id/revoke`, superAdmin, refuseCrossOrigin, function customerTrackLinkRevoke(req, res) {
			const id = /^\d{1,12}$/.test(String(req.params.id)) ? Number(req.params.id) : 0;
			const row = id > 0 ? linkRow(db, id) : null;
			if (!row) return res.status(404).json({ error: "No such link.", code: "LINK_NOT_FOUND" });
			if (row.revoked_at) return res.status(409).json({ error: "This link is already revoked.", code: "ALREADY_REVOKED" });
			try {
				if (!revokeLink(db, id, actor(req), clock())) return res.status(409).json({ error: "This link is already revoked.", code: "ALREADY_REVOKED" });
				const name = isCustomer(row.customer) ? CUSTOMERS[row.customer].name : "A customer";
				logAudit(req, "customer_track_link_revoke", "customer_track_link", String(id), `${name} tracking link ${id} revoked`);
				tell();
				return res.json({ link: linkView(linkRow(db, id)) });
			} catch (e) {
				log.error(`[customer-track-link] a link could not be revoked (${errorKind(e)})`);
				return res.status(500).json({ error: "The link could not be revoked.", code: "LINK_WRITE_FAILED" });
			}
		});

		// The switches. A change is audited (one line per switch changed), clears the built
		// page (the next answer is built in the new state) and tells open Super Admin screens.
		// A body naming one switch keeps the other as stored.
		app.put(SETTINGS_PATH, superAdmin, refuseCrossOrigin, function customerTrackLinkSettings(req, res) {
			const parsed = settingsPatch(req.body);
			if (parsed.error) return res.status(400).json({ error: parsed.error, code: "INVALID_SETTINGS", field: parsed.field });
			try {
				const before = readSettings(db);
				const next = { ...before, ...parsed.patch };
				const changed = SWITCHES.filter(([k]) => next[k] !== before[k]);
				if (!changed.length) return res.json({ settings: settingsView(before), changed: false });
				writeSettings(db, next, actor(req), clock());
				settingsVersion++;
				cache.clear();
				// A build begun in the old state isn't handed to anyone who asks after the change.
				building.clear();
				const word = (on) => (on ? "on" : "off");
				for (const [k, words] of changed) {
					logAudit(req, "customer_track_link_settings", "customer_track_link", "settings", `${words}: ${word(before[k])} -> ${word(next[k])}`);
				}
				tell();
				return res.json({ settings: settingsView(readSettings(db)), changed: true });
			} catch (e) {
				log.error(`[customer-track-link] the settings could not be saved (${errorKind(e)})`);
				return res.status(500).json({ error: "The setting could not be saved.", code: "SETTINGS_WRITE_FAILED" });
			}
		});

		// A customer's driver list, saved whole, or cleared with null (every driver again). A change
		// is audited with who was added or taken off and tells open screens; the next answer reads it.
		app.put(DRIVERS_PATH, superAdmin, refuseCrossOrigin, function customerTrackLinkDrivers(req, res) {
			const parsed = driverList.listPatch(req.body, isCustomer);
			if (parsed.error) return res.status(400).json({ error: parsed.error, code: "INVALID_DRIVERS", field: parsed.field });
			try {
				const before = driverList.readList(db, parsed.customer);
				// Only a driver the picker offers (an active one) or one already on the list.
				if (driverList.notOffered(parsed.drivers, driverList.choices(db, before))) {
					return res.status(400).json({ error: "Each driver is one the list offers: an active driver, or one already on the list.", code: "INVALID_DRIVERS", field: "drivers" });
				}
				if (driverList.unchanged(before, parsed.drivers)) return res.json({ drivers: driverList.adminView(db, parsed.customer), changed: false });
				driverList.writeList(db, parsed.customer, parsed.drivers, actor(req), clock());
				logAudit(req, "customer_track_link_drivers", "customer_track_link", "drivers", driverList.auditText(CUSTOMERS[parsed.customer].name, before, parsed.drivers));
				tell();
				return res.json({ drivers: driverList.adminView(db, parsed.customer), changed: true });
			} catch (e) {
				log.error(`[customer-track-link] the driver list could not be saved (${errorKind(e)})`);
				return res.status(500).json({ error: "The driver list could not be saved.", code: "DRIVERS_WRITE_FAILED" });
			}
		});
	}

	return { enabled, mount, listedDriver, sharedLeg };
}

module.exports = {
	TABLE,
	CUSTOMERS,
	PUBLIC_PATH,
	PAGE_PATH,
	ADMIN_PATH,
	SETTINGS_PATH,
	DRIVERS_PATH,
	PREVIEW_PATH,
	SETTINGS_KEY,
	NOTIFY_DOMAIN,
	TOKEN_HEADER,
	TOKEN_RE,
	PAGE_CACHE_MS,
	REFRESH_SECONDS,
	LEG_REUSE_MS,
	FIXED_LEG_REUSE_MS,
	ROUTES_PER_DAY,
	LAST_USED_EVERY_MS,
	SHARED_LEG_MAX_AGE_MS,
	NOTE,
	DRIVER_TO_FOLLOW,
	PAGE_NOT_AVAILABLE,
	ON_COLUMNS,
	POSITION_CLASSES,
	SWITCHES,
	IDLE_KEYS,
	IDLE_ON_KEYS,
	DEP_NAMES,
	newToken,
	hashToken,
	ensureSchema,
	findLink,
	createLink,
	revokeLink,
	listLinks,
	readSettings,
	writeSettings,
	settingsPatch,
	pageRow,
	idleRow,
	pageBody,
	sharedLegOf,
	createLegReuse,
	create,
};
