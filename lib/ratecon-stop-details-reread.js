// Rate-con stop details for loads that have none yet: which loads the re-read of loads in progress reads,
// whether a reading may become a load's record, what each one would add, why a load is left out, and the
// Super Admin's preview as a CSV. Used by lib/ratecon-stop-details-reread-runtime.js, which reads the
// sheet, the folder and Gemini.
//
// Pure: no network, DB, fs or environment reads; the caller passes the deny-list context and the month
// rules. Rate-con text is data: every value here was bounded by lib/ratecon-stop-details.js first.
"use strict";

const sd = require("./ratecon-stop-details");
const di = require("./driver-instructions");
const driveIndex = require("./ratecon-drive-index");
const brokerContact = require("./broker-contact");
const { csvRows } = require("./csv");

// Why a load gets no reading, or a reading no record. One code each; these words are the panel's and
// the CSV's (the client shows the text the server sends).
const REASONS = Object.freeze({
	delivered: "Delivered: not in progress",
	cancelled: "Cancelled",
	closed_month: "A date on the load is in a closed month",
	month_unreadable: "A date on the load can't be placed in a month",
	no_assigned_date: "No Assigned Date yet",
	not_open_month: "The Assigned Date is after this month",
	no_rate_con: "No rate con found for the load",
	drive_off: "The Rate Confirmations folder isn't set up on this server",
	drive_unreadable: "The Rate Confirmations folder couldn't be read",
	ambiguous_match: "The rate con's file name names more than one load",
	not_pdf: "The rate con isn't a PDF of 15 MB or less",
	not_confirmed: "The rate con didn't match the load's own details",
	deny_list_hit: "The reading held a carrier account number",
	read_failed: "The rate con couldn't be read (3 tries)",
	read_empty: "The reading found no stop details",
	read_partial: "The reading missed the pickup or the delivery",
	has_record: "The load already has stop details",
	rate_con_changed: "A newer rate con arrived after the preview",
	rate_con_gone: "The rate con read is no longer in the folder as n8n's, naming this load",
	not_pending: "The preview shows no reading of this load to publish",
	not_on_sheet: "The load isn't on Job Tracking",
});
// Why a load in the preview hasn't been read yet.
const WAITING = Object.freeze({
	queued: "Waiting to be read",
	budget: "Waiting for a reading slot (6 every 15 minutes, 60 a day)",
	paused: "Paused after Google's rate limit",
	ingestion_paused: "Paused while load ingestion waits on Google",
	retry: "The last reading failed; it is tried again",
	drive_unreadable: "Waiting for the Rate Confirmations folder, which couldn't be read",
});
const reasonText = (code) => REASONS[code] || "Left out";
const waitingText = (code) => WAITING[code] || WAITING.queued;

const CANCELLED_RE = /\bcancel(?:l?ed)?\b/i;
// Apply's body: at most this many Load IDs, each at most this long.
const MAX_APPLY = 500;
const LOAD_ID_MAX = 80;
// The gear lines a preview entry lists, and the characters of each.
const GEAR_LIST_MAX = 20;
const GEAR_LINE_MAX = 300;

// ---------------------------------------------------------------- which loads
// A load is read when it is not delivered, its Assigned Date is in an open month (after the newest
// locked month, up to this one: the caller's monthState()), no other date on it is in a closed month,
// and it has no stop details yet. `loads`: one entry per Load
// ID ({ key, loadId, open, status, row }); `monthsOf(row)` -> { assigned, all }, each a list of
// "YYYY-MM" or null when a date can't be placed; `monthState(mk)` -> "open" | "closed" | "future".
// A delivered or cancelled load is listed only when its months are open: a closed month's loads are
// not raised (hard rule 4). Answers [{ key, loadId, state: "eligible" | "skipped", reason, month }].
function classifyLoads(loads, { recorded, monthsOf, monthState }) {
	const out = [];
	for (const l of Array.isArray(loads) ? loads : []) {
		if (!l || !l.key || (recorded && recorded.has(l.key))) continue;
		const m = monthsOf(l.row) || { assigned: null, all: null };
		const assigned = Array.isArray(m.assigned) ? [...m.assigned].sort() : m.assigned;
		const anyClosed = (list) => Array.isArray(list) && list.some((mk) => monthState(mk) === "closed");
		const month = Array.isArray(assigned) && assigned.length ? assigned[0] : "";
		const entry = (state, reason) => ({ key: l.key, loadId: l.loadId, state, reason, month });
		if (!l.open) {
			const open = Array.isArray(assigned) && assigned.length > 0 && assigned.every((mk) => monthState(mk) === "open") && Array.isArray(m.all) && !anyClosed(m.all);
			if (open) out.push(entry("skipped", CANCELLED_RE.test(String(l.status || "").slice(0, 80)) ? "cancelled" : "delivered"));
			continue;
		}
		let reason = "";
		if (assigned === null || m.all === null) reason = "month_unreadable";
		else if (!assigned.length) reason = "no_assigned_date";
		else if (anyClosed(assigned) || anyClosed(m.all)) reason = "closed_month";
		else if (assigned.some((mk) => monthState(mk) !== "open")) reason = "not_open_month";
		out.push(reason ? entry("skipped", reason) : entry("eligible", ""));
	}
	return out;
}

// The emailed rate cons' sweep: a new load may have no Assigned Date yet, but no date on it may be in a
// closed month or unplaceable. "" when it may be read.
function sweepMonthReason(m, monthState) {
	if (!m || m.all === null || m.assigned === null) return "month_unreadable";
	return m.all.some((mk) => monthState(mk) === "closed") ? "closed_month" : "";
}

// ---------------------------------------------------------------- a reading
// Whether `text` holds a deny-list number or the carrier-number shape, line by line, a long line in
// overlapping pieces (the deny check reads at most di.LIMITS.rawChars at a time).
const PIECE = 1800;
const OVERLAP = 60;
function textHolds(text, ctx) {
	if (typeof text !== "string" || !text) return false;
	for (const line of text.split("\n")) {
		for (let i = 0; i < line.length; i += PIECE - OVERLAP) {
			if (di.holdsCarrierNumber(line.slice(i, i + PIECE), ctx)) return true;
			if (i + PIECE >= line.length) break;
		}
	}
	return false;
}

// How many values of a normalized reading hold a deny-list number or the carrier-number shape.
function denyHits(read, ctx) {
	let n = 0;
	const t = (s) => { if (textHolds(s, ctx)) n++; };
	t(read.equipment);
	t(read.customerRequirements);
	read.shipmentIssues.forEach(t);
	for (const s of read.stops) {
		[s.name, s.address, s.stopType].forEach(t);
		s.windows.forEach((w) => { t(w.label); t(w.value); });
		[...s.numbers.stop, ...s.numbers.appointment, ...s.numbers.reference].forEach(t);
		s.lines.forEach((l) => sd.LINE_KEYS.forEach((k) => t(l[k])));
		s.instructions.forEach(t);
	}
	return n;
}

const hasBothKinds = (d) => !!d && d.stops.some((s) => s.kind === "pickup") && d.stops.some((s) => s.kind === "delivery");

// One Gemini answer (the 24 fields plus "Stop Details") judged for keeping. `ctx`: a buildContext()
// context with the deny list (throws without it). Answers { outcome, read, details, hits }:
//   outcome "gain": every stop kind there, nothing withheld; "deny_list_hit": as gain, but a value held
//   a deny-list number or the carrier-number shape (masked in `details`); "read_empty" / "read_partial":
//   nothing to keep. `read`: the reading before masking, for the load match only, never kept;
//   `details`: the reading masked as it may be kept (lib/ratecon-stop-details.js maskForStorage()).
function judgeReading(fields, ctx) {
	const raw = fields && typeof fields === "object" && !Array.isArray(fields) ? fields[sd.FIELD] : null;
	const read = sd.normalizeStopDetails(raw);
	if (!read || !read.stops.length) return { outcome: "read_empty", read: null, details: null, hits: 0 };
	if (!hasBothKinds(read)) return { outcome: "read_partial", read, details: null, hits: 0 };
	const hits = denyHits(read, ctx);
	const details = sd.maskForStorage(read, ctx);
	if (!details || !details.stops.length) return { outcome: "read_empty", read, details: null, hits };
	if (!hasBothKinds(details)) return { outcome: "read_partial", read, details: null, hits };
	return { outcome: hits ? "deny_list_hit" : "gain", read, details, hits };
}

// A reading in the shape lib/driver-instructions-runtime.js extractionMatches() reads (its own load
// number, each stop's kind and city, every number), so a scanned rate con is matched to its load by
// the same rule the driver-instructions sweep uses.
function matchShape(fields, read) {
	const f = fields && typeof fields === "object" ? fields : {};
	return {
		loadNumber: f["Load Number"] == null ? "" : String(f["Load Number"]).slice(0, 80),
		stops: (read && Array.isArray(read.stops) ? read.stops : []).map((s) => {
			const city = driveIndex.cityOfAddress(s.address);
			return {
				kind: s.kind,
				place: city ? `${city},` : "",
				references: [...s.numbers.stop, ...s.numbers.appointment, ...s.numbers.reference].map((value) => ({ value })),
			};
		}),
	};
}

// ---------------------------------------------------------------- what a reading adds
// Per stop, the numbers by kind, as a person compares them with the PDF.
function stopsOf(details) {
	return (details && Array.isArray(details.stops) ? details.stops : []).map((s) => ({
		seq: s.seq,
		kind: s.kind,
		name: s.name,
		numbers: { stop: s.numbers.stop.slice(), appointment: s.numbers.appointment.slice(), reference: s.numbers.reference.slice() },
		lines: s.lines.length,
	}));
}

// What a load would gain: counts per kind, the gear lines, the equipment line.
function gainOf(details) {
	const d = details && Array.isArray(details.stops) ? details : null;
	if (!d) return null;
	const count = (k) => d.stops.reduce((n, s) => n + s.numbers[k].length, 0);
	const view = sd.superAdminView(d);
	return {
		stops: d.stops.length,
		pickups: d.stops.filter((s) => s.kind === "pickup").length,
		deliveries: d.stops.filter((s) => s.kind === "delivery").length,
		numbers: { stop: count("stop"), appointment: count("appointment"), reference: count("reference") },
		lines: d.stops.reduce((n, s) => n + s.lines.length, 0),
		instructions: d.stops.reduce((n, s) => n + s.instructions.length, 0),
		gear: (view ? view.gear : []).slice(0, GEAR_LIST_MAX).map((g) => String(g.text).slice(0, GEAR_LINE_MAX)),
		equipment: d.equipment,
		requirements: !!d.customerRequirements,
		shipmentIssues: d.shipmentIssues.length,
	};
}

// What an audit row may say of a record: counts only, never the rate con's text.
function auditCounts(details) {
	const g = gainOf(details);
	if (!g) return {};
	return { stops: g.stops, numbers: g.numbers, lines: g.lines, instructions: g.instructions, gear: g.gear.length, equipment: !!g.equipment, requirements: g.requirements };
}

// ---------------------------------------------------------------- Apply's body
// { all: true } or { loadIds: [...] } (1 to MAX_APPLY Load IDs as text), with `shownAt`: when the
// preview the Super Admin looked at was last updated, in the server's own form (toISOString()), since
// Apply refuses a preview that changed after it.
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
function applyChoice(body) {
	const usage = { error: `Send { "all": true } or { "loadIds": [...] } with 1 to ${MAX_APPLY} Load IDs, and "shownAt": the preview's time.` };
	if (!body || typeof body !== "object" || Array.isArray(body)) return usage;
	const keys = Object.keys(body).sort();
	const ms = typeof body.shownAt === "string" && ISO_RE.test(body.shownAt) ? Date.parse(body.shownAt) : NaN;
	const shownAt = Number.isFinite(ms) ? new Date(ms).toISOString() : "";
	if (!shownAt) return usage;
	if (keys.join(",") === "all,shownAt" && body.all === true) return { all: true, shownAt };
	const ids = body.loadIds;
	if (keys.join(",") === "loadIds,shownAt" && Array.isArray(ids) && ids.length >= 1 && ids.length <= MAX_APPLY
		&& ids.every((v) => typeof v === "string" && v.trim() && v.length <= LOAD_ID_MAX)) {
		return { loadIds: [...new Set(ids.map((v) => v.trim()))], shownAt };
	}
	return usage;
}

// ---------------------------------------------------------------- the preview's totals and CSV
// `loads`: the preview's entries as GET answers them ({ status, reason, read }).
function totalsOf(loads) {
	const list = Array.isArray(loads) ? loads : [];
	const inScope = list.filter((l) => l.eligible);
	const skipped = new Map();
	for (const l of list) if (l.status === "skipped") skipped.set(l.reason, (skipped.get(l.reason) || 0) + 1);
	return {
		eligible: inScope.length,
		read: inScope.filter((l) => l.read).length,
		gained: inScope.filter((l) => l.status === "pending").length,
		published: inScope.filter((l) => l.status === "published").length,
		waiting: inScope.filter((l) => l.status === "waiting").length,
		skipped: [...skipped.entries()].map(([reason, count]) => ({ reason, text: reasonText(reason), count }))
			.sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
	};
}

const CSV_HEADER = Object.freeze(["Load ID", "Status", "Why", "Assigned month", "Rate con file", "From", "Read at", "Stop", "Stop kind", "Stop name",
	"Pickup or delivery #s", "Appointment #s", "Ref #s", "Commodity lines", "Gear lines", "Equipment"]);
const STATUS_WORDS = Object.freeze({ pending: "Would gain", published: "Published", waiting: "Waiting", skipped: "Left out" });
const SOURCE_WORDS = Object.freeze({ drive: "Rate Confirmations folder", dropped: "Dropped on the dashboard" });

// One row per stop of a reading that would be published, one row for every other load: the columns
// the panel shows, so a person can open each PDF and compare. A file leaves the app, so every text cell
// has its contact withheld (#525); lib/csv.js quotes every cell and keeps a leading "=", "+", "-" or "@"
// from reading as a formula.
function previewCsv(loads) {
	const text = (v) => (typeof v === "string" ? brokerContact.redactContactText(v, null).text : v);
	const rows = [CSV_HEADER.slice()];
	for (const l of Array.isArray(loads) ? loads : []) {
		const file = l.file || {};
		const why = l.status === "skipped" ? reasonText(l.reason) : l.status === "waiting" ? waitingText(l.waiting) : "";
		const head = [l.loadId, STATUS_WORDS[l.status] || l.status, why, l.month || "", file.name || "", SOURCE_WORDS[file.source] || "", l.readAt || ""];
		const gain = l.gain || null;
		const stops = Array.isArray(l.stops) ? l.stops : [];
		if (l.status !== "pending" || !stops.length) {
			rows.push([...head, "", "", "", "", "", "", "", "", ""].map(text));
			continue;
		}
		for (const s of stops) {
			rows.push([...head, s.seq, s.kind === "pickup" ? "Pickup" : "Delivery", s.name || "",
				s.numbers.stop.join("; "), s.numbers.appointment.join("; "), s.numbers.reference.join("; "), s.lines,
				gain ? gain.gear.join(" | ") : "", gain ? gain.equipment : ""].map(text));
		}
	}
	return `${csvRows(rows)}\r\n`;
}

module.exports = {
	REASONS,
	WAITING,
	MAX_APPLY,
	CSV_HEADER,
	reasonText,
	waitingText,
	classifyLoads,
	sweepMonthReason,
	denyHits,
	judgeReading,
	matchShape,
	stopsOf,
	gainOf,
	auditCounts,
	applyChoice,
	totalsOf,
	previewCsv,
};
