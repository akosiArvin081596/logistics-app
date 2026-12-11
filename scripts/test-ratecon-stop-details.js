#!/usr/bin/env node
/**
 * scripts/test-ratecon-stop-details.js: every rate-con detail, per stop (L7).
 *
 *   §1 numbers kept whole: two numbers joined by "/", a list with commas and semicolons, a value with
 *      a slash inside, repeats, a value too long to keep.
 *   §2 the kept shape: stop kinds, order, windows, commodity lines, instructions at line breaks,
 *      "None" and blanks dropped, the caps, a stored record read back.
 *   §3 the meeting's three rate-con shapes (made up), through the review's number fields into Pickup
 *      Info and Drop-off Info, and lib/load-search-refs.js finding every number there.
 *   §4 the deny check: a deny-list number, the carrier-number shape and a phone never reach a cell.
 *   §5 what each role is shown: Super Admin all; Dispatcher with contact and deny-list lines withheld;
 *      the driver with gear lines first, no amounts, no shipment-issues contact lines, flagged lines
 *      hidden and a count of what was left out.
 *   §6 off is today: buildJobTrackingRow() without the new cells, and runRateConGemini() (lifted from
 *      server.js) without `extra`, build exactly today's cells and request; with it, the extra prompt,
 *      schema, output room and answer key.
 *   §7 the switch and the routes (lib/ratecon-stop-details-runtime.js): off by default, on only with the
 *      deny list loaded, audited, open screens told; dispatch's route; the driver's own load only.
 *   §8 POST /api/loads/ratecon/extract, lifted from server.js: off, the call and the answer as today; on,
 *      every number in the review's fields, the stop details held for the create and shown per role.
 *   §9 POST /api/loads/from-ratecon, lifted whole: off, today's cells; on, every number in Pickup Info
 *      and Drop-off Info and the load's record written; a deny-list number left out with a warning.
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

	const a = sd.normalizeStopDetails(SHAPE_A);
	const la = sd.listFields(a, FIELDS);
	eq("A: the review's Pickup #s keep both numbers joined by \"/\"", la.fields["P/U Reference Number"], "7000000001; SAMPLE12345");
	eq("A: the ref # is its own field", la.fields["Pickup Ref #"], "10000001-00001");
	const pa = sd.pickupInfoAll({ ...FIELDS, ...la.fields });
	eq("A: Pickup Info carries every number, labelled", pa.text, "Sample Paper Mill REF/PU#: 7000000001; SAMPLE12345, REF#: 10000001-00001");
	ok("A: the search finds SAMPLE12345 and the ref # in that cell", values(pa.text).includes("SAMPLE12345") && values(pa.text).includes("10000001-00001"), JSON.stringify(values(pa.text)));

	const b = sd.normalizeStopDetails(SHAPE_B);
	const fb = { ...FIELDS, "P/U Reference Number": "P0000-111-222333", "Pickup Company Information": "Sample Foods DC", "Drop-off Company Information": "Sample Grocery" };
	const lb = sd.listFields(b, fb);
	eq("B: every Pickup # and the appointment #", [lb.fields["P/U Reference Number"], lb.fields["Pickup Appointment #"]], ["P0000-111-222333; P0000-111-444555; 900000001", "900000001"]);
	const pb = sd.pickupInfoAll({ ...fb, ...lb.fields });
	const db = sd.dropoffInfoAll({ ...fb, ...lb.fields });
	eq("B: Pickup Info", pb.text, "Sample Foods DC REF/PU#: P0000-111-222333; P0000-111-444555; 900000001, APPT#: 900000001");
	eq("B: Drop-off Info: the receiver, then its delivery, appointment and ref numbers", db.text, "Sample Grocery DEL#: DEL-0000-42, APPT#: APPT-7711, REF#: PO-55501");
	eq("B: the search finds every pickup number in Pickup Info", values(pb.text).sort(), ["900000001", "900000001", "P0000-111-222333", "P0000-111-444555"].sort());
	ok("B: ...and every delivery number in Drop-off Info", ["DEL-0000-42", "APPT-7711", "PO-55501"].every((v) => values(db.text).includes(v)), JSON.stringify(values(db.text)));
	eq("no numbers: the company name alone", sd.dropoffInfoAll({ "Drop-off Company Information": "Sample Grocery" }).text, "Sample Grocery");
	const runtimeSrc = fs.readFileSync(path.join(ROOT, "lib", "driver-instructions-runtime.js"), "utf8");
	const puFact = /const pu = (\/REF\\\/PU#:[^\n]*\/i)\.exec/.exec(runtimeSrc);
	const fact = puFact ? new Function(`return ${puFact[1]};`)().exec(pb.text) : null;
	eq("the driver-instructions sweep's pickup-number fact is the cell's first number, not the list", fact && fact[1].trim(), "P0000-111-222333");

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
		[listed.fields["P/U Reference Number"], listed.left], ["PU55501", 4]);
	const cell = sd.pickupInfoAll({ "Pickup Company Information": "Sample Dock", "P/U Reference Number": `PU55501; ${DENY}`, "Pickup Ref #": `R-${DENY.slice(0, 4)}-${DENY.slice(4)}` }, keep);
	eq("...and out of the cell when typed back in, across separators", [cell.text, cell.left], ["Sample Dock REF/PU#: PU55501", 2]);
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

	// The prompt is one template literal whose lines sit at column 0, so it is read from its own
	// start to the schema after it rather than through the declaration index.
	const pStart = SRC.indexOf("\nconst RATECON_PDF_SYSTEM_PROMPT = `") + 1;
	const pEnd = SRC.indexOf("`;\nconst RATECON_PDF_RESPONSE_SCHEMA = ", pStart) + 2;
	const RATECON_PDF_SYSTEM_PROMPT = new Function(`${SRC.slice(pStart, pEnd)}\nreturn RATECON_PDF_SYSTEM_PROMPT;`)();
	ok("the 24-field prompt is unchanged: one value per stop's reference", /If several refs are listed for one stop, use the primary one \(a single value only\)\./.test(RATECON_PDF_SYSTEM_PROMPT));
	const provided = ["fetch", "GEMINI_OCR_MODEL", "GEMINI_API_KEY", "geminiFailure", "geminiAnswered", "rateConGeminiUnavailableAt", "RATECON_PDF_SYSTEM_PROMPT"];
	const gem = closure(SRC, { roots: ["runRateConGemini"], provided });
	const bodies = [];
	const answer = { "Load Number": "LX770003", "Stop Details": { stops: [{ type: "pickup", name: "Sample Dock" }] } };
	const fetchStub = async (url, init) => { bodies.push(JSON.parse(init.body)); return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] } }] }) }; };
	const api = new Function(...provided, `${gem.text}\nreturn { runRateConGemini, RATECON_PDF_SYSTEM_PROMPT, RATECON_PDF_RESPONSE_SCHEMA };`)(
		fetchStub, "model-under-test", "key-under-test", () => new Error("x"), () => {}, 0, RATECON_PDF_SYSTEM_PROMPT);
	return (async () => {
		const off = await api.runRateConGemini("JVBERi0x");
		const today = {
			system_instruction: { parts: [{ text: api.RATECON_PDF_SYSTEM_PROMPT }] },
			contents: [{ role: "user", parts: [{ inline_data: { mime_type: "application/pdf", data: "JVBERi0x" } }, { text: "Extract the rate-confirmation fields from this PDF." }] }],
			generationConfig: { temperature: 0.1, thinkingConfig: { thinkingBudget: 0 }, maxOutputTokens: 4000, responseMimeType: "application/json", responseSchema: api.RATECON_PDF_RESPONSE_SCHEMA },
		};
		eq("runRateConGemini() without `extra`: today's request, byte for byte", JSON.stringify(bodies[0]), JSON.stringify(today));
		eq("...and today's answer: no stop details key", Object.prototype.hasOwnProperty.call(off, "Stop Details"), false);
		if (!sd) return ok("runRateConGemini() with `extra` (no module)", false);
		const on = await api.runRateConGemini("JVBERi0x", sd.GEMINI_EXTRA);
		const sent = bodies[1];
		ok("with `extra`: the prompt section after today's prompt", sent.system_instruction.parts[0].text === `${api.RATECON_PDF_SYSTEM_PROMPT}\n\n${sd.PROMPT_ADDENDUM}`);
		eq("...the schema property beside today's 24, and more output room",
			[Object.keys(sent.generationConfig.responseSchema.properties).length, !!sent.generationConfig.responseSchema.properties["Stop Details"], sent.generationConfig.maxOutputTokens], [25, true, 8192]);
		eq("...the stop details answered under their key", on["Stop Details"], answer["Stop Details"]);
		ok("the prompt section asks for every number whole and keeps carrier identifiers and pay out",
			/never drop any part/.test(sd.PROMPT_ADDENDUM) && /carrier number, MC, DOT, SCAC/.test(sd.PROMPT_ADDENDUM));
	})();
}

// ------------------------------------------------------------------ §7
// server.js's own key-aware reader (WITHHELD LOAD KEYS), as shipped.
const LOAD_ID_FOR = (() => {
	const d = indexDeclarations(SRC).decls.get("loadIdFor");
	return d ? new Function(`${d.text}\nreturn loadIdFor;`)() : (req, v) => v;
})();
function makeWorld({ deny = DENY, sheetRows = [], owner = true } = {}) {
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
	ok("on: a review read with it on gets every number", (w.rt.sheetCells({ ...FIELDS, "Pickup Ref #": "R1234" }) || {}).pickupInfo === "Sample Paper Mill REF/PU#: 7000000001, REF#: R1234");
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

	section("§7b the reading with a fallback (readWithFallback)");
	const fake = (script) => {
		const calls = [];
		let t = 0;
		const rt = runtimeLib.create({ db: new Database(":memory:"), log: QUIET, logAudit() {}, notifyChange() {}, withheldRe: WITHHELD_RE, loadIdFor: LOAD_ID_FOR, clock: () => t });
		const run = async (extra) => {
			calls.push(extra ? "extra" : "plain");
			const step = script.shift();
			t += step.ms || 0;
			if (step.error) throw step.error;
			return step.fields;
		};
		const missing = (f) => (f["Load Number"] ? [] : ["Load Number"]);
		const merge = (a, b) => ({ ...b, ...Object.fromEntries(Object.entries(a).filter(([, v]) => v)) });
		return { go: () => rt.readWithFallback({ run, missing, merge }), calls };
	};
	{
		const f = fake([{ ms: 40000, fields: { "Load Number": "LX1", [sd.FIELD]: SHAPE_A } }]);
		const r = await f.go();
		eq("the reading with the stop details answers: one call, no fallback", [f.calls, r.fellBack, !!r.fields[sd.FIELD]], [["extra"], false, true]);
	}
	{
		const f = fake([{ ms: 40000, error: new Error("Response was not valid JSON") }, { ms: 10000, fields: { "Load Number": "LX1" } }]);
		const r = await f.go();
		eq("it fails (bad JSON, an abort): the 24 fields alone, once; the fields kept, stop details none", [f.calls, r.fellBack, r.fields["Load Number"], r.fields[sd.FIELD]], [["extra", "plain"], true, "LX1", undefined]);
	}
	{
		const f = fake([{ error: Object.assign(new Error("Gemini 429"), { kind: "unavailable" }) }]);
		let kind = "";
		try { await f.go(); } catch (e) { kind = e.kind; }
		eq("\"unavailable\": no second call, the route's 503 as today", [f.calls, kind], [["extra"], "unavailable"]);
	}
	{
		const f = fake([{ ms: 40000, fields: {} }, { ms: 10000, fields: { "Load Number": "LX2" } }]);
		const r = await f.go();
		eq("a critical field blank: one re-read with the same request while time is left", [f.calls, r.fields["Load Number"]], [["extra", "extra"], "LX2"]);
	}
	{
		const f = fake([{ ms: 40000, error: new Error("aborted") }, { ms: 30000, fields: {} }]);
		const r = await f.go();
		eq("after a fallback that leaves under 20 s, no re-read: the budget holds", [f.calls, r.fellBack], [["extra", "plain"], true]);
	}
	eq("the budget sits inside the dropzone's 90 s wait: one 40 s attempt, the rest raced to 85 s",
		[sd.GEMINI_EXTRA.attempts, sd.GEMINI_EXTRA.timeoutMs, runtimeLib.EXTRACT_BUDGET_MS, runtimeLib.EXTRACT_BUDGET_MS < 90000], [1, 40000, 85000, true]);
	{
		// A fallback that never answers is not waited for past the budget (real timers, a short budget).
		let first = true;
		const clock = () => { if (first) { first = false; return 0; } return runtimeLib.EXTRACT_BUDGET_MS - 50; };
		const rt = runtimeLib.create({ db: new Database(":memory:"), log: QUIET, logAudit() {}, notifyChange() {}, withheldRe: WITHHELD_RE, loadIdFor: LOAD_ID_FOR, clock });
		let n = 0;
		const started = Date.now();
		let failed = "";
		try {
			await rt.readWithFallback({ run: (extra) => (n++ === 0 ? Promise.reject(new Error("aborted")) : new Promise(() => {})), missing: () => [], merge: (a) => a });
		} catch (e) { failed = e.message; }
		ok("a fallback past the budget fails like a failed reading (the route's 502), in time", failed === "stop_details_budget" && Date.now() - started < 2000, `${failed} after ${Date.now() - started} ms`);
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
	const extras = [];
	const answer = { ...FIELDS, "Pickup Notes/Instructions": null, "Stop Details": SHAPE_A };
	const world = runtimeLib ? makeWorld() : null;
	// Without the runtime (a base checkout) the route runs as it was; the cases below then fail on what
	// it answers, not on a missing file.
	const inert = (on) => ({ isOn: () => on, geminiExtra: null, fromReading: (f) => ({ fields: f, details: null, left: 0, view: () => null }), stash: { put() {}, get: () => null } });
	const stubs = (on) => ({
		requireRole: () => null, rateConLimiter: null, GEMINI_API_KEY: "key-under-test", console: QUIET,
		rateConNormalizeOptions: () => ({ now: Date.UTC(2030, 0, 2) }), rateconNormalize, rateconLoad,
		runRateConGemini: async (b64, extra) => { extras.push(extra || null); const a = { ...answer }; if (!extra) delete a["Stop Details"]; return a; },
		brokerContact, BROKER_WITHHELD_RE, BROKER_CONTACT_VALUE_REDACTION_ENABLED: true,
		RATECON_PICKUP_CONFIRMATION_REVIEW_ENABLED: false, rateConPickupReadingOfPdf: null, rateConPickupStash: null, pickupConfirmation: null,
		rateconStopDetails: world ? Object.assign(Object.create(world.rt), { isOn: () => on }) : inert(on),
	});
	const pdfBase64 = Buffer.from("%PDF-1.4 test LX770001").toString("base64");
	const off = await liftExtract(stubs(false))({ body: { pdfBase64 }, session: { user: { role: "Super Admin" } } });
	eq("off: Gemini asked exactly as today (no `extra`); the answer's keys as today", [extras[0], Object.keys(off.body)], [null, ["fields", "warnings"]]);
	eq("off: the review's fields are the 24-field reading, nothing added", off.body.fields, rateconNormalize.normalizeRateConFields({ ...FIELDS, "Pickup Notes/Instructions": null }, { now: Date.UTC(2030, 0, 2) }));
	const sa = await liftExtract(stubs(true))({ body: { pdfBase64 }, session: { user: { role: "Super Admin" } } });
	ok("on: Gemini asked for the stop details too", extras[1] && extras[1].field === "Stop Details");
	eq("on: the review's Pickup #s keep both numbers; the ref # its own field; the details not in `fields`",
		[sa.body.fields["P/U Reference Number"], sa.body.fields["Pickup Ref #"], Object.prototype.hasOwnProperty.call(sa.body.fields, "Stop Details")], ["7000000001; SAMPLE12345", "10000001-00001", false]);
	ok("on, Super Admin: the stop details beside the fields, gear lines first", sa.body.stopDetails && sa.body.stopDetails.gear.length === 2 && sa.body.stopDetails.shipmentIssues.length === 1);
	const key = brokerContact.rateConStashKey(pdfBase64);
	ok("on: the details held for the create under the PDF's hash", !!world && !!(world.rt.stash.get(key) || {}).details);
	const disp = await liftExtract(stubs(true))({ body: { pdfBase64 }, session: { user: { role: "Dispatcher" } } });
	ok("on, Dispatcher: the stop details with no formatted phone, the broker's fields withheld as today",
		disp.body.stopDetails && !/555-010-01\d\d/.test(JSON.stringify(disp.body)) && disp.body.fields["Broker Phone"] === null, JSON.stringify(disp.body.stopDetails && disp.body.stopDetails.shipmentIssues));
	const denyAnswer = { ...answer, "Stop Details": { stops: [{ type: "pickup", stopNumbers: [`PU1234; ${DENY}`] }] } };
	const lifted = liftExtract({ ...stubs(true), runRateConGemini: async () => ({ ...denyAnswer }) });
	const dn = await lifted({ body: { pdfBase64 }, session: { user: { role: "Super Admin" } } });
	eq("on: a deny-list number never reaches the review's fields; the warning says one was left out",
		[dn.body.fields["P/U Reference Number"], dn.body.warnings.some((w) => /1 number\(s\) on the rate con were left out/.test(w)), JSON.stringify(dn.body.fields).includes(DENY)], ["7000000001; PU1234", true, false]);
	const dd = await lifted({ body: { pdfBase64 }, session: { user: { role: "Dispatcher" } } });
	eq("on, Dispatcher: the deny-list number nowhere in the answer", JSON.stringify(dd.body).includes(DENY), false);
	eq("on, Super Admin: the deny-list number nowhere in the answer either (masked before it is held)", JSON.stringify(dn.body).replace(/\D/g, "").includes(DENY), false);

	// M3: the larger request fails; the 24 fields still come back.
	const seen = [];
	const flaky = liftExtract({ ...stubs(true), runRateConGemini: async (b64, extra) => {
		seen.push(extra ? "extra" : "plain");
		if (extra) throw new Error("Response was not valid JSON");
		return { ...FIELDS };
	} });
	const fb = await flaky({ body: { pdfBase64 }, session: { user: { role: "Super Admin" } } });
	eq("on, the reading with the stop details fails: one plain re-read, 200, the 24 fields kept, no stop details, a warning",
		[seen, fb.status, fb.body.fields["Load Number"], fb.body.fields["P/U Reference Number"], fb.body.stopDetails, fb.body.warnings.some((w) => /stop details couldn't be read this time/.test(w))],
		[["extra", "plain"], 200, "LX770001", "7000000001", null, true]);
	const unavailable = liftExtract({ ...stubs(true), runRateConGemini: async () => { throw Object.assign(new Error("Gemini 403"), { kind: "unavailable", status: 403 }); } });
	eq("on, Gemini unavailable: 503 as today, no second call", (await unavailable({ body: { pdfBase64 }, session: { user: { role: "Super Admin" } } })).status, 503);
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
		eq("on, a review read with the switch off: today's cells", [r.cell("Pickup Info"), r.cell("Drop-off Info")], ["Sample Paper Mill REF/PU#: 7000000001, DEL#: D0000-555", "Sample Box Plant"]);
	}
	const pdf = Buffer.from("%PDF-1.4 test LX770001 on").toString("base64");
	const details = sd ? sd.normalizeStopDetails(SHAPE_A) : null;
	// The review's fields as the extract (switch on) hands them back for shape A.
	const listed = { ...base, "P/U Reference Number": "7000000001; SAMPLE12345", "Pickup Appointment #": "", "Pickup Ref #": "10000001-00001", "Delivery Reference Number": "D0000-555", "Delivery Appointment #": "", "Delivery Ref #": "" };
	{
		const r = await run({ on: true, fields: listed, stash: { pdf, details } });
		eq("on: Pickup Info and Drop-off Info carry every number",
			[r.out.status, r.cell("Pickup Info"), r.cell("Drop-off Info")], [200, "Sample Paper Mill REF/PU#: 7000000001; SAMPLE12345, REF#: 10000001-00001", "Sample Box Plant DEL#: D0000-555"]);
		const values = searchRefs.labelledRefs(r.cell("Pickup Info")).map((v) => v.value);
		ok("on: the dashboard search finds SAMPLE12345 and the ref # in the cell as written", values.includes("SAMPLE12345") && values.includes("10000001-00001"), JSON.stringify(values));
		const hasTable = !!r.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ratecon_stop_details'").get();
		const rec = hasTable ? r.db.prepare("SELECT load_id, details, amounts, source FROM ratecon_stop_details").get() : null;
		eq("on: the load's record written from the held details", [rec && rec.load_id, rec && JSON.parse(rec.details).stops.length, rec && JSON.parse(rec.amounts), rec && rec.source], ["LX770001", 2, ["$1,250.00"], "ratecon-drop"]);
	}
	{
		const r = await run({ on: true, fields: { ...listed, "Pickup Ref #": `10000001-00001; ${DENY}` }, stash: { pdf, details } });
		eq("on: a deny-list number typed into a number field never reaches the sheet; a warning says one was left out",
			[r.cell("Pickup Info"), (r.out.body.warnings || []).some((w) => /1 number\(s\) were left out of Pickup Info/.test(w))], ["Sample Paper Mill REF/PU#: 7000000001; SAMPLE12345, REF#: 10000001-00001", true]);
	}
	{
		const r = await run({ on: true, fields: listed });
		ok("on, the held details gone (30 minutes, a restart): the cells still carry every number, a warning says the details weren't kept",
			r.cell("Pickup Info").includes("SAMPLE12345") && (r.out.body.warnings || []).some((w) => /stop details were not kept/.test(w)));
	}
	{
		const r = await run({ on: true, fields: listed, stash: { pdf, details: null } });
		eq("on, a reading with no stop details (the fallback): no \"read more than 30 minutes ago\" warning",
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
		eq("on: a Dispatcher's new number field starting with \"=\" is refused like every other sheet field", [r.out.status, r.out.body.code], [400, "FORMULA_NOT_ALLOWED"]);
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
