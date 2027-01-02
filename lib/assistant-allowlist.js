"use strict";
// The routes the assistant may call with its bearer token (lib/assistant-auth.js), and nothing
// else: a method and a path, matched exactly. Each parameter is narrowed so that no earlier
// registration can answer the same request (GET /api/invoices/report/pdf before :id/pdf, say);
// scripts/test-assistant-identity.js checks that against the route snapshot.

const ID = "\\d{1,12}";
const KEY = "[^/]{1,200}";
const ID_PARAMS = new Set([":id"]);

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function entry(method, path, { money = false, bodyRule = null, bodyRuleText = "" } = {}) {
	const source = path
		.split("/")
		.map((seg) => (ID_PARAMS.has(seg) ? ID : seg.startsWith(":") ? KEY : escapeRe(seg)))
		.join("/");
	return Object.freeze({ method, path, money, bodyRule, bodyRuleText, re: new RegExp(`^${source}$`) });
}

// A money route that does more than one thing: the assistant may ask for only this one.
const approveOnly = (body) => Boolean(body && typeof body === "object" && body.action === "approve");
const markFactoredOnly = (body) => Boolean(body && typeof body === "object" && body.factored === true);

const ENTRIES = Object.freeze([
	// Reads.
	entry("GET", "/api/auth/session"),
	entry("GET", "/api/dashboard"),
	entry("GET", "/api/loads/:loadId/status-history"),
	entry("GET", "/api/loads/:loadId/haul"),
	entry("GET", "/api/tracking/hos"),
	entry("GET", "/api/dispatch-notifications"),
	entry("GET", "/api/admin/chr-plan-email"),
	entry("GET", "/api/invoices"),
	entry("GET", "/api/invoices/:id/pdf"),
	entry("GET", "/api/admin/payroll-check"),
	entry("GET", "/api/expenses/personal/lines"),
	entry("GET", "/api/driver-availability"),
	entry("GET", "/api/admin/kpis"),
	entry("GET", "/api/admin/audit-trail"),
	entry("GET", "/api/admin/scan-duplicates"),
	entry("GET", "/api/admin/scan-orphans"),
	entry("GET", "/api/admin/scan-stale-locations"),
	entry("GET", "/api/admin/period-lock-issues"),
	entry("GET", "/api/admin/job-tracking-stray-rows"),
	entry("GET", "/api/admin/ratecon-reconcile"),
	// One-tap writes.
	entry("POST", "/api/dispatch"),
	entry("POST", "/api/dispatch/reassign"),
	entry("POST", "/api/messages"),
	entry("POST", "/api/driver-availability/:id/approve"),
	entry("POST", "/api/driver-availability/:id/decline"),
	entry("POST", "/api/admin/chr-plan-email/nicknames"),
	// Enrolling a phone key: pending only, until its Super Admin approves it on the web.
	entry("POST", "/api/assistant/device-keys/pending"),
	// Money: refused while moneyAllowed() in lib/assistant-auth.js says no (the money switch off),
	// and otherwise only with a signed approval (lib/assistant-money-guard.js).
	entry("PUT", "/api/invoices/:id/approve", { money: true, bodyRule: approveOnly, bodyRuleText: 'action must be "approve"' }),
	entry("POST", "/api/expenses/:id/personal", { money: true }),
	entry("POST", "/api/factoring/loads/:loadKey", { money: true, bodyRule: markFactoredOnly, bodyRuleText: "factored must be true" }),
	entry("POST", "/api/factoring/process-with-triumph", { money: true }),
]);

// The entry a request matches, or null. `path` is Express's req.path (no query string, not
// decoded); a different method, case or trailing slash is no match.
function match(method, path) {
	if (typeof method !== "string" || typeof path !== "string") return null;
	for (const e of ENTRIES) if (e.method === method && e.re.test(path)) return e;
	return null;
}

const READ_METHODS = Object.freeze(["GET", "HEAD"]);
const isWrite = (method) => !READ_METHODS.includes(method);

module.exports = { ENTRIES, READ_METHODS, match, isWrite, approveOnly, markFactoredOnly };
