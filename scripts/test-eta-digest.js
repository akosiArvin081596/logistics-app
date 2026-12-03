#!/usr/bin/env node
// lib/eta-digest.js and lib/eta-digest-schedule.js: the CHR ETA digest's
// rows, its two copies and its twice-daily slots. Nothing calls them yet.
//
//   §1  which loads: the CHR test, every STATUS_LIST value, cancelled, blank, unknown
//   §2  In Transit: ETA (today, tomorrow, later; CST and CDT) and miles
//   §3  Assigned: before pickup (pickup ETA, loaded miles) and at the shipper
//   §4  the fix and the legs: 31 minutes stale, 29 fresh, no fix, a null leg
//       (a fresh fix keeps the location; only the ETA waits)
//   §5  behind appointment, on time, an unreadable appointment; multi-stop
//   §6  checked cells: unit, city, state; the person-shaped check on data only
//   §7  the canary: a driver's data planted in every input reaches neither copy
//   §8  the deny list holds the digest; the internal copy names no match
//   §9  zero loads; the subject (CST, CDT, preview); greeting; HTML escaping
//   §10 the schedule: slots, DST days, the 45-minute edge, missed, claimed, midnight
//   §11 the same schedule answers under other server zones
//   §12 the modules stay pure
//
// Made-up data only. No network, no database, no files written.
//   node scripts/test-eta-digest.js      # exits 1 on any failure
"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const D_FILE = path.join(ROOT, "lib", "eta-digest.js");
const S_FILE = path.join(ROOT, "lib", "eta-digest-schedule.js");
const S = require(S_FILE);

// The schedule answers a child under another TZ prints for §11.
function scheduleProbe() {
	const at = (iso) => Date.parse(iso);
	const keys = (r) => ({ due: r.due ? r.due.key : null, missed: r.missed.map((s) => s.key) });
	return {
		winter: S.slotsOn("2026-12-04").map((s) => [s.key, s.ms]),
		springDay: S.slotsOn("2026-03-08").map((s) => [s.key, s.ms]),
		fallDay: S.slotsOn("2026-11-01").map((s) => [s.key, s.ms]),
		midnight: keys(S.dueSlot({ nowMs: at("2026-12-05T06:05:00Z"), claimed: [] })),
		edge: keys(S.dueSlot({ nowMs: at("2026-12-04T14:14:00Z"), claimed: [] })),
		labels: [S.slotLabel(at("2026-12-04T13:30:00Z")), S.slotLabel(at("2026-07-15T19:30:00Z")), S.dateLabel(at("2026-12-05T05:30:00Z"))],
	};
}
if (process.argv[2] === "--child") {
	process.stdout.write(JSON.stringify(scheduleProbe()));
	process.exit(0);
}

const D = require(D_FILE);
const E = require(path.join(ROOT, "lib", "chr-events.js"));

let pass = 0;
const failures = [];
function eq(actual, expected, label) {
	const a = JSON.stringify(actual);
	const e = JSON.stringify(expected);
	if (a === e) { pass++; return; }
	failures.push(`${label}\n      expected ${e}\n      actual   ${a}`);
}
function ok(cond, label) { eq(Boolean(cond), true, label); }
function section(t) { console.log(`\n${t}`); }

const MIN = 60000;
const at = (iso) => Date.parse(iso);
// 07:30 CST on a Friday in December; 07:30 CDT in July.
const NOW = at("2026-12-04T13:30:00Z");
const NOW_SUMMER = at("2026-07-15T12:30:00Z");

// Made-up canaries, as lib/chr-events.js's runner uses: a name, a phone, an
// email, SSN- and date-shaped strings, a street and an amount.
const CANARY = Object.freeze({
	name: "Canary Testdriver",
	phone: "(555) 555-0147",
	phone7: "555-0147",
	email: "canary.driver@example.test",
	ssn: "000-12-3456",
	dob: "01-02-1970",
	street: "742 Evergreen Terrace",
	money: "$1,234.56",
});
const OTHER_DRIVER = "Madeup Otherdriver";
const canaryIn = (text) => Object.values(CANARY).filter((c) => String(text).toLowerCase().includes(c.toLowerCase()))
	.concat(/canary|testdriver|otherdriver|madeup/i.test(String(text)) ? ["a driver or contact name part"] : []);

const HEADERS = ["Load ID", "Status Update Date", "Status", "Driver", "Email", "Broker Contact Name", "Trailer Number", "Pickup Address", "Drop-off Address", "Drop-off Appointment", "Payment"];
function sheetRow(over = {}) {
	return {
		"Load ID": "100000001", "Status Update Date": "12/04/2026 06:00", Status: "In Transit", Driver: CANARY.name,
		Email: "made-up.agent@chrobinson.com", "Broker Contact Name": "Agent Madeup", "Trailer Number": "53001",
		"Pickup Address": "100 Test Rd, Ames, IA 50010", "Drop-off Address": "200 Sample Ave, Joliet, IL 60431",
		"Drop-off Appointment": "12/04/2026 14:00", Payment: CANARY.money, ...over,
	};
}
// One load as PR 2's job will hand it in.
function L(rowOver = {}, over = {}) {
	return {
		row: sheetRow(rowOver),
		unit: "104",
		fix: { lat: 41.6, lng: -93.6, atMs: NOW - 5 * MIN, city: "Ames", state: "IA" },
		legs: { pickup: { minutes: 95, miles: 80 }, loaded: { minutes: 445, miles: 412 }, delivery: { minutes: 255, miles: 287.4 } },
		appointment: "12/04/2026 14:00",
		receiver: { address: "200 Sample Ave, Joliet, IL 60431", lat: 41.52, lng: -88.08 },
		multiStop: false,
		...over,
	};
}
const build = (loads, opts = {}) => D.buildDigest({ nowMs: NOW, slotMs: NOW, headers: HEADERS, loads, ...opts });
const one = (rowOver, over, opts) => build([L(rowOver, over)], opts).rows[0];
const UTF = D.UPDATE_TO_FOLLOW;

// ------------------------------------------------------------------ §1
section("§1  which loads");
eq(UTF, "Update to follow", "§1 the fallback text");
eq([...E.STATUS_LIST], ["Dispatched", "Heading to Shipper", "At Shipper", "Loading", "In Transit", "At Receiver", "Delivered"], "§1 (fixture) the seven STATUS_LIST values");
const classes = E.STATUS_LIST.map((s) => {
	const r = build([L({ Status: s })]).rows;
	return [s, r.length ? `${r[0].cells.status}/${r[0].statusClass}` : "left out"];
});
eq(classes, [
	["Dispatched", "Assigned/pre_pickup"], ["Heading to Shipper", "Assigned/pre_pickup"], ["At Shipper", "Assigned/at_pickup"],
	["Loading", "Assigned/at_pickup"], ["In Transit", "In Transit/in_transit"], ["At Receiver", "left out"], ["Delivered", "left out"],
], "§1 each STATUS_LIST value: Assigned, In Transit, or left out");
for (const s of ["Cancelled", "canceled", "Cancel", "", "   ", "Unassigned", "Assigned", "Completed", "On Hold"]) {
	eq(build([L({ Status: s })]).rows.length, 0, `§1 status ${JSON.stringify(s)}: left out`);
}
eq(one({ Status: "  in   TRANSIT " }).statusClass, "in_transit", "§1 case and spacing in the status cell do not matter");
eq(build([L({ Email: "made-up.agent@example.test" })]).rows.length, 0, "§1 another broker's load: left out");
eq(build([L({ Email: "made-up.agent@notchrobinson.com" })]).rows.length, 0, "§1 a lookalike domain: left out");
eq(build([L({ Email: "" })]).rows.length, 0, "§1 a blank Email cell: left out");
let d = build([L({ "Load ID": "12345678" })]);
eq([d.rows.length, d.chr], [0, null], "§1 a chrobinson.com Load ID that is not 9 digits: left out");
ok(d.internal.text.includes("1 chrobinson.com load(s) left out: the Load ID is not 9 digits.") && !d.internal.text.includes("12345678"), "§1 ...counted in the internal copy, never named");
eq(build([L({ "Load ID": "12345678", Status: "Delivered" })]).internal.text.includes("left out"), false, "§1 ...but only while Assigned or In Transit");
eq(one({ "Load ID": "#100000001" }).cells.load, "100000001", "§1 a leading '#' is not part of the load number");
eq(build([L({ "Load ID": "100000002", Status: "Dispatched" }), L({ "Load ID": "100000003" }), L({ "Load ID": "100000001" })]).rows.map((r) => r.cells.load),
	["100000001", "100000003", "100000002"], "§1 In Transit rows first, then Assigned, each by load number");
eq(build([L({}, { headers: ["Load ID", "Job Status", "Driver", "Email"] })]).rows.length, 0, "§1 a load's own headers win (its row has no 'Job Status' cell: left out)");
eq(build([L({ Status: "In Transit" }), null, "x", L({ Email: "made-up@example.test" })]).rows.length, 1, "§1 entries that are not loads are skipped");

// ------------------------------------------------------------------ §2
section("§2  In Transit: ETA and miles");
let r = one();
eq(r.cells, { load: "100000001", unit: "104", status: "In Transit", location: "Ames, IA", miles: "287", eta: "Today, 11:45 AM CST", notes: "" }, "§2 the row: now + the delivery leg, on the Central clock, delivery-leg miles");
eq(Object.keys(r.cells), D.COLUMNS.map(([k]) => k), "§2 exactly the seven cells, in order");
eq(r.reasons, [], "§2 nothing dropped or flagged");
eq(one({}, { legs: { delivery: { minutes: 1500, miles: 1204.2 } } }).cells.eta, "Tomorrow, 8:30 AM CST", "§2 25 hours out: Tomorrow");
eq(one({}, { legs: { delivery: { minutes: 1500, miles: 1204.2 } } }).cells.miles, "1,204", "§2 miles are whole, with a thousands separator");
eq(one({}, { legs: { delivery: { minutes: 3000, miles: 2400 } } }).cells.eta, "Dec 6, 9:30 AM CST", "§2 beyond tomorrow: the date");
eq(one({}, { legs: { delivery: { minutes: 989, miles: 900 } } }).cells.eta, "Today, 11:59 PM CST", "§2 23:59 is still today");
eq(one({}, { legs: { delivery: { minutes: 990, miles: 900 } } }).cells.eta, "Tomorrow, 12:00 AM CST", "§2 midnight Central is tomorrow (the UTC date turned hours ago)");
const summer = D.buildDigest({ nowMs: NOW_SUMMER, slotMs: NOW_SUMMER, headers: HEADERS, loads: [L({}, { fix: { lat: 41.6, lng: -93.6, atMs: NOW_SUMMER - MIN, city: "Ames", state: "IA" }, appointment: "" })] });
eq(summer.rows[0].cells.eta, "Today, 11:45 AM CDT", "§2 in July the ETA carries CDT");
const acrossDst = D.buildDigest({ nowMs: at("2026-10-31T17:00:00Z"), headers: HEADERS, loads: [L({}, { fix: { lat: 41.6, lng: -93.6, atMs: at("2026-10-31T16:59:00Z"), city: "Ames", state: "IA" }, appointment: "", legs: { delivery: { minutes: 1440, miles: 1300 } } })] });
eq(acrossDst.rows[0].cells.eta, "Tomorrow, 11:00 AM CST", "§2 an ETA past the fall-back change carries that instant's CST (24 h after 12:00 PM CDT)");

// ------------------------------------------------------------------ §3
section("§3  Assigned (Q1)");
for (const s of ["Dispatched", "Heading to Shipper"]) {
	r = one({ Status: s });
	eq([r.cells.status, r.cells.eta, r.cells.miles, r.cells.location], ["Assigned", "Pickup ETA Today, 9:05 AM CST; delivery ETA: After pickup", "412 (loaded)", "Ames, IA"],
		`§3 ${s}: the pickup ETA from the pickup leg, delivery after pickup, loaded miles`);
}
for (const s of ["At Shipper", "Loading"]) {
	r = one({ Status: s });
	eq([r.cells.status, r.cells.eta, r.cells.miles], ["Assigned", "7h 25m drive after loading", "412 (loaded)"], `§3 ${s}: the loaded leg's drive time, no clock time, loaded miles`);
}
eq(one({ Status: "Loading" }, { legs: { loaded: { minutes: 45, miles: 30 } } }).cells.eta, "45m drive after loading", "§3 under an hour: minutes only");
eq(one({ Status: "Loading" }, { legs: { loaded: { minutes: 720, miles: 700 } } }).cells.eta, "12h drive after loading", "§3 whole hours: hours only");
eq(one({ Status: "Dispatched" }, { legs: { pickup: { minutes: 95, miles: 80 }, loaded: null } }).cells.miles, UTF, "§3 before pickup with no loaded leg: miles to follow");
eq(one({ Status: "Dispatched" }, { legs: { pickup: { minutes: 95, miles: 80 }, loaded: null } }).reasons, ["Routing unavailable (loaded leg)"], "§3 ...and the internal copy says why");
eq(one({ Status: "Dispatched" }, { appointment: "12/04/2026 08:00" }).late, false, "§3 an Assigned row is never judged against the appointment");

// ------------------------------------------------------------------ §4
section("§4  the fix and the legs (Q3, Q4)");
r = one({}, { fix: { lat: 41.6, lng: -93.6, atMs: NOW - 31 * MIN, city: "Ames", state: "IA" } });
eq([r.cells.location, r.cells.eta, r.cells.miles, r.stale], [UTF, UTF, UTF, true], "§4 a fix 31 minutes old: location, ETA and truck-based miles to follow");
eq(r.reasons, ["Stale ELD data, last seen 31m ago"], "§4 ...the internal copy says how old");
r = one({}, { fix: { lat: 41.6, lng: -93.6, atMs: NOW - 29 * MIN, city: "Ames", state: "IA" } });
eq([r.cells.location, r.cells.eta, r.stale], ["Ames, IA", "Today, 11:45 AM CST", false], "§4 a fix 29 minutes old is fresh");
eq(one({}, { fix: { lat: 41.6, lng: -93.6, atMs: NOW - 30 * MIN, city: "Ames", state: "IA" } }).stale, false, "§4 exactly 30 minutes is still fresh");
eq(one({}, { fix: { lat: 41.6, lng: -93.6, atMs: NOW - 125 * MIN, city: "Ames", state: "IA" } }).reasons, ["Stale ELD data, last seen 2h 5m ago"], "§4 hours and minutes in the age");
r = one({}, { fix: null });
eq([r.cells.location, r.cells.eta, r.cells.miles, r.noFix, r.reasons], [UTF, UTF, UTF, true, ["No ELD position"]], "§4 no fix: to follow, 'No ELD position'");
eq(one({}, { fix: { city: "Ames", state: "IA", atMs: NOW } }).noFix, true, "§4 a fix without coordinates is no fix");
r = one({ Status: "Loading" }, { fix: { lat: 41.6, lng: -93.6, atMs: NOW - 40 * MIN, city: "Ames", state: "IA" } });
eq([r.cells.location, r.cells.eta, r.cells.miles], [UTF, UTF, "412 (loaded)"], "§4 at the shipper with a stale fix: location and ETA to follow; the loaded miles stay (they start at the shipper)");
r = one({}, { legs: { delivery: null } });
eq([r.cells.location, r.cells.eta, r.cells.miles, r.routing, r.reasons], ["Ames, IA", UTF, UTF, true, ["Routing unavailable (delivery leg)"]], "§4 In Transit, fresh fix, no delivery leg: the location shows; ETA and miles to follow, 'Routing unavailable', no straight-line ETA");
r = one({ Status: "Heading to Shipper" }, { legs: { pickup: null, loaded: { minutes: 445, miles: 412 } } });
eq([r.cells.location, r.cells.eta, r.cells.miles, r.reasons], ["Ames, IA", UTF, "412 (loaded)", ["Routing unavailable (pickup leg)"]], "§4 before pickup, fresh fix, no pickup leg: the location shows, ETA to follow, loaded miles stay");
r = one({ Status: "At Shipper" }, { legs: { loaded: null } });
eq([r.cells.location, r.cells.eta, r.cells.miles, r.reasons], ["Ames, IA", UTF, UTF, ["Routing unavailable (loaded leg)"]], "§4 at the shipper, fresh fix, no loaded leg: the location shows; one reason, not two");
r = one({}, { legs: { delivery: null }, fix: { lat: 41.6, lng: -93.6, atMs: NOW - 31 * MIN, city: "Ames", state: "IA" } });
eq([r.cells.location, r.cells.eta, r.reasons], [UTF, UTF, ["Stale ELD data, last seen 31m ago"]], "§4 stale fix and no leg: location and ETA to follow, the staleness named");
r = one({}, { legs: { delivery: null }, fix: null });
eq([r.cells.location, r.cells.eta, r.reasons], [UTF, UTF, ["No ELD position"]], "§4 no fix and no leg: location and ETA to follow");
eq(one({}, { legs: { delivery: { minutes: -5, miles: 10 } } }).routing, true, "§4 a leg with negative minutes is no leg");
eq(one({}, { legs: { delivery: { minutes: "abc", miles: 10 } } }).routing, true, "§4 a leg that is not a number is no leg");
eq(one({}, { legs: null }).routing, true, "§4 no legs at all: routing unavailable");
d = build([L({}, { fix: null }), L({ "Load ID": "100000002" }, { legs: { delivery: null } }), L({ "Load ID": "100000003" })]);
eq([d.flags.stale, d.flags.noFix, d.flags.routing, d.flags.late], [0, 1, 1, 0], "§4 the flags count the rows");
ok(d.chr.text.includes("100000001 | 104 | In Transit | Update to follow | Update to follow | Update to follow"), "§4 CHR's copy shows 'Update to follow' (no fix)");
ok(d.chr.text.includes("100000002 | 104 | In Transit | Ames, IA | Update to follow | Update to follow"), "§4 ...and the location with only the ETA to follow (fresh fix, no leg)");
ok(!/No ELD position|Routing unavailable|Stale ELD/.test(d.chr.text + d.chr.html), "§4 ...and never the internal reasons");
ok(d.internal.text.includes("- Load 100000001: No ELD position") && d.internal.text.includes("- Load 100000002: Routing unavailable (delivery leg)"), "§4 the internal copy lists each row and why");

// ------------------------------------------------------------------ §5
section("§5  behind appointment (Q5), multi-stop (Q8)");
d = build([L({}, { appointment: "12/04/2026 10:00" })]);
r = d.rows[0];
eq([r.late, r.cells.notes, d.flags.late, d.flags.ccInternal], [true, "Behind appointment", 1, true], "§5 ETA 11:45 against a 10:00 appointment: late, noted, the internal inbox Cc'd");
ok(/<td style="[^"]*color:#b00020;font-weight:bold;[^"]*">Behind appointment<\/td>/.test(d.chr.html), "§5 ...the row is red and bold in the HTML");
ok(d.internal.text.includes("Behind appointment (internal inbox Cc'd)"), "§5 ...and the internal copy says so");
d = build([L({}, { appointment: "12/04/2026 14:00" })]);
eq([d.rows[0].late, d.rows[0].cells.notes, d.flags.ccInternal], [false, "", false], "§5 a 14:00 appointment: on time, no note, no Cc");
ok(!d.chr.html.includes("#b00020"), "§5 ...no red row");
eq(one({}, { appointment: "08:00 - 16:00 12/04/2026" }).late, false, "§5 a window: judged at its end (16:00)");
eq(one({}, { appointment: "12/04/2026 11:00 EST" }).late, true, "§5 a written zone is the receiver's clock (11:00 EST is 10:00 CST)");
for (const a of ["call to schedule", "", "TBD", "FCFS"]) {
	r = one({}, { appointment: a });
	eq([r.late, r.cells.notes, r.reasons], [false, "", []], `§5 appointment ${JSON.stringify(a)}: no verdict, no flag`);
}
eq(one({ Status: "Loading" }, { appointment: "12/04/2026 08:00" }).late, false, "§5 only In Transit rows are judged");
eq(one({}, { appointment: "12/04/2026 10:00", fix: null }).late, false, "§5 no ETA, no verdict");
eq(one({}, { multiStop: true }).cells.notes, "Multi-stop: ETA to final stop", "§5 the multi-stop note");
eq(one({}, { multiStop: E.multiStopSignal({ history: true }) }).cells.notes, "Multi-stop: ETA to final stop", "§5 a multiStopSignal() result is read too");
eq(one({}, { multiStop: E.multiStopSignal({}) }).cells.notes, "", "§5 ...and its no-signal answer adds nothing");
eq(one({}, { multiStop: "yes" }).cells.notes, "", "§5 only true or a signal counts");
eq(one({}, { multiStop: true, appointment: "12/04/2026 10:00" }).cells.notes, "Behind appointment; Multi-stop: ETA to final stop", "§5 both notes");

// ------------------------------------------------------------------ §6
section("§6  checked cells");
for (const [label, unit, why] of [
	["a phone-shaped unit", "555-0147", "person-shaped check"],
	["an SSN-shaped unit", "000-12-3456", "person-shaped check"],
	["a date-shaped unit", "2026-12-04", "person-shaped check"],
	["the driver's first name as the unit", "Canary", "person-shaped check"],
	["another driver's name part (personNames)", "Otherdriver", "person-shaped check"],
	["a unit with a space", "Unit 104", "unit check"],
	["a unit over 12 characters", "ABCDEFGHIJKLM", "unit check"],
	["no unit", "", "no unit value"],
]) {
	r = build([L({}, { unit })], { personNames: [OTHER_DRIVER] }).rows[0];
	eq([r.cells.unit, r.dropped, r.reasons], [UTF, ["unit"], [`Unit dropped (${why})`]], `§6 ${label}: dropped, shown as to follow, the check named`);
}
eq(one({}, { unit: "T-104" }).cells.unit, "T-104", "§6 letters, digits and a hyphen pass");
const fixWith = (city, state) => ({ fix: { lat: 41.6, lng: -93.6, atMs: NOW - MIN, city, state } });
for (const [label, city, state, why] of [
	["the driver's name as the city", "Testdriver", "IA", "person-shaped check"],
	["a city off the pattern", "Ames 50010", "IA", "city check"],
	["a markup-looking city", "<script>", "IA", "city check"],
	["no city", "", "IA", "no city value"],
	["a city holding a planted driver name part", "Tomball", "TX", "person-shaped check"],
	["a city equal to a planted driver name part", "Tom", "TX", "person-shaped check"],
	["a state that is no state", "Ames", "ZZ", "state check"],
	["a state name, not its code", "Ames", "Iowa", "state check"],
	["a driver name in the state", "Ames", "Canary", "state check"],
	["no state", "Ames", "", "no state value"],
]) {
	r = build([L({}, fixWith(city, state))], { personNames: ["Tom Madeup"] }).rows[0];
	eq([r.cells.location, r.reasons], [UTF, [`Location dropped (${why})`]], `§6 ${label}: the location is dropped`);
}
eq(one({}, fixWith("Ames", "ia")).cells.location, "Ames, IA", "§6 a lower-case state code is upper-cased");
eq(one({}, fixWith("Ames", "IA 50010")).cells.location, "Ames, IA", "§6 a state with its ZIP: the code only");
eq(one({}, fixWith("St. Louis", "MO")).cells.location, "St. Louis, MO", "§6 a city with a period passes");
eq(one({}, fixWith("Ames", "IA")).dropped, [], "§6 (check) a clean row drops nothing");
for (const unit of ["Tom", "Tom104", "TOM-7"]) {
	r = build([L({}, { unit })], { personNames: ["Tom Madeup"] }).rows[0];
	eq([r.cells.unit, r.reasons], [UTF, ["Unit dropped (person-shaped check)"]], `§6 a unit equal to or holding a planted name part (${unit}): dropped`);
}
// Only data is checked: the module's own words never collide with a name part.
r = build([L({}, { legs: { delivery: { minutes: 1365, miles: 1204.2 } }, appointment: "" })], { personNames: ["Tom Madeup"] }).rows[0];
eq([r.cells.eta, r.reasons], ["Tomorrow, 6:15 AM CST", []], "§6 a driver named Tom no longer blanks 'Tomorrow, 6:15 AM'");
r = build([L({ Status: "Dispatched" })], { personNames: ["Ned Madeup"] }).rows[0];
eq([r.cells.status, r.reasons], ["Assigned", []], "§6 a driver named Ned no longer blanks 'Assigned'");
r = build([L({}, { multiStop: true, appointment: "12/04/2026 10:00" })], { personNames: ["Ina Madeup", "Ben Madeup"] }).rows[0];
eq(r.cells.notes, "Behind appointment; Multi-stop: ETA to final stop", "§6 notes are the module's own words: never checked against names");
r = build([L({ Status: "Loading" })], { personNames: ["Ive Madeup"] }).rows[0];
eq([r.cells.eta, r.cells.miles], ["7h 25m drive after loading", "412 (loaded)"], "§6 nor are the drive-time and loaded-miles labels");

// ------------------------------------------------------------------ §7
section("§7  the canary: no driver data in either copy");
{
	const everywhere = Object.values(CANARY);
	const loads = [];
	let n = 0;
	for (const v of everywhere) {
		for (const field of ["unit", "city", "state"]) {
			n++;
			const id = String(100000100 + n);
			const rowOver = {
				"Load ID": id, Driver: v, "Trailer Number": v, "Broker Contact Name": v, "Pickup Address": `${v}, Ames, IA 50010`,
				"Drop-off Address": `${v}, Joliet, IL 60431`, "Drop-off Appointment": v, Payment: v, "Status Update Date": v,
			};
			const over = {
				unit: field === "unit" ? v : "104",
				fix: { lat: 41.6, lng: -93.6, atMs: NOW - MIN, city: field === "city" ? v : "Ames", state: field === "state" ? v : "IA" },
				appointment: `12/04/2026 10:00 ${v}`,
				receiver: { address: `${v}, ${CANARY.street}, Joliet, IL 60431`, lat: 41.52, lng: -88.08 },
				multiStop: true,
			};
			loads.push(L(rowOver, over));
		}
	}
	loads.push(L({ "Load ID": "100000999", Driver: OTHER_DRIVER }, { unit: "Madeup", fix: fixWith("Otherdriver", "IL").fix }));
	for (const greeting of [`Hello ${CANARY.name},`, `Hi ${CANARY.phone}`, `Dear ${CANARY.email}`, "Hello Madeup,"]) {
		const out = build(loads, { personNames: [CANARY.name, OTHER_DRIVER], greeting, preview: true });
		const dump = JSON.stringify(out);
		eq([...new Set(canaryIn(dump))], [], `§7 greeting ${JSON.stringify(greeting.slice(0, 12))}: no canary in either copy, the rows or the flags`);
		ok(out.rows.length === loads.length && out.flags.dropped > 0 && out.chr, "§7 ...every load listed, the planted values dropped and counted");
	}
	// The row's own Driver cell is checked even when no names are handed in.
	const solo = build([L({ Driver: "Zebulon Madeupname" }, { unit: "Zebulon" })]).rows[0];
	eq(solo.cells.unit, UTF, "§7 the row's own Driver cell feeds the check with no personNames");
	// The check has teeth: copying a record into the message would hold canaries.
	ok(canaryIn(JSON.stringify(sheetRow())).length > 0, "§7 (check) the sheet row itself holds canaries, so the scan above would catch a copy");
	ok(!JSON.stringify(build([L()]).rows).includes("Agent Madeup") && !JSON.stringify(build([L()])).includes("1,234.56"), "§7 never the broker contact or the Payment");
}

// ------------------------------------------------------------------ §8
section("§8  the deny list holds the digest");
{
	const DENY = "70001112";
	d = build([L({}, { unit: DENY }), L({ "Load ID": "100000002" })], { denyList: DENY });
	eq([d.chr, d.flags.held, d.flags.ccInternal], [null, true, false], "§8 a protected number in a cell: held, nothing for CHR");
	const all = `${d.internal.subject}\n${d.internal.html}\n${d.internal.text}\n${JSON.stringify(d.rows)}`;
	ok(!all.includes(DENY), "§8 the internal copy and the rows never hold the matched text");
	ok(d.internal.subject.startsWith("[HELD] [Internal] LogisX Fleet ETA Update"), "§8 the internal subject says held");
	ok(d.internal.text.includes("was held") && d.internal.text.includes("Rows to check: Load 100000001.") && !d.internal.text.includes("100000002"), "§8 ...and names the row by load number only");
	ok(d.rows.every((x) => !("cells" in x)), "§8 held rows carry no cells");
	d = build([L({}, { appointment: "12/04/2026 10:00" })], { denyList: DENY });
	eq([d.flags.held, d.chr !== null, d.flags.ccInternal], [false, true, true], "§8 (check) a deny list that matches nothing holds nothing");
	// A long message: the redactor reads 4000 characters per call; the match sits past that.
	const many = [];
	for (let i = 0; i < 40; i++) many.push(L({ "Load ID": String(100000200 + i) }));
	many.push(L({ "Load ID": "100000299" }, { unit: DENY }));
	d = build(many, { denyList: DENY });
	ok(d.flags.held && d.chr === null, "§8 a match after 4000 characters still holds");
	const R = E.createRedactor({ denyList: DENY });
	ok(D.hitsAnywhere(R, `${"x".repeat(3995)}${DENY}${"y".repeat(5000)}`), "§8 hitsAnywhere(): a match across a window edge is found");
	ok(!D.hitsAnywhere(R, "x".repeat(10000)), "§8 hitsAnywhere(): no match, no hit");
	ok(!D.hitsAnywhere(R, ""), "§8 hitsAnywhere(): empty text");
	// A Load ID holding the protected number is withheld before any row is built.
	d = build([L({ "Load ID": "170001112" }), L({ "Load ID": "100000002" })], { denyList: DENY });
	eq([d.rows.length, d.flags.withheld, d.flags.held], [1, 1, false], "§8 a Load ID holding a protected number: left out, counted, the rest goes");
	ok(d.internal.text.includes("1 CHR load(s) left out: the Load ID holds a protected number.") && !`${d.internal.html}${d.chr.html}`.includes("170001112"), "§8 ...the internal copy counts it, never names it");
	d = build([L({ "Load ID": "170001112", Email: "made-up@example.test" })], { denyList: DENY });
	eq(d.flags.withheld, 0, "§8 another broker's load holding it is not counted as CHR's");
}

// ------------------------------------------------------------------ §9
section("§9  zero loads, subject, greeting, escaping");
d = build([]);
eq([d.chr, d.flags], [null, { late: 0, stale: 0, noFix: 0, routing: 0, dropped: 0, withheld: 0, held: false, ccInternal: false }], "§9 zero loads: nothing for CHR (Q6)");
eq(d.internal.text, "No CHR loads Assigned or In Transit at 7:30 AM CST; nothing was sent to CHR.", "§9 ...the internal one-line note");
eq(d.internal.subject, "[Internal] LogisX Fleet ETA Update – C.H. Robinson Loads | Dec 4, 2026 – 7:30 AM CST", "§9 ...under the internal subject");
d = D.buildDigest({ nowMs: at("2026-07-15T19:30:00Z"), slotMs: at("2026-07-15T19:30:00Z"), headers: HEADERS, loads: [L({ Status: "Delivered" })] });
eq(d.internal.text, "No CHR loads Assigned or In Transit at 2:30 PM CDT; nothing was sent to CHR.", "§9 the note carries the slot's own label (2:30 PM CDT)");
eq(D.subjectFor(NOW), "LogisX Fleet ETA Update – C.H. Robinson Loads | Dec 4, 2026 – 7:30 AM CST", "§9 the subject in winter (CST)");
eq(D.subjectFor(at("2026-07-15T19:30:00Z")), "LogisX Fleet ETA Update – C.H. Robinson Loads | Jul 15, 2026 – 2:30 PM CDT", "§9 the subject in summer (CDT)");
eq(D.subjectFor(at("2026-12-05T05:30:00Z")), "LogisX Fleet ETA Update – C.H. Robinson Loads | Dec 4, 2026 – 11:30 PM CST", "§9 the date is the Central date, not the UTC one");
d = build([L()], { preview: true });
ok(d.chr.subject === `[PREVIEW, not sent to CHR] ${D.subjectFor(NOW)}` && d.internal.subject.startsWith("[PREVIEW, not sent to CHR] [Internal] "), "§9 preview: both subjects start with the prefix");
ok(!build([L()]).chr.subject.includes("PREVIEW"), "§9 no prefix without preview");
d = build([L()]);
const lines = d.chr.text.split("\n");
eq(lines.slice(0, 5), ["Hello,", "", "Here is the 7:30 AM status and ETA update for all active C.H. Robinson loads:", "", "Load # | Unit | Status | Current Location | Miles Rem. | ETA | Notes"], "§9 the text opening and the header row");
eq(lines[5], "100000001 | 104 | In Transit | Ames, IA | 287 | Today, 11:45 AM CST | ", "§9 one text line per row, the cells in column order");
ok(d.chr.text.endsWith("Please let us know if you need any additional details on these loads.\n\nBest regards,\nLogisX Dispatch Operations"), "§9 the closing and the sign-off");
ok(d.chr.html.includes("Best regards,<br>LogisX Dispatch Operations") && d.chr.html.includes("<th style="), "§9 the HTML carries the same, as a table");
ok(!/<style|class=|<script|<link/i.test(d.chr.html), "§9 inline styles only, no style block, no class, no script");
ok(!d.chr.text.includes("Internal only") && d.internal.text.includes("Internal only\nNothing was dropped or flagged."), "§9 the internal copy adds its section; CHR's has none");
ok(d.internal.text.startsWith(d.chr.text), "§9 the internal copy is CHR's copy plus that section");
eq(build([L()], { greeting: "Good morning team," }).chr.text.split("\n")[0], "Good morning team,", "§9 a greeting of letters and punctuation is used");
eq(build([L()], { greeting: "  Hi there!  " }).chr.text.split("\n")[0], "Hi there!", "§9 ...trimmed");
for (const [label, g] of [
	["markup", "Hi <b>team</b>"], ["digits", "Hi 555-0147"], ["over 40 characters", `Hello ${"a".repeat(35)},`],
	["an email", "Hi made-up@example.test"], ["a driver's name", `Hello ${CANARY.name},`], ["a non-string", { x: 1 }], ["a leading comma", ", hello"],
]) {
	eq(build([L()], { greeting: g }).chr.text.split("\n")[0], "Hello,", `§9 a greeting with ${label}: "Hello,"`);
}
eq(D.greetingOf("Hello Madeup,", D.personTokens(["Madeup Otherdriver"])), "Hello,", "§9 greetingOf(): a name part from personNames is refused");
eq(D.escapeHtml(`<script>alert("x") & 'y'</script>`), "&lt;script&gt;alert(&quot;x&quot;) &amp; &#39;y&#39;&lt;/script&gt;", "§9 escapeHtml()");
const hostile = { late: false, cells: { load: "<script>alert(1)</script>", unit: "A&B", status: "\"q\"", location: "<img src=x>", miles: "1", eta: "'e'", notes: "</td></tr></table>" } };
const rendered = D.renderCopy({ subject: "s", greeting: "<b>Hi</b>", slotMs: NOW, rows: [hostile] });
ok(!/<script|<img|<\/td><\/tr><\/table><\/td>|<b>Hi/.test(rendered.html) && rendered.html.includes("&lt;script&gt;alert(1)&lt;/script&gt;") && rendered.html.includes("A&amp;B"), "§9 every cell and the greeting are escaped in the HTML");
ok(rendered.text.includes("<script>alert(1)</script>"), "§9 the plain-text copy keeps the text as text");
ok(!build([L({}, fixWith("<script>", "IA"))]).chr.html.includes("<script"), "§9 a markup city never reaches the message");
let threw = false;
try { D.buildDigest({ nowMs: NaN }); } catch (e) { threw = e instanceof TypeError; }
ok(threw, "§9 no nowMs: a TypeError (the job holds the slot)");

// ------------------------------------------------------------------ §10
section("§10 the schedule");
eq(S.slotsOn("2026-12-04").map((s) => [s.key, s.time, new Date(s.ms).toISOString()]), [
	["2026-12-04T07:30 America/Chicago", "07:30", "2026-12-04T13:30:00.000Z"],
	["2026-12-04T14:30 America/Chicago", "14:30", "2026-12-04T20:30:00.000Z"],
], "§10 winter: 07:30 and 14:30 CST");
eq(S.slotsOn("2026-07-15").map((s) => new Date(s.ms).toISOString()), ["2026-07-15T12:30:00.000Z", "2026-07-15T19:30:00.000Z"], "§10 summer: 07:30 and 14:30 CDT");
eq(S.slotsOn("2026-03-07").map((s) => new Date(s.ms).toISOString()), ["2026-03-07T13:30:00.000Z", "2026-03-07T20:30:00.000Z"], "§10 the day before clocks go forward: CST");
eq(S.slotsOn("2026-03-08").map((s) => new Date(s.ms).toISOString()), ["2026-03-08T12:30:00.000Z", "2026-03-08T19:30:00.000Z"], "§10 2026-03-08 (clocks forward at 02:00): both slots CDT");
eq(S.slotsOn("2026-10-31").map((s) => new Date(s.ms).toISOString()), ["2026-10-31T12:30:00.000Z", "2026-10-31T19:30:00.000Z"], "§10 the day before clocks go back: CDT");
eq(S.slotsOn("2026-11-01").map((s) => new Date(s.ms).toISOString()), ["2026-11-01T13:30:00.000Z", "2026-11-01T20:30:00.000Z"], "§10 2026-11-01 (clocks back at 02:00): both slots CST");
eq([S.slotLabel(S.slotsOn("2026-03-07")[0]), S.slotLabel(S.slotsOn("2026-03-08")[0]), S.slotLabel(S.slotsOn("2026-11-01")[1])], ["7:30 AM CST", "7:30 AM CDT", "2:30 PM CST"], "§10 each label carries its own instant's abbreviation");
const due = (iso, claimed = []) => {
	const res = S.dueSlot({ nowMs: at(iso), claimed });
	return { due: res.due ? res.due.key : null, missed: res.missed.map((s) => s.key) };
};
const K = (day, t) => `${day}T${t} America/Chicago`;
const Y = [K("2026-12-03", "07:30"), K("2026-12-03", "14:30")];
eq(due("2026-12-04T13:30:00Z", Y), { due: K("2026-12-04", "07:30"), missed: [] }, "§10 at the slot itself: due");
eq(due("2026-12-04T13:29:59Z", Y), { due: null, missed: [] }, "§10 a second before: nothing due");
eq(due("2026-12-04T14:14:00Z", Y), { due: K("2026-12-04", "07:30"), missed: [] }, "§10 44 minutes after: still due (caught up)");
eq(due("2026-12-04T14:15:00Z", Y), { due: K("2026-12-04", "07:30"), missed: [] }, "§10 exactly 45 minutes after: still due");
eq(due("2026-12-04T14:16:00Z", Y), { due: null, missed: [K("2026-12-04", "07:30")] }, "§10 46 minutes after: not due, missed (never a late send)");
eq(due("2026-12-04T14:16:00Z", [...Y, K("2026-12-04", "07:30")]), { due: null, missed: [] }, "§10 a claimed slot is neither due nor missed");
eq(due("2026-12-04T13:40:00Z", [...Y, K("2026-12-04", "07:30")]), { due: null, missed: [] }, "§10 a claimed slot is not returned again inside its window");
eq(due("2026-12-04T13:40:00Z", new Set([...Y, K("2026-12-04", "07:30")])), { due: null, missed: [] }, "§10 ...claimed keys as a Set");
eq(due("2026-12-04T13:40:00Z", []), { due: K("2026-12-04", "07:30"), missed: Y }, "§10 a restart after a day down: today's slot due, yesterday's two missed");
eq(due("2026-12-04T20:45:00Z", Y), { due: K("2026-12-04", "14:30"), missed: [K("2026-12-04", "07:30")] }, "§10 the afternoon slot due; the unclaimed morning one missed");
eq(due("2026-12-04T13:40:00Z", Y.concat("garbage")), { due: K("2026-12-04", "07:30"), missed: [] }, "§10 unknown keys change nothing");
eq(due("2026-12-05T06:05:00Z", []), { due: null, missed: [K("2026-12-04", "07:30"), K("2026-12-04", "14:30")] }, "§10 00:05 CST (06:05 UTC): yesterday is Dec 4 on the Central clock; both its slots missed, nothing due");
eq(due("2026-12-05T06:05:00Z", [K("2026-12-04", "07:30"), K("2026-12-04", "14:30")]), { due: null, missed: [] }, "§10 ...and nothing once both are recorded");
eq(due("2026-12-05T05:55:00Z", Y).missed, [K("2026-12-04", "07:30"), K("2026-12-04", "14:30")], "§10 23:55 CST, the UTC date already Dec 5: still Dec 4's slots");
eq(due("2026-12-06T13:00:00Z", []), { due: null, missed: [K("2026-12-05", "07:30"), K("2026-12-05", "14:30")] }, "§10 only today's and yesterday's slots are ever missed");
eq(due("2026-03-08T12:40:00Z", [K("2026-03-07", "07:30"), K("2026-03-07", "14:30")]), { due: K("2026-03-08", "07:30"), missed: [] }, "§10 2026-03-08 07:40 CDT: the morning slot due");
eq(due("2026-03-08T13:30:00Z", [K("2026-03-07", "07:30"), K("2026-03-07", "14:30")]), { due: null, missed: [K("2026-03-08", "07:30")] }, "§10 2026-03-08 08:30 CDT (07:30 by the old offset): missed, not due");
eq(due("2026-03-08T06:30:00Z", []).missed, [K("2026-03-07", "07:30"), K("2026-03-07", "14:30")], "§10 00:30 CST on 2026-03-08: yesterday is Mar 7");
eq(due("2026-11-01T12:40:00Z", [K("2026-10-31", "07:30"), K("2026-10-31", "14:30")]), { due: null, missed: [] }, "§10 2026-11-01 06:40 CST (07:40 by the old offset): not yet due");
eq(due("2026-11-01T13:40:00Z", [K("2026-10-31", "07:30"), K("2026-10-31", "14:30")]), { due: K("2026-11-01", "07:30"), missed: [] }, "§10 2026-11-01 07:40 CST: due");
eq(due("2026-11-01T05:30:00Z", []).missed, [K("2026-10-31", "07:30"), K("2026-10-31", "14:30")], "§10 00:30 CDT on 2026-11-01: yesterday is Oct 31");
{
	// Every minute of the two change days: a due slot is never more than 45 minutes old.
	let worst = 0;
	let dueCount = 0;
	for (const day of ["2026-03-08", "2026-11-01"]) {
		const start = at(`${day}T00:00:00Z`);
		for (let t = start; t < start + 36 * 60 * MIN; t += MIN) {
			const res = S.dueSlot({ nowMs: t, claimed: [] });
			if (res.due) { dueCount++; worst = Math.max(worst, t - res.due.ms); }
		}
	}
	ok(dueCount > 0 && worst <= S.CATCH_UP_MS, `§10 every minute of both DST days: never a slot more than 45 minutes old (worst ${worst / MIN} min)`);
}
eq([S.CATCH_UP_MS, S.ZONE], [45 * MIN, "America/Chicago"], "§10 45 minutes, on the Central clock");
let sThrew = false;
try { S.dueSlot({ nowMs: "now" }); } catch (e) { sThrew = e instanceof TypeError; }
ok(sThrew, "§10 a nowMs that is not a number throws");
eq([S.dateLabel(at("2026-12-05T05:30:00Z")), S.clockLabel(at("2026-12-05T05:30:00Z"))], ["Dec 4, 2026", "11:30 PM CST"], "§10 dateLabel()/clockLabel() read the Central clock");

// ------------------------------------------------------------------ §11
section("§11 the server's own zone never leaks in");
{
	const here = JSON.stringify(scheduleProbe());
	for (const tz of ["UTC", "Asia/Tokyo", "Pacific/Kiritimati", "America/Los_Angeles"]) {
		const c = spawnSync(process.execPath, [__filename, "--child"], { env: { ...process.env, TZ: tz }, encoding: "utf8", timeout: 20000 });
		eq(c.status === 0 ? c.stdout : `exit ${c.status}: ${(c.stderr || "").split("\n")[0]}`, here, `§11 TZ=${tz}: the same slots, keys, due and missed answers and labels`);
	}
}

// ------------------------------------------------------------------ §12
section("§12 the modules stay pure");
for (const [file, allowed] of [
	[D_FILE, ["./broker-contact", "./chr-events", "./eta-digest-schedule", "./eta-on-time", "./kpi-schedule", "./stop-zone"]],
	[S_FILE, ["./app-time", "./kpi-schedule"]],
]) {
	const src = fs.readFileSync(file, "utf8");
	const name = path.basename(file);
	const requires = [...src.matchAll(/require\(\s*["']([^"']{1,80})["']\s*\)/g)].map((m) => m[1]).sort();
	eq(requires, allowed, `§12 ${name} requires only the lib modules it reuses`);
	ok(!/\bfs\.|\bprocess\b|\bfetch\(|Date\.now\(\)|new Date\(\)|\.prepare\(|\benv\b/.test(src), `§12 ${name}: no files, environment, network, clock or database`);
	ok(!/"America\/|'America\//.test(src), `§12 ${name}: names no zone literal (CENTRAL_ZONE comes from lib/app-time.js)`);
	ok(!/sendEmail|appendGmailDraft|nodemailer|imap|n8n|webhook|smtp/i.test(src), `§12 ${name}: builds text only, sends nothing`);
}
ok(Object.isFrozen(D.COLUMNS) && Object.isFrozen(S.SLOT_TIMES), "§12 the lists are frozen");

console.log(`\n${"=".repeat(64)}`);
if (failures.length) {
	console.log(`FAILURES (${failures.length}):`);
	failures.forEach((f) => console.log(`  ✗ ${f}`));
	console.log(`\n${pass} passed, ${failures.length} failed`);
	process.exit(1);
}
console.log(`✓ ${pass} assertions passed`);
