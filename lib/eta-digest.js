"use strict";
// THE CHR ETA DIGEST: one message listing every C.H. Robinson load that is
// Assigned (Dispatched, Assigned, Heading to Shipper, At Shipper, Loading) or
// In Transit, with its unit, location, miles left and ETA, in two copies:
// CHR's, and an internal one that also says what was dropped or flagged and why.
//
// Nothing CHR-bound is copied from a record. Each cell is built from a named
// value checked against its own rule (as lib/chr-events.js buildPayload()
// does); the values that come from data (unit, city, state) also pass the
// person-shaped check. A value that fails shows "Update to follow". No driver
// field is ever a cell. The rendered copies then pass the CHR deny list: any
// hit, or no deny list at all, holds the whole digest.
//
// THE PLACE is the truck's last known town, from its newest fix up to 72 hours
// old (lib/eld-position.js lastKnownPlaceShows()): a parked truck is not stale.
// No age is shown. A fix older than that, stamped ahead of the clock, or none:
// the location reads "Update to follow".
//
// ETAs come only from routed legs and a fix that may give one (fixGivesEta():
// up to 2 hours old, or up to 72 hours when the truck is stopped), never a
// straight-line or guessed time, and no buffer is added. Without such a fix, or
// with the leg missing, the ETA reads "Update to follow". A stopped truck
// (truckStopped(): 15 minutes in one place, or a quiet feed after a stopped fix;
// never one speed reading) gets no clock time counted from now: the cell reads
// "Stopped · 4h 15m drive left" (it may still be shown late, never on time). A
// load not started yet (Dispatched: queued behind the driver's current load;
// Assigned: accepted) has no pickup clock time, since the truck may still be on
// another load.
//
// MILES REMAINING count only once the load is In Transit (the truck to the
// receiver); before that the cell reads "After pickup". The Status cell is
// "Assigned" or "In Transit"; each row also carries `jobStatus`, the Job Status
// as the dashboard writes it, which the customer page shows instead.
//
// The internal copy still flags a fix over 30 minutes old (stale) with its age,
// for dispatch only.
//
// buildDigest(input) -> { chr, internal, flags, rows }
//   input:
//     nowMs        the build instant (fix age, ETAs, "Today"/"Tomorrow")
//     slotMs       the slot's instant, for the subject and the intro (default nowMs)
//     headers      the Job Tracking header row
//     loads        [{
//       row          the Job Tracking row, keyed by header (headers: its own, else the top-level one)
//       unit         the truck's unit number
//       fix          the truck's newest fix { lat, lng, atMs, city, state, speed (m/s) }, or null;
//                    with the job's stop evidence: stoppedSinceMs (or null) and moveUnseen
//       legs         { pickup, loaded, delivery }, each { minutes, miles } or null when routing failed:
//                    pickup = truck to shipper, loaded = shipper to receiver, delivery = truck to receiver
//       appointment  the Drop-off Appointment text, for etaVerdict()
//       receiver     { address, lat, lng } of the receiver, for etaVerdict()
//       multiStop    true, or a multiStopSignal() result
//       page         the customer tracking page's build only: its own inputs, handed back
//                    on the row (never read here, never a cell)
//     }]
//     personNames  driver names whose parts no unit, city, state or greeting may hold (each row's own Driver cell is added;
//                  a city is checked by whole words, so "Jacksonville" is kept for a driver named Jack)
//     denyList     the CHR deny list, as createRedactor() reads it; empty holds the digest
//     denyExact    the CHR connection's own values (carrier code, client id), matched as exact text
//     greeting     the configured greeting, or "" for "Hello,"
//     preview      true: both subjects start "[PREVIEW, not sent to CHR] "
//   chr       { subject, html, text }, or null when no load is listed or the digest is held
//   internal  { subject, html, text }: the CHR copy plus an "Internal only" section;
//             the one-line note when no load is listed; the hold notice when held
//   flags     { late, stale, ahead, noFix, routing, dropped, withheld, notNine,
//               duplicates, held, noDenyList, ccInternal }
//   rows      one per listed load (one per load number: of a load's rows, the
//             furthest along, the first on a tie): its cells, class, Job Status
//             and reasons (no cells when held), the fix's age and, where the
//             location shows, the fix's coordinates; with `page`, that `page` back with the raw fix
//             and legs, the on-time verdict and the name parts the checks refuse
//             (lib/fleet-track-detail.js checks it)
//
// Pure: no network, database, files, environment or clock. etaVerdict() falls
// back to the business zone only for an appointment nothing else places.

const E = require("./chr-events");
const brokerContact = require("./broker-contact");
const { STATE_ZONE } = require("./stop-zone");
const { etaVerdict } = require("./eta-on-time");
const { addDays } = require("./kpi-schedule");
const S = require("./eta-digest-schedule");
const eldPosition = require("./eld-position");
const { MOVING_MPS } = require("./voice-note-gate");

const UPDATE_TO_FOLLOW = "Update to follow";
const AFTER_PICKUP = "After pickup";
const STOPPED_TEXT = "Stopped";
const PREVIEW_PREFIX = "[PREVIEW, not sent to CHR] ";
const STALE_FIX_MS = 30 * 60 * 1000;
// lib/chr-events.js's rules, which it does not export: LOAD_NUMBER_RE, UNIT_RE,
// CITY_RE and the state part of cityBeforeState().
const LOAD_NUMBER_RE = /^\d{9}$/;
const UNIT_RE = /^[A-Za-z0-9-]{1,12}$/;
const CITY_RE = /^[A-Za-z .'-]{1,40}$/;
const STATE_PART_RE = /^([A-Za-z]{2})\.?(?:\s{1,3}\d{5}(?:-\d{4})?)?$/;
// lib/chr-events.js personShaped()'s shapes: they read as a person's data.
const SSN_SHAPE_RE = /^\d{3}-\d{2}-\d{4}$/;
const PHONE7_SHAPE_RE = /^\d{3}-\d{4}$/;
const DATE_SHAPE_RE = /^(?:\d{1,2}-\d{1,2}-(?:\d{2}|\d{4})|\d{4}-\d{1,2}-\d{1,2})$/;
const GREETING_RE = /^[A-Za-z][A-Za-z .,'!-]{0,39}$/;
const DEFAULT_GREETING = "Hello,";
const STATUS_COL_RE = /^(job[\s._-]?)?status$/i;
const ANY_STATUS_COL_RE = /status/i;

// The Job Status values listed (trimmed, any case): STATUS_LIST's trip statuses
// plus "Assigned", which the driver's accept writes. Dispatched is a load
// queued ahead of the driver; neither has started. At Receiver, Delivered and
// everything else are not listed.
const CLASS_OF = Object.freeze({
	dispatched: "not_started",
	assigned: "not_started",
	"heading to shipper": "pre_pickup",
	"at shipper": "at_pickup",
	loading: "at_pickup",
	"in transit": "in_transit",
});
const STATUS_LABEL = Object.freeze({ not_started: "Assigned", pre_pickup: "Assigned", at_pickup: "Assigned", in_transit: "In Transit" });
// The Job Status as the dashboard writes it, for each listed value: fixed words, never the cell's own text.
const JOB_STATUS_LABEL = Object.freeze({
	dispatched: "Dispatched",
	assigned: "Assigned",
	"heading to shipper": "Heading to Shipper",
	"at shipper": "At Shipper",
	loading: "Loading",
	"in transit": "In Transit",
});
const JOB_STATUSES = Object.freeze(Object.values(JOB_STATUS_LABEL));
const CLASS_ORDER = Object.freeze({ in_transit: 0, pre_pickup: 1, at_pickup: 1, not_started: 1 });
// How far along a load is: of one load's rows, the furthest along is listed.
const CLASS_RANK = Object.freeze({ not_started: 0, pre_pickup: 1, at_pickup: 2, in_transit: 3 });
const NOT_STARTED_ETA = "Pickup ETA to follow";
const COLUMNS = Object.freeze([
	["load", "Load #"], ["unit", "Unit"], ["status", "Status"], ["location", "Current Location"],
	["miles", "Miles Rem."], ["eta", "ETA"], ["notes", "Notes"],
]);
const CELL_NAMES = Object.freeze({ load: "Load #", unit: "Unit", status: "Status", location: "Location", miles: "Miles", eta: "ETA", notes: "Notes" });

// ------------------------------------------------------------------ checks

// Accents folded ("Núñez" -> "Nunez"), so an accented name still gives a token
// and still matches its plain spelling.
function fold(s) {
	return String(s == null ? "" : s).normalize("NFD").replace(/\p{M}/gu, "");
}

// lib/chr-events.js personTokens(), on folded text: the name parts a value may not hold.
function personTokens(list) {
	const out = new Set();
	for (const n of Array.isArray(list) ? list : []) {
		for (const t of fold(String(n == null ? "" : n).slice(0, 120)).toLowerCase().split(/[^a-z]{1,120}/)) if (t.length >= 3) out.add(t);
	}
	return [...out];
}

// lib/chr-events.js personShaped(), name parts on folded text: a person's shape,
// contact data or name part. `wholeWord`: a name part counts only as a whole
// word of the value, so a place name built on one ("Jacksonville") is kept.
function personShaped(v, tokens, { wholeWord = false } = {}) {
	if (SSN_SHAPE_RE.test(v) || PHONE7_SHAPE_RE.test(v) || DATE_SHAPE_RE.test(v)) return true;
	if (brokerContact.hasContact(v)) return true;
	const low = fold(v).toLowerCase();
	if (!wholeWord) return tokens.some((t) => low.includes(t));
	const words = new Set(low.split(/[^a-z]{1,200}/));
	return tokens.some((t) => words.has(t));
}

function text(v, cap) {
	return String(v == null ? "" : v).slice(0, cap).trim();
}

// A fix's state: { code } by the state-part rule, a state stop-zone knows and
// the person-shaped check, else { code: null, check } naming the check that failed.
function stateCode(raw, tokens) {
	const v = text(raw, 40);
	if (!v) return { code: null, check: "no state value" };
	const m = STATE_PART_RE.exec(v);
	const code = m ? m[1].toUpperCase() : null;
	if (!code || !Object.prototype.hasOwnProperty.call(STATE_ZONE, code)) return { code: null, check: "state check" };
	return personShaped(v, tokens) ? { code: null, check: "person-shaped check" } : { code };
}

// A value from data: its own rule, then the person-shaped check. -> { value } or { check }.
function acceptText(tokens, raw, rule, check, opts) {
	const v = text(raw, 200);
	if (!v) return { check: `no ${check} value` };
	if (!rule(v)) return { check: `${check} check` };
	return personShaped(v, tokens, opts) ? { check: "person-shaped check" } : { value: v };
}

// The one acceptance rule for a unit and a location shown outside the company: the
// digest's load rows and the all-trucks page's trucks without a load both call it.
//   acceptCell("unit", raw, tokens)                 -> { value } or { check }
//   acceptCell("location", { city, state }, tokens) -> { value: "City, ST" } or { check }
// A city's name parts count by whole words; `check` names the check that failed. A
// city that reads as the placeholder itself stands alone, with no state.
function acceptCell(cell, raw, tokens) {
	const names = Array.isArray(tokens) ? tokens : [];
	if (cell === "unit") return acceptText(names, raw, (v) => UNIT_RE.test(v), "unit");
	if (cell !== "location") throw new TypeError("acceptCell: the cell is unit or location");
	const place = raw && typeof raw === "object" ? raw : {};
	const city = acceptText(names, place.city, (v) => CITY_RE.test(v), "city", { wholeWord: true });
	if (city.check || city.value === UPDATE_TO_FOLLOW) return city;
	const state = stateCode(place.state, names);
	return state.code ? { value: `${city.value}, ${state.code}` } : { check: state.check };
}

// createRedactor().hits() reads at most 4000 characters, so longer text is read
// in overlapping windows: any span of up to 1000 characters falls whole in one.
const HIT_WINDOW = 3000;
const HIT_STEP = 2000;
function hitsAnywhere(red, s) {
	const str = String(s == null ? "" : s);
	for (let i = 0; i < str.length || i === 0; i += HIT_STEP) {
		if (red.hits(str.slice(i, i + HIT_WINDOW))) return true;
		if (i + HIT_WINDOW >= str.length) break;
	}
	return false;
}

// ------------------------------------------------------------------ text

function durationText(minutes) {
	const total = Math.max(0, Math.round(minutes));
	const d = Math.floor(total / 1440);
	const h = Math.floor((total % 1440) / 60);
	const m = total % 60;
	if (d) return h ? `${d}d ${h}h` : `${d}d`;
	if (h) return m ? `${h}h ${m}m` : `${h}h`;
	return `${m}m`;
}

function milesText(miles) {
	return Math.round(miles).toLocaleString("en-US");
}

// "Today, 5:45 PM CST", "Tomorrow, 6:15 AM CST", "Dec 7, 6:15 AM CST", on the
// Central clock with the ETA instant's own abbreviation.
function etaText(etaMs, nowMs) {
	const day = S.centralDay(etaMs);
	const today = S.centralDay(nowMs);
	const clock = S.clockLabel(etaMs);
	if (day === today) return `Today, ${clock}`;
	if (day === addDays(today, 1)) return `Tomorrow, ${clock}`;
	const date = S.dateLabel(etaMs);
	return `${date.slice(0, date.lastIndexOf(","))}, ${clock}`;
}

function escapeHtml(v) {
	return String(v == null ? "" : v)
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

// ------------------------------------------------------------------ rows

function legOf(raw) {
	if (!raw || typeof raw !== "object") return null;
	const minutes = Number(raw.minutes);
	const miles = Number(raw.miles);
	if (!Number.isFinite(minutes) || minutes < 0 || !Number.isFinite(miles) || miles < 0) return null;
	return { minutes, miles };
}

// The fix's own report says the truck stands still: a readable speed (m/s) at or
// below dispatch's moving threshold (lib/voice-note-gate.js MOVING_MPS). One
// reading alone is no evidence of a stop: see truckStopped().
function fixReportsStopped(fix) {
	const raw = fix && typeof fix === "object" ? fix.speed : null;
	const speed = raw === null || raw === undefined || raw === "" ? NaN : Number(raw);
	return Number.isFinite(speed) && speed >= 0 && speed <= MOVING_MPS;
}

// How long a truck's fixes must stay in one place, or its feed stay quiet, to count as stopped.
const STOPPED_EVIDENCE_MS = 15 * 60 * 1000;

// Is the truck stopped, on evidence rather than one speed reading (a light, or a
// device that stores a missing speed as 0)? Its newest fix reports stopped, and
// either its fixes stayed in one place for 15 minutes (fix.stoppedSinceMs,
// lib/voice-note-gate.js stoppedSinceMs() as lib/eta-digest-job.js reads it), or
// its feed has been quiet over 15 minutes since, unless its last move came with
// no speed to show it (fix.moveUnseen). Otherwise it is moving.
function truckStopped(fix, nowMs) {
	if (!fix || typeof fix !== "object" || !fixReportsStopped(fix)) return false;
	const atMs = Number(fix.atMs);
	const ageMs = nowMs - atMs;
	if (!Number.isFinite(ageMs) || ageMs < 0) return false;
	const since = fix.stoppedSinceMs === null || fix.stoppedSinceMs === undefined ? NaN : Number(fix.stoppedSinceMs);
	if (Number.isFinite(since) && atMs - since >= STOPPED_EVIDENCE_MS) return true;
	return ageMs > STOPPED_EVIDENCE_MS && fix.moveUnseen !== true;
}

// May an ETA or the miles left be measured from a fix `ageMs` old? Up to 2 hours,
// as every tracker rules (lib/eld-position.js fixAllowsEta()); past that only
// while the truck is stopped (truckStopped()) and its town still shows. Never a
// fix stamped ahead of the clock.
function etaFromFixAge(ageMs, fix) {
	if (!Number.isFinite(ageMs) || ageMs < 0) return false;
	if (eldPosition.fixAllowsEta(ageMs)) return true;
	return eldPosition.lastKnownPlaceShows(ageMs) && truckStopped(fix, Number(fix && fix.atMs) + ageMs);
}

// The same for a fix ({ atMs, speed }) at nowMs: the one rule the job's legs and the rows follow.
function fixGivesEta(fix, nowMs) {
	if (!fix || typeof fix !== "object") return false;
	return etaFromFixAge(nowMs - Number(fix.atMs), fix);
}

function statusOf(row, headers) {
	const hs = Array.isArray(headers) ? headers : [];
	const col = hs.find((h) => STATUS_COL_RE.test(h)) || hs.find((h) => ANY_STATUS_COL_RE.test(h));
	return col ? text(row && row[col], 64).replace(/\s{1,64}/g, " ") : "";
}

// One listed load's row: named, checked values only.
function buildRow({ loadNumber, cls, status, load, nowMs, tokens }) {
	const reasons = [];
	const dropped = [];
	const flags = { late: false, stale: false, ahead: false, noFix: false, routing: false };
	const legsDown = new Set();
	const routingDown = (leg) => {
		if (legsDown.has(leg)) return;
		legsDown.add(leg);
		flags.routing = true;
		reasons.push(`Routing unavailable (${leg} leg)`);
	};
	const drop = (cell, check) => {
		dropped.push(cell);
		reasons.push(`${CELL_NAMES[cell]} dropped (${check})`);
		return UPDATE_TO_FOLLOW;
	};
	const accept = (cell, raw) => {
		const r = acceptCell(cell, raw, tokens);
		return r.check ? drop(cell, r.check) : r.value;
	};

	const unit = accept("unit", load.unit);

	// The fix: present and readable. A fix stamped ahead of the clock has no known
	// age (as lib/eld-position.js publicTrackShowsFix() rules). Its town shows up
	// to 72 hours; an ETA needs a fix fixGivesEta() accepts.
	const fix = load.fix && typeof load.fix === "object" ? load.fix : null;
	const fixAt = fix ? Number(fix.atMs) : NaN;
	const hasFix = fix !== null && Number.isFinite(fixAt) && Number.isFinite(Number(fix.lat)) && Number.isFinite(Number(fix.lng));
	const ageMs = nowMs - fixAt;
	const fresh = hasFix && ageMs >= 0 && ageMs <= STALE_FIX_MS;
	const placed = hasFix && eldPosition.lastKnownPlaceShows(ageMs);
	const etaOk = hasFix && etaFromFixAge(ageMs, fix);
	const legs = load.legs && typeof load.legs === "object" ? load.legs : {};
	const pickup = legOf(legs.pickup);
	const loaded = legOf(legs.loaded);
	const delivery = legOf(legs.delivery);

	// The leg the ETA needs (none before the load starts).
	const etaLeg = cls === "in_transit" ? ["delivery", delivery] : cls === "pre_pickup" ? ["pickup", pickup] : cls === "at_pickup" ? ["loaded", loaded] : null;

	// Internal only: why the fix is not fresh. The customer copy shows no age.
	if (!hasFix) {
		flags.noFix = true;
		reasons.push("No ELD position");
	} else if (ageMs < 0) {
		flags.stale = true;
		flags.ahead = true;
		reasons.push("ELD time ahead of the clock");
	} else if (!fresh) {
		flags.stale = true;
		reasons.push(`Stale ELD data, last seen ${durationText(ageMs / 60000)} ago`);
	}

	const location = placed ? accept("location", { city: fix.city, state: fix.state }) : UPDATE_TO_FOLLOW;
	// A stopped truck (truckStopped(): evidence, not one speed reading) is not driving,
	// so no clock time is counted from now: the cell says it is stopped and how long
	// the drive is from where it stands.
	const stopped = hasFix && truckStopped(fix, nowMs);
	let eta;
	let etaMs = null;
	// The earliest a stopped truck could arrive, for the late verdict only.
	let earliestMs = null;
	if (cls === "not_started") {
		eta = NOT_STARTED_ETA;
	} else if (!etaOk) {
		eta = UPDATE_TO_FOLLOW;
	} else if (!etaLeg[1]) {
		routingDown(etaLeg[0]);
		eta = UPDATE_TO_FOLLOW;
	} else if (cls === "at_pickup") {
		eta = `${durationText(etaLeg[1].minutes)} drive after loading`;
	} else if (stopped) {
		earliestMs = nowMs + Math.round(etaLeg[1].minutes) * 60000;
		const drive = durationText(etaLeg[1].minutes);
		eta = cls === "in_transit" ? `${STOPPED_TEXT} · ${drive} drive left` : `${STOPPED_TEXT} · ${drive} drive to pickup; delivery ETA: ${AFTER_PICKUP}`;
	} else {
		etaMs = nowMs + Math.round(etaLeg[1].minutes) * 60000;
		eta = cls === "in_transit" ? etaText(etaMs, nowMs) : `Pickup ETA ${etaText(etaMs, nowMs)}; delivery ETA: ${AFTER_PICKUP}`;
	}

	// Miles left count only once the load is In Transit, from the truck to the
	// receiver; before pickup no figure is shown, loaded or not.
	let miles;
	if (cls !== "in_transit") {
		miles = AFTER_PICKUP;
	} else if (!etaOk) {
		miles = UPDATE_TO_FOLLOW;
	} else if (!delivery) {
		routingDown("delivery");
		miles = UPDATE_TO_FOLLOW;
	} else {
		miles = milesText(delivery.miles);
	}

	// A multi-stop load's appointment cell may be an earlier stop's, so it gets no verdict.
	const multi = load.multiStop === true || Boolean(load.multiStop && load.multiStop.multiStop === true);
	const notes = [];
	let onTime = null;
	const verdictMs = etaMs !== null ? etaMs : earliestMs;
	if (cls === "in_transit" && verdictMs !== null && !multi) {
		const receiver = load.receiver && typeof load.receiver === "object" ? load.receiver : {};
		const verdict = etaVerdict(verdictMs, text(load.appointment, 200), {
			destAddress: text(receiver.address, 300), destLat: receiver.lat, destLng: receiver.lng,
		});
		// A stopped truck can be shown late (it can't make it even leaving now), never on time.
		if (verdict) onTime = etaMs !== null || verdict.onTime === false ? verdict.onTime : null;
		if (verdict && verdict.onTime === false) {
			flags.late = true;
			notes.push("Behind appointment");
			reasons.push("Behind appointment (internal inbox Cc'd)");
		}
	}
	if (multi) notes.push("Multi-stop: ETA to final stop");

	const cells = {
		load: LOAD_NUMBER_RE.test(loadNumber) ? loadNumber : drop("load", "load number check"),
		unit,
		status: STATUS_LABEL[cls],
		location,
		miles,
		eta,
		notes: notes.join("; "),
	};
	return {
		loadNumber: cells.load === UPDATE_TO_FOLLOW ? null : loadNumber, statusClass: cls,
		jobStatus: Object.prototype.hasOwnProperty.call(JOB_STATUS_LABEL, status) ? JOB_STATUS_LABEL[status] : STATUS_LABEL[cls],
		...flags, dropped, reasons, cells,
		// For the customer tracking page (lib/customer-track-links.js): the fix's age, and its
		// coordinates only where the location cell names the place, so a map marker matches its row.
		fixAgeMs: hasFix && ageMs >= 0 ? ageMs : null,
		position: location !== UPDATE_TO_FOLLOW ? { lat: Number(fix.lat), lng: Number(fix.lng) } : null,
		// The page's own inputs handed back for its click panel, never a cell.
		...(load.page && typeof load.page === "object" ? { page: { ...load.page, fix, legs, onTime, tokens } } : {}),
	};
}

// ------------------------------------------------------------------ rendering

const STYLE = Object.freeze({
	wrap: "font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.4;color:#1f2933;",
	p: "margin:0 0 12px 0;",
	table: "border-collapse:collapse;margin:0 0 16px 0;font-size:13px;",
	th: "border:1px solid #c9d1d9;background:#f2f4f7;padding:6px 8px;text-align:left;font-weight:bold;",
	td: "border:1px solid #c9d1d9;padding:6px 8px;text-align:left;vertical-align:top;",
	late: "color:#b00020;font-weight:bold;",
	h: "margin:16px 0 8px 0;font-size:14px;font-weight:bold;",
	li: "margin:0 0 4px 0;",
});

function subjectFor(slotMs, { preview = false, internal = false } = {}) {
	const base = `LogisX Fleet ETA Update – C.H. Robinson Loads | ${S.dateLabel(slotMs)} – ${S.slotLabel(slotMs)}`;
	return `${preview ? PREVIEW_PREFIX : ""}${internal ? "[Internal] " : ""}${base}`;
}

function greetingOf(raw, tokens = []) {
	const g = text(raw, 80);
	return g && GREETING_RE.test(g) && !personShaped(g, tokens) ? g : DEFAULT_GREETING;
}

// The slot's clock time without its zone, for the intro: "7:30 AM".
function introTime(slotMs) {
	const label = S.slotLabel(slotMs);
	return label.slice(0, label.lastIndexOf(" "));
}

// One copy of the message. `internalLines` adds the "Internal only" section.
function renderCopy({ subject, greeting, slotMs, rows, internalLines = null }) {
	const intro = `Here is the ${introTime(slotMs)} status and ETA update for all active C.H. Robinson loads:`;
	const closing = "Please let us know if you need any additional details on these loads.";
	const head = COLUMNS.map(([, label]) => `<th style="${STYLE.th}">${escapeHtml(label)}</th>`).join("");
	const body = rows.map((r) => {
		const style = r.late ? `${STYLE.td}${STYLE.late}` : STYLE.td;
		return `<tr>${COLUMNS.map(([k]) => `<td style="${style}">${escapeHtml(r.cells[k])}</td>`).join("")}</tr>`;
	}).join("");
	const htmlParts = [
		`<div style="${STYLE.wrap}">`,
		`<p style="${STYLE.p}">${escapeHtml(greeting)}</p>`,
		`<p style="${STYLE.p}">${escapeHtml(intro)}</p>`,
		`<table style="${STYLE.table}"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`,
		`<p style="${STYLE.p}">${escapeHtml(closing)}</p>`,
		`<p style="${STYLE.p}">Best regards,<br>LogisX Dispatch Operations</p>`,
	];
	const textParts = [
		greeting,
		"",
		intro,
		"",
		COLUMNS.map(([, label]) => label).join(" | "),
		...rows.map((r) => COLUMNS.map(([k]) => r.cells[k]).join(" | ")),
		"",
		closing,
		"",
		"Best regards,",
		"LogisX Dispatch Operations",
	];
	if (internalLines) {
		htmlParts.push(`<p style="${STYLE.h}">Internal only</p>`);
		htmlParts.push(internalLines.length
			? `<ul>${internalLines.map((l) => `<li style="${STYLE.li}">${escapeHtml(l)}</li>`).join("")}</ul>`
			: `<p style="${STYLE.p}">Nothing was dropped or flagged.</p>`);
		textParts.push("", "Internal only", ...(internalLines.length ? internalLines.map((l) => `- ${l}`) : ["Nothing was dropped or flagged."]));
	}
	htmlParts.push("</div>");
	return { subject, html: htmlParts.join("\n"), text: textParts.join("\n") };
}

function noteCopy(subject, lines) {
	return {
		subject,
		html: `<div style="${STYLE.wrap}">\n${lines.map((l) => `<p style="${STYLE.p}">${escapeHtml(l)}</p>`).join("\n")}\n</div>`,
		text: lines.join("\n\n"),
	};
}

function rowLine(r) {
	return COLUMNS.map(([k]) => r.cells[k]).join(" | ");
}

// ------------------------------------------------------------------ the digest

function buildDigest({
	nowMs, slotMs, headers = [], loads = [], personNames = [], denyList = "", denyExact = [], greeting = "", preview = false,
} = {}) {
	if (!Number.isFinite(nowMs)) throw new TypeError("buildDigest: nowMs must be epoch milliseconds");
	const slot = Number.isFinite(slotMs) ? slotMs : nowMs;
	// The CHR connection's own values (denyExact) are matched too; only the deny
	// list itself makes the digest sendable.
	const red = E.createRedactor({ denyList, exact: Array.isArray(denyExact) ? denyExact : [] });
	const names = Array.isArray(personNames) ? personNames : [];
	const rows = [];
	const driverNames = [];
	// Load number -> its listed row (the furthest along; the first on a tie), every
	// driver on its rows and how many rows carry it.
	const picked = new Map();
	let withheld = 0;
	let notNine = 0;
	// Their Job Tracking row numbers, so dispatch can find them without the Load ID.
	const notNineRows = [];

	for (const load of Array.isArray(loads) ? loads : []) {
		if (!load || typeof load !== "object") continue;
		const hs = Array.isArray(load.headers) ? load.headers : headers;
		const proj = E.projectRow(load.row, hs);
		const verdict = E.chrLoadTest(proj, { redactor: red });
		if (verdict.verdict === "other") continue;
		if (verdict.verdict === "skip" && verdict.reason !== "load_id_not_9_digits") continue;
		// chrLoadTest() tests the protected number before the domain.
		if (verdict.verdict === "withheld" && !E.isChrDomain(proj.brokerDomain)) continue;
		const status = statusOf(load.row, hs);
		if (!status || E.CANCELLED_RE.test(status)) continue;
		const key = status.toLowerCase();
		const cls = Object.prototype.hasOwnProperty.call(CLASS_OF, key) ? CLASS_OF[key] : undefined;
		if (!cls) continue;
		if (verdict.verdict === "withheld") { withheld++; continue; }
		if (verdict.verdict !== "chr") {
			notNine++;
			const at = Number(load.row && load.row._rowIndex);
			if (Number.isInteger(at) && at > 1 && notNineRows.length < 20) notNineRows.push(at);
			continue;
		}
		driverNames.push(proj.driverName);
		const loadNumber = E.loadNumberOf(proj.loadId);
		const prev = picked.get(loadNumber);
		if (!prev) {
			picked.set(loadNumber, { cls, status: key, load, drivers: [proj.driverName], times: 1 });
			continue;
		}
		prev.times++;
		prev.drivers.push(proj.driverName);
		if (CLASS_RANK[cls] > CLASS_RANK[prev.cls]) Object.assign(prev, { cls, status: key, load });
	}
	for (const [loadNumber, p] of picked) {
		rows.push(buildRow({ loadNumber, cls: p.cls, status: p.status, load: p.load, nowMs, tokens: personTokens([...names, ...p.drivers]) }));
	}
	rows.sort((a, b) => CLASS_ORDER[a.statusClass] - CLASS_ORDER[b.statusClass] || String(a.cells.load).localeCompare(String(b.cells.load)));
	const duplicates = [...picked].filter(([, p]) => p.times > 1).map(([n, p]) => [n, p.times]);

	const count = (k) => rows.filter((r) => r[k]).length;
	const flags = {
		late: count("late"),
		stale: count("stale"),
		ahead: count("ahead"),
		noFix: count("noFix"),
		routing: count("routing"),
		dropped: rows.reduce((n, r) => n + r.dropped.length, 0),
		withheld,
		notNine,
		duplicates: duplicates.length,
		held: false,
		noDenyList: E.createRedactor({ denyList }).count === 0,
		ccInternal: false,
	};

	const label = S.slotLabel(slot);
	const chrSubject = subjectFor(slot, { preview });
	const internalSubject = subjectFor(slot, { preview, internal: true });
	const hello = greetingOf(greeting, personTokens([...names, ...driverNames]));
	const leftOut = [];
	if (withheld) leftOut.push(`${withheld} CHR load(s) left out: the Load ID holds a protected number.`);
	if (notNine) leftOut.push(`${notNine} chrobinson.com load(s) left out: the Load ID is not 9 digits${notNineRows.length ? ` (Job Tracking row ${notNineRows.join(", ")})` : ""}.`);
	for (const [n, times] of duplicates) leftOut.push(`Load ${n} is on ${times} Job Tracking rows; the furthest along is listed.`);
	const heldRows = () => rows.map(({ cells, ...rest }) => rest);

	// Without a deny list nothing can be checked for a protected number: fail closed.
	if (flags.noDenyList) {
		return {
			chr: null,
			internal: noteCopy(`[HELD] ${internalSubject}`, ["CHR deny list not loaded; nothing was sent to CHR."]),
			flags: { ...flags, held: true },
			rows: heldRows(),
		};
	}

	let chr = null;
	let internal;
	if (!rows.length) {
		internal = noteCopy(internalSubject, [`No CHR loads Assigned or In Transit at ${label}; nothing was sent to CHR.`, ...leftOut]);
	} else {
		const internalLines = [
			...rows.filter((r) => r.reasons.length).map((r) => `Load ${r.loadNumber || "(number dropped)"}: ${r.reasons.join("; ")}`),
			...leftOut,
		];
		chr = renderCopy({ subject: chrSubject, greeting: hello, slotMs: slot, rows });
		internal = renderCopy({ subject: internalSubject, greeting: hello, slotMs: slot, rows, internalLines });
	}

	// The carrier-number guard: a deny-list hit anywhere in either copy holds the
	// digest. The notice names rows by load number only, never the match.
	const copies = [chr, internal].filter(Boolean);
	if (copies.some((c) => [c.subject, c.html, c.text].some((t) => hitsAnywhere(red, t)))) {
		const rowsHit = rows.filter((r) => hitsAnywhere(red, rowLine(r)) && r.loadNumber && !red.hits(r.loadNumber)).map((r) => r.loadNumber);
		const lines = [
			`The CHR ETA digest for ${label} was held: the CHR deny list matched the message. Nothing was sent to CHR.`,
			rowsHit.length ? `Rows to check: Load ${rowsHit.join(", Load ")}.` : "The match is not inside one row: check the greeting and every row.",
			"Fix the value in LogisX; the next slot builds the digest again.",
		].map((l) => red.redact(l));
		return {
			chr: null,
			internal: noteCopy(red.redact(`[HELD] ${internalSubject}`), lines),
			flags: { ...flags, held: true, ccInternal: false },
			rows: heldRows(),
		};
	}
	flags.ccInternal = chr !== null && flags.late > 0;
	return { chr, internal, flags, rows };
}

module.exports = {
	UPDATE_TO_FOLLOW,
	AFTER_PICKUP,
	STOPPED_TEXT,
	JOB_STATUSES,
	PREVIEW_PREFIX,
	STALE_FIX_MS,
	fixReportsStopped,
	STOPPED_EVIDENCE_MS,
	truckStopped,
	etaFromFixAge,
	fixGivesEta,
	DEFAULT_GREETING,
	COLUMNS,
	buildDigest,
	subjectFor,
	greetingOf,
	renderCopy,
	escapeHtml,
	personTokens,
	personShaped,
	hitsAnywhere,
	fold,
	CITY_RE,
	stateCode,
	acceptCell,
};
