"use strict";
// C.H. Robinson invoices bill the original rate: a hand-drafted CHR invoice whose re-issued rate
// con is lower than Job Tracking's Payment only by its DVIR lines defaults to Payment, since CHR
// pays the full amount. Only the Draft Invoice button's drafts (lib/broker-invoice-draft.js mode
// "manual"); the automatic drafts still refuse any difference (TOTAL_MISMATCH). Invoice-only:
// Payment is never written.
//
//   decide({ chrLoad, rateconCents, sheetCents, reading })
//       -> null (today's rule) | { verdict: "kept" | "held", reason, originalCents, rateconCents,
//          dropCents, dvirCents, dvirCount }
//       kept: the rate con's DVIR lines are exactly the drop, so the default total is Payment;
//       held: the drop looks like DVIR but nothing proves it, so Payment is the default and a
//             person types the total before the approve (lib/ratecon-dvir-keep.js decide()).
//   readingOf(buffer) -> lib/ratecon-dvir.js readRateConDvir()'s answer for a rate con's bytes,
//       or null when they can't be read (decide() then treats a DVIR-sized drop as held).
//
// The switch: app_settings key SETTINGS_KEY, set by a Super Admin on Data issues, audited, open
// screens told. Off until turned on; a row that is missing, can't be read or doesn't parse is off.

const rateconDvir = require("./ratecon-dvir");
const dvirKeep = require("./ratecon-dvir-keep");

const SETTINGS_KEY = "invoice.chrOriginalRate";
const SETTINGS_PATH = "/api/admin/invoice-chr-original-rate/settings";
// Only the switch's own panel listens; dispatch room only.
const NOTIFY_DOMAIN = "invoice-settings";
const AUDIT_ACTION = "invoice_chr_original_rate_settings";
// The same cap as the rate-con DVIR reader in server.js (RATECON_DVIR_TEXT_MAX_BYTES).
const TEXT_MAX_INFLATED_BYTES = 4 * 1024 * 1024;

const OFF = Object.freeze({ enabled: false, updatedAt: null, updatedBy: null });

const errorKind = (e) => String((e && (e.code || e.name)) || "error").slice(0, 40);
const wholeCents = (n) => Number.isSafeInteger(n) && n > 0;

function readingOf(buffer) {
	try {
		if (!buffer || !buffer.length || buffer.length > rateconDvir.MAX_PDF_BYTES) return null;
		const text = rateconDvir.pdfText(Buffer.from(buffer), { maxInflatedBytes: TEXT_MAX_INFLATED_BYTES });
		return rateconDvir.readRateConDvir(text, buffer.length);
	} catch {
		return null;
	}
}

// Only a CHR load whose rate con's total is below a plain Payment amount is looked at; a rise, an
// equal total or a drop no DVIR reading or size explains keeps today's rule. No other amount is
// read off the rate con here, so otherMoneyChanged stays false.
function decide({ chrLoad, rateconCents, sheetCents, reading = null } = {}) {
	if (chrLoad !== true || !wholeCents(rateconCents) || !wholeCents(sheetCents) || !(rateconCents < sheetCents)) return null;
	const d = dvirKeep.decide({ storedCents: sheetCents, sentCents: rateconCents, reading, otherMoneyChanged: false });
	if (d.verdict !== "kept" && d.verdict !== "held") return null;
	return {
		verdict: d.verdict,
		reason: d.reason,
		originalCents: sheetCents,
		rateconCents,
		dropCents: d.dropCents,
		dvirCents: d.dvirCents,
		dvirCount: d.dvirCount,
	};
}

// The switch as stored, with who set it last, or null when app_settings can't be read. Only a
// stored { enabled: true } is on.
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
	return {
		enabled: Boolean(v && typeof v === "object" && v.enabled === true),
		updatedAt: (row && row.updated_at) || null,
		updatedBy: (row && row.updated_by) || null,
	};
}

// Whether the switch is on, read now: what the draft engine asks on each draft, so a change
// applies to the next one. Off when it can't be read.
function isOnIn(db) {
	const s = readSettings(db);
	return Boolean(s && s.enabled);
}

function writeSettings(db, enabled, by, nowMs) {
	db.prepare(`INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
		.run(SETTINGS_KEY, JSON.stringify({ enabled: enabled === true }), new Date(nowMs).toISOString(), String(by || "").slice(0, 100));
}

// A settings body -> { enabled } or { error }: exactly { enabled: true | false }.
function settingsPatch(body) {
	if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "Send the setting as an object." };
	const keys = Object.keys(body);
	if (keys.length !== 1 || keys[0] !== "enabled") return { error: "Send enabled as true or false, and nothing else." };
	if (typeof body.enabled !== "boolean") return { error: "The switch is true or false." };
	return { enabled: body.enabled };
}

function create(deps = {}) {
	const { db, logAudit, notifyChange, log = console, clock = () => Date.now() } = deps;
	if (!db) throw new Error("chr-invoice-original-rate: create needs db");
	if (typeof logAudit !== "function") throw new Error("chr-invoice-original-rate: create needs logAudit");
	if (typeof notifyChange !== "function") throw new Error("chr-invoice-original-rate: create needs notifyChange");

	function isOn() {
		return isOnIn(db);
	}

	function settings() {
		return readSettings(db) || { ...OFF };
	}

	function mount(app, { requireRole, refuseCrossOrigin } = {}) {
		if (typeof requireRole !== "function") throw new Error("chr-invoice-original-rate: mount needs requireRole");
		if (typeof refuseCrossOrigin !== "function") throw new Error("chr-invoice-original-rate: mount needs refuseCrossOrigin");
		const superAdmin = requireRole("Super Admin");
		const actor = (req) => String((req.session && req.session.user && req.session.user.username) || "");
		const word = (on) => (on ? "on" : "off");

		app.get(SETTINGS_PATH, superAdmin, function chrOriginalRateSwitchRead(req, res) {
			res.set("Cache-Control", "no-store");
			const s = readSettings(db);
			if (!s) return res.status(500).json({ error: "The setting could not be read.", code: "SETTINGS_READ_FAILED" });
			return res.json(s);
		});

		// The switch: audited on each change, and open screens follow.
		app.put(SETTINGS_PATH, superAdmin, refuseCrossOrigin, function chrOriginalRateSwitchWrite(req, res) {
			res.set("Cache-Control", "no-store");
			const parsed = settingsPatch(req.body);
			if (parsed.error) return res.status(400).json({ error: parsed.error, code: "INVALID_SETTINGS" });
			try {
				const before = readSettings(db);
				if (!before) return res.status(500).json({ error: "The setting could not be read, so it was not changed.", code: "SETTINGS_READ_FAILED" });
				if (before.enabled === parsed.enabled) return res.json({ ...before, changed: false });
				writeSettings(db, parsed.enabled, actor(req), clock());
				logAudit(req, AUDIT_ACTION, "app_settings", SETTINGS_KEY, `C.H. Robinson invoices at the original rate: ${word(before.enabled)} -> ${word(parsed.enabled)}`);
				// Saved and audited already: a socket that can't be told doesn't undo the change.
				try {
					notifyChange(NOTIFY_DOMAIN);
				} catch (e) {
					log.error(`[chr-invoice-original-rate] open screens could not be told (${errorKind(e)})`);
				}
				return res.json({ ...settings(), changed: true });
			} catch (e) {
				log.error(`[chr-invoice-original-rate] the switch could not be saved (${errorKind(e)})`);
				return res.status(500).json({ error: "The setting could not be saved.", code: "SETTINGS_WRITE_FAILED" });
			}
		});
	}

	return { isOn, settings, mount };
}

module.exports = {
	SETTINGS_KEY,
	SETTINGS_PATH,
	NOTIFY_DOMAIN,
	AUDIT_ACTION,
	create,
	decide,
	readingOf,
	isOnIn,
	readSettings,
	settingsPatch,
};
