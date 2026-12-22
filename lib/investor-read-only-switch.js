"use strict";
// The "Investors are read-only" on/off switch: on, an Investor can't add a truck or upload or delete a
// legal document (refuseWrite(), the first statement of those three routes in server.js), and their
// screens drop those controls (viewOnly(), on GET /api/trucks). No other role is ever affected. A Super
// Admin sets it on Investor Portals and it is kept in app_settings, off until then. A setting that can't
// be read, or a damaged row, is neither on nor off: isOn() answers null, and an Investor's write is
// refused with a retryable 503 instead of guessing. INVESTOR_READ_ONLY_OFF (envOff) forces it off, never on.

const SETTINGS_KEY = "investors.readOnly";
const SETTINGS_PATH = "/api/admin/investor-read-only/settings";
// Reaches staff screens only: "investor" (singular) would also refresh every open investor portal.
const NOTIFY_DOMAIN = "investors";
const AUDIT_ACTION = "investor_read_only_settings";
const LOG_EVERY_MS = 60_000;

const errorKind = (e) => String((e && (e.code || e.name)) || "error").slice(0, 40);

// The switch as stored, with who set it last, or { error } when app_settings can't be read. enabled is
// false with no row, and null for a damaged row: one that doesn't hold { enabled: true | false }.
function readSettings(db) {
	let row;
	try {
		row = db.prepare("SELECT value, updated_at, updated_by FROM app_settings WHERE key = ?").get(SETTINGS_KEY);
	} catch (e) {
		return { error: errorKind(e) };
	}
	if (!row) return { enabled: false, updatedAt: null, updatedBy: null };
	let v = null;
	try {
		v = JSON.parse(row.value);
	} catch {
		v = null;
	}
	return {
		enabled: v && typeof v.enabled === "boolean" ? v.enabled : null,
		updatedAt: row.updated_at || null,
		updatedBy: row.updated_by || null,
	};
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
	const { db, logAudit, notifyChange, envOff = false, log = console, clock = () => Date.now() } = deps;
	if (!db) throw new Error("investor-read-only-switch: create needs db");
	if (typeof logAudit !== "function") throw new Error("investor-read-only-switch: create needs logAudit");
	if (typeof notifyChange !== "function") throw new Error("investor-read-only-switch: create needs notifyChange");

	// At most one line a minute: every truck list an investor loads asks.
	let lastLogAt = -Infinity;
	function logUnknown(why) {
		const now = clock();
		if (now - lastLogAt < LOG_EVERY_MS) return;
		lastLogAt = now;
		log.error(`[investor-read-only] the switch could not be read (${why}); investors' new trucks and legal document changes answer 503 until it can`);
	}

	// true, false, or null for "can't tell". null must be refused, so never test this for truth alone.
	function isOn() {
		if (envOff) return false;
		const s = readSettings(db);
		if (s.error || s.enabled === null) {
			logUnknown(s.error || "damaged row");
			return null;
		}
		return s.enabled;
	}

	const isInvestor = (user) => Boolean(user && user.role === "Investor");

	// The gate, called before a route reads or writes anything: true when it has answered.
	function refuseWrite(req, res) {
		if (!isInvestor(req.session && req.session.user)) return false;
		const on = isOn();
		if (on === false) return false;
		if (on === true) {
			res.status(403).json({ error: "Investor accounts are view-only. The office can make this change for you.", code: "INVESTOR_READ_ONLY" });
			return true;
		}
		res.setHeader("Retry-After", "5");
		res.status(503).json({
			error: "Couldn't check whether your account can make changes right now. Please try again.",
			code: "INVESTOR_READ_ONLY_UNVERIFIED",
			retryable: true,
		});
		return true;
	}

	// Whether this account's screens drop the controls refuseWrite() would refuse, "can't tell" included.
	function viewOnly(user) {
		return isInvestor(user) && isOn() !== false;
	}

	function mount(app, { requireRole, refuseCrossOrigin } = {}) {
		if (typeof requireRole !== "function") throw new Error("investor-read-only-switch: mount needs requireRole");
		if (typeof refuseCrossOrigin !== "function") throw new Error("investor-read-only-switch: mount needs refuseCrossOrigin");
		const superAdmin = requireRole("Super Admin");
		const actor = (req) => String((req.session && req.session.user && req.session.user.username) || "");
		const word = (on) => (on === null ? "unreadable" : on ? "on" : "off");
		// enabled is what is stored: null for a damaged row, which the panel shows as damaged and saving
		// replaces. envOff says the server is overriding it.
		const answer = (s) => ({ ...s, envOff: Boolean(envOff) });

		app.get(SETTINGS_PATH, superAdmin, function investorReadOnlyRead(req, res) {
			res.set("Cache-Control", "no-store");
			const s = readSettings(db);
			if (s.error) return res.status(500).json({ error: "The setting could not be read.", code: "SETTINGS_READ_FAILED" });
			return res.json(answer(s));
		});

		// The switch: audited on each change, and open screens follow.
		app.put(SETTINGS_PATH, superAdmin, refuseCrossOrigin, function investorReadOnlyWrite(req, res) {
			res.set("Cache-Control", "no-store");
			const parsed = settingsPatch(req.body);
			if (parsed.error) return res.status(400).json({ error: parsed.error, code: "INVALID_SETTINGS" });
			try {
				const before = readSettings(db);
				if (before.error) return res.status(500).json({ error: "The setting could not be read, so it was not changed.", code: "SETTINGS_READ_FAILED" });
				if (before.enabled === parsed.enabled) return res.json({ ...answer(before), changed: false });
				const nowMs = clock();
				writeSettings(db, parsed.enabled, actor(req), nowMs);
				logAudit(req, AUDIT_ACTION, "app_settings", SETTINGS_KEY, `Investors are read-only: ${word(before.enabled)} -> ${word(parsed.enabled)}`);
				// Saved and audited already: a socket that can't be told doesn't undo the change.
				try {
					notifyChange(NOTIFY_DOMAIN);
				} catch (e) {
					log.error(`[investor-read-only] open screens could not be told (${errorKind(e)})`);
				}
				const after = { enabled: parsed.enabled, updatedAt: new Date(nowMs).toISOString(), updatedBy: actor(req) || null };
				return res.json({ ...answer(after), changed: true });
			} catch (e) {
				log.error(`[investor-read-only] the switch could not be saved (${errorKind(e)})`);
				return res.status(500).json({ error: "The setting could not be saved.", code: "SETTINGS_WRITE_FAILED" });
			}
		});
	}

	return { isOn, refuseWrite, viewOnly, mount };
}

module.exports = { SETTINGS_KEY, SETTINGS_PATH, NOTIFY_DOMAIN, AUDIT_ACTION, create };
