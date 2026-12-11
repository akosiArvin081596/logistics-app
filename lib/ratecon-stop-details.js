// Every rate-con detail, per stop: what the drag-and-drop extraction asks Gemini for beside its 24 fields,
// the bounded shape a load keeps it in (SQLite ratecon_stop_details), the numbers Pickup Info and
// Drop-off Info carry, and what each role is shown. Used only while the Super Admin's switch is on
// (lib/ratecon-stop-details-runtime.js); off, nothing here runs.
//
// What is kept: the reading with every deny-list number and carrier-number shape withheld at save
// (maskForStorage()), so no copy of the record holds one.
// What each role sees:
//   - Super Admin: everything kept.
//   - Dispatcher: contact inside text withheld (#525), and any line holding a deny-list number withheld.
//   - Driver (his own load): each stop line through lib/driver-instructions.js's driver rules (no
//     amounts, carrier identifiers or account numbers, contact withheld, flagged lines hidden); the
//     customer requirements as one block under the same rules, sentence by sentence, amounts withheld in
//     place (SHOW_REQUIREMENT_AMOUNTS_TO_DRIVER). The shipment-issues contact lines are not shown to a
//     driver: their phones and emails are withheld from him by #525, and a line telling the carrier
//     whom to call is dispatch's to act on.
//
// Pure: no network, DB, fs or environment reads; callers pass the deny-list context. The text comes from
// rate cons anyone can email in: every input is capped before a pattern runs, every quantifier is bounded.
"use strict";

const brokerContact = require("./broker-contact");
const di = require("./driver-instructions");

const SCHEMA_VERSION = 1;
// The key Gemini answers the stop details under; it never rides in the review's `fields`.
const FIELD = "Stop Details";
// The review's number fields. The two existing ones keep their names and carry every number of the first
// pickup and the last delivery, "; "-joined; the four new ones exist only while the switch is on.
const PU_FIELD = "P/U Reference Number";
const DEL_FIELD = "Delivery Reference Number";
const LIST_FIELDS = Object.freeze(["Pickup Appointment #", "Pickup Ref #", "Delivery Appointment #", "Delivery Ref #"]);
const NUMBER_WITHHELD = di.NUMBER_WITHHELD;
const FOOTNOTE = "From the rate con. Questions: contact dispatch.";

const LIMITS = Object.freeze({
	stops: 12,
	numbersPerKind: 15,
	numberChars: 40,
	nameChars: 120,
	addressChars: 300,
	stopTypeChars: 80,
	windows: 6,
	windowLabelChars: 40,
	windowValueChars: 120,
	lines: 15,
	lineFieldChars: 120,
	instructions: 25,
	blockChars: 8000,
	equipmentChars: 200,
	issues: 4,
	textChars: 500,
	issueChars: 300,
	rawItems: 200,
	rawChars: 4000,
	storedBytes: 64 * 1024,
});

const LINE_KEYS = Object.freeze(["commodity", "weight", "units", "count", "pallets", "temp", "ref"]);
const NULLISH = new Set(["none", "n/a", "na", "null", "nil", "tbd", "unknown", "-", "--", "—"]);

// ---------------------------------------------------------------- what Gemini is asked
const PROMPT_ADDENDUM = `STOP DETAILS (the "Stop Details" object). Fill it in addition to every field above, which keep their own rules. List every stop in the order the rate con prints them: each shipper or pickup and each receiver, consignee or delivery. Copy text exactly as printed: never summarize, reword, translate or invent. Use null or an empty list when the rate con prints nothing.
- "stops": one entry per stop.
  - "type": "pickup" or "delivery".
  - "name": the facility name. "address": the stop's full address on one line.
  - "stopNumbers": every Pickup # printed for a pickup, or every Delivery # for a delivery. Each number is its own item, copied whole. When several are printed together ("A/ B", "A, B", "A; B", "A & B"), return each as its own item and never drop any part.
  - "appointmentNumbers": every appointment or confirmation number printed for this stop, each its own item.
  - "referenceNumbers": every other reference number printed for this stop (Ref #, PO #, BOL #), each its own item.
  - "stopType": how the stop is worked, as printed, such as "Drop trailer", "Live load", "Live unload" or "Preloaded". Null if none is printed.
  - "windows": every date or time line printed for this stop with its label as printed, such as {"label": "Ready Date/Time", "value": "..."} or {"label": "Drop Date/Time", "value": "..."}.
  - "lines": every row of the stop's commodity table (such as "Please ask for and confirm receipt of" or "delivery of"): "commodity", "weight" (with its unit), "units", "count", "pallets", "temp" and "ref", each as printed.
  - "instructions": the shipper's or receiver's instructions printed for this stop, one line or sentence per item, in order.
- "equipment": the rate con's Equipment line, copied whole as printed (such as the trailer type with its minimum length, width and height). Null if none is printed.
- "customerRequirements": the rate con's Customer Requirements block (load securement and strap rules, where to slide the tandems, gear such as hard hats, safety vests and closed-toe shoes, trailer specifications, check-in rules), copied whole as one text with its line breaks: every rule and every sentence, including any deduction it states. Never summarize, shorten or reorder it.
- "shipmentIssues": the line or lines saying whom to contact about shipment issues during business hours and after hours, copied as printed.
Never put the carrier's own identifiers (carrier number, MC, DOT, SCAC or any account number) or the carrier's pay (rate, line haul, fuel surcharge, accessorials, total) in any of these.`;

const STR = Object.freeze({ type: "STRING", nullable: true });
const STR_LIST = Object.freeze({ type: "ARRAY", nullable: true, items: { type: "STRING" } });
const SCHEMA_PROPERTY = Object.freeze({
	type: "OBJECT",
	nullable: true,
	properties: {
		stops: {
			type: "ARRAY",
			nullable: true,
			items: {
				type: "OBJECT",
				properties: {
					type: STR,
					name: STR,
					address: STR,
					stopType: STR,
					stopNumbers: STR_LIST,
					appointmentNumbers: STR_LIST,
					referenceNumbers: STR_LIST,
					windows: { type: "ARRAY", nullable: true, items: { type: "OBJECT", properties: { label: STR, value: STR } } },
					lines: {
						type: "ARRAY",
						nullable: true,
						items: { type: "OBJECT", properties: Object.fromEntries(LINE_KEYS.map((k) => [k, STR])) },
					},
					instructions: STR_LIST,
				},
			},
		},
		equipment: STR,
		customerRequirements: STR,
		shipmentIssues: STR_LIST,
	},
});

// What runRateConGemini() adds to its call while the switch is on: the prompt section, the schema
// property, the key it answers under, room for the longer answer, and one attempt with a longer abort
// (a failure falls back to the 24 fields alone: readWithFallback() in the runtime).
const GEMINI_EXTRA = Object.freeze({
	prompt: PROMPT_ADDENDUM,
	field: FIELD,
	schemaProperty: SCHEMA_PROPERTY,
	maxOutputTokens: 8192,
	attempts: 1,
	timeoutMs: 40 * 1000,
});

// ---------------------------------------------------------------- the kept shape
// The Unicode line and paragraph separators, built from their codes so the source holds neither.
const UNICODE_BREAKS = String.fromCharCode(0x2028, 0x2029);
const CONTROL_RE = new RegExp(`[\\u0000-\\u001f\\u007f-\\u009f${UNICODE_BREAKS}]`, "g");
const LINE_BREAK_RE = new RegExp(`\\r\\n|[\\r\\n${UNICODE_BREAKS}]`);

// One printed value: control characters gone, white space runs one space, trimmed, cut at `max`.
function cleanValue(v, max) {
	if (typeof v === "number" && Number.isFinite(v)) v = String(v);
	if (typeof v !== "string") return "";
	const s = (v.length > LIMITS.rawChars ? v.slice(0, LIMITS.rawChars) : v)
		.replace(CONTROL_RE, " ")
		.replace(/\s{2,4000}/g, " ")
		.trim();
	if (!s || NULLISH.has(s.toLowerCase())) return "";
	return s.length > max ? s.slice(0, max).trimEnd() : s;
}

// A multi-line address on one line, its lines joined with ", ".
function oneLineAddress(v) {
	if (typeof v !== "string") return "";
	const lines = v.slice(0, LIMITS.rawChars).split(LINE_BREAK_RE).map((l) => l.trim()).filter(Boolean);
	return cleanValue(lines.join(", "), LIMITS.addressChars);
}

// Lines of text from a list or one string: each item split at its line breaks, empty and repeated
// lines dropped, at most `maxItems` lines of `maxChars`.
function textLines(v, maxItems, maxChars) {
	const items = Array.isArray(v) ? v.slice(0, LIMITS.rawItems) : typeof v === "string" ? [v] : [];
	const out = [];
	for (const item of items) {
		const raw = typeof item === "string" ? item.slice(0, LIMITS.rawChars) : "";
		for (const part of raw.split(LINE_BREAK_RE)) {
			const s = cleanValue(part, maxChars);
			if (s && !out.includes(s)) out.push(s);
			if (out.length >= maxItems) return out;
		}
	}
	return out;
}

// A block kept whole (the customer requirements): a list is joined line by line, line breaks are kept
// as "\n", other control characters become a space, each line's runs of spaces one space, and runs of
// blank lines one. Nothing is reworded or reordered; only text past LIMITS.blockChars is left off.
function textBlock(v) {
	const parts = Array.isArray(v) ? v.slice(0, LIMITS.rawItems).filter((x) => typeof x === "string") : typeof v === "string" ? [v] : [];
	const lines = parts.join("\n").slice(0, LIMITS.blockChars * 2).split(LINE_BREAK_RE)
		.map((l) => l.replace(CONTROL_RE, " ").replace(/ {2,4000}/g, " ").trim());
	const out = [];
	for (const l of lines) {
		if (!l && (!out.length || out[out.length - 1] === "")) continue;
		out.push(l);
	}
	while (out.length && out[out.length - 1] === "") out.pop();
	const s = out.join("\n");
	if (!s || NULLISH.has(s.toLowerCase())) return "";
	return s.length > LIMITS.blockChars ? s.slice(0, LIMITS.blockChars) : s;
}

// A printed number on its own: 3+ letters or digits with at least one digit, and nothing but letters,
// digits, ".", "-" and "#".
const NUMBERISH_RE = /^[A-Za-z0-9][A-Za-z0-9.#-]{1,39}$/;
function numberish(s) {
	return NUMBERISH_RE.test(s) && /\d/.test(s) && s.replace(/[^A-Za-z0-9]/g, "").length >= 3;
}

// Every number in `v` (a list or one string), each kept whole. Lists split on ";", "," and line breaks;
// numbers joined by "/", "&" or "and" ("7000000001/ SAMPLE12345") split only when every part is a number
// on its own, so a value printed with a slash inside stays one value. A value over 40 characters is
// dropped, never cut (a cut number is a wrong number). Repeats are dropped.
function splitNumbers(v, max = LIMITS.numbersPerKind) {
	const items = Array.isArray(v) ? v.slice(0, LIMITS.rawItems) : [v];
	const out = [];
	const seen = new Set();
	const push = (s) => {
		const t = cleanValue(s, 200).replace(/^[#:\s]{1,10}/, "").replace(/[.:\s]{1,10}$/, "");
		if (!t || t.length > LIMITS.numberChars || !/[A-Za-z0-9]/.test(t)) return;
		const key = t.toUpperCase();
		if (seen.has(key)) return;
		seen.add(key);
		out.push(t);
	};
	for (const item of items) {
		if (out.length >= max) break;
		const raw = typeof item === "number" && Number.isSafeInteger(item) ? String(item) : typeof item === "string" ? item.slice(0, 1000) : "";
		for (const piece of raw.split(/[;,\r\n]/)) {
			const p = piece.trim();
			if (!p) continue;
			const parts = p.split(/[ \t]{0,3}(?:\/|&|\band\b)[ \t]{0,3}/i).map((x) => x.trim()).filter(Boolean);
			if (parts.length > 1 && parts.every(numberish)) parts.forEach(push);
			else push(p);
			if (out.length >= max) break;
		}
	}
	return out.slice(0, max);
}

function stopKind(v) {
	const s = cleanValue(v, 20).toLowerCase();
	if (/^(?:pick[ -]?up|shipper|origin|load)/.test(s)) return "pickup";
	if (/^(?:deliver|drop|receiver|consignee|destination|unload)/.test(s)) return "delivery";
	return "";
}

function windowsOf(v) {
	const out = [];
	for (const w of Array.isArray(v) ? v.slice(0, LIMITS.rawItems) : []) {
		if (out.length >= LIMITS.windows) break;
		if (!w || typeof w !== "object" || Array.isArray(w)) continue;
		const value = cleanValue(w.value, LIMITS.windowValueChars);
		if (value) out.push({ label: cleanValue(w.label, LIMITS.windowLabelChars) || "Date/Time", value });
	}
	return out;
}

function linesOf(v) {
	const out = [];
	for (const l of Array.isArray(v) ? v.slice(0, LIMITS.rawItems) : []) {
		if (out.length >= LIMITS.lines) break;
		if (!l || typeof l !== "object" || Array.isArray(l)) continue;
		const line = Object.fromEntries(LINE_KEYS.map((k) => [k, cleanValue(l[k], LIMITS.lineFieldChars)]));
		if (LINE_KEYS.some((k) => line[k])) out.push(line);
	}
	return out;
}

// One stop, from Gemini's answer (type, stopNumbers ...) or from a kept record (kind, numbers.stop ...),
// so a stored record is normalized again on every read.
function cleanStop(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const kind = stopKind(raw.type != null ? raw.type : raw.kind);
	if (!kind) return null;
	const kept = raw.numbers && typeof raw.numbers === "object" && !Array.isArray(raw.numbers) ? raw.numbers : {};
	const stop = {
		seq: 0,
		kind,
		name: cleanValue(raw.name, LIMITS.nameChars),
		address: oneLineAddress(raw.address),
		stopType: cleanValue(raw.stopType, LIMITS.stopTypeChars),
		windows: windowsOf(raw.windows),
		numbers: {
			stop: splitNumbers(raw.stopNumbers != null ? raw.stopNumbers : kept.stop),
			appointment: splitNumbers(raw.appointmentNumbers != null ? raw.appointmentNumbers : kept.appointment),
			reference: splitNumbers(raw.referenceNumbers != null ? raw.referenceNumbers : kept.reference),
		},
		lines: linesOf(raw.lines),
		instructions: textLines(raw.instructions, LIMITS.instructions, LIMITS.textChars),
	};
	const any = stop.name || stop.address || stop.stopType || stop.windows.length || stop.lines.length
		|| stop.instructions.length || Object.values(stop.numbers).some((l) => l.length);
	return any ? stop : null;
}

// Over LIMITS.storedBytes, items go from the end: each stop's instructions, lines and windows from the
// last stop back, then the shipment-issues lines, then whole stops. The customer requirements block is
// never cut here (it is at most LIMITS.blockChars).
function capSize(out) {
	const size = () => Buffer.byteLength(JSON.stringify(out));
	const lists = [];
	for (let i = out.stops.length - 1; i >= 0; i--) lists.push(out.stops[i].instructions, out.stops[i].lines, out.stops[i].windows);
	lists.push(out.shipmentIssues);
	for (const list of lists) {
		while (list.length && size() > LIMITS.storedBytes) list.pop();
	}
	while (out.stops.length && size() > LIMITS.storedBytes) out.stops.pop();
}

// Gemini's "Stop Details" answer (or a stored record) as kept: { v, stops, equipment,
// customerRequirements (one text, line breaks kept), shipmentIssues }, or null when it holds nothing.
// Never throws.
function normalizeStopDetails(raw) {
	try {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
		const stops = [];
		for (const s of Array.isArray(raw.stops) ? raw.stops.slice(0, LIMITS.rawItems) : []) {
			if (stops.length >= LIMITS.stops) break;
			const c = cleanStop(s);
			if (c) stops.push(c);
		}
		stops.forEach((s, i) => { s.seq = i + 1; });
		const out = {
			v: SCHEMA_VERSION,
			stops,
			equipment: cleanValue(raw.equipment, LIMITS.equipmentChars),
			customerRequirements: textBlock(raw.customerRequirements),
			shipmentIssues: textLines(raw.shipmentIssues, LIMITS.issues, LIMITS.issueChars),
		};
		if (!stops.length && !out.equipment && !out.customerRequirements && !out.shipmentIssues.length) return null;
		capSize(out);
		return out;
	} catch {
		return null;
	}
}

// A stored record's text back to the kept shape, normalized again on every read.
function parseStored(text) {
	if (typeof text !== "string" || !text || text.length > LIMITS.storedBytes * 2) return null;
	try {
		return normalizeStopDetails(JSON.parse(text));
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------- the review's number fields
function firstPickup(details) {
	return (details && Array.isArray(details.stops) ? details.stops : []).find((s) => s.kind === "pickup") || null;
}
function lastDelivery(details) {
	return [...(details && Array.isArray(details.stops) ? details.stops : [])].reverse().find((s) => s.kind === "delivery") || null;
}

// The review's six number fields from the first pickup and the last delivery (the sheet has one Pickup
// Info and one Drop-off Info cell; every stop's numbers stay in the stop details). The 24-field reading's
// own pickup and delivery number lead, as they lead the cell today. `keep(value)` says whether a number may
// reach the sheet (the deny check). Answers { fields, left }: `left` counts the numbers left out.
function listFields(details, fields, keep = () => true) {
	const pickup = firstPickup(details);
	const delivery = lastDelivery(details);
	const f = fields && typeof fields === "object" ? fields : {};
	let left = 0;
	const join = (...lists) => splitNumbers([].concat(...lists)).filter((v) => {
		const ok = keep(v);
		if (!ok) left++;
		return ok;
	}).join("; ");
	const out = {
		[PU_FIELD]: join(splitNumbers(f[PU_FIELD]), pickup ? pickup.numbers.stop : []),
		[DEL_FIELD]: join(splitNumbers(f[DEL_FIELD]), delivery ? delivery.numbers.stop : []),
		[LIST_FIELDS[0]]: join(pickup ? pickup.numbers.appointment : []),
		[LIST_FIELDS[1]]: join(pickup ? pickup.numbers.reference : []),
		[LIST_FIELDS[2]]: join(delivery ? delivery.numbers.appointment : []),
		[LIST_FIELDS[3]]: join(delivery ? delivery.numbers.reference : []),
	};
	return { fields: out, left };
}

// Whether a review's fields came from a reading made with the switch on (they carry the new fields).
function hasListFields(fields) {
	return !!fields && typeof fields === "object" && LIST_FIELDS.some((k) => Object.prototype.hasOwnProperty.call(fields, k));
}

// ---------------------------------------------------------------- Pickup Info / Drop-off Info
// Each part "LABEL#: A; B", blank parts left out; lib/load-search-refs.js reads every value after its
// label. `keep` as for listFields(); a number it refuses is left out of the cell.
function labelled(parts, keep) {
	let left = 0;
	const out = [];
	for (const [label, value] of parts) {
		const list = splitNumbers(value).filter((v) => {
			const ok = keep(v);
			if (!ok) left++;
			return ok;
		});
		if (list.length) out.push(`${label}#: ${list.join("; ")}`);
	}
	return { text: out.join(", "), left };
}

// "<shipper> REF/PU#: A; B, APPT#: C, REF#: D". The REF/PU# label is today's, so the cell still reads
// as it did for every reader of its first number.
function pickupInfoAll(fields, keep = () => true) {
	const f = fields || {};
	const company = cleanValue(f["Pickup Company Information"], 300);
	const parts = labelled([["REF/PU", f[PU_FIELD]], ["APPT", f[LIST_FIELDS[0]]], ["REF", f[LIST_FIELDS[1]]]], keep);
	return { text: [company, parts.text].filter(Boolean).join(" "), left: parts.left };
}

// "<receiver> DEL#: A; B, APPT#: C, REF#: D". With the switch on, the delivery numbers sit here, beside
// the receiver they belong to, instead of after the pickup's in Pickup Info.
function dropoffInfoAll(fields, keep = () => true) {
	const f = fields || {};
	const company = cleanValue(f["Drop-off Company Information"], 300);
	const parts = labelled([["DEL", f[DEL_FIELD]], ["APPT", f[LIST_FIELDS[2]]], ["REF", f[LIST_FIELDS[3]]]], keep);
	return { text: [company, parts.text].filter(Boolean).join(" "), left: parts.left };
}

// ---------------------------------------------------------------- gear lines
// Gear and safety rules a driver can be turned away for: shown first and marked on every view.
const GEAR_RE = /\b(?:hard[ -]?hats?|safety[ ]{1,3}(?:vests?|glasses|goggles|shoes|boots)|(?:hi|high)[ -]?vis(?:ibility)?|reflective|vests?|closed[ -]?toed?|steel[ -]?toed?|toe[ ]{1,3}shoes|ppe|gloves|long[ ]{1,3}(?:sleeves?|pants)|ear[ ]{1,3}(?:plugs|protection)|hair[ ]{1,3}nets?|rejected[ ]{1,3}without|turned[ ]{1,3}away|refused[ ]{1,3}(?:entry|service)|denied[ ]{1,3}entry)\b/i;
function isGearLine(text) {
	return typeof text === "string" && GEAR_RE.test(text.slice(0, 600));
}

// ---------------------------------------------------------------- views
function stopLabel(stop) {
	return `Stop ${stop.seq} · ${stop.kind === "pickup" ? "Pickup" : "Delivery"}`;
}

// The shape every view answers: each stop instruction as { text, gear }, the customer requirements as
// the one text they were printed as, and `gear`: the gear lines (each requirements line, and each stop
// instruction, that names gear or a turn-away), with where they come from.
function shaped(details, { issues }) {
	const line = (text) => ({ text, gear: isGearLine(text) });
	const stops = details.stops.map((s) => ({ ...s, instructions: s.instructions.map(line) }));
	const gear = [
		...details.customerRequirements.split("\n").filter(isGearLine).map((text) => ({ text, where: "Customer requirements" })),
		...stops.flatMap((s) => s.instructions.filter((l) => l.gear).map((l) => ({ text: l.text, where: stopLabel(s) }))),
	];
	const out = { v: SCHEMA_VERSION, equipment: details.equipment, stops, customerRequirements: details.customerRequirements, gear, footnote: FOOTNOTE };
	if (issues) out.shipmentIssues = details.shipmentIssues.slice();
	return out;
}

function copyDetails(details) {
	return normalizeStopDetails(JSON.parse(JSON.stringify(details || null)));
}

// A Super Admin's view: everything kept.
function superAdminView(details) {
	const d = copyDetails(details);
	return d ? shaped(d, { issues: true }) : null;
}

// Each text value of `d` through `fn` (a value it turns blank is dropped from a list), each number
// through `num` (one it answers "" for is dropped), and the requirements block through `block`.
function mapDetails(d, fn, num, block) {
	const list = (l) => l.map(fn).filter(Boolean);
	return {
		v: d.v,
		equipment: fn(d.equipment),
		stops: d.stops.map((s) => ({
			seq: s.seq,
			kind: s.kind,
			name: fn(s.name),
			address: fn(s.address),
			stopType: fn(s.stopType),
			windows: s.windows.map((w) => ({ label: fn(w.label) || "Date/Time", value: fn(w.value) })).filter((w) => w.value),
			numbers: {
				stop: s.numbers.stop.map((v) => num(v, s.kind === "pickup" ? "pickup_number" : "delivery_number")).filter(Boolean),
				appointment: s.numbers.appointment.map((v) => num(v, "appointment_number")).filter(Boolean),
				reference: s.numbers.reference.map((v) => num(v, "line_reference")).filter(Boolean),
			},
			lines: s.lines.map((l) => Object.fromEntries(LINE_KEYS.map((k) => [k, k === "ref" ? (l[k] ? num(l[k], "line_reference") : "") : fn(l[k])])))
				.filter((l) => LINE_KEYS.some((k) => l[k])),
			instructions: list(s.instructions),
		})),
		customerRequirements: block(d.customerRequirements),
		shipmentIssues: list(d.shipmentIssues),
	};
}

// A Dispatcher's view: contact inside any text withheld (#525: every email and formatted phone, and the
// load's own broker contact), a line holding a deny-list number withheld whole, and a number that holds
// either left out; the requirements block whole, a deny-list number and contact withheld in place.
// `ctx`: lib/driver-instructions.js buildContext() for the load (throws without the deny list).
function dispatcherView(details, ctx) {
	const d = copyDetails(details);
	if (!d) return null;
	const text = (s) => {
		if (!s) return "";
		if (di.holdsDeniedNumber(s, ctx)) return NUMBER_WITHHELD;
		const r = brokerContact.redactContactText(s, ctx.own);
		return r.changed ? (r.text.trim() ? r.text : brokerContact.WITHHELD_TEXT) : s;
	};
	const num = (v) => (di.holdsDeniedNumber(v, ctx) || brokerContact.hasContact(v) || brokerContact.redactContactText(v, ctx.own).changed ? "" : v);
	return shaped(mapDetails(d, text, num, (s) => di.maskBlock(s, ctx, LIMITS.blockChars)), { issues: true });
}

// The driver's customer requirements follow the 10-21 driver rules: every amount withheld in place.
// Whether a driver may read a facility's stated deduction is D's and Arvin's decision (pending); their
// yes is this one line set to true. The load's own pay stays withheld either way.
const SHOW_REQUIREMENT_AMOUNTS_TO_DRIVER = false;

// A driver's view of his own load: every value through lib/driver-instructions.js's driver rules. Names,
// addresses and the equipment line lose only deny-list numbers and contact; windows, stop types and
// commodity cells also an amount or a carrier identifier; each stop instruction line goes through the
// full deny pass and is hidden when flagged. The customer requirements stay one block, sentence by
// sentence under the same rules, amounts withheld in place (driverBlock()). `withheld` counts the lines
// and sentences left out, so the card can say so. No shipment-issues lines (see the header).
function driverView(details, ctx) {
	const d = copyDetails(details);
	if (!d) return null;
	const num = (v, type) => di.driverReference(v, type, ctx);
	const numbers = d.stops.map((s) => ({
		stop: s.numbers.stop.map((v) => num(v, s.kind === "pickup" ? "pickup_number" : "delivery_number")).filter(Boolean),
		appointment: s.numbers.appointment.map((v) => num(v, "appointment_number")).filter(Boolean),
		reference: s.numbers.reference.map((v) => num(v, "line_reference")).filter(Boolean),
	}));
	// The 7+ digit rule keeps only numbers the driver may see.
	const protect = [...new Set(numbers.flatMap((n) => [...n.stop, ...n.appointment, ...n.reference]))];
	let withheld = 0;
	const lineOf = (s) => {
		const r = di.driverLine(s, ctx, protect);
		if (!r.text) withheld++;
		return r.text;
	};
	const plain = (max) => (s) => (s ? di.driverShortText(s, ctx, { max, plain: true }) : "");
	const short = (max) => (s) => (s ? di.driverShortText(s, ctx, { max }) : "");
	const block = di.driverBlock(d.customerRequirements, ctx, { protect, showAmounts: SHOW_REQUIREMENT_AMOUNTS_TO_DRIVER, max: LIMITS.blockChars });
	withheld += block.withheld;
	const out = {
		v: d.v,
		equipment: plain(LIMITS.equipmentChars)(d.equipment),
		stops: d.stops.map((s, i) => ({
			seq: s.seq,
			kind: s.kind,
			name: plain(LIMITS.nameChars)(s.name),
			address: plain(LIMITS.addressChars)(s.address),
			stopType: short(LIMITS.stopTypeChars)(s.stopType),
			windows: s.windows.map((w) => ({ label: short(LIMITS.windowLabelChars)(w.label) || "Date/Time", value: short(LIMITS.windowValueChars)(w.value) })).filter((w) => w.value),
			numbers: numbers[i],
			lines: s.lines.map((l) => Object.fromEntries(LINE_KEYS.map((k) => [k, !l[k] ? "" : k === "ref" ? num(l[k], "line_reference") : short(LIMITS.lineFieldChars)(l[k])])))
				.filter((l) => LINE_KEYS.some((k) => l[k])),
			instructions: s.instructions.map(lineOf).filter(Boolean),
		})),
		customerRequirements: block.text,
		shipmentIssues: [],
	};
	const view = shaped(out, { issues: false });
	view.withheld = withheld;
	return view;
}

// The record as it may be kept: every text with deny-list numbers and the carrier-number shape withheld
// in place, and every number holding either dropped, so no stored copy, view or download carries one.
// `ctx`: a buildContext() context with the deny list (throws without it).
function maskForStorage(details, ctx) {
	const d = normalizeStopDetails(details);
	if (!d) return null;
	const text = (s) => (s ? di.maskDenied(s, ctx) : "");
	const num = (v) => (di.holdsCarrierNumber(v, ctx) ? "" : v);
	return normalizeStopDetails(mapDetails(d, text, num, (s) => (s ? di.maskDenied(s, ctx, LIMITS.blockChars * 2) : "")));
}

module.exports = {
	SCHEMA_VERSION,
	FIELD,
	PU_FIELD,
	DEL_FIELD,
	LIST_FIELDS,
	LINE_KEYS,
	LIMITS,
	FOOTNOTE,
	PROMPT_ADDENDUM,
	SCHEMA_PROPERTY,
	GEMINI_EXTRA,
	splitNumbers,
	normalizeStopDetails,
	parseStored,
	listFields,
	hasListFields,
	pickupInfoAll,
	dropoffInfoAll,
	isGearLine,
	SHOW_REQUIREMENT_AMOUNTS_TO_DRIVER,
	superAdminView,
	dispatcherView,
	driverView,
	maskForStorage,
};
