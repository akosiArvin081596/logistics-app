"use strict";
// AI receipt sorting: the in-app switch (Off / Suggest / On) and its settings, kept in
// app_settings and read on each pass and request, so a change applies at once. Ships Off;
// a row that is missing, doesn't parse or holds a bad value reads as the contract's default.
// On is refused (409 SORT_ON_NOT_BUILT) until the wiring hands the pass its On writes.

const { DEFAULT_SETTINGS, MODES } = require("./receipt-sort-contract");

const SETTINGS_KEY = "receiptSort.settings";
const AUDIT_ACTION = "receipt_sort_settings";
const NOTIFY_DOMAIN = "expenses";

const CAP_KEYS = Object.freeze(Object.keys(DEFAULT_SETTINGS.capsCents));
// backlogDays (lead, 2026-12-15): Suggest also sorts Pending receipts filed in the last N days,
// not only those filed after the switch first left Off. Not in the contract yet, so its default is here.
const DEFAULTS = Object.freeze({ ...DEFAULT_SETTINGS, backlogDays: 14 });
// Inclusive bounds the screen may set; a cap is whole cents up to $5,000.
const BOUNDS = Object.freeze({
	cap: [0, 500000],
	defSharePct: [0, 100],
	readsPerPass: [1, 40],
	readsPerDay: [1, 100],
	intervalMin: [15, 360],
	backlogDays: [0, 31],
});
const NUMBER_KEYS = ["defSharePct", "readsPerPass", "readsPerDay", "intervalMin", "backlogDays"];
const PATCH_KEYS = new Set(["mode", "capsCents", ...NUMBER_KEYS]);

const wholeIn = (v, [lo, hi]) => Number.isInteger(v) && v >= lo && v <= hi;
const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);

// A stored value -> full settings: each field kept only when valid, else its default.
function normalize(v) {
	const s = isObject(v) ? v : {};
	const caps = {};
	for (const k of CAP_KEYS) {
		const c = isObject(s.capsCents) ? s.capsCents[k] : undefined;
		caps[k] = wholeIn(c, BOUNDS.cap) ? c : DEFAULTS.capsCents[k];
	}
	const out = { mode: MODES.includes(s.mode) ? s.mode : DEFAULTS.mode, capsCents: caps };
	for (const k of NUMBER_KEYS) out[k] = wholeIn(s[k], BOUNDS[k]) ? s[k] : DEFAULTS[k];
	// When the switch first left Off: the pass sorts only receipts filed after it.
	out.leftOffAt = typeof s.leftOffAt === "string" && Number.isFinite(Date.parse(s.leftOffAt)) ? s.leftOffAt : null;
	return out;
}

// The switch as stored, with who set it last; null when app_settings can't be read.
function readSettings(db) {
	let row;
	try {
		row = db.prepare("SELECT value, updated_at, updated_by FROM app_settings WHERE key = ?").get(SETTINGS_KEY);
	} catch {
		return null;
	}
	let v = null;
	try {
		v = row ? JSON.parse(row.value) : null;
	} catch {
		v = null;
	}
	return { ...normalize(v), updatedAt: (row && row.updated_at) || null, updatedBy: (row && row.updated_by) || null };
}

function writeSettings(db, s, by, nowIso) {
	const value = { mode: s.mode, capsCents: s.capsCents, leftOffAt: s.leftOffAt };
	for (const k of NUMBER_KEYS) value[k] = s[k];
	db.prepare(`INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
		.run(SETTINGS_KEY, JSON.stringify(value), nowIso, String(by || "").slice(0, 100));
}

// A PUT body -> { patch } or { status, code, error }. Any subset of the settings, nothing else.
function settingsPatch(body, { onBuilt = false } = {}) {
	const bad = (error) => ({ status: 400, code: "INVALID_SETTINGS", error });
	if (!isObject(body)) return bad("Send the settings as an object.");
	const keys = Object.keys(body);
	if (!keys.length) return bad("Send at least one setting.");
	const unknown = keys.filter((k) => !PATCH_KEYS.has(k));
	if (unknown.length) return bad(`Unknown setting: ${unknown.slice(0, 3).join(", ").slice(0, 80)}.`);
	const patch = {};
	if ("mode" in body) {
		if (!MODES.includes(body.mode)) return bad("The mode is off, suggest or on.");
		if (body.mode === "on" && !onBuilt) {
			return { status: 409, code: "SORT_ON_NOT_BUILT", error: "On (automatic approvals and Personal lines) is not built yet. Use Suggest." };
		}
		patch.mode = body.mode;
	}
	if ("capsCents" in body) {
		if (!isObject(body.capsCents)) return bad("Send the caps as an object of whole cents.");
		const caps = {};
		for (const [k, c] of Object.entries(body.capsCents)) {
			if (!CAP_KEYS.includes(k)) return bad(`There is no cap for ${String(k).slice(0, 40)}.`);
			if (!wholeIn(c, BOUNDS.cap)) return bad(`The ${k} cap is whole cents from 0 to ${BOUNDS.cap[1]}.`);
			caps[k] = c;
		}
		patch.capsCents = caps;
	}
	for (const k of NUMBER_KEYS) {
		if (!(k in body)) continue;
		if (!wholeIn(body[k], BOUNDS[k])) return bad(`${k} is a whole number from ${BOUNDS[k][0]} to ${BOUNDS[k][1]}.`);
		patch[k] = body[k];
	}
	return { patch };
}

// Each field that changed, old -> new, for the audit row.
function changes(before, after) {
	const parts = [];
	if (before.mode !== after.mode) parts.push(`mode ${before.mode} -> ${after.mode}`);
	for (const k of CAP_KEYS) {
		if (before.capsCents[k] !== after.capsCents[k]) parts.push(`${k} cap ${before.capsCents[k]} -> ${after.capsCents[k]} cents`);
	}
	for (const k of NUMBER_KEYS) if (before[k] !== after[k]) parts.push(`${k} ${before[k]} -> ${after[k]}`);
	return parts;
}

function create(deps = {}) {
	const { db, logAudit, notifyChange, onBuilt = false, log = console, clock = () => new Date() } = deps;
	if (!db) throw new Error("receipt-sort-switch: create needs db");
	if (typeof logAudit !== "function") throw new Error("receipt-sort-switch: create needs logAudit");
	if (typeof notifyChange !== "function") throw new Error("receipt-sort-switch: create needs notifyChange");

	// Settings as stored, or null when unreadable (the pass then does nothing).
	const settings = () => readSettings(db);

	// One change: validated, saved with who made it, audited, and announced.
	// Returns { status, body } for the route.
	function update(body, actorReq) {
		const parsed = settingsPatch(body, { onBuilt });
		if (parsed.error) return { status: parsed.status, body: { error: parsed.error, code: parsed.code } };
		const before = readSettings(db);
		if (!before) return { status: 500, body: { error: "The setting could not be read, so it was not changed.", code: "SETTINGS_READ_FAILED" } };
		const after = { ...before, ...parsed.patch, capsCents: { ...before.capsCents, ...(parsed.patch.capsCents || {}) } };
		const nowIso = clock().toISOString();
		if (before.mode === "off" && after.mode !== "off" && !before.leftOffAt) after.leftOffAt = nowIso;
		const parts = changes(before, after);
		if (!parts.length) return { status: 200, body: { ...before, changed: false } };
		const text = `AI receipt sorting: ${parts.join("; ")}`;
		const user = actorReq && actorReq.session && actorReq.session.user;
		db.transaction(() => {
			writeSettings(db, after, user && user.username, nowIso);
			logAudit(actorReq, AUDIT_ACTION, "app_settings", SETTINGS_KEY, text);
		})();
		// Saved and audited already: a socket that can't be told doesn't undo the change.
		try {
			notifyChange(NOTIFY_DOMAIN);
		} catch (e) {
			log.error(`[receipt-sort] open screens could not be told (${String((e && e.code) || "error").slice(0, 40)})`);
		}
		return { status: 200, body: { ...readSettings(db), changed: true } };
	}

	return { settings, update, onBuilt: !!onBuilt };
}

module.exports = { SETTINGS_KEY, AUDIT_ACTION, NOTIFY_DOMAIN, BOUNDS, DEFAULTS, create, readSettings, settingsPatch, normalize };
