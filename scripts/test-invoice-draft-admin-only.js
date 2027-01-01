#!/usr/bin/env node
/**
 * scripts/test-invoice-draft-admin-only.js — invoice drafting is Super Admin only
 * (owner, 2026-09-26).
 *
 * A draft is addressed to the rate con's documents email, names the broker, and
 * on ?dryRun=1 returns the rate con's own bytes. Every invoice-draft route
 * therefore answers anyone but Super Admin at its first middleware, before any
 * read, limiter or cross-site check:
 *   POST /api/loads/:loadId/draft-invoice   (and its alias …/draft-bison-invoice,
 *                                           ?dryRun=1 included)
 *   POST /api/loads/:loadId/invoice-preview
 *   GET  /api/loads/:loadId/invoice-draft
 *   GET  /api/loads/:loadId/invoice-lines, POST …/invoice-lines and
 *   POST …/invoice-lines/:id/void (B20 advance lines; their flag gate,
 *        brokerInvoiceLinesGate, sits after the role gate and is pinned by
 *        scripts/test-invoice-lines-admin-only.js)
 * and the dashboard offers them to nobody else: CompletedLoadsTab.vue shows the
 * Draft Invoice button, the approved-draft line and its Review link to Super
 * Admin only, and asks GET …/invoice-draft for nobody else (when the load dialog
 * opens, after an approve, and in the Approve re-check while automatic drafts are on).
 *
 * WHAT IS REAL. Each registration is lifted from server.js whole and executed
 * against a capturing `app`, with the real requireRole (self-contained by
 * design, see the CSRF note in server.js). What follows it (refuseCrossSite, the
 * limiters) is a counting pass-through stub, and the handler is never run: the
 * question is who reaches it. §1 finds the routes by scanning EVERY registration
 * for an /api/loads/… draft or invoice path, so a new one fails this runner until
 * it is gated and listed here.
 *
 * DISCRIMINATION: §3 re-admits Dispatcher on each registration in turn, and
 * breaks each client gate in turn, and requires the matching assertion to flip.
 *
 * The automatic drafts too (§4, §5): the routes lib/auto-invoice-job.js mounts
 * (GET/PUT /api/auto-invoice/settings, GET …/status, POST …/loads/:loadKey/checked
 * and …/retry), mounted by server.js's <auto-invoice-wiring> block with its own
 * requireRole, admit Super Admin alone, at their first middleware, before the
 * cross-site check; and CompletedLoadsTab.vue shows their chip, toggle, dialog
 * line and settings dialog, and calls them, for a Super Admin only. Each gate is
 * broken in turn and must be caught.
 *
 * The factoring routes too (§6): lib/factoring-routes.js mounts marking,
 * "Handled in Triumph's process" and the button draft's "Check Gmail"
 * (POST /api/loads/:loadId/invoice-draft-inflight/resolve), from server.js's
 * <factoring-wiring> block; each admits Super Admin alone, then the cross-site
 * guard.
 *
 * Pure: no server, no port, no app.db, no network.
 * Run: node scripts/test-invoice-draft-admin-only.js
 */
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const SRC = require("./lib/server-source").serverSource();
const TAB_PATH = path.join(ROOT, "client", "src", "components", "dashboard", "CompletedLoadsTab.vue");
const TAB = fs.readFileSync(TAB_PATH, "utf8");

let passed = 0;
let failed = 0;
function ok(name, cond, detail) {
	if (cond) { passed++; console.log(`ok    ${name}`); }
	else { failed++; console.log(`FAIL  ${name}${detail ? `  (${detail})` : ""}`); }
}
function fatal(msg) { console.error(`FAIL  ${msg}`); process.exit(1); }

// --- lifting ---------------------------------------------------------------
// A bracket matcher that skips strings, template literals and comments, so a
// bracket or `;` inside one cannot end a lift early.
function skipString(src, i) {
	const q = src[i];
	for (i++; i < src.length && src[i] !== q; i++) if (src[i] === "\\") i++;
	return i;
}
function closeOf(src, open) {
	const want = { "(": ")", "[": "]", "{": "}" };
	const stack = [];
	for (let i = open; i < src.length; i++) {
		const c = src[i], n = src[i + 1];
		if (c === "/" && n === "/") { i = src.indexOf("\n", i); continue; }
		if (c === "/" && n === "*") { i = src.indexOf("*/", i) + 1; continue; }
		if (c === '"' || c === "'" || c === "`") { i = skipString(src, i); continue; }
		if (want[c]) stack.push(want[c]);
		else if (c === ")" || c === "]" || c === "}") {
			if (stack.pop() !== c) fatal(`unbalanced ${c} at offset ${i}`);
			if (!stack.length) return i + 1;
		}
	}
	return fatal("unterminated bracket");
}
function liftFn(name) {
	const at = SRC.indexOf(`\nfunction ${name}(`);
	if (at < 0) fatal(`could not locate function ${name} in server.js`);
	const bodyOpen = SRC.indexOf("{", closeOf(SRC, SRC.indexOf("(", at)));
	return SRC.slice(at + 1, closeOf(SRC, bodyOpen));
}
const requireRole = new Function(`${liftFn("requireRole")}\nreturn requireRole;`)();

// Every route registration in server.js — `app.<verb>(` at a line start — with
// the path literals of its FIRST argument (a string, or an array of strings).
// Only that argument is parsed: a handler body holds regex literals a bracket
// matcher cannot read. The registration itself is lifted by lines, from its
// first line to the `);` / `});` that closes it at column 0 (the file's shape).
function registrations(src) {
	const out = [];
	const lines = src.split("\n");
	lines.forEach((line, i) => {
		const m = line.match(/^app\.(get|post|put|patch|delete|all)\(/);
		if (!m) return;
		const rest = [line.slice(m[0].length), ...lines.slice(i + 1, i + 4)].join("\n").trimStart();
		let argText = "";
		if (rest[0] === '"') argText = rest.slice(0, skipString(rest, 0) + 1);
		else if (rest[0] === "[") {
			let j = 1;
			for (; j < rest.length && rest[j] !== "]"; j++) if (rest[j] === '"') j = skipString(rest, j);
			argText = rest.slice(0, j + 1);
		}
		const paths = (argText.match(/"(\/[^"]*)"/g) || []).map((q) => q.slice(1, -1));
		let end = i;
		while (end < lines.length && lines[end] !== ");" && lines[end] !== "});") end++;
		out.push({ verb: m[1], paths, lift: () => lines.slice(i, end + 1).join("\n") });
	});
	return out;
}
const IS_DRAFT_PATH = (p) => /^\/api\/loads\/.*(draft|invoice)/.test(p);
const draftRegs = (src) => registrations(src).filter((r) => r.paths.some(IS_DRAFT_PATH))
	.map((r) => ({ verb: r.verb, paths: r.paths, text: r.lift() }));

// Execute one registration against a capturing app. The middleware after the
// role gate is a counting pass-through; the handler is captured, never run.
const stubs = { calls: 0 };
const passThrough = (req, res, next) => { stubs.calls++; next(); };
function build(reg) {
	let captured = null;
	const app = { [reg.verb]: (p, ...chain) => { captured = { paths: [].concat(p), chain }; } };
	new Function("app", "requireRole", "refuseCrossSite", "draftInvoiceLimiter", "invoicePreviewLimiter", "brokerInvoiceLinesGate", reg.text)(
		app, requireRole, passThrough, passThrough, passThrough, passThrough);
	if (!captured) fatal(`the lifted registration for ${reg.paths.join(", ")} did not register`);
	return captured;
}
// Walk the chain up to the handler, the way Express does. `reached` is whether
// every middleware handed on, i.e. whether the handler would have run.
function call(route, verb, user, query = {}) {
	stubs.calls = 0;
	const req = {
		method: verb.toUpperCase(),
		path: route.paths[0], url: route.paths[0], originalUrl: route.paths[0],
		params: { loadId: "L-100" }, query, body: {},
		headers: { "x-requested-with": "XMLHttpRequest" },
		route: { path: route.paths[0] },
		session: user ? { user: { ...user } } : {},
	};
	const res = {
		statusCode: 200, body: undefined,
		status(c) { this.statusCode = c; return this; },
		json(b) { this.body = b; return this; },
		setHeader() {}, end() { return this; },
	};
	let reached = true;
	for (const mw of route.chain.slice(0, -1)) {
		let next = false;
		mw(req, res, () => { next = true; });
		if (!next) { reached = false; break; }
	}
	return { reached, status: res.statusCode, stubCalls: stubs.calls };
}

const USERS = {
	"Super Admin": { id: 1, role: "Super Admin", username: "super_admin" },
	Dispatcher: { id: 2, role: "Dispatcher", username: "dispatch1" },
	Driver: { id: 3, role: "Driver", username: "LogisX-1001", driverName: "Desilas Knox" },
	Investor: { id: 4, role: "Investor", username: "investor1" },
};

// Who reaches each registration's handler. [] when nothing unexpected happened.
function gateViolations(src) {
	const v = [];
	for (const reg of draftRegs(src)) {
		const route = build(reg);
		const label = `${reg.verb.toUpperCase()} ${reg.paths.join(" + ")}`;
		const sa = call(route, reg.verb, USERS["Super Admin"]);
		if (!sa.reached) v.push(`${label}: Super Admin does not reach the handler (${sa.status})`);
		for (const role of ["Dispatcher", "Driver", "Investor"]) {
			for (const query of [{}, { dryRun: "1" }]) {
				const r = call(route, reg.verb, USERS[role], query);
				if (r.reached || r.status !== 403) v.push(`${label}${query.dryRun ? "?dryRun=1" : ""}: ${role} gets ${r.reached ? "the handler" : r.status}`);
				else if (r.stubCalls) v.push(`${label}: ${role}'s refusal ran ${r.stubCalls} middleware after the gate`);
			}
		}
		const anon = call(route, reg.verb, null);
		if (anon.reached || anon.status !== 401) v.push(`${label}: no session gets ${anon.reached ? "the handler" : anon.status}`);
		const first = route.chain[0] && route.chain[0].toString();
		if (!first || !/roles\.includes/.test(first)) v.push(`${label}: the role gate is not the first middleware`);
	}
	return v;
}

// --- the client ------------------------------------------------------------
// Is `at` inside a `<template v-if="auth.isSuperAdmin">` … `</template>` block,
// or inside a tag that carries that v-if itself?
function gatedAt(src, at) {
	const tagStart = src.lastIndexOf("<", at);
	const tagEnd = src.indexOf(">", at);
	if (/\bv-if="auth\.isSuperAdmin"/.test(src.slice(tagStart, tagEnd))) return true;
	const OPEN = '<template v-if="auth.isSuperAdmin">';
	for (let s = src.indexOf(OPEN); s >= 0 && s < at; s = src.indexOf(OPEN, s + 1)) {
		let depth = 0;
		const re = /<template\b|<\/template>/g;
		re.lastIndex = s;
		for (let m; (m = re.exec(src));) {
			depth += m[0] === "</template>" ? -1 : 1;
			if (depth === 0) { if (m.index > at) return true; break; }
		}
	}
	return false;
}
function clientViolations(src) {
	const v = [];
	const all = (needle) => { const out = []; for (let i = src.indexOf(needle); i >= 0; i = src.indexOf(needle, i + 1)) out.push(i); return out; };
	const clicks = all('@click="draftInvoice"');
	if (clicks.length !== 2) v.push(`expected the Draft Invoice button and the Review link, found ${clicks.length} draftInvoice click(s)`);
	clicks.forEach((i) => { if (!gatedAt(src, i)) v.push(`a draftInvoice control at offset ${i} is not Super Admin only`); });
	const line = all("approvedDraft.recipient");
	if (!line.length) v.push("the approved-draft line was not found");
	line.forEach((i) => { if (!gatedAt(src, i)) v.push("the approved-draft line (recipient) is not Super Admin only"); });
	const gets = all("/invoice-draft`");
	if (gets.length !== 3) v.push(`expected three GET …/invoice-draft call sites (the dialog's open, after an approve, the Approve re-check), found ${gets.length}`);
	for (const i of gets) {
		const fnStart = Math.max(src.lastIndexOf("\nasync function ", i), src.lastIndexOf("\nfunction ", i));
		if (!src.slice(fnStart, i).includes("auth.isSuperAdmin")) v.push(`the GET …/invoice-draft at offset ${i} is not skipped for other roles`);
	}
	if (!/async function draftInvoice\(\) \{\n\s*if \(!auth\.isSuperAdmin\b/.test(src)) v.push("draftInvoice() does not refuse a non-Super-Admin first");
	return v;
}

// ===========================================================================
console.log("\n§1  every invoice-draft route admits Super Admin alone");
// ===========================================================================
const regs = draftRegs(SRC);
const paths = regs.flatMap((r) => r.paths.map((p) => `${r.verb.toUpperCase()} ${p}`)).sort();
ok(`the invoice-draft registrations are exactly the known seven paths (${paths.join(", ")})`,
	paths.join() === [
		"GET /api/loads/:loadId/invoice-draft",
		"GET /api/loads/:loadId/invoice-lines",
		"POST /api/loads/:loadId/draft-bison-invoice",
		"POST /api/loads/:loadId/draft-invoice",
		"POST /api/loads/:loadId/invoice-lines",
		"POST /api/loads/:loadId/invoice-lines/:id/void",
		"POST /api/loads/:loadId/invoice-preview",
	].join());
for (const reg of regs) {
	const route = build(reg);
	const label = `${reg.verb.toUpperCase()} ${reg.paths.join(" + ")}`;
	const sa = call(route, reg.verb, USERS["Super Admin"]);
	ok(`${label}: Super Admin reaches the handler`, sa.reached, `status ${sa.status}`);
	for (const role of ["Dispatcher", "Driver", "Investor"]) {
		const r = call(route, reg.verb, USERS[role]);
		ok(`${label}: ${role} is refused 403 at the gate, before the cross-site check and the limiter`,
			!r.reached && r.status === 403 && r.stubCalls === 0, `reached ${r.reached}, status ${r.status}, after-gate calls ${r.stubCalls}`);
	}
	ok(`${label}: no session is refused 401`, !call(route, reg.verb, null).reached);
}
{
	const draft = regs.find((r) => r.paths.includes("/api/loads/:loadId/draft-invoice"));
	const r = call(build(draft), "post", USERS.Dispatcher, { dryRun: "1" });
	ok("?dryRun=1 (the preview that returns the rate con's bytes) is refused to a Dispatcher the same way",
		!r.reached && r.status === 403, `status ${r.status}`);
}
ok("no gate violation anywhere (the list §3 checks against)", gateViolations(SRC).length === 0, gateViolations(SRC).join("; "));

// ===========================================================================
console.log("\n§2  the dashboard offers drafting to Super Admin alone");
// ===========================================================================
const cv = clientViolations(TAB);
ok("CompletedLoadsTab.vue: the Draft Invoice button, the approved-draft line and its Review link are Super Admin only, and GET …/invoice-draft is asked for nobody else",
	cv.length === 0, cv.join("; "));
{
	const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) return e.name === "node_modules" || e.name === "dist" ? [] : walk(p);
		return /\.(vue|js|ts|html)$/.test(e.name) ? [p] : [];
	});
	// The legacy public/ pages are gone; a page put back there is still searched.
	const legacyDir = path.join(ROOT, "public");
	const files = [...walk(path.join(ROOT, "client", "src")), ...(fs.existsSync(legacyDir) ? walk(legacyDir) : [])];
	const rel = (f) => path.relative(ROOT, f).split(path.sep).join("/");
	const callers = files.filter((f) => /\/(draft-invoice|draft-bison-invoice|invoice-preview|invoice-draft)\b/.test(
		fs.readFileSync(f, "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*|<!--)/.test(l)).join("\n"))).map(rel).sort();
	ok(`the draft routes are called only by CompletedLoadsTab.vue and the preview modal (${callers.join(", ")})`,
		callers.join() === "client/src/components/dashboard/CompletedLoadsTab.vue,client/src/components/dashboard/InvoiceDraftPreviewModal.vue");
	const mounts = files.filter((f) => /<InvoiceDraftPreviewModal\b/.test(fs.readFileSync(f, "utf8"))).map(rel);
	ok("...and the preview modal is mounted only by CompletedLoadsTab.vue, which opens it only from draftInvoice()",
		mounts.join() === "client/src/components/dashboard/CompletedLoadsTab.vue" &&
		(TAB.match(/previewData\.value = (?!null)/g) || []).length === 1 &&
		TAB.indexOf("previewData.value = r") > TAB.indexOf("async function draftInvoice()"));
}

// ===========================================================================
console.log("\n§3  DISCRIMINATION: re-open each gate, require an assertion to flip");
// ===========================================================================
for (const reg of regs) {
	const label = `${reg.verb.toUpperCase()} ${reg.paths.join(" + ")}`;
	const from = 'requireRole("Super Admin")';
	if (reg.text.split(from).length - 1 !== 1) { ok(`mutant anchor found once in ${label}`, false); continue; }
	const mutated = SRC.replace(reg.text, reg.text.replace(from, 'requireRole("Super Admin", "Dispatcher")'));
	const v = gateViolations(mutated);
	ok(`MUTANT Dispatcher re-admitted to ${label}: caught (${v.length} violation(s), e.g. "${v[0] || "none"}")`,
		v.some((s) => s.startsWith(label) && s.includes("Dispatcher gets the handler")));
}
for (const [name, from, to] of [
	["the Draft Invoice button shows to every role", '<button v-if="auth.isSuperAdmin" type="button" :disabled="drafting" :style="draftBtnStyle"', '<button type="button" :disabled="drafting" :style="draftBtnStyle"'],
	["the approved-draft line and Review link show to every role", '<template v-if="auth.isSuperAdmin">\n            <div v-if="draftResult"', '<template v-if="true">\n            <div v-if="draftResult"'],
	["openDetail asks every role for GET …/invoice-draft", "if (lid && auth.isSuperAdmin) p.push(api.get(`/api/loads/${encodeURIComponent(lid)}/invoice-draft`)", "if (lid) p.push(api.get(`/api/loads/${encodeURIComponent(lid)}/invoice-draft`)"],
	["the Approve re-check reads every role's drafts", "async function beforeApproveDraft() {\n  if (!auth.isSuperAdmin || ", "async function beforeApproveDraft() {\n  if ("],
]) {
	if (TAB.split(from).length - 1 !== 1) { ok(`client mutant anchor found once: ${name}`, false); continue; }
	ok(`MUTANT ${name}: caught`, clientViolations(TAB.replace(from, to)).length > 0);
}

// ===========================================================================
console.log("\n§4  the automatic drafts' routes admit Super Admin alone");
// ===========================================================================
// lib/auto-invoice-job.js mount(), from the module's text (a mutant below is
// that text changed), registered on a capturing app with the real requireRole.
const JOB_FILE = path.join(ROOT, "lib", "auto-invoice-job.js");
const JOB_SRC = fs.readFileSync(JOB_FILE, "utf8");
const jobRequire = require("module").createRequire(JOB_FILE);
function autoRoutes(jobSrc) {
	const mod = { exports: {} };
	new Function("module", "exports", "require", jobSrc)(mod, mod.exports, jobRequire);
	const regs = [];
	const app = {};
	for (const verb of ["get", "put", "post", "patch", "delete", "all", "use"]) app[verb] = (p, ...chain) => { regs.push({ verb, paths: [p], chain }); };
	// Off: no table and no handler runs; mount() registers the same routes in every mode.
	mod.exports.create({ env: {} }).mount(app, { requireRole, refuseCrossSite: passThrough });
	return regs;
}
function autoGateViolations(jobSrc) {
	const v = [];
	for (const route of autoRoutes(jobSrc)) {
		const label = `${route.verb.toUpperCase()} ${route.paths[0]}`;
		if (!call(route, route.verb, USERS["Super Admin"]).reached) v.push(`${label}: Super Admin does not reach the handler`);
		for (const role of ["Dispatcher", "Driver", "Investor"]) {
			const r = call(route, route.verb, USERS[role]);
			if (r.reached || r.status !== 403) v.push(`${label}: ${role} gets ${r.reached ? "the handler" : r.status}`);
			else if (r.stubCalls) v.push(`${label}: ${role}'s refusal ran ${r.stubCalls} middleware after the gate`);
		}
		const anon = call(route, route.verb, null);
		if (anon.reached || anon.status !== 401) v.push(`${label}: no session gets ${anon.reached ? "the handler" : anon.status}`);
		const first = route.chain[0] && route.chain[0].toString();
		if (!first || !/roles\.includes/.test(first)) v.push(`${label}: the role gate is not the first middleware`);
	}
	return v;
}
{
	const routes = autoRoutes(JOB_SRC);
	const autoPaths = routes.map((r) => `${r.verb.toUpperCase()} ${r.paths[0]}`).sort();
	ok(`the automatic drafts' routes are exactly the known five (${autoPaths.join(", ")})`, autoPaths.join() === [
		"GET /api/auto-invoice/settings",
		"GET /api/auto-invoice/status",
		"POST /api/auto-invoice/loads/:loadKey/checked",
		"POST /api/auto-invoice/loads/:loadKey/retry",
		"PUT /api/auto-invoice/settings",
	].join());
	for (const route of routes) {
		const label = `${route.verb.toUpperCase()} ${route.paths[0]}`;
		ok(`${label}: Super Admin reaches the handler`, call(route, route.verb, USERS["Super Admin"]).reached);
		for (const role of ["Dispatcher", "Driver", "Investor"]) {
			const r = call(route, route.verb, USERS[role]);
			ok(`${label}: ${role} is refused 403 at the gate, before the cross-site check`, !r.reached && r.status === 403 && r.stubCalls === 0,
				`reached ${r.reached}, status ${r.status}, after-gate calls ${r.stubCalls}`);
		}
		ok(`${label}: no session is refused 401`, !call(route, route.verb, null).reached);
	}
	const writes = routes.filter((r) => r.verb !== "get");
	ok("every write runs the cross-site guard right after the role gate", writes.length === 3 && writes.every((r) => r.chain.length === 3 && r.chain[1] === passThrough));
	ok("no gate violation among them (the list the mutant checks against)", autoGateViolations(JOB_SRC).length === 0, autoGateViolations(JOB_SRC).join("; "));

	const start = SRC.indexOf("// <auto-invoice-wiring>");
	const end = SRC.indexOf("// </auto-invoice-wiring>");
	const block = start >= 0 && end > start ? SRC.slice(start, end) : "";
	ok("server.js mounts them from its <auto-invoice-wiring> block, with its own requireRole and refuseCrossSite",
		block.split("autoInvoice.mount(").length === 2 && /autoInvoice\.mount\(app, \{\n\t\trequireRole,\n\t\trefuseCrossSite,\n\t\tstopLimiter: rateLimit\(/.test(block) &&
		!/\b(requireRole|refuseCrossSite)\s*=|function\s+(requireRole|refuseCrossSite)\b/.test(block) &&
		/^const refuseCrossSite = /m.test(SRC) && /^function requireRole\(/m.test(SRC));
	ok("...and nowhere else", SRC.split("autoInvoice.mount(").length === 2 && !/["']\/api\/auto-invoice\//.test(SRC));

	const from = 'const guard = [requireRole("Super Admin")];';
	if (JOB_SRC.split(from).length - 1 !== 1) ok("lib mutant anchor found once", false);
	else {
		const v = autoGateViolations(JOB_SRC.replace(from, 'const guard = [requireRole("Super Admin", "Dispatcher")];'));
		ok(`MUTANT Dispatcher re-admitted to the automatic drafts' routes: caught (${v.length} violation(s))`,
			v.filter((s) => s.includes("Dispatcher gets the handler")).length === 5);
	}
}

// ===========================================================================
console.log("\n§5  the dashboard offers the automatic drafts to Super Admin alone");
// ===========================================================================
function autoClientViolations(src) {
	const v = [];
	const once = (needle, what) => {
		const n = src.split(needle).length - 1;
		if (n !== 1) { v.push(`${what}: expected one ${needle}, found ${n}`); return -1; }
		return src.indexOf(needle);
	};
	// The tag carries v-if="auth.isSuperAdmin…" itself, before the needle.
	const ownGate = (at) => /\bv-if="auth\.isSuperAdmin(?:"|\s*&&)/.test(src.slice(src.lastIndexOf("<", at), at));
	for (const [needle, what] of [
		["@click=\"pressQuick('attention')\"", "the Needs attention toggle"],
		['@click="openAutoSettings"', "the settings button"],
		['class="auto-chip"', "the row chip"],
		[':open="autoSettingsOpen"', "the settings dialog"],
	]) {
		const at = once(needle, what);
		if (at >= 0 && !ownGate(at)) v.push(`${what} is not Super Admin only`);
	}
	for (const [needle, what] of [
		['class="auto-line"', "the dialog's status line"],
		["@click=\"autoInvoiceAction('checked')\"", "Mark checked"],
		["@click=\"autoInvoiceAction('retry')\"", "Try again"],
		['class="auto-result"', "the action's answer"],
	]) {
		const at = once(needle, what);
		if (at >= 0 && !gatedAt(src, at)) v.push(`${what} is not inside a Super Admin-only block`);
	}
	const script = src.slice(src.indexOf("<script setup>"));
	if (!/const autoChip = \(job\) => \(auth\.isSuperAdmin && /.test(script)) v.push("autoChip() does not refuse a non-Super-Admin first");
	if (!/const autoAttentionCount = computed\(\(\) => \(auth\.isSuperAdmin \? /.test(script)) v.push("the Needs attention count is not Super Admin only");
	if (!/const m = auth\.isSuperAdmin && dashboard\.data/.test(script)) v.push("the automatic drafts' mode is not read for a Super Admin only");
	// stopAutoSend(): "Stop automatic sending" in the settings dialog.
	const GATED = ["autoInvoiceAction", "openAutoSettings", "saveAutoSettings", "stopAutoSend"];
	for (const fn of GATED) {
		if (!new RegExp(`async function ${fn}\\([^)]*\\) \\{\\n\\s*if \\(!auth\\.isSuperAdmin\\b`).test(script)) v.push(`${fn}() does not refuse a non-Super-Admin first`);
	}
	const calls = [];
	for (let i = script.indexOf("/api/auto-invoice/"); i >= 0; i = script.indexOf("/api/auto-invoice/", i + 1)) calls.push(i);
	if (calls.length !== 4) v.push(`expected four /api/auto-invoice/ call sites, found ${calls.length}`);
	for (const i of calls) {
		const fnStart = script.lastIndexOf("\nasync function ", i);
		const name = (/^\nasync function (\w+)/.exec(script.slice(fnStart)) || [])[1];
		if (!GATED.includes(name)) v.push(`an /api/auto-invoice/ call at offset ${i} is outside the gated functions`);
	}
	return v;
}
{
	const av = autoClientViolations(TAB);
	ok("CompletedLoadsTab.vue: the chip, the Needs attention toggle, the dialog line with Mark checked and Try again, and the settings dialog are Super Admin only, and so are their calls",
		av.length === 0, av.join("; "));
	const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) return e.name === "node_modules" || e.name === "dist" ? [] : walk(p);
		return /\.(vue|js|ts|html)$/.test(e.name) ? [p] : [];
	});
	const callers = walk(path.join(ROOT, "client", "src")).filter((f) => /\/api\/auto-invoice\//.test(fs.readFileSync(f, "utf8")))
		.map((f) => path.relative(ROOT, f).split(path.sep).join("/"));
	ok(`the automatic drafts' routes are called only by CompletedLoadsTab.vue (${callers.join(", ")})`, callers.join() === "client/src/components/dashboard/CompletedLoadsTab.vue");
	for (const [name, from, to] of [
		["the row chip shows to every role", '<span v-if="auth.isSuperAdmin && autoChip(job)" class="auto-chip"', '<span v-if="autoChip(job)" class="auto-chip"'],
		["the Needs attention toggle shows to every role", 'v-if="auth.isSuperAdmin && (autoAttentionCount > 0 || autoAttentionOnly)"', 'v-if="autoAttentionCount > 0 || autoAttentionOnly"'],
		["the settings dialog mounts for every role", '<Dialog v-if="auth.isSuperAdmin" :open="autoSettingsOpen"', '<Dialog :open="autoSettingsOpen"'],
		["Try again runs for every role", "async function autoInvoiceAction(kind) {\n  if (!auth.isSuperAdmin || ", "async function autoInvoiceAction(kind) {\n  if ("],
		["autoChip() words every role's rows", "const autoChip = (job) => (auth.isSuperAdmin && job ? ", "const autoChip = (job) => (job ? "],
	]) {
		if (TAB.split(from).length - 1 !== 1) { ok(`client mutant anchor found once: ${name}`, false); continue; }
		ok(`MUTANT ${name}: caught`, autoClientViolations(TAB.replace(from, to)).length > 0);
	}
}

// ===========================================================================
console.log("\n§6  the factoring routes (and the button draft's \"Check Gmail\") admit Super Admin alone");
// ===========================================================================
// lib/factoring-routes.js mount(), from the module's text, registered on a
// capturing app with the real requireRole: marking (its switch), "Handled in
// Triumph's process" and the in-flight draft's resolve (no switch). Each answers
// anyone but Super Admin at its first middleware, before the cross-site check.
const FACTORING_FILE = path.join(ROOT, "lib", "factoring-routes.js");
const FACTORING_SRC = fs.existsSync(FACTORING_FILE) ? fs.readFileSync(FACTORING_FILE, "utf8") : "";
function factoringRoutes(src) {
	const mod = { exports: {} };
	new Function("module", "exports", "require", src)(mod, mod.exports, require("module").createRequire(FACTORING_FILE));
	const regs = [];
	const app = {};
	for (const verb of ["get", "put", "post", "patch", "delete", "all", "use"]) app[verb] = (p, ...chain) => { regs.push({ verb, paths: [p], chain }); };
	mod.exports.create({ db: null, env: {} }).mount(app, { requireRole, refuseCrossSite: passThrough });
	return regs;
}
function factoringGateViolations(src) {
	const v = [];
	for (const route of factoringRoutes(src)) {
		const label = `${route.verb.toUpperCase()} ${route.paths[0]}`;
		if (!call(route, route.verb, USERS["Super Admin"]).reached) v.push(`${label}: Super Admin does not reach the handler`);
		for (const role of ["Dispatcher", "Driver", "Investor"]) {
			const r = call(route, route.verb, USERS[role]);
			if (r.reached || r.status !== 403) v.push(`${label}: ${role} gets ${r.reached ? "the handler" : r.status}`);
			else if (r.stubCalls) v.push(`${label}: ${role}'s refusal ran ${r.stubCalls} middleware after the gate`);
		}
		const anon = call(route, route.verb, null);
		if (anon.reached || anon.status !== 401) v.push(`${label}: no session gets ${anon.reached ? "the handler" : anon.status}`);
		const first = route.chain[0] && route.chain[0].toString();
		if (!first || !/roles\.includes/.test(first)) v.push(`${label}: the role gate is not the first middleware`);
		if (route.chain.length !== 3 || route.chain[1] !== passThrough) v.push(`${label}: the cross-site guard does not follow the role gate`);
	}
	return v;
}
{
	ok("lib/factoring-routes.js exists (FAILS ON THE OLD CODE)", FACTORING_SRC.length > 0);
	const routes = FACTORING_SRC ? factoringRoutes(FACTORING_SRC) : [];
	const fPaths = routes.map((r) => `${r.verb.toUpperCase()} ${r.paths[0]}`).sort();
	ok(`the factoring routes are exactly the known five, Process with Triumph's two among them (${fPaths.join(", ")})`, fPaths.join() === [
		"POST /api/factoring/loads/:loadKey",
		"POST /api/factoring/loads/:loadKey/handled-outside",
		"POST /api/factoring/process-with-triumph",
		"POST /api/factoring/triumph-retry",
		"POST /api/loads/:loadId/invoice-draft-inflight/resolve",
	].join());
	const fv = FACTORING_SRC ? factoringGateViolations(FACTORING_SRC) : ["no module"];
	ok("every one admits Super Admin alone, at its first middleware, then the cross-site guard", fv.length === 0, fv.join("; "));
	const start = SRC.indexOf("// <factoring-wiring>");
	const end = SRC.indexOf("// </factoring-wiring>");
	const block = start >= 0 && end > start ? SRC.slice(start, end) : "";
	ok("server.js mounts them from its <factoring-wiring> block, with its own requireRole and refuseCrossSite, and nowhere else",
		block.split("factoringRoutes.mount(").length === 2 && /factoringRoutes\.mount\(app, \{ requireRole, refuseCrossSite, assistantBodyRule, assistantMoneyGuard: assistantMoney\.route \}\);/.test(block) &&
		SRC.split("factoringRoutes.mount(").length === 2 && !/["']\/api\/factoring\//.test(SRC) && !/invoice-draft-inflight/.test(SRC));
	const from = 'requireRole("Super Admin")';
	if (FACTORING_SRC.split(from).length - 1 !== 5) ok("factoring mutant anchor found on each of the five routes", false);
	else {
		const v = factoringGateViolations(FACTORING_SRC.split(from).join('requireRole("Super Admin", "Dispatcher")'));
		ok(`MUTANT Dispatcher re-admitted to the factoring routes: caught (${v.length} violation(s))`, v.filter((s) => s.includes("Dispatcher gets the handler")).length === 5);
	}
	const xs = "const crossSite = refuseCrossSite ? [refuseCrossSite] : [];";
	if (FACTORING_SRC.split(xs).length - 1 !== 1) ok("factoring cross-site mutant anchor found once", false);
	else ok("MUTANT the cross-site guard dropped from the factoring routes: caught",
		factoringGateViolations(FACTORING_SRC.replace(xs, "const crossSite = [];")).some((s) => s.includes("cross-site")));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
