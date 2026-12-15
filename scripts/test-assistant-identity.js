#!/usr/bin/env node
/**
 * The assistant, L1: a bearer token acting as a named Super Admin on a fixed route allowlist
 * (lib/assistant-auth.js, lib/assistant-allowlist.js, lib/assistant-routes.js, the wiring in
 * server.js). Made-up accounts and data only.
 *
 *   §1 the allowlist: exactly the planned routes, the four money ones marked, each parameter
 *      narrowed so no earlier registration in the route snapshot can answer the same request.
 *   §2 the token helpers: 43-character tokens, only a hash stored, every active row compared in
 *      constant time, revoke and regenerate.
 *   §3 the money gate and the body rules (invoice approve only "approve", factoring only
 *      factored: true), browserOnly, and the one money question L2 replaces.
 *   §4 every route that reads the Authorization header for its own secret is exempt.
 *   §5 logAudit's via column, as lifted from server.js: '' for a browser, the token and approval
 *      for the assistant.
 *   §6-§16 server.js imported (LOGISX_IMPORT_ONLY=1) on a scratch database and driven over HTTP:
 *      unchanged answers without a bearer token, the switch, every refusal with its code and
 *      nothing written, a passing read and write, no session row or cookie, the token in no log,
 *      audit row or body, the database export refused, the rate limits, the Super Admin routes
 *      browser-only, and every allowlisted route's chain free of session methods.
 *
 * SERVER_ROOT=<dir> runs the same cases against another tree's server.js and lib/ (an older
 * commit, say) to see them fail. Exit 1 on any failure.
 */
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { serverSource } = require("./lib/server-source");

const ROOT = path.join(__dirname, "..");
const TREE = path.resolve(process.env.SERVER_ROOT || ROOT);
const Database = require(path.join(ROOT, "node_modules", "better-sqlite3"));

let pass = 0;
const failures = [];
function ok(name, cond, detail = "") {
	if (cond) { pass++; return; }
	failures.push(name);
	console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`);
}
function eq(name, got, want) {
	ok(name, JSON.stringify(got) === JSON.stringify(want), `expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
}
const section = (s) => console.log(s);
const tryRequire = (p) => { try { return require(p); } catch { return null; } };
const readText = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return ""; } };

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "logisx-assistant-"));
process.on("exit", () => fs.rmSync(TMP, { recursive: true, force: true }));

const AL = tryRequire(path.join(TREE, "lib", "assistant-allowlist.js"));
const A = tryRequire(path.join(TREE, "lib", "assistant-auth.js"));
const SRC = (() => { try { return serverSource({ root: TREE }); } catch { return ""; } })();
const AUTH_SRC = readText(path.join(TREE, "lib", "assistant-auth.js"));
const FIXTURE = readText(path.join(TREE, "scripts", "fixtures", "route-snapshot.txt"));

// ------------------------------------------------------------------ §1
section("§1 the allowlist");
const PLANNED = [
	"GET /api/auth/session", "GET /api/dashboard", "GET /api/loads/:loadId/status-history", "GET /api/loads/:loadId/haul",
	"GET /api/tracking/hos", "GET /api/dispatch-notifications", "GET /api/admin/chr-plan-email", "GET /api/invoices",
	"GET /api/invoices/:id/pdf", "GET /api/admin/payroll-check", "GET /api/expenses/personal/lines", "GET /api/driver-availability",
	"GET /api/admin/kpis", "GET /api/admin/audit-trail", "GET /api/admin/scan-duplicates", "GET /api/admin/scan-orphans",
	"GET /api/admin/scan-stale-locations", "GET /api/admin/period-lock-issues", "GET /api/admin/job-tracking-stray-rows",
	"GET /api/admin/ratecon-reconcile",
	"POST /api/dispatch", "POST /api/dispatch/reassign", "POST /api/messages", "POST /api/driver-availability/:id/approve",
	"POST /api/driver-availability/:id/decline", "POST /api/admin/chr-plan-email/nicknames", "POST /api/assistant/device-keys/pending",
	"PUT /api/invoices/:id/approve", "POST /api/expenses/:id/personal", "POST /api/factoring/loads/:loadKey",
	"POST /api/factoring/process-with-triumph",
];
const MONEY = ["PUT /api/invoices/:id/approve", "POST /api/expenses/:id/personal", "POST /api/factoring/loads/:loadKey", "POST /api/factoring/process-with-triumph"];
ok("§1 lib/assistant-allowlist.js exists", !!AL);
const ENTRIES = AL ? AL.ENTRIES : [];
const label = (e) => `${e.method} ${e.path}`;
eq("§1 the entries are exactly the plan's thirty-one, in its order", ENTRIES.map(label), PLANNED);
eq("§1 the money entries are exactly the plan's four", ENTRIES.filter((e) => e.money).map(label), MONEY);
ok("§1 the table and each entry are frozen", Object.isFrozen(ENTRIES) && ENTRIES.every((e) => Object.isFrozen(e)));
eq("§1 body rules: invoice approve and factoring mark only", ENTRIES.filter((e) => e.bodyRule).map(label), ["PUT /api/invoices/:id/approve", "POST /api/factoring/loads/:loadKey"]);
const m = (method, p) => (AL ? (AL.match(method, p) ? label(AL.match(method, p)) : null) : "no module");
eq("§1 a numeric id matches", m("GET", "/api/invoices/12/pdf"), "GET /api/invoices/:id/pdf");
eq("§1 GET /api/invoices/report/pdf (registered earlier) does not", m("GET", "/api/invoices/report/pdf"), null);
eq("§1 a load id with its own characters matches", m("GET", "/api/loads/LD-123%20A/haul"), "GET /api/loads/:loadId/haul");
eq("§1 a different method does not", m("DELETE", "/api/dashboard"), null);
eq("§1 HEAD is not GET here", m("HEAD", "/api/dashboard"), null);
eq("§1 a trailing slash does not", m("GET", "/api/dashboard/"), null);
eq("§1 another case does not", m("GET", "/API/dashboard"), null);
eq("§1 a longer path does not", m("GET", "/api/dashboard/extra"), null);
eq("§1 a parameter with a slash does not", m("POST", "/api/driver-availability/1/2/approve"), null);
eq("§1 the database export is not on it", [m("POST", "/api/db/download"), m("GET", "/api/db/download")], [null, null]);
eq("§1 the assistant's own Super Admin routes are not on it",
	[m("GET", "/api/admin/assistant"), m("PUT", "/api/admin/assistant/settings"), m("POST", "/api/admin/assistant/tokens"),
		m("POST", "/api/admin/assistant/tokens/1/revoke"), m("POST", "/api/admin/assistant/tokens/1/regenerate")], [null, null, null, null, null]);
ok("§1 isWrite: GET and HEAD read, the rest write", AL && !AL.isWrite("GET") && !AL.isWrite("HEAD") && AL.isWrite("POST") && AL.isWrite("PUT") && AL.isWrite("DELETE") && AL.isWrite("PATCH"));
// The route snapshot lists, per registration, the earlier ones that can match the same request.
{
	const lines = FIXTURE.split("\n");
	const problems = [];
	for (const e of ENTRIES) {
		const mine = lines.filter((l) => l.startsWith(`${label(e)} · `));
		if (mine.length !== 1) { problems.push(`${label(e)}: ${mine.length} snapshot lines`); continue; }
		const after = (mine[0].split(" | after: ")[1] || "").split(", ").filter(Boolean);
		for (const a of after) {
			const [method, p] = a.split(" ");
			if (/[:*]/.test(p)) problems.push(`${label(e)}: after ${a}, a pattern the matcher can't rule out`);
			else if ((method === e.method || method === "ALL" || method === "USE") && e.re.test(p)) problems.push(`${label(e)}: after ${a}, which the matcher admits`);
		}
	}
	eq("§1 no earlier registration can answer a request the allowlist admits", problems, []);
}

// ------------------------------------------------------------------ §2
section("§2 the token helpers");
ok("§2 lib/assistant-auth.js exists", !!A);
function scratchDb() {
	const db = new Database(":memory:");
	db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
		role TEXT NOT NULL, driver_name TEXT DEFAULT '', email TEXT DEFAULT '', full_name TEXT NOT NULL DEFAULT '', company_name TEXT NOT NULL DEFAULT '',
		must_change_password INTEGER DEFAULT 0, disabled_at TEXT DEFAULT NULL)`);
	db.exec("CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT, updated_by TEXT)");
	return db;
}
if (A) {
	const db = scratchDb();
	A.ensureSchema(db);
	A.ensureSchema(db);
	const u = (name, role, extra = {}) => Number(db.prepare("INSERT INTO users (username, password_hash, role, full_name, must_change_password, disabled_at) VALUES (?, 'x', ?, ?, ?, ?)")
		.run(name, role, extra.full || "", extra.pw ? 1 : 0, extra.disabled ? "2026-12-01T00:00:00Z" : null).lastInsertRowid);
	const d = u("acting-made-up", "Super Admin", { full: "Acting Made-Up" });
	const shared = u("super_admin", "Super Admin");
	const off = u("off-made-up", "Super Admin", { disabled: true });
	const pw = u("pw-made-up", "Super Admin", { pw: true });
	const disp = u("disp-made-up", "Dispatcher");
	const t = A.newToken();
	ok("§2 a token is 43 base64url characters", /^[A-Za-z0-9_-]{43}$/.test(t), t.length);
	ok("§2 two tokens differ", A.newToken() !== A.newToken());
	ok("§2 the hash is SHA-256 hex", A.hashToken("made-up") === crypto.createHash("sha256").update("made-up").digest("hex"));
	const made = A.createToken(db, { name: "Phone", actingUserId: d, by: "browser-made-up", nowMs: Date.parse("2026-12-12T15:00:00Z") });
	ok("§2 the stored row holds the hash, never the token", JSON.stringify(db.prepare("SELECT * FROM service_tokens").all()).indexOf(made.token) < 0
		&& db.prepare("SELECT token_hash FROM service_tokens WHERE id = ?").get(made.id).token_hash === A.hashToken(made.token));
	eq("§2 findToken finds it by its value", A.findToken(db, made.token), { id: made.id, actingUserId: d });
	eq("§2 an unknown or malformed value finds nothing", [A.findToken(db, A.newToken()), A.findToken(db, "short"), A.findToken(db, null)], [null, null, null]);
	const again = A.regenerateToken(db, made.id, "browser-made-up", Date.parse("2026-12-12T15:01:00Z"));
	ok("§2 regenerate: a new row, the old one revoked and refused", again && again.id !== made.id && again.revokedId === made.id
		&& A.findToken(db, made.token) === null && A.findToken(db, again.token).id === again.id);
	ok("§2 revoke: refused after, and a second revoke changes nothing", A.revokeToken(db, again.id, "x", Date.now()) && A.findToken(db, again.token) === null && !A.revokeToken(db, again.id, "x", Date.now()));
	eq("§2 regenerate of a revoked token: none", A.regenerateToken(db, again.id, "x", Date.now()), null);
	ok("§2 the list shows no hash", A.listTokens(db).every((r) => !("token_hash" in r) && !("tokenHash" in r)) && A.listTokens(db).length === 2);
	// Constant time: each active row compared with timingSafeEqual, none skipped.
	const findSrc = (AUTH_SRC.match(/\nfunction findToken\([\s\S]*?\n}\n/) || [""])[0];
	ok("§2 findToken compares with crypto.timingSafeEqual over every active row, with no early exit",
		/crypto\.timingSafeEqual\(/.test(findSrc) && /for \(const row of db\.prepare\(/.test(findSrc) && !/\bbreak\b/.test(findSrc)
		&& (findSrc.match(/\breturn\b/g) || []).length === 2, findSrc.slice(0, 120));
	// The acting account.
	ok("§2 the named Super Admin acts, as sign-in would build the session", JSON.stringify(A.actorFor(db, d)) === JSON.stringify({
		id: d, username: "acting-made-up", role: "Super Admin", driverName: "", email: "", fullName: "Acting Made-Up", companyName: "", mustChangePassword: false }));
	eq("§2 the shared login, a disabled account, a forced password change, a Dispatcher and no account can't",
		[A.actorFor(db, shared), A.actorFor(db, off), A.actorFor(db, pw), A.actorFor(db, disp), A.actorFor(db, 999), A.actorFor(db, "1")], [null, null, null, null, null, null]);
	eq("§2 the choices are the accounts that can act", A.actorChoices(db).map((c) => c.username), ["acting-made-up"]);
	// The switch.
	eq("§2 no row reads as off", A.readSettings(db).enabled, false);
	A.writeSettings(db, true, "browser-made-up", Date.now());
	eq("§2 on after a write", A.readSettings(db).enabled, true);
	db.prepare("UPDATE app_settings SET value = 'not json' WHERE key = ?").run(A.SETTINGS_KEY);
	eq("§2 an unreadable value is not on", A.readSettings(db), null);
	eq("§2 a settings body is exactly { enabled: boolean }",
		[A.settingsPatch({ enabled: true }), A.settingsPatch({ enabled: "true" }).error ? "e" : "", A.settingsPatch({ enabled: true, x: 1 }).error ? "e" : "", A.settingsPatch(null).error ? "e" : ""],
		[{ enabled: true }, "e", "e", "e"]);
	eq("§2 a token name: trimmed, at most 60 plain characters", [A.cleanName("  Phone 1 "), A.cleanName(""), A.cleanName("x".repeat(61)), A.cleanName("<b>")], ["Phone 1", null, null, null]);
	db.close();
}

// ------------------------------------------------------------------ §3
section("§3 the money gate, the body rules and browserOnly");
function fakeRes() {
	const r = { statusCode: 200, body: null, headers: {} };
	r.set = (k, v) => { r.headers[k.toLowerCase()] = v; return r; };
	r.status = (c) => { r.statusCode = c; return r; };
	r.json = (b) => { r.body = b; return r; };
	return r;
}
function runMw(mw, req) {
	const res = fakeRes();
	let nexted = false;
	mw(req, res, () => { nexted = true; });
	return { nexted, status: nexted ? null : res.statusCode, code: res.body && res.body.code };
}
if (A && AL) {
	{
		const db = scratchDb();
		const off = A.moneyAllowed(db);
		db.prepare("INSERT INTO app_settings (key, value) VALUES ('assistant.money_approvals.enabled', ?)").run(JSON.stringify({ enabled: "true" }));
		const textTrue = A.moneyAllowed(db);
		db.prepare("UPDATE app_settings SET value = ? WHERE key = 'assistant.money_approvals.enabled'").run(JSON.stringify({ enabled: true }));
		eq("§3 money reaches its route only with the money switch stored on (no row, or anything but true: no)", [off, textTrue, A.moneyAllowed(db)], [false, false, true]);
		db.close();
	}
	const entry = (l) => ENTRIES.find((e) => label(e) === l);
	const audits = [];
	const asReq = (l, method, routePath, body) => {
		const a = { tokenId: 7, approvalId: "appr-1", entry: entry(l) };
		Object.defineProperty(a, "audit", { value: (code) => audits.push(code) });
		return { method, route: { path: routePath }, body, assistant: a, session: { user: { id: 1 } } };
	};
	const inv = "PUT /api/invoices/:id/approve";
	for (const action of ["paid", "reject", "processing", undefined]) {
		eq(`§3 invoice approve with action ${action}: 403 ASSISTANT_BODY_NOT_ALLOWED`,
			runMw(A.assistantBodyRule, asReq(inv, "PUT", "/api/invoices/:id/approve", { action })), { nexted: false, status: 403, code: "ASSISTANT_BODY_NOT_ALLOWED" });
	}
	eq("§3 invoice approve with action approve passes", runMw(A.assistantBodyRule, asReq(inv, "PUT", "/api/invoices/:id/approve", { action: "approve" })).nexted, true);
	const fac = "POST /api/factoring/loads/:loadKey";
	eq("§3 factoring with factored: false is refused", runMw(A.assistantBodyRule, asReq(fac, "POST", "/api/factoring/loads/:loadKey", { factored: false })).code, "ASSISTANT_BODY_NOT_ALLOWED");
	eq("§3 factoring with factored: \"true\" (a string) is refused", runMw(A.assistantBodyRule, asReq(fac, "POST", "/api/factoring/loads/:loadKey", { factored: "true" })).code, "ASSISTANT_BODY_NOT_ALLOWED");
	eq("§3 factoring with factored: true passes", runMw(A.assistantBodyRule, asReq(fac, "POST", "/api/factoring/loads/:loadKey", { factored: true })).nexted, true);
	eq("§3 a money entry with no body rule passes its own route", runMw(A.assistantBodyRule, asReq("POST /api/expenses/:id/personal", "POST", "/api/expenses/:id/personal", {})).nexted, true);
	eq("§3 an entry on another route is refused (the rule sits on the wrong route)", runMw(A.assistantBodyRule, asReq(inv, "PUT", "/api/invoices/:id/adjust", { action: "approve" })).code, "ASSISTANT_BODY_NOT_ALLOWED");
	eq("§3 a read entry is refused at a money route", runMw(A.assistantBodyRule, asReq("GET /api/invoices", "PUT", "/api/invoices/:id/approve", { action: "approve" })).code, "ASSISTANT_BODY_NOT_ALLOWED");
	eq("§3 each refusal asked for an audit row", audits.length, 8);
	eq("§3 a browser session passes untouched", runMw(A.assistantBodyRule, { method: "PUT", route: { path: "/x" }, body: { action: "paid" }, session: { user: { id: 1 } } }).nexted, true);
	eq("§3 browserOnly refuses an assistant request", runMw(A.browserOnly, { assistant: { tokenId: 1 } }), { nexted: false, status: 403, code: "ASSISTANT_BROWSER_ONLY" });
	eq("§3 browserOnly passes a browser", runMw(A.browserOnly, {}).nexted, true);
	eq("§3 viaOf", [A.viaOf({ tokenId: 3, approvalId: "ab-1" }), A.viaOf({ tokenId: 3, approvalId: "" }), A.viaOf(undefined), A.viaOf({ tokenId: "3" })],
		["assistant:t3:aab-1", "assistant:t3", "", ""]);
	eq("§3 the limits: 120 reads and 20 writes a minute", [A.LIMITS, A.LIMIT_WINDOW_MS], [{ read: 120, write: 20 }, 60000]);

	// The middleware itself, on a scratch database: what it does before any limiter.
	const db = scratchDb();
	A.ensureSchema(db);
	const pass = (req, res, next) => next();
	const mw = A.create({ db, logAuditRefusal: () => {}, readLimiter: pass, writeLimiter: pass, log: { error() {} } }).assistantAuth;
	const call = (p, authorization, method = "GET") => runMw(mw, { method, path: p, headers: { authorization }, ip: "127.0.0.1" });
	const bearer = `Bearer ${A.newToken()}`;
	eq("§3 switch off: a Bearer header and any other go straight on", [call("/api/dashboard", bearer).nexted, call("/api/dashboard", "Basic bWFkZTp1cA==").nexted], [true, true]);
	A.writeSettings(db, true, "runner", Date.now());
	eq("§3 switch on: Basic and other schemes go straight on; Bearer is checked",
		[call("/api/dashboard", "Basic bWFkZTp1cA==").nexted, call("/api/dashboard", "Token abc").nexted, call("/api/dashboard", bearer).code],
		[true, true, "ASSISTANT_TOKEN_INVALID"]);
	eq("§3 the exempt routes: any case, one trailing slash; not two",
		[call("/api/auth/setup", bearer).nexted, call("/API/Auth/Setup/", bearer).nexted, call("/api/eld/linxup/webhook/", bearer).nexted, call("/api/auth/setup//", bearer).nexted],
		[true, true, true, false]);
	// A long path of slashes was the slow case for a trailing-slash regex; this check has none.
	const longPath = `/${"/".repeat(16 * 1024)}x`;
	const time = (fn) => { const t = process.hrtime.bigint(); fn(); return Number(process.hrtime.bigint() - t) / 1e6; };
	const timings = [];
	for (const on of [false, true]) {
		A.writeSettings(db, on, "runner", Date.now());
		for (const header of ["Basic bWFkZTp1cA==", bearer]) timings.push(time(() => call(longPath, header)));
	}
	ok("§3 a 16 KB path takes under 5 ms through assistantAuth, switch off and on", timings.every((ms) => ms < 5), timings.map((ms) => ms.toFixed(2)).join(", "));
	db.close();
}

// ------------------------------------------------------------------ §4
section("§4 the routes that read the Authorization header themselves are exempt");
{
	const READER_RE = /headers\[\s*["']authorization["']\s*\]|headers\.authorization|\.(?:get|header)\(\s*["']authorization["']\s*\)/gi;
	const sites = (text) => (text.match(READER_RE) || []).length;
	eq("§4 server.js reads the header in exactly two places: the Linxup webhook and first-time setup", sites(SRC), 2);
	ok("§4 ...which are linxupTokenFromReq() and POST /api/auth/setup", /function linxupTokenFromReq\(req\) \{\n\tconst auth = String\(req\.headers\["authorization"\]/.test(SRC)
		&& /req\.get\("x-setup-token"\) \|\| req\.get\("authorization"\)/.test(SRC));
	// server.js above is read with routes/ spliced in; lib/ and routes/ are scanned as files too.
	const libHits = ["lib", "routes"].filter((d) => fs.existsSync(path.join(TREE, d)))
		.flatMap((d) => fs.readdirSync(path.join(TREE, d)).filter((f) => f.endsWith(".js")).map((f) => `${d}/${f}`))
		.filter((f) => f !== "lib/assistant-auth.js" && sites(readText(path.join(TREE, f))) > 0);
	eq("§4 no lib/ or routes/ module reads it (but the assistant's own)", libHits, []);
	eq("§4 both are exempt", A ? [...A.EXEMPT_PATHS] : null, ["/api/eld/linxup/webhook", "/api/auth/setup"]);
	ok("§4 the Linxup webhook route is POST /api/eld/linxup/webhook", SRC.includes('\napp.post("/api/eld/linxup/webhook", '));
	ok("§4 first-time setup is POST /api/auth/setup", SRC.includes('\napp.post("/api/auth/setup", '));
}

// ------------------------------------------------------------------ §5
section("§5 logAudit's via, as server.js has it");
{
	const at = SRC.indexOf("\nfunction logAudit(req, action, entity, entityId, details) {");
	const fnSrc = at < 0 ? "" : SRC.slice(at + 1, SRC.indexOf("\n}\n", at) + 2);
	const db = new Database(":memory:");
	db.exec(`CREATE TABLE audit_trail (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, user_id INTEGER NOT NULL, username TEXT NOT NULL,
		role TEXT NOT NULL, action TEXT NOT NULL, entity TEXT NOT NULL, entity_id TEXT DEFAULT '', details TEXT DEFAULT '', created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
	const migrate = SRC.match(/\nif \(!db\.prepare\("SELECT 1 AS one FROM pragma_table_info\('audit_trail'\) WHERE name = 'via'"\)\.get\(\)\) \{\n\tdb\.exec\("ALTER TABLE audit_trail ADD COLUMN via TEXT NOT NULL DEFAULT ''"\);\n}\n/);
	ok("§5 server.js adds the via column when it is missing", !!migrate);
	if (migrate) { new Function("db", migrate[0])(db); new Function("db", migrate[0])(db); }
	let logAudit = null;
	try { logAudit = new Function("db", `${fnSrc}\nreturn logAudit;`)(db); } catch { logAudit = null; }
	ok("§5 logAudit lifts on its own", typeof logAudit === "function");
	if (logAudit && migrate) {
		db.prepare("INSERT INTO audit_trail (timestamp, user_id, username, role, action, entity) VALUES ('2026-01-01T00:00:00Z', 1, 'old', 'Super Admin', 'old_row', 'x')").run();
		const user = { id: 4, username: "acting-made-up", role: "Super Admin" };
		logAudit({ session: { user } }, "browser_write", "thing", 1, "made-up");
		logAudit({ session: { user }, assistant: { tokenId: 9, approvalId: "appr-001" } }, "assistant_write", "thing", 2, "made-up");
		logAudit({ session: { user }, assistant: { tokenId: 9, approvalId: "" } }, "assistant_read_refusal", "thing", 3, "made-up");
		eq("§5 an old row reads '', a browser row '', the assistant's its token and approval",
			db.prepare("SELECT action, user_id, username, via FROM audit_trail ORDER BY id").all().map((r) => [r.action, r.user_id, r.username, r.via]),
			[["old_row", 1, "old", ""], ["browser_write", 4, "acting-made-up", ""], ["assistant_write", 4, "acting-made-up", "assistant:t9:aappr-001"], ["assistant_read_refusal", 4, "acting-made-up", "assistant:t9"]]);
		if (A) eq("§5 logAudit's written-out via is lib/assistant-auth.js viaOf()", db.prepare("SELECT via FROM audit_trail WHERE id > 2 ORDER BY id").all().map((r) => r.via),
			[A.viaOf({ tokenId: 9, approvalId: "appr-001" }), A.viaOf({ tokenId: 9, approvalId: "" })]);
	}
	// A table made before the column (as many runners make it) still takes a browser row.
	const bare = new Database(":memory:");
	bare.exec("CREATE TABLE audit_trail (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT, user_id INTEGER, username TEXT, role TEXT, action TEXT, entity TEXT, entity_id TEXT, details TEXT)");
	try {
		new Function("db", `${fnSrc}\nreturn logAudit;`)(bare)({ session: { user: { id: 1, username: "u", role: "Super Admin" } } }, "a", "e", 1, "d");
	} catch { /* counted below */ }
	eq("§5 a browser row still writes to a table without the column", bare.prepare("SELECT COUNT(*) AS n FROM audit_trail").get().n, 1);
	db.close();
	bare.close();
	ok("§5 the audit trail route takes ?via=assistant as via LIKE 'assistant:%'", SRC.includes(`if (req.query.via === "assistant") conditions.push("via LIKE 'assistant:%'");`));
}

// ------------------------------------------------------------------ §6-§16: the import
function exportTree() {
	const dir = path.join(TMP, "export");
	fs.mkdirSync(dir);
	for (const f of ["server.js", "package.json", "logo.png", "logo.avif"]) {
		if (fs.existsSync(path.join(TREE, f))) fs.copyFileSync(path.join(TREE, f), path.join(dir, f));
	}
	for (const d of ["lib", "routes", "onboarding-templates"]) {
		if (fs.existsSync(path.join(TREE, d))) fs.cpSync(path.join(TREE, d), path.join(dir, d), { recursive: true });
	}
	fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"));
	for (const d of ["home", "tmp"]) fs.mkdirSync(path.join(dir, d));
	return dir;
}

// The child: stubs first, then server.js, made-up accounts, then every request in order. It writes
// what it saw to result.json. Written out from this function's own text.
async function childMain(exportDir, setupFile) {
	const Module = require("module");
	const fs = require("fs");
	const net = require("net");
	const dns = require("dns");
	const path = require("path");
	const http = require("http");
	const setup = JSON.parse(fs.readFileSync(setupFile, "utf8"));
	const result = { tokens: [], bearerBodies: [], bearerSetCookie: 0 };
	const finish = (code) => { fs.writeFileSync(path.join(exportDir, "result.json"), JSON.stringify(result)); process.exit(code); };
	process.on("uncaughtException", (e) => { result.error = String((e && e.stack) || e); finish(1); });

	const op = async () => ({ data: { values: [["Load ID", "Driver", "Job Status", "Truck"]], sheets: [] } });
	const google = {
		options() {},
		auth: { GoogleAuth: class { async getClient() { return {}; } } },
		sheets: () => ({ spreadsheets: { get: op, batchUpdate: op, values: { get: op, batchGet: op, update: op, batchUpdate: op, append: op, clear: op } } }),
		drive: () => ({ files: { list: async () => ({ data: { files: [] } }), get: op, create: op } }),
	};
	const nodemailer = { createTransport: () => ({ sendMail: async () => ({ messageId: "made-up" }) }) };
	const realLoad = Module._load;
	Module._load = function (request, ...rest) {
		if (request === "googleapis") return { google };
		if (request === "nodemailer") return nodemailer;
		return realLoad.call(this, request, ...rest);
	};
	globalThis.fetch = async () => { throw new Error("test: no network (fetch)"); };
	const loopback = (h) => h === "localhost" || h === "127.0.0.1" || h === "::1";
	const connect = net.Socket.prototype.connect;
	net.Socket.prototype.connect = function (...args) {
		const a = Array.isArray(args[0]) ? args[0] : args;
		const o = a[0] && typeof a[0] === "object" ? a[0] : { port: a[0], host: a[1] };
		if (o.path || loopback(o.host || "localhost")) return connect.apply(this, args);
		throw new Error("test: no network (connect)");
	};
	const lookup = dns.lookup;
	dns.lookup = function (host, ...rest) {
		if (loopback(host)) return lookup.call(dns, host, ...rest);
		throw new Error("test: no network (dns)");
	};

	const { server, app } = require(path.join(exportDir, "server.js"));
	const Database = require(path.join(exportDir, "node_modules", "better-sqlite3"));
	const bcrypt = require(path.join(exportDir, "node_modules", "bcryptjs"));
	let A = null;
	try { A = require(path.join(exportDir, "lib", "assistant-auth.js")); } catch { A = null; }
	const db = new Database(setup.database);
	const hash = bcrypt.hashSync(setup.password, 4);
	const user = (username, role, extra = {}) => Number(db.prepare(`INSERT INTO users (username, password_hash, role, email, driver_name, full_name, must_change_password, disabled_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(username, hash, role, `${username}@example.test`, extra.driver || "", extra.full || "", extra.pw ? 1 : 0, extra.disabled ? "2026-12-01T00:00:00Z" : null).lastInsertRowid);
	const ids = {
		d: user("acting-made-up", "Super Admin", { full: "Acting Made-Up" }),
		browser: user("browser-made-up", "Super Admin"),
		shared: user("super_admin", "Super Admin"),
		disabled: user("off-made-up", "Super Admin", { disabled: true }),
		demoted: user("demoted-made-up", "Super Admin"),
		pw: user("pw-made-up", "Super Admin", { pw: true }),
		disp: user("disp-made-up", "Dispatcher"),
		driver: user("driver-made-up", "Driver", { driver: "Made Up Driver" }),
	};
	result.ids = ids;

	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const base = `http://127.0.0.1:${server.address().port}`;
	const request = (method, url, { body, cookie, bearer, auth, headers = {}, xrw = true } = {}) => new Promise((resolve, reject) => {
		const data = body === undefined ? null : JSON.stringify(body);
		const h = { ...(xrw ? { "X-Requested-With": "XMLHttpRequest" } : {}), ...headers };
		if (data) { h["Content-Type"] = "application/json"; h["Content-Length"] = Buffer.byteLength(data); }
		if (cookie) h.Cookie = cookie;
		if (bearer) h.Authorization = `Bearer ${bearer}`;
		if (auth) h.Authorization = auth;
		const req = http.request(base + url, { method, headers: h }, (res) => {
			const chunks = [];
			res.on("data", (c) => chunks.push(c));
			res.on("end", () => {
				const text = Buffer.concat(chunks).toString("utf8");
				let json = null;
				try { json = JSON.parse(text); } catch { json = null; }
				if (h.Authorization) {
					result.bearerBodies.push(text.slice(0, 2000));
					if (res.headers["set-cookie"]) result.bearerSetCookie++;
				}
				resolve({ status: res.statusCode, code: json && json.code, json, setCookie: !!res.headers["set-cookie"] });
			});
		});
		req.on("error", reject);
		if (data) req.write(data);
		req.end();
	});
	const short = (r) => [r.status, r.code || null];
	const count = (sql, ...p) => { try { return db.prepare(sql).get(...p).n; } catch { return -1; } };
	// An older tree has no via column or service_tokens: its checks fail, the run goes on.
	const rows = (sql, ...p) => { try { return db.prepare(sql).all(...p); } catch { return []; } };
	const sessions = () => count("SELECT COUNT(*) AS n FROM sessions");
	const auditRows = () => count("SELECT COUNT(*) AS n FROM audit_trail");
	// Rows a bearer request wrote, besides its refusal rows (the browser's token changes are '').
	const auditNonRefusal = () => count("SELECT COUNT(*) AS n FROM audit_trail WHERE action <> 'assistant_refused' AND COALESCE(via, '') <> ''");
	const nicknames = () => count("SELECT COUNT(*) AS n FROM chr_plan_email_nicknames");
	const login = async (username) => {
		const r = await new Promise((resolve, reject) => {
			const data = JSON.stringify({ username, password: setup.password });
			const req = http.request(`${base}/api/auth/login`, { method: "POST", headers: { "X-Requested-With": "XMLHttpRequest", "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } }, (res) => {
				res.resume();
				res.on("end", () => resolve(res));
			});
			req.on("error", reject);
			req.write(data);
			req.end();
		});
		return (r.headers["set-cookie"] || []).map((c) => c.split(";")[0]).join("; ");
	};
	const browser = await login("browser-made-up");
	const dispatcher = await login("disp-made-up");
	result.loggedIn = [!!browser, !!dispatcher];

	// The unchanged sample: no Authorization header at all.
	const sample = async () => [
		short(await request("GET", "/api/auth/session")),
		short(await request("GET", "/api/dashboard")),
		short(await request("GET", "/api/admin/kpis", { cookie: dispatcher })),
		short(await request("GET", "/api/admin/audit-trail?limit=1", { cookie: browser })),
		short(await request("POST", "/api/messages", { cookie: browser, xrw: false, body: { to: "x" } })),
		short(await request("POST", "/api/admin/chr-plan-email/nicknames", { cookie: dispatcher, body: { nickname: "XX", driverName: "Made Up Driver" } })),
	];
	result.sampleOff = await sample();

	// The Super Admin side, by a browser.
	const S = "/api/admin/assistant";
	const page = await request("GET", S, { cookie: browser });
	result.page = short(page);
	result.actorChoices = page.json && Array.isArray(page.json.actors) ? page.json.actors.map((a) => a.username) : null;
	result.pageByDispatcher = short(await request("GET", S, { cookie: dispatcher }));
	result.pageNoSession = short(await request("GET", S));
	const mk = async (name, actingUserId) => {
		const r = await request("POST", `${S}/tokens`, { cookie: browser, body: { name, actingUserId } });
		if (r.json && r.json.token) result.tokens.push(r.json.token);
		return r;
	};
	const main = await mk("Phone", ids.d);
	result.createMain = [main.status, main.json && typeof main.json.token === "string" && main.json.token.length, main.json && main.json.id];
	const tMain = main.json && main.json.token;
	const tMainId = main.json && main.json.id;
	result.tMainId = tMainId;
	result.createNoXrw = short(await request("POST", `${S}/tokens`, { cookie: browser, xrw: false, body: { name: "X", actingUserId: ids.d } }));
	result.createBadActors = [];
	for (const id of [ids.shared, ids.disabled, ids.pw, ids.disp, ids.driver, 99999]) result.createBadActors.push(short(await mk("Bad", id)));
	result.createBadName = short(await mk("<script>", ids.d));
	result.auditCreate = rows("SELECT user_id, action, entity_id, via, details FROM audit_trail WHERE action = 'assistant_token_create'");

	// Switch off: a valid token's request is answered exactly as one with no header.
	const before = { audit: auditRows(), sessions: sessions(), used: count("SELECT COUNT(*) AS n FROM service_tokens WHERE last_used_at <> ''") };
	const offWrite = { headers: { "X-Assistant-Approval-Id": "appr-off" }, body: { nickname: "OFFNICK", driverName: "Made Up Driver" } };
	result.offBearer = [short(await request("GET", "/api/dashboard", { bearer: tMain })), short(await request("GET", "/api/dashboard"))];
	result.offBearerWrite = [short(await request("POST", "/api/admin/chr-plan-email/nicknames", { bearer: tMain, ...offWrite })),
		short(await request("POST", "/api/admin/chr-plan-email/nicknames", offWrite))];
	result.offBearerSession = [short(await request("GET", "/api/auth/session", { bearer: tMain })), short(await request("GET", "/api/auth/session"))];
	result.offBasic = short(await request("GET", "/api/auth/session", { auth: "Basic bWFkZTp1cA==" }));
	// The sessions the no-header requests above made are counted too: express-session saves none
	// for a request it leaves unauthenticated.
	result.offNothingWritten = [auditRows() - before.audit, sessions() - before.sessions, count("SELECT COUNT(*) AS n FROM service_tokens WHERE last_used_at <> ''") - before.used, nicknames()];

	// The switch: Super Admin, X-Requested-With, audited.
	result.switchNoXrw = short(await request("PUT", `${S}/settings`, { cookie: browser, xrw: false, body: { enabled: true } }));
	result.switchDispatcher = short(await request("PUT", `${S}/settings`, { cookie: dispatcher, body: { enabled: true } }));
	result.switchBadBody = short(await request("PUT", `${S}/settings`, { cookie: browser, body: { enabled: "yes" } }));
	const on = await request("PUT", `${S}/settings`, { cookie: browser, body: { enabled: true } });
	result.switchOn = [on.status, on.json && on.json.settings && on.json.settings.enabled, on.json && on.json.changed];
	result.switchAudit = rows("SELECT user_id, username, action, entity_id, details, via FROM audit_trail WHERE action = 'assistant_settings'");

	result.sampleOn = await sample();
	// The routes that read the header for their own secret still get it.
	const lx = await request("POST", "/api/eld/linxup/webhook", { bearer: tMain, body: [] });
	result.linxup = [lx.status, lx.code || null, JSON.stringify(lx.json || {})];
	result.setup = short(await request("POST", "/api/auth/setup", { auth: `Bearer ${"a".repeat(43)}`, body: {} }));

	const sessionsBefore = sessions();
	const writesBefore = auditNonRefusal();
	// Mixed.
	result.mixedFake = short(await request("GET", "/api/auth/session", { bearer: tMain, cookie: "connect.sid=s%3Amade-up" }));
	result.mixedReal = short(await request("GET", "/api/auth/session", { bearer: tMain, cookie: browser }));
	// Tokens.
	result.unknown = short(await request("GET", "/api/auth/session", { bearer: crypto43() }));
	result.malformed = short(await request("GET", "/api/auth/session", { auth: "Bearer short" }));
	result.basicOn = short(await request("GET", "/api/auth/session", { auth: "Basic bWFkZTp1cA==" }));
	result.lowerScheme = short(await request("GET", "/api/auth/session", { auth: `bearer ${tMain}` }));
	const gone = await mk("Gone", ids.d);
	const revoke = await request("POST", `${S}/tokens/${gone.json && gone.json.id}/revoke`, { cookie: browser, body: {} });
	result.revoke = [revoke.status, revoke.json && revoke.json.changed];
	result.revoked = short(await request("GET", "/api/auth/session", { bearer: gone.json && gone.json.token }));
	const regen = await mk("Regen", ids.d);
	const regenerated = await request("POST", `${S}/tokens/${regen.json && regen.json.id}/regenerate`, { cookie: browser, body: {} });
	if (regenerated.json && regenerated.json.token) result.tokens.push(regenerated.json.token);
	result.regenerate = [regenerated.status, regenerated.json && regenerated.json.revokedId === (regen.json && regen.json.id)];
	result.regenOld = short(await request("GET", "/api/auth/session", { bearer: regen.json && regen.json.token }));
	result.regenNew = short(await request("GET", "/api/auth/session", { bearer: regenerated.json && regenerated.json.token }));
	// Actors that can't act, made directly (the route refuses to make them).
	const direct = (id) => {
		if (!A) return null;
		const t = A.createToken(db, { name: "Direct", actingUserId: id, by: "runner", nowMs: Date.now() });
		result.tokens.push(t.token);
		return t.token;
	};
	result.actors = {};
	for (const k of ["shared", "disabled", "pw", "disp"]) result.actors[k] = short(await request("GET", "/api/auth/session", { bearer: direct(ids[k]) }));
	const dem = await mk("Demoted", ids.demoted);
	result.demotedBefore = short(await request("GET", "/api/auth/session", { bearer: dem.json && dem.json.token }));
	db.prepare("UPDATE users SET role = 'Dispatcher' WHERE id = ?").run(ids.demoted);
	result.actors.demoted = short(await request("GET", "/api/auth/session", { bearer: dem.json && dem.json.token }));
	db.prepare("UPDATE users SET disabled_at = '2026-12-12T00:00:00Z' WHERE id = ?").run(ids.d);
	result.actors.dDisabledNow = short(await request("GET", "/api/auth/session", { bearer: tMain }));
	db.prepare("UPDATE users SET disabled_at = NULL WHERE id = ?").run(ids.d);

	// The allowlist.
	const appr = { "X-Assistant-Approval-Id": "appr-001" };
	result.notListed = short(await request("GET", "/api/users", { bearer: tMain }));
	result.notListedAudit = rows("SELECT user_id, username, role, action, entity, entity_id, details, via FROM audit_trail WHERE action = 'assistant_refused' ORDER BY id");
	result.wrongMethod = short(await request("DELETE", "/api/dashboard", { bearer: tMain, headers: appr }));
	result.earlierRoute = short(await request("GET", "/api/invoices/report/pdf", { bearer: tMain }));
	result.caseVariant = short(await request("GET", "/API/dashboard", { bearer: tMain }));
	result.slashVariant = short(await request("GET", "/api/dashboard/", { bearer: tMain }));
	result.ownRoutes = [
		short(await request("GET", S, { bearer: tMain })),
		short(await request("PUT", `${S}/settings`, { bearer: tMain, headers: appr, body: { enabled: false } })),
		short(await request("POST", `${S}/tokens`, { bearer: tMain, headers: appr, body: { name: "Self", actingUserId: ids.d } })),
	];
	// Writes need an approval id.
	const nickBody = { nickname: "MADEUP", driverName: "Made Up Driver" };
	const nickBefore = nicknames();
	result.noApproval = short(await request("POST", "/api/admin/chr-plan-email/nicknames", { bearer: tMain, body: nickBody }));
	result.badApproval = short(await request("POST", "/api/admin/chr-plan-email/nicknames", { bearer: tMain, headers: { "X-Assistant-Approval-Id": "bad id!" }, body: nickBody }));
	result.longApproval = short(await request("POST", "/api/admin/chr-plan-email/nicknames", { bearer: tMain, headers: { "X-Assistant-Approval-Id": "a".repeat(65) }, body: nickBody }));
	result.noApprovalWritten = nicknames() - nickBefore;
	// Money.
	const auditBeforeMoney = auditNonRefusal();
	result.money = [
		short(await request("PUT", "/api/invoices/1/approve", { bearer: tMain, headers: appr, body: { action: "approve" } })),
		short(await request("PUT", "/api/invoices/1/approve", { bearer: tMain, headers: appr, body: { action: "paid" } })),
		short(await request("POST", "/api/expenses/1/personal", { bearer: tMain, headers: appr, body: {} })),
		short(await request("POST", "/api/factoring/loads/LD-1", { bearer: tMain, headers: appr, body: { factored: true } })),
		short(await request("POST", "/api/factoring/process-with-triumph", { bearer: tMain, headers: appr, body: {} })),
	];
	result.moneyAudit = rows("SELECT user_id, details, via FROM audit_trail WHERE action = 'assistant_refused' AND details LIKE 'ASSISTANT_MONEY_OFF%'");
	result.moneyWritten = auditNonRefusal() - auditBeforeMoney;
	// The database export.
	result.dbExport = short(await request("POST", "/api/db/download", { bearer: tMain, headers: appr, body: {} }));
	result.nothingWrittenByRefusals = auditNonRefusal() - writesBefore;

	// Passing.
	const sess = await request("GET", "/api/auth/session", { bearer: tMain });
	result.session = [sess.status, sess.json && sess.json.user && sess.json.user.id, sess.json && sess.json.user && sess.json.user.username, sess.json && sess.json.user && sess.json.user.role];
	const nick = await request("POST", "/api/admin/chr-plan-email/nicknames", { bearer: tMain, headers: appr, body: nickBody });
	result.nick = short(nick);
	result.nickRow = db.prepare("SELECT nickname, driver_name, created_by FROM chr_plan_email_nicknames WHERE nickname = 'MADEUP'").get() || null;
	result.nickAudit = rows("SELECT user_id, username, role, action, entity_id, via FROM audit_trail WHERE action = 'chr_plan_email_nickname_add'");
	// A message: the route writes no success row of its own, so the assistant's send adds one.
	const msgBody = { from: "Dispatch", to: "Made Up Driver", message: "made-up-message-text-0001" };
	const sentByToken = await request("POST", "/api/messages", { bearer: tMain, headers: { "X-Assistant-Approval-Id": "appr-002" }, body: msgBody });
	result.msgToken = [sentByToken.status, sentByToken.json && sentByToken.json.success, sentByToken.json && sentByToken.json.id];
	const sentByBrowser = await request("POST", "/api/messages", { cookie: browser, body: { ...msgBody, message: "made-up-message-text-0002" } });
	result.msgBrowser = [sentByBrowser.status, sentByBrowser.json && sentByBrowser.json.success];
	result.msgAudit = rows("SELECT user_id, username, action, entity, entity_id, details, via FROM audit_trail WHERE action = 'message_send'");
	result.lastUsed = rows("SELECT last_used_at, last_used_ip FROM service_tokens WHERE id = ?", tMainId)[0] || null;
	result.auditVia = await request("GET", "/api/admin/audit-trail?via=assistant&limit=500", { cookie: browser }).then((r) => [r.status, r.json && r.json.logs ? r.json.logs.map((l) => l.via) : null]);
	result.auditAll = await request("GET", "/api/admin/audit-trail?limit=500", { cookie: browser }).then((r) => (r.json && r.json.logs ? r.json.logs.length : null));
	result.sessionsAfterBearer = sessions() - sessionsBefore;

	// The limits, each on its own token.
	const rd = await mk("Reads", ids.d);
	const reads = [];
	for (let i = 0; i < 121; i++) reads.push((await request("GET", "/api/auth/session", { bearer: rd.json && rd.json.token })).status);
	result.reads = [reads.slice(0, 120).every((s) => s === 200), reads[120]];
	const wr = await mk("Writes", ids.d);
	const writes = [];
	for (let i = 0; i < 21; i++) writes.push((await request("POST", "/api/admin/chr-plan-email/nicknames", { bearer: wr.json && wr.json.token, body: nickBody })).status);
	result.writes = [writes.slice(0, 20).every((s) => s === 400), writes[20]];
	result.mainAfterLimits = short(await request("GET", "/api/auth/session", { bearer: tMain }));

	// The chains, as Express holds them.
	const stack = (app._router && app._router.stack) || [];
	const routeLayers = stack.filter((l) => l.route);
	const chainOf = (method, p) => routeLayers.filter((l) => l.route.path === p && l.route.methods[method.toLowerCase()]).map((l) => l.route.stack.map((s) => s.handle));
	result.moneyChains = setup.money.map((lbl) => {
		const [method, p] = lbl.split(" ");
		return chainOf(method, p).map((c) => c.map((f) => f.name));
	});
	result.ownChains = [["GET", "/api/admin/assistant"], ["PUT", "/api/admin/assistant/settings"], ["POST", "/api/admin/assistant/tokens"],
		["POST", "/api/admin/assistant/tokens/:id/revoke"], ["POST", "/api/admin/assistant/tokens/:id/regenerate"]]
		.map(([method, p]) => chainOf(method, p).map((c) => c.map((f) => f.name)));
	result.allowChains = setup.allow.map((lbl) => {
		const [method, p] = lbl.split(" ");
		return { label: lbl, chains: chainOf(method, p).map((c) => c.map((f) => f.toString())) };
	});
	const globals = stack.filter((l) => !l.route && (l.regexp && l.regexp.fast_slash));
	result.globalNames = globals.map((l) => l.handle.name);
	result.globalTexts = globals.map((l) => l.handle.toString());

	result.auditDump = JSON.stringify(db.prepare("SELECT * FROM audit_trail").all());
	result.tokenTableDump = (() => { try { return JSON.stringify(db.prepare("SELECT * FROM service_tokens").all()); } catch { return ""; } })();
	server.close();
	db.close();
	finish(0);

	function crypto43() { return require("crypto").randomBytes(32).toString("base64url"); }
}

section("§6 the import");
const dir = exportTree();
const CHILD = path.join(TMP, "assistant-child.js");
fs.writeFileSync(CHILD, `"use strict";\n(${childMain.toString()})(...process.argv.slice(2)).catch((e) => { console.error(e && e.stack || e); process.exit(1); });\n`);
const setupFile = path.join(dir, "assistant-setup.json");
fs.writeFileSync(setupFile, JSON.stringify({
	database: path.join(dir, "scratch.db"),
	password: "made-up-password-assistant-0001",
	money: MONEY,
	allow: PLANNED,
}));
const run = spawnSync(process.execPath, [CHILD, dir, setupFile], {
	cwd: dir,
	encoding: "utf8",
	timeout: 120000,
	maxBuffer: 64 * 1024 * 1024,
	env: {
		PATH: process.env.PATH || "/usr/bin:/bin",
		LOGISX_IMPORT_ONLY: "1",
		DATABASE_PATH: path.join(dir, "scratch.db"),
		SPREADSHEET_ID: "made-up-assistant-sheet",
		SESSION_SECRET: "made-up-assistant-session-value-not-a-secret",
		NODE_ENV: "test",
		HOME: path.join(dir, "home"),
		TMPDIR: path.join(dir, "tmp"),
	},
});
let R = {};
try { R = JSON.parse(fs.readFileSync(path.join(dir, "result.json"), "utf8")); } catch { R = {}; }
const OUTPUT = `${run.stdout || ""}${run.stderr || ""}`;
ok(`§6 the import ran and reported (exit ${run.status})`, run.status === 0 && !R.error, (R.error || OUTPUT.split("\n").slice(-15).join("\n")).slice(0, 3000));
eq("§6 the browser and the Dispatcher signed in", R.loggedIn, [true, true]);

section("§7 no bearer token: every answer as before, switch off or on");
ok("§7 the sample was taken with the switch off and on", Array.isArray(R.sampleOff) && Array.isArray(R.sampleOn) && R.sampleOff.length === 6);
eq("§7 the same answers either way", R.sampleOn, R.sampleOff);
eq("§7 the sample's answers: session 200, dashboard 401, KPIs 403 for a Dispatcher, audit 200, a write without the header 403, nicknames 403 for a Dispatcher",
	(R.sampleOff || []).map((s) => s[0]), [200, 401, 403, 200, 403, 403]);
ok("§7 the Linxup webhook answers for itself with a bearer token, switch on (503: not configured here)", R.linxup && R.linxup[0] === 503 && !/ASSISTANT|FEATURE_OFF/.test(R.linxup[2]), JSON.stringify(R.linxup));
eq("§7 first-time setup answers for itself with a bearer token, switch on", R.setup, [400, null]);
eq("§7 switch off, a Basic header is left as it was", R.offBasic, (R.sampleOff || [])[0]);

section("§8 the Super Admin side: browser only, Super Admin only, audited");
eq("§8 the page: 200 for a Super Admin, 403 for a Dispatcher, 401 without a session", [R.page, R.pageByDispatcher, R.pageNoSession], [[200, null], [403, null], [401, null]]);
eq("§8 the accounts offered: the named Super Admins that can act", R.actorChoices, ["acting-made-up", "browser-made-up", "demoted-made-up"]);
ok("§8 a token is made once, 43 characters", R.createMain && R.createMain[0] === 201 && R.createMain[1] === 43, JSON.stringify(R.createMain));
eq("§8 a write without X-Requested-With is refused", R.createNoXrw, [403, "CSRF_HEADER_REQUIRED"]);
eq("§8 no token for the shared login, a disabled account, a forced password change, a Dispatcher, a Driver or no account",
	R.createBadActors, Array(6).fill([400, "INVALID_ACTING_USER"]));
eq("§8 a bad name is refused", R.createBadName, [400, "INVALID_NAME"]);
ok("§8 each made token is audited by number, acting account named, never its value",
	Array.isArray(R.auditCreate) && R.auditCreate.length >= 1 && R.auditCreate.every((r) => r.user_id === R.ids.browser && r.via === "" && /^Assistant token #\d+ "/.test(r.details)));
eq("§8 the switch: no X-Requested-With 403, a Dispatcher 403, a bad body 400",
	[R.switchNoXrw, R.switchDispatcher, R.switchBadBody], [[403, "CSRF_HEADER_REQUIRED"], [403, null], [400, "INVALID_SETTINGS"]]);
eq("§8 the switch turns on", R.switchOn, [200, true, true]);
eq("§8 the change is audited once, by the browser, via ''", (R.switchAudit || []).map((r) => [r.user_id, r.action, r.entity_id, r.details, r.via]),
	[[R.ids && R.ids.browser, "assistant_settings", "assistant.enabled", "Assistant access: off -> on", ""]]);
eq("§8 the revoke and regenerate routes work", [R.revoke, R.regenerate], [[200, true], [201, true]]);
eq("§8 a bearer request to the assistant's own routes is refused", R.ownRoutes, Array(3).fill([403, "ASSISTANT_ROUTE_NOT_ALLOWED"]));
ok("§8 ...and each of those routes is behind requireRole, then browserOnly", Array.isArray(R.ownChains) && R.ownChains.length === 5
	&& R.ownChains.every((c) => c.length === 1 && c[0][1] === "browserOnly" && /^assistant/.test(c[0][c[0].length - 1])), JSON.stringify(R.ownChains));

section("§9 the switch off: a valid token changes nothing, nothing written");
ok("§9 a read with the token answers as one with no header (401 from requireAuth)", R.offBearer && R.offBearer[0][0] === 401
	&& JSON.stringify(R.offBearer[0]) === JSON.stringify(R.offBearer[1]), JSON.stringify(R.offBearer));
ok("§9 a write with the token answers as one with no header (401)", R.offBearerWrite && R.offBearerWrite[0][0] === 401
	&& JSON.stringify(R.offBearerWrite[0]) === JSON.stringify(R.offBearerWrite[1]), JSON.stringify(R.offBearerWrite));
ok("§9 the session check with the token answers as one with no header (200, not signed in)", R.offBearerSession && R.offBearerSession[0][0] === 200
	&& JSON.stringify(R.offBearerSession[0]) === JSON.stringify(R.offBearerSession[1]), JSON.stringify(R.offBearerSession));
eq("§9 no audit row, session, last use or nickname", R.offNothingWritten, [0, 0, 0, 0]);

section("§10 the refusals, each with its code");
eq("§10 a bearer token with a session cookie: 400 ASSISTANT_MIXED_AUTH", [R.mixedFake, R.mixedReal], [[400, "ASSISTANT_MIXED_AUTH"], [400, "ASSISTANT_MIXED_AUTH"]]);
eq("§10 an unknown, malformed, lower-case-scheme, revoked or replaced token: 401",
	[R.unknown, R.malformed, R.lowerScheme, R.revoked, R.regenOld], Array(5).fill([401, "ASSISTANT_TOKEN_INVALID"]));
eq("§10 switch on, a header that is not Bearer (Basic) is left as it was", R.basicOn, (R.sampleOn || [])[0]);
eq("§10 the replacing token works", R.regenNew, [200, null]);
eq("§10 the acting account: shared login, disabled, forced password change, Dispatcher, demoted after, disabled after: 401",
	R.actors && [R.actors.shared, R.actors.disabled, R.actors.pw, R.actors.disp, R.actors.demoted, R.actors.dDisabledNow], Array(6).fill([401, "ASSISTANT_ACTOR_INVALID"]));
eq("§10 ...the demoted account's token worked before", R.demotedBefore, [200, null]);
eq("§10 a route not on the list: 403", R.notListed, [403, "ASSISTANT_ROUTE_NOT_ALLOWED"]);
{
	const row = (R.notListedAudit || [])[0] || {};
	eq("§10 ...with a refusal row naming the acting account and the token by number",
		[row.user_id, row.username, row.role, row.action, row.entity, row.entity_id, row.via, String(row.details || "").split(" [")[0]],
		[R.ids && R.ids.d, "acting-made-up", "Super Admin", "assistant_refused", "service_token", String(R.tMainId), `assistant:t${R.tMainId}`, "ASSISTANT_ROUTE_NOT_ALLOWED: GET /api/users"]);
}
eq("§10 a listed path with another method, an earlier route, another case, a trailing slash: 403",
	[R.wrongMethod, R.earlierRoute, R.caseVariant, R.slashVariant], Array(4).fill([403, "ASSISTANT_ROUTE_NOT_ALLOWED"]));
eq("§10 a write without an approval id, with a malformed one, with one too long: 400",
	[R.noApproval, R.badApproval, R.longApproval], Array(3).fill([400, "ASSISTANT_APPROVAL_ID_REQUIRED"]));
eq("§10 ...nothing written", R.noApprovalWritten, 0);
eq("§10 every money route: 403 ASSISTANT_MONEY_OFF", R.money, Array(5).fill([403, "ASSISTANT_MONEY_OFF"]));
ok("§10 ...with a refusal row, via the token and approval", Array.isArray(R.moneyAudit) && R.moneyAudit.length >= 1
	&& R.moneyAudit.every((r) => r.user_id === R.ids.d && r.via === `assistant:t${R.tMainId}:aappr-001`), JSON.stringify(R.moneyAudit));
eq("§10 ...and nothing else written", R.moneyWritten, 0);
eq("§10 the database export (refuseCrossOriginStrict): refused, by the allowlist", R.dbExport, [403, "ASSISTANT_ROUTE_NOT_ALLOWED"]);
eq("§10 no refusal wrote anything but its refusal row", R.nothingWrittenByRefusals, 0);
ok("§10 the body rule sits on each money route, after the role gate", Array.isArray(R.moneyChains) && R.moneyChains.length === 4
	&& R.moneyChains.every((c) => c.length === 1 && c[0].includes("assistantBodyRule") && c[0].indexOf("assistantBodyRule") > 0), JSON.stringify(R.moneyChains));

section("§11 passing requests");
eq("§11 a read acts as the named Super Admin", R.session, [200, R.ids && R.ids.d, "acting-made-up", "Super Admin"]);
eq("§11 a write runs the route as it is", R.nick, [201, null]);
eq("§11 ...its row names the acting account", R.nickRow, { nickname: "MADEUP", driver_name: "Made Up Driver", created_by: "acting-made-up" });
eq("§11 ...its own audit row has the account and via assistant:t<id>:a<approval>",
	(R.nickAudit || []).map((r) => [r.user_id, r.username, r.role, r.action, r.entity_id, r.via]),
	[[R.ids && R.ids.d, "acting-made-up", "Super Admin", "chr_plan_email_nickname_add", "MADEUP", `assistant:t${R.tMainId}:aappr-001`]]);
eq("§11 a message sent with the token goes, as does a browser's", [R.msgToken && R.msgToken.slice(0, 2), R.msgBrowser], [[200, true], [200, true]]);
eq("§11 ...the assistant's leaves one message_send row with its account, the message id and via; the browser's none",
	(R.msgAudit || []).map((r) => [r.user_id, r.username, r.entity, r.entity_id, r.via]),
	[[R.ids && R.ids.d, "acting-made-up", "message", String(R.msgToken && R.msgToken[2]), `assistant:t${R.tMainId}:aappr-002`]]);
ok("§11 ...naming the recipient's kind, never the text", (R.msgAudit || []).length === 1 && /sent to a Driver/.test(R.msgAudit[0].details)
	&& !/made-up-message-text/.test(R.auditDump || ""), JSON.stringify(R.msgAudit));
ok("§11 the token's last use is kept with its address", R.lastUsed && /^\d{4}-\d\d-\d\dT/.test(R.lastUsed.last_used_at) && /127\.0\.0\.1/.test(R.lastUsed.last_used_ip), JSON.stringify(R.lastUsed));
ok("§11 ?via=assistant lists the assistant's rows only", R.auditVia && R.auditVia[0] === 200 && R.auditVia[1].length >= 3
	&& R.auditVia[1].every((v) => /^assistant:t\d+(:a[A-Za-z0-9_-]+)?$/.test(v)) && R.auditAll > R.auditVia[1].length, JSON.stringify(R.auditVia));

section("§12 no session row and no cookie for a bearer request");
eq("§12 no session row was made by any bearer request", R.sessionsAfterBearer, 0);
eq("§12 no bearer answer set a cookie", R.bearerSetCookie, 0);

section("§13 the token in no log line, audit row or answer");
{
	const tokens = (R.tokens || []).filter((t) => typeof t === "string" && t.length === 43);
	ok("§13 the run made tokens to look for", tokens.length >= 8, tokens.length);
	const leaks = (text) => tokens.filter((t) => String(text || "").includes(t)).length;
	eq("§13 not in the server's output", leaks(OUTPUT), 0);
	eq("§13 not in any audit row", leaks(R.auditDump), 0);
	eq("§13 not in service_tokens", leaks(R.tokenTableDump), 0);
	eq("§13 not in any answer to a bearer request", leaks((R.bearerBodies || []).join("\n")), 0);
}

section("§14 the rate limits");
eq("§14 reads: 120 a minute, then 429", R.reads, [true, 429]);
eq("§14 writes: 20 a minute, then 429", R.writes, [true, 429]);
eq("§14 another token is not limited by them", R.mainAfterLimits, [200, null]);

section("§15 every allowlisted route and the chain before it work without session methods");
{
	const SESSION_METHOD_RE = /\breq\.session(?:ID|Store)\b|\breq\.session\.(?:save|regenerate|destroy|reload|touch|cookie|id)\b/;
	const missing = (R.allowChains || []).filter((c) => c.chains.length !== 1).map((c) => `${c.label}: ${c.chains.length}`);
	eq("§15 each allowlisted route is registered once", missing, []);
	const users = (R.allowChains || []).filter((c) => c.chains.some((ch) => ch.some((t) => SESSION_METHOD_RE.test(t)))).map((c) => c.label);
	eq("§15 none of their handlers uses a session method", users, []);
	const names = R.globalNames || [];
	const at = names.indexOf("assistantAuth");
	ok("§15 assistantAuth is the global middleware just before express-session", at >= 0 && names[at + 1] === "session", JSON.stringify(names));
	const after = (R.globalTexts || []).slice(at + 2);
	eq("§15 no global middleware after it uses a session method", after.filter((t) => SESSION_METHOD_RE.test(t)).length, 0);
}

section("§16 the route snapshot");
{
	const lines = FIXTURE.split("\n");
	const has = (prefix) => lines.filter((l) => l.startsWith(prefix)).length === 1;
	ok("§16 the five Super Admin routes are in it", ["GET /api/admin/assistant · ", "PUT /api/admin/assistant/settings · ", "POST /api/admin/assistant/tokens · ",
		"POST /api/admin/assistant/tokens/:id/revoke · ", "POST /api/admin/assistant/tokens/:id/regenerate · "].every(has));
	ok("§16 assistantAuth is the global middleware just before sessionMiddleware", /\nUSE \/ · assistantAuth\.assistantAuth=assistantAuth \(lib mount\)[^\n]*\nUSE \/ · sessionMiddleware=session /.test(FIXTURE)
		|| /\nUSE \/ · assistantAuth\.assistantAuth=assistantAuth@[0-9a-f]{12}[^\n]*\nUSE \/ · sessionMiddleware=session /.test(FIXTURE));
	ok("§16 the four money routes carry assistantBodyRule", MONEY.every((l) => lines.some((x) => x.startsWith(`${l} · `) && /assistantBodyRule/.test(x))));
}

console.log(`\n${pass} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
