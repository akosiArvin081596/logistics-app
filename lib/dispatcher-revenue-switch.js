"use strict";
// The "Dispatchers don't receive revenue totals" switch: a Super Admin sets it on Data issues, it is
// kept in app_settings and asked on each GET /api/dashboard, so a change applies at once. On, a
// Dispatcher's answer has no kpis.revenue. Off until a Super Admin turns it on; a row that is
// missing, can't be read or doesn't parse reads as off.

const SETTINGS_KEY = "dashboard.dispatcherRevenueWithheld";
const SETTINGS_PATH = "/api/admin/dispatcher-revenue/settings";
// Open dashboards read again on the dashboard's event, so theirs follows the switch.
const NOTIFY_DOMAIN = "dashboard";
const AUDIT_ACTION = "dispatcher_revenue_settings";

const OFF = Object.freeze({ enabled: false, updatedAt: null, updatedBy: null });

const errorKind = (e) => String((e && (e.code || e.name)) || "error").slice(0, 40);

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
	if (!db) throw new Error("dispatcher-revenue-switch: create needs db");
	if (typeof logAudit !== "function") throw new Error("dispatcher-revenue-switch: create needs logAudit");
	if (typeof notifyChange !== "function") throw new Error("dispatcher-revenue-switch: create needs notifyChange");

	function isOn() {
		const s = readSettings(db);
		return Boolean(s && s.enabled);
	}

	function settings() {
		return readSettings(db) || { ...OFF };
	}

	function mount(app, { requireRole, refuseCrossOrigin } = {}) {
		if (typeof requireRole !== "function") throw new Error("dispatcher-revenue-switch: mount needs requireRole");
		if (typeof refuseCrossOrigin !== "function") throw new Error("dispatcher-revenue-switch: mount needs refuseCrossOrigin");
		const superAdmin = requireRole("Super Admin");
		const actor = (req) => String((req.session && req.session.user && req.session.user.username) || "");
		const word = (on) => (on ? "on" : "off");

		app.get(SETTINGS_PATH, superAdmin, function dispatcherRevenueSwitchRead(req, res) {
			res.set("Cache-Control", "no-store");
			const s = readSettings(db);
			if (!s) return res.status(500).json({ error: "The setting could not be read.", code: "SETTINGS_READ_FAILED" });
			return res.json(s);
		});

		// The switch: audited on each change, and open screens follow.
		app.put(SETTINGS_PATH, superAdmin, refuseCrossOrigin, function dispatcherRevenueSwitchWrite(req, res) {
			res.set("Cache-Control", "no-store");
			const parsed = settingsPatch(req.body);
			if (parsed.error) return res.status(400).json({ error: parsed.error, code: "INVALID_SETTINGS" });
			try {
				const before = readSettings(db);
				if (!before) return res.status(500).json({ error: "The setting could not be read, so it was not changed.", code: "SETTINGS_READ_FAILED" });
				if (before.enabled === parsed.enabled) return res.json({ ...before, changed: false });
				writeSettings(db, parsed.enabled, actor(req), clock());
				logAudit(req, AUDIT_ACTION, "app_settings", SETTINGS_KEY, `Dispatchers don't receive revenue totals: ${word(before.enabled)} -> ${word(parsed.enabled)}`);
				// Saved and audited already: a socket that can't be told doesn't undo the change.
				try {
					notifyChange(NOTIFY_DOMAIN);
				} catch (e) {
					log.error(`[dispatcher-revenue] open screens could not be told (${errorKind(e)})`);
				}
				return res.json({ ...settings(), changed: true });
			} catch (e) {
				log.error(`[dispatcher-revenue] the switch could not be saved (${errorKind(e)})`);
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
	readSettings,
	settingsPatch,
};
