"use strict";
// THE DRIVERS A CUSTOMER'S TRACKING LINK MAY SHOW (lib/customer-track-links.js, its "Trucks
// without a load" list). A Super Admin ticks the company drivers on that customer's contract.
// The list is kept per customer in app_settings (KEY_PREFIX + the customer's key), apart from any
// one link, so a Regenerate keeps it.
//
// No list saved, or the list cleared: every driver, as before the list existed. A list saved: a
// truck without a load is listed only while one of its drivers is on it, and names only those
// drivers. A stored value that can't be read lists no truck at all (the page says the list is
// unavailable), never every driver. The loads table is never narrowed: it lists the customer's
// own loads, whoever drives them.
//
// A name is kept in Unicode NFC as the page would show it (lib/fleet-track-detail.js
// driverNameOf(), the rule every listed driver's name passes) and compared after NFC as
// server.js normalizeDriverName() compares names; scripts/test-customer-track-link.js pins the
// two equal. The picker's choices are the drivers directory's active drivers, spelled as
// lib/fleet-track-idle.js spells a listed driver; a save holds only those and names already on
// the list, and the screen gets every listed name in the spelling the picker offers.
// Reads and writes app_settings and reads drivers_directory; nothing else.

const { driverNameOf } = require("./fleet-track-detail");

const KEY_PREFIX = "customer_track_links.drivers.";
// Far more than the company has drivers: a longer list is refused, never cut.
const MAX_DRIVERS = 500;
const MAX_AUDIT_TEXT = 900;
const EVERY = "every";
const LIST = "list";
const UNREADABLE = "unreadable";
const BODY_KEYS = Object.freeze(["customer", "drivers"]);

const keyOf = (customer) => `${KEY_PREFIX}${customer}`;
// server.js normalizeDriverName(), for any value, after NFC so one name typed two ways is one driver.
const nameKey = (s) => String(s == null ? "" : s).normalize("NFC").trim().toLowerCase().replace(/\s+/g, " ");
// A name as the page would show it, in NFC; null when it isn't one.
const shownName = (raw) => (typeof raw === "string" ? driverNameOf(raw.normalize("NFC")) : null);
const byName = (a, b) => {
	const x = a.toLowerCase();
	const y = b.toLowerCase();
	return x < y ? -1 : x > y ? 1 : 0;
};
const isActive = (status) => String(status == null ? "" : status).trim().toLowerCase() === "active";

// Each entry as the page would show the name, one per driver, in name order; null if any entry isn't one.
function cleanNames(list) {
	const seen = new Map();
	for (const raw of list) {
		const name = shownName(raw);
		if (!name) return null;
		const key = nameKey(name);
		if (!seen.has(key)) seen.set(key, name);
	}
	return [...seen.values()].sort(byName);
}

// A customer's list as stored: { mode, drivers, updatedAt, updatedBy }. mode EVERY (no row, or a
// row cleared to null: drivers null), LIST (drivers: the names) or UNREADABLE (drivers: [], so no
// truck is listed). A read that fails is UNREADABLE too.
function readList(db, customer) {
	let row;
	try {
		row = db.prepare("SELECT value, updated_at, updated_by FROM app_settings WHERE key = ?").get(keyOf(customer));
	} catch {
		return { mode: UNREADABLE, drivers: [], updatedAt: null, updatedBy: null };
	}
	if (!row) return { mode: EVERY, drivers: null, updatedAt: null, updatedBy: null };
	const meta = { updatedAt: row.updated_at || null, updatedBy: row.updated_by || null };
	let v;
	try {
		v = JSON.parse(row.value);
	} catch {
		v = undefined;
	}
	if (v && typeof v === "object" && !Array.isArray(v) && Object.prototype.hasOwnProperty.call(v, "drivers")) {
		if (v.drivers === null) return { mode: EVERY, drivers: null, ...meta };
		const names = Array.isArray(v.drivers) && v.drivers.length <= MAX_DRIVERS ? cleanNames(v.drivers) : null;
		if (names) return { mode: LIST, drivers: names, ...meta };
	}
	return { mode: UNREADABLE, drivers: [], ...meta };
}

// `drivers`: the names (listPatch() checked them) or null for every driver.
function writeList(db, customer, drivers, by, nowMs) {
	db.prepare(`INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
		.run(keyOf(customer), JSON.stringify({ drivers: Array.isArray(drivers) ? drivers : null }), new Date(nowMs).toISOString(), String(by || "").slice(0, 100));
}

// A PUT body -> { customer, drivers } or { error, field }: its own keys only, a known customer, and
// drivers either null (every driver) or at most MAX_DRIVERS names the page could show.
function listPatch(body, isCustomer) {
	if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "Send the driver list as an object.", field: null };
	for (const k of Object.keys(body)) {
		if (!BODY_KEYS.includes(k)) return { error: "That is not a driver list setting.", field: String(k).slice(0, 40) };
	}
	if (typeof isCustomer !== "function" || !isCustomer(body.customer)) return { error: "Unknown customer.", field: "customer" };
	const wrong = { error: "Send drivers as a list of names, or null for every driver.", field: "drivers" };
	if (!Object.prototype.hasOwnProperty.call(body, "drivers")) return wrong;
	if (body.drivers === null) return { customer: body.customer, drivers: null };
	if (!Array.isArray(body.drivers)) return wrong;
	if (body.drivers.length > MAX_DRIVERS) return { error: `A list holds at most ${MAX_DRIVERS} drivers.`, field: "drivers" };
	const names = cleanNames(body.drivers);
	if (!names) return { error: "Each driver is a name as the drivers directory spells it.", field: "drivers" };
	return { customer: body.customer, drivers: names };
}

// The build's trucks without a load ({ available, trucks }) as a customer's list allows them.
function narrowIdle(idle, list) {
	const l = list && typeof list === "object" ? list : {};
	if (l.mode === EVERY) return idle;
	if (l.mode !== LIST || !Array.isArray(l.drivers)) return { available: false };
	if (!idle || idle.available !== true || !Array.isArray(idle.trucks)) return idle;
	const keep = new Set(l.drivers.map(nameKey));
	const trucks = [];
	for (const t of idle.trucks) {
		const names = (t && Array.isArray(t.drivers) ? t.drivers : []).filter((n) => typeof n === "string" && keep.has(nameKey(n)));
		if (names.length) trucks.push({ ...t, drivers: names });
	}
	return { available: true, trucks };
}

// What an answer narrowed by `list` depends on: the page's answer cache keys on it.
function listKey(list) {
	const l = list && typeof list === "object" ? list : {};
	if (l.mode === EVERY) return EVERY;
	if (l.mode === LIST && Array.isArray(l.drivers)) return `${LIST}:${JSON.stringify(l.drivers.map(nameKey).sort())}`;
	return UNREADABLE;
}

// Whether saving `drivers` (null or names) leaves the stored list as it is.
function unchanged(before, drivers) {
	if (drivers === null) return before.mode === EVERY;
	return before.mode === LIST && listKey(before) === listKey({ mode: LIST, drivers });
}

// The picker's choices, one per driver: each active directory driver (its lowest-id row, as
// lib/fleet-track-idle.js picks it) whose name the page could show, plus each listed driver who
// isn't one, marked inactive and spelled as the directory spells it when it still can.
function choices(db, list) {
	const directory = new Map();
	for (const r of db.prepare("SELECT driver_name, status FROM drivers_directory ORDER BY id").all()) {
		const key = nameKey(r.driver_name);
		if (!key || directory.has(key)) continue;
		const name = shownName(r.driver_name);
		directory.set(key, name ? { name, active: isActive(r.status) } : null);
	}
	const out = [...directory.values()].filter((o) => o && o.active);
	const offered = new Set(out.map((o) => nameKey(o.name)));
	for (const name of list && list.mode === LIST ? list.drivers : []) {
		const key = nameKey(name);
		if (offered.has(key)) continue;
		offered.add(key);
		const known = directory.get(key);
		out.push({ name: known ? known.name : name, active: false });
	}
	return out.sort((a, b) => byName(a.name, b.name));
}

// The first of `drivers` that `options` (choices()'s answer) doesn't hold, or null.
function notOffered(drivers, options) {
	const offered = new Set((Array.isArray(options) ? options : []).map((o) => nameKey(o && o.name)));
	return (Array.isArray(drivers) ? drivers : []).find((n) => !offered.has(nameKey(n))) || null;
}

// The Super Admin screen's view of a customer's list: its state and the choices; no token or hash.
// Each listed name comes in the spelling its choice has, so the picker ticks the driver the page shows.
function adminView(db, customer) {
	const list = readList(db, customer);
	const options = choices(db, list);
	const spelling = new Map(options.map((o) => [nameKey(o.name), o.name]));
	const chosen = list.mode === LIST ? list.drivers.map((n) => spelling.get(nameKey(n)) || n).sort(byName) : [];
	return { customer, mode: list.mode, chosen, options, updatedAt: list.updatedAt, updatedBy: list.updatedBy };
}

// The audit line for a change: the states before and after, and who was added or taken off.
function auditText(customerName, before, drivers) {
	const state = (mode, n) => (mode === EVERY ? "every driver" : mode === UNREADABLE ? "unreadable" : `${n} chosen`);
	const from = state(before.mode, before.mode === LIST ? before.drivers.length : 0);
	const to = state(drivers === null ? EVERY : LIST, drivers === null ? 0 : drivers.length);
	const parts = [];
	if (drivers !== null) {
		const had = new Set(before.mode === LIST ? before.drivers.map(nameKey) : []);
		const now = new Set(drivers.map(nameKey));
		const added = drivers.filter((n) => !had.has(nameKey(n)));
		const removed = before.mode === LIST ? before.drivers.filter((n) => !now.has(nameKey(n))) : [];
		if (added.length) parts.push(`added ${added.join(", ")}`);
		if (removed.length) parts.push(`taken off ${removed.join(", ")}`);
	}
	const text = `${customerName} drivers on the tracking link: ${from} -> ${to}${parts.length ? ` (${parts.join("; ")})` : ""}`;
	return text.length > MAX_AUDIT_TEXT ? `${text.slice(0, MAX_AUDIT_TEXT - 3)}...` : text;
}

module.exports = {
	KEY_PREFIX,
	MAX_DRIVERS,
	EVERY,
	LIST,
	UNREADABLE,
	keyOf,
	nameKey,
	readList,
	writeList,
	listPatch,
	narrowIdle,
	listKey,
	unchanged,
	choices,
	notOffered,
	adminView,
	auditText,
};
