#!/usr/bin/env node
/**
 * The assistant, L2: device-signed money approvals (lib/assistant-money-guard.js,
 * lib/assistant-device-keys.js, lib/assistant-money-routes.js, the wiring in server.js and
 * lib/factoring-routes.js). Made-up accounts, made-up data, a P-256 key pair made here.
 *
 *   §1 the statement: its one canonical byte form, every field's type, the header caps, the clock.
 *   §2 the phone keys: P-256 only, a pending key with a hashed 6-digit code, five wrong tries void
 *      it, ten minutes, at most 3 pending and 2 active, revoke, never the key in a list.
 *   §3 the guard, each refusal in order with nothing written but its refusal row, the passing
 *      path (nonce burned and the evidence row in one transaction), a replay, a browser untouched.
 *   §4 L1's money gate: open only with the money switch on.
 *   §5 factoring: the Payment read again before the mark's and the press's writes.
 *   §6-§13 server.js imported on a scratch database and driven over HTTP: the money switch and
 *      page, pairing and approving a phone, the four money routes' chains, a signed invoice
 *      approval with its two rows, a route's own rule still winning with the nonce burned, the
 *      Personal amount read again after the guard, and no key material or code in any log or row.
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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "logisx-assistant-money-"));
process.on("exit", () => fs.rmSync(TMP, { recursive: true, force: true }));

const G = tryRequire(path.join(TREE, "lib", "assistant-money-guard.js"));
const K = tryRequire(path.join(TREE, "lib", "assistant-device-keys.js"));
const A = tryRequire(path.join(TREE, "lib", "assistant-auth.js"));
const AL = tryRequire(path.join(TREE, "lib", "assistant-allowlist.js"));
const FR = tryRequire(path.join(TREE, "lib", "factoring-routes.js"));
const SRC = (() => { try { return serverSource({ root: TREE }); } catch { return ""; } })();
const FIXTURE = readText(path.join(TREE, "scripts", "fixtures", "route-snapshot.txt"));

const NOW = Date.parse("2026-12-12T15:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const pair = () => crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const spkiB64 = (kp) => kp.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const newNonce = () => crypto.randomBytes(16).toString("base64url");
// The runner's own canonical form, so a module that drifts from the plan's is caught.
const canonical = (v) => (Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
	: v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}` : JSON.stringify(v));
function signed(kp, s, { text } = {}) {
	const bytes = Buffer.from(text === undefined ? canonical(s) : text, "utf8");
	return {
		"x-assistant-approval": bytes.toString("base64url"),
		"x-assistant-signature": crypto.sign("sha256", bytes, { key: kp.privateKey, dsaEncoding: "der" }).toString("base64url"),
	};
}
const INVOICE_EXTRA = { payee: "Made Up Driver", week: "2026-12-07" };
function statement(over = {}, nowMs = NOW) {
	return { v: 1, action: "invoice.approve", target: "invoice:5", amount_cents: 123456, extra: { ...INVOICE_EXTRA }, nonce: newNonce(),
		issued_at: iso(nowMs - 1000), expires_at: iso(nowMs + 120000), key_id: 1, ...over };
}
function fakeRes() {
	const r = { statusCode: 200, body: null, headers: {} };
	r.set = (k, v) => { r.headers[String(k).toLowerCase()] = v; return r; };
	r.status = (c) => { r.statusCode = c; return r; };
	r.json = (b) => { r.body = b; return r; };
	return r;
}
async function runMw(mw, req) {
	const res = fakeRes();
	let nexted = false;
	await mw(req, res, () => { nexted = true; });
	return { nexted, status: nexted ? null : res.statusCode, code: res.body && res.body.code, res };
}
function scratchDb() {
	const db = new Database(":memory:");
	db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
		role TEXT NOT NULL, driver_name TEXT DEFAULT '', email TEXT DEFAULT '', full_name TEXT NOT NULL DEFAULT '', company_name TEXT NOT NULL DEFAULT '',
		must_change_password INTEGER DEFAULT 0, disabled_at TEXT DEFAULT NULL)`);
	db.exec("CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT, updated_by TEXT)");
	db.exec(`CREATE TABLE audit_trail (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, user_id INTEGER NOT NULL, username TEXT NOT NULL,
		role TEXT NOT NULL, action TEXT NOT NULL, entity TEXT NOT NULL, entity_id TEXT DEFAULT '', details TEXT DEFAULT '', via TEXT NOT NULL DEFAULT '')`);
	return db;
}
const userIn = (db, name, role, id) => Number(db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)").run(id || null, name, role).lastInsertRowid);
// logAudit as server.js writes it, its via from lib/assistant-auth.js.
const auditTo = (db) => (req, action, entity, entityId, details) => {
	const u = (req.session && req.session.user) || {};
	db.prepare("INSERT INTO audit_trail (timestamp, user_id, username, role, action, entity, entity_id, details, via) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
		.run(iso(Date.now()), u.id || 0, u.username || "", u.role || "", action, entity, String(entityId ?? ""), String(details ?? ""), A ? A.viaOf(req.assistant) : "");
};
// A phone key approved for `userId`, as the approve route does it.
function activeKeyFor(db, userId, kp, nowMs = NOW) {
	const p = K.createPending(db, { userId, label: "Made-up phone", publicKey: spkiB64(kp), by: "runner", nowMs });
	const r = K.approvePending(db, { id: p.id, userId, code: p.code, fingerprint: p.fingerprint, passwordOk: true, by: "runner", nowMs });
	return r.ok ? p.id : null;
}

async function main() {
	// ------------------------------------------------------------------ §1
	section("§1 the statement");
	ok("§1 lib/assistant-money-guard.js exists", !!G);
	if (G) {
		const s = statement();
		const h = signed(pair(), s);
		const parsed = G.parseApproval(h["x-assistant-approval"], h["x-assistant-signature"]);
		ok("§1 a canonical statement parses, to the same fields", parsed.ok && canonical(parsed.statement) === canonical(s), JSON.stringify(parsed.statement));
		eq("§1 the module's canonical form is the runner's", G.canonical({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: "x" } }), canonical({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: "x" } }));
		const enc = (text) => Buffer.from(text, "utf8").toString("base64url");
		const parse = (text, sig = "AAAA") => G.parseApproval(enc(text), sig).ok;
		const reversed = Object.fromEntries(Object.entries(s).reverse());
		eq("§1 the same meaning in another byte form is refused: spaces, key order, a nested key order",
			[parse(JSON.stringify(s, null, 1)), parse(JSON.stringify(reversed)), parse(canonical(s).replace('{"payee":"Made Up Driver","week":"2026-12-07"}', '{"week":"2026-12-07","payee":"Made Up Driver"}'))],
			[false, false, false]);
		eq("§1 the canonical text itself parses (the control)", parse(canonical(s)), true);
		const bad = {
			"v 2": { v: 2 }, "an unknown action": { action: "invoice.paid" }, "a target of another kind": { target: "expense:5" },
			"a target with letters": { target: "invoice:5a" }, "amount -1": { amount_cents: -1 }, "amount 1.5": { amount_cents: 1.5 },
			"amount as text": { amount_cents: "123456" }, "an invoice without its payee and week": { extra: {} },
			"an extra field in extra": { extra: { ...INVOICE_EXTRA, note: "x" } }, "a payee that is not text": { extra: { payee: 1, week: "2026-12-07" } },
			"a short nonce": { nonce: crypto.randomBytes(15).toString("base64url") }, "a long nonce": { nonce: crypto.randomBytes(24).toString("base64url") },
			"a time without its zone": { issued_at: "2026-12-12T15:00:00" }, "a time as a number": { expires_at: NOW },
			"key id 0": { key_id: 0 }, "key id as text": { key_id: "1" }, "an extra field": { note: "x" },
		};
		const refusedAll = Object.entries(bad).filter(([, over]) => parse(canonical({ ...s, ...over })));
		eq("§1 each wrong field or type is refused", refusedAll.map(([k]) => k), []);
		const missing = { ...s };
		delete missing.nonce;
		eq("§1 a missing field is refused", parse(canonical(missing)), false);
		eq("§1 Personal and factoring carry an empty extra, and a load target",
			[parse(canonical({ ...s, action: "expense.personal", target: "expense:9", extra: {} })), parse(canonical({ ...s, action: "factoring.mark", target: "load:ld-made-up-1", extra: {} })),
				parse(canonical({ ...s, action: "expense.personal", target: "expense:9", extra: { payee: "x" } }))], [true, true, false]);
		eq("§1 not JSON, not UTF-8, padded or plain base64 are refused",
			[G.parseApproval(enc("not json"), "AAAA").ok, G.parseApproval(Buffer.from([0xff, 0xfe, 0x7b]).toString("base64url"), "AAAA").ok,
				G.parseApproval(`${enc(canonical(s))}=`, "AAAA").ok, G.parseApproval(Buffer.from(canonical(s)).toString("base64").replace(/=+$/, "").replace(/-/g, "+").concat("+"), "AAAA").ok],
			[false, false, false, false]);
		// Valid base64url over each cap, with every base64url decode counted: the cap holds only if
		// nothing is decoded (no valid statement reaches 4096 characters, so the outcome alone can't show it).
		const decodes = (fn) => {
			const real = Buffer.from;
			let n = 0;
			Buffer.from = function (value, encoding, ...rest) {
				if (encoding === "base64url") n++;
				return real.call(Buffer, value, encoding, ...rest);
			};
			try { fn(); } finally { Buffer.from = real; }
			return n;
		};
		const sig = h["x-assistant-signature"];
		eq("§1 the caps: a statement header over 4096 or a signature over 256 characters (valid base64url) is refused with nothing decoded; at the cap it is decoded",
			[decodes(() => G.parseApproval("A".repeat(4100), sig)), decodes(() => G.parseApproval(h["x-assistant-approval"], "A".repeat(260))),
				decodes(() => G.parseApproval("A".repeat(4096), sig)) > 0, G.parseApproval("A".repeat(4100), sig).ok, G.STATEMENT_MAX, G.SIGNATURE_MAX],
			[0, 0, true, false, 4096, 256]);
		eq("§1 a day the calendar lacks is refused, not rolled into the next month; a time without .000 is accepted",
			[parse(canonical({ ...s, issued_at: "2026-02-31T00:04:00Z" })), parse(canonical({ ...s, expires_at: "2026-04-31T00:04:00.000Z" })), parse(canonical({ ...s, issued_at: "2026-12-12T25:00:00Z" })),
				parse(canonical({ ...s, issued_at: "2026-12-12T14:59:59Z" }))],
			[false, false, false, true]);
		eq("§1 the headers missing: refused", [G.parseApproval(undefined, "AAAA").ok, G.parseApproval(h["x-assistant-approval"], undefined).ok, G.parseApproval(["a"], "b").ok], [false, false, false]);
		const t = (issued, expires) => G.timeOk({ issued_at: iso(issued), expires_at: iso(expires) }, NOW);
		eq("§1 time: issued up to 60 s ahead, not expired, alive at most 5 minutes",
			[t(NOW + 60000, NOW + 120000), t(NOW + 60001, NOW + 120000), t(NOW - 120000, NOW), t(NOW - 1000, NOW - 1000 + 300000), t(NOW - 1000, NOW - 1000 + 300001)],
			[true, false, false, true, false]);
	}

	// ------------------------------------------------------------------ §2
	section("§2 the phone keys");
	ok("§2 lib/assistant-device-keys.js exists", !!K);
	if (K) {
		const db = scratchDb();
		K.ensureSchema(db);
		K.ensureSchema(db);
		const d = userIn(db, "acting-made-up", "Super Admin");
		const other = userIn(db, "other-made-up", "Super Admin");
		const kp = pair();
		const p384 = crypto.generateKeyPairSync("ec", { namedCurve: "secp384r1" });
		const ed = crypto.generateKeyPairSync("ed25519");
		const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
		const b64 = (k) => k.publicKey.export({ type: "spki", format: "der" }).toString("base64");
		eq("§2 only a P-256 SPKI key parses: P-384, Ed25519, RSA, junk, spaced or overlong text do not",
			[!!K.parsePublicKey(spkiB64(kp)), K.parsePublicKey(b64(p384)), K.parsePublicKey(b64(ed)), K.parsePublicKey(b64(rsa)), K.parsePublicKey("bm90IGEga2V5"),
				K.parsePublicKey(` ${spkiB64(kp)}`), K.parsePublicKey("A".repeat(401)), K.parsePublicKey(null)], [true, null, null, null, null, null, null, null]);
		const der = kp.publicKey.export({ type: "spki", format: "der" });
		eq("§2 the fingerprint is the first 16 hex of SHA-256 over the DER", K.fingerprintOf(der), crypto.createHash("sha256").update(der).digest("hex").slice(0, 16));
		const p1 = K.createPending(db, { userId: d, label: "Made-up phone", publicKey: spkiB64(kp), by: "runner", nowMs: NOW });
		ok("§2 a pending key: a 6-digit code, ten minutes", p1.ok && /^\d{6}$/.test(p1.code) && p1.expiresAt === iso(NOW + 600000), JSON.stringify(p1));
		const row = db.prepare("SELECT * FROM assistant_device_keys WHERE id = ?").get(p1.id);
		ok("§2 the row keeps a salted SHA-256 of the code, never the code", !JSON.stringify(row).includes(p1.code)
			&& row.code_hash === crypto.createHash("sha256").update(`${row.code_salt}:${p1.code}`).digest("hex") && row.code_salt.length === 32);
		eq("§2 a bad label, a bad key, the same key again: refused",
			[K.createPending(db, { userId: d, label: "<b>", publicKey: spkiB64(pair()), nowMs: NOW }).refusal, K.createPending(db, { userId: d, label: "Phone", publicKey: b64(p384), nowMs: NOW }).refusal,
				K.createPending(db, { userId: d, label: "Phone", publicKey: spkiB64(kp), nowMs: NOW }).refusal],
			["DEVICE_KEY_LABEL_INVALID", "DEVICE_KEY_INVALID", "DEVICE_KEY_EXISTS"]);
		const p2 = K.createPending(db, { userId: d, label: "Two", publicKey: spkiB64(pair()), nowMs: NOW });
		const p3 = K.createPending(db, { userId: d, label: "Three", publicKey: spkiB64(pair()), nowMs: NOW });
		eq("§2 at most three pending per account", [p2.ok, p3.ok, K.createPending(db, { userId: d, label: "Four", publicKey: spkiB64(pair()), nowMs: NOW }).refusal,
			K.createPending(db, { userId: other, label: "Theirs", publicKey: spkiB64(pair()), nowMs: NOW }).ok], [true, true, "DEVICE_KEY_PENDING_LIMIT", true]);
		const fpOf = (id) => (K.rowById(db, id) || {}).fingerprint;
		const ap = (id, code, passwordOk, userId = d, nowMs = NOW, fingerprint = fpOf(id)) => K.approvePending(db, { id, userId, code, fingerprint, passwordOk, by: "acting-made-up", nowMs });
		const wrong = (c) => (c === "000000" ? "000001" : "000000");
		eq("§2 the list leaves out a pending key's fingerprint (the approver types it from the phone)", (K.list(db, NOW).find((k) => k.id === p1.id) || {}).fingerprint, null);
		eq("§2 another account can't approve it", ap(p1.id, p1.code, true, other).refusal, "DEVICE_KEY_NOT_YOURS");
		const otherFp = K.fingerprintOf(pair().publicKey.export({ type: "spki", format: "der" }));
		const tries = [ap(p2.id, wrong(p2.code), true), ap(p2.id, "12345", true), ap(p2.id, null, true), ap(p2.id, p2.code, true, d, NOW, otherFp), ap(p2.id, p2.code, false)];
		eq("§2 a wrong code, fingerprint or password counts; a wrong fingerprint is named as such; the fifth voids the key",
			tries.map((r) => [r.refusal, r.attemptsLeft, r.voided]), [["DEVICE_KEY_APPROVAL_REFUSED", 4, false], ["DEVICE_KEY_APPROVAL_REFUSED", 3, false],
				["DEVICE_KEY_APPROVAL_REFUSED", 2, false], ["DEVICE_KEY_FINGERPRINT_MISMATCH", 1, false], ["DEVICE_KEY_APPROVAL_REFUSED", 0, true]]);
		eq("§2 ...and the right code and password after that: not pending", ap(p2.id, p2.code, true).refusal, "DEVICE_KEY_NOT_PENDING");
		eq("§2 after ten minutes: expired", ap(p3.id, p3.code, true, d, NOW + 600001).refusal, "DEVICE_KEY_EXPIRED");
		eq("§2 a fingerprint that is missing, short, or another key's: refused even with the right code and password",
			[ap(p3.id, p3.code, true, d, NOW, null).refusal, ap(p3.id, p3.code, true, d, NOW, fpOf(p3.id).slice(0, 8)).refusal, ap(p3.id, p3.code, true, d, NOW, fpOf(p1.id)).refusal],
			["DEVICE_KEY_FINGERPRINT_MISMATCH", "DEVICE_KEY_FINGERPRINT_MISMATCH", "DEVICE_KEY_FINGERPRINT_MISMATCH"]);
		const a1 = ap(p1.id, p1.code, true, d, NOW, `  ${fpOf(p1.id).toUpperCase()} `);
		ok("§2 the right code, fingerprint (any case, spaces trimmed) and password: active, the code's hash cleared", a1.ok && a1.row.approved_at && a1.row.code_hash === "" && K.stateOf(a1.row, NOW) === "active", JSON.stringify(a1.refusal));
		eq("§2 an active key's fingerprint is listed", (K.list(db, NOW).find((k) => k.id === p1.id) || {}).fingerprint, fpOf(p1.id));
		const k2 = activeKeyFor(db, d, pair());
		const p4 = K.createPending(db, { userId: d, label: "Third", publicKey: spkiB64(pair()), nowMs: NOW });
		eq("§2 at most two active per account", [!!k2, ap(p4.id, p4.code, true).refusal], [true, "DEVICE_KEY_LIMIT"]);
		ok("§2 activeKey: the active key of its own account only", !!K.activeKey(db, p1.id, d, NOW) && K.activeKey(db, p1.id, other, NOW) === null
			&& K.activeKey(db, p4.id, d, NOW) === null && K.activeKey(db, p2.id, d, NOW) === null && K.activeKey(db, 999, d, NOW) === null);
		eq("§2 revoke once, then not again; a revoked key is not active", [K.revoke(db, k2, "runner", NOW), K.revoke(db, k2, "runner", NOW), K.activeKey(db, k2, d, NOW)], [true, false, null]);
		const listed = K.list(db, NOW);
		ok("§2 the list names state and fingerprint, never the key, salt or hash", listed.length >= 5 && listed.every((r) => !("public_key" in r) && !("publicKey" in r) && !("code_hash" in r) && !("code_salt" in r))
			&& !JSON.stringify(listed).includes(spkiB64(kp)));
		// 120 expired pairings, each made 11 minutes after the last: the history is capped, the live keys are not.
		for (let i = 0; i < 120; i++) K.createPending(db, { userId: other, label: `Old ${i}`, publicKey: spkiB64(pair()), by: "runner", nowMs: NOW - (121 - i) * 11 * 60000 });
		const live = K.createPending(db, { userId: other, label: "Waiting", publicKey: spkiB64(pair()), nowMs: NOW });
		const capped = K.list(db, NOW, 100);
		const history = capped.filter((k) => !["active", "pending"].includes(k.state));
		eq("§2 the list keeps every active and pending key past 100 older rows, and caps only the history at 100",
			[capped.some((k) => k.id === p1.id && k.state === "active"), capped.some((k) => k.id === live.id && k.state === "pending"), history.length,
				capped.every((k, i) => i === 0 || capped[i - 1].id > k.id)],
			[true, true, 100, true]);
		const src = readText(path.join(TREE, "lib", "assistant-device-keys.js"));
		ok("§2 the code is compared with crypto.timingSafeEqual and made with crypto.randomInt", /crypto\.timingSafeEqual\(/.test(src) && /crypto\.randomInt\(/.test(src));
		db.close();
	}

	// ------------------------------------------------------------------ §3
	section("§3 the guard");
	if (G && K && A) {
		const db = scratchDb();
		K.ensureSchema(db);
		G.ensureSchema(db);
		G.ensureSchema(db);
		const d = userIn(db, "acting-made-up", "Super Admin");
		const other = userIn(db, "other-made-up", "Super Admin");
		const kp = pair();
		const kpOther = pair();
		const kpRevoked = pair();
		const kpPending = pair();
		const k1 = activeKeyFor(db, d, kp);
		const kOther = activeKeyFor(db, other, kpOther);
		const kRev = activeKeyFor(db, d, kpRevoked);
		K.revoke(db, kRev, "runner", NOW);
		const kPend = K.createPending(db, { userId: d, label: "Pending", publicKey: spkiB64(kpPending), nowMs: NOW }).id;
		let clock = NOW;
		const refusals = [];
		const logAudit = auditTo(db);
		const quiet = { error() {}, warn() {}, info() {}, log() {} };
		const guardLib = G.create({ db, logAudit, logAuditRefusal: (req, action, entity, id, details, code) => refusals.push({ action, entity, id, details, code }), log: quiet, clock: () => clock });
		const world = { figure: { cents: 123456, extra: { ...INVOICE_EXTRA } } };
		const guard = guardLib.route({ action: "invoice.approve", targetOf: (req) => `invoice:${req.params.id}`, figure: () => world.figure });
		const reqOf = (headers, over = {}) => ({ method: "PUT", path: "/api/invoices/5/approve", params: { id: "5" }, body: { action: "approve" }, headers,
			assistant: { tokenId: 3, approvalId: "appr-1" }, session: { user: { id: d, username: "acting-made-up", role: "Super Admin" } }, ...over });
		const writes = () => [db.prepare("SELECT COUNT(*) AS n FROM assistant_used_nonces").get().n,
			db.prepare("SELECT COUNT(*) AS n FROM audit_trail WHERE action = 'assistant_money_approval'").get().n,
			db.prepare("SELECT last_used_at FROM assistant_device_keys WHERE id = ?").get(k1).last_used_at];
		const good = (over = {}) => statement({ key_id: k1, ...over }, clock);
		const flip = (h) => {
			const sig = Buffer.from(h["x-assistant-signature"], "base64url");
			sig[Math.floor(sig.length / 2)] ^= 0x01;
			return { ...h, "x-assistant-signature": sig.toString("base64url") };
		};
		const refuse = async (label, headers, code, status, over = {}) => {
			const before = writes();
			const n = refusals.length;
			const r = await runMw(guard, reqOf(headers, over));
			eq(`§3 ${label}: ${status} ${code}, nothing written, one refusal row`, [r.nexted, r.status, r.code, writes(), refusals.length - n, (refusals[n] || {}).action, (refusals[n] || {}).code],
				[false, status, code, before, 1, "assistant_money_blocked", code]);
		};
		await refuse("money switch off", signed(kp, good()), "ASSISTANT_MONEY_OFF", 403);
		G.writeSettings(db, true, "runner", NOW);
		eq("§3 the switch reads on", G.isOn(db), true);
		await refuse("no headers", {}, "APPROVAL_MALFORMED", 400);
		await refuse("the statement without its signature", { "x-assistant-approval": signed(kp, good())["x-assistant-approval"] }, "APPROVAL_MALFORMED", 400);
		const nc = good();
		await refuse("non-canonical JSON with the same meaning", signed(kp, nc, { text: JSON.stringify(Object.fromEntries(Object.entries(nc).reverse())) }), "APPROVAL_MALFORMED", 400);
		await refuse("an over-size statement header", { "x-assistant-approval": "A".repeat(4097), "x-assistant-signature": "AAAA" }, "APPROVAL_MALFORMED", 400);
		await refuse("another account's key", signed(kpOther, good({ key_id: kOther })), "APPROVAL_KEY_INVALID", 401);
		await refuse("a revoked key", signed(kpRevoked, good({ key_id: kRev })), "APPROVAL_KEY_INVALID", 401);
		await refuse("a pending key", signed(kpPending, good({ key_id: kPend })), "APPROVAL_KEY_INVALID", 401);
		await refuse("an unknown key", signed(kp, good({ key_id: 999 })), "APPROVAL_KEY_INVALID", 401);
		await refuse("signed by another key", signed(kpOther, good()), "APPROVAL_SIGNATURE_INVALID", 401);
		await refuse("one flipped byte in the signature", flip(signed(kp, good())), "APPROVAL_SIGNATURE_INVALID", 401);
		await refuse("expired", signed(kp, good({ issued_at: iso(clock - 120000), expires_at: iso(clock - 1) })), "APPROVAL_EXPIRED", 401);
		await refuse("alive over 5 minutes", signed(kp, good({ issued_at: iso(clock - 1000), expires_at: iso(clock - 1000 + 300001) })), "APPROVAL_EXPIRED", 401);
		await refuse("issued over 60 s ahead", signed(kp, good({ issued_at: iso(clock + 61000), expires_at: iso(clock + 120000) })), "APPROVAL_EXPIRED", 401);
		await refuse("another action (a factoring statement on the invoice route)", signed(kp, good({ action: "factoring.mark", target: "load:ld-made-up-1", extra: {} })), "APPROVAL_MISMATCH", 403);
		await refuse("another target", signed(kp, good({ target: "invoice:6" })), "APPROVAL_MISMATCH", 403);
		await refuse("the amount off by 1 cent", signed(kp, good({ amount_cents: 123457 })), "APPROVAL_STALE", 409);
		await refuse("another payee", signed(kp, good({ extra: { ...INVOICE_EXTRA, payee: "Other Made Up" } })), "APPROVAL_STALE", 409);
		world.figure = null;
		await refuse("the invoice no longer Submitted", signed(kp, good()), "APPROVAL_STALE", 409);
		world.figure = { cents: 123456, extra: { ...INVOICE_EXTRA } };
		eq("§3 a refusal row names the target, the code and the route", [refusals[refusals.length - 1].entity, refusals[refusals.length - 1].id, refusals[refusals.length - 1].details],
			["assistant_approval", "invoice:5", "APPROVAL_STALE: PUT /api/invoices/5/approve"]);
		world.figure = { refuse: { status: 409, code: "MONTH_CLOSED", error: "Made-up closed month.", extra: { months: ["2026-10"] } } };
		await refuse("the route's own refusal from its figure (a closed month), before the nonce", signed(kp, good()), "MONTH_CLOSED", 409);
		world.figure = { cents: 123456, extra: { ...INVOICE_EXTRA } };

		// The passing path, and old nonces purged on the way.
		db.prepare("INSERT INTO assistant_used_nonces (nonce, key_id, used_at, expires_at) VALUES ('old-made-up', 1, ?, ?), ('recent-made-up', 1, ?, ?)")
			.run(iso(clock - 3 * 86400000), iso(clock - 2 * 86400000), iso(clock - 3600000), iso(clock - 3600000));
		const st = good({ expires_at: iso(clock + 120000).replace(".000Z", "Z") });
		const h = signed(kp, st);
		const req = reqOf(h);
		const r = await runMw(guard, req);
		const ev = db.prepare("SELECT * FROM audit_trail WHERE action = 'assistant_money_approval'").all();
		ok("§3 a valid statement passes to the route", r.nexted, JSON.stringify([r.status, r.code]));
		eq("§3 ...its nonce burned with its expiry in the one ISO form the purge compares, the key's last use kept",
			[db.prepare("SELECT nonce, key_id, expires_at FROM assistant_used_nonces WHERE nonce = ?").get(st.nonce), writes()[2]], [{ nonce: st.nonce, key_id: k1, expires_at: iso(clock + 120000) }, iso(clock)]);
		eq("§3 ...nonces a day past their expiry purged, newer ones kept", db.prepare("SELECT nonce FROM assistant_used_nonces WHERE nonce LIKE '%made-up' ORDER BY nonce").all().map((x) => x.nonce), ["recent-made-up"]);
		eq("§3 ...one evidence row: the account, the target, via with the key", ev.map((e) => [e.user_id, e.entity, e.entity_id, e.via]), [[d, "assistant_approval", "invoice:5", `assistant:t3:aappr-1:k${k1}`]]);
		ok("§3 ...holding the statement and the signature as sent, saying the route's row records the outcome", ev.length === 1
			&& ev[0].details.includes(`statement=${h["x-assistant-approval"]}`) && ev[0].details.includes(`signature=${h["x-assistant-signature"]}`) && /route's own row records/.test(ev[0].details), ev[0] && ev[0].details);
		ok("§3 ...never the key", !JSON.stringify(db.prepare("SELECT * FROM audit_trail").all()).includes(spkiB64(kp)));
		eq("§3 ...the route sees what was signed", [req.assistant.keyId, req.assistantMoney && req.assistantMoney.expectedCents, req.assistantMoney && req.assistantMoney.target], [k1, 123456, "invoice:5"]);
		await refuse("the same statement again", h, "APPROVAL_REPLAYED", 409);
		const staleRes = fakeRes();
		const n = refusals.length;
		req.assistantMoney.stale(staleRes);
		eq("§3 the route's own re-check answers 409 APPROVAL_STALE with a refusal row", [staleRes.statusCode, staleRes.body.code, refusals.length - n], [409, "APPROVAL_STALE", 1]);

		// A figure read with an await: the switch and the key read again after it.
		const later = guardLib.route({ action: "invoice.approve", targetOf: (q) => `invoice:${q.params.id}`, figure: async () => { await null; return world.later; } });
		world.later = { cents: 123456, extra: { ...INVOICE_EXTRA } };
		eq("§3 an awaited figure that matches passes", (await runMw(later, reqOf(signed(kp, good())))).nexted, true);
		world.later = { cents: 123400, extra: { ...INVOICE_EXTRA } };
		eq("§3 an awaited figure that differs: 409 APPROVAL_STALE", (await runMw(later, reqOf(signed(kp, good())))).code, "APPROVAL_STALE");
		const offAfter = guardLib.route({ action: "invoice.approve", targetOf: (q) => `invoice:${q.params.id}`, figure: async () => { await null; G.writeSettings(db, false, "runner", NOW); return { cents: 123456, extra: { ...INVOICE_EXTRA } }; } });
		const beforeOff = writes()[0];
		eq("§3 the switch turned off during the await: 403, nothing burned", [(await runMw(offAfter, reqOf(signed(kp, good())))).code, writes()[0] - beforeOff], ["ASSISTANT_MONEY_OFF", 0]);
		G.writeSettings(db, true, "runner", NOW);

		// The evidence row must land, or nothing does.
		const noAudit = G.create({ db, logAudit: () => {}, logAuditRefusal: () => {}, log: quiet, clock: () => clock })
			.route({ action: "invoice.approve", targetOf: (q) => `invoice:${q.params.id}`, figure: () => ({ cents: 123456, extra: { ...INVOICE_EXTRA } }) });
		const lost = good();
		const rl = await runMw(noAudit, reqOf(signed(kp, lost)));
		eq("§3 an evidence row that did not land: 500, the nonce rolled back", [rl.status, rl.code, db.prepare("SELECT COUNT(*) AS n FROM assistant_used_nonces WHERE nonce = ?").get(lost.nonce).n], [500, "APPROVAL_CHECK_FAILED", 0]);

		// A browser request: untouched, switch on or off, no headers needed.
		const browser = { method: "PUT", path: "/api/invoices/5/approve", params: { id: "5" }, body: { action: "approve" }, headers: {}, session: { user: { id: d } } };
		const b1 = await runMw(guard, browser);
		G.writeSettings(db, false, "runner", NOW);
		const b2 = await runMw(guard, browser);
		eq("§3 a browser session passes untouched, switch on or off", [b1.nexted, b2.nexted, browser.assistantMoney], [true, true, undefined]);
		db.close();
	} else {
		ok("§3 the guard, the keys and the auth module exist", false);
	}

	// ------------------------------------------------------------------ §4
	section("§4 L1's money gate opens only with the money switch on");
	if (G && K && A && AL) {
		const db = scratchDb();
		A.ensureSchema(db);
		K.ensureSchema(db);
		G.ensureSchema(db);
		const d = userIn(db, "acting-made-up", "Super Admin");
		A.writeSettings(db, true, "runner", NOW);
		const t = A.createToken(db, { name: "Phone", actingUserId: d, by: "runner", nowMs: NOW });
		const pass = (req, res, next) => next();
		const mw = A.create({ db, logAuditRefusal: () => {}, readLimiter: pass, writeLimiter: pass, log: { error() {} } }).assistantAuth;
		const call = () => runMw(mw, { method: "PUT", path: "/api/invoices/5/approve", headers: { authorization: `Bearer ${t.token}`, "x-assistant-approval-id": "appr-1" }, ip: "127.0.0.1" });
		const off = await call();
		G.writeSettings(db, true, "runner", NOW);
		const on = await call();
		eq("§4 money switch off: 403 ASSISTANT_MONEY_OFF; on: on to the route (and its guard)", [off.code, on.nexted], ["ASSISTANT_MONEY_OFF", true]);
		eq("§4 moneyAllowed() reads the money switch", [A.moneyAllowed(db), (G.writeSettings(db, false, "runner", NOW), A.moneyAllowed(db))], [true, false]);
		eq("§4 viaOf adds the phone key", [A.viaOf({ tokenId: 3, approvalId: "ab-1", keyId: 4 }), A.viaOf({ tokenId: 3, approvalId: "ab-1" })], ["assistant:t3:aab-1:k4", "assistant:t3:aab-1"]);
		const label = (e) => `${e.method} ${e.path}`;
		eq("§4 pairing a phone is on the allowlist, not as money; approving one is not on it",
			[AL.ENTRIES.filter((e) => e.path.startsWith("/api/assistant/")).map((e) => [label(e), e.money]), AL.match("POST", "/api/assistant/device-keys/1/approve"), AL.match("POST", "/api/assistant/device-keys/1/revoke")],
			[[["POST /api/assistant/device-keys/pending", false]], null, null]);
		db.close();
	} else {
		ok("§4 the modules exist", false);
	}

	// ------------------------------------------------------------------ §5
	section("§5 factoring: the Payment read again before the write");
	await factoringCases();
}

// The made-up world of scripts/test-triumph-process.js, cut to what the two routes read.
async function factoringCases() {
	if (!(G && K && A && FR)) { ok("§5 the modules exist", false); return; }
	const store = require(path.join(ROOT, "lib", "factoring-store.js"));
	const autoLedger = require(path.join(ROOT, "lib", "auto-invoice-ledger.js"));
	const triumphProcess = require(path.join(ROOT, "lib", "triumph-process.js"));
	const jobLib = require(path.join(ROOT, "lib", "triumph-job.js"));
	const T0 = "2026-11-12T15:00:00.000Z";
	const LOAD = "123456701";
	const N = "11102026-4";
	const HEADERS = ["Load ID", "Status", "Driver", "Email", "Payment", "Completion Date"];
	const ME = Object.freeze({ id: 7, username: "made-up-admin", role: "Super Admin" });
	const sheetRow = (payment) => ({ "Load ID": LOAD, Status: "Delivered", Driver: "Made-up Driver", Email: "made-up.agent@chrobinson.com", Payment: payment, "Completion Date": "11/10/2026 09:15" });
	const LIVE = { TRIUMPH_SUBMIT_ENABLED: "true", TRIUMPH_SUBMIT_DRY_RUN: "false", TRIUMPH_LIVE_CONFIRMED_ON: "2026-11-05" };
	const MARK = { TRIUMPH_FACTORING_ENABLED: "true", TRIUMPH_FACTOR_MARK_IDS: "7" };
	const PRESS = { ...LIVE, ...MARK, TRIUMPH_PROCESS_BUTTON_ENABLED: "true" };
	const quiet = { error() {}, warn() {}, info() {}, log() {} };
	const clockMs = Date.parse(T0);
	function world(env, { sent }) {
		const db = scratchDb();
		db.exec(`CREATE TABLE load_invoice_drafts (id INTEGER PRIMARY KEY AUTOINCREMENT, load_id TEXT NOT NULL, invoice_id TEXT, recipient TEXT, recipient_source TEXT, total TEXT,
			broker_name TEXT, order_number TEXT, via TEXT, created_by TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`);
		store.ensureSchema(db);
		autoLedger.ensureSchema(db);
		triumphProcess.ensureSchema(db);
		K.ensureSchema(db);
		G.ensureSchema(db);
		userIn(db, "made-up-admin", "Super Admin", 7);
		if (sent) {
			const rowId = Number(db.prepare("INSERT INTO load_invoice_drafts (load_id, invoice_id, recipient, total, broker_name, order_number, via, created_by) VALUES (?, ?, 'made-up.agent@chrobinson.com', '$2,150.00', 'C.H. Robinson (made up)', ?, 'auto-smtp', 'auto-invoice')")
				.run(LOAD, N, LOAD).lastInsertRowid);
			autoLedger.insertClaim(db, { key: LOAD, loadId: LOAD, state: "drafted", nowIso: "2026-11-10T16:00:00.000Z" });
			db.prepare(`UPDATE auto_invoice_claims SET delivery = 'send', stage = 'recorded', invoice_id = ?, invoice_date = '2026-11-10', sent_at = '2026-11-10T16:00:00.000Z', draft_row_id = ?,
				sent_json = ?, fingerprint_json = ? WHERE load_key = ?`).run(N, rowId, JSON.stringify({ to: "made-up.agent@chrobinson.com", subject: `C.H. Robinson Order #${LOAD}`, total: "$2,150.00" }), JSON.stringify({ completed: true }), LOAD);
		}
		const w = { db, reads: 0, payment: "2150", later: "2150", changeAfter: Infinity, refusals: [] };
		const logAudit = auditTo(db);
		const logAuditRefusal = (req, action, entity, id, details, code) => w.refusals.push(code);
		const guards = G.create({ db, logAudit, logAuditRefusal, log: quiet, clock: () => clockMs });
		const job = jobLib.create({ db, env, replica: false, transport: { configured: true }, now: () => new Date(T0), log: quiet, logAudit: () => {} });
		const routes = FR.create({ db, env, replica: false, now: () => new Date(T0), logAudit, logAuditRefusal,
			readJobTracking: async () => { w.reads++; return { headers: HEADERS, data: [sheetRow(w.reads > w.changeAfter ? w.later : w.payment)] }; },
			closedMonthsOf: () => [], reissueHoldOn: true,
			triumphJob: () => ({ mode: job.mode, transportReady: job.transportReady, wake: () => {}, retry: job.retry }), notifyChange: () => {} });
		w.mounted = {};
		const passThrough = (req, res, next) => next();
		routes.mount({ post: (p, ...chain) => { w.mounted[p] = chain; } }, { requireRole: () => passThrough, refuseCrossSite: passThrough, assistantBodyRule: passThrough, assistantMoneyGuard: guards.route });
		w.post = async (p, { body, params = {}, headers, assistant }) => {
			const res = fakeRes();
			const req = { method: "POST", path: p, params, body, headers: headers || {}, session: { user: ME }, ...(assistant ? { assistant: { tokenId: 3, approvalId: "appr-f" } } : {}) };
			for (const handler of w.mounted[p] || []) {
				let goOn = false;
				await handler(req, res, () => { goOn = true; });
				if (!goOn) break;
			}
			return [res.statusCode, res.body && (res.body.code || (res.body.ok ? "ok" : null))];
		};
		w.kp = pair();
		w.keyId = activeKeyFor(db, 7, w.kp, clockMs);
		G.writeSettings(db, true, "runner", clockMs);
		w.signedFor = (action, cents) => signed(w.kp, statement({ action, target: `load:${LOAD}`, amount_cents: cents, extra: {}, key_id: w.keyId }, clockMs));
		w.marker = () => db.prepare("SELECT factored FROM load_factoring WHERE load_key = ?").get(LOAD) || null;
		w.claim = () => db.prepare("SELECT state FROM triumph_submissions WHERE load_key = ?").get(LOAD) || null;
		w.evidence = () => db.prepare("SELECT COUNT(*) AS n FROM audit_trail WHERE action = 'assistant_money_approval'").get().n;
		w.nonces = () => db.prepare("SELECT COUNT(*) AS n FROM assistant_used_nonces").get().n;
		return w;
	}
	const MARK_PATH = "/api/factoring/loads/:loadKey";
	const PRESS_PATH = "/api/factoring/process-with-triumph";
	try {
		let w = world(MARK, { sent: false });
		const markBody = { body: { factored: true }, params: { loadKey: LOAD } };
		eq("§5 mark, a browser: as before, the sheet read once", [await w.post(MARK_PATH, markBody), w.reads, w.marker()], [[200, "ok"], 1, { factored: 1 }]);
		w = world(MARK, { sent: false });
		eq("§5 mark, signed for the load's Payment: marked, one evidence row",
			[await w.post(MARK_PATH, { ...markBody, assistant: true, headers: w.signedFor("factoring.mark", 215000) }), w.marker(), w.evidence()], [[200, "ok"], { factored: 1 }, 1]);
		w = world(MARK, { sent: false });
		eq("§5 mark, signed for another amount: 409 APPROVAL_STALE at the guard, nothing marked or burned",
			[await w.post(MARK_PATH, { ...markBody, assistant: true, headers: w.signedFor("factoring.mark", 215001) }), w.marker(), w.nonces()], [[409, "APPROVAL_STALE"], null, 0]);
		w = world(MARK, { sent: false });
		w.changeAfter = 1;
		w.later = "2200";
		eq("§5 mark, the Payment changed after the guard read it: 409 APPROVAL_STALE, nothing marked, the nonce stays burned",
			[await w.post(MARK_PATH, { ...markBody, assistant: true, headers: w.signedFor("factoring.mark", 215000) }), w.marker(), w.nonces()], [[409, "APPROVAL_STALE"], null, 1]);
		w = world(MARK, { sent: false });
		await w.post(MARK_PATH, markBody);
		eq("§5 a signed mark sent to clear the mark: 403 APPROVAL_MISMATCH, still marked, nothing burned",
			[await w.post(MARK_PATH, { body: { factored: false }, params: { loadKey: LOAD }, assistant: true, headers: w.signedFor("factoring.mark", 215000) }), w.marker(), w.nonces()],
			[[403, "APPROVAL_MISMATCH"], { factored: 1 }, 0]);
		w = world(MARK, { sent: false });
		eq("§5 mark, a press statement on the mark route: 403 APPROVAL_MISMATCH",
			await w.post(MARK_PATH, { ...markBody, assistant: true, headers: w.signedFor("factoring.process", 215000) }), [403, "APPROVAL_MISMATCH"]);

		const pressBody = { body: { loadId: LOAD } };
		w = world(PRESS, { sent: true });
		eq("§5 press, a browser: as before, the sheet read once", [await w.post(PRESS_PATH, pressBody), w.reads, w.claim()], [[200, "ok"], 1, { state: "queued" }]);
		w = world(PRESS, { sent: true });
		eq("§5 press, signed for the load's Payment: sent on, one evidence row",
			[await w.post(PRESS_PATH, { ...pressBody, assistant: true, headers: w.signedFor("factoring.process", 215000) }), w.claim(), w.evidence()], [[200, "ok"], { state: "queued" }, 1]);
		w = world(PRESS, { sent: true });
		w.changeAfter = 1;
		w.later = "2200";
		eq("§5 press, the Payment changed after the guard read it: 409 APPROVAL_STALE, no claim, no mark",
			[await w.post(PRESS_PATH, { ...pressBody, assistant: true, headers: w.signedFor("factoring.process", 215000) }), w.claim(), w.marker()], [[409, "APPROVAL_STALE"], null, null]);
	} catch (e) {
		ok("§5 the factoring worlds ran", false, e && e.stack);
	}
}

// ------------------------------------------------------------------ §6-§13: the import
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

// The child: stubs first, then server.js, made-up accounts and rows, then every request in order.
// It writes what it saw to result.json. Written out from this function's own text.
async function childMain(exportDir, setupFile) {
	const Module = require("module");
	const fs = require("fs");
	const net = require("net");
	const dns = require("dns");
	const path = require("path");
	const http = require("http");
	const crypto = require("crypto");
	const setup = JSON.parse(fs.readFileSync(setupFile, "utf8"));
	const result = { tokens: [], codes: [], privates: [], publics: [], bearerBodies: [] };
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
	let K = null;
	try { K = require(path.join(exportDir, "lib", "assistant-device-keys.js")); } catch { K = null; }
	const db = new Database(setup.database);
	const hash = bcrypt.hashSync(setup.password, 4);
	const user = (username, role, extra = {}) => Number(db.prepare(`INSERT INTO users (username, password_hash, role, email, driver_name, full_name)
		VALUES (?, ?, ?, ?, ?, ?)`).run(username, hash, role, `${username}@example.test`, extra.driver || "", extra.full || "").lastInsertRowid);
	const ids = {
		d: user("acting-made-up", "Super Admin", { full: "Acting Made-Up" }),
		browser: user("browser-made-up", "Super Admin"),
		shared: user("super_admin", "Super Admin"),
		disp: user("disp-made-up", "Dispatcher"),
	};
	result.ids = ids;
	const day = "2026-12-08";
	const invoice = (n, status = "Submitted") => Number(db.prepare(`INSERT INTO invoices (invoice_number, driver, week_start, week_end, total_earnings, status)
		VALUES (?, ?, '2026-12-07', '2026-12-13', 1234.56, ?)`).run(`INV-MADEUP-${n}`, `Made Up Driver ${n}`, status).lastInsertRowid);
	const expense = (amount, status) => Number(db.prepare(`INSERT INTO expenses (timestamp, driver, type, amount, date, status) VALUES (?, 'Made Up Driver', 'Fuel', ?, ?, ?)`)
		.run(`${day}T12:00:00.000Z`, amount, day, status).lastInsertRowid);

	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const base = `http://127.0.0.1:${server.address().port}`;
	const request = (method, url, { body, cookie, bearer, headers = {}, xrw = true } = {}) => new Promise((resolve, reject) => {
		const data = body === undefined ? null : JSON.stringify(body);
		const h = { ...(xrw ? { "X-Requested-With": "XMLHttpRequest" } : {}), ...headers };
		if (data) { h["Content-Type"] = "application/json"; h["Content-Length"] = Buffer.byteLength(data); }
		if (cookie) h.Cookie = cookie;
		if (bearer) h.Authorization = `Bearer ${bearer}`;
		const req = http.request(base + url, { method, headers: h }, (res) => {
			const chunks = [];
			res.on("data", (c) => chunks.push(c));
			res.on("end", () => {
				const text = Buffer.concat(chunks).toString("utf8");
				let json = null;
				try { json = JSON.parse(text); } catch { json = null; }
				if (bearer) result.bearerBodies.push(text.slice(0, 2000));
				resolve({ status: res.statusCode, code: json && json.code, json });
			});
		});
		req.on("error", reject);
		if (data) req.write(data);
		req.end();
	});
	const short = (r) => [r.status, r.code || null];
	const count = (sql, ...p) => { try { return db.prepare(sql).get(...p).n; } catch { return -1; } };
	const rows = (sql, ...p) => { try { return db.prepare(sql).all(...p); } catch { return []; } };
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
	const mine = await login("acting-made-up");
	const shared = await login("super_admin");
	const dispatcher = await login("disp-made-up");
	result.loggedIn = [!!browser, !!mine, !!shared, !!dispatcher];

	const S = "/api/admin/assistant";
	result.assistantOn = short(await request("PUT", `${S}/settings`, { cookie: browser, body: { enabled: true } }));
	const token = async (name) => {
		const r = await request("POST", `${S}/tokens`, { cookie: browser, body: { name, actingUserId: ids.d } });
		if (r.json && r.json.token) result.tokens.push(r.json.token);
		return r.json && r.json.token;
	};
	const tEnroll = await token("Pairing");
	const tMoney = await token("Money");
	const tOff = await token("Switch check");
	const appr = (n) => ({ "X-Assistant-Approval-Id": `appr-${n}` });

	// The money page and switch.
	const M = `${S}/money`;
	const page = await request("GET", M, { cookie: browser });
	result.moneyPage = [page.status, page.json && page.json.settings && page.json.settings.enabled, page.json && Array.isArray(page.json.keys)];
	result.moneyPageOthers = [short(await request("GET", M, { cookie: dispatcher })), short(await request("GET", M)), short(await request("GET", M, { bearer: tEnroll }))];

	// Pairing.
	const keyPair = () => {
		const kp = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
		result.privates.push(kp.privateKey.export({ type: "pkcs8", format: "pem" }));
		const pub = kp.publicKey.export({ type: "spki", format: "der" }).toString("base64");
		result.publics.push(pub);
		return { kp, pub };
	};
	let nAppr = 0;
	// What the phone shows: its own key's fingerprint, computed on the phone.
	const fpOf = (k) => crypto.createHash("sha256").update(Buffer.from(k.pub, "base64")).digest("hex").slice(0, 16);
	const phoneFp = {};
	const pending = async (k, label) => {
		const r = await request("POST", "/api/assistant/device-keys/pending", { bearer: tEnroll, headers: appr(`k${++nAppr}`), body: { label, publicKey: k.pub } });
		if (r.json && r.json.code) result.codes.push(r.json.code);
		if (r.json && r.json.id) phoneFp[r.json.id] = fpOf(k);
		return r;
	};
	const approve = (cookie, id, code, password = setup.password, opts = {}, fingerprint = phoneFp[id]) =>
		request("POST", `/api/assistant/device-keys/${id}/approve`, { cookie, body: { code, password, ...(fingerprint === undefined ? {} : { fingerprint }) }, ...opts });
	const wrongCode = (c) => (c === "000000" ? "000001" : "000000");
	const kp1 = keyPair();
	const p1 = await pending(kp1, "Made-up phone one");
	result.pending1 = [p1.status, p1.json && /^\d{6}$/.test(p1.json.code), p1.json && typeof p1.json.fingerprint === "string" && p1.json.fingerprint.length];
	result.pendingByBrowser = short(await request("POST", "/api/assistant/device-keys/pending", { cookie: mine, body: { label: "Browser", publicKey: keyPair().pub } }));
	const p384 = crypto.generateKeyPairSync("ec", { namedCurve: "secp384r1" }).publicKey.export({ type: "spki", format: "der" }).toString("base64");
	result.pendingBadKey = short(await request("POST", "/api/assistant/device-keys/pending", { bearer: tEnroll, headers: appr("bad"), body: { label: "Bad", publicKey: p384 } }));
	result.pendingListFp = ((await request("GET", M, { cookie: browser })).json || { keys: [] }).keys.filter((k) => k.state === "pending").map((k) => k.fingerprint);
	result.approveBearer = short(await request("POST", `/api/assistant/device-keys/${p1.json && p1.json.id}/approve`, { bearer: tEnroll, headers: appr("ab"), body: { code: p1.json && p1.json.code, fingerprint: fpOf(kp1), password: setup.password } }));
	// The fingerprint cases run as the other Super Admin, on keys of that account's own, so the
	// acting account's approve limit stays for the cases below.
	const otherAt = K ? K.createPending(db, { userId: ids.browser, label: "Other admin's", publicKey: keyPair().pub, by: "runner", nowMs: Date.now() }) : {};
	if (otherAt.code) result.codes.push(otherAt.code);
	result.approveNoFp = short(await approve(browser, otherAt.id, otherAt.code, setup.password, {}, ""));
	// The assistant pairs a key of its own while the phone holds another: the code matches, the
	// fingerprint the phone shows does not.
	const phone3 = keyPair();
	const sw = await approve(browser, otherAt.id, otherAt.code, setup.password, {}, fpOf(phone3));
	result.swapped = [sw.status, sw.code || null, sw.json && sw.json.attemptsLeft, (db.prepare("SELECT approved_at FROM assistant_device_keys WHERE id = ?").get(otherAt.id) || {}).approved_at];
	const swUpper = await approve(browser, otherAt.id, otherAt.code, setup.password, {}, ` ${String(otherAt.fingerprint || "").toUpperCase()} `);
	result.swappedThenPhone = [swUpper.status, swUpper.json && Array.isArray(swUpper.json.keys) && (swUpper.json.keys.find((k) => k.id === otherAt.id) || {}).state];
	result.approveOther = short(await approve(browser, p1.json && p1.json.id, p1.json && p1.json.code));
	result.approveNoXrw = short(await approve(mine, p1.json && p1.json.id, p1.json && p1.json.code, setup.password, { xrw: false }));
	const sharedKey = K ? K.createPending(db, { userId: ids.shared, label: "Shared", publicKey: keyPair().pub, by: "runner", nowMs: Date.now() }) : {};
	if (sharedKey.code) result.codes.push(sharedKey.code);
	result.approveShared = short(await approve(shared, sharedKey.id, sharedKey.code, setup.password, {}, sharedKey.fingerprint));
	const a1 = await approve(mine, p1.json && p1.json.id, p1.json && p1.json.code);
	result.approve1 = [a1.status, a1.json && Array.isArray(a1.json.keys) && (a1.json.keys.find((k) => k.id === (p1.json && p1.json.id)) || {}).state];
	const kp2 = keyPair();
	const p2 = await pending(kp2, "Made-up phone two");
	result.approve2 = short(await approve(mine, p2.json && p2.json.id, p2.json && p2.json.code));
	const p3 = await pending(keyPair(), "Made-up phone three");
	result.approve3 = short(await approve(mine, p3.json && p3.json.id, p3.json && p3.json.code));
	const p4 = await pending(keyPair(), "Made-up phone four");
	const c4 = p4.json && p4.json.code;
	const fp4 = phoneFp[p4.json && p4.json.id];
	const tries = [];
	for (const [code, pw, fp] of [[wrongCode(c4), setup.password, fp4], [wrongCode(c4), setup.password, fp4], [c4, setup.password, "0".repeat(16) === fp4 ? "1".repeat(16) : "0".repeat(16)],
		[c4, "made-up-wrong-password", fp4], [c4, "made-up-wrong-password", fp4]]) {
		const r = await approve(mine, p4.json && p4.json.id, code, pw, {}, fp);
		tries.push([r.status, r.code || null, r.json && r.json.attemptsLeft, r.json && r.json.voided]);
	}
	result.voidTries = tries;
	result.afterVoid = short(await approve(mine, p4.json && p4.json.id, c4));
	const p5 = await pending(keyPair(), "Made-up phone five");
	db.prepare("UPDATE assistant_device_keys SET pending_expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), p5.json && p5.json.id);
	result.expired = short(await approve(mine, p5.json && p5.json.id, p5.json && p5.json.code));
	await pending(keyPair(), "Made-up phone six");
	await pending(keyPair(), "Made-up phone seven");
	result.pendingLimit = short(await pending(keyPair(), "Made-up phone eight"));
	result.enrollAudit = rows("SELECT action, entity_id, details, via, user_id FROM audit_trail WHERE action LIKE 'assistant_device_key%' ORDER BY id");

	// Money: the switch off first.
	const k1 = p1.json && p1.json.id;
	const sign = (s, kp = kp1.kp) => {
		const bytes = Buffer.from(canon(s), "utf8");
		return { "X-Assistant-Approval": bytes.toString("base64url"), "X-Assistant-Signature": crypto.sign("sha256", bytes, { key: kp.privateKey, dsaEncoding: "der" }).toString("base64url") };
	};
	function canon(v) {
		if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
		if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}`;
		return JSON.stringify(v);
	}
	// An invoice statement's payee and week are the invoice's own, unless the case says otherwise.
	const extraOf = (target) => {
		const m = /^invoice:(\d+)$/.exec(target || "");
		const inv = m ? db.prepare("SELECT driver, week_start FROM invoices WHERE id = ?").get(Number(m[1])) : null;
		return inv ? { payee: inv.driver, week: inv.week_start } : { payee: "Made Up Driver", week: "2026-12-07" };
	};
	const st = (over) => ({ v: 1, action: "invoice.approve", target: "invoice:0", amount_cents: 123456, extra: extraOf(over.target),
		nonce: crypto.randomBytes(16).toString("base64url"), issued_at: new Date(Date.now() - 1000).toISOString(), expires_at: new Date(Date.now() + 120000).toISOString(), key_id: k1, ...over });
	const money = (method, url, headers, body) => request(method, url, { bearer: tMoney, headers: { ...appr(`m${++nAppr}`), ...headers }, body });
	const nonces = () => count("SELECT COUNT(*) AS n FROM assistant_used_nonces");
	const evidence = () => count("SELECT COUNT(*) AS n FROM audit_trail WHERE action = 'assistant_money_approval'");
	const inv1 = invoice(1);
	const invUrl = (id) => `/api/invoices/${id}/approve`;
	const valid1 = sign(st({ target: `invoice:${inv1}` }));
	result.moneyOff = short(await money("PUT", invUrl(inv1), valid1, { action: "approve" }));
	result.moneyOffWritten = [nonces(), evidence(), (db.prepare("SELECT status FROM invoices WHERE id = ?").get(inv1) || {}).status];
	result.switchOthers = [short(await request("PUT", `${M}/settings`, { cookie: browser, xrw: false, body: { enabled: true } })),
		short(await request("PUT", `${M}/settings`, { cookie: dispatcher, body: { enabled: true } })),
		short(await request("PUT", `${M}/settings`, { bearer: tEnroll, headers: appr("sw"), body: { enabled: true } })),
		short(await request("PUT", `${M}/settings`, { cookie: browser, body: { enabled: "yes" } }))];
	const on = await request("PUT", `${M}/settings`, { cookie: browser, body: { enabled: true } });
	result.switchOn = [on.status, on.json && on.json.settings && on.json.settings.enabled, on.json && on.json.changed];
	result.switchAudit = rows("SELECT user_id, action, entity_id, details, via FROM audit_trail WHERE action = 'assistant_money_settings'");

	// The browser path, switch on: no headers needed, nothing of the assistant's written.
	const invB = invoice(2);
	const evBefore = evidence();
	result.browserApprove = short(await request("PUT", invUrl(invB), { cookie: browser, body: { action: "approve" } }));
	result.browserWritten = [evidence() - evBefore, count("SELECT COUNT(*) AS n FROM audit_trail WHERE action = 'approve_invoice'"), (db.prepare("SELECT status FROM invoices WHERE id = ?").get(invB) || {}).status];

	// The refusals over HTTP.
	const ok1 = st({ target: `invoice:${inv1}` });
	result.refusals = [
		short(await money("PUT", invUrl(inv1), {}, { action: "approve" })),
		short(await money("PUT", invUrl(inv1), (() => { const h = sign(ok1); const s = Buffer.from(h["X-Assistant-Signature"], "base64url"); s[10] ^= 1; return { ...h, "X-Assistant-Signature": s.toString("base64url") }; })(), { action: "approve" })),
		short(await money("PUT", invUrl(inv1), sign(st({ target: `invoice:${inv1}`, amount_cents: 123455 })), { action: "approve" })),
		short(await money("PUT", invUrl(inv1), sign(st({ target: `invoice:${inv1 + 1000}` })), { action: "approve" })),
		short(await money("POST", "/api/factoring/loads/ld-made-up-1", sign(st({ target: `invoice:${inv1}` })), { factored: true })),
		short(await money("PUT", invUrl(inv1), sign(st({ target: `invoice:${inv1}` }), kp2.kp), { action: "approve" })),
		short(await money("PUT", invUrl(inv1), sign(st({ target: `invoice:${inv1}` })), { action: "reject", rejectionNote: "Made-up note" })),
	];
	result.refusalsWritten = [nonces(), evidence(), (db.prepare("SELECT status FROM invoices WHERE id = ?").get(inv1) || {}).status];

	// The passing path.
	const pass1 = sign(ok1);
	const approved = await money("PUT", invUrl(inv1), pass1, { action: "approve" });
	result.approved = [approved.status, approved.json && approved.json.status, (db.prepare("SELECT status, approved_by FROM invoices WHERE id = ?").get(inv1) || {})];
	result.approvedRows = rows("SELECT action, entity, entity_id, user_id, username, via, details FROM audit_trail WHERE action IN ('assistant_money_approval', 'approve_invoice') ORDER BY id");
	result.passHeaders = [pass1["X-Assistant-Approval"], pass1["X-Assistant-Signature"]];
	result.k1 = k1;
	result.replayApproved = short(await money("PUT", invUrl(inv1), pass1, { action: "approve" }));
	result.lastUsed = (db.prepare("SELECT last_used_at FROM assistant_device_keys WHERE id = ?").get(k1) || {}).last_used_at || "";

	// The signed figure is the total due (invoiceTotalDue()), not total_earnings.
	const invAdj = invoice(4);
	db.prepare("UPDATE invoices SET adjustment = 50 WHERE id = ?").run(invAdj);
	const statusOf = (id) => (db.prepare("SELECT status FROM invoices WHERE id = ?").get(id) || {}).status;
	result.earningsSigned = short(await money("PUT", invUrl(invAdj), sign(st({ target: `invoice:${invAdj}`, amount_cents: 123456 })), { action: "approve" }));
	result.earningsSignedStatus = statusOf(invAdj);
	result.totalDueSigned = short(await money("PUT", invUrl(invAdj), sign(st({ target: `invoice:${invAdj}`, amount_cents: 128456 })), { action: "approve" }));
	result.totalDueSignedStatus = statusOf(invAdj);
	const invLate = invoice(5);
	const lateHeaders = sign(st({ target: `invoice:${invLate}`, amount_cents: 123456 }));
	// An adjustment written after the phone signed (as the adjust route stores it).
	result.lateAdjust = db.prepare("UPDATE invoices SET adjustment = ?, adjustment_note = ? WHERE id = ?").run(-25, "Made-up late deduction", invLate).changes;
	result.lateAdjusted = short(await money("PUT", invUrl(invLate), lateHeaders, { action: "approve" }));
	result.lateAdjustedStatus = statusOf(invLate);

	// A week touching a closed month: the assistant is refused before its nonce is spent; the browser
	// approves it as before.
	db.prepare("INSERT INTO period_locks (period, status, finalized_at, finalized_by) VALUES ('2026-10', 'locked', '2026-11-05T12:00:00.000Z', 'runner')").run();
	const closedInv = (n) => Number(db.prepare(`INSERT INTO invoices (invoice_number, driver, week_start, week_end, total_earnings, status)
		VALUES (?, ?, '2026-10-26', '2026-11-01', 1234.56, 'Submitted')`).run(`INV-MADEUP-C${n}`, `Made Up Driver C${n}`).lastInsertRowid);
	const invClosed = closedInv(1);
	const closedSt = st({ target: `invoice:${invClosed}` });
	const [noncesAtClosed, evidenceAtClosed] = [nonces(), evidence()];
	const closedAnswer = await money("PUT", invUrl(invClosed), sign(closedSt), { action: "approve" });
	result.closedAssistant = [closedAnswer.status, closedAnswer.code || null, closedAnswer.json && closedAnswer.json.months, statusOf(invClosed),
		nonces() - noncesAtClosed, evidence() - evidenceAtClosed, db.prepare("SELECT COUNT(*) AS n FROM assistant_used_nonces WHERE nonce = ?").get(closedSt.nonce).n,
		db.prepare("SELECT COUNT(*) AS n FROM audit_trail WHERE action = 'approve_invoice' AND entity_id = ?").get(String(invClosed)).n];
	const invOpen = invoice(6);
	result.openAssistant = [short(await money("PUT", invUrl(invOpen), sign(st({ target: `invoice:${invOpen}` })), { action: "approve" })), statusOf(invOpen)];
	const invClosedB = closedInv(2);
	result.closedBrowser = [short(await request("PUT", invUrl(invClosedB), { cookie: browser, body: { action: "approve" } })), statusOf(invClosedB)];
	db.prepare("DELETE FROM period_locks WHERE period = '2026-10' AND finalized_by = 'runner'").run();

	// The screen's Money approvals list: accepted statements only, not the refusals beside them.
	const listed = await request("GET", "/api/admin/audit-trail?via=assistant&entity=assistant_approval&action=assistant_money_approval&limit=50", { cookie: browser });
	const unfiltered = await request("GET", "/api/admin/audit-trail?via=assistant&entity=assistant_approval&limit=200", { cookie: browser });
	result.moneyList = [(listed.json && listed.json.logs || []).map((r) => r.action), evidence(),
		(unfiltered.json && unfiltered.json.logs || []).some((r) => r.action === "assistant_money_blocked")];

	// A route's own rule still wins; the nonce stays burned.
	const expRej = expense(25.5, "Rejected");
	const rej = sign(st({ action: "expense.personal", target: `expense:${expRej}`, amount_cents: 2550, extra: {} }));
	const nBefore = nonces();
	result.rejected = short(await money("POST", `/api/expenses/${expRej}/personal`, rej, {}));
	result.rejectedBurned = nonces() - nBefore;
	result.rejectedReplay = short(await money("POST", `/api/expenses/${expRej}/personal`, rej, {}));

	// The Personal amount changes after the guard has read it.
	const expShift = expense(40, "Pending");
	const stack = (app._router && app._router.stack) || [];
	const routeLayer = stack.find((l) => l.route && l.route.path === "/api/expenses/:id/personal" && l.route.methods.post);
	const inner = routeLayer ? routeLayer.route.stack : [];
	const at = inner.findIndex((l) => l.name === "personalMoneyGuard" || (l.handle && l.handle.name === "assistantMoneyGuard"));
	result.spliced = at >= 0;
	if (at >= 0) {
		const layer = Object.assign(Object.create(Object.getPrototypeOf(inner[at])), inner[at], { name: "shiftAmount" });
		layer.handle = function shiftAmount(req, res, next) { db.prepare("UPDATE expenses SET amount = 45 WHERE id = ?").run(expShift); next(); };
		inner.splice(at + 1, 0, layer);
	}
	const shiftBefore = nonces();
	result.shifted = short(await money("POST", `/api/expenses/${expShift}/personal`, sign(st({ action: "expense.personal", target: `expense:${expShift}`, amount_cents: 4000, extra: {} })), {}));
	result.shiftedWritten = [count("SELECT COUNT(*) AS n FROM expense_personal WHERE expense_id = ?", expShift), (db.prepare("SELECT status FROM expenses WHERE id = ?").get(expShift) || {}).status, nonces() - shiftBefore];
	if (at >= 0) inner.splice(at + 1, 1);

	// Both switches: the money switch off, then the assistant's.
	const inv3 = invoice(3);
	await request("PUT", `${M}/settings`, { cookie: browser, body: { enabled: false } });
	result.moneyOffAgain = short(await money("PUT", invUrl(inv3), sign(st({ target: `invoice:${inv3}` })), { action: "approve" }));
	await request("PUT", `${M}/settings`, { cookie: browser, body: { enabled: true } });
	await request("PUT", `${S}/settings`, { cookie: browser, body: { enabled: false } });
	result.assistantOffMoneyOn = short(await request("PUT", invUrl(inv3), { bearer: tOff, headers: { ...appr("off"), ...sign(st({ target: `invoice:${inv3}` })) }, body: { action: "approve" } }));
	result.inv3 = (db.prepare("SELECT status FROM invoices WHERE id = ?").get(inv3) || {}).status;

	// Revoke: browser only.
	await request("PUT", `${S}/settings`, { cookie: browser, body: { enabled: true } });
	const p2id = p2.json && p2.json.id;
	result.revokeBearer = short(await request("POST", `/api/assistant/device-keys/${p2id}/revoke`, { bearer: tEnroll, headers: appr("rv"), body: {} }));
	const rv = await request("POST", `/api/assistant/device-keys/${p2id}/revoke`, { cookie: browser, body: {} });
	const rv2 = await request("POST", `/api/assistant/device-keys/${p2id}/revoke`, { cookie: browser, body: {} });
	result.revoke = [rv.status, rv.json && rv.json.changed, rv2.status, rv2.json && rv2.json.changed];
	result.revokeAudit = rows("SELECT action, entity_id, details FROM audit_trail WHERE action = 'assistant_device_key_revoked'");

	// The chains, as Express holds them.
	const routeLayers = stack.filter((l) => l.route);
	const chainOf = (method, p) => routeLayers.filter((l) => l.route.path === p && l.route.methods[method.toLowerCase()]).map((l) => l.route.stack.map((s) => s.handle.name || s.name));
	result.moneyChains = setup.money.map((lbl) => { const [method, p] = lbl.split(" "); return chainOf(method, p); });
	result.ownChains = setup.own.map((lbl) => { const [method, p] = lbl.split(" "); return chainOf(method, p); });

	result.auditDump = JSON.stringify(db.prepare("SELECT * FROM audit_trail").all());
	result.keysDump = (() => { try { return JSON.stringify(db.prepare("SELECT * FROM assistant_device_keys").all()); } catch { return ""; } })();
	server.close();
	db.close();
	finish(0);
}

async function importCases() {
	section("§6 the import");
	const MONEY = ["PUT /api/invoices/:id/approve", "POST /api/expenses/:id/personal", "POST /api/factoring/loads/:loadKey", "POST /api/factoring/process-with-triumph"];
	const OWN = ["GET /api/admin/assistant/money", "PUT /api/admin/assistant/money/settings", "POST /api/assistant/device-keys/pending",
		"POST /api/assistant/device-keys/:id/approve", "POST /api/assistant/device-keys/:id/revoke"];
	const dir = exportTree();
	const CHILD = path.join(TMP, "assistant-money-child.js");
	fs.writeFileSync(CHILD, `"use strict";\n(${childMain.toString()})(...process.argv.slice(2)).catch((e) => { console.error(e && e.stack || e); process.exit(1); });\n`);
	const setupFile = path.join(dir, "assistant-setup.json");
	fs.writeFileSync(setupFile, JSON.stringify({ database: path.join(dir, "scratch.db"), password: "made-up-password-assistant-0002", money: MONEY, own: OWN }));
	const run = spawnSync(process.execPath, [CHILD, dir, setupFile], {
		cwd: dir,
		encoding: "utf8",
		timeout: 180000,
		maxBuffer: 64 * 1024 * 1024,
		env: {
			PATH: process.env.PATH || "/usr/bin:/bin",
			LOGISX_IMPORT_ONLY: "1",
			DATABASE_PATH: path.join(dir, "scratch.db"),
			SPREADSHEET_ID: "made-up-assistant-sheet",
			SESSION_SECRET: "made-up-assistant-session-value-not-a-secret",
			PERSONAL_EXPENSE_DEDUCTIONS_ENABLED: "true",
			NODE_ENV: "test",
			HOME: path.join(dir, "home"),
			TMPDIR: path.join(dir, "tmp"),
		},
	});
	let R = {};
	try { R = JSON.parse(fs.readFileSync(path.join(dir, "result.json"), "utf8")); } catch { R = {}; }
	const OUTPUT = `${run.stdout || ""}${run.stderr || ""}`;
	ok(`§6 the import ran and reported (exit ${run.status})`, run.status === 0 && !R.error, (R.error || OUTPUT.split("\n").slice(-15).join("\n")).slice(0, 3000));
	eq("§6 the accounts signed in", R.loggedIn, [true, true, true, true]);
	eq("§6 the assistant let in", R.assistantOn, [200, null]);

	section("§7 the money switch and page: Super Admin, browser only, audited, off by default");
	eq("§7 the page: 200, the switch off, the keys listed", R.moneyPage, [200, false, true]);
	eq("§7 ...a Dispatcher 403, no session 401, the assistant 403", R.moneyPageOthers, [[403, null], [401, null], [403, "ASSISTANT_ROUTE_NOT_ALLOWED"]]);
	eq("§7 the switch: no X-Requested-With 403, a Dispatcher 403, the assistant 403, a bad body 400",
		R.switchOthers, [[403, "CSRF_HEADER_REQUIRED"], [403, null], [403, "ASSISTANT_ROUTE_NOT_ALLOWED"], [400, "INVALID_SETTINGS"]]);
	eq("§7 the switch turns on", R.switchOn, [200, true, true]);
	eq("§7 the change audited once (the refused tries write no change row), by the browser, via ''", (R.switchAudit || []).map((r) => [r.user_id, r.action, r.entity_id, r.details, r.via]),
		[[R.ids && R.ids.browser, "assistant_money_settings", "assistant.money_approvals.enabled", "Assistant money approvals: off -> on", ""]]);

	section("§8 pairing a phone");
	eq("§8 the assistant pairs a key: 201, a 6-digit code, a 16-hex fingerprint", R.pending1, [201, true, 16]);
	eq("§8 a browser can't pair one (the assistant only)", R.pendingByBrowser, [403, "ASSISTANT_ONLY"]);
	eq("§8 a key that is not P-256: 400", R.pendingBadKey, [400, "DEVICE_KEY_INVALID"]);
	eq("§8 a bearer request can't approve a key", R.approveBearer, [403, "ASSISTANT_ROUTE_NOT_ALLOWED"]);
	eq("§8 another Super Admin can't approve it", R.approveOther, [403, "DEVICE_KEY_NOT_YOURS"]);
	eq("§8 without X-Requested-With: 403", R.approveNoXrw, [403, "CSRF_HEADER_REQUIRED"]);
	eq("§8 the shared login can't approve", R.approveShared, [403, "DEVICE_KEY_NAMED_ADMIN_ONLY"]);
	eq("§8 its own account, with the code and the password: active", R.approve1, [200, "active"]);
	eq("§8 a second key: active; a third: refused (at most two)", [R.approve2, R.approve3], [[200, null], [409, "DEVICE_KEY_LIMIT"]]);
	eq("§8 two wrong codes, a wrong fingerprint and two wrong passwords: each counts, the fifth voids the key",
		R.voidTries, [[401, "DEVICE_KEY_APPROVAL_REFUSED", 4, false], [401, "DEVICE_KEY_APPROVAL_REFUSED", 3, false], [400, "DEVICE_KEY_FINGERPRINT_MISMATCH", 2, false],
			[401, "DEVICE_KEY_APPROVAL_REFUSED", 1, false], [401, "DEVICE_KEY_APPROVAL_REFUSED", 0, true]]);
	eq("§8 the assistant pairs its own key while the phone holds another: the right code and password, the phone's fingerprint: 400, a try counted, not approved",
		R.swapped, [400, "DEVICE_KEY_FINGERPRINT_MISMATCH", 4, ""]);
	eq("§8 ...then the fingerprint the phone shows, upper case and spaced: active", R.swappedThenPhone, [200, "active"]);
	eq("§8 no fingerprint: 400 before anything is counted", R.approveNoFp, [400, "DEVICE_KEY_FINGERPRINT_REQUIRED"]);
	ok("§8 the page leaves out every pending key's fingerprint", Array.isArray(R.pendingListFp) && R.pendingListFp.length >= 1 && R.pendingListFp.every((f) => f === null), JSON.stringify(R.pendingListFp));
	eq("§8 ...and then the right code: not pending", R.afterVoid, [409, "DEVICE_KEY_NOT_PENDING"]);
	eq("§8 an expired pending key: refused", R.expired, [409, "DEVICE_KEY_EXPIRED"]);
	eq("§8 a fourth waiting key: refused (at most three)", R.pendingLimit, [409, "DEVICE_KEY_PENDING_LIMIT"]);
	{
		const a = R.enrollAudit || [];
		// The acting account's two; the other Super Admin's fingerprint-case key is its own row.
		const enrolled = a.filter((r) => r.action === "assistant_device_key_enrolled" && !/"Other admin's"/.test(r.details));
		ok("§8 enrolment audited with label and fingerprint, by the key's own account in the browser", enrolled.length === 2
			&& enrolled.every((r) => r.user_id === R.ids.d && r.via === "" && /^Phone key #\d+ "Made-up phone (one|two)" \(fingerprint [0-9a-f]{16}\) enrolled for acting-made-up$/.test(r.details)), JSON.stringify(enrolled));
		ok("§8 pending keys audited via the assistant", a.filter((r) => r.action === "assistant_device_key_pending").every((r) => /^assistant:t\d+:aappr-k\d+$/.test(r.via)) && a.some((r) => r.action === "assistant_device_key_pending"));
		ok("§8 the void audited", a.some((r) => r.action === "assistant_device_key_voided"));
	}
	eq("§8 revoke: not by the assistant; by a browser once, then no change", [R.revokeBearer, R.revoke], [[403, "ASSISTANT_ROUTE_NOT_ALLOWED"], [200, true, 200, false]]);
	eq("§8 ...audited", (R.revokeAudit || []).length, 1);

	section("§9 the money routes' chains");
	ok("§9 each money route: the body rule, then the guard right after it", Array.isArray(R.moneyChains) && R.moneyChains.length === 4 && R.moneyChains.every((c) => c.length === 1
		&& c[0].indexOf("assistantBodyRule") > 0 && c[0].indexOf("assistantMoneyGuard") === c[0].indexOf("assistantBodyRule") + 1), JSON.stringify(R.moneyChains));
	ok("§9 the new routes: each registered once; approve and revoke browser-only, approve rate-limited; pairing assistant-only",
		Array.isArray(R.ownChains) && R.ownChains.length === 5 && R.ownChains.every((c) => c.length === 1)
		&& R.ownChains[3][0].includes("browserOnly") && R.ownChains[4][0].includes("browserOnly") && R.ownChains[2][0].includes("assistantOnly")
		&& R.ownChains[3][0].length === 5, JSON.stringify(R.ownChains));

	section("§10 money over HTTP");
	eq("§10 the money switch off: 403 ASSISTANT_MONEY_OFF, nothing written", [R.moneyOff, R.moneyOffWritten], [[403, "ASSISTANT_MONEY_OFF"], [0, 0, "Submitted"]]);
	eq("§10 a browser approves as before, switch on, no headers; no assistant row", [R.browserApprove, R.browserWritten], [[200, null], [0, 0, "Approved"]]);
	eq("§10 no headers 400, a flipped signature byte 401, 1 cent off 409, another invoice 403, an invoice statement on the factoring route 403, another active key's signature 401, a signed approval sent as a reject 403 (the body rule, before the guard)",
		R.refusals, [[400, "APPROVAL_MALFORMED"], [401, "APPROVAL_SIGNATURE_INVALID"], [409, "APPROVAL_STALE"], [403, "APPROVAL_MISMATCH"], [403, "APPROVAL_MISMATCH"], [401, "APPROVAL_SIGNATURE_INVALID"],
			[403, "ASSISTANT_BODY_NOT_ALLOWED"]]);
	eq("§10 ...nothing written by any of them", R.refusalsWritten, [0, 0, "Submitted"]);
	eq("§10 a valid statement approves the invoice once", R.approved && R.approved.slice(0, 2), [200, "Approved"]);
	eq("§10 ...approved_by is the acting account", R.approved && R.approved[2], { status: "Approved", approved_by: "acting-made-up" });
	{
		const rows = R.approvedRows || [];
		const via = (rows[0] || {}).via || "";
		eq("§10 ...two rows: the evidence, then the route's, by the acting account, both via token, approval and key",
			rows.map((r) => [r.action, r.entity, r.user_id, r.username, r.via === via]), [["assistant_money_approval", "assistant_approval", R.ids && R.ids.d, "acting-made-up", true], ["approve_invoice", "invoice", R.ids && R.ids.d, "acting-made-up", true]]);
		ok("§10 ...the via names the key", new RegExp(`^assistant:t\\d+:aappr-m\\d+:k${R.k1}$`).test(via), via);
		ok("§10 ...the evidence holds the statement and signature as sent", rows[0] && R.passHeaders && rows[0].details.includes(`statement=${R.passHeaders[0]}`) && rows[0].details.includes(`signature=${R.passHeaders[1]}`));
	}
	eq("§10 the same statement again: 409 (no longer Submitted is checked before the nonce)", R.replayApproved, [409, "APPROVAL_STALE"]);
	ok("§10 the key's last use kept", /^\d{4}-\d\d-\d\dT/.test(R.lastUsed || ""), R.lastUsed);
	eq("§10 an invoice with an adjustment: a statement for total_earnings 409 APPROVAL_STALE, still Submitted; for the total due, approved",
		[R.earningsSigned, R.earningsSignedStatus, R.totalDueSigned, R.totalDueSignedStatus], [[409, "APPROVAL_STALE"], "Submitted", [200, null], "Approved"]);
	eq("§10 adjusted after the phone signed: 409 APPROVAL_STALE, still Submitted", [R.lateAdjust, R.lateAdjusted, R.lateAdjustedStatus], [1, [409, "APPROVAL_STALE"], "Submitted"]);
	eq("§10 the assistant, an invoice whose week touches a closed month: 409 MONTH_CLOSED naming it, still Submitted, no nonce burned, no evidence or approve row",
		R.closedAssistant, [409, "MONTH_CLOSED", ["2026-10"], "Submitted", 0, 0, 0, 0]);
	eq("§10 the assistant, an open-month invoice: approved", R.openAssistant, [[200, null], "Approved"]);
	eq("§10 the browser, a closed-month invoice: approved as before", R.closedBrowser, [[200, null], "Approved"]);
	{
		const [actions, n, blockedExists] = R.moneyList || [[], -1, false];
		ok("§10 the Money approvals list (?action=assistant_money_approval) holds every accepted statement and no refusal, while refusals exist",
			Array.isArray(actions) && actions.length === n && actions.every((a) => a === "assistant_money_approval") && blockedExists === true, JSON.stringify(R.moneyList));
	}

	section("§11 the route's own rules still win, and the nonce stays burned");
	eq("§11 a rejected receipt with a valid statement: the route's 409 EXPENSE_REJECTED", R.rejected, [409, "EXPENSE_REJECTED"]);
	eq("§11 ...its nonce burned", R.rejectedBurned, 1);
	eq("§11 ...the same statement again: 409 APPROVAL_REPLAYED", R.rejectedReplay, [409, "APPROVAL_REPLAYED"]);

	section("§12 the Personal amount read again after the guard");
	eq("§12 a layer spliced after the guard", R.spliced, true);
	eq("§12 the receipt's amount changed after the guard read it: 409 APPROVAL_STALE", R.shifted, [409, "APPROVAL_STALE"]);
	eq("§12 ...no Personal line, the receipt still Pending, the nonce burned", R.shiftedWritten, [0, "Pending", 1]);
	eq("§12 both switches needed: money off 403; the assistant off, as with no header (401)", [R.moneyOffAgain, R.assistantOffMoneyOn, R.inv3], [[403, "ASSISTANT_MONEY_OFF"], [401, null], "Submitted"]);

	section("§13 no key material or pairing code in any log line or audit row");
	{
		const privates = (R.privates || []).filter((p) => /BEGIN PRIVATE KEY/.test(p)).map((p) => p.split("\n").slice(1, 3).join(""));
		const publics = (R.publics || []).filter(Boolean);
		const codes = (R.codes || []).filter((c) => /^\d{6}$/.test(c));
		ok("§13 the run made keys and codes to look for", privates.length >= 9 && publics.length >= 9 && codes.length >= 8, `${privates.length} ${publics.length} ${codes.length}`);
		const hits = (list, text) => list.filter((x) => String(text || "").includes(x)).length;
		eq("§13 no private key in the output, the audit trail, the keys table or any answer",
			[hits(privates, OUTPUT), hits(privates, R.auditDump), hits(privates, R.keysDump), hits(privates, (R.bearerBodies || []).join("\n"))], [0, 0, 0, 0]);
		eq("§13 no public key in the output or the audit trail", [hits(publics, OUTPUT), hits(publics, R.auditDump)], [0, 0]);
		// A code as a whole word: six digits inside a longer hex run (a hash, a fingerprint) are not it.
		const codeHits = (text) => codes.filter((c) => new RegExp(`(?<![0-9a-fA-F])${c}(?![0-9a-fA-F])`).test(String(text || ""))).length;
		eq("§13 no pairing code in the output, the audit trail or the keys table", [codeHits(OUTPUT), codeHits(R.auditDump), codeHits(R.keysDump)], [0, 0, 0]);
		eq("§13 the code search finds a code standing alone and skips one inside a hex run",
			[codes.length ? codeHits(`code ${codes[0]} here`) > 0 : true, codes.length ? codeHits(`ab${codes[0]}cd`) : 0], [true, 0]);
		eq("§13 no token in the output or the audit trail", [hits(R.tokens || [], OUTPUT), hits(R.tokens || [], R.auditDump)], [0, 0]);
	}

	section("§14 the route snapshot");
	{
		const lines = FIXTURE.split("\n");
		const has = (prefix) => lines.filter((l) => l.startsWith(prefix)).length === 1;
		ok("§14 the five new routes are in it", OWN.every((l) => has(`${l} · `)), OWN.filter((l) => !has(`${l} · `)).join(", "));
		ok("§14 the four money routes carry assistantMoneyGuard after assistantBodyRule", MONEY.every((l) => lines.some((x) => x.startsWith(`${l} · `) && /assistantBodyRule@[0-9a-f]{12} · [^·]*assistantMoneyGuard/.test(x))));
	}
}

main()
	.then(importCases)
	.catch((e) => ok("the runner finished", false, e && e.stack))
	.finally(() => {
		console.log(`\n${pass} passed, ${failures.length} failed`);
		if (failures.length) process.exit(1);
	});
