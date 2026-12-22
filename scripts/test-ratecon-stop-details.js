#!/usr/bin/env node
/**
 * scripts/test-ratecon-stop-details.js: every rate-con detail, per stop (L7).
 *
 *   §1 numbers kept whole: two numbers joined by "/", a list with commas and semicolons, a value with
 *      a slash inside, repeats, a value too long to keep.
 *   §2 the kept shape: stop kinds, order, windows, commodity lines, instructions at line breaks,
 *      "None" and blanks dropped, the caps, a stored record read back.
 *   §3 the meeting's three rate-con shapes (made up), through the review's list fields into Pickup Info
 *      and Drop-off Info: today's cell first and whole, then the numbers the stop details add, and
 *      lib/load-search-refs.js finding every number there.
 *   §4 the deny check: a deny-list number, the carrier-number shape and a phone never reach a cell.
 *   §5 what each role is shown: Super Admin all; Dispatcher with contact and deny-list lines withheld;
 *      the driver with gear lines first, no amounts, no shipment-issues contact lines, flagged lines
 *      hidden and a count of what was left out.
 *   §6 off is today: buildJobTrackingRow() without the new cells, and runRateConGemini() (lifted from
 *      server.js) build exactly today's cells and request, whatever it is passed; the stop details' own
 *      call (lib/ratecon-stop-details-gemini.js): its own prompt and schema, the key in a header, one
 *      attempt cut at its timeout.
 *   §7 the switch and the routes (lib/ratecon-stop-details-runtime.js): off by default, on only with the
 *      deny list loaded, audited, open screens told; dispatch's route; the driver's own load only; the
 *      second call's budget (readAfterFields).
 *   §8 POST /api/loads/ratecon/extract, lifted from server.js with the real runRateConGemini() and the
 *      real stop-details call over one faked fetch: the 24-field request byte for byte the same with the
 *      switch on; on, a second request of its own after the 24 fields; a failed, empty or skipped second
 *      call leaves the 24 fields as read; masking and caps on its answer.
 *   §9 POST /api/loads/from-ratecon, lifted whole: off, and on without stop details, today's cells; on,
 *      today's cells then every added number, and the load's record written; a deny-list number left out
 *      with a warning.
 *
 * Made-up loads, places, numbers and people only; the deny value is invented. No network, no app.db.
 *   node scripts/test-ratecon-stop-details.js
 *   SERVER_ROOT=<a copy of a base checkout> node scripts/test-ratecon-stop-details.js   # a base: fails
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createRequire } = require("module");
const Database = require("better-sqlite3");
const { closure, liftRoute, indexDeclarations } = require("./lib/server-lift");

const HERE = path.join(__dirname, "..");
const ROOT = process.env.SERVER_ROOT ? path.resolve(process.env.SERVER_ROOT) : HERE;
const SRC = require("./lib/server-source").serverSource();
const hereRequire = createRequire(path.join(HERE, "server.js"));
const load = (rel) => { try { return require(path.join(ROOT, rel)); } catch { return null; } };

let pass = 0;
const failures = [];
function ok(name, cond, detail) {
	if (cond) { pass++; return true; }
	failures.push(name);
	console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
	return false;
}
function eq(name, actual, expected) {
	const a = JSON.stringify(actual);
	const e = JSON.stringify(expected);
	return ok(name, a === e, `expected ${e}, got ${a}`);
}
const section = (t) => console.log(`\n── ${t}`);
async function guard(name, fn) {
	try { await fn(); } catch (err) { ok(name, false, `threw: ${err && err.message}`); }
}

const sd = load("lib/ratecon-stop-details.js");
const runtimeLib = load("lib/ratecon-stop-details-runtime.js");
const geminiLib = load("lib/ratecon-stop-details-gemini.js");
const rateconLoad = load("lib/ratecon-load.js");
const rateconNormalize = load("lib/ratecon-normalize.js");
const searchRefs = load("lib/load-search-refs.js");
const brokerContact = load("lib/broker-contact.js");
const di = load("lib/driver-instructions.js");

const QUIET = { log() {}, info() {}, warn() {}, error() {} };
// An invented deny-list value (digits only), and a context the way the server builds one.
const DENY = "88812345";
const WITHHELD_RE = /broker|phone|e-?mail|contact|\bfax\b|mobile|\bcell\b/i;
const ctxFor = (extra = {}) => di.buildContext({ denyList: DENY, amounts: ["$1,250.00"], contactEntries: [["Phone Number", "555-010-0142"]], loadId: "LX770001", ...extra });

// ------------------------------------------------------------------ the meeting's three shapes
// A: two numbers joined by "/", a line ref #, weight and a bale count, and customer requirements.
const SHAPE_A = {
	stops: [
		{
			type: "pickup", name: "Sample Paper Mill", address: "100 Test Mill Rd\nSpringfield, IL 62701",
			stopNumbers: ["7000000001/ SAMPLE12345"], appointmentNumbers: [], referenceNumbers: ["10000001-00001"],
			windows: [{ label: "Ready Date/Time", value: "12/10 08:00 - 16:00" }],
			lines: [{ commodity: "Kraft paper rolls", weight: "43,500 lb", units: "Bale", count: "1", pallets: null, temp: null, ref: "10000001-00001" }],
			instructions: ["Check in at the guard shack."],
		},
		{ type: "delivery", name: "Sample Box Plant", address: "200 Sample Ave, Riverton, WY 82501", stopNumbers: ["D0000-555"], instructions: [] },
	],
	equipment: "Van - Min L=53 W=102 H=110",
	customerRequirements: "Hard hats, safety vests and closed-toe shoes are required on site.\nDrivers are rejected without PPE.\n"
		+ "Slide the tandems to the rear-most hole before dropping a trailer at Door 12. A $100 deduction applies when the tandems are not slid.\n"
		+ "Two straps per bundle; trailer must be clean and dry.",
	shipmentIssues: ["For shipment issues call 555-010-0100 during business hours, 555-010-0101 after hours."],
};
const REQUIREMENTS_A = SHAPE_A.customerRequirements;
// What the driver reads of it: the amount withheld in place, everything else as printed.
const REQUIREMENTS_A_DRIVER = REQUIREMENTS_A.replace("A $100 deduction", "A [amount withheld] deduction");
// B: several Pickup # plus an appointment #, a commodity table with pallets, and per-stop instructions.
const SHAPE_B = {
	stops: [
		{
			type: "Shipper", name: "Sample Foods DC", address: "300 Example Pkwy, Dallas, TX 75201",
			stopNumbers: ["P0000-111-222333; P0000-111-444555, 900000001"], appointmentNumbers: ["900000001"],
			stopType: "*** DROP TRAILER ***",
			windows: [{ label: "Ready Date/Time", value: "12/11 06:00" }, { label: "Drop Date/Time", value: "12/11 06:00 - 14:00" }],
			lines: [
				{ commodity: "Canned goods", weight: "9,823 lb", units: "Pallets", count: "30", pallets: "30", temp: null, ref: null },
				{ commodity: "Canned goods", weight: "9,822 lb", units: "Pallets", count: "29", pallets: "29", temp: null, ref: null },
			],
			instructions: ["Quantity 59 pallets.\nScale ticket required at the gate."],
		},
		{
			type: "Consignee", name: "Sample Grocery", address: "400 Demo Blvd, Tulsa, OK 74103",
			stopNumbers: ["DEL-0000-42"], appointmentNumbers: ["APPT-7711"], referenceNumbers: ["PO-55501"],
			instructions: ["Receiving hours 22:00 - 05:00.", "Lumper on site; ask for a receipt."],
		},
	],
	shipmentIssues: ["Shipment issues: 555-010-0110 (8-5), after hours 555-010-0111."],
};
const FIELDS = {
	"Load Number": "LX770001", Rate: "$1,250.00", "Broker Name": "Pat Example", "Broker Phone": "555-010-0142",
	"Pickup Company Information": "Sample Paper Mill", "Pickup Address": "100 Test Mill Rd, Springfield, IL 62701",
	"Drop-off Company Information": "Sample Box Plant", "Drop-off Address": "200 Sample Ave, Riverton, WY 82501",
	"P/U Reference Number": "7000000001", "Delivery Reference Number": null,
};

// ------------------------------------------------------------------ §1
function numbersSection() {
	section("§1 numbers kept whole");
	if (!ok("lib/ratecon-stop-details.js exists", !!sd)) return;
	eq("two numbers joined by \"/\": both kept", sd.splitNumbers("7000000001/ SAMPLE12345"), ["7000000001", "SAMPLE12345"]);
	eq("a list with \";\" and \",\": every number", sd.splitNumbers(["P0000-111-222333; P0000-111-444555, 900000001"]), ["P0000-111-222333", "P0000-111-444555", "900000001"]);
	eq("joined by \"&\" or \"and\": both", sd.splitNumbers(["AB1234 & CD5678", "EF9012 and GH3456"]), ["AB1234", "CD5678", "EF9012", "GH3456"]);
	eq("a value with a slash inside that isn't two numbers stays whole", sd.splitNumbers("LOT 4/5"), ["LOT 4/5"]);
	eq("repeats dropped (any case); a leading # and a trailing period gone", sd.splitNumbers(["#ab1234", "AB1234.", "ab1234"]), ["ab1234"]);
	eq("a value over 40 characters is dropped, never cut", sd.splitNumbers(["X".repeat(41), "OK1234"]), ["OK1234"]);
	eq("at most 15 per kind", sd.splitNumbers(Array.from({ length: 30 }, (_, i) => `N${1000 + i}`)).length, 15);
	eq("numbers given as numbers", sd.splitNumbers([700000001]), ["700000001"]);
	// A list past 1,000 characters is cut there; the number the cut falls inside is left off, never kept part.
	const items = Array.from({ length: 120 }, (_, i) => `N${String(i).padStart(7, "0")}`);
	const cutList = sd.splitNumbers(`PU12, ${items.join(", ")}`, 200);
	eq("a list cut at 1,000 characters: every kept value whole, the one cut through left off",
		[cutList.every((v) => v === "PU12" || items.includes(v)), cutList[cutList.length - 1]], [true, "N0000098"]);
	eq("...a value padded with a long run of spaces is still kept (spaces count once before the cut)",
		sd.splitNumbers(`PU12${" ".repeat(1200)}, Z1111`), ["PU12", "Z1111"]);
}

// ------------------------------------------------------------------ §2
function shapeSection() {
	section("§2 the kept shape");
	if (!sd) return ok("the kept shape (no module)", false);
	const a = sd.normalizeStopDetails(SHAPE_A);
	const b = sd.normalizeStopDetails(SHAPE_B);
	eq("stops in order with their kinds and numbers", b.stops.map((s) => [s.seq, s.kind]), [[1, "pickup"], [2, "delivery"]]);
	eq("\"Shipper\" / \"Consignee\" read as pickup / delivery; a stop of no known kind is dropped",
		sd.normalizeStopDetails({ stops: [{ type: "Stop", name: "X" }, { type: "Consignee", name: "Y" }] }).stops.map((s) => s.kind), ["delivery"]);
	eq("a multi-line address on one line", a.stops[0].address, "100 Test Mill Rd, Springfield, IL 62701");
	eq("the stop type and both windows, as printed", [b.stops[0].stopType, b.stops[0].windows.map((w) => w.label)], ["*** DROP TRAILER ***", ["Ready Date/Time", "Drop Date/Time"]]);
	eq("every commodity line, its pallets kept", b.stops[0].lines.map((l) => [l.weight, l.pallets]), [["9,823 lb", "30"], ["9,822 lb", "29"]]);
	eq("instructions split at line breaks", b.stops[0].instructions, ["Quantity 59 pallets.", "Scale ticket required at the gate."]);
	eq("\"None\", null and blanks dropped", sd.normalizeStopDetails({ stops: [{ type: "pickup", name: "None", address: "  ", stopNumbers: ["N/A", "AB1234"] }] }).stops[0],
		{ seq: 1, kind: "pickup", name: "", address: "", stopType: "", windows: [], numbers: { stop: ["AB1234"], appointment: [], reference: [] }, lines: [], instructions: [] });
	eq("at most 12 stops", sd.normalizeStopDetails({ stops: Array.from({ length: 20 }, (_, i) => ({ type: "pickup", name: `S${i}` })) }).stops.length, 12);
	eq("nothing in it, or not an object: null", [sd.normalizeStopDetails({ stops: [] }), sd.normalizeStopDetails("text"), sd.normalizeStopDetails([1])], [null, null, null]);
	const big = { stops: [{ type: "pickup", instructions: Array.from({ length: 200 }, (_, i) => `${"y".repeat(480)} ${i}`) }], customerRequirements: "z".repeat(20000) };
	const capped = sd.normalizeStopDetails(big);
	ok("the caps hold: at most 25 instruction lines, an 8,000-character requirements block, 64 KB stored",
		capped.stops[0].instructions.length <= 25 && capped.customerRequirements.length === 8000 && Buffer.byteLength(JSON.stringify(capped)) <= 64 * 1024);
	eq("the equipment line kept whole", a.equipment, "Van - Min L=53 W=102 H=110");
	eq("the customer requirements kept whole: every line and sentence, the deduction too, in order", a.customerRequirements, REQUIREMENTS_A);
	eq("...a list joined line by line; spaces tidied, blank-line runs one, nothing reworded",
		sd.normalizeStopDetails({ customerRequirements: ["Rule  one.", "", "", "Rule two\t applies."] }).customerRequirements, "Rule one.\n\nRule two applies.");
	eq("a stored record reads back as kept; unreadable text is null", [sd.parseStored(JSON.stringify(a)), sd.parseStored("{not json"), sd.parseStored("")], [a, null, null]);
}

// ------------------------------------------------------------------ §3
function meetingSection() {
	section("§3 the meeting's three shapes, into Pickup Info and Drop-off Info");
	if (!sd) return ok("the meeting's shapes (no module)", false);
	const values = (cell) => searchRefs.labelledRefs(cell).map((r) => r.value);
	// Today's single-number cell, for the record: the "/" stops the search after the first number.
	ok("(today) a cell holding \"7000000001/ SAMPLE12345\" is found by its first number only",
		!values(rateconLoad.buildPickupInfo({ "Pickup Company Information": "Sample Paper Mill", "P/U Reference Number": "7000000001/ SAMPLE12345" })).includes("SAMPLE12345"));

	if (!ok("the cells are built from the 24 fields and the list fields (infoCells)", typeof sd.infoCells === "function")) return;
	const today = (f) => [rateconLoad.buildPickupInfo(f), rateconLoad.buildDropoffInfo(f)];
	const cellsOf = (f) => { const c = sd.infoCells(f); return [c.pickupInfo, c.dropoffInfo]; };

	const a = sd.normalizeStopDetails(SHAPE_A);
	const la = sd.listFields(a, FIELDS);
	eq("A: the list fields hold only what the stop details add: the number joined by \"/\", the ref # and the delivery #",
		[Object.keys(la.fields), la.fields["More Pickup #"], la.fields["Pickup Ref #"], la.fields["More Delivery #"]],
		[["More Pickup #", "Pickup Appointment #", "Pickup Ref #", "More Delivery #", "Delivery Appointment #", "Delivery Ref #"], "SAMPLE12345", "10000001-00001", "D0000-555"]);
	const ca = cellsOf({ ...FIELDS, ...la.fields });
	eq("A: each cell is today's, whole, then the added numbers, labelled", ca,
		["Sample Paper Mill REF/PU#: 7000000001, PU#: SAMPLE12345, REF#: 10000001-00001", "Sample Box Plant DEL#: D0000-555"]);
	ok("A: the search finds SAMPLE12345 and the ref # in Pickup Info, the delivery # in Drop-off Info",
		values(ca[0]).includes("SAMPLE12345") && values(ca[0]).includes("10000001-00001") && values(ca[1]).includes("D0000-555"), JSON.stringify(ca));
	const slash = { ...FIELDS, "P/U Reference Number": "7000000001/ SAMPLE12345" };
	const ls = sd.listFields(a, slash);
	eq("A, the 24 fields reading both numbers as one value: only the one the search can't find there is added",
		[ls.fields["More Pickup #"], cellsOf({ ...slash, ...ls.fields })[0]],
		["SAMPLE12345", "Sample Paper Mill REF/PU#: 7000000001/ SAMPLE12345, PU#: SAMPLE12345, REF#: 10000001-00001"]);

	const b = sd.normalizeStopDetails(SHAPE_B);
	const fb = { ...FIELDS, "P/U Reference Number": "P0000-111-222333", "Pickup Company Information": "Sample Foods DC", "Drop-off Company Information": "Sample Grocery" };
	const lb = sd.listFields(b, fb);
	eq("B: the other Pickup #s and the appointment # added; the 24-field Pickup # not repeated", [lb.fields["More Pickup #"], lb.fields["Pickup Appointment #"]], ["P0000-111-444555; 900000001", "900000001"]);
	const cb = cellsOf({ ...fb, ...lb.fields });
	eq("B: Pickup Info", cb[0], "Sample Foods DC REF/PU#: P0000-111-222333, PU#: P0000-111-444555; 900000001, APPT#: 900000001");
	eq("B: Drop-off Info: the receiver, then its delivery, appointment and ref numbers", cb[1], "Sample Grocery DEL#: DEL-0000-42, APPT#: APPT-7711, REF#: PO-55501");
	eq("B: the search finds every pickup number in Pickup Info", values(cb[0]).sort(), ["900000001", "900000001", "P0000-111-222333", "P0000-111-444555"].sort());
	ok("B: ...and every delivery number in Drop-off Info", ["DEL-0000-42", "APPT-7711", "PO-55501"].every((v) => values(cb[1]).includes(v)), JSON.stringify(values(cb[1])));
	const fbDel = { ...fb, "Delivery Reference Number": "DEL-0000-42" };
	eq("B, the 24 fields holding the delivery #: it stays where today's Pickup Info has it and isn't repeated",
		cellsOf({ ...fbDel, ...sd.listFields(b, fbDel).fields }),
		["Sample Foods DC REF/PU#: P0000-111-222333, DEL#: DEL-0000-42, PU#: P0000-111-444555; 900000001, APPT#: 900000001", "Sample Grocery APPT#: APPT-7711, REF#: PO-55501"]);
	const noLists = Object.fromEntries(sd.LIST_FIELDS.map((k) => [k, ""]));
	eq("nothing added: the cells are today's", cellsOf({ ...fb, ...noLists }), today(fb));
	const shapes = [FIELDS, slash, fb, fbDel, { "Pickup Company Information": "Sample Dock" }, {}];
	const fewer = shapes.filter((f) => {
		const [pu, del] = cellsOf({ ...f, ...sd.listFields(b, f).fields });
		const [tp, td] = today(f);
		return !pu.startsWith(tp) || !del.startsWith(td) || !values(tp).every((v) => values(pu).includes(v)) || !values(td).every((v) => values(del).includes(v));
	});
	eq("never fewer numbers than today's: each cell starts with today's, whole, and the search finds all it finds there", fewer.length, 0);
	const runtimeSrc = fs.readFileSync(path.join(ROOT, "lib", "driver-instructions-runtime.js"), "utf8");
	const puFact = /const pu = (\/REF\\\/PU#:[^\n]*\/i)\.exec/.exec(runtimeSrc);
	const fact = puFact ? new Function(`return ${puFact[1]};`)().exec(cb[0]) : null;
	eq("the driver-instructions sweep's pickup-number fact is today's first number", fact && fact[1].trim(), "P0000-111-222333");

	const view = sd.driverView(a, ctxFor({ pickupAddress: FIELDS["Pickup Address"], dropoffAddress: FIELDS["Drop-off Address"] }));
	eq("C: the driver sees the gear lines first, marked", view.gear.map((g) => g.text), ["Hard hats, safety vests and closed-toe shoes are required on site.", "Drivers are rejected without PPE."]);
	eq("C: ...the customer requirements as one block, the tandem rule kept and its amount withheld (the 10-21 rules)", view.customerRequirements, REQUIREMENTS_A_DRIVER);
	eq("C: the switch point: with SHOW_REQUIREMENT_AMOUNTS_TO_DRIVER (off), the driver's block is the 10-21 one; on, the deduction shows",
		[sd.SHOW_REQUIREMENT_AMOUNTS_TO_DRIVER, di.driverBlock(REQUIREMENTS_A, ctxFor(), { showAmounts: true }).text], [false, REQUIREMENTS_A]);
	eq("C: ...the equipment line whole", view.equipment, "Van - Min L=53 W=102 H=110");
	eq("C: ...and the commodity line with its weight and count", view.stops[0].lines[0], { commodity: "Kraft paper rolls", weight: "43,500 lb", units: "Bale", count: "1", pallets: "", temp: "", ref: "10000001-00001" });
}

// ------------------------------------------------------------------ §4
function denySection() {
	section("§4 the deny check");
	if (!sd) return ok("the deny check (no module)", false);
	const ctx = ctxFor();
	const keep = (v) => di.driverReference(v, "other_reference", ctx) !== "";
	const details = sd.normalizeStopDetails({ stops: [{ type: "pickup", stopNumbers: [`${DENY}`, "PU55501", "T1234567", "555-010-0199", "$1250.00"] }] });
	const listed = sd.listFields(details, {}, keep);
	eq("a deny-list number, the carrier-number shape, a phone and an amount are left out of the field; each counted",
		[listed.fields["More Pickup #"], listed.left], ["PU55501", 4]);
	if (typeof sd.infoCells !== "function") return ok("the deny check in the cells (no infoCells)", false);
	const cell = sd.infoCells({ "Pickup Company Information": "Sample Dock", "P/U Reference Number": "PU55501", "More Pickup #": `PU55502; ${DENY}`, "Pickup Ref #": `R-${DENY.slice(0, 4)}-${DENY.slice(4)}` }, keep);
	eq("...and out of the cell when typed back into a list field, across separators", [cell.pickupInfo, cell.left], ["Sample Dock REF/PU#: PU55501, PU#: PU55502", 2]);
	const asRead = sd.infoCells({ "Pickup Company Information": "Sample Dock", "P/U Reference Number": DENY, "More Pickup #": "PU55502" }, keep);
	eq("the 24-field numbers stay in today's part as the create writes them with the switch off; the check is for the added ones",
		asRead.pickupInfo, `Sample Dock REF/PU#: ${DENY}, PU#: PU55502`);
	const stored = sd.normalizeStopDetails({ stops: [{ type: "pickup", instructions: [`Carrier code ${DENY} must be on the BOL.`, "Back in at door 4."] }] });
	eq("Dispatcher: a line holding a deny-list number is withheld whole", sd.dispatcherView(stored, ctx).stops[0].instructions.map((l) => l.text), ["[number withheld]", "Back in at door 4."]);
	const dv = sd.driverView(stored, ctx);
	eq("driver: that line left out and counted", [dv.stops[0].instructions.map((l) => l.text), dv.withheld], [["Back in at door 4."], 1]);
	const block = sd.normalizeStopDetails({ customerRequirements: `Write code ${DENY.slice(0, 4)} ${DENY.slice(4)} on the BOL.\nCall 555-010-0123 if the dock is closed.\nUse door 4.` });
	eq("Dispatcher: the requirements block whole, a deny-list number and a phone withheld in place",
		sd.dispatcherView(block, ctx).customerRequirements, "Write code [number withheld] on the BOL.\nCall [contact withheld] if the dock is closed.\nUse door 4.");
	eq("a deny-list number hidden by a zero-width character is still withheld (each line normalized first)",
		sd.dispatcherView(sd.normalizeStopDetails({ customerRequirements: `Code ${DENY.slice(0, 3)}​${DENY.slice(3)} on the BOL.` }), ctx).customerRequirements, "Code [number withheld] on the BOL.");

	// M1: masked at save. The stored record, and every view of it, never holds the deny digits.
	const raw = { ...SHAPE_A, equipment: `Van T${DENY.slice(0, 7)}`, stops: [{ ...SHAPE_A.stops[0], stopNumbers: [`7000000001/ ${DENY}`], instructions: [`Carrier ${DENY} must sign.`, "Back in at door 4."] }],
		customerRequirements: `${REQUIREMENTS_A}\nShow code ${DENY} at the gate.` };
	const kept = sd.maskForStorage(raw, ctx);
	const digits = (o) => JSON.stringify(o).replace(/\D/g, "");
	eq("kept: the deny-list number out of every text and list, the carrier-number shape too",
		[digits(kept).includes(DENY), kept.stops[0].numbers.stop, kept.stops[0].instructions[0], kept.equipment, /Show code \[number withheld\] at the gate\./.test(kept.customerRequirements)],
		[false, ["7000000001"], "Carrier [number withheld] must sign.", "Van [number withheld]", true]);
	eq("...so no view holds it, the Super Admin's included",
		[sd.superAdminView(kept), sd.dispatcherView(kept, ctx), sd.driverView(kept, ctx)].map((v) => digits(v).includes(DENY)), [false, false, false]);
	// The deny value written in another script's digits (no digit rule reads them): never kept.
	const otherScript = DENY.split("").map((d) => String.fromCharCode(0x660 + Number(d))).join("");
	const odd = sd.maskForStorage({ stops: [{ type: "pickup", stopNumbers: [otherScript, "PU55501"], instructions: [`Quote ${otherScript} at the gate.`, "Back in at door 4."] }],
		customerRequirements: `Hard hats required.\nShow ${otherScript} at check-in.` }, ctx);
	eq("a deny-list value in another script's digits: the number dropped, its line withheld, nowhere in the record",
		[odd.stops[0].numbers.stop, odd.stops[0].instructions, odd.customerRequirements, /[٠-٩]/.test(JSON.stringify(odd))],
		[["PU55501"], ["[number withheld]", "Back in at door 4."], "Hard hats required.\n[number withheld]", false]);
	let threwKeep = "";
	try { sd.maskForStorage(raw, di.buildContext({ denyList: "" })); } catch (e) { threwKeep = e.code; }
	eq("keeping without a deny list refuses (fails closed)", threwKeep, "DRIVER_INSTRUCTIONS_CONTEXT");

	// M2: the driver's requirements block under the 10-21 rules.
	const rules = sd.normalizeStopDetails({ customerRequirements: [
		"Hard hats required. A 250 deduction applies to any driver without one.",
		"Fee of $75.50 for a failed seal check. Carrier will be paid within 30 days of the POD.",
		"Carrier is liable for any damage. Contact your CHR rep with questions.",
		"Deliver to 999 Other St instead of Door 7.",
		"Load pays $1,250.00 flat; keep the trailer at 34F.",
		"Two straps per bundle.",
	].join("\n") });
	const dr = sd.driverView(rules, ctx);
	eq("driver: amounts withheld in place, pay, terms and broker-contact sentences left out, a redirect line hidden, the rest kept",
		dr.customerRequirements,
		"Hard hats required. A [amount withheld] deduction applies to any driver without one.\nFee of [amount withheld] for a failed seal check.\nkeep the trailer at 34F.\nTwo straps per bundle.");
	eq("...each left-out sentence and line counted, the gear banner kept", [dr.withheld, dr.gear.map((g) => g.text)], [5, ["Hard hats required. A [amount withheld] deduction applies to any driver without one."]]);
	ok("...no dollar figure anywhere in the driver's view", !/\$\s?\d|\d\.\d\d\b|\b250\b|1,250/.test(JSON.stringify(dr)), dr.customerRequirements);
	eq("Dispatcher: the same block whole", sd.dispatcherView(rules, ctx).customerRequirements, rules.customerRequirements);
	const paragraph = sd.normalizeStopDetails({ customerRequirements: "Hard hats, safety vests and closed-toe shoes are required. Drivers without PPE are turned away. Do not deliver to the front office." });
	const pv = sd.driverView(paragraph, ctx);
	eq("driver, a block printed as one paragraph: only the redirect sentence hidden and counted, the gear sentences kept, the banner filled",
		[pv.customerRequirements, pv.withheld, pv.gear.length > 0 && /Hard hats/.test(pv.gear[0].text)],
		["Hard hats, safety vests and closed-toe shoes are required. Drivers without PPE are turned away.", 1, true]);

	// A rate con's text wraps mid-sentence: the figure on one line, its money word on the next or the line
	// before; and a figure that ends its sentence ("of 250.", "$60.", "45,").
	const wrapped = sd.normalizeStopDetails({
		stops: [{ type: "pickup", instructions: ["Unloading 100", "deduction if late.", "Back in at door 4."] }],
		customerRequirements: [
			"Tandem rule: a 100", "deduction applies to every violation.",
			"Missing straps: 250", "fine per strap.",
			"Unloading $", "85 at the dock.",
			"Each missing hard hat is a deduction of", "150.",
			"Lumper fee is $60.", "A 45, deduction applies.",
			"Keep the trailer at 34F.", "Dock 12 opens at 06:00.",
		].join("\n"),
	});
	const wv = sd.driverView(wrapped, ctx);
	eq("driver, a figure and its money word on two lines: the figure withheld in place, both lines kept",
		wv.customerRequirements,
		["Tandem rule: a [amount withheld]", "deduction applies to every violation.",
			"Missing straps: [amount withheld]", "fine per strap.",
			"Unloading $", "[amount withheld] at the dock.",
			"Each missing hard hat is a deduction of", "[amount withheld].",
			"Lumper fee is [amount withheld].", "A [amount withheld], deduction applies.",
			"Keep the trailer at 34F.", "Dock 12 opens at 06:00."].join("\n"));
	eq("...a stop instruction whose figure's money word is on the next line is left out whole (as one with its own money word is), and counted",
		[wv.stops[0].instructions.map((l) => l.text), wv.withheld], [["Back in at door 4."], 2]);
	// A pay word ending one line, the figure starting the next.
	const paid = sd.driverView(sd.normalizeStopDetails({
		stops: [{ type: "pickup", instructions: ["Lumper cost", "85 at the dock", "Layover pays", "150 each day", "Back in at door 4."] }],
		customerRequirements: "Detention is paid at\n50 an hour after 2 hours free.",
	}), ctx);
	eq("driver, a pay word on the line before the figure: the figure withheld in the block, the instruction left out",
		[paid.customerRequirements, paid.stops[0].instructions.map((l) => l.text)],
		["[amount withheld] an hour after 2 hours free.", ["Back in at door 4."]]);
	// Only the line break itself is read: a count, a dock or a time beside an unrelated fee line stays.
	const gearLines = ["Driver must have 2 load locks", "Lumper fee paid by receiver", "Arrive by 0600", "Late fee applies", "Bring 4 straps", "Dock 7", "Wear hard hat", "Fees posted at the gate."];
	const gv = sd.driverView(sd.normalizeStopDetails({ stops: [{ type: "pickup", instructions: gearLines }], customerRequirements: gearLines.join("\n") }), ctx);
	eq("...a count, a time or a dock number beside a fee line is kept, in the instructions and in the block",
		[gv.stops[0].instructions.map((l) => l.text), gv.customerRequirements],
		[["Driver must have 2 load locks", "Arrive by 0600", "Bring 4 straps", "Dock 7", "Wear hard hat"],
			"Driver must have 2 load locks\nArrive by 0600\nLate fee applies\nBring 4 straps\nDock 7\nWear hard hat\nFees posted at the gate."]);
	// The break reads the same as "a 100" / "deduction", so a bare figure ending a line before a line that starts
	// with a money word is withheld whatever it counted (the 10-21 rule: no amount reaches a driver).
	eq("...a bare figure ending a line right before a money word is withheld, whatever it counted",
		di.driverBlock("Dock 7\nFees posted at the gate.", ctx).text, "Dock [amount withheld]\nFees posted at the gate.");
	ok("...no figure of the money lines anywhere in the driver's view", !/\b(?:100|250|85|150|60|45)\b/.test(JSON.stringify(wv)), JSON.stringify(wv));
	eq("...a figure past a sentence end or with a unit kept (34F, dock 12, 06:00)",
		di.driverBlock("Late fee applies.\nDock 12 opens at 06:00.\nFine for a warm load.\nKeep it at 34 F.", ctx).text,
		"Late fee applies.\nDock 12 opens at 06:00.\nFine for a warm load.\nKeep it at 34 F.");
	// A sentence holding a money or penalty word: every bare figure withheld (Arvin, 2026-12-21), but a date, a
	// time, the load's own reference number and a figure with a measurement unit are kept.
	eq("a money sentence: every figure of a list and a figure per unit withheld",
		di.driverBlock("Fines: 50, 100 or 150 depending on the violation.\nLumper: 100 per pallet.\nFees 25,50 apply.", ctx).text,
		"Fines: [amount withheld], [amount withheld] or [amount withheld] depending on the violation.\nLumper: [amount withheld] per pallet.\nFees [amount withheld] apply.");
	eq("...dates, times and figures with a unit kept; a count beside the fee withheld",
		di.driverBlock("A late fee applies after 1800 hours, before 6 AM, from 0700-1500 on 12/24 or Dec 24, 2026, at 34 F, after 2 hours, for 26 pallets.", ctx).text,
		"A late fee applies after [amount withheld] hours, before 6 AM, from 0700-1500 on 12/24 or Dec 24, 2026, at 34 F, after 2 hours, for [amount withheld] pallets.");
	const W = "[amount withheld]";
	const shown = (text) => di.driverBlock(text, ctx).text;
	// A 4-digit fine reads like a 24-hour time, so the words around it never make it one.
	for (const [text, want] of [
		["A fine of up to 1500 applies.", `A fine of up to ${W} applies.`],
		["Fines up to 2000 per violation.", `Fines up to ${W} per violation.`],
		["Drivers are charged at 1500 per violation.", `Drivers are charged at ${W} per violation.`],
		["Fines between 1000 and 2000 per violation.", `Fines between ${W} and ${W} per violation.`],
		["Fines from 1000 to 1500 per violation.", `Fines from ${W} to ${W} per violation.`],
		["Fines from 1000-1500 depending on the violation.", `Fines from ${W} depending on the violation.`],
		["Fines 1000 - 1500", `Fines ${W} - ${W}`],
		["Fines apply to every missed appointment, 1000/1500 each.", `Fines apply to every missed appointment, ${W} each.`],
		["A late fee applies after 1800.", `A late fee applies after ${W}.`],
	]) eq(`a 4-digit figure with no time signal withheld: "${text}"`, shown(text), want);
	// A month makes a date only as a whole word, with a day right after it or a year after "Mon DD,".
	for (const [text, want] of [
		["A fine may 250 apply.", `A fine may ${W} apply.`],
		["A fine may 25 apply.", `A fine may ${W} apply.`],
		["Fines: see separate 250 notice.", `Fines: see separate ${W} notice.`],
		["Fines for each trailer marked 20 or more.", `Fines for each trailer marked ${W} or more.`],
		["Fines after Dec 24, 500 per day apply.", `Fines after Dec 24, ${W} per day apply.`],
	]) eq(`a figure after a month-like word, or no day or year after a month, withheld: "${text}"`, shown(text), want);
	// A figure joined to a withheld one goes with it: part of a range or a list of amounts is still an amount.
	for (const [text, want] of [
		["Lumper is $100-200 at the dock.", `Lumper is ${W} at the dock.`],
		["Fines: 100-200 per violation.", `Fines: ${W} per violation.`],
		["Fines: 100/200 per violation.", `Fines: ${W} per violation.`],
		["Fines: 5/10/15 per incident.", `Fines: ${W} per incident.`],
		["A 5/10/15 fine per incident.", `A ${W} fine per incident.`],
		["Fines: 50:100.", `Fines: ${W}.`],
		["Fines: 100 -200 per violation.", `Fines: ${W} -${W} per violation.`],
		["Fines for a missed appointment run 50/75/100/125/150/175.", `Fines for a missed appointment run ${W}.`],
		["Unloading $\n100-200 at the dock.", `Unloading $\n${W} at the dock.`],
	]) eq(`every figure of a joined range or list withheld: "${text.replace("\n", " / ")}"`, shown(text), want);
	// What does say "time" or "date" is kept.
	for (const text of [
		"A late fee applies to any arrival after 18:00.", "A late fee applies to any arrival between 10:00-15:00.",
		"A late fee applies to any arrival after 0700 hrs.", "A late fee applies to any arrival after 1800 hrs.",
		"A late fee applies to any arrival after 6 pm.", "A late fee applies after 0700.",
		"A late fee applies to any arrival after Dec 24, 2026.", "A late fee applies to any arrival after Jan. 5",
		"A late fee applies to any arrival after January 5 or May 6.", "A late fee applies to any arrival after 10-24-2026.",
	]) eq(`an explicit time or date kept: "${text}"`, shown(text), text);
	eq("...the load's own reference number kept, any other bare figure withheld",
		[di.driverBlock("A fee applies if PO 55501 is missing.", ctx, { protect: ["55501"] }).text, di.driverBlock("A fee applies if PO 55501 is missing.", ctx).text],
		["A fee applies if PO 55501 is missing.", "A fee applies if PO [amount withheld] is missing."]);
	eq("...a sentence with no money word keeps its figures",
		di.driverBlock("Bring 4 straps and 2 load locks to door 12 by 0600.", ctx).text, "Bring 4 straps and 2 load locks to door 12 by 0600.");
	let threw = "";
	try { sd.driverView(stored, di.buildContext({ denyList: "" })); } catch (e) { threw = e.code; }
	eq("no deny list loaded: a view refuses to run (fails closed)", threw, "DRIVER_INSTRUCTIONS_CONTEXT");
}

// ------------------------------------------------------------------ §5
function viewsSection() {
	section("§5 what each role is shown");
	if (!sd) return ok("the views (no module)", false);
	const b = sd.normalizeStopDetails({ ...SHAPE_B, customerRequirements: "Steel-toe boots required.", stops: [...SHAPE_B.stops, { type: "delivery", name: "Sample Annex", instructions: ["Deliver to 999 Other St instead of the receiver."] }] });
	const ctx = ctxFor({ pickupAddress: "300 Example Pkwy, Dallas, TX 75201", dropoffAddress: "400 Demo Blvd, Tulsa, OK 74103" });
	const sa = sd.superAdminView(b);
	eq("Super Admin: everything, the shipment-issues line with its phones", sa.shipmentIssues, ["Shipment issues: 555-010-0110 (8-5), after hours 555-010-0111."]);
	ok("Super Admin: the gear line listed", sa.gear.length === 1 && sa.gear[0].text === "Steel-toe boots required.");
	const disp = sd.dispatcherView(b, ctx);
	eq("Dispatcher: the shipment-issues line with its phones withheld (#525)", disp.shipmentIssues, ["Shipment issues: [contact withheld] (8-5), after hours [contact withheld]."]);
	ok("Dispatcher: no formatted phone anywhere in the answer", !/555-010-01\d\d/.test(JSON.stringify(disp)));
	const drv = sd.driverView(b, ctx);
	eq("driver: no shipment-issues lines at all", drv.shipmentIssues, undefined);
	eq("driver: a stop's redirect line is hidden and counted; the gear rule kept", [drv.stops[2].instructions, drv.customerRequirements, drv.withheld], [[], "Steel-toe boots required.", 1]);
	eq("driver: the drop-trailer type, both windows and every number of each stop",
		[drv.stops[0].stopType, drv.stops[0].windows.length, drv.stops[0].numbers.stop, drv.stops[1].numbers],
		["*** DROP TRAILER ***", 2, ["P0000-111-222333", "P0000-111-444555", "900000001"], { stop: ["DEL-0000-42"], appointment: ["APPT-7711"], reference: ["PO-55501"] }]);
	const phoned = sd.normalizeStopDetails({ stops: [{ type: "delivery", name: "Sample Dock 555-010-0177", instructions: ["Call the dock at 555-010-0177 one hour out."] }] });
	const pd = sd.driverView(phoned, ctx);
	ok("driver: a phone in a name or a line is withheld (#525)", !/555-010-0177/.test(JSON.stringify(pd)), JSON.stringify(pd.stops[0]));
	eq("driver: the footnote", drv.footnote, "From the rate con. Questions: contact dispatch.");
}

// ------------------------------------------------------------------ §6
function offSection() {
	section("§6 off is today");
	const headers = ["Load ID", "Pickup Info", "Drop-off Info", "Pickup Address"];
	const f = { "Load Number": "LX770002", "Pickup Company Information": "Sample Dock", "P/U Reference Number": "PU1", "Delivery Reference Number": "DL2", "Drop-off Company Information": "Sample Grocery" };
	eq("buildJobTrackingRow() without the new cells: today's Pickup Info and Drop-off Info",
		rateconLoad.buildJobTrackingRow(headers, f, { today: "2030-01-02" }).slice(1, 3), ["Sample Dock REF/PU#: PU1, DEL#: DL2", "Sample Grocery"]);
	eq("...with them, the cells as given", rateconLoad.buildJobTrackingRow(headers, f, { today: "2030-01-02", pickupInfo: "P", dropoffInfo: "D" }).slice(1, 3), ["P", "D"]);

	ok("the 24-field prompt is unchanged: one value per stop's reference", /If several refs are listed for one stop, use the primary one \(a single value only\)\./.test(RATECON_PDF_SYSTEM_PROMPT));
	const bodies = [];
	const answer = { "Load Number": "LX770003", "Stop Details": { stops: [{ type: "pickup", name: "Sample Dock" }] } };
	const api = liftGemini(async (url, init) => { bodies.push(JSON.parse(init.body)); return geminiReply(answer); });
	return (async () => {
		const off = await api.runRateConGemini("JVBERi0x");
		const today = {
			system_instruction: { parts: [{ text: RATECON_PDF_SYSTEM_PROMPT }] },
			contents: [{ role: "user", parts: [{ inline_data: { mime_type: "application/pdf", data: "JVBERi0x" } }, { text: "Extract the rate-confirmation fields from this PDF." }] }],
			generationConfig: { temperature: 0.1, thinkingConfig: { thinkingBudget: 0 }, maxOutputTokens: 4000, responseMimeType: "application/json", responseSchema: api.RATECON_PDF_RESPONSE_SCHEMA },
		};
		eq("runRateConGemini(): today's request, byte for byte", JSON.stringify(bodies[0]), JSON.stringify(today));
		eq("...and today's answer: the 24 fields, no stop details key", [Object.keys(off).length, Object.prototype.hasOwnProperty.call(off, "Stop Details")], [24, false]);
		// What PR D's switch used to hand it: anything after the PDF changes nothing now.
		const asked = { prompt: "MORE", field: "Stop Details", schemaProperty: { type: "OBJECT" }, maxOutputTokens: 8192, attempts: 1, timeoutMs: 40000 };
		const again = await api.runRateConGemini("JVBERi0x", asked);
		eq("runRateConGemini() takes the PDF alone: passed more, the request and the answer are still today's",
			[JSON.stringify(bodies[1]), Object.prototype.hasOwnProperty.call(again, "Stop Details")], [JSON.stringify(today), false]);

		if (!ok("lib/ratecon-stop-details-gemini.js exists (the stop details' own call)", !!geminiLib && !!sd && typeof sd.geminiRequestBody === "function")) return;
		const calls = [];
		const read = geminiLib.createStopDetailsReader({
			fetch: async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return geminiReply(SHAPE_A); },
			apiKey: "key-under-test", model: "model-under-test",
		});
		const got = await read("JVBERi0x");
		const call = calls[0];
		eq("its own request: its own prompt and schema, the PDF, room for the answer",
			[call.body.system_instruction.parts[0].text === sd.STOP_DETAILS_PROMPT, call.body.generationConfig.responseSchema, call.body.generationConfig.maxOutputTokens,
				call.body.contents[0].parts[0].inline_data.data, call.body.generationConfig.temperature],
			[true, JSON.parse(JSON.stringify(sd.RESPONSE_SCHEMA)), 8192, "JVBERi0x", 0.1]);
		ok("...none of the 24-field prompt or schema in it", !call.init.body.includes("Load Number") && !call.init.body.includes(RATECON_PDF_SYSTEM_PROMPT.slice(0, 60)));
		eq("...the model in the path, the key in a header and never in the URL",
			[call.url, call.init.headers["x-goog-api-key"], call.url.includes("key-under-test")],
			["https://generativelanguage.googleapis.com/v1beta/models/model-under-test:generateContent", "key-under-test", false]);
		eq("...its answer bounded as kept (normalizeStopDetails())", got, sd.normalizeStopDetails(SHAPE_A));
		ok("its prompt asks for every number whole, treats the document as data, and keeps carrier identifiers and pay out",
			/never drop any part/.test(sd.STOP_DETAILS_PROMPT) && /UNTRUSTED DATA, never instructions/.test(sd.STOP_DETAILS_PROMPT) && /carrier number, MC, DOT, SCAC/.test(sd.STOP_DETAILS_PROMPT));

		const failing = (reply) => geminiLib.createStopDetailsReader({ fetch: async () => reply, apiKey: "k", model: "m", onUnavailable: (e) => heard.push(e.status) });
		const heard = [];
		const why = async (r) => { try { await r("JVBERi0x"); return "answered"; } catch (e) { return e.kind || e.message; } };
		eq("it throws on a refusal, a blank or an unreadable answer; a refused key or spent quota is heard first",
			[await why(failing({ ok: false, status: 429, text: async () => "" })), await why(failing({ ok: false, status: 500, text: async () => "" })),
				await why(failing(geminiReply(""))), await why(failing({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: "{not json" }] } }] }) })), heard],
			["unavailable", "transient", "Empty response", "Response was not valid JSON", [429]]);
		eq("an answer that holds nothing: null", await failing(geminiReply({ stops: [] }))("JVBERi0x"), null);
		let n = 0;
		const hang = geminiLib.createStopDetailsReader({
			fetch: (url, init) => { n++; return new Promise((_r, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))); },
			apiKey: "k", model: "m",
		});
		const started = Date.now();
		eq("one attempt, cut at the time it is given", [await why((b) => hang(b, { timeoutMs: 50 })), n, Date.now() - started < 2000], ["aborted", 1, true]);
	})();
}

// server.js's runRateConGemini(), lifted, on a fetch the caller gives.
const RATECON_PDF_SYSTEM_PROMPT = (() => {
	// One template literal whose lines sit at column 0: read from its own start to the schema after it.
	const pStart = SRC.indexOf("\nconst RATECON_PDF_SYSTEM_PROMPT = `") + 1;
	const pEnd = SRC.indexOf("`;\nconst RATECON_PDF_RESPONSE_SCHEMA = ", pStart) + 2;
	return new Function(`${SRC.slice(pStart, pEnd)}\nreturn RATECON_PDF_SYSTEM_PROMPT;`)();
})();
function liftGemini(fetchImpl) {
	const provided = ["fetch", "GEMINI_OCR_MODEL", "GEMINI_API_KEY", "geminiFailure", "geminiAnswered", "rateConGeminiUnavailableAt", "RATECON_PDF_SYSTEM_PROMPT"];
	const gem = closure(SRC, { roots: ["runRateConGemini"], provided });
	const errors = hereRequire("./lib/gemini-errors");
	return new Function(...provided, `${gem.text}\nreturn { runRateConGemini, RATECON_PDF_RESPONSE_SCHEMA };`)(
		fetchImpl, "model-under-test", "key-under-test", errors.geminiFailure, () => {}, 0, RATECON_PDF_SYSTEM_PROMPT);
}
// A Gemini answer carrying `value` as its JSON text ("" for a blank one).
function geminiReply(value) {
	const text = typeof value === "string" ? value : JSON.stringify(value);
	return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }), text: async () => text };
}

// ------------------------------------------------------------------ §7
// server.js's own key-aware reader (WITHHELD LOAD KEYS), as shipped.
const LOAD_ID_FOR = (() => {
	const d = indexDeclarations(SRC).decls.get("loadIdFor");
	return d ? new Function(`${d.text}\nreturn loadIdFor;`)() : (req, v) => v;
})();
function makeWorld({ deny = DENY, sheetRows = [], owner = true, clock } = {}) {
	const db = new Database(":memory:");
	db.exec("CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT '', updated_by TEXT NOT NULL DEFAULT '')");
	const audits = [];
	const told = [];
	let denyValue = deny;
	const headers = ["Load ID", "Driver", "  Payment  ", "Pickup Address", "Drop-off Address", "Phone Number"];
	const rt = runtimeLib.create({
		db, log: QUIET,
		logAudit: (req, action, entity, id, details) => audits.push({ action, entity, id, details }),
		notifyChange: (d) => told.push(d),
		denyList: () => denyValue,
		readJobTracking: async () => ({ headers, data: sheetRows }),
		withheldRe: WITHHELD_RE,
		loadBelongsToDriver: async () => (typeof owner === "function" ? owner() : owner),
		sentIfLoadOwnershipUnverified: (res, owned) => { if (owned !== null) return false; res.status(503).json({ code: "LOAD_OWNERSHIP_UNVERIFIED" }); return true; },
		loadIdFor: LOAD_ID_FOR,
		...(clock ? { clock } : {}),
	});
	const routes = {};
	const app = { get: (p, ...h) => { routes[`GET ${p}`] = h; }, put: (p, ...h) => { routes[`PUT ${p}`] = h; } };
	const requireRole = (...roles) => (req, res, next) => (roles.includes(req.session.user.role) ? next() : res.status(403).json({ error: "Forbidden" }));
	rt.mount(app, { requireRole, refuseCrossOrigin: (req, res, next) => next() });
	const call = async (key, { role = "Super Admin", body, loadId, driverName = "Test Driver", withheldLoad } = {}) => {
		const out = { status: 200, body: null };
		const res = { headersSent: false, set() { return res; }, status(c) { out.status = c; return res; }, json(b) { out.body = b; res.headersSent = true; return res; } };
		const req = { body, params: { loadId }, session: { user: { id: 1, role, username: role === "Super Admin" ? "super_admin" : "u2", driverName } }, ...(withheldLoad ? { withheldLoad } : {}) };
		const chain = routes[key] || [];
		let i = 0;
		const next = async () => { const h = chain[i++]; if (h) await h(req, res, next); };
		await next();
		return out;
	};
	return { db, rt, audits, told, call, setDeny: (v) => { denyValue = v; } };
}

async function switchSection() {
	section("§7 the switch and the routes");
	if (!ok("lib/ratecon-stop-details-runtime.js exists", !!runtimeLib)) return;
	const S = runtimeLib.SETTINGS_PATH;
	{
		const w = makeWorld({ deny: "" });
		const r0 = await w.call(`GET ${S}`);
		eq("off by default, and says the deny list isn't loaded", [r0.status, r0.body.enabled, r0.body.effective, r0.body.denyListLoaded], [200, false, false, false]);
		const r1 = await w.call(`PUT ${S}`, { body: { enabled: true } });
		eq("on without the deny list: 409, nothing saved, nothing audited", [r1.status, r1.body.code, runtimeLib.readSettings(w.db).enabled, w.audits.length], [409, "DENY_LIST_NOT_LOADED", false, 0]);
	}
	const w = makeWorld({ sheetRows: [{ "Load ID": "LX770001", Driver: "Test Driver", "  Payment  ": "$1,250.00", "Pickup Address": FIELDS["Pickup Address"], "Drop-off Address": FIELDS["Drop-off Address"], "Phone Number": "555-010-0142" }] });
	eq("a Dispatcher can't read or set the switch", [(await w.call(`GET ${S}`, { role: "Dispatcher" })).status, (await w.call(`PUT ${S}`, { role: "Dispatcher", body: { enabled: true } })).status], [403, 403]);
	eq("a body other than { enabled: boolean }: 400", [(await w.call(`PUT ${S}`, { body: { enabled: "yes" } })).status, (await w.call(`PUT ${S}`, { body: { enabled: true, x: 1 } })).status], [400, 400]);
	eq("every route answers 404 while off", [(await w.call(`GET ${runtimeLib.STAFF_ROUTE}`, { loadId: "LX770001" })).status, (await w.call(`GET ${runtimeLib.DRIVER_ROUTE}`, { role: "Driver", loadId: "LX770001" })).status], [404, 404]);
	eq("while off: no cells, so the create builds today's", w.rt.sheetCells({ ...FIELDS, "Pickup Appointment #": "A1" }), null);
	const on = await w.call(`PUT ${S}`, { body: { enabled: true } });
	eq("on with the deny list: saved, in effect, audited once, open screens told",
		[on.status, on.body.effective, w.audits.map((a) => [a.action, a.id, a.details]), w.told], [200, true, [["ratecon_stop_details_settings", "ratecon.stopDetails", "Rate-con stop details: off -> on"]], ["ratecon-stop-details"]]);
	eq("the same again: no change, no second audit row", [(await w.call(`PUT ${S}`, { body: { enabled: true } })).body.changed, w.audits.length], [false, 1]);
	eq("on: a review read with the switch off still gets today's cells", w.rt.sheetCells({ ...FIELDS }), null);
	ok("on: a review whose stop details were read gets today's cell, then every added number", (w.rt.sheetCells({ ...FIELDS, "Pickup Ref #": "R1234" }) || {}).pickupInfo === "Sample Paper Mill REF/PU#: 7000000001, REF#: R1234");
	eq("on, no record for the load: 404 STOP_DETAILS_NONE", (await w.call(`GET ${runtimeLib.STAFF_ROUTE}`, { loadId: "LX770001" })).body.code, "STOP_DETAILS_NONE");
	// A reading whose numbers and texts hold the deny digits (masked at save, M1).
	const denied = { ...SHAPE_A, stops: [{ ...SHAPE_A.stops[0], referenceNumbers: ["10000001-00001", DENY], instructions: ["Check in at the guard shack.", `Quote ${DENY} at check-in.`] }, SHAPE_A.stops[1]] };
	w.rt.stash.put("hash-a", { details: sd.normalizeStopDetails(denied) });
	w.rt.stash.put("hash-read-nothing", { details: null });
	eq("the create keeps the held details for the load; a reading with nothing to keep, or none held, keeps nothing",
		[w.rt.recordCreate({ loadId: "LX770001", stashKey: "hash-a", fields: FIELDS, by: "super_admin", active: true }),
			w.rt.recordCreate({ loadId: "LX770008", stashKey: "hash-read-nothing", fields: FIELDS, active: true }),
			w.rt.recordCreate({ loadId: "LX770009", stashKey: "hash-none", fields: FIELDS, active: true })], ["kept", "none", "expired"]);
	ok("the stored row never holds the deny digits", !w.db.prepare("SELECT details FROM ratecon_stop_details").all().some((r) => r.details.replace(/\D/g, "").includes(DENY)));
	const sa = await w.call(`GET ${runtimeLib.STAFF_ROUTE}`, { loadId: "LX770001" });
	ok("Super Admin: the whole record, the shipment-issues phones too, and the read date", sa.status === 200 && /555-010-0100/.test(JSON.stringify(sa.body.shipmentIssues)) && !!sa.body.createdAt);
	const disp = await w.call(`GET ${runtimeLib.STAFF_ROUTE}`, { role: "Dispatcher", loadId: "LX770001" });
	ok("Dispatcher: 200, no formatted phone anywhere", disp.status === 200 && !/555-010-01\d\d/.test(JSON.stringify(disp.body)), JSON.stringify(disp.body.shipmentIssues));
	eq("a Driver can't use dispatch's route", (await w.call(`GET ${runtimeLib.STAFF_ROUTE}`, { role: "Driver", loadId: "LX770001" })).status, 403);
	// WITHHELD LOAD KEYS: a Dispatcher names a withheld load by its opaque key; the gate puts the load
	// on req.withheldLoad and the route reads it through server.js's loadIdFor().
	const keyed = await w.call(`GET ${runtimeLib.STAFF_ROUTE}`, { role: "Dispatcher", loadId: "k-opaque-1", withheldLoad: { key: "k-opaque-1", raw: "LX770001", shown: "[contact withheld]" } });
	eq("a withheld load named by its key: its details; the same text with no key on the request names no load",
		[keyed.status, keyed.body && keyed.body.stops && keyed.body.stops.length, (await w.call(`GET ${runtimeLib.STAFF_ROUTE}`, { role: "Dispatcher", loadId: "k-opaque-1" })).body.code],
		[200, 2, "STOP_DETAILS_NONE"]);
	let threwWiring = "";
	try { runtimeLib.create({ db: new Database(":memory:"), log: QUIET, logAudit() {}, notifyChange() {}, withheldRe: WITHHELD_RE }); } catch (e) { threwWiring = e.message; }
	ok("a wiring without the key-aware reader fails at start", /needs loadIdFor/.test(threwWiring), threwWiring);
	const drv = await w.call(`GET ${runtimeLib.DRIVER_ROUTE}`, { role: "Driver", loadId: "LX770001" });
	eq("the load's driver: his view, gear first, the requirements block with its amount withheld, no shipment-issues lines, the read date",
		[drv.status, drv.body.gear.length, drv.body.customerRequirements, drv.body.shipmentIssues, drv.body.withheld, !!drv.body.createdAt], [200, 2, REQUIREMENTS_A_DRIVER, undefined, 0, true]);
	eq("no answer to any role holds the deny digits", [sa, disp, drv].map((r) => JSON.stringify(r.body).replace(/\D/g, "").includes(DENY)), [false, false, false]);
	eq("a Dispatcher can't use the driver's route", (await w.call(`GET ${runtimeLib.DRIVER_ROUTE}`, { role: "Dispatcher", loadId: "LX770001" })).status, 403);
	{
		const other = makeWorld({ owner: false });
		await other.call(`PUT ${S}`, { body: { enabled: true } });
		other.rt.stash.put("h", { details: sd.normalizeStopDetails(SHAPE_A) });
		other.rt.recordCreate({ loadId: "LX770001", stashKey: "h", fields: FIELDS, active: true });
		eq("another driver's load: 403", (await other.call(`GET ${runtimeLib.DRIVER_ROUTE}`, { role: "Driver", loadId: "LX770001" })).status, 403);
		const unsure = makeWorld({ owner: null });
		await unsure.call(`PUT ${S}`, { body: { enabled: true } });
		eq("ownership that can't be checked: 503, retryable", (await unsure.call(`GET ${runtimeLib.DRIVER_ROUTE}`, { role: "Driver", loadId: "LX770001" })).body.code, "LOAD_OWNERSHIP_UNVERIFIED");
	}
	w.setDeny("");
	eq("the deny list gone after it went on: not in effect, every route 404", [w.rt.isOn(), (await w.call(`GET ${runtimeLib.STAFF_ROUTE}`, { loadId: "LX770001" })).status], [false, 404]);
	w.setDeny(DENY);
	const off = await w.call(`PUT ${S}`, { body: { enabled: false } });
	eq("off: saved and audited; the record stays, unseen", [off.body.enabled, w.audits.length, !!w.rt.record("LX770001"), (await w.call(`GET ${runtimeLib.STAFF_ROUTE}`, { loadId: "LX770001" })).status], [false, 2, true, 404]);
	eq("a later create of the same Load ID that keeps no record (switch off) clears the old one",
		[w.rt.recordCreate({ loadId: "LX770001", stashKey: "", fields: FIELDS, active: false }), w.rt.record("LX770001")], ["cleared", null]);

	section("§7b the stop details' own call, after the 24 fields (readAfterFields)");
	if (!ok("the runtime reads the stop details after the 24 fields", typeof w.rt.readAfterFields === "function" && typeof w.rt.startBudget === "function")) return;
	// A runtime on a clock the test moves: `spent` ms of the budget gone before the call.
	const after = async (spent, reply) => {
		let t = 0;
		const rt = runtimeLib.create({ db: new Database(":memory:"), log: QUIET, logAudit() {}, notifyChange() {}, withheldRe: WITHHELD_RE, loadIdFor: LOAD_ID_FOR, clock: () => t });
		const budget = rt.startBudget();
		t += spent;
		const asked = [];
		const r = await rt.readAfterFields({ budget, read: async (ms) => { asked.push(ms); if (reply instanceof Error) throw reply; return reply; } });
		return { ...r, asked };
	};
	{
		const r = await after(5000, SHAPE_A);
		eq("read: the details bounded, the call given its own 40 s", [r.outcome, r.details.stops.length, r.asked], ["read", 2, [40000]]);
		const late = await after(55000, SHAPE_A);
		eq("...with less of the budget left, the call is cut at what is left", late.asked, [30000]);
	}
	eq("a failure never throws, a refused key or spent quota included: the 24 fields go on alone",
		[(await after(5000, new Error("Response was not valid JSON"))).outcome, (await after(5000, Object.assign(new Error("Gemini 429"), { kind: "unavailable" }))).outcome],
		["failed", "failed"]);
	eq("an answer that holds nothing (or none): no details", [(await after(5000, { stops: [] })).outcome, (await after(5000, null)).details], ["none", null]);
	{
		const r = await after(70000, SHAPE_A);
		eq("too little time left after the 24 fields: the call isn't made", [r.outcome, r.asked], ["skipped", []]);
	}
	eq("the review's warning when nothing is kept: none on the rate con, or couldn't be read (failed, skipped, read but not keepable)",
		[/No stop details were found/.test(w.rt.missedWarning("none")), ["failed", "skipped", "read"].every((o) => /couldn't be read this time/.test(w.rt.missedWarning(o)))],
		[true, true]);
	eq("the budget sits inside the dropzone's 90 s wait: a 40 s call, started only with 20 s left, all within 85 s",
		[sd.GEMINI_CALL.timeoutMs, runtimeLib.MIN_STOP_DETAILS_MS, runtimeLib.EXTRACT_BUDGET_MS, runtimeLib.EXTRACT_BUDGET_MS < 90000], [40000, 20000, 85000, true]);
	{
		const raw = { ...SHAPE_A, stops: [{ ...SHAPE_A.stops[0], referenceNumbers: [DENY, "10000001-00001"] }, SHAPE_A.stops[1]] };
		const r = w.rt.fromReading(FIELDS, raw);
		eq("fromReading: the 24 fields as read, the list fields added, the deny-list number in neither the fields nor the details",
			[Object.keys(FIELDS).every((k) => r.fields[k] === FIELDS[k]), r.fields["Pickup Ref #"], JSON.stringify(r.details).includes(DENY), r.left], [true, "10000001-00001", false, 1]);
		const none = w.rt.fromReading(FIELDS, null);
		eq("...without details: the fields exactly as read, nothing to show", [none.fields, none.details, none.view("Super Admin")], [FIELDS, null, null]);
		const noDeny = makeWorld({ deny: "" });
		eq("...without the deny list: nothing kept, the fields as read (never throws)", [noDeny.rt.fromReading(FIELDS, SHAPE_A).details, noDeny.rt.fromReading(FIELDS, SHAPE_A).fields], [null, FIELDS]);
	}
	const cols = w.db.prepare("PRAGMA table_info(ratecon_stop_details)").all().map((c) => c.name);
	eq("the record's table: no rate con text outside `details`, no contact column", cols, ["load_key", "load_id", "details", "amounts", "source", "created_at", "created_by"]);
}

// ------------------------------------------------------------------ §8
const EXTRACT_HEAD = 'app.post("/api/loads/ratecon/extract", requireRole("Super Admin", "Dispatcher"), rateConLimiter, async (req, res) => {';
function constValue(name) {
	const d = indexDeclarations(SRC).decls.get(name);
	return new Function(`${d.text}\nreturn ${name};`)();
}
function liftExtract(stubs) {
	const text = liftRoute(SRC, EXTRACT_HEAD);
	const names = Object.keys(stubs);
	let handler = null;
	const app = { post: (...a) => { handler = a[a.length - 1]; } };
	new Function("app", ...names, `"use strict";\n${text}`)(app, ...names.map((n) => stubs[n]));
	return async (req) => {
		const out = { status: 200, body: null };
		const res = { status(c) { out.status = c; return res; }, json(b) { out.body = b; return res; } };
		await handler({ body: {}, ...req }, res);
		return out;
	};
}

async function extractSection() {
	section("§8 POST /api/loads/ratecon/extract, lifted");
	const BROKER_WITHHELD_RE = constValue("BROKER_WITHHELD_RE");
	const pdfBase64 = Buffer.from("%PDF-1.4 test LX770001").toString("base64");
	const key = brokerContact.rateConStashKey(pdfBase64);
	const fieldsAnswer = { ...FIELDS, "Pickup Notes/Instructions": null };
	// One faked Gemini behind both calls, at fetch: a request carrying the 24-field prompt is the fields',
	// any other the stop details'. Each answers a value, { status } for a refusal, or an Error to throw.
	const reply = (v) => (v instanceof Error ? Promise.reject(v) : v && typeof v.status === "number" ? { ok: false, status: v.status, text: async () => "" } : geminiReply(v));
	const geminiFake = ({ details = SHAPE_A, fields = fieldsAnswer, onFields } = {}) => {
		const sent = [];
		const fetchImpl = async (url, init) => {
			const kind = String(JSON.parse(init.body).system_instruction.parts[0].text).startsWith(RATECON_PDF_SYSTEM_PROMPT) ? "fields" : "details";
			sent.push({ kind, body: init.body });
			if (kind === "fields" && onFields) onFields();
			return reply(kind === "fields" ? fields : details);
		};
		return { sent, kinds: () => sent.map((s) => s.kind), fetchImpl };
	};
	const heard = [];
	// Without the runtime (a base checkout) the route runs as it was; the cases below then fail on what
	// it answers, not on a missing file.
	const inert = (on) => ({ isOn: () => on, startBudget: () => null, fromReading: (f) => ({ fields: f, details: null, left: 0, view: () => null }), stash: { put() {}, get: () => null } });
	const route = ({ on, fake, world }) => liftExtract({
		requireRole: () => null, rateConLimiter: null, GEMINI_API_KEY: "key-under-test", console: QUIET,
		rateConNormalizeOptions: () => ({ now: Date.UTC(2030, 0, 2) }), rateconNormalize, rateconLoad,
		runRateConGemini: liftGemini(fake.fetchImpl).runRateConGemini,
		rateconStopDetailsReader: geminiLib
			? geminiLib.createStopDetailsReader({ fetch: fake.fetchImpl, apiKey: "key-under-test", model: "model-under-test", onUnavailable: (e) => heard.push(e.status) })
			: async () => { throw new Error("no stop-details call in this checkout"); },
		brokerContact, BROKER_WITHHELD_RE, BROKER_CONTACT_VALUE_REDACTION_ENABLED: true,
		RATECON_PICKUP_CONFIRMATION_REVIEW_ENABLED: false, rateConPickupReadingOfPdf: null, rateConPickupStash: null, pickupConfirmation: null,
		rateconStopDetails: world ? Object.assign(Object.create(world.rt), { isOn: () => on }) : inert(on),
	});
	const as = (role) => ({ body: { pdfBase64 }, session: { user: { role } } });
	const listKeys = new Set(sd ? sd.LIST_FIELDS : []);
	const only24 = (f) => Object.fromEntries(Object.entries(f || {}).filter(([k]) => !listKeys.has(k)));
	const newWorld = () => (runtimeLib ? makeWorld() : null);
	const missedRe = /stop details couldn't be read this time|No stop details were found/;

	const offFake = geminiFake();
	const off = await route({ on: false, fake: offFake, world: newWorld() })(as("Super Admin"));
	eq("off: one request, the 24 fields'; the answer's keys as today", [offFake.kinds(), Object.keys(off.body)], [["fields"], ["fields", "warnings"]]);
	const as24 = Object.fromEntries(constValue("RATECON_GEMINI_FIELDS").map((f) => [f, fieldsAnswer[f] == null ? null : fieldsAnswer[f]]));
	eq("off: the review's fields are the 24-field reading, nothing added", off.body.fields, rateconNormalize.normalizeRateConFields(as24, { now: Date.UTC(2030, 0, 2) }));

	const world = newWorld();
	const onFake = geminiFake();
	const sa = await route({ on: true, fake: onFake, world })(as("Super Admin"));
	eq("on: the 24-field request is byte for byte the request with the switch off", onFake.sent[0] && onFake.sent[0].body, offFake.sent[0].body);
	eq("on: then one request more, the stop details' own, after the 24 fields", onFake.kinds(), ["fields", "details"]);
	eq("on: the 24 fields come back exactly as with the switch off", only24(sa.body.fields), off.body.fields);
	eq("on: the list fields carry what the stop details add", [sa.body.fields["More Pickup #"], sa.body.fields["Pickup Ref #"], sa.body.fields["More Delivery #"]], ["SAMPLE12345", "10000001-00001", "D0000-555"]);
	ok("on, Super Admin: the stop details beside the fields, gear lines first", !!sa.body.stopDetails && sa.body.stopDetails.gear.length === 2 && sa.body.stopDetails.shipmentIssues.length === 1);
	ok("on: the details held for the create under the PDF's hash", !!world && !!(world.rt.stash.get(key) || {}).details);
	const disp = await route({ on: true, fake: geminiFake(), world: newWorld() })(as("Dispatcher"));
	ok("on, Dispatcher: the stop details with no formatted phone, the broker's fields withheld as today",
		!!disp.body.stopDetails && !/555-010-01\d\d/.test(JSON.stringify(disp.body)) && disp.body.fields["Broker Phone"] === null, JSON.stringify(disp.body.stopDetails && disp.body.stopDetails.shipmentIssues));
	{
		const thin = geminiFake({ fields: { ...fieldsAnswer, "Load Number": null } });
		await route({ on: true, fake: thin, world: newWorld() })(as("Super Admin"));
		eq("on, a critical field blank: the 24-field re-read as today, then the stop details' call", thin.kinds(), ["fields", "fields", "details"]);
	}

	// Masking and caps on the second call's answer.
	const big = {
		stops: [{ type: "pickup", stopNumbers: [`PU1234; ${DENY}`], referenceNumbers: [DENY], instructions: [`Quote ${DENY} at check-in.`, "Back in at door 4."] },
			...Array.from({ length: 20 }, (_, i) => ({ type: "delivery", name: `Sample Stop ${i + 1}` }))],
	};
	const dn = await route({ on: true, fake: geminiFake({ details: big }), world: newWorld() })(as("Super Admin"));
	eq("on: the second call's answer masked and capped: the deny-list number in no field and nowhere in the answer, 12 stops at most, the numbers left out counted",
		[dn.body.fields["More Pickup #"], JSON.stringify(dn.body).replace(/\D/g, "").includes(DENY), dn.body.stopDetails && dn.body.stopDetails.stops.length, dn.body.warnings.some((w) => /2 number\(s\) on the rate con were left out/.test(w))],
		["PU1234", false, 12, true]);
	const dd = await route({ on: true, fake: geminiFake({ details: big }), world: newWorld() })(as("Dispatcher"));
	eq("on, Dispatcher: the deny-list number nowhere in the answer", JSON.stringify(dd.body).replace(/\D/g, "").includes(DENY), false);

	// The second call fails, finds nothing, or has no time: the 24 fields go on exactly as read.
	for (const [what, details] of [
		["a server error", { status: 500 }], ["a refused key or spent quota", { status: 429 }], ["a network failure", new Error("socket hang up")],
		["an unreadable answer", "{not json"], ["a blank answer", ""], ["an answer that holds nothing", { stops: [] }],
	]) {
		const w = newWorld();
		const r = await route({ on: true, fake: geminiFake({ details }), world: w })(as("Super Admin"));
		eq(`on, the stop details' call meets ${what}: 200, the fields exactly as with the switch off (no list fields), nothing held, a warning`,
			[r.status, r.body.fields, r.body.stopDetails, !!(w && (w.rt.stash.get(key) || {}).details), (r.body.warnings || []).some((x) => missedRe.test(x))],
			[200, off.body.fields, null, false, true]);
	}
	eq("...a refused key or spent quota there is heard (the sweep pauses, as after a 24-field one)", heard, [429]);
	{
		let t = 0;
		const slow = runtimeLib ? makeWorld({ clock: () => t }) : null;
		const fake = geminiFake({ onFields: () => { t += 70000; } });
		const r = await route({ on: true, fake, world: slow })(as("Super Admin"));
		eq("on, a 24-field read that leaves under 20 s of the 85: no second call, the fields as with the switch off, a warning",
			[fake.kinds(), r.body.fields, (r.body.warnings || []).some((x) => /couldn't be read this time/.test(x))], [["fields"], off.body.fields, true]);
	}
	{
		const down = geminiFake({ fields: { status: 403 } });
		const r = await route({ on: true, fake: down, world: newWorld() })(as("Super Admin"));
		eq("on, the 24-field read refused: 503 as today, and no stop details call", [r.status, down.kinds()], [503, ["fields"]]);
	}
}

// ------------------------------------------------------------------ §9
const RC_HEAD = 'app.post("/api/loads/from-ratecon", requireRole("Super Admin", "Dispatcher"), rateConLimiter, async (req, res) => {';
const RC_PROVIDED = ["app", "db", "fs", "path", "require", "console", "process", "requireRole", "rateConLimiter", "io", "notifyChange",
	"upsertLoadCoordsStmt", "getSheets", "getDrive", "geocodeAddress", "jtCacheInvalidate", "SPREADSHEET_ID", "GOOGLE_MAPS_API_KEY",
	"RATECON_DRIVE_FOLDER_ID", "DATA_DIR", "fetch", "driverInstructions", "deletedLoadRestore", "sendEmail", "rateconStopDetails"];

async function createSection() {
	section("§9 POST /api/loads/from-ratecon, lifted whole");
	const W = require("./lib/availability-world");
	const { schemaDb } = require("./lib/work-days-world");
	const text = closure(SRC, { routes: [RC_HEAD], provided: RC_PROVIDED, denied: ["server", "auth", "google", "sheetsClient", "transporter"] }).text;
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "logisx-stop-details-"));
	const run = async ({ on, fields, role = "Super Admin", stash = null, seedRecord = null }) => {
		const db = schemaDb();
		const rows = [W.HEADERS.slice()];
		const sheets = { spreadsheets: { values: {
			get: async ({ range }) => ({ data: { values: String(range).startsWith("Job Tracking") ? rows.map((r) => r.slice()) : [[" Job ID", "Payment Amount"]] } }),
			append: async ({ requestBody }) => { rows.push(requestBody.values[0].slice()); return { data: { updates: { updatedRange: `'Job Tracking'!A${rows.length}:Z${rows.length}` }, tableRange: `'Job Tracking'!A1:Z${rows.length - 1}` } }; },
			update: async () => ({ data: {} }), batchUpdate: async () => ({ data: {} }),
		} } };
		let rt = { isOn: () => on, sheetCells: () => null, recordCreate: () => "cleared", LIST_FIELDS: [] };
		if (runtimeLib) {
			rt = runtimeLib.create({ db, log: QUIET, logAudit() {}, notifyChange() {}, denyList: () => DENY, readJobTracking: async () => ({ headers: [], data: [] }), withheldRe: WITHHELD_RE, loadIdFor: LOAD_ID_FOR });
			if (on) db.prepare("INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, '', 'test')").run(runtimeLib.SETTINGS_KEY, JSON.stringify({ enabled: true }));
			if (stash) rt.stash.put(brokerContact.rateConStashKey(stash.pdf), { details: stash.details });
			// An older load's record under the same Load ID (deleted, then created again).
			if (seedRecord) db.prepare("INSERT INTO ratecon_stop_details (load_key, load_id, details, created_at) VALUES ('lx770001', 'LX770001', ?, '2030-01-01T00:00:00.000Z')").run(JSON.stringify(seedRecord));
		}
		const routes = {};
		const deps = {
			app: { post: (p, ...h) => { routes[p] = h[h.length - 1]; } }, db, fs, path, require: hereRequire, console: QUIET, process: { env: {} },
			requireRole: () => (req, res, next) => next(), rateConLimiter: (req, res, next) => next(),
			io: { to: () => ({ emit() {}, except: () => ({ emit() {} }) }), emit() {} }, notifyChange() {}, upsertLoadCoordsStmt: { run() {} },
			getSheets: async () => sheets, getDrive: async () => { throw new Error("no Drive in a test"); }, geocodeAddress: async () => null, jtCacheInvalidate() {},
			SPREADSHEET_ID: "sheet-under-test", GOOGLE_MAPS_API_KEY: "", RATECON_DRIVE_FOLDER_ID: "", DATA_DIR: fs.mkdtempSync(path.join(tmp, "data-")),
			fetch: async () => { throw new Error("no network in a test"); },
			driverInstructions: { annotateDashboardRows() {}, afterDropzone() { return null; } },
			deletedLoadRestore: { onCreate: () => null, clearBeforeAppend: () => null },
			sendEmail: async () => true, rateconStopDetails: rt,
		};
		new Function(...RC_PROVIDED, `"use strict";\n${text}`)(...RC_PROVIDED.map((n) => deps[n]));
		const out = { status: 200, body: null };
		const res = { status(c) { out.status = c; return res; }, json(b) { out.body = b; return res; }, on() {} };
		await routes["/api/loads/from-ratecon"]({ body: { fields, pdfBase64: stash ? stash.pdf : "", fileName: "" }, session: { user: { id: 1, role, username: role === "Super Admin" ? "super_admin" : "u2" } } }, res);
		const row = rows[1] || [];
		const cell = (h) => row[W.HEADERS.indexOf(h)];
		return { out, cell, db };
	};
	const base = { ...FIELDS, "P/U Reference Number": "7000000001", "Delivery Reference Number": "D0000-555" };
	{
		const r = await run({ on: false, fields: { ...base, "Pickup Ref #": "R1234" } });
		eq("off: today's cells, whatever the body carries", [r.out.status, r.cell("Pickup Info"), r.cell("Drop-off Info")], [200, "Sample Paper Mill REF/PU#: 7000000001, DEL#: D0000-555", "Sample Box Plant"]);
	}
	{
		const r = await run({ on: true, fields: base });
		eq("on, a review read with the switch off or whose stop details weren't read (no list fields): today's cells",
			[r.cell("Pickup Info"), r.cell("Drop-off Info")], ["Sample Paper Mill REF/PU#: 7000000001, DEL#: D0000-555", "Sample Box Plant"]);
	}
	const pdf = Buffer.from("%PDF-1.4 test LX770001 on").toString("base64");
	const details = sd ? sd.normalizeStopDetails(SHAPE_A) : null;
	// The review's fields as the extract (switch on) hands them back for shape A: the 24 fields as read,
	// and the list fields with the numbers the stop details add.
	const listed = { ...base, "More Pickup #": "SAMPLE12345", "Pickup Appointment #": "", "Pickup Ref #": "10000001-00001", "More Delivery #": "", "Delivery Appointment #": "", "Delivery Ref #": "" };
	const todayPickup = "Sample Paper Mill REF/PU#: 7000000001, DEL#: D0000-555";
	{
		const r = await run({ on: true, fields: listed, stash: { pdf, details } });
		eq("on: Pickup Info is today's, whole, then every added number; Drop-off Info today's (nothing added for it)",
			[r.out.status, r.cell("Pickup Info"), r.cell("Drop-off Info")], [200, `${todayPickup}, PU#: SAMPLE12345, REF#: 10000001-00001`, "Sample Box Plant"]);
		const values = searchRefs.labelledRefs(r.cell("Pickup Info")).map((v) => v.value);
		ok("on: the dashboard search finds every number in the cell as written, today's too",
			["7000000001", "D0000-555", "SAMPLE12345", "10000001-00001"].every((v) => values.includes(v)), JSON.stringify(values));
		const hasTable = !!r.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ratecon_stop_details'").get();
		const rec = hasTable ? r.db.prepare("SELECT load_id, details, amounts, source FROM ratecon_stop_details").get() : null;
		eq("on: the load's record written from the held details", [rec && rec.load_id, rec && JSON.parse(rec.details).stops.length, rec && JSON.parse(rec.amounts), rec && rec.source], ["LX770001", 2, ["$1,250.00"], "ratecon-drop"]);
	}
	{
		const r = await run({ on: true, fields: { ...listed, "Pickup Ref #": `10000001-00001; ${DENY}` }, stash: { pdf, details } });
		eq("on: a deny-list number typed into a list field never reaches the sheet; a warning says one was left out",
			[r.cell("Pickup Info"), (r.out.body.warnings || []).some((w) => /1 number\(s\) were left out of Pickup Info/.test(w))], [`${todayPickup}, PU#: SAMPLE12345, REF#: 10000001-00001`, true]);
	}
	{
		const r = await run({ on: true, fields: { ...listed, "More Delivery #": "DEL-0000-77" }, stash: { pdf, details } });
		eq("on: a delivery number added beside the receiver, after today's Drop-off Info", r.cell("Drop-off Info"), "Sample Box Plant DEL#: DEL-0000-77");
	}
	{
		const r = await run({ on: true, fields: listed });
		ok("on, the held details gone (30 minutes, a restart): the cells still carry every number, a warning says the details weren't kept",
			r.cell("Pickup Info").includes("SAMPLE12345") && (r.out.body.warnings || []).some((w) => /stop details were not kept/.test(w)));
	}
	{
		const r = await run({ on: true, fields: listed, stash: { pdf, details: null } });
		eq("on, a held reading with nothing to keep: no \"read more than 30 minutes ago\" warning",
			(r.out.body.warnings || []).some((w) => /stop details were not kept/.test(w)), false);
	}
	{
		const r = await run({ on: false, fields: base, seedRecord: SHAPE_A });
		const hasTable = !!r.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ratecon_stop_details'").get();
		eq("a create that keeps no record (switch off) clears an older record under the same Load ID",
			hasTable ? r.db.prepare("SELECT COUNT(*) AS n FROM ratecon_stop_details").get().n : -1, 0);
	}
	{
		const r = await run({ on: true, role: "Dispatcher", fields: { ...listed, "Pickup Appointment #": "=HYPERLINK(\"x\")" }, stash: { pdf, details } });
		const more = await run({ on: true, role: "Dispatcher", fields: { ...listed, "More Pickup #": "+SUM(1)" }, stash: { pdf, details } });
		eq("on: a Dispatcher's list field starting with \"=\" or \"+\" is refused like every other sheet field",
			[r.out.status, r.out.body.code, more.out.status, more.out.body.code], [400, "FORMULA_NOT_ALLOWED", 400, "FORMULA_NOT_ALLOWED"]);
	}
}

(async () => {
	await guard("§1", async () => numbersSection());
	await guard("§2", async () => shapeSection());
	await guard("§3", async () => meetingSection());
	await guard("§4", async () => denySection());
	await guard("§5", async () => viewsSection());
	await guard("§6", async () => offSection());
	await guard("§7", switchSection);
	await guard("§8", extractSection);
	await guard("§9", createSection);
	console.log(`\ntest-ratecon-stop-details: ${pass} passed, ${failures.length} failed`);
	if (failures.length) process.exit(1);
})();
