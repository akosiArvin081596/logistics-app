#!/usr/bin/env node
/**
 * The rate-con stall watchdog (lib/ratecon-stall-watchdog.js) against a fake Gmail.
 *
 *   §1 WAITING. Unread, starred and received more than 10 minutes ago counts; a fresh one (9 min)
 *      doesn't; unread only, read and starred, read only and older than the 14-day lookback don't;
 *      mail the mailbox sent itself doesn't. The search asks for UNSEEN FLAGGED SINCE the lookback
 *      day, and a search that answers too much is narrowed again by the flags.
 *   §2 ALREADY INGESTED. A mail whose Load ID is in Job Tracking (normalizeLoadId: "#" and spaces,
 *      "#AB123" vs "ab123" at the matcher), by subject or by the PDF's file name, any of its
 *      numbers, an alias or the archive, is not waiting; the archive is read only when needed; a
 *      Job Tracking that can't be read leaves every mail waiting, with a note.
 *   §3 UNREADABLE. A mail with no Load ID in its subject or file name, or no subject at all, counts
 *      as waiting; mail past the read cap counts as waiting too.
 *   §4 NO FLAG CHANGE. The fake records every flag a command would set or clear (a STORE, a FETCH
 *      without .PEEK); across every check in this file there is none, and the commands sent are
 *      only LOGIN, EXAMINE, SEARCH, FETCH and LOGOUT, every body item a BODY.PEEK. The fake's
 *      recorder is itself shown to catch both.
 *   §5 ONE EMAIL PER STALL. A stall sends one email (a count and the oldest wait: never a subject,
 *      sender or load number) and shows the banner; later checks send none; when nothing waits
 *      the banner and the ledger clear and open screens are told; a stall back within the hour is
 *      the same stall, one later is a new one; a failed email is retried on the backoff; no
 *      mailbox to send to skips the email.
 *   §6 SWITCH OFF: NO CONNECTION. Off (the default), the server's emergency off, or no mailbox
 *      login: no connection at all, and the status says why; turning it off clears the banner.
 *   §7 IMAP FAILURE READS "COULDN'T CHECK". A refused login, a label that won't open, no answer,
 *      a dropped connection, an EXPUNGE mid-check, a closed port: "failed" with its reason, never
 *      "ok"; the banner keeps what the last good check saw.
 *   §8 THE ROUTES (server.js's requireRole, refuseCrossOrigin and logAudit, lifted): the banner for
 *      Super Admins and Dispatchers only, with three keys; the status and the switch for Super
 *      Admins; the switch needs X-Requested-With and same origin, takes { enabled: boolean } and
 *      nothing else, audits each change once and checks at once when turned on.
 *   §9 THE WIRING (server.js's <ratecon-stall-watchdog-wiring> block, run as written): its routes,
 *      the emergency off, no login in a replica or without GMAIL_*, the job only where startsJob()
 *      says, and its Job Tracking source keeping cancelled rows.
 *   §10 THE BANNER'S WORDS (client/src/lib/rateconStall.js).
 *
 * HOW: tls.connect is replaced for the run by a stub that dials a fake IMAP server on
 * 127.0.0.1:0, which speaks enough IMAP for the watchdog. Made-up mail only. No network, never
 * touches app.db.
 *
 * Run: node scripts/test-ratecon-stall-watchdog.js   # exits 1 on failure
 */
"use strict";

const fs = require("fs");
const net = require("net");
const path = require("path");
const tls = require("tls");
const { createRequire } = require("module");
const { pathToFileURL } = require("url");

const ROOT = path.join(__dirname, "..");
const SRC = require("./lib/server-source").serverSource();
const { closure } = require(path.join(__dirname, "lib", "server-lift.js"));
const Database = require(path.join(ROOT, "node_modules", "better-sqlite3"));
const express = require(path.join(ROOT, "node_modules", "express"));
const LIB_FILE = path.join(ROOT, "lib", "ratecon-stall-watchdog.js");
const W = require(LIB_FILE);
const alertChannels = require(path.join(ROOT, "lib", "alert-channels.js"));
const CLIENT_LIB = path.join(ROOT, "client", "src", "lib", "rateconStall.js");
const serverRequire = createRequire(path.join(ROOT, "server.js"));

// ------------------------------------------------------------------ checks
let pass = 0;
const failures = [];
function eq(actual, expected, label) {
	const a = JSON.stringify(actual);
	const e = JSON.stringify(expected);
	if (a === e) { pass++; return true; }
	failures.push(`${label}\n      expected ${e}\n      actual   ${a}`);
	return false;
}
function ok(cond, label, detail) {
	if (cond) { pass++; return true; }
	failures.push(`${label}${detail === undefined ? "" : `\n      ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
	return false;
}
const section = (t) => console.log(`\n${t}`);

// ------------------------------------------------------------------ made-up world
const MIN = 60 * 1000;
const NOW = Date.UTC(2026, 11, 9, 18, 0, 0);
const USER = "dispatch-desk@example.test";
const PASS = "made-up-app-password";
const MAIL_TO = "ops-alerts@example.test";
const BROKER = "Load Desk <loads@broker.example.test>";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const msg = (o = {}) => ({ seen: false, flagged: true, ageMin: 30, subject: "Carrier Load Confirmation - Load 111111111", from: BROKER, files: [], ...o });

// ------------------------------------------------------------------ the fake Gmail
const allFakes = [];
const internalDate = (ms) => {
	const d = new Date(ms);
	const p = (n) => String(n).padStart(2, "0");
	return `${p(d.getUTCDate())}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000`;
};
const unquote = (s) => String(s || "").trim().replace(/^"(.*)"$/, "$1").replace(/\\(.)/g, "$1");
function bodyStructure(files) {
	const text = '("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "7BIT" 12 1 NIL NIL NIL NIL)';
	if (!files.length) return text;
	const parts = files.map((f) => `("APPLICATION" "PDF" ("NAME" "${f}") NIL NIL "BASE64" 2000 NIL ("ATTACHMENT" ("FILENAME" "${f}")) NIL NIL)`);
	return `(${text}${parts.join("")} "MIXED" ("BOUNDARY" "made-up-boundary") NIL NIL NIL)`;
}
function searchSeqs(f, criteria) {
	const tokens = String(criteria || "").trim().split(/ +/).filter(Boolean);
	const tests = [];
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i].toUpperCase();
		if (t === "ALL") continue;
		if (t === "UNSEEN") tests.push((m) => !m.seen);
		else if (t === "SEEN") tests.push((m) => m.seen);
		else if (t === "FLAGGED") tests.push((m) => m.flagged);
		else if (t === "UNFLAGGED") tests.push((m) => !m.flagged);
		else if (t === "SINCE") {
			const d = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(tokens[++i] || "");
			if (!d) return null;
			const since = Date.UTC(Number(d[3]), MONTHS.indexOf(d[2]), Number(d[1]));
			tests.push((m) => f.now - m.ageMin * MIN >= since);
		} else return null;
	}
	const out = [];
	f.messages.forEach((m, i) => { if (f.looseSearch || tests.every((t) => t(m))) out.push(i + 1); });
	return out;
}
function seqSet(text, max) {
	const out = [];
	for (const part of String(text).split(",")) {
		const r = /^(\d+)(?::(\d+))?$/.exec(part);
		if (!r) return null;
		const a = Number(r[1]);
		const b = r[2] === undefined ? a : Number(r[2]);
		for (let n = Math.min(a, b); n <= Math.max(a, b) && n <= max; n++) out.push(n);
	}
	return out;
}
function answer(f, s, sock, line) {
	const m = /^(\S+) ([A-Za-z]+)(?: ([\s\S]*))?$/.exec(line);
	if (!m) { sock.write("* BAD unparsed\r\n"); return; }
	const [, tag, verb, rest = ""] = m;
	const cmd = verb.toUpperCase();
	s.commands.push(cmd === "LOGIN" ? "LOGIN" : `${cmd}${rest ? ` ${rest}` : ""}`);
	if (cmd === "LOGIN") s.login = rest;
	if (f.dropAt === cmd) { sock.destroy(); return; }
	const okLine = (text = "Success") => sock.write(`${tag} OK ${text}\r\n`);
	switch (cmd) {
		case "LOGIN":
			if (f.loginOk) okLine("dispatch-desk authenticated (Success)");
			else sock.write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)\r\n`);
			return;
		case "EXAMINE":
		case "SELECT": {
			if (!f.examineOk || unquote(rest) !== f.mailbox) { sock.write(`${tag} NO [NONEXISTENT] Unknown Mailbox (Failure)\r\n`); return; }
			s.selected = cmd;
			sock.write(`* FLAGS (\\Answered \\Flagged \\Draft \\Deleted \\Seen)\r\n* ${f.messages.length} EXISTS\r\n* 0 RECENT\r\n`);
			okLine(cmd === "EXAMINE" ? "[READ-ONLY] RATECONs selected. (Success)" : "[READ-WRITE] selected. (Success)");
			return;
		}
		case "SEARCH": {
			if (!s.selected) { sock.write(`${tag} BAD no mailbox selected\r\n`); return; }
			const hits = searchSeqs(f, rest);
			if (hits === null) { sock.write(`${tag} BAD Could not parse command\r\n`); return; }
			if (f.expungeOn === "SEARCH") sock.write("* 1 EXPUNGE\r\n");
			sock.write(`* SEARCH${hits.map((n) => ` ${n}`).join("")}\r\n`);
			okLine("SEARCH completed (Success)");
			return;
		}
		case "FETCH": {
			const fm = /^([\d,:]+) \(([\s\S]*)\)$/.exec(rest);
			const seqs = fm ? seqSet(fm[1], f.messages.length) : null;
			if (!s.selected || !seqs) { sock.write(`${tag} BAD Could not parse command\r\n`); return; }
			const items = fm[2];
			const header = /BODY\.PEEK\[HEADER\.FIELDS \(([^)]*)\)\]/i.exec(items);
			// A body item without .PEEK, or a whole-message RFC822, sets \Seen on a real server.
			const marksSeen = /\bBODY\[/i.test(items) || /\bRFC822(?![.](?:SIZE|HEADER))\b/i.test(items);
			for (const n of seqs) {
				const mm = f.messages[n - 1];
				if (f.omitFetch && f.omitFetch.includes(n)) continue;
				if (marksSeen && !mm.seen) { mm.seen = true; f.flagChanges.push({ seq: n, flag: "\\Seen", by: `FETCH ${items}` }); }
				const parts = [];
				if (/\bINTERNALDATE\b/i.test(items)) parts.push(`INTERNALDATE "${internalDate(f.now - mm.ageMin * MIN)}"`);
				if (/\bFLAGS\b/i.test(items)) parts.push(`FLAGS (${[mm.seen && "\\Seen", mm.flagged && "\\Flagged"].filter(Boolean).join(" ")})`);
				if (/\bBODYSTRUCTURE\b/i.test(items)) parts.push(`BODYSTRUCTURE ${bodyStructure(mm.files || [])}`);
				let tail = "";
				if (header) {
					const wanted = header[1].toUpperCase().split(/\s+/);
					let block = "";
					if (wanted.includes("SUBJECT") && mm.subject !== null) block += `Subject: ${mm.subject}\r\n`;
					if (wanted.includes("FROM") && mm.from !== null) block += `From: ${mm.from}\r\n`;
					block += "\r\n";
					tail = `${parts.length ? " " : ""}BODY[HEADER.FIELDS (${header[1]})] {${Buffer.byteLength(block, "utf8")}}\r\n${block}`;
				}
				sock.write(`* ${n} FETCH (${parts.join(" ")}${tail})\r\n`);
			}
			okLine("Success");
			return;
		}
		case "STORE": {
			const sm = /^([\d,:]+) ([+-]?)FLAGS(?:\.SILENT)? \(([^)]*)\)$/i.exec(rest);
			for (const n of (sm && seqSet(sm[1], f.messages.length)) || []) {
				for (const flag of sm[3].split(/\s+/).filter(Boolean)) f.flagChanges.push({ seq: n, flag: `${sm[2] || "="}${flag}`, by: "STORE" });
			}
			okLine("STORE completed");
			return;
		}
		case "LOGOUT":
			sock.write("* BYE LOGOUT Requested\r\n");
			okLine("73 good day (Success)");
			sock.end();
			return;
		default:
			sock.write(`${tag} BAD Unknown command\r\n`);
	}
}
async function startFake(opts = {}) {
	const f = {
		messages: [], mailbox: "RATECONs", loginOk: true, examineOk: true, silent: false, dropAt: null, expungeOn: null,
		looseSearch: false, omitFetch: null, now: NOW, sessions: [], flagChanges: [], sockets: new Set(), ...opts,
	};
	f.messages = f.messages.map((m) => ({ ...m }));
	f.server = net.createServer((sock) => {
		f.sockets.add(sock);
		sock.on("close", () => f.sockets.delete(sock));
		sock.on("error", () => {});
		const s = { commands: [], selected: null, login: null };
		f.sessions.push(s);
		if (f.silent) return;
		sock.write("* OK Gimap ready for requests from 127.0.0.1 made-up\r\n");
		let pending = "";
		sock.on("data", (d) => {
			pending += d.toString("utf8");
			let nl;
			while ((nl = pending.indexOf("\r\n")) >= 0) {
				const line = pending.slice(0, nl);
				pending = pending.slice(nl + 2);
				answer(f, s, sock, line);
			}
		});
	});
	await new Promise((resolve) => f.server.listen(0, "127.0.0.1", resolve));
	f.port = f.server.address().port;
	allFakes.push(f);
	return f;
}
async function closeFakes() {
	for (const f of allFakes.splice(0)) {
		for (const s of f.sockets) s.destroy();
		await new Promise((resolve) => f.server.close(() => resolve()));
	}
}

// Every connection the watchdog opens goes to the current fake, and is counted.
const realConnect = tls.connect;
const dials = [];
let target = 0;
tls.connect = (...args) => {
	dials.push(args.slice(0, 2));
	return net.connect(target, "127.0.0.1");
};
const realFetch = globalThis.fetch;
globalThis.fetch = () => { throw new Error("network refused in test-ratecon-stall-watchdog"); };

// ------------------------------------------------------------------ server.js, lifted
const createSql = (name) => {
	const a = SRC.indexOf(`CREATE TABLE IF NOT EXISTS ${name} (`);
	if (a < 0) throw new Error(`server.js creates no ${name} table`);
	return SRC.slice(a, SRC.indexOf("`", a));
};
const PROVIDED = ["db", "console", "process", "require"];
const LIFT = closure(SRC, {
	roots: ["requireRole", "refuseCrossOrigin", "logAudit"],
	provided: PROVIDED,
	denied: ["app", "server", "io", "getJobTrackingCached", "REPLICA"],
});
function makeDb() {
	const db = new Database(":memory:");
	for (const t of ["app_settings", "audit_trail", "ratecon_load_aliases"]) db.exec(createSql(t));
	return db;
}
function quietLog() {
	const lines = [];
	const push = (...a) => lines.push(a.join(" "));
	return { lines, log: push, info: push, warn: push, error: push };
}
function liftInto(db, log) {
	return new Function(...PROVIDED, `${LIFT.text}\nreturn { ${LIFT.names.join(", ")} };`)(db, log, { env: {} }, serverRequire);
}
function setSwitch(db, on) {
	db.prepare(`INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'made_up_admin')
		ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(W.SETTINGS_KEY, JSON.stringify({ enabled: on }), new Date(NOW).toISOString());
}

// One watchdog over a made-up world. Job Tracking, the aliases and the archive are lists here.
function world({ fake = null, on = true, envOff = false, creds = true, jt = [], aliases = [], archive = [], jtFails = false, mailTo = MAIL_TO } = {}) {
	const db = makeDb();
	if (on) setSwitch(db, true);
	const w = { db, fake, now: NOW, notified: [], emails: [], sendOk: true, reads: { jobTracking: 0, aliases: 0, archive: 0 }, log: quietLog() };
	if (fake) target = fake.port;
	w.watchdog = W.create({
		db,
		envOff,
		credentials: () => (creds ? { user: USER, pass: PASS } : null),
		mailbox: "RATECONs",
		scanFilenames: true,
		selfAddress: () => USER,
		loadIdSources: {
			jobTracking: async () => { w.reads.jobTracking++; if (jtFails) throw new Error("made-up sheet outage"); return jt; },
			aliases: () => { w.reads.aliases++; return aliases; },
			archive: async () => { w.reads.archive++; return archive; },
		},
		alertMailbox: () => mailTo,
		sendEmail: async (to, subject, html) => { w.emails.push({ to, subject, html }); return w.sendOk; },
		notifyChange: (d) => w.notified.push(d),
		logAudit: () => {},
		log: w.log,
		clock: () => w.now,
		imapTimeoutMs: 1500,
	});
	return w;
}
const ledgerRow = (w) => w.db.prepare(`SELECT * FROM ${W.LEDGER} WHERE alert_key = 'stall'`).get() || null;

// ------------------------------------------------------------------ §1
async function waitingChecks() {
	section("§1 waiting");
	const fake = await startFake({
		messages: [
			msg({ ageMin: 30, subject: "Carrier Load Confirmation - Load 111111111" }),
			msg({ ageMin: 9, subject: "Carrier Load Confirmation - Load 222222222" }),
			msg({ ageMin: 11, subject: "Booked Load #: 333333333" }),
			msg({ ageMin: 40, flagged: false, subject: "Load 444444441 unread, no star" }),
			msg({ ageMin: 40, seen: true, subject: "Load 444444442 read, starred" }),
			msg({ ageMin: 40, seen: true, flagged: false, subject: "Load 444444443 read, no star" }),
			msg({ ageMin: 15 * 24 * 60, subject: "Load 444444444 fifteen days old" }),
			msg({ ageMin: 50, from: `Office Desk <${USER}>`, subject: "Sample Invoice PO 7777777" }),
		],
	});
	const w = world({ fake });
	await w.watchdog.check();
	const v = w.watchdog.adminView();
	eq([v.status.result, v.status.waiting, v.status.oldestSince], ["waiting", 2, new Date(NOW - 30 * MIN).toISOString()],
		"§1 unread + starred at 30 and 11 min wait; 9 min, unread only, read + starred, read only, 15 days old and our own mail don't");
	eq(w.watchdog.bannerState(), { on: true, waiting: 2, oldestSince: new Date(NOW - 30 * MIN).toISOString() }, "§1 the banner: the count and the oldest receive time");
	const search = fake.sessions[0].commands.find((c) => c.startsWith("SEARCH"));
	eq(search, "SEARCH UNSEEN FLAGGED SINCE 25-Nov-2026", "§1 the search asks for unread, starred mail since the lookback day (14 days)");
	eq(fake.sessions[0].commands[1], `EXAMINE "RATECONs"`, "§1 the label is opened read-only (EXAMINE)");

	const loose = await startFake({ looseSearch: true, messages: fake.messages.slice(0, 6) });
	const wl = world({ fake: loose });
	await wl.watchdog.check();
	eq(wl.watchdog.adminView().status.waiting, 2, "§1 a search that answers every message is narrowed again by each message's own flags and age");
}

// ------------------------------------------------------------------ §2
async function ingestedChecks() {
	section("§2 already ingested");
	const fake = await startFake({
		messages: [
			msg({ ageMin: 60, subject: "Carrier Load Confirmation - Load 123456789" }),
			msg({ ageMin: 50, subject: "Rate Confirmation", files: ["RateCon_222222222.pdf"] }),
			msg({ ageMin: 45, subject: "Load 333333333 PO 3344556" }),
			msg({ ageMin: 40, subject: "Sample Transport Order #5555555" }),
			msg({ ageMin: 35, subject: "Load 666666666 re-sent" }),
			msg({ ageMin: 20, subject: "Load 999999999 new" }),
		],
	});
	const w = world({ fake, jt: [" #123456789 ", "#222222222", "333333333"], aliases: ["5555555"], archive: ["666666666"] });
	await w.watchdog.check();
	const s = w.watchdog.adminView().status;
	eq([s.waiting, s.oldestSince, s.unreadable, s.note], [1, new Date(NOW - 20 * MIN).toISOString(), 0, null],
		"§2 \"#123456789\" in the sheet, a PDF named for a load, one of two numbers, an alias and an archived load are ingested: only the new load waits");
	eq(w.reads, { jobTracking: 1, aliases: 1, archive: 1 }, "§2 one read of each source when a key is left after Job Tracking and the aliases");

	const both = await startFake({ messages: [msg({ ageMin: 30, subject: "Load 123456789" })] });
	const w2 = world({ fake: both, jt: ["#123456789"], archive: ["666666666"] });
	await w2.watchdog.check();
	eq([w2.watchdog.adminView().status.result, w2.reads.archive], ["ok", 0], "§2 every key in Job Tracking: nothing waits, and the archive is not read");

	const none = await startFake({ messages: [msg({ ageMin: 5 })] });
	const w3 = world({ fake: none, jt: ["#123456789"] });
	await w3.watchdog.check();
	eq(w3.reads, { jobTracking: 0, aliases: 0, archive: 0 }, "§2 nothing old enough: no source is read");

	const { known } = await W.knownKeys(["ab123", "cd456"], { jobTracking: async () => ["#AB123"] });
	eq([known.has("ab123"), known.has("cd456")], [true, false], "§2 the matcher normalizes both sides (\"#AB123\" in the sheet is \"ab123\")");

	const down = await startFake({ messages: [msg({ ageMin: 30, subject: "Load 123456789" })] });
	const w4 = world({ fake: down, jt: ["123456789"], jtFails: true });
	await w4.watchdog.check();
	const s4 = w4.watchdog.adminView().status;
	eq([s4.result, s4.waiting, s4.note], ["waiting", 1, W.JOB_TRACKING_NOTE], "§2 Job Tracking can't be read: the mail counts as waiting, with a note saying so");
	const jtMail = (w4.emails[0] || {}).html || "";
	ok(jtMail.includes(W.JOB_TRACKING_NOTE) && !/no load in Job Tracking matches/.test(jtMail), "§2 ...and its email says Job Tracking couldn't be read, not that no load matches", jtMail);
}

// ------------------------------------------------------------------ §3
async function unreadableChecks() {
	section("§3 unreadable Load ID");
	const fake = await startFake({
		messages: [
			msg({ ageMin: 30, subject: "Rate confirmation attached" }),
			msg({ ageMin: 25, subject: null }),
			msg({ ageMin: 20, subject: "Fwd: paperwork", files: ["scan.pdf"] }),
		],
	});
	const w = world({ fake, jt: ["111111111"] });
	await w.watchdog.check();
	const s = w.watchdog.adminView().status;
	eq([s.result, s.waiting, s.unreadable], ["waiting", 3, 3], "§3 no number in the subject or a PDF's name, or no subject at all: each counts as waiting");

	const many = [];
	for (let i = 0; i < W.MAX_READ + 2; i++) many.push(msg({ ageMin: 200 - i, subject: `Load ${String(700000000 + i)}` }));
	const capped = await startFake({ messages: many });
	const w2 = world({ fake: capped, jt: many.map((m) => m.subject.slice(5)) });
	await w2.watchdog.check();
	const s2 = w2.watchdog.adminView().status;
	eq([s2.waiting, s2.unreadable, s2.oldestSince], [2, 2, new Date(NOW - (200 - W.MAX_READ) * MIN).toISOString()],
		`§3 past the ${W.MAX_READ}-message read cap the headers aren't read, so those mails count as waiting`);
}

// ------------------------------------------------------------------ §4
const ALLOWED = /^(LOGIN|EXAMINE|SEARCH|FETCH|LOGOUT)\b/;
async function flagChecks(fakes) {
	section("§4 no flag change");
	const sessions = fakes.flatMap((f) => f.sessions);
	const commands = sessions.flatMap((s) => s.commands);
	ok(sessions.length >= 8, "§4 the checks above opened sessions on the fake", sessions.length);
	eq(fakes.flatMap((f) => f.flagChanges), [], "§4 across every check in this file, no flag was set or cleared");
	eq(commands.filter((c) => !ALLOWED.test(c)), [], "§4 the only commands sent: LOGIN, EXAMINE, SEARCH, FETCH, LOGOUT");
	// Exactly these two item lists: anything added (a body part, even peeked) fails here.
	const ITEM_LISTS = ["(FLAGS INTERNALDATE)", "(BODY.PEEK[HEADER.FIELDS (SUBJECT FROM)] BODYSTRUCTURE)"];
	const fetches = commands.filter((c) => c.startsWith("FETCH"));
	const itemList = (c) => (/^FETCH [1-9][\d,]* (\(.*\))$/.exec(c) || [])[1] || c;
	eq([...new Set(fetches.map(itemList))].sort(), [...ITEM_LISTS].sort(), "§4 every FETCH asks for exactly (FLAGS INTERNALDATE) or (BODY.PEEK[HEADER.FIELDS (SUBJECT FROM)] BODYSTRUCTURE)");

	const libSrc = fs.readFileSync(LIB_FILE, "utf8");
	const sent = [...libSrc.matchAll(/send\(`([A-Z]+)/g)].map((m) => m[1]);
	eq([...new Set(sent)].sort(), ["EXAMINE", "FETCH", "LOGIN", "SEARCH"], "§4 the library's own commands, read from its source: no SELECT, STORE, COPY, MOVE or EXPUNGE");

	// The recorder catches what it must: a FETCH without .PEEK and a STORE.
	const probe = await startFake({ messages: [msg()] });
	const sock = net.connect(probe.port, "127.0.0.1");
	await new Promise((resolve) => sock.once("data", resolve));
	const lines = ["p1 LOGIN \"a\" \"b\"", "p2 EXAMINE \"RATECONs\"", "p3 FETCH 1 (BODY[HEADER.FIELDS (SUBJECT)])", "p4 STORE 1 -FLAGS (\\Flagged)", "p5 LOGOUT"];
	await new Promise((resolve) => { sock.on("close", resolve); sock.write(lines.map((l) => `${l}\r\n`).join("")); });
	eq(probe.flagChanges.map((c) => c.flag), ["\\Seen", "-\\Flagged"], "§4 the fake's recorder itself catches a FETCH without .PEEK and a STORE");
}

// ------------------------------------------------------------------ §5
async function alertChecks() {
	section("§5 one email per stall");
	const fake = await startFake({ messages: [msg({ ageMin: 34, subject: "Carrier Load Confirmation - Load 818181818" })] });
	const w = world({ fake });
	await w.watchdog.check();
	eq(w.emails.length, 1, "§5 a stall sends one email");
	const mail = w.emails[0] || { to: "", subject: "", html: "" };
	eq([mail.to, mail.subject], [MAIL_TO, "Rate-con ingestion stalled: 1 email waiting"], "§5 ...to the alert mailbox, a count in its subject");
	ok(/<b>A rate-con email has waited 34 min in the RATECONs label\.<\/b>/.test(mail.html), "§5 ...the wait in its body", mail.html);
	ok(/still unread, and no load in Job Tracking matches it\./.test(mail.html) && !mail.html.includes(W.JOB_TRACKING_NOTE), "§5 ...and, Job Tracking read, that no load matches it", mail.html);
	ok(!/818181818|broker\.example|Load Confirmation|Load Desk/.test(`${mail.subject}${mail.html}`), "§5 ...and never a subject, a sender or a load number");
	ok(w.notified.includes(W.NOTIFY_DOMAIN), "§5 open screens are told (notifyChange)", w.notified);
	eq(w.watchdog.bannerState().waiting, 1, "§5 the banner shows the stall");
	const row = ledgerRow(w);
	ok(row && row.emailed_at && row.alerted_at && !row.resolved_at, "§5 the ledger holds the open stall, emailed", row);

	w.now += 5 * MIN;
	fake.messages.push(msg({ ageMin: 15, subject: "Load 828282828" }));
	await w.watchdog.check();
	eq([w.emails.length, w.watchdog.bannerState().waiting], [1, 2], "§5 later checks of the same stall, a second mail waiting too: no second email");

	const told = w.notified.length;
	for (const m of fake.messages) m.seen = true;
	w.now += 5 * MIN;
	await w.watchdog.check();
	eq([w.watchdog.adminView().status.result, w.watchdog.bannerState()], ["ok", { on: true, waiting: 0, oldestSince: null }], "§5 n8n catches up: the banner clears by itself");
	ok(ledgerRow(w).resolved_at, "§5 ...and so does the stall in the ledger");
	ok(w.notified.length > told, "§5 ...and open screens are told");

	// Back within the hour of the email: the same stall.
	fake.messages.push(msg({ ageMin: 12, subject: "Load 838383838" }));
	w.now += 10 * MIN;
	await w.watchdog.check();
	eq([w.emails.length, w.watchdog.bannerState().waiting], [1, 1], "§5 a stall back within the hour is the same stall: banner, no second email");
	for (const m of fake.messages) m.seen = true;
	w.now += 5 * MIN;
	await w.watchdog.check();
	fake.now = NOW + 3 * 60 * MIN;
	w.now = NOW + 3 * 60 * MIN;
	fake.messages.push(msg({ ageMin: 15, subject: "Load 848484848" }));
	await w.watchdog.check();
	eq(w.emails.length, 2, "§5 a new stall hours later: one new email");

	section("§5 a failed email, and no mailbox");
	const f2 = await startFake({ messages: [msg({ ageMin: 30 })] });
	const w2 = world({ fake: f2 });
	w2.sendOk = false;
	await w2.watchdog.check();
	const r1 = ledgerRow(w2);
	eq([w2.emails.length, Boolean(r1.emailed_at), Boolean(r1.alerted_at)], [1, false, true], "§5 the email fails: tried once, still owed, the banner counts as told");
	w2.now += 5 * MIN;
	await w2.watchdog.check();
	eq(w2.emails.length, 1, "§5 ...not retried 5 minutes later (the backoff waits 15)");
	w2.sendOk = true;
	w2.now += 11 * MIN;
	await w2.watchdog.check();
	eq([w2.emails.length, Boolean(ledgerRow(w2).emailed_at)], [2, true], "§5 ...retried at its slot, and sent");
	w2.now += 20 * MIN;
	await w2.watchdog.check();
	eq(w2.emails.length, 2, "§5 ...then never again for this stall");

	const f3 = await startFake({ messages: [msg({ ageMin: 30 })] });
	const w3 = world({ fake: f3, mailTo: "" });
	await w3.watchdog.check();
	eq([w3.emails.length, ledgerRow(w3).email_skipped, w3.watchdog.bannerState().waiting], [0, "no_recipient", 1], "§5 no mailbox to send to: no email, the banner still shows");
}

// ------------------------------------------------------------------ §6
async function offChecks() {
	section("§6 switch off: no connection");
	const fake = await startFake({ messages: [msg({ ageMin: 30 })] });
	const before = dials.length;
	const off = world({ fake, on: false });
	await off.watchdog.check();
	eq([dials.length - before, fake.sessions.length], [0, 0], "§6 the switch off (the default): no connection at all");
	eq([off.watchdog.adminView().blocked, off.watchdog.adminView().status, off.watchdog.bannerState()], ["off", null, { on: false, waiting: 0, oldestSince: null }],
		"§6 ...the status says why, and there is no banner");
	eq(W.readSettings(off.db).enabled, false, "§6 ...and the stored switch reads off");

	const env = world({ fake, on: true, envOff: true });
	await env.watchdog.check();
	eq([dials.length - before, env.watchdog.adminView().blocked], [0, "env_off"], "§6 the server's emergency off wins over the switch: no connection");

	const nologin = world({ fake, on: true, creds: false });
	await nologin.watchdog.check();
	eq([dials.length - before, nologin.watchdog.adminView().blocked, nologin.watchdog.adminView().mailboxConfigured], [0, "no_mailbox", false],
		"§6 no mailbox login: no connection, and the status says so");

	const timers = [];
	const fakeTimer = (kind) => (fn, ms) => { timers.push([kind, ms]); return { unref() {} }; };
	off.watchdog.start({ setInterval: fakeTimer("every"), setTimeout: fakeTimer("after") });
	eq(timers, [["after", 60 * 1000], ["every", W.CHECK_EVERY_MS]], "§6 the job: a first check after a minute, then every 5 minutes (each tick asks the switch first)");

	// On, a stall shows; turned off, the banner clears at once.
	const w = world({ fake });
	await w.watchdog.check();
	eq(w.watchdog.bannerState().waiting, 1, "§6 on: the stall shows");
	setSwitch(w.db, false);
	await w.watchdog.check();
	eq([w.watchdog.bannerState(), dials.length - before], [{ on: false, waiting: 0, oldestSince: null }, 1], "§6 switched off: the banner clears, and that check opened nothing");
	ok(ledgerRow(w).resolved_at, "§6 ...and the open stall closes");
	eq(w.emails.length, 1, "§6 (the stall before it was emailed once)");
	w.now += 20 * MIN;
	setSwitch(w.db, true);
	await w.watchdog.check();
	eq([w.watchdog.bannerState().waiting, w.emails.length], [1, 1], "§6 on again within the hour, the same mail waiting: the same stall, banner but no second email");
	setSwitch(w.db, false);
	await w.watchdog.check();
	w.now += 3 * 60 * MIN;
	fake.now = w.now;
	setSwitch(w.db, true);
	await w.watchdog.check();
	eq([w.watchdog.bannerState().waiting, w.emails.length], [1, 2], "§6 on again hours later with a mail waiting: a new stall, and its own email");
}

// ------------------------------------------------------------------ §7
async function failureChecks() {
	section("§7 IMAP failure reads \"couldn't check\"");
	const cases = [
		["a refused login", { loginOk: false }, "login"],
		["a label that won't open", { examineOk: false }, "examine"],
		["no greeting", { silent: true }, "timeout"],
		["a connection dropped at the search", { dropAt: "SEARCH" }, "search"],
		["an EXPUNGE mid-check", { expungeOn: "SEARCH" }, "changed"],
		["a FETCH that leaves a message out", { omitFetch: [1] }, "flags"],
	];
	for (const [label, opts, stage] of cases) {
		const fake = await startFake({ messages: [msg({ ageMin: 30 })], ...opts });
		const w = world({ fake });
		await w.watchdog.check();
		const s = w.watchdog.adminView().status;
		eq([s.result, s.reason, w.watchdog.bannerState().waiting], ["failed", W.FAIL_TEXT[stage], 0], `§7 ${label}: "failed", ${JSON.stringify(W.FAIL_TEXT[stage])}`);
	}
	const gone = net.createServer();
	await new Promise((resolve) => gone.listen(0, "127.0.0.1", resolve));
	const port = gone.address().port;
	await new Promise((resolve) => gone.close(resolve));
	const w = world({});
	target = port;
	await w.watchdog.check();
	eq([w.watchdog.adminView().status.result, w.watchdog.adminView().status.reason], ["failed", W.FAIL_TEXT.connect], "§7 a closed port: \"failed\", the mailbox could not be reached");

	// A good check saw a stall, then the mailbox fails: the status says so, the banner keeps the stall.
	const fake = await startFake({ messages: [msg({ ageMin: 30 })] });
	const w2 = world({ fake });
	await w2.watchdog.check();
	fake.loginOk = false;
	w2.now += 5 * MIN;
	await w2.watchdog.check();
	eq([w2.watchdog.adminView().status.result, w2.watchdog.bannerState().waiting], ["failed", 1], "§7 after a stall was seen, a failed check reads \"failed\" and the banner keeps the stall");
	ok(!w2.log.lines.some((l) => /111111111|broker\.example|Load Confirmation/.test(l)), "§7 no log line holds a subject, a sender or a load number", w2.log.lines);

	section("§7 refused sign-ins slow the timer to hourly");
	const refused = await startFake({ messages: [msg({ ageMin: 30 })], loginOk: false });
	const w3 = world({ fake: refused });
	const sessions = () => refused.sessions.length;
	const tickAt = async (min) => { w3.now = NOW + min * MIN; const p = w3.watchdog.tick(); if (p) await p; return p !== null; };
	eq([await tickAt(0), await tickAt(5), await tickAt(10), sessions(), w3.watchdog.adminView().status.hourly], [true, true, true, 3, true],
		`§7 ${W.LOGIN_FAILURE_LIMIT} refused sign-ins in a row, each its own check: the status says it now checks hourly`);
	eq([await tickAt(15), await tickAt(65), sessions()], [false, false, 3], "§7 ...the 5-minute ticks after that open nothing");
	eq([await tickAt(70), sessions(), w3.watchdog.adminView().status.result], [true, 4, "failed"], "§7 ...until an hour after the last try, which still reads \"failed\"");
	setSwitch(w3.db, false);
	eq([await tickAt(72), sessions(), w3.watchdog.adminView().blocked], [true, 4, "off"], "§7 switched off: that tick runs, opens nothing and stands down");
	setSwitch(w3.db, true);
	eq([await tickAt(75), await tickAt(80), sessions(), w3.watchdog.adminView().status.hourly], [true, true, 6, false], "§7 on again: every 5 minutes, the count starts over");
	refused.loginOk = true;
	await tickAt(85);
	refused.loginOk = false;
	eq([await tickAt(90), await tickAt(95), sessions(), w3.watchdog.adminView().status.hourly], [true, true, 9, false], "§7 a good check between refusals starts the count over");
	const other = await startFake({ messages: [], examineOk: false });
	const w4 = world({ fake: other });
	for (const min of [0, 5, 10, 15]) { w4.now = NOW + min * MIN; const p = w4.watchdog.tick(); if (p) await p; }
	eq([other.sessions.length, w4.watchdog.adminView().status.hourly], [4, false], "§7 other failures (a label that won't open) keep the 5-minute checks");
}

// ------------------------------------------------------------------ §8
async function routeChecks() {
	section("§8 the routes");
	const fake = await startFake({ messages: [] });
	const w = world({ fake, on: false });
	const H = liftInto(w.db, quietLog());
	const audits = () => w.db.prepare("SELECT action, entity, entity_id, details, username FROM audit_trail ORDER BY id").all();
	// The routes as server.js mounts them, with server.js's own logAudit.
	const db = w.db;
	const wd = W.create({
		db, credentials: () => ({ user: USER, pass: PASS }), mailbox: "RATECONs", selfAddress: () => USER,
		loadIdSources: { jobTracking: async () => [] }, notifyChange: (d) => w.notified.push(d), logAudit: H.logAudit, log: quietLog(), clock: () => w.now,
		imapTimeoutMs: 1500,
	});
	const app = express();
	app.use(express.json());
	app.use((req, res, next) => {
		const u = req.headers["x-test-user"];
		req.session = u ? { user: JSON.parse(u) } : {};
		next();
	});
	const registered = [];
	const spy = {};
	for (const verb of ["get", "put", "post", "delete", "patch", "use"]) spy[verb] = (p, ...h) => { registered.push(`${verb.toUpperCase()} ${p}`); return app[verb](p, ...h); };
	wd.mount(spy, { requireRole: H.requireRole, refuseCrossOrigin: H.refuseCrossOrigin });
	eq(registered, [`GET ${W.STATUS_PATH}`, `GET ${W.ADMIN_PATH}`, `PUT ${W.SETTINGS_PATH}`], "§8 three routes: the banner, the status, the switch");
	const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
	const base = `http://127.0.0.1:${server.address().port}`;
	const SA = { id: 1, username: "made_up_admin", role: "Super Admin" };
	const DISP = { id: 2, username: "made_up_dispatch", role: "Dispatcher" };
	const DRIVER = { id: 3, username: "made_up_driver", role: "Driver", driverName: "Made Up Driver" };
	const INVESTOR = { id: 4, username: "made_up_investor", role: "Investor" };
	const call = async (method, url, { user = null, headers = {}, body } = {}) => {
		const h = { ...headers };
		if (user) h["x-test-user"] = JSON.stringify(user);
		if (body !== undefined) h["content-type"] = "application/json";
		if (method !== "GET" && !Object.keys(h).some((k) => k.toLowerCase() === "x-requested-with")) h["X-Requested-With"] = "XMLHttpRequest";
		const resp = await realFetch(`${base}${url}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
		const text = await resp.text();
		let json = null;
		try { json = JSON.parse(text); } catch { json = null; }
		return { status: resp.status, json };
	};
	try {
		const banner = [];
		for (const u of [SA, DISP, DRIVER, INVESTOR, null]) banner.push((await call("GET", W.STATUS_PATH, { user: u })).status);
		eq(banner, [200, 200, 403, 403, 401], "§8 the banner: Super Admin and Dispatcher 200; Driver and Investor 403; signed out 401");
		eq(Object.keys((await call("GET", W.STATUS_PATH, { user: DISP })).json || {}), ["on", "waiting", "oldestSince"], "§8 ...its answer holds three keys: no subject, sender or load number");
		const status = [];
		for (const u of [SA, DISP, null]) status.push((await call("GET", W.ADMIN_PATH, { user: u })).status);
		eq(status, [200, 403, 401], "§8 the status: Super Admin only");
		const first = await call("GET", W.ADMIN_PATH, { user: SA });
		eq([first.json.settings.enabled, first.json.blocked], [false, "off"], "§8 ...off until a Super Admin turns it on");

		const refused = [];
		for (const u of [DISP, DRIVER, INVESTOR, null]) refused.push((await call("PUT", W.SETTINGS_PATH, { user: u, body: { enabled: true } })).status);
		eq(refused, [403, 403, 403, 401], "§8 PUT the switch: a Dispatcher, Driver or Investor 403, signed out 401");
		const noXrw = await call("PUT", W.SETTINGS_PATH, { user: SA, body: { enabled: true }, headers: { "X-Requested-With": "" } });
		const cross = await call("PUT", W.SETTINGS_PATH, { user: SA, body: { enabled: true }, headers: { "sec-fetch-site": "cross-site" } });
		eq([noXrw.status, noXrw.json && noXrw.json.code, cross.status, cross.json && cross.json.code], [403, "CSRF_HEADER_REQUIRED", 403, "CROSS_SITE_REFUSED"],
			"§8 ...without X-Requested-With, or cross-site: 403");
		const bad = [];
		for (const body of [{}, { enabled: "true" }, { enabled: 1 }, { enabled: null }, { enabled: true, extra: true }, [true]]) {
			const r = await call("PUT", W.SETTINGS_PATH, { user: SA, body });
			bad.push([r.status, r.json && r.json.code]);
		}
		eq(bad, Array(6).fill([400, "INVALID_SETTINGS"]), "§8 ...anything but { enabled: true | false }: 400");
		eq([audits().length, W.readSettings(db).enabled], [0, false], "§8 ...and no refusal wrote the switch or an audit row");

		const dialsBefore = dials.length;
		const notifiedBefore = w.notified.length;
		const onRes = await call("PUT", W.SETTINGS_PATH, { user: SA, body: { enabled: true } });
		eq([onRes.status, onRes.json.changed, onRes.json.settings.enabled, onRes.json.settings.updatedBy], [200, true, true, "made_up_admin"], "§8 a Super Admin turns it on");
		await wd.check();
		eq(dials.length - dialsBefore, 1, "§8 ...which checks the mailbox at once");
		eq(wd.adminView().status.result, "ok", "§8 ...and the status shows that check");
		ok(w.notified.length > notifiedBefore, "§8 ...and open screens are told");
		const again = await call("PUT", W.SETTINGS_PATH, { user: SA, body: { enabled: true } });
		eq([again.status, again.json.changed], [200, false], "§8 the same value again: nothing changes");
		const offRes = await call("PUT", W.SETTINGS_PATH, { user: SA, body: { enabled: false } });
		eq([offRes.status, offRes.json.changed, offRes.json.blocked], [200, true, "off"], "§8 turned off");
		eq(audits(), [
			{ action: "ratecon_stall_watchdog_settings", entity: "app_settings", entity_id: W.SETTINGS_KEY, details: "Rate-con stall watchdog: off -> on", username: "made_up_admin" },
			{ action: "ratecon_stall_watchdog_settings", entity: "app_settings", entity_id: W.SETTINGS_KEY, details: "Rate-con stall watchdog: on -> off", username: "made_up_admin" },
		], "§8 one audit row per change, none for the repeat");
	} finally {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(() => resolve()));
	}
}

// ------------------------------------------------------------------ §9
const BLOCK_START = "// <ratecon-stall-watchdog-wiring>";
const BLOCK_END = "// </ratecon-stall-watchdog-wiring>";
async function wiringChecks() {
	section("§9 the server.js wiring");
	const once = SRC.split(BLOCK_START).length === 2 && SRC.split(BLOCK_END).length === 2 && SRC.indexOf(BLOCK_END) > SRC.indexOf(BLOCK_START);
	if (!ok(once, "§9 server.js has one <ratecon-stall-watchdog-wiring> block")) return;
	const BLOCK = SRC.slice(SRC.indexOf(BLOCK_START), SRC.indexOf(BLOCK_END) + BLOCK_END.length);
	ok(SRC.indexOf(BLOCK_END) < SRC.indexOf('\napp.get("*", '), "§9 ...above the SPA catch-all");

	const run = ({ env = {}, replica = null, jobs = false } = {}) => {
		const db = makeDb();
		setSwitch(db, true);
		const seen = { deps: null, started: null, routes: [], jobsAsked: [] };
		const real = serverRequire("./lib/ratecon-stall-watchdog");
		const spied = { ...real, create: (deps) => { seen.deps = deps; const made = real.create(deps); return { ...made, start: (t) => { seen.started = Object.keys(t).sort(); return true; } }; } };
		const H = liftInto(db, quietLog());
		const app = {};
		for (const verb of ["get", "put", "post", "delete", "patch", "use"]) app[verb] = (p) => seen.routes.push(`${verb.toUpperCase()} ${p}`);
		const scope = {
			require: (p) => (p === "./lib/ratecon-stall-watchdog" ? spied : serverRequire(p)),
			db,
			process: { env: { ...env } },
			console: quietLog(),
			REPLICA: replica,
			RATECON_RECONCILE_MAILBOX: "RATECONs",
			RATECON_RECONCILE_SCAN_FILENAMES: true,
			getJobTrackingCached: async () => ({ headers: ["Load ID", "Job Status"], data: [{ "Load ID": "#123456789", "Job Status": "Cancelled" }, { "Load ID": "", "Job Status": "" }] }),
			getArchiveLoadIdsCached: async () => ["606060606"],
			alertChannels,
			sendEmail: async () => true,
			notifyChange: () => {},
			logAudit: H.logAudit,
			requireRole: H.requireRole,
			refuseCrossOrigin: H.refuseCrossOrigin,
			startsJob: (name) => { seen.jobsAsked.push(name); return jobs; },
			setInterval: () => ({ unref() {} }),
			setTimeout: () => ({ unref() {} }),
			app,
		};
		const out = new Function(...Object.keys(scope), `${BLOCK}\nreturn { rateconStallWatchdog };`)(...Object.values(scope));
		return { db, seen, out };
	};
	const gmail = { GMAIL_USER: USER, GMAIL_APP_PASSWORD: PASS };
	const plain = run({ env: gmail });
	eq(plain.seen.routes, [`GET ${W.STATUS_PATH}`, `GET ${W.ADMIN_PATH}`, `PUT ${W.SETTINGS_PATH}`], "§9 the block mounts the three routes");
	eq([plain.out.rateconStallWatchdog.blockedReason(), plain.seen.deps.mailbox, plain.seen.deps.scanFilenames], [null, "RATECONs", true],
		"§9 with GMAIL_* and the switch on it would check, the reconcile job's label and file-name rule");
	eq([plain.seen.jobsAsked, plain.seen.started], [["rate-con stall watchdog"], null], "§9 startsJob() says no (an import or a replica): no job starts");
	const ids = await plain.seen.deps.loadIdSources.jobTracking();
	eq(ids, ["#123456789", ""], "§9 Job Tracking's every row, a cancelled one too");
	eq([await plain.seen.deps.loadIdSources.archive(), plain.seen.deps.selfAddress()], [["606060606"], USER], "§9 the archive source, and the mailbox's own address as self");
	ok(plain.db.prepare("SELECT name FROM sqlite_master WHERE name = ?").get(W.LEDGER), "§9 the ledger table is made at start");
	const jobs = run({ env: gmail, jobs: true });
	eq(jobs.seen.started, ["setInterval", "setTimeout"], "§9 startsJob() says yes: the job starts with the server's timers");
	for (const v of ["false", "0", "no", "OFF", " off "]) {
		eq(run({ env: { ...gmail, RATECON_STALL_WATCHDOG_ENABLED: v } }).out.rateconStallWatchdog.blockedReason(), "env_off", `§9 RATECON_STALL_WATCHDOG_ENABLED=${JSON.stringify(v)}: the emergency off`);
	}
	for (const v of ["true", "", "1"]) {
		eq(run({ env: { ...gmail, RATECON_STALL_WATCHDOG_ENABLED: v } }).out.rateconStallWatchdog.blockedReason(), null, `§9 RATECON_STALL_WATCHDOG_ENABLED=${JSON.stringify(v)}: the in-app switch decides`);
	}
	eq(run({ env: gmail, replica: { off() {} } }).out.rateconStallWatchdog.blockedReason(), "no_mailbox", "§9 a replica: no mailbox login");
	eq(run({ env: { GMAIL_USER: USER } }).out.rateconStallWatchdog.blockedReason(), "no_mailbox", "§9 no GMAIL_APP_PASSWORD: no mailbox login");
}

// ------------------------------------------------------------------ §10
async function clientChecks() {
	section("§10 the banner's words");
	const C = await import(pathToFileURL(CLIENT_LIB).href);
	eq([C.BANNER_URL, C.ADMIN_URL, C.SETTINGS_URL, C.CHANGED_EVENT], [W.STATUS_PATH, W.ADMIN_PATH, W.SETTINGS_PATH, `${W.NOTIFY_DOMAIN}:changed`], "§10 the client asks the server's own paths and hears its event");
	const at = (min) => C.readBanner({ on: true, waiting: 1, oldestSince: new Date(NOW - min * MIN).toISOString() });
	eq(C.bannerView(at(34), NOW), { title: "A rate con is waiting", message: "A rate con has waited 34 min. Add it from the Job Board, or check n8n." }, "§10 one waiting");
	eq(C.bannerView({ ...C.readBanner({ on: true, waiting: 3, oldestSince: new Date(NOW - 125 * MIN).toISOString() }) }, NOW).message,
		"3 rate cons are waiting; the oldest has waited 2 h 5 min. Add them from the Job Board, or check n8n.", "§10 three waiting, the oldest over two hours");
	eq(C.bannerView(C.readBanner({ on: true, waiting: 1, oldestSince: null }), NOW).message, "A rate con has waited over 10 min. Add it from the Job Board, or check n8n.", "§10 the oldest time unknown");
	eq([C.bannerView(C.readBanner({ on: true, waiting: 0 }), NOW), C.bannerView(C.readBanner({ on: false, waiting: 2 }), NOW), C.bannerView(C.readBanner(null), NOW)], [null, null, null],
		"§10 nothing waiting, the watchdog off, or no answer: no banner");
	eq(C.readBanner({ on: true, waiting: 2, oldestSince: "2026-12-09T17:00:00.000Z", subject: "x", from: "y", loadIds: ["1"] }), { on: true, waiting: 2, oldestMs: Date.parse("2026-12-09T17:00:00.000Z") },
		"§10 the page keeps only the count and the oldest time");
	eq(Object.keys(C.BLOCKED_TEXT).sort(), ["env_off", "no_mailbox", "off"], "§10 a sentence for each reason the server gives for not checking");
	eq([C.PANEL_POLL_MS, C.BANNER_POLL_MS], [W.CHECK_EVERY_MS, W.CHECK_EVERY_MS], "§10 the panel and the banner ask as often as the server checks");
	ok(C.HOURLY_TEXT.startsWith(`After ${W.LOGIN_FAILURE_LIMIT} refused sign-ins`) && W.SLOW_CHECK_EVERY_MS === 60 * MIN, "§10 the hourly line names the server's own limit", C.HOURLY_TEXT);
	eq([C.resultText({ result: "failed", reason: W.FAIL_TEXT.login }), C.resultText({ result: "ok" }), C.resultText({ result: "waiting", waiting: 2 }), C.resultText(null)],
		[`Couldn't check: ${W.FAIL_TEXT.login}`, "OK: nothing waiting.", "2 waiting.", "Not checked yet."], "§10 the status line: a failed check never reads OK");
}

// ------------------------------------------------------------------ the pure helpers
function helperChecks() {
	section("§0 the helpers");
	eq(W.parseInternalDate("05-Mar-2026 14:21:09 +0000"), Date.UTC(2026, 2, 5, 14, 21, 9), "§0 INTERNALDATE in UTC");
	eq(W.parseInternalDate(" 5-Mar-2026 09:21:09 -0500"), Date.UTC(2026, 2, 5, 14, 21, 9), "§0 INTERNALDATE with a space-padded day and an offset");
	eq([W.parseInternalDate("yesterday"), W.parseInternalDate("05-Foo-2026 14:21:09 +0000")], [null, null], "§0 an INTERNALDATE that doesn't read is null");
	eq(W.imapSinceDate(new Date(Date.UTC(2026, 10, 5, 23, 0, 0))), "05-Nov-2026", "§0 SINCE's day, from UTC parts");
	eq([W.waitText(34 * MIN), W.waitText(125 * MIN)], ["34 min", "2 h 5 min"], "§0 the wait, in words");
	eq([W.settingsPatch({ enabled: true }), W.settingsPatch({ enabled: false }).enabled], [{ enabled: true }, false], "§0 a switch body");
}

(async () => {
	try {
		helperChecks();
		await waitingChecks();
		await ingestedChecks();
		await unreadableChecks();
		await alertChecks();
		await offChecks();
		await failureChecks();
		await routeChecks();
		await flagChecks(allFakes.slice());
		await wiringChecks();
		await clientChecks();
	} catch (e) {
		failures.push(`runner threw: ${e && e.stack ? e.stack : e}`);
	} finally {
		tls.connect = realConnect;
		globalThis.fetch = realFetch;
		await closeFakes();
	}
	console.log(`\n${pass} passed, ${failures.length} failed`);
	if (failures.length) {
		for (const f of failures) console.log(`FAIL ${f}`);
		process.exit(1);
	}
	process.exit(0);
})();
