"use strict";
// C.H. ROBINSON PLAN EMAILS: C.H. Robinson emails the company inbox a "plan" whose subject is
// a driver's nickname and whose body starts with the load number and its instruction
// ("<load>-LIVE LOAD IN <city> TODAY ..."). This job reads the inbox, matches each plan to a
// driver through a Super Admin's nickname list, and, while its switch is On, assigns the load
// through the dashboard's own assign route and keeps the instruction line as a note the
// assigned driver sees on the load. Anything it can't be sure of is left to a person.
//
// The switch (app_settings, Super Admin, audited), off until one is set:
//   off      nothing is read.
//   preview  the inbox is read every POLL_MS and each email is recorded with what On would
//            do, or why it would leave it: nothing is assigned, no note is kept or shown, no
//            notice or audit row is written. Data issues lists the records.
//   on       the same reading; an email that passes every rule assigns its load and keeps
//            its note; any other plan email gets one Super Admin notice.
//
// Gmail is only read: one IMAP session per poll with EXAMINE, UID SEARCH and UID FETCH of
// BODY.PEEK (never SELECT, STORE, COPY, MOVE, EXPUNGE or APPEND), so no label, flag or read
// mark changes. Email text is data: it is matched, never followed, and kept and shown as
// plain text only. Logs carry counts and codes, never an address, a subject or email text.

const crypto = require("crypto");
const tls = require("tls");
const brokerContact = require("./broker-contact");
const chrEvents = require("./chr-events");
const driverInstructions = require("./driver-instructions");
const { routeLoadId } = require("./driver-instructions-runtime");
const { createImapReader, parseFetchResponse, parseFromAddress } = require("./ratecon-reconcile");
const { parseMessage, parseHeaders, decodeWords } = require("./mime-read");

const SETTINGS_KEY = "chrPlanEmail.mode";
const MODES = Object.freeze(["off", "preview", "on"]);
const ADMIN_PATH = "/api/admin/chr-plan-email";
const MODE_PATH = `${ADMIN_PATH}/mode`;
const NICKNAMES_PATH = `${ADMIN_PATH}/nicknames`;
const DRIVER_NOTE_PATH = "/api/driver/loads/:loadId/plan-note";
const CHANGED_EVENT = "chr-plan-email:changed";
const NOTICE_TITLE = "C.H. Robinson plan email";
const NOTE_LABEL = "From the C.H. Robinson plan email";
// The account the job's assigns and notes are recorded under: no person, no session.
const SYSTEM_ACTOR = Object.freeze({ id: 0, username: "system: C.H. Robinson plan email", role: "system" });
// POST /api/dispatch reads req[Symbol.for(DISPATCH_MARK)] === true as "never replace a driver".
// Only server code can set it: no request body, query or header can carry a Symbol key.
const DISPATCH_MARK = "logisx.dispatchOnlyUnassigned";
const SYSTEM_REQ = Object.freeze({ session: Object.freeze({ user: SYSTEM_ACTOR }) });

const MIN_MS = 60 * 1000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;
// Every 5 minutes, as the rate-con instructions Drive sweep and the automatic invoices' watch run.
const POLL_MS = 5 * MIN_MS;
const BOOT_DELAY_MS = 2 * MIN_MS;
// A plan is for today or tomorrow: older mail is never acted on, and On acts only on mail
// that arrived after it was switched on.
const LOOKBACK_MS = DAY_MS;
// The mailbox also sends invoices: a refused login pauses reading so it isn't tried every poll.
const LOGIN_PAUSE_MS = HOUR_MS;
// A claim this old never finished: its process stopped mid-assign.
const INTERRUPTED_AFTER_MS = 30 * MIN_MS;
const LIST_DAYS = 14;
const LIST_MAX = 200;
const NOTICES_PER_RUN = 5;

const MAILBOX = "INBOX";
const READ_TIMEOUT_MS = 60 * 1000;
const MAX_HEADERS = 100;
const MAX_BODIES = 30;
const BODY_BYTES = 64 * 1024;
const MAX_READER_BYTES = 8 * 1024 * 1024;
const HEADER_FIELDS = "FROM SUBJECT DATE MESSAGE-ID IN-REPLY-TO REFERENCES AUTHENTICATION-RESULTS";
const HEADER_ITEMS = `(UID INTERNALDATE BODY.PEEK[HEADER.FIELDS (${HEADER_FIELDS})])`;

const SUBJECT_MAX = 160;
const LINE_MAX = 300;
const TEXT_MAX = 16 * 1024;
const HEADER_MAX = 64 * 1024;
const AUTH_MAX = 4096;
const MESSAGE_KEY_MAX = 250;
const NICKNAME_MAX = 20;

const OUTCOMES = Object.freeze(["assigned", "would_assign", "skipped", "next_load_reply", "ignored", "working", "failed"]);
const FLAGGED = new Set(["skipped", "next_load_reply", "failed"]);

// What Data issues and a notice say for each reason. Ignored ones are counted, never flagged.
const REASONS = Object.freeze({
	sender_unverified: "Gmail could not confirm the email came from C.H. Robinson.",
	protected_number: "It holds a number the app never stores or shows, so nothing of it was kept.",
	thread_reply: "A reply in an email thread: revisions stay with a person.",
	next_load_reply: "A reply in an email thread that reads like the next load's plan: replies are never assigned.",
	unknown_nickname: "The subject is not exactly one nickname on the list.",
	first_line_shape: "The email does not start with a 9-digit load number and its instruction.",
	quoted_text: "The email holds quoted or forwarded text.",
	other_load_number: "The email names more than one load number.",
	cancel_or_revision: "The email says cancel, new plan or revised.",
	question: "The email asks a question.",
	line_not_allowed: "The first line holds something drivers aren't shown (a contact, a link, an amount, a long number or redirect wording).",
	driver_no_account: "The listed driver has no Driver account.",
	load_not_found: "The load is not on Job Tracking, or it was cancelled or removed.",
	not_chr_load: "The load on Job Tracking is not a C.H. Robinson load.",
	load_has_driver: "The load already has a driver.",
	load_not_open: "The load is not Unassigned.",
	second_plan: "A plan for this load was already applied.",
	time_off: "The driver has approved time off on the load's dates.",
	time_off_unchecked: "The driver's time off could not be checked.",
	assign_refused: "The dashboard's assign refused it.",
	assign_failed: "The assign did not finish: check the load by hand.",
	interrupted: "The assign was interrupted: check the load by hand.",
	automatic_request: "A C.H. Robinson automatic request.",
	not_plan: "Not a plan email.",
	not_chr_sender: "Not from a C.H. Robinson address.",
});
const IGNORED_REASONS = Object.freeze(["automatic_request", "not_plan", "not_chr_sender"]);

// C.H. Robinson's own request emails: left alone without a notice.
const AUTOMATIC_SUBJECT_RES = Object.freeze([
	/\btracking needed for\b/i,
	/\bdeparture time request\b/i,
	/\bneed driver information for\b/i,
	/\barrival update request\b/i,
]);
const REPLY_PREFIX_RE = /^(?:re|fw|fwd)[ \t]{0,3}(?:\[\d{1,3}\])?[ \t]{0,3}:[ \t]{0,3}/i;
// The body's first line: one 9-digit load number, then its instruction.
const FIRST_LINE_RE = /^(\d{9})(?!\d)(?:[ \t]{0,3}[-\u2010-\u2015\u2212][ \t]{0,3}|[ \t]{1,3})(\S[^\n]{0,4000})$/;
const LOAD_NUMBER_RE = /(?<!\d)\d{9}(?!\d)/g;
const LEADING_LOAD_RE = /^\d{9}(?!\d)/;
const CANCEL_WORDS_RE = /\bcancel|\bnew[ \t]{1,5}plan\b|\brevis(?:e|ed|es|ion|ions)\b/i;
// A link's "?" or digits are no question and no load number.
const URL_RE = /\bhttps?:\/\/[^\s<>"]{1,2000}|\bwww\.[^\s<>"]{1,2000}|<(?:https?:|mailto:)[^\s<>]{1,2000}>/gi;
// Where quoted or forwarded history starts: a reply's own text ends there, and a plan that
// holds one is left to a person.
const QUOTE_LINE_RE = /^(?:>|-{2,8}[ \t]{0,3}original message|_{8,200}|from:[ \t]|sent:[ \t]|on [^\n]{1,200} wrote:$)/i;
// A link or a bare web or email domain: never shown to a driver.
const LINK_RE = /\bhttps?:|\bwww\./i;
const BARE_DOMAIN_RE = /(?<![A-Za-z0-9@.-])(?:[A-Za-z0-9-]{1,63}\.){1,6}(?:com|net|org|edu|gov|mil|us|io|co|biz|info|ca|mx|uk|app|dev|me|ai|xyz)(?![A-Za-z0-9-])/i;
const NICKNAME_RE = /^[A-Z][A-Z .'-]{0,18}[A-Z.]$/;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}\.){1,4}[a-z]{2,24}$/i;
const IMAP_DATE_RE = /^\d{1,2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{4}$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const GREETING_RE = /^\* (?:OK|NO|BAD|BYE|PREAUTH)\b/i;

const SCHEMA_SQL = `
	CREATE TABLE IF NOT EXISTS chr_plan_email_nicknames (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		nickname TEXT NOT NULL UNIQUE,
		driver_name TEXT NOT NULL,
		created_by TEXT NOT NULL DEFAULT '',
		created_at TEXT NOT NULL
	);
	CREATE TABLE IF NOT EXISTS chr_plan_emails (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		message_key TEXT NOT NULL UNIQUE,
		mode TEXT NOT NULL,
		received_at TEXT NOT NULL DEFAULT '',
		subject TEXT NOT NULL DEFAULT '',
		load_id TEXT NOT NULL DEFAULT '',
		driver_name TEXT NOT NULL DEFAULT '',
		instruction TEXT NOT NULL DEFAULT '',
		outcome TEXT NOT NULL,
		reason TEXT NOT NULL DEFAULT '',
		detail TEXT NOT NULL DEFAULT '',
		noticed_at TEXT NOT NULL DEFAULT '',
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL
	);
	CREATE INDEX IF NOT EXISTS idx_chr_plan_emails_load ON chr_plan_emails(load_id);
	CREATE INDEX IF NOT EXISTS idx_chr_plan_emails_received ON chr_plan_emails(received_at);
	CREATE TABLE IF NOT EXISTS chr_plan_email_notes (
		load_key TEXT PRIMARY KEY,
		load_id TEXT NOT NULL,
		driver_name TEXT NOT NULL,
		text TEXT NOT NULL,
		message_key TEXT NOT NULL,
		received_at TEXT NOT NULL DEFAULT '',
		created_at TEXT NOT NULL
	);
`;
const SCHEMA_TABLES = Object.freeze([...SCHEMA_SQL.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((m) => m[1]));

const iso = (ms) => new Date(ms).toISOString();
const codeOf = (e) => {
	const c = e && (e.stage || e.code);
	return typeof c === "string" && /^[A-Za-z0-9_]{1,40}$/.test(c) ? c : "error";
};

// ---------------------------------------------------------------- the switch

// The mode as stored, with who set it and when, or null when app_settings can't be read.
// A missing row or a value that doesn't read is off.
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
	const mode = v && typeof v === "object" && MODES.includes(v.mode) ? v.mode : "off";
	return { mode, updatedAt: (row && row.updated_at) || null, updatedBy: (row && row.updated_by) || null };
}

function writeSettings(db, mode, by, nowMs) {
	db.prepare(`INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
		.run(SETTINGS_KEY, JSON.stringify({ mode }), iso(nowMs), String(by || "").slice(0, 100));
}

// A mode body -> { mode } or { error }: exactly { mode: "off" | "preview" | "on" }.
function modePatch(body) {
	if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "Send the mode as an object." };
	const keys = Object.keys(body);
	if (keys.length !== 1 || keys[0] !== "mode") return { error: "Send mode, and nothing else." };
	if (typeof body.mode !== "string" || !MODES.includes(body.mode)) return { error: "The mode is off, preview or on." };
	return { mode: body.mode };
}

// ---------------------------------------------------------------- text

// NFKC; format, private-use and control characters out; white space runs as one space.
function plainLine(raw, max) {
	const s = String(raw == null ? "" : raw).slice(0, max * 4).normalize("NFKC")
		.replace(/[\p{Cf}\p{Co}]/gu, "")
		.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
		.replace(/\s{2,4000}/g, " ")
		.trim();
	return s.length > max ? `${s.slice(0, max - 1).trimEnd()}\u2026` : s;
}

// A nickname as the list keeps it and a subject is compared: upper case, one space between words.
function normalizeNickname(raw) {
	return plainLine(raw, NICKNAME_MAX * 4).toUpperCase();
}

function nicknameError(nick) {
	if (!nick) return "Type a nickname.";
	if (nick.length > NICKNAME_MAX) return `A nickname is at most ${NICKNAME_MAX} characters.`;
	if (!NICKNAME_RE.test(nick) || (nick.match(/[A-Z]/g) || []).length < 2) return "A nickname is letters, with spaces, dots, apostrophes or hyphens between them.";
	return "";
}

// A subject without its RE: / FW: prefixes.
function strippedSubject(subject) {
	let s = String(subject || "");
	for (let i = 0; i < 5 && REPLY_PREFIX_RE.test(s); i++) s = s.replace(REPLY_PREFIX_RE, "");
	return s.trim();
}

// Removes HTML tags in one forward pass, with the head, style and script blocks dropped whole.
// Only the tag itself opens a block ("<head>" or "<head ..."), never "<header>".
function htmlText(html) {
	let s = String(html || "").slice(0, BODY_BYTES);
	for (const tag of ["head", "style", "script"]) {
		const open = new RegExp(`<${tag}[\\s>]`);
		for (let guard = 0; guard < 50; guard++) {
			const lower = s.toLowerCase();
			const m = open.exec(lower);
			if (!m) break;
			const b = lower.indexOf(`</${tag}>`, m.index);
			s = s.slice(0, m.index) + (b === -1 ? "" : s.slice(b + tag.length + 3));
		}
	}
	s = s.replace(/<br[^>]{0,40}>/gi, "\n").replace(/<\/(?:p|div|tr|li|h[1-6])[ \t]{0,5}>/gi, "\n");
	let out = "";
	let i = 0;
	for (;;) {
		const lt = s.indexOf("<", i);
		if (lt === -1) { out += s.slice(i); break; }
		out += s.slice(i, lt);
		const gt = s.indexOf(">", lt + 1);
		if (gt === -1) break;
		i = gt + 1;
	}
	return out
		.replace(/&nbsp;/gi, " ").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, "\"").replace(/&#39;/g, "'")
		.replace(/&#(\d{1,6});/g, (_, d) => String.fromCodePoint(Math.min(Number(d), 0x10ffff)))
		.replace(/&amp;/gi, "&");
}

// The body as lines of plain text: the text part, else the HTML part's text.
function bodyText(raw) {
	const m = parseMessage(raw);
	const text = typeof m.text === "string" && m.text.trim() ? m.text : typeof m.html === "string" ? htmlText(m.html) : "";
	return text.slice(0, TEXT_MAX).normalize("NFKC")
		.replace(/\r\n|[\r\u0085\u000b\u000c\u2028\u2029]/g, "\n")
		.replace(/[\p{Cf}\p{Co}]/gu, "")
		.replace(/[\u0000-\u0009\u000e-\u001f\u007f-\u009f]/g, " ")
		.split("\n").map((l) => l.replace(/ {2,4000}/g, " ").trim()).join("\n");
}

// A reply's own text: the body up to the first line its quoted history starts with.
function ownText(text) {
	const lines = String(text || "").split("\n");
	const cut = lines.findIndex((l) => QUOTE_LINE_RE.test(l));
	return (cut === -1 ? lines : lines.slice(0, cut)).join("\n");
}

// ---------------------------------------------------------------- headers

// The one address of a From header, lower case, or "": quoted strings and comments are read as
// such first, so no display name or comment can pose as the address, and a list, a second
// address or anything unterminated reads as from no one.
function fromAddressOf(froms) {
	if (!Array.isArray(froms) || froms.length !== 1) return "";
	const raw = String(froms[0] == null ? "" : froms[0]);
	if (raw.length > 1024) return "";
	let bare = "";
	let quoted = false;
	let comment = 0;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i];
		if (quoted || comment) {
			if (ch === "\\") i++;
			else if (quoted && ch === "\"") quoted = false;
			else if (comment && ch === "(") comment++;
			else if (comment && ch === ")") comment--;
			continue;
		}
		if (ch === "\"") quoted = true;
		else if (ch === "(") comment = 1;
		bare += quoted || comment ? " " : ch;
	}
	if (quoted || comment || /[,;]/.test(bare)) return "";
	const angles = [...bare.matchAll(/<([^<>]{0,320})>/g)];
	if (angles.length > 1 || (!angles.length && /[<>]/.test(bare))) return "";
	return parseFromAddress(angles.length ? `<${angles[0][1]}>` : bare);
}

// Gmail's own verdict on the sender: the topmost Authentication-Results, which Gmail adds, must
// hold dmarc=pass for exactly the From's domain. A DKIM or SPF pass alone (DMARC none, a
// temporary error), a DMARC failure, or anything it can't read is unverified.
function senderVerified(authHeader, fromDomain) {
	const want = String(fromDomain || "").toLowerCase();
	if (!want || !chrEvents.isChrDomain(want)) return false;
	const s = String(authHeader || "").slice(0, AUTH_MAX).replace(/\([^()]{0,500}\)/g, " ");
	const parts = s.split(";").map((p) => p.trim()).filter(Boolean);
	if (!parts.length || !/^mx\.google\.com(?:[ \t]{1,3}\d{1,3})?$/i.test(parts[0])) return false;
	let pass = false;
	let failed = false;
	for (const part of parts.slice(1)) {
		const tokens = part.split(/[ \t]{1,40}/);
		const head = /^([a-z]{1,12})=([a-z]{1,12})$/i.exec(tokens[0] || "");
		if (!head || head[1].toLowerCase() !== "dmarc") continue;
		const props = {};
		for (const t of tokens.slice(1)) {
			const p = /^([a-z]{1,12}\.[a-z0-9-]{1,20})=([^\s]{1,320})$/i.exec(t);
			if (p) props[p[1].toLowerCase()] = p[2].toLowerCase();
		}
		if (head[2].toLowerCase() === "pass" && props["header.from"] === want) pass = true;
		else failed = true;
	}
	return pass && !failed;
}

// One header block (the fetched fields) as what the rules read.
function headerFields(text) {
	const h = parseHeaders(String(text || "").slice(0, HEADER_MAX));
	const all = (name) => h.get(name) || [];
	return {
		fromAddress: fromAddressOf(all("from")),
		subject: plainLine(decodeWords(all("subject")[0] || ""), SUBJECT_MAX),
		messageId: (/<[^<>\s]{1,240}>/.exec(all("message-id")[0] || "") || [""])[0],
		isReply: all("in-reply-to").some((v) => String(v).trim() !== "") || all("references").some((v) => String(v).trim() !== ""),
		auth: String(all("authentication-results")[0] || ""),
	};
}

function isAutomaticRequest(subject) {
	return AUTOMATIC_SUBJECT_RES.some((re) => re.test(String(subject || "")));
}

// The key an email is recorded and audited under: the SHA-256 of its Message-ID (or of its
// place in the mailbox when it has none), so no header text reaches the database or the log.
function messageKey(messageId, uidValidity, uid) {
	const id = typeof messageId === "string" && messageId ? messageId.slice(0, MESSAGE_KEY_MAX) : `uid:${uidValidity || "0"}/${uid}`;
	return crypto.createHash("sha256").update(id, "utf8").digest("hex");
}

// Mail the rules read the body of: from a C.H. Robinson address and no automatic request.
function needsBody(h) {
	return Boolean(h && h.fromAddress) && chrEvents.isChrDomain(chrEvents.domainOf(h.fromAddress)) && !isAutomaticRequest(h.subject);
}

// ---------------------------------------------------------------- the rules

// Everything the rules read of one email's text, worked out once. A reply is read up to its
// quoted history (it is only listed, never assigned); any other email is read whole.
function emailFacts(h, text) {
	const reply = h.isReply || REPLY_PREFIX_RE.test(h.subject);
	const whole = String(text || "");
	const scope = reply ? ownText(whole) : whole;
	const lines = scope.split("\n").filter((l) => l !== "");
	const firstLine = plainLine(lines[0] || "", 5000);
	const shape = FIRST_LINE_RE.exec(firstLine);
	const words = scope.replace(URL_RE, " ");
	const numbers = [...new Set([...words.matchAll(LOAD_NUMBER_RE)].map((m) => m[0]))];
	const loadNumber = shape ? shape[1] : "";
	return {
		subject: h.subject,
		subjectKey: normalizeNickname(h.subject),
		stripped: normalizeNickname(strippedSubject(h.subject)),
		reply,
		quoted: whole.split("\n").some((l) => QUOTE_LINE_RE.test(l)),
		firstLine,
		line: plainLine(firstLine, LINE_MAX),
		shapeOk: Boolean(shape) && /[A-Za-z]/.test(shape[2]),
		leadsWithLoad: LEADING_LOAD_RE.test(firstLine),
		loadNumber,
		otherNumber: numbers.some((n) => n !== loadNumber),
		cancelWords: CANCEL_WORDS_RE.test(words),
		question: words.includes("?"),
	};
}

// A subject that begins with a listed nickname as a whole word, or a body that starts with a
// load number: a plan, a revision of one or a reply about one. Any other email is left alone.
function planLike(f, nicknames) {
	if (f.leadsWithLoad) return true;
	for (const nick of nicknames.keys()) {
		if (f.stripped === nick || (f.stripped.startsWith(nick) && !/[A-Z0-9]/.test(f.stripped[nick.length]))) return true;
	}
	return false;
}

// Why the first line may not be shown to a driver, or "": lib/broker-contact.js's emails and
// phones, a link or bare domain, then the rate-con instructions' own rules (money, carrier
// numbers, terms, redirect wording, 7-digit phones, 7+ digit runs but the load's own number).
function lineRefusal(line, loadNumber) {
	const s = String(line || "");
	if (s.includes("@") || brokerContact.hasContact(s) || LINK_RE.test(s) || BARE_DOMAIN_RE.test(s)) return "contact";
	return driverInstructions.plainLineRefusal(s, loadNumber ? [loadNumber] : []);
}

// The column a rule reads, by header text.
function colOf(headers, re, not = null) {
	return (headers || []).find((h) => re.test(h) && !(not && not.test(h))) || "";
}

// The Job Tracking row a load number names in the live view (cancelled and removed loads are
// not in it), or null.
function loadRowOf(view, loadNumber) {
	const headers = Array.isArray(view && view.headers) ? view.headers : [];
	const idCol = colOf(headers, /load.?id|job.?id/i);
	if (!idCol) return null;
	const rows = (Array.isArray(view && view.data) ? view.data : []).filter((r) => chrEvents.loadNumberOf(r[idCol]) === loadNumber);
	return rows.length === 1 ? { row: rows[0], headers, idCol } : null;
}

// One email judged. `h` is its header fields, `text` its body text (null when it wasn't read).
// Answers { outcome, reason, loadNumber, driver, line, target? }: target is the load to assign.
function judge(h, text, ctx) {
	const out = (outcome, reason, extra = {}) => ({ outcome, reason, loadNumber: "", driver: "", line: "", ...extra });
	if (!h.fromAddress || !chrEvents.isChrDomain(chrEvents.domainOf(h.fromAddress))) return out("ignored", "not_chr_sender");
	if (isAutomaticRequest(h.subject)) return out("ignored", "automatic_request");
	const f = emailFacts(h, text == null ? "" : text);
	if (!planLike(f, ctx.nicknames)) return out("ignored", "not_plan");
	// Before anything of the email is kept: a protected number keeps nothing.
	if (ctx.redactor.hits(h.subject) || ctx.redactor.hits(f.firstLine)) return out("skipped", "protected_number", { withheld: true });
	const keep = { loadNumber: f.leadsWithLoad ? f.firstLine.slice(0, 9) : "", line: f.line };
	if (!senderVerified(h.auth, chrEvents.domainOf(h.fromAddress))) return out("skipped", "sender_unverified", keep);
	const clean = f.shapeOk && !f.otherNumber && !f.cancelWords && !f.question;
	if (f.reply) {
		keep.driver = ctx.nicknames.get(f.stripped) || "";
		return out(clean ? "next_load_reply" : "skipped", clean ? "next_load_reply" : "thread_reply", keep);
	}
	const driver = ctx.nicknames.get(f.subjectKey) || "";
	keep.driver = driver;
	if (!driver) return out("skipped", "unknown_nickname", keep);
	if (!f.shapeOk) return out("skipped", "first_line_shape", keep);
	if (f.quoted) return out("skipped", "quoted_text", keep);
	if (f.otherNumber) return out("skipped", "other_load_number", keep);
	if (f.cancelWords) return out("skipped", "cancel_or_revision", keep);
	if (f.question) return out("skipped", "question", keep);
	if (lineRefusal(f.line, f.loadNumber)) return out("skipped", "line_not_allowed", keep);
	if (!ctx.driverHasAccount(driver)) return out("skipped", "driver_no_account", keep);
	const found = loadRowOf(ctx.view(), f.loadNumber);
	if (!found) return out("skipped", "load_not_found", keep);
	const { row, headers, idCol } = found;
	const verdict = chrEvents.chrLoadTest(chrEvents.projectRow(row, headers), { redactor: ctx.redactor }).verdict;
	if (verdict === "withheld") return out("skipped", "protected_number", { withheld: true });
	if (verdict !== "chr") return out("skipped", "not_chr_load", keep);
	const driverCol = colOf(headers, /driver/i);
	if (!driverCol) return out("skipped", "load_not_found", keep);
	if (String(row[driverCol] == null ? "" : row[driverCol]).trim()) return out("skipped", "load_has_driver", keep);
	const statusCol = colOf(headers, /^(job[\s._-]?)?status$/i) || colOf(headers, /status/i, /date/i);
	const status = statusCol ? String(row[statusCol] == null ? "" : row[statusCol]).trim() : "";
	if (!/^(?:unassigned)?$/i.test(status)) return out("skipped", "load_not_open", keep);
	if (ctx.earlierPlan(f.loadNumber)) return out("skipped", "second_plan", keep);
	let conflict;
	try {
		conflict = ctx.timeOffConflict({ driver, row, headers });
	} catch {
		return out("skipped", "time_off_unchecked", keep);
	}
	if (conflict) return out("skipped", "time_off", keep);
	const cell = (re) => plainLine(row[colOf(headers, re)] || "", 200);
	return out(ctx.mode === "on" ? "assign" : "would_assign", "", {
		...keep,
		target: {
			rowIndex: row._rowIndex,
			loadId: String(row[idCol] == null ? "" : row[idCol]).trim(),
			origin: cell(chrEvents.COLUMN_RULES.pickupAddress),
			destination: cell(chrEvents.COLUMN_RULES.dropoffAddress),
		},
	});
}

// ---------------------------------------------------------------- the inbox, read only

function imapQuote(s) {
	return `"${String(s).replace(/(["\\])/g, "\\$1")}"`;
}

// A day as IMAP's SEARCH SINCE takes it ("9-Dec-2026"), on UTC's calendar.
function imapDate(ms) {
	const d = new Date(ms);
	return `${d.getUTCDate()}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
}

// An INTERNALDATE ("10-Dec-2026 14:05:33 +0000") as epoch ms, or NaN.
function internalDateMs(s) {
	const m = /^[ ]?(\d{1,2})-([A-Za-z]{3})-(\d{4}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})$/.exec(String(s || ""));
	if (!m) return NaN;
	const month = MONTHS.findIndex((x) => x.toLowerCase() === m[2].toLowerCase());
	if (month < 0) return NaN;
	const offset = (Number(m[8]) * 60 + Number(m[9])) * (m[7] === "-" ? -1 : 1);
	return Date.UTC(Number(m[3]), month, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6])) - offset * MIN_MS;
}

function readError(stage, extra = {}) {
	return Object.assign(new Error(`inbox read stopped at ${stage}`), { stage }, extra);
}

function lastLineOf(buf) {
	const lines = buf.toString("latin1").split("\r\n").filter(Boolean);
	return lines[lines.length - 1] || "";
}

// One read-only session on the inbox: the mail from `fromDomain` since `sinceDate`, the newest
// `maxHeaders` of it with the fetched header fields, and the whole message (up to `bodyBytes`)
// of those `wantBody(message)` asks for, at most `maxBodies`. Resolves { uidValidity, messages:
// [{ uid, internalMs, header, raw }] } (raw null when not fetched); rejects with err.stage.
// `connect` is tls.connect's shape, so a runner can answer as Gmail would.
function readInbox(opts = {}) {
	const {
		user, pass, sinceDate, fromDomain, wantBody = () => true,
		maxHeaders = MAX_HEADERS, maxBodies = MAX_BODIES, bodyBytes = BODY_BYTES, timeoutMs = READ_TIMEOUT_MS,
		host = "imap.gmail.com", port = 993, connect = tls.connect, maxReaderBytes = MAX_READER_BYTES,
	} = opts;
	if (!user || !pass || /[\r\n\0]/.test(`${user}${pass}`)) return Promise.reject(readError("credentials"));
	if (!IMAP_DATE_RE.test(String(sinceDate || "")) || !DOMAIN_RE.test(String(fromDomain || ""))) return Promise.reject(readError("terms"));
	return new Promise((resolve, reject) => {
		const reader = createImapReader({ maxBytes: maxReaderBytes });
		let sock;
		try {
			sock = connect(port, host, { servername: host });
		} catch {
			reject(readError("connect"));
			return;
		}
		let stage = "greeting";
		let tag = 0;
		let done = false;
		const finish = (err, val) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			const destroy = () => {
				try {
					sock.destroy();
				} catch {
					// the socket is already gone
				}
			};
			// A server that stopped answering gets no LOGOUT: the socket is closed at once. Otherwise
			// a polite LOGOUT, and the socket is destroyed anyway if the server never closes its side.
			if (err && err.timeout) destroy();
			else {
				try {
					sock.write("aZ LOGOUT\r\n");
					sock.end();
				} catch {
					// the socket is already gone
				}
				setTimeout(destroy, 2000).unref();
			}
			if (err) reject(err);
			else resolve(val);
		};
		const timer = setTimeout(() => finish(readError(stage, { timeout: true })), timeoutMs);
		sock.on("data", (chunk) => reader.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
		sock.on("error", () => finish(readError(stage)));
		sock.on("close", () => finish(readError(stage)));
		const send = async (command) => {
			tag++;
			const t = `a${tag}`;
			const answer = reader.expect(new RegExp(`^${t} (?:OK|NO|BAD)\\b`, "i"));
			sock.write(`${t} ${command}\r\n`);
			const buf = await answer;
			if (!new RegExp(`^${t} OK\\b`, "i").test(lastLineOf(buf))) throw readError(stage, { answered: true });
			return buf;
		};
		(async () => {
			const hello = (await reader.expect(GREETING_RE)).toString("latin1");
			if (!/^\* OK\b/i.test(hello)) throw readError(stage, { answered: true });
			stage = "login";
			await send(`LOGIN ${imapQuote(user)} ${imapQuote(pass)}`);
			stage = "examine";
			const examined = (await send(`EXAMINE ${imapQuote(MAILBOX)}`)).toString("latin1");
			const uidValidity = (/\[UIDVALIDITY (\d{1,10})\]/i.exec(examined) || [])[1] || "";
			stage = "search";
			const found = (await send(`UID SEARCH SINCE ${sinceDate} FROM ${imapQuote(fromDomain)}`)).toString("latin1");
			const uids = [...new Set(found.split("\r\n").filter((l) => /^\* SEARCH\b/i.test(l))
				.flatMap((l) => l.slice(8).trim().split(/ {1,10}/)).filter((w) => /^[1-9]\d{0,9}$/.test(w)).map(Number))]
				.sort((a, b) => a - b).slice(-maxHeaders);
			const messages = [];
			if (uids.length) {
				stage = "fetch";
				for (const part of parseFetchResponse(await send(`UID FETCH ${uids.join(",")} ${HEADER_ITEMS}`))) {
					const uid = Number((/\bUID (\d{1,10})\b/i.exec(part.chunk) || [])[1]);
					const lit = /BODY\[HEADER\.FIELDS[^\]]{0,300}\](?:<\d{1,10}>)?\s{0,4}\u0001LIT(\d{1,6})\u0001/i.exec(part.chunk);
					if (!uid || !uids.includes(uid) || !lit || !part.lits[Number(lit[1])] || messages.some((m) => m.uid === uid)) continue;
					const internalMs = internalDateMs((/\bINTERNALDATE "([^"]{1,40})"/i.exec(part.chunk) || [])[1]);
					messages.push({ uid, internalMs, header: headerFields(part.lits[Number(lit[1])].toString("utf8")), raw: null });
				}
				messages.sort((a, b) => (a.internalMs - b.internalMs) || (a.uid - b.uid));
				const wanted = messages.filter((m) => wantBody(m, uidValidity)).slice(0, maxBodies).map((m) => m.uid);
				if (wanted.length) {
					stage = "body";
					for (const part of parseFetchResponse(await send(`UID FETCH ${wanted.join(",")} (UID BODY.PEEK[]<0.${bodyBytes}>)`))) {
						const uid = Number((/\bUID (\d{1,10})\b/i.exec(part.chunk) || [])[1]);
						const lit = /\bBODY\[\](?:<\d{1,10}>)?\s{0,4}\u0001LIT(\d{1,6})\u0001/i.exec(part.chunk);
						const m = messages.find((x) => x.uid === uid);
						if (m && wanted.includes(uid) && lit && part.lits[Number(lit[1])]) m.raw = part.lits[Number(lit[1])];
					}
				}
			}
			return { uidValidity, messages };
		})().then((v) => finish(null, v), (e) => finish(e && e.stage ? e : readError(stage)));
	});
}

// ---------------------------------------------------------------- running a route's handler

// Runs a route's handler in-process with a request the server built (no HTTP and no session
// cookie, so the route's role guard is not part of it) and answers { status, body }.
async function runHandler(handler, request) {
	if (typeof handler !== "function") return { status: 0, body: { code: "HANDLER_MISSING" } };
	const res = {
		statusCode: 200,
		body: undefined,
		headersSent: false,
		status(code) { this.statusCode = code; return this; },
		json(b) { this.body = b; this.headersSent = true; return this; },
		send(b) { this.body = b; this.headersSent = true; return this; },
		set() { return this; },
		setHeader() { return this; },
		end() { this.headersSent = true; return this; },
	};
	const req = Object.assign({ method: "POST", headers: {}, params: {}, query: {} }, request);
	await handler(req, res);
	return { status: res.statusCode, body: res.body };
}

// ---------------------------------------------------------------- the job

const DEP_NAMES = Object.freeze([
	"db", "replica", "mailbox", "denyList", "denyExact", "getJobTrackingCached", "liveJobTrackingView", "normalizeDriverName",
	"assign", "timeOffConflict", "loadBelongsToDriver", "sentIfLoadOwnershipUnverified", "notify", "onChange", "logAudit",
	"log", "now", "readInbox",
]);
const REQUIRED_DEPS = Object.freeze(["db", "getJobTrackingCached", "liveJobTrackingView", "normalizeDriverName", "assign", "notify", "logAudit"]);

function create(deps) {
	const d = deps && typeof deps === "object" ? deps : {};
	for (const k of Object.keys(d)) {
		if (!DEP_NAMES.includes(k)) throw new Error(`plan-email-assign: ${String(k).slice(0, 40)} is not a dependency of this module`);
	}
	for (const k of REQUIRED_DEPS) if (!d[k]) throw new Error(`plan-email-assign: ${k} is required`);
	const { db } = d;
	const log = d.log || console;
	const clock = typeof d.now === "function" ? d.now : () => Date.now();
	const replica = d.replica === true;
	const read = typeof d.readInbox === "function" ? d.readInbox : readInbox;
	const normName = (n) => d.normalizeDriverName(String(n == null ? "" : n));
	// The deny list and the CHR connection's own values: held here, handed to the redactor only.
	const redactor = chrEvents.createRedactor({
		denyList: typeof d.denyList === "string" ? d.denyList : "",
		exact: (Array.isArray(d.denyExact) ? d.denyExact : []).map((v) => String(v == null ? "" : v)),
	});
	db.exec(SCHEMA_SQL);

	const q = {
		handled: db.prepare("SELECT 1 FROM chr_plan_emails WHERE message_key = ?"),
		insert: db.prepare(`INSERT INTO chr_plan_emails (message_key, mode, received_at, subject, load_id, driver_name, instruction, outcome, reason, detail, created_at, updated_at)
			VALUES (@message_key, @mode, @received_at, @subject, @load_id, @driver_name, @instruction, @outcome, @reason, @detail, @t, @t)`),
		finish: db.prepare("UPDATE chr_plan_emails SET outcome = ?, reason = ?, detail = ?, updated_at = ? WHERE message_key = ?"),
		noticed: db.prepare("UPDATE chr_plan_emails SET noticed_at = ? WHERE message_key = ? AND noticed_at = ''"),
		earlier: db.prepare("SELECT outcome FROM chr_plan_emails WHERE load_id = ? AND outcome IN ('assigned', 'working', 'would_assign')"),
		nicknames: db.prepare("SELECT id, nickname, driver_name, created_by, created_at FROM chr_plan_email_nicknames ORDER BY nickname"),
		note: db.prepare("SELECT load_id, driver_name, text, received_at FROM chr_plan_email_notes WHERE load_key = ?"),
		addNote: db.prepare("INSERT OR IGNORE INTO chr_plan_email_notes (load_key, load_id, driver_name, text, message_key, received_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"),
		drivers: db.prepare("SELECT DISTINCT driver_name FROM users WHERE role = 'Driver' AND TRIM(COALESCE(driver_name, '')) <> '' ORDER BY driver_name COLLATE NOCASE"),
	};

	let running = false;
	let pausedUntil = 0;
	let lastRun = null;
	let warnedNoMailbox = false;

	const audit = (action, entityId, details) => {
		try {
			d.logAudit(SYSTEM_REQ, action, "load", String(entityId || "").slice(0, 100), details);
		} catch {
			log.error(`[plan-email-assign] audit ${action} failed`);
		}
	};
	const changed = () => {
		try {
			if (typeof d.onChange === "function") d.onChange();
		} catch {
			log.error("[plan-email-assign] open screens could not be told");
		}
	};
	const mode = () => {
		const s = readSettings(db);
		return s ? s.mode : "off";
	};
	const driverNames = () => {
		try {
			return q.drivers.all().map((r) => String(r.driver_name).trim()).filter(Boolean);
		} catch {
			return [];
		}
	};
	const nicknameMap = () => new Map(q.nicknames.all().map((r) => [r.nickname, r.driver_name]));
	const messageKeyOf = (m, uidValidity) => messageKey(m.header.messageId, uidValidity, m.uid);
	const reasonText = (reason, detail) => (reason === "assign_refused" && detail ? `${REASONS.assign_refused.slice(0, -1)} (${detail}).` : REASONS[reason] || "");

	// From when this run reads: a day back, and in On never before it was switched on.
	function sinceMs(s, nowMs) {
		const floor = nowMs - LOOKBACK_MS;
		if (s.mode !== "on") return floor;
		const on = Date.parse(s.updatedAt || "");
		return Math.max(floor, Number.isFinite(on) ? on : nowMs);
	}

	// One poll. Reads nothing while off, in a replica, while a refused login's pause runs, or
	// while another poll is still going.
	async function tick() {
		if (running) return { skipped: "running" };
		const s = readSettings(db);
		if (!s || s.mode === "off" || replica) return { skipped: replica ? "replica" : "off" };
		if (clock() < pausedUntil) return { skipped: "paused" };
		const mb = (typeof d.mailbox === "function" ? d.mailbox() : null) || {};
		if (!mb.user || !mb.pass) {
			if (!warnedNoMailbox) log.warn("[plan-email-assign] no mailbox (GMAIL_USER and its app password are not set): nothing is read");
			warnedNoMailbox = true;
			lastRun = { at: iso(clock()), state: "no_mailbox", code: "", counts: {} };
			return { skipped: "no_mailbox" };
		}
		running = true;
		try {
			return await poll(s, mb);
		} finally {
			running = false;
		}
	}

	async function poll(s, mb) {
		const startMs = clock();
		const fromMs = sinceMs(s, startMs);
		const nicknames = nicknameMap();
		const inWindow = (m) => Number.isFinite(m.internalMs) && m.internalMs >= fromMs;
		const seen = (key) => Boolean(q.handled.get(key));
		let answer;
		try {
			answer = await read({
				user: mb.user,
				pass: mb.pass,
				sinceDate: imapDate(fromMs - DAY_MS),
				fromDomain: chrEvents.CHR_DOMAIN,
				// A body only for unseen mail from a C.H. Robinson address that isn't an automatic request.
				wantBody: (m, uidValidity) => inWindow(m) && !seen(messageKeyOf(m, uidValidity)) && needsBody(m.header),
			});
		} catch (e) {
			const code = codeOf(e);
			if (e && e.stage === "login" && e.answered) pausedUntil = clock() + LOGIN_PAUSE_MS;
			log.error(`[plan-email-assign] the inbox could not be read (${code})`);
			lastRun = { at: iso(startMs), state: "failed", code, counts: {} };
			changed();
			return { failed: code };
		}
		let view = null;
		const ctx = {
			mode: s.mode,
			nicknames,
			redactor,
			driverHasAccount: (name) => driverNames().some((n) => normName(n) === normName(name)),
			view: () => view,
			earlierPlan: (loadNumber) => q.earlier.all(loadNumber).some((r) => s.mode === "preview" || r.outcome !== "would_assign"),
			timeOffConflict: typeof d.timeOffConflict === "function" ? d.timeOffConflict : () => null,
		};
		const counts = {};
		const toNotice = [];
		// A switch changed while this run was going ends it: the rest is read again in the new mode.
		const switched = () => mode() !== s.mode;
		for (const m of answer.messages) {
			if (switched()) break;
			if (!inWindow(m)) continue;
			const key = messageKeyOf(m, answer.uidValidity);
			if (seen(key)) continue;
			const header = m.header;
			const wanted = needsBody(header);
			// A body that wasn't fetched (over this poll's limit) waits for the next poll.
			if (wanted && !m.raw) continue;
			const text = m.raw ? bodyText(m.raw) : null;
			if (wanted && view === null) {
				try {
					view = d.liveJobTrackingView(await d.getJobTrackingCached());
				} catch (e) {
					log.error(`[plan-email-assign] Job Tracking could not be read (${codeOf(e)}): the rest waits for the next poll`);
					break;
				}
				if (switched()) break;
			}
			let j = judge(header, text, ctx);
			// Recorded before any assign, so a later email for the same load sees it. An email left
			// alone keeps only its key, time and why.
			const record = {
				message_key: key,
				mode: s.mode,
				received_at: iso(m.internalMs),
				subject: j.withheld ? chrEvents.WITHHELD : j.outcome === "ignored" ? "" : redactor.redact(header.subject).slice(0, SUBJECT_MAX),
				load_id: j.withheld ? "" : j.loadNumber,
				driver_name: j.driver,
				instruction: j.withheld ? "" : redactor.redact(j.line),
				outcome: j.outcome === "assign" ? "working" : j.outcome,
				reason: j.reason,
				detail: "",
				t: iso(clock()),
			};
			try {
				q.insert.run(record);
			} catch {
				// Recorded meanwhile (another poll, another process): that record stands.
				continue;
			}
			if (j.outcome === "assign") j = await assignOne(key, j, m, record);
			counts[j.outcome] = (counts[j.outcome] || 0) + 1;
			if (s.mode === "on" && FLAGGED.has(j.outcome)) toNotice.push({ key, j });
		}
		noticeAll(toNotice);
		const before = lastRun;
		lastRun = { at: iso(startMs), state: "ok", code: "", counts };
		const total = Object.values(counts).reduce((a, b) => a + b, 0);
		if (total) log.log(`[plan-email-assign] ${s.mode}: ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ")}`);
		// Open screens follow a new record or a change of state, not every quiet poll.
		if (total || !before || before.state !== "ok") changed();
		return { counts };
	}

	// The assign itself: the dashboard's route, as the system account, never replacing a driver
	// and never confirming "Assign anyway". The claim recorded above stays if the process stops.
	async function assignOne(key, j, m, record) {
		const finish = (outcome, reason, detail = "") => {
			q.finish.run(outcome, reason, detail, iso(clock()), key);
			return { ...j, outcome, reason, detail };
		};
		let answer;
		try {
			answer = await d.assign({ ...j.target, driver: j.driver });
		} catch {
			log.error("[plan-email-assign] an assign did not finish");
			return finish("failed", "assign_failed");
		}
		const status = answer && Number(answer.status);
		const body = (answer && answer.body) || {};
		const code = typeof body.code === "string" && /^[A-Z0-9_]{1,40}$/.test(body.code) ? body.code : "";
		if (status === 200 && body.success === true) {
			finish("assigned", "");
			const loadId = j.target.loadId;
			audit("chr_plan_email_assign", loadId, `Assigned load ${loadId} to ${j.driver} from a C.H. Robinson plan email (message sha256 ${key})`);
			try {
				const added = q.addNote.run(chrEvents.loadKey(loadId), loadId, j.driver, record.instruction, key, record.received_at, iso(clock()));
				if (added.changes) audit("chr_plan_email_note", loadId, `Added the C.H. Robinson plan email's first line to load ${loadId}'s driver note (message sha256 ${key})`);
			} catch {
				log.error("[plan-email-assign] a note could not be kept");
			}
			return { ...j, outcome: "assigned" };
		}
		if (status === 409 && code === "DRIVER_OFF_DUTY") return finish("skipped", "time_off");
		if (status === 409 && code === "LOAD_HAS_DRIVER") return finish("skipped", "load_has_driver");
		if (status >= 400 && status < 500) return finish("skipped", "assign_refused", code || String(status));
		return finish("failed", "assign_failed", code || String(status || ""));
	}

	// One Super Admin notice per email, at most NOTICES_PER_RUN a poll, then one for the rest.
	function noticeAll(items) {
		const t = iso(clock());
		const say = (title, body) => {
			try {
				d.notify({ title, body });
				return true;
			} catch {
				log.error("[plan-email-assign] an in-app notice could not be written");
				return false;
			}
		};
		items.forEach(({ key, j }, i) => {
			if (i < NOTICES_PER_RUN) {
				const what = j.loadNumber ? `Load ${j.loadNumber}` : "A plan email";
				if (say(`${NOTICE_TITLE}: not assigned`, `${what}${j.driver ? ` for ${j.driver}` : ""}: ${reasonText(j.reason, j.detail)} See Data issues.`)) q.noticed.run(t, key);
				return;
			}
			if (i === NOTICES_PER_RUN && say(`${NOTICE_TITLE}: not assigned`, `${items.length - NOTICES_PER_RUN} more C.H. Robinson plan emails need a person. See Data issues.`)) {
				for (const rest of items.slice(NOTICES_PER_RUN)) q.noticed.run(t, rest.key);
			}
		});
	}

	// ------------------------------------------------------------ the panel

	function panelAnswer(s) {
		const sinceIso = iso(clock() - LIST_DAYS * DAY_MS);
		const rows = db.prepare(`SELECT id, received_at, mode, subject, load_id, driver_name, instruction, outcome, reason, detail, updated_at
			FROM chr_plan_emails WHERE received_at >= ? AND outcome <> 'ignored' ORDER BY received_at DESC, id DESC LIMIT ?`).all(sinceIso, LIST_MAX);
		const ignored = Object.fromEntries(IGNORED_REASONS.map((r) => [r, 0]));
		for (const r of db.prepare("SELECT reason, COUNT(*) AS n FROM chr_plan_emails WHERE received_at >= ? AND outcome = 'ignored' GROUP BY reason").all(sinceIso)) {
			if (Object.prototype.hasOwnProperty.call(ignored, r.reason)) ignored[r.reason] = r.n;
		}
		const stale = clock() - INTERRUPTED_AFTER_MS;
		return {
			mode: s.mode,
			updatedAt: s.updatedAt,
			updatedBy: s.updatedBy,
			replica,
			pollMinutes: POLL_MS / MIN_MS,
			listDays: LIST_DAYS,
			lastRun,
			nicknames: q.nicknames.all().map((r) => ({ id: r.id, nickname: r.nickname, driverName: r.driver_name, createdBy: r.created_by, createdAt: r.created_at })),
			drivers: driverNames(),
			emails: rows.map((r) => {
				const interrupted = r.outcome === "working" && Date.parse(r.updated_at) < stale;
				const reason = interrupted ? "interrupted" : r.reason;
				return {
					id: r.id,
					receivedAt: r.received_at,
					mode: r.mode,
					subject: r.subject,
					loadId: r.load_id,
					driverName: r.driver_name,
					instruction: r.instruction,
					outcome: interrupted ? "failed" : r.outcome,
					reason,
					reasonText: reasonText(reason, r.detail),
				};
			}),
			ignored,
		};
	}

	function mount(app, { requireRole, refuseCrossOrigin } = {}) {
		if (typeof requireRole !== "function") throw new Error("plan-email-assign: mount needs requireRole");
		if (typeof refuseCrossOrigin !== "function") throw new Error("plan-email-assign: mount needs refuseCrossOrigin");
		const superAdmin = requireRole("Super Admin");
		const actor = (req) => String((req.session && req.session.user && req.session.user.username) || "");
		const fail = (res, what) => res.status(500).json({ error: `${what} could not be saved.`, code: "SAVE_FAILED" });

		app.get(ADMIN_PATH, superAdmin, function chrPlanEmailRead(req, res) {
			res.set("Cache-Control", "no-store");
			const s = readSettings(db);
			if (!s) return res.status(500).json({ error: "The setting could not be read.", code: "SETTINGS_READ_FAILED" });
			try {
				return res.json(panelAnswer(s));
			} catch {
				log.error("[plan-email-assign] the panel could not be read");
				return res.status(500).json({ error: "The plan emails could not be read.", code: "READ_FAILED" });
			}
		});

		// The switch: audited on each change, and open screens follow.
		app.put(MODE_PATH, superAdmin, refuseCrossOrigin, function chrPlanEmailMode(req, res) {
			res.set("Cache-Control", "no-store");
			const parsed = modePatch(req.body);
			if (parsed.error) return res.status(400).json({ error: parsed.error, code: "INVALID_MODE" });
			try {
				const before = readSettings(db);
				if (!before) return res.status(500).json({ error: "The setting could not be read, so it was not changed.", code: "SETTINGS_READ_FAILED" });
				if (before.mode === parsed.mode) return res.json({ ...panelAnswer(before), changed: false });
				writeSettings(db, parsed.mode, actor(req), clock());
				d.logAudit(req, "chr_plan_email_mode", "app_settings", SETTINGS_KEY, `C.H. Robinson plan emails: ${before.mode} -> ${parsed.mode}`);
				changed();
				return res.json({ ...panelAnswer(readSettings(db) || { ...parsed, updatedAt: null, updatedBy: null }), changed: true });
			} catch {
				log.error("[plan-email-assign] the switch could not be saved");
				return fail(res, "The setting");
			}
		});

		// A nickname for one of the app's Driver accounts: exactly { nickname, driverName }.
		app.post(NICKNAMES_PATH, superAdmin, refuseCrossOrigin, function chrPlanEmailNicknameAdd(req, res) {
			res.set("Cache-Control", "no-store");
			const b = req.body;
			if (!b || typeof b !== "object" || Array.isArray(b) || Object.keys(b).sort().join(",") !== "driverName,nickname"
				|| typeof b.nickname !== "string" || typeof b.driverName !== "string") {
				return res.status(400).json({ error: "Send nickname and driverName, and nothing else.", code: "INVALID_NICKNAME" });
			}
			const nickname = normalizeNickname(b.nickname);
			const why = nicknameError(nickname);
			if (why) return res.status(400).json({ error: why, code: "INVALID_NICKNAME" });
			const driver = driverNames().find((n) => n.toLowerCase() === b.driverName.trim().toLowerCase());
			if (!driver) return res.status(400).json({ error: "Pick a driver from the app's Driver accounts.", code: "UNKNOWN_DRIVER" });
			try {
				const taken = db.prepare("SELECT driver_name FROM chr_plan_email_nicknames WHERE nickname = ?").get(nickname);
				if (taken) return res.status(409).json({ error: `${nickname} is already on the list.`, code: "NICKNAME_TAKEN" });
				db.prepare("INSERT INTO chr_plan_email_nicknames (nickname, driver_name, created_by, created_at) VALUES (?, ?, ?, ?)")
					.run(nickname, driver, actor(req).slice(0, 100), iso(clock()));
				d.logAudit(req, "chr_plan_email_nickname_add", "chr_plan_email_nickname", nickname, `C.H. Robinson plan email nickname ${nickname} -> ${driver}`);
				changed();
				return res.status(201).json(panelAnswer(readSettings(db) || { mode: "off", updatedAt: null, updatedBy: null }));
			} catch {
				log.error("[plan-email-assign] a nickname could not be saved");
				return fail(res, "The nickname");
			}
		});

		app.delete(`${NICKNAMES_PATH}/:id`, superAdmin, refuseCrossOrigin, function chrPlanEmailNicknameRemove(req, res) {
			res.set("Cache-Control", "no-store");
			const id = Number(req.params.id);
			if (!Number.isSafeInteger(id) || id < 1 || !/^\d{1,15}$/.test(String(req.params.id))) {
				return res.status(400).json({ error: "That is not a nickname on the list.", code: "INVALID_NICKNAME" });
			}
			try {
				const row = db.prepare("SELECT nickname, driver_name FROM chr_plan_email_nicknames WHERE id = ?").get(id);
				if (!row) return res.status(404).json({ error: "That nickname is no longer on the list.", code: "NICKNAME_NOT_FOUND" });
				db.prepare("DELETE FROM chr_plan_email_nicknames WHERE id = ?").run(id);
				d.logAudit(req, "chr_plan_email_nickname_remove", "chr_plan_email_nickname", row.nickname, `C.H. Robinson plan email nickname ${row.nickname} (was ${row.driver_name}) removed`);
				changed();
				return res.json(panelAnswer(readSettings(db) || { mode: "off", updatedAt: null, updatedBy: null }));
			} catch {
				log.error("[plan-email-assign] a nickname could not be removed");
				return fail(res, "The change");
			}
		});

		// The driver's note on his own load, while the switch is On: the plan email's first line,
		// for the driver the plan assigned. Every caller but a Super Admin reads only a load the
		// sheet gives him now (403), with a retryable 503 when that can't be checked.
		app.get(DRIVER_NOTE_PATH, requireRole("Super Admin", "Driver"), async function chrPlanEmailDriverNote(req, res) {
			res.set("Cache-Control", "no-store");
			if (mode() !== "on") return res.status(404).json({ error: "Not found", code: "FEATURE_OFF" });
			// Through the key-aware reader every lib route uses (a Driver is served his own loads' IDs as stored).
			const loadId = routeLoadId(req).trim();
			if (!loadId || loadId.length > 64) return res.status(400).json({ error: "A load ID is required.", code: "LOAD_ID_REQUIRED" });
			const user = req.session.user;
			const owns = async () => {
				if (user.role === "Super Admin") return true;
				const owned = typeof d.loadBelongsToDriver === "function" ? await d.loadBelongsToDriver(loadId, user.driverName) : null;
				if (owned === null) {
					if (typeof d.sentIfLoadOwnershipUnverified === "function" && d.sentIfLoadOwnershipUnverified(res, null)) return false;
					res.set("Retry-After", "5");
					res.status(503).json({ error: "Couldn't verify this load right now. Try again.", code: "LOAD_OWNERSHIP_UNVERIFIED", retryable: true });
					return false;
				}
				if (!owned) {
					res.status(403).json({ error: "This load is not assigned to you" });
					return false;
				}
				return true;
			};
			try {
				if (!(await owns())) return;
				const note = q.note.get(chrEvents.loadKey(loadId));
				const forHim = note && (user.role === "Super Admin" || normName(note.driver_name) === normName(user.driverName));
				return res.json({ note: forHim ? { label: NOTE_LABEL, text: note.text, receivedAt: note.received_at } : null });
			} catch {
				log.error("[plan-email-assign] a driver note could not be read");
				return res.status(500).json({ error: "The note could not be read." });
			}
		});
	}

	function start({ setTimeout: later, setInterval: every }) {
		const run = () => { tick().catch(() => log.error("[plan-email-assign] a poll failed")); };
		later(() => {
			run();
			every(run, POLL_MS);
		}, BOOT_DELAY_MS);
	}

	return {
		mode,
		settings: () => readSettings(db),
		tick,
		mount,
		start,
		// The poll's timer starts everywhere but a replica; each tick asks the switch.
		jobs: () => ({ poll: !replica }),
		lastRun: () => lastRun,
	};
}

module.exports = {
	SETTINGS_KEY,
	MODES,
	ADMIN_PATH,
	MODE_PATH,
	NICKNAMES_PATH,
	DRIVER_NOTE_PATH,
	CHANGED_EVENT,
	NOTE_LABEL,
	NOTICE_TITLE,
	SYSTEM_ACTOR,
	DISPATCH_MARK,
	REASONS,
	IGNORED_REASONS,
	OUTCOMES,
	POLL_MS,
	LOOKBACK_MS,
	SCHEMA_TABLES,
	HEADER_ITEMS,
	readSettings,
	modePatch,
	normalizeNickname,
	nicknameError,
	fromAddressOf,
	senderVerified,
	headerFields,
	messageKey,
	bodyText,
	htmlText,
	ownText,
	emailFacts,
	isAutomaticRequest,
	lineRefusal,
	judge,
	imapDate,
	internalDateMs,
	readInbox,
	runHandler,
	create,
};
