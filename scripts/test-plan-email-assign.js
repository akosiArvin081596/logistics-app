#!/usr/bin/env node
// C.H. Robinson plan emails (lib/plan-email-assign.js and its <plan-email-assign-wiring> block in
// server.js): a plan email whose subject is a listed nickname assigns its load to that driver
// through POST /api/dispatch's own handler and keeps its first line as the driver's note, while
// the in-app switch is On; Preview only lists; anything unclear stays with a person.
//
//   §1 the inbox reader against a fake Gmail: read-only commands only (LOGIN, EXAMINE, UID SEARCH,
//      UID FETCH of BODY.PEEK, LOGOUT), headers, dates and bodies read, a refused login rejects
//   §2 the rules on made-up emails: the happy path; each reason a plan is left to a person;
//      automatic requests and other mail left alone silently; the exact nickname match; links
//      and quoted history; an HTML-only email
//   §3 the job: Off reads nothing; Preview records and changes nothing (no assign, note,
//      notice or audit); On assigns, keeps the note and audits both naming the message id;
//      the same message id again does nothing; only mail after the switch-on and within a day;
//      each answer of the assign route; one notice per email, capped; a refused login pauses;
//      no mailbox and a replica read nothing
//   §4 end to end as server.js wires it, over the real POST /api/dispatch on a fake sheet: On
//      writes the load's Driver, Status, Truck and Owner ID and tells the driver; Preview leaves
//      the sheet as it was; a driver set after the job's read is never replaced; a request
//      without the system mark keeps the dashboard's behaviour; time off blocks
//   §5 the routes as wired, over HTTP: the switch and the nickname list are Super Admin only,
//      need X-Requested-With and same origin, take exact bodies and are audited; the driver's
//      note answers only while On, only for his own load, and only to the driver it was for
//   §6 the wiring in server.js: one block above the catch-all, the poll behind startsJob(), no
//      mailbox password in a replica, the no-replace mark set only by server code; the lib's own
//      source, comments blanked: (a) no process and no settings file, (b) nothing that sends (mail,
//      SMTP, drafts, webhooks, n8n, HTTP), (c) only read-only IMAP commands, each check also run on
//      sabotaged copies to show it can fail
//   §7 the client: the panel's and the note's paths, event and words are the server's; the
//      note and the email text are plain text (no v-html)
//
// Made-up data only: invented drivers, nicknames, loads, addresses and messages. No network.
// A base run: SERVER_ROOT=<a copy of an older checkout> reads its server.js, lib/ and client/.
//   node scripts/test-plan-email-assign.js      # exits 1 on any failure
"use strict";

process.env.APP_TIMEZONE = "America/New_York";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { EventEmitter } = require("events");
const { createRequire } = require("module");
const { pathToFileURL } = require("url");

const HERE = path.join(__dirname, "..");
const ROOT = process.env.SERVER_ROOT ? path.resolve(process.env.SERVER_ROOT) : HERE;
const express = require(path.join(HERE, "node_modules", "express"));
const Database = require(path.join(HERE, "node_modules", "better-sqlite3"));
const { closure } = require("./lib/server-lift");
const { schemaDb } = require("./lib/work-days-world");
const { fakeSheet, HEADERS, COL } = require("./lib/availability-world");
const SRC = require("./lib/server-source").serverSource();
const { scanSource } = require("./split/route-context");
const serverRequire = createRequire(path.join(ROOT, "server.js"));

// Loaded here, so a checkout without it still runs and fails where it is needed.
let LIB = null;
let LIB_ERROR = "";
try {
	LIB = require(path.join(ROOT, "lib", "plan-email-assign.js"));
} catch (err) {
	LIB_ERROR = String(err && err.message).split("\n")[0];
}
// The redactor and CHR rules this PR doesn't change, from this checkout, so a base run reaches every section.
const chrEvents = require(path.join(HERE, "lib", "chr-events.js"));

let pass = 0;
const failures = [];
function eq(actual, expected, label) {
	const a = JSON.stringify(actual);
	const e = JSON.stringify(expected);
	if (a === e) { pass++; return true; }
	failures.push(`${label}\n      expected ${e}\n      actual   ${a}`);
	return false;
}
function ok(cond, label) { return eq(Boolean(cond), true, label); }
async function section(title, fn) {
	console.log(`\n${title}`);
	try {
		if (!LIB && title !== "§6 the wiring in server.js" && title !== "§7 the client") throw new Error(`lib/plan-email-assign.js could not be loaded (${LIB_ERROR})`);
		await fn();
	} catch (err) {
		failures.push(`${title}\n      threw: ${String(err && err.message).split("\n")[0]}`);
	}
}
const quiet = { log() {}, info() {}, warn() {}, error() {} };
const sha256 = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");

// ── made-up values ──────────────────────────────────────────────────────────────
const NOW = Date.now();
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const PASS = "made-up-app-password";
const USER = "dispatch-desk@logisx.example.test";
const REP = "Made-Up Rep <made.up.rep@chrobinson.com>";
const REP_ADDRESS = "made.up.rep@chrobinson.com";
const DENY = "555000777";
const D = { alder: "QA Driver Alder", birch: "QA Driver Birch", cedar: "QA Driver Cedar", nobody: "QA Driver Noaccount" };
const NICK = { ALDY: D.alder, BIRCHY: D.birch, CED: D.cedar, GHOST: D.nobody };
const L = { happy: "900100001", hasDriver: "900100002", race: "900100003", other: "900100004", timeOff: "900100005", late: "900100006", notOpen: "900100007", second: "900100008" };
const AUTH_PASS = "mx.google.com;\r\n       dkim=pass header.i=@chrobinson.com header.s=madeup header.b=AbCdEf12;\r\n       spf=pass (google.com: domain of made.up.rep@chrobinson.com designates 192.0.2.10 as permitted sender) smtp.mailfrom=made.up.rep@chrobinson.com;\r\n       dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=chrobinson.com";
const AUTH_FAIL = "mx.google.com;\r\n       spf=softfail (google.com: domain of transitioning made.up.rep@chrobinson.com does not designate 198.51.100.7 as permitted sender) smtp.mailfrom=made.up.rep@chrobinson.com;\r\n       dmarc=fail (p=REJECT sp=REJECT dis=REJECT) header.from=chrobinson.com";
const plan = (load, rest = "LIVE LOAD IN SPRINGFIELD TODAY BEFORE 1700 AND WILL LIVE UNLOAD TOMORROW IN RIVERTON, WY AT 0800") => `${load}-${rest}`;

const pad = (n) => String(n).padStart(2, "0");
const etParts = (ms) => Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
const sheetDay = (offsetDays, time) => { const p = etParts(NOW + offsetDays * DAY); return `${p.month}/${p.day}/${p.year}${time ? ` ${time}` : ""}`; };
const dayKey = (offsetDays) => { const p = etParts(NOW + offsetDays * DAY); return `${p.year}-${p.month}-${p.day}`; };

let msgSeq = 0;
// One RFC 5322 message as Gmail stores it. `auths` are Authentication-Results values, topmost first.
function rawEmail({ from = REP, subject, body, html = null, messageId, inReplyTo = "", references = "", auths = [AUTH_PASS] }) {
	const id = messageId === undefined ? `<made-up-${++msgSeq}.${process.pid}@mail.example.test>` : messageId;
	const lines = [];
	for (const a of auths) lines.push(`Authentication-Results: ${a}`);
	lines.push(`From: ${from}`, `To: ${USER}`, `Subject: ${subject}`, "Date: Thu, 10 Dec 2026 14:05:33 -0600");
	if (id) lines.push(`Message-ID: ${id}`);
	if (inReplyTo) lines.push(`In-Reply-To: ${inReplyTo}`);
	if (references) lines.push(`References: ${references}`);
	lines.push("MIME-Version: 1.0");
	const crlf = (s) => String(s).replace(/\r?\n/g, "\r\n");
	if (html !== null) {
		lines.push('Content-Type: text/html; charset="utf-8"', "Content-Transfer-Encoding: 7bit");
		return `${lines.join("\r\n")}\r\n\r\n${crlf(html)}\r\n`;
	}
	lines.push('Content-Type: text/plain; charset="utf-8"', "Content-Transfer-Encoding: quoted-printable");
	const qp = crlf(body).replace(/=/g, "=3D");
	return `${lines.join("\r\n")}\r\n\r\n${qp}\r\n`;
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const internalDate = (ms) => { const d = new Date(ms); return `${pad(d.getUTCDate())}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`; };

// ── a fake Gmail, over a fake socket ────────────────────────────────────────────
// Answers LOGIN, EXAMINE, UID SEARCH, UID FETCH and LOGOUT as Gmail does; anything else gets BAD
// and is recorded. `messages`: [{ uid, ms, raw }]. LOGIN's password is never recorded.
function fakeGmail({ messages = [], password = PASS } = {}) {
	const commands = [];
	let sessions = 0;
	function headerBlock(raw, fields) {
		const head = raw.slice(0, raw.indexOf("\r\n\r\n"));
		const out = [];
		let keep = false;
		for (const line of head.split("\r\n")) {
			if (/^[ \t]/.test(line)) { if (keep) out.push(line); continue; }
			const name = line.slice(0, line.indexOf(":")).toUpperCase();
			keep = fields.includes(name);
			if (keep) out.push(line);
		}
		return `${out.join("\r\n")}\r\n\r\n`;
	}
	function connect() {
		sessions++;
		const sock = new EventEmitter();
		let pending = "";
		const send = (chunk) => setImmediate(() => sock.emit("data", Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "latin1")));
		const answer = (line) => {
			const m = /^(\S+) (.*)$/.exec(line);
			if (!m) return;
			const [, tag, rest] = m;
			commands.push(/^LOGIN /i.test(rest) ? "LOGIN <hidden>" : rest);
			let c;
			if ((c = /^LOGIN "([^"]*)" "([^"]*)"$/i.exec(rest))) {
				return send(c[2] === password ? `${tag} OK ${c[1]} authenticated (Success)\r\n` : `${tag} NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)\r\n`);
			}
			if (/^EXAMINE "INBOX"$/i.test(rest)) return send(`* FLAGS (\\Answered \\Flagged \\Draft \\Deleted \\Seen)\r\n* OK [UIDVALIDITY 7] UIDs valid.\r\n* ${messages.length} EXISTS\r\n${tag} OK [READ-ONLY] INBOX selected. (Success)\r\n`);
			if ((c = /^UID SEARCH SINCE (\d{1,2})-([A-Za-z]{3})-(\d{4}) FROM "([^"]+)"$/i.exec(rest))) {
				const since = Date.UTC(Number(c[3]), MONTHS.indexOf(c[2]), Number(c[1]));
				const term = c[4].toLowerCase();
				const hits = messages.filter((x) => x.ms >= since && headerBlock(x.raw, ["FROM"]).toLowerCase().includes(term)).map((x) => x.uid);
				return send(`* SEARCH${hits.map((u) => ` ${u}`).join("")}\r\n${tag} OK SEARCH completed (Success)\r\n`);
			}
			if ((c = /^UID FETCH ([\d,]+) \(UID INTERNALDATE BODY\.PEEK\[HEADER\.FIELDS \(([A-Z -]+)\)\]\)$/.exec(rest))) {
				const fields = c[2].split(" ");
				const parts = [];
				for (const uid of c[1].split(",").map(Number)) {
					const x = messages.find((y) => y.uid === uid);
					if (!x) continue;
					const block = Buffer.from(headerBlock(x.raw, fields), "utf8");
					parts.push(Buffer.from(`* ${messages.indexOf(x) + 1} FETCH (UID ${uid} INTERNALDATE "${internalDate(x.ms)}" BODY[HEADER.FIELDS (${c[2]})] {${block.length}}\r\n`, "latin1"), block, Buffer.from(")\r\n"));
				}
				return send(Buffer.concat([...parts, Buffer.from(`${tag} OK Success\r\n`)]));
			}
			if ((c = /^UID FETCH ([\d,]+) \(UID BODY\.PEEK\[\]<0\.(\d+)>\)$/.exec(rest))) {
				const parts = [];
				for (const uid of c[1].split(",").map(Number)) {
					const x = messages.find((y) => y.uid === uid);
					if (!x) continue;
					const body = Buffer.from(x.raw, "utf8").subarray(0, Number(c[2]));
					parts.push(Buffer.from(`* ${messages.indexOf(x) + 1} FETCH (UID ${uid} BODY[]<0> {${body.length}}\r\n`, "latin1"), body, Buffer.from(")\r\n"));
				}
				return send(Buffer.concat([...parts, Buffer.from(`${tag} OK Success\r\n`)]));
			}
			if (/^LOGOUT$/i.test(rest)) return send(`* BYE LOGOUT Requested\r\n${tag} OK 73 good day (Success)\r\n`);
			return send(`${tag} BAD Unknown command\r\n`);
		};
		sock.write = (chunk) => {
			pending += String(chunk);
			for (let nl = pending.indexOf("\r\n"); nl !== -1; nl = pending.indexOf("\r\n")) {
				const line = pending.slice(0, nl);
				pending = pending.slice(nl + 2);
				answer(line);
			}
			return true;
		};
		sock.end = () => setImmediate(() => sock.emit("close"));
		sock.destroy = () => {};
		send("* OK Gimap ready for requests from 192.0.2.1 made-up\r\n");
		return sock;
	}
	return { connect, commands, sessions: () => sessions };
}
const inbox = (list) => list.map((x, i) => ({ uid: 101 + i, ms: x.ms === undefined ? NOW - 30 * MIN : x.ms, raw: typeof x === "string" ? x : x.raw }));
const READ_ONLY = /^(?:LOGIN <hidden>|EXAMINE "INBOX"|UID SEARCH SINCE \d{1,2}-[A-Za-z]{3}-\d{4} FROM "chrobinson\.com"|UID FETCH [\d,]+ \(UID INTERNALDATE BODY\.PEEK\[HEADER\.FIELDS \([A-Z -]+\)\]\)|UID FETCH [\d,]+ \(UID BODY\.PEEK\[\]<0\.\d+>\)|LOGOUT)$/;

// ── the made-up sheet ───────────────────────────────────────────────────────────
function loadRow({ id, driver = "", status = "Unassigned", email = REP_ADDRESS, pickup = sheetDay(1, "08:00"), dropoff = sheetDay(2, "17:00") }) {
	const r = HEADERS.map(() => "");
	r[COL["Contract ID"]] = `C-${id}`;
	r[COL["Load ID"]] = id;
	r[COL.Details] = "Dry van";
	r[COL.Driver] = driver;
	r[COL["Pickup Appointment"]] = pickup;
	r[COL["Pickup Address"]] = "100 Made-Up Rd, Springfield, IL 62701";
	r[COL["Drop-off Appointment"]] = dropoff;
	r[COL["Drop-off Address"]] = "200 Made-Up Ave, Riverton, WY 82501";
	r[COL["Job Status"]] = status;
	r[COL.Payment] = "$1,500.00";
	r[COL.Email] = email;
	return r;
}
function sheetRows() {
	return [
		HEADERS.slice(),
		loadRow({ id: L.happy }),
		loadRow({ id: L.hasDriver, driver: D.birch, status: "Dispatched" }),
		loadRow({ id: L.race }),
		loadRow({ id: L.other, email: "desk@other-broker.example.test" }),
		loadRow({ id: L.timeOff }),
		loadRow({ id: L.late }),
		loadRow({ id: L.notOpen, status: "Dispatched" }),
		loadRow({ id: L.second }),
	];
}
// The live view a cached read gives: header-keyed rows with their sheet row.
function viewOf(rows) {
	const headers = rows[0].slice();
	return { headers, data: rows.slice(1).map((r, i) => ({ _rowIndex: i + 2, ...Object.fromEntries(headers.map((h, j) => [h, r[j] == null ? "" : r[j]])) })) };
}

function seed(db) {
	const user = db.prepare("INSERT INTO users (id, username, password_hash, role, driver_name) VALUES (?, ?, 'x', ?, ?)");
	user.run(1, "made-up-admin", "Super Admin", "");
	user.run(2, "made-up-dispatcher", "Dispatcher", "");
	user.run(5, "made-up-investor", "Investor", "");
	user.run(10, "made-up-alder", "Driver", D.alder);
	user.run(11, "made-up-birch", "Driver", D.birch);
	user.run(12, "made-up-cedar", "Driver", D.cedar);
	const dir = db.prepare("INSERT INTO drivers_directory (id, driver_name, carrier_name, status, pay_daily) VALUES (?, ?, 'Made-Up Carrier', 'active', 250)");
	dir.run(1, D.alder);
	dir.run(2, D.birch);
	dir.run(3, D.cedar);
	const truck = db.prepare(`INSERT INTO trucks (id, unit_number, owner_id, status, in_service_date, created_at, assigned_driver)
		VALUES (?, ?, 0, 'Active', '2026-08-01', '2026-08-01 00:00:00', ?)`);
	truck.run(31, "QA-801", D.alder);
	truck.run(32, "QA-802", D.birch);
	const ta = db.prepare("INSERT INTO truck_assignments (truck_id, driver_name, start_date) VALUES (?, ?, '2026-08-01T12:00:00.000Z')");
	ta.run(31, D.alder);
	ta.run(32, D.birch);
}
const SA = { id: 1, role: "Super Admin", username: "made-up-admin", driverName: "" };
const DISPATCHER = { id: 2, role: "Dispatcher", username: "made-up-dispatcher", driverName: "" };
const INVESTOR = { id: 5, role: "Investor", username: "made-up-investor", driverName: "" };
const ALDER = { id: 10, role: "Driver", username: "made-up-alder", driverName: D.alder };
const BIRCH = { id: 11, role: "Driver", username: "made-up-birch", driverName: D.birch };

function setMode(db, mode, atMs) {
	db.prepare(`INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'made-up-admin')
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
		.run(LIB.SETTINGS_KEY, JSON.stringify({ mode }), new Date(atMs).toISOString());
}
function addNicknames(db, map = NICK) {
	const ins = db.prepare("INSERT INTO chr_plan_email_nicknames (nickname, driver_name, created_by, created_at) VALUES (?, ?, 'made-up-admin', ?)");
	for (const [nick, driver] of Object.entries(map)) ins.run(nick, driver, new Date(NOW - DAY).toISOString());
}
const records = (db) => db.prepare("SELECT message_key, mode, load_id, driver_name, subject, instruction, outcome, reason, detail, noticed_at FROM chr_plan_emails ORDER BY id").all();
const brief = (db) => records(db).map((r) => `${r.load_id || "-"}:${r.outcome}:${r.reason || "-"}`);

// ── §3's world: the lib with fakes ──────────────────────────────────────────────
function jobWorld({ mode = "preview", modeAt = NOW - 2 * HOUR, messages = [], rows = sheetRows(), assignAnswer = null, nicknames = NICK, timeOff = null, mailbox = { user: USER, pass: PASS }, replica = false, deny = DENY, clock = null } = {}) {
	const db = schemaDb();
	seed(db);
	const gmail = fakeGmail({ messages: inbox(messages) });
	const w = { db, gmail, assigns: [], audits: [], notices: [], changes: 0, view: viewOf(rows), clockMs: clock || NOW };
	w.job = LIB.create({
		db,
		replica,
		mailbox: () => mailbox,
		denyList: deny,
		denyExact: ["", ""],
		getJobTrackingCached: async () => w.view,
		liveJobTrackingView: (jt) => ({ ...jt, data: jt.data.map((r) => ({ ...r })) }),
		normalizeDriverName: (s) => String(s || "").trim().replace(/\s+/g, " ").toLowerCase(),
		assign: async (body) => {
			w.assigns.push(body);
			if (typeof assignAnswer === "function") return assignAnswer(body);
			return assignAnswer || { status: 200, body: { success: true } };
		},
		timeOffConflict: timeOff || (() => null),
		notify: (n) => w.notices.push(n),
		onChange: () => { w.changes++; },
		logAudit: (req, action, entity, entityId, details) => w.audits.push({ actor: req.session.user.username, role: req.session.user.role, action, entity, entityId, details }),
		log: quiet,
		now: () => w.clockMs,
		readInbox: (opts) => LIB.readInbox({ ...opts, connect: gmail.connect }),
	});
	if (mode !== "off") setMode(db, mode, modeAt);
	addNicknames(db, nicknames);
	return w;
}

// ── §2's context for the rules alone ────────────────────────────────────────────
function rulesCtx({ mode = "preview", rows = sheetRows(), earlier = () => false, timeOff = () => null, accounts = [D.alder, D.birch, D.cedar] } = {}) {
	const view = viewOf(rows);
	return {
		mode,
		nicknames: new Map(Object.entries(NICK)),
		redactor: chrEvents.createRedactor({ denyList: DENY }),
		driverHasAccount: (n) => accounts.includes(n),
		view: () => view,
		earlierPlan: earlier,
		timeOffConflict: timeOff,
	};
}
function judgeRaw(raw, ctx) {
	const head = raw.slice(0, raw.indexOf("\r\n\r\n") + 4);
	return LIB.judge(LIB.headerFields(head), LIB.bodyText(Buffer.from(raw, "utf8")), ctx);
}
const verdict = (j) => `${j.outcome}:${j.reason || "-"}`;

// ── §6's source checks: the lib's text with every comment blanked ───────────────
// Each answers what it found (nothing when clean), so §6 runs it on the lib as written and on
// sabotaged copies of it.
function codeOf(src) {
	let out = "";
	let at = 0;
	for (const [a, b] of scanSource(src).comments) {
		out += src.slice(at, a) + src.slice(a, b).replace(/[^\n]/g, " ");
		at = b;
	}
	return out + src.slice(at);
}
// (a) Credentials and settings reach the lib only through create()'s deps.
const LIB_REQUIRES = ["crypto", "tls", "./broker-contact", "./chr-events", "./driver-instructions", "./driver-instructions-runtime", "./ratecon-reconcile", "./mime-read"];
function settingsReads(src) {
	const code = codeOf(src);
	const named = [...code.matchAll(/\brequire\(\s*"([^"\n]{1,80})"\s*\)/g)].map((m) => m[1]);
	return [
		...(/\bprocess\b/.test(code) ? ["process"] : []),
		...((code.match(/\brequire\s*\(/g) || []).length === named.length ? [] : ["a require of a computed name"]),
		...named.filter((n) => !LIB_REQUIRES.includes(n)).map((n) => `require("${n}")`),
		...(/\bimport\s*\(/.test(code) ? ["import()"] : []),
	];
}
// (b) Nothing that sends.
const SENDERS = [
	["a mail client", /\bnodemailer\b|\bcreateTransport\b|\bsendMail\b|\bsendEmail\b/i],
	["SMTP", /\bsmtp\b/i],
	["an SMTP verb", /\b(?:HELO|EHLO|MAIL FROM|RCPT TO)\b|\bDATA\\r\\n/],
	["a draft", /draft/i],
	["a webhook", /webhook/i],
	["n8n", /\bn8n\b/i],
	["fetch()", /\bfetch\s*\(/],
	["an HTTP client", /\brequire\(\s*["'](?:node:)?(?:https?|http2|net|undici|axios|node-fetch|got|googleapis)["']\s*\)|\bhttps?\s*\.\s*(?:request|get)\s*\(/],
];
function senders(src) {
	const code = codeOf(src);
	return SENDERS.filter(([, re]) => re.test(code)).map(([what]) => what);
}
// (c) The inbox session as written: send()'s one tagged write and the LOGOUT are the only socket
// writes, and send() is handed LOGIN, EXAMINE, UID SEARCH and UID FETCH of BODY.PEEK items only.
const IMAP_WRITES = ['"aZ LOGOUT\\r\\n"', "`${t} ${command}\\r\\n`"];
const IMAP_COMMANDS = ["LOGIN", "EXAMINE", "UID SEARCH", "UID FETCH", "UID FETCH"];
function imapWrites(src) {
	const code = codeOf(src);
	const found = [];
	const writes = [...code.matchAll(/\.write\(\s*("(?:\\.|[^"\\\n]){0,200}"|`(?:\\.|[^`\\]){0,200}`)\s*\)/g)].map((m) => m[1]);
	if (writes.length !== (code.match(/\.write\s*\(/g) || []).length) found.push("a socket write of a computed text");
	if (JSON.stringify(writes) !== JSON.stringify(IMAP_WRITES)) found.push(`socket writes ${JSON.stringify(writes)}`);
	if (/\.end\(\s*[^)\s]/.test(code)) found.push("a socket end() that writes");
	const commands = [];
	for (const m of code.matchAll(/(?<![\w$.])send\s*\(/g)) {
		const rest = code.slice(m.index, m.index + 400);
		if (/^send\s*\(\s*[\w$]{0,30}\s*\)\s*\{/.test(rest)) continue; // a method named send (runHandler()'s response), not a call
		const t = /^send\(`((?:\\.|\$\{[^}\n]{0,120}\}|[^`\\$]|\$(?!\{)){0,300})`\)/.exec(rest);
		if (t) commands.push(t[1]);
		else found.push("a send() of a computed command");
	}
	const heads = commands.map((c) => (/^(?:UID )?[A-Z]+/.exec(c) || [""])[0]);
	if (JSON.stringify(heads) !== JSON.stringify(IMAP_COMMANDS)) found.push(`commands ${JSON.stringify(heads)}`);
	for (const text of [...commands, ...writes]) {
		const verb = /\b(?:SELECT|STORE|COPY|MOVE|EXPUNGE|APPEND)\b/.exec(text);
		if (verb) found.push(`the ${verb[0]} command`);
	}
	const headerItems = (/\bconst HEADER_ITEMS = (["`])([^"`\n]{1,400})\1;/.exec(code) || [])[2] || "";
	for (const c of commands.filter((x) => x.startsWith("UID FETCH "))) {
		const items = c.split("${HEADER_ITEMS}").join(headerItems);
		if (!items.includes("BODY.PEEK[") || /\bBODY\[|\bRFC822\b(?!\.(?:SIZE|HEADER)\b)/.test(items)) found.push(`a fetch without BODY.PEEK: ${items.slice(0, 80)}`);
	}
	if (/\bBODY\[/.test(code)) found.push("a plain BODY[] fetch");
	return found;
}

// ── §4/§5's world: server.js's wiring block, as written ─────────────────────────
const BLOCK_START = "// <plan-email-assign-wiring>";
const BLOCK_END = "// </plan-email-assign-wiring>";
const DISPATCH_HEAD = 'app.post("/api/dispatch", requireRole("Super Admin", "Dispatcher"), async (req, res) => {';
const PROVIDED = ["db", "require", "console", "process", "__dirname", "Date", "app", "notifyChange", "getJobTrackingCached", "getSheets",
	"SPREADSHEET_ID", "io", "sendEmail", "fs", "DATA_DIR", "fetch", "REPLICA", "driverInstructions", "autoInvoice", "invoiceEvidence", "factoringRoutes",
	"appendGmailDraft", "findDraftByMessageId", "startsJob"];
const ROOTS = ["normalizeDriverName", "liveJobTrackingView", "DRIVER_AVAILABILITY_ENABLED", "appTodayKey", "driverAvailabilityByName",
	"jobTrackingMonthCols", "sheetDayKey", "driverAvailability", "loadBelongsToDriver", "sentIfLoadOwnershipUnverified", "insertDispatchNotification",
	"CHR_NOTICE_TYPE", "chrConnection", "logAudit", "requireRole", "refuseCrossOrigin", "_jtInflight"].filter((n) => n !== "_jtInflight" || SRC.includes("\nlet _jtInflight ="));
let LIFTED = null;
function lifted() {
	if (!LIFTED) LIFTED = closure(SRC, { roots: ROOTS, routes: [DISPATCH_HEAD], provided: PROVIDED, denied: ["server", "transporter", "getDrive", "KEY_FILE", "auth", "sheetsClient"] });
	return LIFTED;
}
const servers = new Set();
async function wiredWorld({ mode = "off", modeAt = NOW - 2 * HOUR, messages = [], rows = sheetRows(), r11 = false, sheetFails = false } = {}) {
	const at = SRC.indexOf(BLOCK_START);
	if (at === -1 || SRC.indexOf(BLOCK_END) === -1) throw new Error("server.js has no <plan-email-assign-wiring> block");
	const block = SRC.slice(at, SRC.indexOf(BLOCK_END) + BLOCK_END.length);
	const db = schemaDb();
	seed(db);
	const sheet = fakeSheet(rows);
	const gmail = fakeGmail({ messages: inbox(messages) });
	const w = { db, sheet, gmail, emits: [], changes: [], stale: null, sheetFails };
	const clock = { ms: NOW };
	class FixedDate extends Date {
		constructor(...args) { super(...(args.length ? args : [clock.ms])); }
		static now() { return clock.ms; }
	}
	const app = express();
	app.use(express.json());
	app.use((req, res, next) => {
		const u = req.headers["x-test-user"];
		req.session = u ? { user: JSON.parse(u) } : {};
		next();
	});
	// The block runs as written; its lib gets the fake Gmail at the socket, and nothing else changes.
	const realLib = require(path.join(ROOT, "lib", "plan-email-assign.js"));
	const libWithFakeGmail = { ...realLib, create: (deps) => realLib.create({ ...deps, readInbox: (opts) => realLib.readInbox({ ...opts, connect: gmail.connect }) }) };
	const req = (m) => (m === "./lib/plan-email-assign" ? libWithFakeGmail : serverRequire(m));
	const deps = {
		db,
		require: req,
		console: quiet,
		process: { env: { GMAIL_USER: USER, GMAIL_APP_PASSWORD: PASS, CARRIER_ACCOUNT_NUMBERS_DENY_SECRET: DENY, ...(r11 ? { DRIVER_AVAILABILITY_ENABLED: "true" } : {}) }, argv: [], cwd: () => ROOT, pid: 4242, on() {}, nextTick: process.nextTick, hrtime: process.hrtime, memoryUsage: process.memoryUsage },
		__dirname: ROOT,
		Date: FixedDate,
		app,
		notifyChange: (d) => w.changes.push(d),
		getJobTrackingCached: async () => {
			if (w.sheetFails) throw new Error("made-up sheet outage");
			return w.stale || viewOf(sheet.tabs["Job Tracking"]);
		},
		getSheets: async () => sheet.api,
		SPREADSHEET_ID: "made-up-plan-email-sheet",
		io: {
			to: (room) => ({
				emit: (event, payload) => { w.emits.push({ room, event, payload }); },
				except: () => ({ emit: (event, payload) => { w.emits.push({ room, event, payload, except: true }); } }),
			}),
			emit() {},
		},
		sendEmail: async () => { throw new Error("no mail in this test"); },
		fs,
		DATA_DIR: path.join(os.tmpdir(), "plan-email-assign-no-uploads"),
		fetch: () => { throw new Error("no network in this test"); },
		REPLICA: null,
		driverInstructions: { annotateDashboardRows() {}, annotateDriverLoads() {}, afterDropzone() { return null; } },
		autoInvoice: { mode: "off", annotateCompletedRows: ({ rows: r }) => r },
		invoiceEvidence: { annotateCompletedRows: ({ rows: r }) => r, exportColumns: () => null },
		factoringRoutes: { annotateDashboard() {} },
		appendGmailDraft: async () => { throw new Error("no drafts in this test"); },
		findDraftByMessageId: async () => { throw new Error("no drafts in this test"); },
		startsJob: () => false,
	};
	const body = ['"use strict";', lifted().text, block, "return { planEmailAssign, planEmailAssignLib, dispatchAssign };"].join("\n");
	Object.assign(w, new Function(...Object.keys(deps), body)(...Object.values(deps)));
	if (mode !== "off") setMode(db, mode, modeAt);
	const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
	servers.add(server);
	w.base = `http://127.0.0.1:${server.address().port}`;
	w.cell = (rowIndex, col) => (sheet.tabs["Job Tracking"][rowIndex - 1] || [])[COL[col]] || "";
	w.audits = (action) => db.prepare("SELECT username, role, action, entity, entity_id, details FROM audit_trail WHERE action = ? ORDER BY id").all(action);
	return w;
}
async function httpCall(w, method, url, { user = null, headers = {}, body, raw, csrf = true } = {}) {
	const h = { ...headers };
	if (user) h["x-test-user"] = JSON.stringify(user);
	if (body !== undefined || raw !== undefined) h["content-type"] = "application/json";
	if (csrf && method !== "GET" && !Object.keys(h).some((k) => k.toLowerCase() === "x-requested-with")) h["X-Requested-With"] = "XMLHttpRequest";
	const resp = await fetch(`${w.base}${url}`, { method, headers: h, body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body) });
	const text = await resp.text();
	let json = null;
	try { json = JSON.parse(text); } catch { json = null; }
	return { status: resp.status, json };
}
const rowOf = (id) => sheetRows().findIndex((r) => r[COL["Load ID"]] === id) + 1;

// ═════════════════════════════════════════════════════════════════════════════
(async () => {
	await section("§1 the inbox reader", async () => {
		const planRaw = rawEmail({ subject: "ALDY", body: `${plan(L.happy)}\n\nThanks,\nMade-Up Rep` });
		const html = rawEmail({ subject: "BIRCHY", body: "", html: "<p>x</p>" });
		const other = rawEmail({ from: "Someone <someone@other.example.test>", subject: "Hello", body: "Hi" });
		const g = fakeGmail({ messages: inbox([{ raw: planRaw, ms: NOW - 20 * MIN }, { raw: html, ms: NOW - 10 * MIN }, { raw: other, ms: NOW - 5 * MIN }]) });
		const wanted = [];
		const out = await LIB.readInbox({ user: USER, pass: PASS, sinceDate: LIB.imapDate(NOW - 2 * DAY), fromDomain: "chrobinson.com", connect: g.connect, wantBody: (m) => { wanted.push(m.uid); return m.uid === 101; } });
		eq(g.commands.filter((c) => !READ_ONLY.test(c)), [], "§1 every command is a read-only one: LOGIN, EXAMINE, UID SEARCH, UID FETCH of BODY.PEEK, LOGOUT");
		ok(g.commands.every((c) => !/\b(?:SELECT|STORE|COPY|MOVE|EXPUNGE|APPEND|DELETE|CREATE|RENAME)\b/i.test(c)), "§1 ...never SELECT, STORE, COPY, MOVE, EXPUNGE, APPEND or a mailbox change");
		ok(g.commands.filter((c) => /FETCH/.test(c)).every((c) => /BODY\.PEEK\[/.test(c) && !/BODY\[/.test(c)), "§1 ...every FETCH reads with BODY.PEEK, so no read mark is set");
		eq(g.commands[1], 'EXAMINE "INBOX"', "§1 ...the inbox, opened read-only with EXAMINE");
		eq(out.messages.map((m) => m.uid), [101, 102], "§1 the search asks Gmail for C.H. Robinson's mail only (FROM \"chrobinson.com\")");
		eq(wanted, [101, 102], "§1 wantBody is asked about each message, after its headers are read");
		eq([out.uidValidity, out.messages[0].header.fromAddress, out.messages[0].header.subject, Boolean(out.messages[0].header.messageId)], ["7", REP_ADDRESS, "ALDY", true], "§1 the header fields: From's address, the subject, the Message-ID");
		ok(Math.abs(out.messages[0].internalMs - (NOW - 20 * MIN)) < 1000, "§1 INTERNALDATE is read as the instant Gmail received it");
		ok(Buffer.isBuffer(out.messages[0].raw) && out.messages[1].raw === null, "§1 only the bodies asked for are fetched");
		eq(LIB.bodyText(out.messages[0].raw).split("\n")[0], plan(L.happy), "§1 the body's text, quoted-printable decoded");

		const refused = fakeGmail({ messages: [], password: "another-made-up-password" });
		let err = null;
		try { await LIB.readInbox({ user: USER, pass: PASS, sinceDate: LIB.imapDate(NOW), fromDomain: "chrobinson.com", connect: refused.connect }); } catch (e) { err = e; }
		eq([err && err.stage, err && err.answered], ["login", true], "§1 a refused login rejects at stage login, answered");
		eq(refused.commands, ["LOGIN <hidden>", "LOGOUT"], "§1 ...and nothing past it is sent");
		let bad = null;
		try { await LIB.readInbox({ user: USER, pass: PASS, sinceDate: "2026-12-10", fromDomain: "chrobinson.com", connect: refused.connect }); } catch (e) { bad = e; }
		eq(bad && bad.stage, "terms", "§1 a date in another shape is refused before any connection");
		eq([LIB.internalDateMs("10-Dec-2026 14:05:33 -0600"), LIB.internalDateMs("not a date")].map((v) => (Number.isNaN(v) ? "NaN" : new Date(v).toISOString())), ["2026-12-10T20:05:33.000Z", "NaN"], "§1 INTERNALDATE with its offset; anything else is no time");
		// A server that never answers: the read times out and its socket is destroyed, not only ended.
		const silent = { destroyed: false, ended: false, wrote: [] };
		const silentConnect = () => {
			const s = new EventEmitter();
			s.write = (chunk) => { silent.wrote.push(String(chunk)); return true; };
			s.end = () => { silent.ended = true; };
			s.destroy = () => { silent.destroyed = true; };
			return s;
		};
		let timedOut = null;
		try { await LIB.readInbox({ user: USER, pass: PASS, sinceDate: LIB.imapDate(NOW), fromDomain: "chrobinson.com", connect: silentConnect, timeoutMs: 50 }); } catch (e) { timedOut = e; }
		eq([timedOut && timedOut.stage, timedOut && timedOut.timeout, silent.destroyed, silent.ended, silent.wrote], ["greeting", true, true, false, []],
			"§1 a server that stops answering: the read times out at its stage and the socket is destroyed at once, with no LOGOUT");
	});

	await section("§2 the rules", async () => {
		const ctx = rulesCtx();
		const happy = judgeRaw(rawEmail({ subject: "ALDY", body: `${plan(L.happy)}\n\nThanks,\nMade-Up Rep\nhttps://www.example.test/track?id=1` }), ctx);
		eq([verdict(happy), happy.loadNumber, happy.driver, happy.line], ["would_assign:-", L.happy, D.alder, plan(L.happy)], "§2 the happy path: the nickname's driver, the load and the first line (a link's \"?\" is no question)");
		eq(happy.target, { rowIndex: rowOf(L.happy), loadId: L.happy, origin: "100 Made-Up Rd, Springfield, IL 62701", destination: "200 Made-Up Ave, Riverton, WY 82501" }, "§2 ...the row to assign, with its route for the driver's notice");
		eq(verdict(judgeRaw(rawEmail({ subject: "ALDY", body: plan(L.happy) }), rulesCtx({ mode: "on" }))), "assign:-", "§2 ...in On the same email is assigned");
		eq(verdict(judgeRaw(rawEmail({ subject: "  aldy ", body: plan(L.happy) }), ctx)), "would_assign:-", "§2 the subject trimmed and any case");
		eq(verdict(judgeRaw(rawEmail({ subject: "ALDY", body: `${L.happy} WILL BE PRELOADED IN SPRINGFIELD, IL TODAY AND DELIVER TOMORROW` }), ctx)), "would_assign:-", "§2 \"<n> WILL BE PRELOADED ...\": a space after the load number");
		const htmlOnly = rawEmail({ subject: "ALDY", body: "", html: `<html><head><style>p { margin: 0; } .x { color: red }</style></head><body><p>${plan(L.happy)}</p><p>Thanks</p></body></html>` });
		eq(verdict(judgeRaw(htmlOnly, ctx)), "would_assign:-", "§2 an HTML-only email: its text, the style block left out");
		const quoted = rawEmail({ subject: "ALDY", body: `${plan(L.happy)}\n\nFrom: Made-Up Rep\nSent: yesterday\n900199999-OLD PLAN, cancelled?` });
		eq(verdict(judgeRaw(quoted, ctx)), "skipped:quoted_text", "§2 a plan (not a reply) that holds quoted history is left to a person");
		for (const [marker, mark] of [["From:", "From: Made-Up Rep"], ["Sent:", "Sent: Thursday"], [">", "> an earlier line"], ["Original Message", "-----Original Message-----"], ["underscores", "________________________________"]]) {
			const hidden = rawEmail({ subject: "ALDY", body: `${plan(L.happy)}\n\nThanks\n${mark}\n${L.other}-OLD PLAN, CANCEL?` });
			eq(verdict(judgeRaw(hidden, ctx)), "skipped:quoted_text", `§2 ...a "${marker}" line with "${L.other}-OLD PLAN, CANCEL?" below it is never assigned`);
		}
		const tail = rawEmail({ subject: "ALDY", body: `${plan(L.happy)}\n\nThanks\n\n${L.other}-OLD PLAN, CANCEL?` });
		eq(verdict(judgeRaw(tail, ctx)), "skipped:other_load_number", "§2 ...and a plan is read whole: a load number further down is seen");
		const headerTag = rawEmail({ subject: "ALDY", body: "", html: `<html><body><p>${plan(L.happy)}</p><header>Update</header><p>Shipper may cancel.</p></body></html>` });
		eq(verdict(judgeRaw(headerTag, ctx)), "skipped:cancel_or_revision", "§2 an HTML <header> is no <head>: the text after it is read");
		const replyQuoted = rawEmail({ subject: "RE: ALDY", body: `${plan(L.late)}\n\nFrom: Made-Up Rep\nSent: yesterday\n${plan(L.happy)}`, inReplyTo: "<earlier.made-up@mail.example.test>" });
		eq(verdict(judgeRaw(replyQuoted, ctx)), "next_load_reply:next_load_reply", "§2 a reply is read up to its quoted history (listed, never assigned)");

		const cases = [
			["not from C.H. Robinson", rawEmail({ from: "Desk <desk@other-broker.example.test>", subject: "ALDY", body: plan(L.happy) }), "ignored:not_chr_sender"],
			["a C.H. Robinson address only in the display name", rawEmail({ from: '"made.up.rep@chrobinson.com" <desk@other-broker.example.test>', subject: "ALDY", body: plan(L.happy) }), "ignored:not_chr_sender"],
			["an automatic request: Tracking Needed", rawEmail({ subject: `C.H. Robinson - Tracking Needed for ${L.happy}`, body: plan(L.happy) }), "ignored:automatic_request"],
			["an automatic request: Departure Time Request", rawEmail({ subject: "Departure Time Request", body: plan(L.happy) }), "ignored:automatic_request"],
			["an automatic request: Need Driver Information", rawEmail({ subject: `Need Driver Information for ${L.happy}`, body: "x" }), "ignored:automatic_request"],
			["an automatic request: Arrival Update Request", rawEmail({ subject: "Arrival Update Request", body: "x" }), "ignored:automatic_request"],
			["another C.H. Robinson email", rawEmail({ subject: "Weekly update", body: "Hello team" }), "ignored:not_plan"],
			["Gmail's own check says DMARC failed", rawEmail({ subject: "ALDY", body: plan(L.happy), auths: [AUTH_FAIL] }), "skipped:sender_unverified"],
			["no Authentication-Results", rawEmail({ subject: "ALDY", body: plan(L.happy), auths: [] }), "skipped:sender_unverified"],
			["a pass only in a lower, forged header", rawEmail({ subject: "ALDY", body: plan(L.happy), auths: [AUTH_FAIL, AUTH_PASS] }), "skipped:sender_unverified"],
			["a pass from another server's header", rawEmail({ subject: "ALDY", body: plan(L.happy), auths: [AUTH_PASS.replace("mx.google.com", "mx.made-up.example.test")] }), "skipped:sender_unverified"],
			["a pass for another domain", rawEmail({ subject: "ALDY", body: plan(L.happy), auths: ["mx.google.com; dkim=pass header.i=@made-up.example.test; dmarc=pass header.from=made-up.example.test"] }), "skipped:sender_unverified"],
			["DKIM and SPF pass, DMARC none", rawEmail({ subject: "ALDY", body: plan(L.happy), auths: ["mx.google.com; dkim=pass header.i=@chrobinson.com header.s=madeup; spf=pass smtp.mailfrom=made.up.rep@chrobinson.com; dmarc=none header.from=chrobinson.com"] }), "skipped:sender_unverified"],
			["DKIM pass, DMARC temperror", rawEmail({ subject: "ALDY", body: plan(L.happy), auths: ["mx.google.com; dkim=pass header.i=@chrobinson.com; dmarc=temperror header.from=chrobinson.com"] }), "skipped:sender_unverified"],
			["DMARC pass for another C.H. Robinson domain than the From's", rawEmail({ subject: "ALDY", body: plan(L.happy), auths: ["mx.google.com; dmarc=pass (p=REJECT) header.from=mail.chrobinson.com"] }), "skipped:sender_unverified"],
			["an address inside a quoted display name, after the real one", rawEmail({ from: '<desk@other-broker.example.test> "<made.up.rep@chrobinson.com>"', subject: "ALDY", body: plan(L.happy) }), "ignored:not_chr_sender"],
			["an address inside a comment", rawEmail({ from: "desk@other-broker.example.test (made.up.rep@chrobinson.com)", subject: "ALDY", body: plan(L.happy) }), "ignored:not_chr_sender"],
			["two From addresses", rawEmail({ from: `${REP}, Desk <desk@other-broker.example.test>`, subject: "ALDY", body: plan(L.happy) }), "ignored:not_chr_sender"],
			["an unterminated quoted display name", rawEmail({ from: '"Made-Up Rep <made.up.rep@chrobinson.com>', subject: "ALDY", body: plan(L.happy) }), "ignored:not_chr_sender"],
			["a quoted display name holding a comma", rawEmail({ from: '"Rep, Made-Up" <made.up.rep@chrobinson.com>', subject: "ALDY", body: plan(L.happy) }), "would_assign:-"],
			["an address with a comment", rawEmail({ from: "made.up.rep@chrobinson.com (Made-Up Rep)", subject: "ALDY", body: plan(L.happy) }), "would_assign:-"],
			["the carrier's protected number in the first line", rawEmail({ subject: "ALDY", body: plan(L.happy, `LIVE LOAD, REF ${DENY}`) }), "skipped:protected_number"],
			["a reply (RE:) that cancels and gives another load", rawEmail({ subject: "RE: ALDY", body: `${L.happy} PLEASE CANCEL THIS LOAD AND PICK UP THE LOAD BELOW. ${L.late}-LOADED ON TRAILER 5521` }), "skipped:thread_reply"],
			["a reply asking a question", rawEmail({ subject: "RE: ALDY", body: `${L.happy} What is ETA to pick up in Springfield?` }), "skipped:thread_reply"],
			["a forward (FW:)", rawEmail({ subject: "FW: ALDY", body: plan(L.happy) }), "next_load_reply:next_load_reply"],
			["a clean next-load plan in the thread (In-Reply-To only)", rawEmail({ subject: "ALDY", body: plan(L.late), inReplyTo: "<earlier.made-up@mail.example.test>" }), "next_load_reply:next_load_reply"],
			["a reply with References only", rawEmail({ subject: "ALDY", body: plan(L.late), references: "<earlier.made-up@mail.example.test>" }), "next_load_reply:next_load_reply"],
			["a subject that only contains a nickname", rawEmail({ subject: "ALDY NEW PLAN", body: plan(L.happy) }), "skipped:unknown_nickname"],
			["a nickname that isn't listed", rawEmail({ subject: "ZEBULON", body: plan(L.happy) }), "skipped:unknown_nickname"],
			["a body that doesn't start with the load number", rawEmail({ subject: "ALDY", body: `Hi team,\n${plan(L.happy)}` }), "skipped:first_line_shape"],
			["an 8-digit number first", rawEmail({ subject: "ALDY", body: "90010000-LIVE LOAD IN SPRINGFIELD" }), "skipped:first_line_shape"],
			["the load number with no instruction", rawEmail({ subject: "ALDY", body: `${L.happy}\nLIVE LOAD IN SPRINGFIELD` }), "skipped:first_line_shape"],
			["a second load number in the body", rawEmail({ subject: "ALDY", body: `${plan(L.happy)}\nThen ${L.late} after it.` }), "skipped:other_load_number"],
			["CANCEL in the body", rawEmail({ subject: "ALDY", body: `${plan(L.happy)}\nShipper may cancel.` }), "skipped:cancel_or_revision"],
			["NEW PLAN in the body", rawEmail({ subject: "ALDY", body: `${plan(L.happy)}\nnew  plan to follow` }), "skipped:cancel_or_revision"],
			["REVISED in the body", rawEmail({ subject: "ALDY", body: `${plan(L.happy)}\nRevised times.` }), "skipped:cancel_or_revision"],
			["a question in the body", rawEmail({ subject: "ALDY", body: `${plan(L.happy)}\nCan he make it?` }), "skipped:question"],
			["a phone in the first line", rawEmail({ subject: "ALDY", body: plan(L.happy, "LIVE LOAD, CALL 612-555-0100 AT GATE") }), "skipped:line_not_allowed"],
			["an amount in the first line", rawEmail({ subject: "ALDY", body: plan(L.happy, "LIVE LOAD, $200 LUMPER") }), "skipped:line_not_allowed"],
			["an email address in the first line", rawEmail({ subject: "ALDY", body: plan(L.happy, "LIVE LOAD, SEND POD TO desk@other.example.test") }), "skipped:line_not_allowed"],
			["a phone as 3 and 7 digits", rawEmail({ subject: "ALDY", body: plan(L.happy, "LIVE LOAD, CALL 612 5550100 AT GATE") }), "skipped:line_not_allowed"],
			["a 7-digit phone", rawEmail({ subject: "ALDY", body: plan(L.happy, "LIVE LOAD, GATE 555-0100") }), "skipped:line_not_allowed"],
			["an email spelled out", rawEmail({ subject: "ALDY", body: plan(L.happy, "LIVE LOAD, POD TO DESK AT EXAMPLE DOT COM") }), "skipped:line_not_allowed"],
			["a number with a country code", rawEmail({ subject: "ALDY", body: plan(L.happy, "LIVE LOAD, DRIVER CALL +52 55 1234 5678") }), "skipped:line_not_allowed"],
			["a bare domain", rawEmail({ subject: "ALDY", body: plan(L.happy, "LIVE LOAD, GATE CODE ON DOCKS.EXAMPLE.COM") }), "skipped:line_not_allowed"],
			["an amount in slang", rawEmail({ subject: "ALDY", body: plan(L.happy, "LIVE LOAD, LUMPER 200 BUCKS") }), "skipped:line_not_allowed"],
			["redirect wording", rawEmail({ subject: "ALDY", body: plan(L.happy, "LIVE LOAD, RE-ROUTE TO DOCK 4 TOMORROW") }), "skipped:line_not_allowed"],
			["a time range, a ZIP and a door number (all shown)", rawEmail({ subject: "ALDY", body: plan(L.happy, "LIVE LOAD 0800-1500 DOOR 12, RIVERTON, WY 82501") }), "would_assign:-"],
			["a nickname whose driver has no Driver account", rawEmail({ subject: "GHOST", body: plan(L.happy) }), "skipped:driver_no_account"],
			["a load that isn't on Job Tracking", rawEmail({ subject: "ALDY", body: plan("900199990") }), "skipped:load_not_found"],
			["another broker's load", rawEmail({ subject: "ALDY", body: plan(L.other) }), "skipped:not_chr_load"],
			["a load that already has a driver", rawEmail({ subject: "ALDY", body: plan(L.hasDriver) }), "skipped:load_has_driver"],
			["a load past Unassigned with no driver", rawEmail({ subject: "ALDY", body: plan(L.notOpen) }), "skipped:load_not_open"],
		];
		for (const [what, raw, want] of cases) eq(verdict(judgeRaw(raw, ctx)), want, `§2 ${what}: ${want}`);
		const withheld = judgeRaw(rawEmail({ subject: "ALDY", body: plan(L.happy, `LIVE LOAD, REF ${DENY}`) }), ctx);
		eq([withheld.withheld, withheld.line, withheld.loadNumber], [true, "", ""], "§2 ...a protected number keeps no line and no load number");
		const next = judgeRaw(rawEmail({ subject: "RE: BIRCHY", body: plan(L.late) }), ctx);
		eq([verdict(next), next.driver, next.loadNumber, next.line], ["next_load_reply:next_load_reply", D.birch, L.late, plan(L.late)], "§2 a next-load reply is listed with its driver, load and line, and never assigned");
		eq(verdict(judgeRaw(rawEmail({ subject: "ALDY", body: plan(L.second) }), rulesCtx({ earlier: (n) => n === L.second }))), "skipped:second_plan", "§2 a second plan for a load a plan already took: second_plan");
		eq(verdict(judgeRaw(rawEmail({ subject: "BIRCHY", body: plan(L.timeOff) }), rulesCtx({ timeOff: ({ driver }) => (driver === D.birch ? { from: dayKey(0), to: dayKey(3) } : null) }))), "skipped:time_off", "§2 the driver's approved time off on the load's dates: time_off");
		eq(verdict(judgeRaw(rawEmail({ subject: "BIRCHY", body: plan(L.timeOff) }), rulesCtx({ timeOff: () => { throw new Error("made-up read failure"); } }))), "skipped:time_off_unchecked", "§2 time off that can't be read never reads as clear");
		eq([LIB.normalizeNickname(" de z "), LIB.nicknameError("DE Z"), LIB.nicknameError("A"), Boolean(LIB.nicknameError("D3Z")), Boolean(LIB.nicknameError("X".repeat(21)))], ["DE Z", "", "A nickname is letters, with spaces, dots, apostrophes or hyphens between them.", true, true], "§2 nicknames: upper case, one space; letters only, 2 to 20 characters");
	});

	await section("§3 the job", async () => {
		// Off: nothing is read.
		{
			const w = jobWorld({ mode: "off", messages: [rawEmail({ subject: "ALDY", body: plan(L.happy) })] });
			eq(await w.job.tick(), { skipped: "off" }, "§3 Off: the tick reads nothing");
			eq([w.gmail.sessions(), records(w.db).length], [0, 0], "§3 ...no connection, no record");
		}
		const mail = () => [
			rawEmail({ subject: "ALDY", body: `${plan(L.happy)}\n\nThanks`, messageId: "<happy.made-up@mail.example.test>" }),
			rawEmail({ subject: "ZEBULON", body: plan(L.late), messageId: "<unknown.made-up@mail.example.test>" }),
			rawEmail({ subject: "RE: BIRCHY", body: plan(L.late), inReplyTo: "<x.made-up@mail.example.test>", messageId: "<reply.made-up@mail.example.test>" }),
			rawEmail({ subject: "Arrival Update Request", body: "Please update", messageId: "<auto.made-up@mail.example.test>" }),
			rawEmail({ from: "Desk <desk@other-broker.example.test>", subject: "chrobinson.com rate", body: plan(L.happy), messageId: "<other.made-up@mail.example.test>" }),
		];
		// Preview: recorded, nothing changed.
		{
			const w = jobWorld({ mode: "preview", messages: mail() });
			await w.job.tick();
			eq(brief(w.db), [`${L.happy}:would_assign:-`, `${L.late}:skipped:unknown_nickname`, `${L.late}:next_load_reply:next_load_reply`, "-:ignored:automatic_request"],
				"§3 Preview: each C.H. Robinson email is recorded with what On would do or why it would leave it");
			eq([w.assigns.length, w.db.prepare("SELECT COUNT(*) AS n FROM chr_plan_email_notes").get().n, w.notices.length, w.audits.length], [0, 0, 0, 0],
				"§3 ...nothing is assigned, no note is kept, no notice and no audit row is written");
			eq(records(w.db).filter((r) => r.outcome === "ignored").map((r) => [r.subject, r.instruction]), [["", ""]], "§3 ...an email left alone keeps no subject and no text");
			eq(w.gmail.commands.filter((c) => !READ_ONLY.test(c)), [], "§3 ...and Gmail is only read");
		}
		// On: the happy path, then the same message again.
		{
			const w = jobWorld({ mode: "on", messages: mail() });
			await w.job.tick();
			eq(w.assigns, [{ rowIndex: rowOf(L.happy), loadId: L.happy, origin: "100 Made-Up Rd, Springfield, IL 62701", destination: "200 Made-Up Ave, Riverton, WY 82501", driver: D.alder }],
				"§3 On: one assign, through the dashboard's route, for the listed driver");
			eq(brief(w.db), [`${L.happy}:assigned:-`, `${L.late}:skipped:unknown_nickname`, `${L.late}:next_load_reply:next_load_reply`, "-:ignored:automatic_request"], "§3 ...recorded as assigned; the others as left to a person or alone");
			const happyKey = sha256("<happy.made-up@mail.example.test>");
			eq(w.db.prepare("SELECT load_key, load_id, driver_name, text, message_key FROM chr_plan_email_notes").all(), [{ load_key: L.happy, load_id: L.happy, driver_name: D.alder, text: plan(L.happy), message_key: happyKey }],
				"§3 ...the first line kept as the driver's note, naming its message by the Message-ID's SHA-256");
			eq(w.audits.map((a) => [a.actor, a.role, a.action, a.entityId, a.details.includes(`message sha256 ${happyKey}`)]), [
				["system: C.H. Robinson plan email", "system", "chr_plan_email_assign", L.happy, true],
				["system: C.H. Robinson plan email", "system", "chr_plan_email_note", L.happy, true],
			], "§3 ...the assign and the note audited as system changes naming the message's SHA-256");
			const kept = JSON.stringify([w.db.prepare("SELECT * FROM chr_plan_emails").all(), w.db.prepare("SELECT * FROM chr_plan_email_notes").all(), w.audits]);
			eq([kept.includes("mail.example.test"), records(w.db).every((r) => /^[0-9a-f]{64}$/.test(r.message_key))], [false, true], "§3 ...no Message-ID text in any record, note or audit row: each is keyed by its SHA-256");
			eq(w.notices.map((n) => [n.title, n.body]), [
				["C.H. Robinson plan email: not assigned", `Load ${L.late}: ${LIB.REASONS.unknown_nickname} See Data issues.`],
				["C.H. Robinson plan email: not assigned", `Load ${L.late} for ${D.birch}: ${LIB.REASONS.next_load_reply} See Data issues.`],
			], "§3 ...one Super Admin notice per email left to a person; none for the assigned one or the automatic request");
			eq(records(w.db).filter((r) => r.outcome !== "ignored" && r.outcome !== "assigned").every((r) => r.noticed_at !== ""), true, "§3 ...each noticed email marked noticed");
			const before = JSON.stringify([records(w.db), w.notices, w.audits]);
			await w.job.tick();
			eq([w.assigns.length, JSON.stringify([records(w.db), w.notices, w.audits]) === before], [1, true], "§3 the same message ids again: nothing assigned, recorded, noticed or audited");
		}
		// A Message-ID that holds the carrier's protected number: the email is handled and the number kept nowhere.
		{
			const w = jobWorld({ mode: "on", messages: [rawEmail({ subject: "CED", body: plan(L.late), messageId: `<${DENY}.made-up@mail.example.test>` })] });
			await w.job.tick();
			const kept = JSON.stringify([w.db.prepare("SELECT * FROM chr_plan_emails").all(), w.db.prepare("SELECT * FROM chr_plan_email_notes").all(), w.audits]);
			eq([brief(w.db), kept.includes(DENY)], [[`${L.late}:assigned:-`], false], "§3 a Message-ID holding a protected number: handled, and the number is in no record, note or audit row");
		}
		// Only mail since the switch-on, and within a day.
		{
			const w = jobWorld({ mode: "on", modeAt: NOW - HOUR, messages: [
				{ raw: rawEmail({ subject: "ALDY", body: plan(L.happy) }), ms: NOW - 3 * HOUR },
				{ raw: rawEmail({ subject: "CED", body: plan(L.late) }), ms: NOW - 30 * MIN },
			] });
			await w.job.tick();
			eq([brief(w.db), w.assigns.map((a) => a.loadId)], [[`${L.late}:assigned:-`], [L.late]], "§3 On acts only on mail that arrived after it was switched on");
			const old = jobWorld({ mode: "preview", messages: [{ raw: rawEmail({ subject: "ALDY", body: plan(L.happy) }), ms: NOW - 26 * HOUR }] });
			await old.job.tick();
			eq(records(old.db).length, 0, "§3 mail more than a day old is never acted on, in Preview either");
		}
		// Each answer of the assign route.
		{
			const answers = [
				[{ status: 409, body: { code: "DRIVER_OFF_DUTY" } }, "skipped:time_off:-"],
				[{ status: 409, body: { code: "LOAD_HAS_DRIVER" } }, "skipped:load_has_driver:-"],
				[{ status: 409, body: { code: "ROW_LOAD_MISMATCH" } }, "skipped:assign_refused:ROW_LOAD_MISMATCH"],
				[{ status: 500, body: { error: "made-up" } }, "failed:assign_failed:500"],
				[() => { throw new Error("made-up"); }, "failed:assign_failed:-"],
			];
			for (const [answer, want] of answers) {
				const w = jobWorld({ mode: "on", messages: [rawEmail({ subject: "ALDY", body: plan(L.happy) })], assignAnswer: answer });
				await w.job.tick();
				const r = records(w.db)[0];
				eq([`${r.outcome}:${r.reason}:${r.detail || "-"}`, w.db.prepare("SELECT COUNT(*) AS n FROM chr_plan_email_notes").get().n, w.audits.length, w.notices.length], [want, 0, 0, 1],
					`§3 the route answers ${typeof answer === "function" ? "with a throw" : `${answer.status} ${answer.body.code || ""}`}: ${want}, no note, no audit, one notice`);
			}
		}
		// Two plans for one load in one poll: the first is applied, the second never.
		{
			const w = jobWorld({ mode: "on", messages: [
				{ raw: rawEmail({ subject: "ALDY", body: plan(L.second) }), ms: NOW - 40 * MIN },
				{ raw: rawEmail({ subject: "CED", body: plan(L.second, "LIVE LOAD IN SPRINGFIELD BEFORE 1500") }), ms: NOW - 20 * MIN },
			] });
			await w.job.tick();
			eq([brief(w.db), w.assigns.length], [[`${L.second}:assigned:-`, `${L.second}:skipped:second_plan`], 1], "§3 a second plan for a load already assigned is never applied");
		}
		// The switch turned Off while a run is going: the rest of that run waits for a run in the new mode.
		{
			let w = null;
			w = jobWorld({ mode: "on", messages: [
				{ raw: rawEmail({ subject: "ALDY", body: plan(L.happy) }), ms: NOW - 40 * MIN },
				{ raw: rawEmail({ subject: "CED", body: plan(L.late) }), ms: NOW - 20 * MIN },
			], assignAnswer: () => { setMode(w.db, "off", NOW); return { status: 200, body: { success: true } }; } });
			await w.job.tick();
			eq([brief(w.db), w.assigns.length], [[`${L.happy}:assigned:-`], 1], "§3 the switch turned Off during a run: nothing more is read, recorded or assigned in it");
		}
		// One notice per email, at most five a poll, then one for the rest.
		{
			const many = Array.from({ length: 7 }, (_, i) => ({ raw: rawEmail({ subject: `ZED${"X".repeat(i)}`, body: plan(L.late) }), ms: NOW - (50 - i) * MIN }));
			const w = jobWorld({ mode: "on", messages: many });
			await w.job.tick();
			eq([w.notices.length, w.notices[5] && w.notices[5].body], [6, "2 more C.H. Robinson plan emails need a person. See Data issues."], "§3 seven emails for a person: five notices and one for the other two");
			eq(records(w.db).every((r) => r.noticed_at !== ""), true, "§3 ...and every one is marked noticed, so none is told again");
		}
		// A refused login pauses reading; no mailbox and a replica read nothing.
		{
			const w = jobWorld({ mode: "on", mailbox: { user: USER, pass: "another-made-up-password" }, messages: [rawEmail({ subject: "ALDY", body: plan(L.happy) })] });
			eq(await w.job.tick(), { failed: "login" }, "§3 a refused login: the poll fails at login");
			eq([await w.job.tick(), w.gmail.sessions()], [{ skipped: "paused" }, 1], "§3 ...and the next poll within the hour doesn't log in again");
			w.clockMs = NOW + 61 * MIN;
			await w.job.tick();
			eq(w.gmail.sessions(), 2, "§3 ...an hour later it tries again");
			const none = jobWorld({ mode: "on", mailbox: { user: USER, pass: "" } });
			eq([await none.job.tick(), none.gmail.sessions()], [{ skipped: "no_mailbox" }, 0], "§3 no mailbox password: nothing is read");
			const rep = jobWorld({ mode: "on", replica: true, messages: [rawEmail({ subject: "ALDY", body: plan(L.happy) })] });
			eq([await rep.job.tick(), rep.gmail.sessions(), rep.job.jobs()], [{ skipped: "replica" }, 0, { poll: false }], "§3 a replica: no poll timer, and a tick reads nothing even when On");
		}
	});

	await section("§4 end to end, as server.js wires it", async () => {
		const happyMail = () => rawEmail({ subject: "ALDY", body: `${plan(L.happy)}\n\nThanks`, messageId: "<e2e-happy.made-up@mail.example.test>" });
		// Preview: the sheet as it was.
		{
			const w = await wiredWorld({ mode: "preview", messages: [happyMail()] });
			addNicknames(w.db);
			const before = JSON.stringify(w.sheet.tabs);
			await w.planEmailAssign.tick();
			eq([brief(w.db), JSON.stringify(w.sheet.tabs) === before, w.sheet.log.writes.length], [[`${L.happy}:would_assign:-`], true, 0], "§4 Preview: recorded as would assign; the sheet is not written");
			eq([w.emits.filter((e) => /^driver:/.test(e.room)).length, w.db.prepare("SELECT COUNT(*) AS n FROM notifications").get().n, w.audits("dispatch_load").length], [0, 0, 0], "§4 ...no driver is told, no notification, no assign audit");
		}
		// On: the dashboard's assign, as the system account.
		{
			const w = await wiredWorld({ mode: "on", messages: [happyMail()] });
			addNicknames(w.db);
			await w.planEmailAssign.tick();
			const row = rowOf(L.happy);
			eq([w.cell(row, "Driver"), w.cell(row, "Job Status"), w.cell(row, "Truck"), w.cell(row, "Owner ID")], [D.alder, "Dispatched", "QA-801", "0"], "§4 On: the load's Driver, Job Status, Truck and Owner ID written by POST /api/dispatch");
			eq(w.emits.filter((e) => e.event === "load-assigned").map((e) => [e.room, e.payload.loadId]), [[`driver:${D.alder.toLowerCase()}`, L.happy]], "§4 ...the driver's app told (load-assigned, his room only)");
			eq(w.db.prepare("SELECT driver_name, type FROM notifications").all(), [{ driver_name: D.alder.toLowerCase(), type: "load-assigned" }], "§4 ...and his notification stored");
			eq(w.audits("dispatch_load").map((a) => [a.username, a.role, a.entity_id]), [["system: C.H. Robinson plan email", "system", L.happy]], "§4 ...the route's own audit row, under the system account");
			eq([w.audits("chr_plan_email_assign").length, w.audits("chr_plan_email_note").length], [1, 1], "§4 ...and the job's two, naming the message");
			eq(w.gmail.commands.filter((c) => !READ_ONLY.test(c)), [], "§4 ...Gmail only read");
			eq(brief(w.db), [`${L.happy}:assigned:-`], "§4 ...recorded as assigned");
		}
		// A driver set between the job's read and the route's read is never replaced.
		{
			const w = await wiredWorld({ mode: "on", messages: [rawEmail({ subject: "ALDY", body: plan(L.race) })] });
			addNicknames(w.db);
			w.stale = viewOf(w.sheet.tabs["Job Tracking"]);
			w.sheet.tabs["Job Tracking"][rowOf(L.race) - 1][COL.Driver] = D.cedar;
			await w.planEmailAssign.tick();
			eq([w.cell(rowOf(L.race), "Driver"), w.sheet.log.writes.length, brief(w.db)], [D.cedar, 0, [`${L.race}:skipped:load_has_driver`]], "§4 a driver set after the job's read: the route answers 409 LOAD_HAS_DRIVER on its own read, nothing is written");
			w.sheet.tabs["Job Tracking"][rowOf(L.race) - 1][COL.Driver] = "";
			w.sheet.tabs["Job Tracking"][rowOf(L.race) - 1][COL["Job Status"]] = "Delivered";
			const late = await w.planEmailAssignLib.runHandler(w.dispatchAssign, { body: { rowIndex: rowOf(L.race), loadId: L.race, driver: D.alder }, session: { user: { ...w.planEmailAssignLib.SYSTEM_ACTOR } }, [Symbol.for(LIB.DISPATCH_MARK)]: true });
			eq([late.status, late.body && late.body.code, w.sheet.log.writes.length], [409, "LOAD_HAS_DRIVER", 0], "§4 ...nor a load past Unassigned on that read");
		}
		// A request without the system mark is the dashboard's, unchanged.
		{
			const w = await wiredWorld({ mode: "off" });
			const r = await httpCall(w, "POST", "/api/dispatch", { user: DISPATCHER, body: { rowIndex: rowOf(L.hasDriver), loadId: L.hasDriver, driver: D.alder } });
			eq([r.status, w.cell(rowOf(L.hasDriver), "Driver")], [200, D.alder], "§4 a Dispatcher's POST /api/dispatch over HTTP still assigns over a driver, as before");
			const marked = await httpCall(w, "POST", "/api/dispatch", { user: DISPATCHER, body: { rowIndex: rowOf(L.hasDriver), loadId: L.hasDriver, driver: D.cedar, [LIB.DISPATCH_MARK]: true, DISPATCH_MARK: true } });
			eq([marked.status, w.cell(rowOf(L.hasDriver), "Driver")], [200, D.cedar], "§4 ...a request can't set the no-replace mark: a look-alike in the body does nothing");
			const lookalike = await w.planEmailAssignLib.runHandler(w.dispatchAssign, { body: { rowIndex: rowOf(L.hasDriver), loadId: L.hasDriver, driver: D.alder }, session: { user: { ...DISPATCHER } }, [LIB.DISPATCH_MARK]: true, [Symbol(LIB.DISPATCH_MARK)]: true });
			eq([lookalike.status, w.cell(rowOf(L.hasDriver), "Driver")], [200, D.alder], "§4 ...nor a string key or another Symbol on the request: only the registry Symbol counts");
		}
		// Time off, with R11 on.
		{
			const w = await wiredWorld({ mode: "on", r11: true, messages: [rawEmail({ subject: "BIRCHY", body: plan(L.timeOff) })] });
			addNicknames(w.db);
			w.db.prepare("INSERT INTO driver_availability (directory_id, driver_name, kind, from_date, to_date, created_by, created_at, request_status) VALUES (2, ?, 'vacation', ?, ?, 'made-up-admin', ?, 'approved')")
				.run(D.birch, dayKey(0), dayKey(3), new Date(NOW).toISOString());
			await w.planEmailAssign.tick();
			eq([brief(w.db), w.sheet.log.writes.length], [[`${L.timeOff}:skipped:time_off`], 0], "§4 the driver's approved time off on the load's dates: left to a person, nothing written");
			const r = await w.planEmailAssignLib.runHandler(w.dispatchAssign, { body: { rowIndex: rowOf(L.timeOff), loadId: L.timeOff, driver: D.birch }, session: { user: { ...w.planEmailAssignLib.SYSTEM_ACTOR } }, [Symbol.for(LIB.DISPATCH_MARK)]: true });
			eq([r.status, r.body && r.body.code, w.sheet.log.writes.length], [409, "DRIVER_OFF_DUTY", 0], "§4 ...and the route itself refuses the system's assign (it never confirms \"Assign anyway\")");
		}
	});

	await section("§5 the routes, as wired", async () => {
		const w = await wiredWorld({ mode: "off" });
		const A = LIB.ADMIN_PATH;
		const roles = async (method, url, body) => [
			(await httpCall(w, method, url, { user: SA, body })).status,
			(await httpCall(w, method, url, { user: DISPATCHER, body })).status,
			(await httpCall(w, method, url, { user: ALDER, body })).status,
			(await httpCall(w, method, url, { user: INVESTOR, body })).status,
			(await httpCall(w, method, url, { body })).status,
		];
		eq(await roles("GET", A), [200, 403, 403, 403, 401], "§5 GET the panel: a Super Admin 200; Dispatcher, Driver and Investor 403; signed out 401");
		const first = (await httpCall(w, "GET", A, { user: SA })).json;
		eq([first.mode, first.updatedAt, first.updatedBy, first.nicknames, first.emails, first.drivers], ["off", null, null, [], [], [D.alder, D.birch, D.cedar]], "§5 ...off and never changed until a Super Admin sets it; the drivers are the Driver accounts");
		const writes = async (method, url, body) => [
			(await httpCall(w, method, url, { user: DISPATCHER, body })).status,
			(await httpCall(w, method, url, { user: ALDER, body })).status,
			(await httpCall(w, method, url, { user: INVESTOR, body })).status,
			(await httpCall(w, method, url, { body })).status,
			(await httpCall(w, method, url, { user: SA, body, csrf: false })).status,
			(await httpCall(w, method, url, { user: SA, body, headers: { Origin: "https://made-up-elsewhere.example.test", "Sec-Fetch-Site": "cross-site" } })).status,
		];
		eq(await writes("PUT", LIB.MODE_PATH, { mode: "on" }), [403, 403, 403, 401, 403, 403], "§5 PUT the mode: Dispatcher, Driver, Investor 403; signed out 401; a Super Admin without X-Requested-With or from another site 403");
		eq(await writes("POST", LIB.NICKNAMES_PATH, { nickname: "ALDY", driverName: D.alder }), [403, 403, 403, 401, 403, 403], "§5 POST a nickname: the same gates");
		eq(await writes("DELETE", `${LIB.NICKNAMES_PATH}/1`), [403, 403, 403, 401, 403, 403], "§5 DELETE a nickname: the same gates");
		const bad = [];
		for (const body of [{}, { mode: "ON" }, { mode: "on", extra: 1 }, { mode: true }, ["on"], { mode: "constructor" }]) {
			const r = await httpCall(w, "PUT", LIB.MODE_PATH, { user: SA, raw: JSON.stringify(body) });
			bad.push([r.status, r.json && r.json.code]);
		}
		eq(bad, Array(6).fill([400, "INVALID_MODE"]), "§5 the mode takes exactly { mode: off | preview | on }: anything else 400 INVALID_MODE");
		eq([w.audits("chr_plan_email_mode").length, LIB.readSettings(w.db).mode], [0, "off"], "§5 ...and no refusal stored or audited anything");
		const on = await httpCall(w, "PUT", LIB.MODE_PATH, { user: SA, body: { mode: "preview" } });
		eq([on.status, on.json.mode, on.json.updatedBy, on.json.changed], [200, "preview", "made-up-admin", true], "§5 a Super Admin sets Preview: 200, naming the account");
		eq(w.audits("chr_plan_email_mode").map((a) => [a.username, a.details]), [["made-up-admin", "C.H. Robinson plan emails: off -> preview"]], "§5 ...one audit row");
		eq(w.emits.filter((e) => e.event === LIB.CHANGED_EVENT).map((e) => e.room), ["super-admin"], "§5 ...and open screens told (Super Admins' room)");
		const again = await httpCall(w, "PUT", LIB.MODE_PATH, { user: SA, body: { mode: "preview" } });
		eq([again.status, again.json.changed, w.audits("chr_plan_email_mode").length], [200, false, 1], "§5 the same mode again: nothing written, no audit row");

		const nickBad = [];
		for (const body of [{ nickname: "ALDY" }, { nickname: "ALDY", driverName: D.alder, x: 1 }, { nickname: "A1DY", driverName: D.alder }, { nickname: "X".repeat(21), driverName: D.alder }, { nickname: " ", driverName: D.alder }]) {
			const r = await httpCall(w, "POST", LIB.NICKNAMES_PATH, { user: SA, body });
			nickBad.push([r.status, r.json && r.json.code]);
		}
		eq(nickBad, Array(5).fill([400, "INVALID_NICKNAME"]), "§5 a nickname is exactly { nickname, driverName }, letters only, at most 20: anything else 400");
		const unknown = await httpCall(w, "POST", LIB.NICKNAMES_PATH, { user: SA, body: { nickname: "ALDY", driverName: "Someone Not Here" } });
		eq([unknown.status, unknown.json.code], [400, "UNKNOWN_DRIVER"], "§5 ...a driver who has no Driver account: 400 UNKNOWN_DRIVER");
		const added = await httpCall(w, "POST", LIB.NICKNAMES_PATH, { user: SA, body: { nickname: " aldy ", driverName: D.alder.toLowerCase() } });
		eq([added.status, added.json.nicknames.map((n) => [n.nickname, n.driverName])], [201, [["ALDY", D.alder]]], "§5 a nickname added: upper case, the account's own spelling of the driver");
		const dup = await httpCall(w, "POST", LIB.NICKNAMES_PATH, { user: SA, body: { nickname: "Aldy", driverName: D.birch } });
		eq([dup.status, dup.json.code], [409, "NICKNAME_TAKEN"], "§5 ...the same nickname again: 409, one driver per nickname");
		eq(w.audits("chr_plan_email_nickname_add").map((a) => a.details), [`C.H. Robinson plan email nickname ALDY -> ${D.alder}`], "§5 ...audited once");
		const id = added.json.nicknames[0].id;
		eq([(await httpCall(w, "DELETE", `${LIB.NICKNAMES_PATH}/999`, { user: SA })).status, (await httpCall(w, "DELETE", `${LIB.NICKNAMES_PATH}/x1`, { user: SA })).status], [404, 400], "§5 removing a nickname that isn't there 404, an id in another shape 400");
		const removed = await httpCall(w, "DELETE", `${LIB.NICKNAMES_PATH}/${id}`, { user: SA });
		eq([removed.status, removed.json.nicknames, w.audits("chr_plan_email_nickname_remove").length], [200, [], 1], "§5 a nickname removed, audited");

		// The panel's list: the plain text as recorded, a stopped claim as interrupted.
		const t = new Date(NOW - HOUR).toISOString();
		const ins = w.db.prepare(`INSERT INTO chr_plan_emails (message_key, mode, received_at, subject, load_id, driver_name, instruction, outcome, reason, detail, created_at, updated_at)
			VALUES (?, 'on', ?, ?, ?, ?, ?, ?, ?, '', ?, ?)`);
		ins.run("<k1.made-up@mail.example.test>", t, "ALDY", L.happy, D.alder, `${L.happy}-<b>LIVE</b> LOAD`, "would_assign", "", t, t);
		ins.run("<k2.made-up@mail.example.test>", t, "CED", L.late, D.cedar, plan(L.late), "working", "", t, t);
		ins.run("<k3.made-up@mail.example.test>", t, "", "", "", "", "ignored", "automatic_request", t, t);
		const panel = (await httpCall(w, "GET", A, { user: SA })).json;
		eq(panel.emails.map((e) => [e.loadId, e.outcome, e.reason, e.instruction]).sort((a, b) => (a[0] < b[0] ? -1 : 1)),
			[[L.happy, "would_assign", "", `${L.happy}-<b>LIVE</b> LOAD`], [L.late, "failed", "interrupted", plan(L.late)]],
			"§5 the panel lists the plans as recorded (text as text); a claim that never finished reads as interrupted");
		eq(panel.emails.find((e) => e.reason === "interrupted").reasonText, LIB.REASONS.interrupted, "§5 ...with the server's own words for why");
		eq(panel.ignored, { automatic_request: 1, not_plan: 0, not_chr_sender: 0 }, "§5 ...and only counts the mail left alone");

		// The driver's note.
		const note = (u, load = L.happy) => httpCall(w, "GET", `/api/driver/loads/${load}/plan-note`, { user: u });
		eq([(await note(ALDER)).status, (await note(ALDER)).json && (await note(ALDER)).json.code, (await note(SA)).status], [404, "FEATURE_OFF", 404], "§5 the driver's note: 404 while the switch isn't On");
		await httpCall(w, "PUT", LIB.MODE_PATH, { user: SA, body: { mode: "on" } });
		w.db.prepare("INSERT INTO chr_plan_email_notes (load_key, load_id, driver_name, text, message_key, received_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
			.run(L.happy, L.happy, D.alder, `${L.happy}-LIVE <b>LOAD</b> & GO`, "<k1.made-up@mail.example.test>", t, t);
		w.sheet.tabs["Job Tracking"][rowOf(L.happy) - 1][COL.Driver] = D.alder;
		eq([(await note(DISPATCHER)).status, (await note(INVESTOR)).status, (await httpCall(w, "GET", `/api/driver/loads/${L.happy}/plan-note`)).status], [403, 403, 401], "§5 ...Dispatcher and Investor 403, signed out 401");
		const mine = await note(ALDER);
		eq([mine.status, mine.json.note && mine.json.note.label, mine.json.note && mine.json.note.text], [200, LIB.NOTE_LABEL, `${L.happy}-LIVE <b>LOAD</b> & GO`], "§5 On: his own load's note, as plain text exactly as kept");
		eq((await note(BIRCH)).status, 403, "§5 ...another driver's load: 403");
		w.sheet.tabs["Job Tracking"][rowOf(L.happy) - 1][COL.Driver] = D.birch;
		eq([(await note(BIRCH)).status, (await note(BIRCH)).json.note], [200, null], "§5 ...a load reassigned to another driver: no note for him");
		eq((await note(SA)).json.note.text, `${L.happy}-LIVE <b>LOAD</b> & GO`, "§5 ...a Super Admin sees it");
		w.sheetFails = true;
		const unverified = await note(BIRCH);
		eq([unverified.status, unverified.json.code], [503, "LOAD_OWNERSHIP_UNVERIFIED"], "§5 ...ownership that can't be checked: a retryable 503");
	});

	await section("§6 the wiring in server.js", async () => {
		const at = SRC.indexOf(BLOCK_START);
		ok(at !== -1 && SRC.indexOf(BLOCK_START, at + 1) === -1, "§6 server.js has one <plan-email-assign-wiring> block");
		const block = SRC.slice(at, SRC.indexOf(BLOCK_END) + BLOCK_END.length);
		ok(at !== -1 && at < SRC.indexOf('\napp.get("*", '), "§6 ...above the SPA catch-all");
		ok(/if \(planEmailAssign\.jobs\(\)\.poll && startsJob\("C\.H\. Robinson plan email read"\)\) planEmailAssign\.start\(\{ setTimeout, setInterval \}\);/.test(block), "§6 the poll starts only behind startsJob() (no import, no replica)");
		ok(/pass: REPLICA \? "" : process\.env\.GMAIL_APP_PASSWORD/.test(block), "§6 no mailbox password in a replica");
		ok(/planEmailAssign\.mount\(app, \{ requireRole, refuseCrossOrigin \}\);/.test(block), "§6 the routes get server.js's own requireRole and refuseCrossOrigin");
		const mark = `Symbol.for(${JSON.stringify(LIB ? LIB.DISPATCH_MARK : "")})`;
		const fnAt = SRC.indexOf("\nasync function dispatchAssign(req, res) {\n");
		const fn = fnAt === -1 ? "" : SRC.slice(fnAt, SRC.indexOf("\n}\n", fnAt));
		ok(SRC.includes(`\n${DISPATCH_HEAD}\n\tawait dispatchAssign(req, res);\n});\n`), "§6 POST /api/dispatch registers dispatchAssign(), its handler, as its one step after the role gate");
		ok(/assign: \(body\) => planEmailAssignLib\.runHandler\(dispatchAssign, \{/.test(block), "§6 ...and the job runs that same function");
		eq([SRC.split(mark).length - 1, fn.split(mark).length - 1, block.split("Symbol.for(planEmailAssignLib.DISPATCH_MARK)").length - 1, SRC.split("dispatchOnlyUnassigned").length - 1],
			[1, 1, 1, 1], "§6 the no-replace mark: read once, by dispatchAssign(), and set once, by the wiring, through the lib's name for it");
		const check = fn.indexOf(`req[${mark}] === true`);
		ok(check > fn.indexOf("resolveLoadBinding(") && check < fn.indexOf("sheets.spreadsheets.values.batchUpdate("), "§6 ...checked after the load binding and before the write, on the route's own read");
		const libSrc = fs.readFileSync(path.join(ROOT, "lib", "plan-email-assign.js"), "utf8");
		ok(!/_router|\.router\b|app\.handle\b/.test(libSrc), "§6 the lib reads no route table: it is handed the handler, so the route-move tool can place every use of the app");
		// The three source checks, each on the lib as written and on sabotaged copies of it, so a check
		// that can no longer fail fails here; a comment alone never trips one.
		const withLine = (line) => `${libSrc}\n${line}\n`;
		eq(settingsReads(libSrc), [], "§6 (a) the lib reads no setting: no process at all, and it requires only its own modules (credentials come in through create()'s deps)");
		eq([
			"const argv = process.argv;",
			'const settings = require("./settings");',
			'const file = "./settings"; const cfg = require(file);',
			'import("./settings");',
			'// process.argv, require("./settings"), import("./settings")',
		].map((line) => settingsReads(withLine(line))), [["process"], ['require("./settings")'], ["a require of a computed name"], ["import()"], []],
			"§6 (a) ...and fails on a copy that reads process, requires a settings file, requires a computed name or imports one");
		eq(senders(libSrc), [], "§6 (b) the lib sends nothing: no mail client or SMTP, no draft, webhook or n8n, no fetch or HTTP request");
		eq([
			'require("nodemailer").createTransport({ host: "mail.example.test" }).sendMail({});',
			'const relay = "smtp.example.test";',
			'sock.write("EHLO logisx.example.test\\r\\n");',
			"const box = gmail.users.drafts;",
			'const hookPath = "/webhook/plan-email";',
			'const flow = "n8n";',
			'fetch("https://api.example.test/plan");',
			'require("https").request({ host: "api.example.test" });',
			'/* nodemailer, smtp, EHLO, drafts, a webhook, n8n, fetch("x"), require("https").request() */',
		].map((line) => senders(withLine(line))), [["a mail client"], ["SMTP"], ["an SMTP verb"], ["a draft"], ["a webhook"], ["n8n"], ["fetch()"], ["an HTTP client"], []],
			"§6 (b) ...and fails on a copy with each of those");
		eq(imapWrites(libSrc), [], "§6 (c) the inbox session sends only LOGIN, EXAMINE, UID SEARCH, UID FETCH of BODY.PEEK items, and LOGOUT");
		const sabotaged = [
			["BODY[] for BODY.PEEK[]", libSrc.split("BODY.PEEK[]<0.").join("BODY[]<0."), "a plain BODY[] fetch"],
			["SELECT", withLine("await send(`SELECT ${imapQuote(MAILBOX)}`);"), "the SELECT command"],
			["UID STORE", withLine("await send(`UID STORE ${uid} +FLAGS (Seen)`);"), "the STORE command"],
			["UID COPY", withLine("await send(`UID COPY ${uid} Trash`);"), "the COPY command"],
			["UID MOVE", withLine("await send(`UID MOVE ${uid} Trash`);"), "the MOVE command"],
			["EXPUNGE", withLine("await send(`EXPUNGE`);"), "the EXPUNGE command"],
			["APPEND", withLine("await send(`APPEND Trash {12}`);"), "the APPEND command"],
			["SELECT written to the socket", withLine('sock.write("a9 SELECT INBOX\\r\\n");'), "the SELECT command"],
			["a computed command", withLine("await send(command);"), "a send() of a computed command"],
			["a command written by end()", withLine('sock.end("a9 EXPUNGE\\r\\n");'), "a socket end() that writes"],
			["a comment alone", withLine('// await send(`SELECT INBOX`); sock.write("a9 EXPUNGE\\r\\n"); BODY[]'), null],
		];
		eq(sabotaged.map(([name, copy, want]) => [name, want ? imapWrites(copy).includes(want) : imapWrites(copy).length === 0]), sabotaged.map(([name]) => [name, true]),
			"§6 (c) ...and fails on a copy that fetches BODY[], sends SELECT, STORE, COPY, MOVE, EXPUNGE or APPEND, sends a computed command or writes through end()");
	});

	await section("§7 the client", async () => {
		const libFile = path.join(ROOT, "client", "src", "lib", "chrPlanEmail.js");
		const C = await import(pathToFileURL(libFile).href);
		eq([C.ADMIN_URL, C.MODE_URL, C.NICKNAMES_URL, C.CHANGED_EVENT, C.NOTE_LABEL], LIB ? [LIB.ADMIN_PATH, LIB.MODE_PATH, LIB.NICKNAMES_PATH, LIB.CHANGED_EVENT, LIB.NOTE_LABEL] : [], "§7 the panel's paths, event and the note's label are the server's");
		eq(C.MODES.map((m) => m.value), LIB ? [...LIB.MODES] : [], "§7 ...and its three modes");
		eq(C.driverNoteUrl("900 1/2"), "/api/driver/loads/900%201%2F2/plan-note", "§7 the note's path, the load ID encoded");
		eq(LIB ? LIB.DRIVER_NOTE_PATH.replace(":loadId", "X") : "", C.driverNoteUrl("X"), "§7 ...the server's route");
		eq(C.groupsOf([{ outcome: "assigned" }, { outcome: "skipped" }, { outcome: "next_load_reply" }, { outcome: "would_assign" }, { outcome: "ignored" }]).map((g) => [g.key, g.rows.length]),
			[["assigned", 1], ["would_assign", 1], ["person", 1], ["next_load", 1]], "§7 the panel's lists, \"Next-load replies (not assigned)\" its own");
		eq([C.noteOf({ note: { text: "x" } }), C.noteOf({ note: null }), C.noteOf({ note: { text: " " } })], [{ label: C.NOTE_LABEL, text: "x" }, null, null], "§7 the note shown only when the server sends one");
		const read = (rel) => fs.readFileSync(path.join(ROOT, "client", "src", rel), "utf8");
		const panel = read("components/shared/ChrPlanEmailPanel.vue");
		const noteVue = read("components/driver/PlanEmailNote.vue");
		const detail = read("components/driver/LoadDetail.vue");
		const issues = read("views/DataIssuesView.vue");
		eq([/v-html|innerHTML/.test(panel), /v-html|innerHTML/.test(noteVue)], [false, false], "§7 no v-html anywhere the email's text is shown");
		ok(/\{\{ note\.text \}\}/.test(noteVue) && /\{\{ e\.instruction \|\| '—' \}\}/.test(panel), "§7 ...the text through Vue's own escaping");
		ok(/<ChrPlanEmailPanel \/>/.test(issues) && issues.includes("import ChrPlanEmailPanel from '../components/shared/ChrPlanEmailPanel.vue'"), "§7 Data issues renders the panel in its own section");
		ok(/<PlanEmailNote :load-id="String\(loadId \|\| ''\)" \/>/.test(detail) && detail.indexOf("<PlanEmailNote") > detail.indexOf("<LoadInstructions"), "§7 the driver's load page shows the note under the load instructions card");
	});

	await Promise.all([...servers].map((s) => new Promise((r) => s.close(() => r()))));
	console.log(`\n${pass} passed, ${failures.length} failed`);
	if (failures.length) {
		for (const f of failures) console.log(`  FAIL ${f}`);
		process.exit(1);
	}
})().catch((err) => {
	console.error("test run threw:", err && err.stack);
	process.exit(1);
});
