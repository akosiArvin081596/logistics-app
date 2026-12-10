"use strict";
// The rate-con stall watchdog: while a Super Admin's in-app switch is on, a read-only look at the
// reconcile job's label for rate cons n8n's Gmail trigger should have taken by now. The trigger's
// polls can stop with no error anyone sees, and nothing else tells a person.

const tls = require("tls");
const alertChannels = require("./alert-channels");
const { normalizeLoadId } = require("./ratecon-load");
const {
	createImapReader,
	parseFetchResponse,
	attachmentNamesFromBodyStructure,
	extractMessageLoadNumbers,
	decodeSubject,
	parseFromAddress,
} = require("./ratecon-reconcile");

const SETTINGS_KEY = "ratecon.stallWatchdog";
const STATUS_PATH = "/api/ratecon-stall";
const ADMIN_PATH = "/api/admin/ratecon-stall-watchdog";
const SETTINGS_PATH = `${ADMIN_PATH}/settings`;
const NOTIFY_DOMAIN = "ratecon-stall";
const LEDGER = "ratecon_stall_alerts";
const ALERT_KEY = "stall";

const MIN_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MIN_MS;
const CHECK_EVERY_MS = 5 * MIN_MS;
// n8n polls every minute, so a mail still unread after this was missed rather than queued.
const WAIT_AFTER_MS = 10 * MIN_MS;
// Older mail is the 6-hourly reconcile job's to report, and a closed month's loads leave the live tab.
const LOOKBACK_DAYS = 14;
// A stall that clears and is back within this is the same stall: it sends no second email.
const REALERT_COOLDOWN_MS = 60 * MIN_MS;
const FIRST_CHECK_DELAY_MS = MIN_MS;
// Turning the switch on checks at once, but never more often than this.
const ROUTE_CHECK_GAP_MS = MIN_MS;
// A refused sign-in repeats every 5 minutes against the company mailbox; after this many in a row the
// timer checks hourly until the switch is turned off and on again or the server restarts.
const LOGIN_FAILURE_LIMIT = 3;
const SLOW_CHECK_EVERY_MS = 60 * MIN_MS;
const MAX_SCANNED = 1000;
const MAX_READ = 50;
const FETCH_BATCH = 200;
const MAX_HEADER_CHARS = 64 * 1024;
const IMAP_TIMEOUT_MS = 60 * 1000;
const MAX_READER_BYTES = 8 * 1024 * 1024;
const DEFAULT_HOST = "imap.gmail.com";
const DEFAULT_PORT = 993;

// Why a check failed, in words for a Super Admin. Never server text or mail content.
const FAIL_TEXT = Object.freeze({
	credentials: "The mailbox sign-in is not set on this server.",
	connect: "The mailbox could not be reached.",
	greeting: "The mailbox could not be reached.",
	login: "The mailbox refused the sign-in.",
	examine: "The label could not be opened.",
	search: "The mailbox's answer could not be read.",
	flags: "The mailbox's answer could not be read.",
	headers: "The mailbox's answer could not be read.",
	changed: "The label changed during the check; the next check tries again.",
	timeout: "The mailbox did not answer within a minute.",
	other: "The check failed.",
});
const JOB_TRACKING_NOTE = "Job Tracking could not be read, so loads already added were not ruled out.";

const LEDGER_SQL = `
	CREATE TABLE IF NOT EXISTS ${LEDGER} (
		alert_key TEXT PRIMARY KEY,
		waiting_count INTEGER DEFAULT 0,
		oldest_received TEXT DEFAULT '',
		first_seen TEXT,
		alerted_at TEXT,
		resolved_at TEXT
	)
`;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const INTERNALDATE_RE = /^ ?(\d{1,2})-([A-Za-z]{3})-(\d{4}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})$/;
const HEADER_LITERAL_RE = /BODY\[HEADER\.FIELDS[^\]]{0,200}\](?:<\d{1,10}>)?\s{0,4}\u0001LIT(\d{1,6})\u0001/i;

const iso = (ms) => (ms === null || ms === undefined || !Number.isFinite(ms) ? null : new Date(ms).toISOString());
const errorKind = (e) => String((e && (e.code || e.name)) || "error").slice(0, 40);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function stageError(stage) {
	const err = new Error(`stall check stopped at ${stage}`);
	err.stage = stage;
	return err;
}

function imapQuote(s) {
	if (/[\r\n\0]/.test(String(s))) throw stageError("credentials");
	return `"${String(s).replace(/(["\\])/g, "\\$1")}"`;
}

// IMAP SINCE's "DD-Mon-YYYY", from UTC parts so the server's own zone never moves it.
function imapSinceDate(d) {
	return `${String(d.getUTCDate()).padStart(2, "0")}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
}

// Gmail's receive time ("05-Mar-2026 14:21:09 +0000") in epoch ms, or null.
function parseInternalDate(text) {
	const m = INTERNALDATE_RE.exec(String(text || ""));
	if (!m) return null;
	const month = MONTHS.findIndex((n) => n.toLowerCase() === m[2].toLowerCase());
	if (month < 0) return null;
	const offsetMin = (m[7] === "-" ? -1 : 1) * (Number(m[8]) * 60 + Number(m[9]));
	const ms = Date.UTC(Number(m[3]), month, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6])) - offsetMin * MIN_MS;
	return Number.isFinite(ms) ? ms : null;
}

// An answer's own lines: each literal's bytes are skipped by count, so mail text can't pose as one.
function protocolLines(buf) {
	const lines = [];
	let at = 0;
	while (at < buf.length) {
		const eol = buf.indexOf("\r\n", at);
		if (eol < 0) break;
		const line = buf.toString("latin1", at, eol);
		lines.push(line);
		at = eol + 2;
		const literal = /\{(\d{1,10})\}$/.exec(line);
		if (literal) at += Number(literal[1]);
	}
	return lines;
}

function searchHits(lines) {
	const found = lines.filter((line) => /^\* SEARCH(?: |$)/i.test(line));
	if (!found.length) throw stageError("search");
	const seqs = new Set();
	for (const line of found) {
		for (const word of line.slice(8).trim().split(/ +/).filter(Boolean)) {
			if (!/^[1-9]\d{0,9}$/.test(word)) throw stageError("search");
			seqs.add(Number(word));
		}
	}
	return [...seqs].sort((a, b) => a - b);
}

// FLAGS and INTERNALDATE per message: server text only, no mail content in this answer.
function flagAnswers(buf) {
	const out = new Map();
	for (const { seq, chunk } of parseFetchResponse(buf)) {
		const flags = /\bFLAGS \(([^)]{0,1000})\)/i.exec(chunk);
		if (!flags) continue;
		const words = flags[1].split(/\s+/).map((w) => w.toLowerCase());
		const date = /\bINTERNALDATE "([^"]{1,40})"/i.exec(chunk);
		out.set(Number(seq), {
			seen: words.includes("\\seen"),
			flagged: words.includes("\\flagged"),
			receivedMs: date ? parseInternalDate(date[1]) : null,
		});
	}
	return out;
}

function headerAnswers(buf, scanFilenames) {
	const out = new Map();
	for (const { seq, chunk, lits } of parseFetchResponse(buf)) {
		const literal = HEADER_LITERAL_RE.exec(chunk);
		if (!literal || !lits[Number(literal[1])]) continue;
		const block = lits[Number(literal[1])].toString("utf8").slice(0, MAX_HEADER_CHARS);
		const subject = (block.match(/^Subject:[ \t]*([^\r\n]*(?:\r\n[ \t][^\r\n]*)*)/im) || [])[1];
		const from = (block.match(/^From:[ \t]*([^\r\n]*(?:\r\n[ \t][^\r\n]*)*)/im) || [])[1];
		out.set(Number(seq), {
			subject: subject ? decodeSubject(subject) : "",
			fromAddress: parseFromAddress(from),
			attachmentNames: scanFilenames ? attachmentNamesFromBodyStructure(chunk.replace(/\u0001LIT\d+\u0001/g, "")) : [],
		});
	}
	return out;
}

// One read-only session (EXAMINE, SEARCH, FETCH with BODY.PEEK) that never sets or clears a flag: a
// mail marked read is one n8n skips, the very failure this looks for. Resolves the unread, starred
// mail older than WAIT_AFTER_MS, oldest first (`read` false past MAX_READ); rejects with err.stage.
function readMailbox(opts) {
	const {
		user, pass, mailbox, nowMs, scanFilenames = true,
		host = DEFAULT_HOST, port = DEFAULT_PORT, timeoutMs = IMAP_TIMEOUT_MS,
	} = opts || {};
	if (!user || !pass || !mailbox || /[\r\n\0]/.test(`${user}${pass}${mailbox}`)) return Promise.reject(stageError("credentials"));
	return new Promise((resolve, reject) => {
		const reader = createImapReader({ maxBytes: MAX_READER_BYTES });
		const sock = tls.connect(port, host, { servername: host });
		let stage = "connect";
		let tag = 0;
		let done = false;
		const finish = (err, val) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			try {
				sock.write("aZ LOGOUT\r\n");
				sock.end();
			} catch {
				// the socket is already gone
			}
			const drop = setTimeout(() => sock.destroy(), 2000);
			if (typeof drop.unref === "function") drop.unref();
			if (err) reject(err);
			else resolve(val);
		};
		const timer = setTimeout(() => finish(stageError("timeout")), timeoutMs);
		sock.on("data", (d) => reader.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
		sock.on("error", () => finish(stageError(stage)));
		sock.on("close", () => finish(stageError(stage)));

		const send = async (command) => {
			tag++;
			const t = `a${tag}`;
			const answer = reader.expect(new RegExp(`^${t} (?:OK|NO|BAD)\\b`, "i"));
			sock.write(`${t} ${command}\r\n`);
			const buf = await answer;
			const lines = protocolLines(buf);
			if (!new RegExp(`^${t} OK\\b`, "i").test(lines[lines.length - 1] || "")) throw stageError(stage);
			// An EXPUNGE moves the sequence numbers, so a later FETCH could read the wrong message.
			if (lines.some((line) => /^\* \d+ EXPUNGE\b/i.test(line))) throw stageError("changed");
			return { buf, lines };
		};

		(async () => {
			stage = "greeting";
			await reader.expectGreeting();
			stage = "login";
			await send(`LOGIN ${imapQuote(user)} ${imapQuote(pass)}`);
			stage = "examine";
			await send(`EXAMINE ${imapQuote(mailbox)}`);
			stage = "search";
			const since = imapSinceDate(new Date(nowMs - LOOKBACK_DAYS * DAY_MS));
			const hits = searchHits((await send(`SEARCH UNSEEN FLAGGED SINCE ${since}`)).lines);
			const scanned = hits.slice(0, MAX_SCANNED);
			stage = "flags";
			const old = [];
			for (let i = 0; i < scanned.length; i += FETCH_BATCH) {
				const batch = scanned.slice(i, i + FETCH_BATCH);
				const answers = flagAnswers((await send(`FETCH ${batch.join(",")} (FLAGS INTERNALDATE)`)).buf);
				for (const seq of batch) {
					const a = answers.get(seq);
					if (!a) throw stageError(stage);
					// The search already asked for these; the flags are read again so a loose search can't widen it.
					if (a.seen || !a.flagged) continue;
					if (a.receivedMs !== null && a.receivedMs > nowMs - WAIT_AFTER_MS) continue;
					old.push({ seq, receivedMs: a.receivedMs });
				}
			}
			// Oldest first, so the read cap leaves out the newest; a date that won't read sorts as oldest.
			old.sort((a, b) => (a.receivedMs ?? 0) - (b.receivedMs ?? 0));
			stage = "headers";
			const toRead = old.slice(0, MAX_READ);
			const items = `BODY.PEEK[HEADER.FIELDS (SUBJECT FROM)]${scanFilenames ? " BODYSTRUCTURE" : ""}`;
			const read = toRead.length
				? headerAnswers((await send(`FETCH ${toRead.map((m) => m.seq).join(",")} (${items})`)).buf, scanFilenames)
				: new Map();
			const mail = old.map((m) => {
				const h = read.get(m.seq);
				return h ? { ...m, read: true, ...h } : { ...m, read: false, subject: "", fromAddress: "", attachmentNames: [] };
			});
			return { mail, overCap: hits.length - scanned.length };
		})().then((val) => finish(null, val), (e) => finish(e && e.stage ? e : stageError(stage)));
	});
}

// The Load IDs a mail names, read as the reconcile job reads them: the subject, then the PDF's file
// name. The body is never fetched; a mail it would have named counts as waiting.
function loadIdsOf(mail, scanFilenames) {
	return extractMessageLoadNumbers(
		{ subject: mail.subject, attachmentNames: mail.attachmentNames },
		{ scanFilenames, scanBody: false },
	).map((c) => c.loadNumber);
}

// The wanted keys already a load. Job Tracking first; the aliases and the archive only narrow, and
// the archive is read only for a key the others left.
async function knownKeys(wanted, sources) {
	const known = new Set();
	if (!wanted.length) return { known, jobTrackingRead: true };
	const add = (ids) => {
		for (const id of ids || []) {
			const k = normalizeLoadId(id);
			if (k) known.add(k);
		}
	};
	let jobTrackingRead = true;
	try {
		add(await sources.jobTracking());
	} catch {
		jobTrackingRead = false;
	}
	try {
		if (sources.aliases) add(await sources.aliases());
	} catch {
		// without the aliases a mail can only count as waiting
	}
	if (sources.archive && wanted.some((k) => !known.has(k))) {
		try {
			add(await sources.archive());
		} catch {
			// without the archive a mail can only count as waiting
		}
	}
	return { known, jobTrackingRead };
}

// What the mailbox read means: mail the mailbox sent itself is not a rate con; mail whose Load ID
// is already a load was ingested; the rest waits, a mail with no readable Load ID included.
async function judgeMail(found, { selfAddress = "", scanFilenames = true, sources = {} } = {}) {
	const self = parseFromAddress(selfAddress || "");
	const candidates = [];
	let fromSelf = 0;
	for (const m of found.mail || []) {
		if (m.read && self && m.fromAddress === self) {
			fromSelf++;
			continue;
		}
		const keys = m.read ? [...new Set(loadIdsOf(m, scanFilenames).map(normalizeLoadId).filter(Boolean))] : [];
		candidates.push({ receivedMs: m.receivedMs, keys });
	}
	const wanted = [...new Set(candidates.flatMap((c) => c.keys))];
	const { known, jobTrackingRead } = sources.jobTracking
		? await knownKeys(wanted, sources)
		: { known: new Set(), jobTrackingRead: wanted.length === 0 };
	const waiting = candidates.filter((c) => !c.keys.some((k) => known.has(k)));
	const dates = waiting.map((c) => c.receivedMs).filter((ms) => ms !== null && Number.isFinite(ms));
	const overCap = Number(found.overCap) || 0;
	return {
		count: waiting.length + overCap,
		oldestMs: dates.length ? dates.reduce((a, b) => Math.min(a, b)) : null,
		unreadable: waiting.filter((c) => !c.keys.length).length + overCap,
		ingested: candidates.length - waiting.length,
		fromSelf,
		jobTrackingRead,
	};
}

// "35 min", "2 h 5 min".
function waitText(ms) {
	const min = Math.max(0, Math.floor(ms / MIN_MS));
	if (min < 60) return `${min} min`;
	return `${Math.floor(min / 60)} h ${min % 60} min`;
}

// The stall email: a count and the oldest wait. Never a subject, a sender or a load number.
function alertEmail({ count, oldestMs, jobTrackingRead = true }, nowMs, mailbox) {
	const many = count !== 1;
	const wait = oldestMs === null || oldestMs === undefined ? "more than 10 minutes" : waitText(nowMs - oldestMs);
	const subject = `Rate-con ingestion stalled: ${count} email${many ? "s" : ""} waiting`;
	const html =
		(many
			? `<p><b>${count} rate-con emails are waiting in the ${esc(mailbox)} label</b>; the oldest has waited ${esc(wait)}.</p>`
			: `<p><b>A rate-con email has waited ${esc(wait)} in the ${esc(mailbox)} label.</b></p>`) +
		`<p>n8n normally takes each unread, starred rate con within a minute or two and marks it read. ` +
		`${many ? "These are" : "This one is"} still unread, and ` +
		// Say only what was checked: an unread sheet leaves every mail counted.
		`${jobTrackingRead === false ? JOB_TRACKING_NOTE : `no load in Job Tracking matches ${many ? "them" : "it"}.`}</p>` +
		`<p>To recover: add the load from the Job Board (drop the rate-con PDF there), or check the n8n workflow. ` +
		`An email in the label that is not a rate con stops counting once it is marked read in Gmail.</p>` +
		`<p style="color:#888;font-size:12px;">Sent once per stall. The banner in the app clears by itself once nothing is waiting.</p>`;
	return { subject, html };
}

// The switch as stored, with who set it last. Anything unreadable reads as off.
function readSettings(db) {
	try {
		const row = db.prepare("SELECT value, updated_at, updated_by FROM app_settings WHERE key = ?").get(SETTINGS_KEY);
		const v = row ? JSON.parse(row.value) : null;
		return {
			enabled: Boolean(v && typeof v === "object" && v.enabled === true),
			updatedAt: (row && row.updated_at) || null,
			updatedBy: (row && row.updated_by) || null,
		};
	} catch {
		return { enabled: false, updatedAt: null, updatedBy: null };
	}
}

function writeSettings(db, enabled, by, nowMs) {
	db.prepare(`INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
		.run(SETTINGS_KEY, JSON.stringify({ enabled: enabled === true }), iso(nowMs), String(by || "").slice(0, 100));
}

// A settings body -> { enabled } or { error }: exactly { enabled: true | false }.
function settingsPatch(body) {
	if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "Send the setting as an object." };
	const keys = Object.keys(body);
	if (keys.length !== 1 || keys[0] !== "enabled") return { error: "Send enabled as true or false, and nothing else." };
	if (typeof body.enabled !== "boolean") return { error: "The switch is true or false." };
	return { enabled: body.enabled };
}

const emptyState = () => ({ checkedAt: null, result: null, reason: null, waiting: 0, oldestMs: null, unreadable: 0, note: null });

function create(deps = {}) {
	const {
		db,
		envOff = false,
		credentials = () => null,
		mailbox = "RATECONs",
		scanFilenames = true,
		selfAddress = () => "",
		loadIdSources = {},
		alertMailbox = () => "",
		sendEmail = async () => false,
		notifyChange = () => {},
		logAudit = () => {},
		log = console,
		clock = () => Date.now(),
		read = readMailbox,
		imapTimeoutMs = IMAP_TIMEOUT_MS,
	} = deps;
	if (!db) throw new Error("ratecon-stall-watchdog: create needs db");
	db.exec(LEDGER_SQL);
	alertChannels.prepareLedger(db, LEDGER, [], log);

	let state = emptyState();
	let running = null;
	let lastStartMs = null;
	let loginFailures = 0;
	const hourly = () => loginFailures >= LOGIN_FAILURE_LIMIT;

	function login() {
		const c = credentials();
		return c && c.user && c.pass ? { user: String(c.user), pass: String(c.pass) } : null;
	}

	// Why no check runs, or null. The server's emergency off wins over the in-app switch.
	function blockedReason() {
		if (envOff) return "env_off";
		if (!readSettings(db).enabled) return "off";
		if (!login()) return "no_mailbox";
		return null;
	}

	const signatureOf = () => JSON.stringify([blockedReason(), state.result, state.reason, state.waiting, state.oldestMs, state.note, hourly()]);
	let lastSignature = signatureOf();

	// Open screens follow a change of what they show; an unchanged check tells nobody.
	function noteChange() {
		const sig = signatureOf();
		if (sig === lastSignature) return;
		lastSignature = sig;
		try {
			notifyChange(NOTIFY_DOMAIN);
		} catch (e) {
			log.error(`[ratecon-stall] open screens could not be told (${errorKind(e)})`);
		}
	}

	function setState(next) {
		const before = state;
		state = next;
		if (before.result !== next.result || before.waiting !== next.waiting) {
			if (next.result === "waiting") log.warn(`[ratecon-stall] ${next.waiting} rate-con email(s) waiting${next.oldestMs !== null ? `, the oldest since ${iso(next.oldestMs)}` : ""}`);
			else if (next.result === "ok" && before.result === "waiting") log.log("[ratecon-stall] nothing waiting any more");
		}
		noteChange();
	}

	// The banner's answer: a count and the oldest receive time, never a subject, sender or load number.
	function bannerState() {
		if (blockedReason()) return { on: false, waiting: 0, oldestSince: null };
		return { on: true, waiting: state.waiting, oldestSince: iso(state.oldestMs) };
	}

	function openStall() {
		try {
			return db.prepare(`SELECT * FROM ${LEDGER} WHERE alert_key = ? AND resolved_at IS NULL`).get(ALERT_KEY) || null;
		} catch {
			return null;
		}
	}

	function adminView() {
		const settings = readSettings(db);
		const blocked = blockedReason();
		const open = blocked ? null : openStall();
		return {
			settings,
			envOff: envOff === true,
			mailboxConfigured: Boolean(login()),
			blocked,
			status: blocked ? null : {
				checkedAt: iso(state.checkedAt),
				result: state.result,
				reason: state.reason,
				waiting: state.waiting,
				oldestSince: iso(state.oldestMs),
				unreadable: state.unreadable,
				note: state.note,
				checking: running !== null,
				hourly: hourly(),
			},
			stall: open ? { since: open.first_seen || null, emailedAt: open.emailed_at || null } : null,
			rules: { checkEveryMinutes: CHECK_EVERY_MS / MIN_MS, waitMinutes: WAIT_AFTER_MS / MIN_MS, lookbackDays: LOOKBACK_DAYS, mailbox },
		};
	}

	// One email per stall: the ledger's open row is the stall; a new one (or one back after the
	// cooldown) owes the email again. The banner is this alert's in-app channel.
	async function alertStall(verdict, nowMs) {
		alertChannels.prepareLedger(db, LEDGER, [], log);
		const at = iso(nowMs);
		const oldest = iso(verdict.oldestMs) || "";
		const seen = db.prepare(`SELECT * FROM ${LEDGER} WHERE alert_key = ?`).get(ALERT_KEY);
		if (!seen || seen.resolved_at) {
			const cleared = Date.parse((seen && seen.resolved_at) || "");
			const sameStall = Boolean(seen) && Number.isFinite(cleared) && nowMs - cleared < REALERT_COOLDOWN_MS;
			if (seen && !sameStall) alertChannels.reset(db, LEDGER, "alert_key", ALERT_KEY);
			db.prepare(`INSERT INTO ${LEDGER} (alert_key, waiting_count, oldest_received, first_seen, alerted_at, resolved_at)
				VALUES (?, ?, ?, ?, NULL, NULL)
				ON CONFLICT(alert_key) DO UPDATE SET waiting_count = excluded.waiting_count, oldest_received = excluded.oldest_received,
					resolved_at = NULL,
					first_seen = CASE WHEN ? = 1 THEN first_seen ELSE excluded.first_seen END,
					alerted_at = CASE WHEN ? = 1 THEN alerted_at ELSE NULL END`)
				.run(ALERT_KEY, verdict.count, oldest, at, sameStall ? 1 : 0, sameStall ? 1 : 0);
		} else {
			db.prepare(`UPDATE ${LEDGER} SET waiting_count = ?, oldest_received = ? WHERE alert_key = ?`).run(verdict.count, oldest, ALERT_KEY);
		}
		const row = db.prepare(`SELECT * FROM ${LEDGER} WHERE alert_key = ?`).get(ALERT_KEY);
		if (!alertChannels.owesRow(db, LEDGER, row)) return { emailed: false, reason: "already_told" };
		if (alertChannels.expired(row, nowMs)) {
			alertChannels.giveUp(db, LEDGER, "alert_key", ALERT_KEY, new Date(nowMs));
			log.warn("[ratecon-stall] the stall email is given up: still undelivered 48 h after the banner went up");
			return { emailed: false, reason: "gave_up" };
		}
		if (alertChannels.ready(db, LEDGER) && !alertChannels.retryDue(row, nowMs)) return { emailed: false, reason: "backoff" };
		const owed = alertChannels.claim(db, LEDGER, "alert_key", ALERT_KEY, new Date(nowMs));
		if (!owed) return { emailed: false, reason: "claimed" };
		const to = alertMailbox();
		const { subject, html } = alertEmail(verdict, nowMs, mailbox);
		const sent = await alertChannels.sendOwed({
			db, table: LEDGER, keyCol: "alert_key", key: ALERT_KEY, owed, log, tag: "[ratecon-stall]",
			email: to ? async () => (await sendEmail(to, subject, html)) === true : null,
			// The banner is up from the check that found the stall, so this channel is told as it is stamped.
			inApp: () => {},
		});
		if (sent.emailed || sent.notified) {
			db.prepare(`UPDATE ${LEDGER} SET alerted_at = ? WHERE alert_key = ? AND alerted_at IS NULL`).run(iso(clock()), ALERT_KEY);
		}
		log.log(`[ratecon-stall] stall alert: email ${sent.emailState}`);
		return { emailed: sent.emailed, reason: sent.emailed ? "sent" : "not_sent" };
	}

	function resolveStall(nowMs) {
		db.prepare(`UPDATE ${LEDGER} SET resolved_at = ? WHERE alert_key = ? AND resolved_at IS NULL`).run(iso(nowMs), ALERT_KEY);
	}

	// Off, nothing is watched: the banner goes and the open stall closes. Turned on again within the
	// re-alert cooldown, mail still waiting is the same stall (no second email); later, a new one.
	function standDown() {
		loginFailures = 0;
		setState(emptyState());
		resolveStall(clock());
	}

	async function runCheck() {
		if (blockedReason()) {
			standDown();
			return;
		}
		const who = login();
		const startedMs = clock();
		lastStartMs = startedMs;
		let found;
		try {
			found = await read({ user: who.user, pass: who.pass, mailbox, nowMs: startedMs, scanFilenames, timeoutMs: imapTimeoutMs });
		} catch (e) {
			if (blockedReason()) {
				standDown();
				return;
			}
			const stage = e && FAIL_TEXT[e.stage] ? e.stage : "other";
			loginFailures = stage === "login" ? loginFailures + 1 : 0;
			// The banner keeps what the last good check saw: a failure says nothing new about the mail.
			setState({ ...state, checkedAt: clock(), result: "failed", reason: FAIL_TEXT[stage] });
			log.warn(`[ratecon-stall] couldn't check the mailbox (${stage})`);
			if (stage === "login" && loginFailures === LOGIN_FAILURE_LIMIT) {
				log.warn(`[ratecon-stall] ${LOGIN_FAILURE_LIMIT} refused sign-ins in a row: checking hourly until the switch is turned off and on`);
			}
			return;
		}
		loginFailures = 0;
		const verdict = await judgeMail(found, { selfAddress: selfAddress(), scanFilenames, sources: loadIdSources });
		// The switch may have gone off while the mailbox was read.
		if (blockedReason()) {
			standDown();
			return;
		}
		const nowMs = clock();
		setState({
			checkedAt: nowMs,
			result: verdict.count ? "waiting" : "ok",
			reason: null,
			waiting: verdict.count,
			oldestMs: verdict.oldestMs,
			unreadable: verdict.unreadable,
			note: verdict.count && !verdict.jobTrackingRead ? JOB_TRACKING_NOTE : null,
		});
		if (verdict.count) await alertStall(verdict, nowMs);
		else resolveStall(nowMs);
	}

	// One check at a time; a second caller shares the one running. Never rejects.
	function check() {
		if (running) return running;
		running = runCheck()
			.catch((e) => {
				log.error(`[ratecon-stall] the check failed (${errorKind(e)})`);
				try {
					setState({ ...state, checkedAt: clock(), result: "failed", reason: FAIL_TEXT.other });
				} catch {
					// the state stays as the last check left it
				}
			})
			.finally(() => {
				running = null;
			});
		return running;
	}

	function kickCheck() {
		if (running || (lastStartMs !== null && clock() - lastStartMs < ROUTE_CHECK_GAP_MS)) return;
		check().catch((e) => log.error(`[ratecon-stall] a check threw outside its own guard (${errorKind(e)})`));
	}

	// A timer tick: a check, except an hour apart once sign-ins keep being refused. Off always runs,
	// so the stand-down (and its reset) happens. Answers the check's promise, or null when skipped.
	function tick() {
		if (!blockedReason() && hourly() && lastStartMs !== null && clock() - lastStartMs < SLOW_CHECK_EVERY_MS) return null;
		return check().catch((e) => log.error(`[ratecon-stall] a check threw outside its own guard (${errorKind(e)})`));
	}

	function start({ setInterval: every = setInterval, setTimeout: after = setTimeout } = {}) {
		for (const t of [after(tick, FIRST_CHECK_DELAY_MS), every(tick, CHECK_EVERY_MS)]) {
			if (t && typeof t.unref === "function") t.unref();
		}
		log.log(`[ratecon-stall] checks every ${CHECK_EVERY_MS / MIN_MS} min while the in-app switch is on${envOff ? "; switched off on this server (RATECON_STALL_WATCHDOG_ENABLED)" : ""}`);
		return true;
	}

	function mount(app, { requireRole, refuseCrossOrigin } = {}) {
		if (typeof requireRole !== "function") throw new Error("ratecon-stall-watchdog: mount needs requireRole");
		if (typeof refuseCrossOrigin !== "function") throw new Error("ratecon-stall-watchdog: mount needs refuseCrossOrigin");
		const superAdmin = requireRole("Super Admin");
		const actor = (req) => String((req.session && req.session.user && req.session.user.username) || "");
		const word = (on) => (on ? "on" : "off");

		app.get(STATUS_PATH, requireRole("Super Admin", "Dispatcher"), function rateconStallBanner(req, res) {
			res.set("Cache-Control", "no-store");
			try {
				return res.json(bannerState());
			} catch (e) {
				log.error(`[ratecon-stall] the banner could not be read (${errorKind(e)})`);
				return res.status(500).json({ error: "The stall check could not be read.", code: "STALL_READ_FAILED" });
			}
		});

		app.get(ADMIN_PATH, superAdmin, function rateconStallWatchdogStatus(req, res) {
			res.set("Cache-Control", "no-store");
			try {
				return res.json(adminView());
			} catch (e) {
				log.error(`[ratecon-stall] the status could not be read (${errorKind(e)})`);
				return res.status(500).json({ error: "The stall check could not be read.", code: "STALL_READ_FAILED" });
			}
		});

		// The switch: audited on each change, and open screens follow. Turning it on checks at once.
		app.put(SETTINGS_PATH, superAdmin, refuseCrossOrigin, function rateconStallWatchdogSettings(req, res) {
			const parsed = settingsPatch(req.body);
			if (parsed.error) return res.status(400).json({ error: parsed.error, code: "INVALID_SETTINGS" });
			try {
				const before = readSettings(db);
				if (before.enabled === parsed.enabled) return res.json({ ...adminView(), changed: false });
				writeSettings(db, parsed.enabled, actor(req), clock());
				logAudit(req, "ratecon_stall_watchdog_settings", "app_settings", SETTINGS_KEY,
					`Rate-con stall watchdog: ${word(before.enabled)} -> ${word(parsed.enabled)}`);
				if (parsed.enabled) {
					noteChange();
					kickCheck();
				} else {
					standDown();
				}
				return res.json({ ...adminView(), changed: true });
			} catch (e) {
				log.error(`[ratecon-stall] the setting could not be saved (${errorKind(e)})`);
				return res.status(500).json({ error: "The setting could not be saved.", code: "SETTINGS_WRITE_FAILED" });
			}
		});
	}

	return { mount, start, check, tick, bannerState, adminView, blockedReason };
}

module.exports = {
	SETTINGS_KEY,
	STATUS_PATH,
	ADMIN_PATH,
	SETTINGS_PATH,
	NOTIFY_DOMAIN,
	LEDGER,
	CHECK_EVERY_MS,
	WAIT_AFTER_MS,
	LOOKBACK_DAYS,
	REALERT_COOLDOWN_MS,
	LOGIN_FAILURE_LIMIT,
	SLOW_CHECK_EVERY_MS,
	MAX_READ,
	FAIL_TEXT,
	JOB_TRACKING_NOTE,
	create,
	readMailbox,
	judgeMail,
	knownKeys,
	alertEmail,
	waitText,
	parseInternalDate,
	imapSinceDate,
	settingsPatch,
	readSettings,
};
