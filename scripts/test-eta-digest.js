#!/usr/bin/env node
// lib/eta-digest.js and lib/eta-digest-schedule.js: the CHR ETA digest's
// rows, its two copies and its twice-daily slots. Nothing calls them yet.
//
//   §1  which loads: the CHR test, every STATUS_LIST value and Assigned,
//       cancelled, blank, unknown; one row per load number, the furthest along
//   §2  In Transit: ETA (today, tomorrow, later; CST and CDT; calendar days
//       across both DST changes) and miles
//   §3  Assigned: not started (Dispatched, Assigned: no pickup clock time),
//       Heading to Shipper (pickup ETA), at the shipper (drive after loading);
//       miles "After pickup" before In Transit
//   §4  the fix and the legs: the town from a fix up to 72 hours old, an ETA
//       from one up to 2 hours old (ahead of the clock, stale, none); a null
//       leg (the location stays)
//   §5  behind appointment, on time, an unreadable appointment; multi-stop
//       loads get no verdict
//   §6  checked cells: unit, city, state; the person-shaped check on data
//       only, with accents folded (a city by whole words, a unit by substring)
//   §7  the canary: a driver's data planted in every input reaches neither copy
//   §8  the deny list holds the digest (a match anywhere, the CHR connection's
//       own values, or no deny list)
//   §9  zero loads; the subject (CST, CDT, preview); greeting; HTML escaping
//   §10 the schedule: slots, DST days, the 45-minute edge, missed, claimed
//       keys and rows, midnight
//   §11 the same schedule answers under other server zones
//   §12 the modules stay pure
//   §13 MUTANTS: each rule above compiled out of the module source in memory,
//       and the case that guards it must fail
//   §14 three cases from the owner's review of the customer link: an In
//       Transit load carries its Job Status; no "(loaded)" miles before pickup;
//       a truck parked for hours keeps its town and, reported stopped, the drive
//       left ("Stopped · 4h 15m drive left"), never a clock time counted from now;
//       "Stopped" only on evidence (15 minutes in one place, or a quiet feed after
//       a stopped fix), never one speed reading
//
// Made-up data only. No network, no database, no files written.
//   node scripts/test-eta-digest.js      # exits 1 on any failure
"use strict";

const fs = require("fs");
const path = require("path");
const Module = require("module");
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
// Made-up deny values: the 14-digit stand-in the chr-events runners use, shaped
// like no real number, as the loaded list; and a value the tests plant.
const TEST_DENY = "77700011122233";
const DENY = "70001112";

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
const fixAt = (atMs, city = "Ames", state = "IA") => ({ lat: 41.6, lng: -93.6, atMs, city, state });
// A fix reporting the truck stopped (0 m/s), or moving at highway speed (25 m/s).
const parkedAt = (atMs, city = "Parkedtown", state = "LA") => ({ ...fixAt(atMs, city, state), speed: 0 });
const movingAt = (atMs) => ({ ...fixAt(atMs), speed: 25 });
const HOUR = 60 * MIN;
// One load as PR 2's job will hand it in.
function L(rowOver = {}, over = {}) {
	return {
		row: sheetRow(rowOver),
		unit: "104",
		fix: fixAt(NOW - 5 * MIN),
		legs: { pickup: { minutes: 95, miles: 80 }, loaded: { minutes: 445, miles: 412 }, delivery: { minutes: 255, miles: 287.4 } },
		appointment: "12/04/2026 14:00",
		receiver: { address: "200 Sample Ave, Joliet, IL 60431", lat: 41.52, lng: -88.08 },
		multiStop: false,
		...over,
	};
}
const buildWith = (Dm, loads, opts = {}) => Dm.buildDigest({ nowMs: NOW, slotMs: NOW, headers: HEADERS, denyList: TEST_DENY, loads, ...opts });
const oneWith = (Dm, over = {}, rowOver = {}, opts = {}) => buildWith(Dm, [L(rowOver, over)], opts).rows[0];
const build = (loads, opts) => buildWith(D, loads, opts);
const one = (rowOver, over, opts) => oneWith(D, over, rowOver, opts);
// The ETA cell of an In Transit row built at `nowMs` with a fresh fix.
const etaAt = (Dm, nowMs, minutes) => Dm.buildDigest({
	nowMs, headers: HEADERS, denyList: TEST_DENY,
	loads: [L({}, { fix: fixAt(nowMs - MIN), appointment: "", legs: { delivery: { minutes, miles: 100 } } })],
}).rows[0].cells.eta;
const UTF = D.UPDATE_TO_FOLLOW;
const K = (day, t) => `${day}T${t} America/Chicago`;
const Y = [K("2026-12-03", "07:30"), K("2026-12-03", "14:30")];
const safe = (fn) => { try { return Boolean(fn()); } catch { return false; } };

// The cases that guard each rule, as functions of the module under test, so
// §13 can run them against a mutant. Each is true on the real modules.
const KILL = {
	// A digest whose match sits past 4000 characters of every part still holds.
	holdPast4000: (Dm) => safe(() => {
		const many = [];
		for (let i = 0; i < 60; i++) many.push(L({ "Load ID": String(100000200 + i) }));
		many.push(L({ "Load ID": "100000299" }, { unit: DENY }));
		const d = buildWith(Dm, many, { denyList: DENY });
		return d.flags.held && d.chr === null;
	}),
	// A match straddling index 3000 (the first window's end) is found.
	windowOverlap: (Dm) => safe(() => Dm.hitsAnywhere(E.createRedactor({ denyList: DENY }), `${"x".repeat(2996)}${DENY}${"y".repeat(5000)}`)),
	// "Tomorrow" is the next Central calendar day across both DST changes.
	tomorrowCalendar: (Dm) => safe(() => etaAt(Dm, at("2026-03-08T05:30:00Z"), 720) === "Tomorrow, 12:30 PM CDT"
		&& etaAt(Dm, at("2026-11-01T05:30:00Z"), 1500) === "Tomorrow, 12:30 AM CST"),
	// "Yesterday" is the previous Central calendar day across both DST changes.
	yesterdayCalendar: (Sm) => safe(() => {
		const missed = (iso) => JSON.stringify(Sm.dueSlot({ nowMs: at(iso), claimed: [] }).missed.map((s) => s.key));
		return missed("2026-11-02T05:30:00Z") === JSON.stringify([K("2026-10-31", "07:30"), K("2026-10-31", "14:30"), K("2026-11-01", "07:30"), K("2026-11-01", "14:30")])
			&& missed("2026-03-09T05:30:00Z") === JSON.stringify([K("2026-03-08", "07:30"), K("2026-03-08", "14:30")]);
	}),
	// A fix stamped a second ahead of the clock is not fresh.
	aheadNotFresh: (Dm) => safe(() => {
		const r = oneWith(Dm, { fix: fixAt(NOW + 1000) });
		return r.cells.location === UTF && r.cells.eta === UTF && r.reasons[0] === "ELD time ahead of the clock";
	}),
	// Dispatched has no pickup clock time.
	dispatchedNoClock: (Dm) => safe(() => oneWith(Dm, {}, { Status: "Dispatched" }).cells.eta === "Pickup ETA to follow"),
	// Job Status "Assigned" is listed, not started.
	assignedListed: (Dm) => safe(() => {
		const r = oneWith(Dm, {}, { Status: "Assigned" });
		return r.cells.status === "Assigned" && r.cells.eta === "Pickup ETA to follow";
	}),
	// An accented driver name drops its plain spelling in a unit.
	accentFold: (Dm) => safe(() => oneWith(Dm, { unit: "NUNEZ1" }, {}, { personNames: ["Canary Núñez"] }).cells.unit === UTF),
	// A multi-stop row gets no verdict.
	multiNoVerdict: (Dm) => safe(() => {
		const d = buildWith(Dm, [L({}, { multiStop: true, appointment: "12/04/2026 10:00" })]);
		return d.rows[0].late === false && d.flags.ccInternal === false && d.rows[0].cells.notes === "Multi-stop: ETA to final stop";
	}),
	// One load on two rows of one status is listed once (the first), the duplicate noted.
	dedupe: (Dm) => safe(() => {
		const d = buildWith(Dm, [L({}, { unit: "104" }), L({ "Load ID": "#100000001" }, { unit: "205" })]);
		return d.rows.length === 1 && d.rows[0].cells.unit === "104" && d.flags.duplicates === 1
			&& d.internal.text.includes("Load 100000001 is on 2 Job Tracking rows; the furthest along is listed.");
	}),
	// Of one load's rows, the furthest-along status is listed.
	dedupeFurthest: (Dm) => safe(() => {
		const d = buildWith(Dm, [L({ Status: "Dispatched" }, { unit: "104" }), L({ "Load ID": "#100000001" }, { unit: "205" })]);
		return d.rows.length === 1 && d.rows[0].cells.status === "In Transit" && d.rows[0].cells.unit === "205" && d.flags.duplicates === 1;
	}),
	// The listed row is the later one: its own driver's name part drops its unit.
	listedRowOwnDriver: (Dm) => safe(() => {
		const d = buildWith(Dm, [L({ Status: "Dispatched", Driver: "Madeup Firstdriver" }, { unit: "104" }), L({ Driver: "Otto Secondrow" }, { unit: "SECONDROW1" })]);
		return d.rows.length === 1 && d.rows[0].cells.status === "In Transit" && d.rows[0].cells.unit === UTF;
	}),
	// The greeting keeps the substring rule: "Tomas" holds the name part "tom".
	greetingSubstring: (Dm) => safe(() => Dm.greetingOf("Good morning Tomas,", Dm.personTokens(["Tom Madeup"])) === "Hello,"),
	// A city is checked by whole words: "Jacksonville" is kept for a driver named Jack.
	cityWholeWord: (Dm) => safe(() => oneWith(Dm, { fix: fixAt(NOW - MIN, "Jacksonville", "FL") }, {}, { personNames: ["Jack Madeup"] }).cells.location === "Jacksonville, FL"),
	// A unit keeps the substring rule: "TOMMY4" is dropped for a driver named Tom.
	unitSubstring: (Dm) => safe(() => oneWith(Dm, { unit: "TOMMY4" }, {}, { personNames: ["Tom Madeup"] }).cells.unit === UTF),
	// The CHR connection's own values hold the digest like the deny list.
	denyExact: (Dm) => safe(() => {
		const d = buildWith(Dm, [L({}, { unit: "MADEUPCODE1" })], { denyExact: ["MADEUPCODE1"] });
		return d.chr === null && d.flags.held === true && !JSON.stringify(d).toLowerCase().includes("madeupcode1");
	}),
	// The connection's values alone are no deny list: still held as not loaded.
	exactNotADenyList: (Dm) => safe(() => {
		const d = buildWith(Dm, [L()], { denyList: "", denyExact: ["MADEUPCODE1"] });
		return d.chr === null && d.flags.noDenyList === true && d.internal.text === "CHR deny list not loaded; nothing was sent to CHR.";
	}),
	// No deny list holds the digest.
	noDenyListHolds: (Dm) => safe(() => {
		const d = buildWith(Dm, [L()], { denyList: "" });
		return d.chr === null && d.flags.held === true && d.internal.text === "CHR deny list not loaded; nothing was sent to CHR.";
	}),
	// Claimed rows count by their slot_key.
	claimedRows: (Sm) => safe(() => Sm.dueSlot({
		nowMs: at("2026-12-04T13:40:00Z"), claimed: [...Y, { slot_key: K("2026-12-04", "07:30") }],
	}).due === null),
	// An In Transit row carries the Job Status as the dashboard writes it, and so does a Heading to Shipper one.
	jobStatusCarried: (Dm) => safe(() => oneWith(Dm).jobStatus === "In Transit" && oneWith(Dm, {}, { Status: "heading to shipper" }).jobStatus === "Heading to Shipper"),
	// Before In Transit the miles read "After pickup", never loaded miles.
	noLoadedBeforePickup: (Dm) => safe(() => ["Dispatched", "Assigned", "Heading to Shipper", "At Shipper", "Loading"]
		.every((s) => oneWith(Dm, {}, { Status: s }).cells.miles === "After pickup")),
	// A truck whose ELD went quiet 4 h 30 min ago keeps its town (no speed: not known to be stopped).
	parkedKeepsTown: (Dm) => safe(() => oneWith(Dm, { fix: fixAt(NOW - 270 * MIN, "Parkedtown", "LA") }).cells.location === "Parkedtown, LA"),
	// Reported stopped, the same truck also gets the miles left and the drive time from where it stands.
	parkedGivesEta: (Dm) => safe(() => {
		const r = oneWith(Dm, { fix: parkedAt(NOW - 270 * MIN) });
		return r.cells.location === "Parkedtown, LA" && r.cells.eta === "Stopped · 4h 15m drive left" && r.cells.miles === "287";
	}),
	// A truck whose fixes stayed in one place 20 minutes (its newest 2 minutes old, at 0 m/s) gets no clock time counted from now.
	stoppedNoClock: (Dm) => safe(() => {
		const r = oneWith(Dm, { fix: { ...fixAt(NOW - 2 * MIN), speed: 0, stoppedSinceMs: NOW - 22 * MIN } });
		return r.cells.eta === "Stopped · 4h 15m drive left" && r.cells.miles === "287" && !/Today|Tomorrow|AM|PM/.test(r.cells.eta);
	}),
	// 15 minutes in one place is the evidence; 14 is not.
	stillFifteenStopped: (Dm) => safe(() => Dm.truckStopped({ atMs: NOW - MIN, speed: 0, stoppedSinceMs: NOW - 16 * MIN }, NOW) === true
		&& Dm.truckStopped({ atMs: NOW - MIN, speed: 0, stoppedSinceMs: NOW - 15 * MIN }, NOW) === false),
	// One 0 m/s reading 1 minute old, no other evidence (a light): moving, a clock-time ETA.
	freshZeroMoving: (Dm) => safe(() => oneWith(Dm, { fix: { ...fixAt(NOW - MIN), speed: 0, stoppedSinceMs: null, moveUnseen: false } }).cells.eta === "Today, 11:45 AM CST"),
	// A device that only ever sends 0 and moved into its last place: not stopped, even quiet 20 minutes since.
	zeroOnlyNotStopped: (Dm) => safe(() => oneWith(Dm, { fix: { ...fixAt(NOW - 20 * MIN), speed: 0, stoppedSinceMs: null, moveUnseen: true } }).cells.eta === "Today, 11:45 AM CST"),
	// A moving fix past 2 hours: its town shows, but no ETA or miles are measured from it.
	movingOldNoEta: (Dm) => safe(() => {
		const r = oneWith(Dm, { fix: movingAt(NOW - 2 * HOUR - 1) });
		return r.cells.location === "Ames, IA" && r.cells.eta === UTF && r.cells.miles === UTF;
	}),
};

let d;

// ------------------------------------------------------------------ §1
section("§1  which loads");
eq(UTF, "Update to follow", "§1 the fallback text");
eq([...E.STATUS_LIST], ["Dispatched", "Heading to Shipper", "At Shipper", "Loading", "In Transit", "At Receiver", "Delivered"], "§1 (fixture) the seven STATUS_LIST values");
const classes = [...E.STATUS_LIST, "Assigned"].map((s) => {
	const r = build([L({ Status: s })]).rows;
	return [s, r.length ? `${r[0].cells.status}/${r[0].statusClass}` : "left out"];
});
eq(classes, [
	["Dispatched", "Assigned/not_started"], ["Heading to Shipper", "Assigned/pre_pickup"], ["At Shipper", "Assigned/at_pickup"],
	["Loading", "Assigned/at_pickup"], ["In Transit", "In Transit/in_transit"], ["At Receiver", "left out"], ["Delivered", "left out"],
	["Assigned", "Assigned/not_started"],
], "§1 each STATUS_LIST value and Assigned (the driver's accept): Assigned, In Transit, or left out");
eq(["Dispatched", "Assigned", "Heading to Shipper", "At Shipper", "Loading", "In Transit"].map((s) => build([L({ Status: s.toUpperCase() })]).rows[0].jobStatus),
	["Dispatched", "Assigned", "Heading to Shipper", "At Shipper", "Loading", "In Transit"], "§1 each listed row's jobStatus: the Job Status as the dashboard writes it, whatever the cell's case");
eq(D.JOB_STATUSES, ["Dispatched", "Assigned", "Heading to Shipper", "At Shipper", "Loading", "In Transit"], "§1 JOB_STATUSES: the six listed values, fixed words");
for (const s of ["Cancelled", "canceled", "Cancel", "", "   ", "Unassigned", "Completed", "On Hold", "Assigned later"]) {
	eq(build([L({ Status: s })]).rows.length, 0, `§1 status ${JSON.stringify(s)}: left out`);
}
eq(one({ Status: "  in   TRANSIT " }).statusClass, "in_transit", "§1 case and spacing in the status cell do not matter");
eq(one({ Status: "  ASSIGNED " }).statusClass, "not_started", "§1 ...for Assigned too");
ok(KILL.assignedListed(D), "§1 Job Status 'Assigned': listed as Assigned, pickup ETA to follow");
d = build([L({ Status: "Assigned" }), L({ "Load ID": "100000002", Status: "Assigned" })]);
ok(d.chr !== null && d.rows.length === 2 && !d.internal.text.includes("No CHR loads"), "§1 only Assigned loads: listed, and the zero-loads note does not fire");
eq(build([L({ Email: "made-up.agent@example.test" })]).rows.length, 0, "§1 another broker's load: left out");
eq(build([L({ Email: "made-up.agent@notchrobinson.com" })]).rows.length, 0, "§1 a lookalike domain: left out");
eq(build([L({ Email: "" })]).rows.length, 0, "§1 a blank Email cell: left out");
d = build([L({ "Load ID": "12345678" })]);
eq([d.rows.length, d.chr], [0, null], "§1 a chrobinson.com Load ID that is not 9 digits: left out");
ok(d.internal.text.includes("1 chrobinson.com load(s) left out: the Load ID is not 9 digits.") && !d.internal.text.includes("12345678"), "§1 ...counted in the internal copy, never named");
eq(build([L({ "Load ID": "12345678", Status: "Delivered" })]).internal.text.includes("left out"), false, "§1 ...but only while Assigned or In Transit");
d = build([L({ "Load ID": "12345678", _rowIndex: 7 }), L({ "Load ID": "1234567", _rowIndex: 9 }), L()]);
eq([d.rows.length, d.flags.notNine], [1, 2], "§1 two chrobinson.com loads with Load IDs not 9 digits beside a listed one: flagged (notNine)");
ok(d.internal.text.includes("2 chrobinson.com load(s) left out: the Load ID is not 9 digits (Job Tracking row 7, 9).") && !d.internal.text.includes("1234567") && !d.chr.text.includes("left out"),
	"§1 ...the internal copy names their Job Tracking rows, never the Load ID; CHR's copy says nothing");
eq(one({ "Load ID": "#100000001" }).cells.load, "100000001", "§1 a leading '#' is not part of the load number");
eq(build([L({ "Load ID": "100000002", Status: "Dispatched" }), L({ "Load ID": "100000003" }), L({ "Load ID": "100000001" })]).rows.map((r) => r.cells.load),
	["100000001", "100000003", "100000002"], "§1 In Transit rows first, then Assigned, each by load number");
eq(build([L({}, { headers: ["Load ID", "Job Status", "Driver", "Email"] })]).rows.length, 0, "§1 a load's own headers win (its row has no 'Job Status' cell: left out)");
eq(build([L({ Status: "In Transit" }), null, "x", L({ Email: "made-up@example.test" })]).rows.length, 1, "§1 entries that are not loads are skipped");
ok(KILL.dedupe(D), "§1 one load on two rows ('#100000001' and '100000001'), one status: listed once, the first row's unit, the duplicate noted");
d = build([L(), L({}, { unit: "205" }), L({}, { unit: "306" }), L({ "Load ID": "100000002" })]);
eq([d.rows.map((r) => r.cells.load), d.flags.duplicates], [["100000001", "100000002"], 1], "§1 three rows of one load: one row, one duplicate load counted");
ok(d.internal.text.includes("Load 100000001 is on 3 Job Tracking rows; the furthest along is listed.") && !d.chr.text.includes("Job Tracking rows"), "§1 ...the internal copy says how many rows; CHR's copy says nothing");
ok(KILL.dedupeFurthest(D), "§1 a Dispatched row then an In Transit row of one load: the In Transit row is listed, with its unit");
d = build([L({ Status: "Heading to Shipper" }, { unit: "104" }), L({ Status: "Loading" }, { unit: "205" }), L({ Status: "Dispatched" }, { unit: "306" }), L({ Status: "At Shipper" }, { unit: "407" })]);
eq([d.rows.length, d.rows[0].statusClass, d.rows[0].cells.unit, d.rows[0].jobStatus], [1, "at_pickup", "205", "Loading"], "§1 Heading to Shipper, Loading, Dispatched, At Shipper: the first of the furthest along (Loading) is listed, with its own Job Status");
d = build([L({ Status: "Assigned" }, { unit: "104" }), L({ Status: "Dispatched" }, { unit: "205" })]);
eq([d.rows.length, d.rows[0].cells.unit], [1, "104"], "§1 Assigned then Dispatched (both not started): the first is kept");
d = build([L({ Status: "Dispatched", Driver: "Madeup Firstdriver" }, { unit: "104" }), L({ Driver: "Otto Madeup" }, { unit: "FIRSTDRIVER" })]);
eq([d.rows[0].cells.status, d.rows[0].cells.unit], ["In Transit", UTF], "§1 the listed row's unit is checked against every driver on the load's rows");
ok(KILL.listedRowOwnDriver(D), "§1 ...and against the listed (later) row's own driver");
d = build([L({ Status: "Delivered" }, { unit: "205" }), L()]);
eq([d.rows.length, d.rows[0].cells.unit, d.flags.duplicates], [1, "104", 0], "§1 a delivered row of the same load is not listed and is no duplicate");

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
eq(etaAt(D, NOW_SUMMER, 255), "Today, 11:45 AM CDT", "§2 in July the ETA carries CDT");
eq(etaAt(D, at("2026-10-31T17:00:00Z"), 1440), "Tomorrow, 11:00 AM CST", "§2 an ETA past the fall-back change carries that instant's CST (24 h after 12:00 PM CDT)");
eq(etaAt(D, at("2026-03-08T05:30:00Z"), 720), "Tomorrow, 12:30 PM CDT", "§2 23:30 CST Mar 7 + 12 h: Tomorrow (Mar 8 is 23 hours long)");
eq(etaAt(D, at("2026-11-01T05:30:00Z"), 1500), "Tomorrow, 12:30 AM CST", "§2 00:30 CDT Nov 1 + 25 h: Tomorrow (Nov 1 is 25 hours long)");
eq(etaAt(D, at("2026-03-09T04:30:00Z"), 1500), "Mar 10, 12:30 AM CDT", "§2 23:30 CDT Mar 8 + 25 h: the date, Mar 10");
ok(KILL.tomorrowCalendar(D), "§2 (the two DST cases above, as §13 runs them)");

// ------------------------------------------------------------------ §3
section("§3  Assigned");
for (const s of ["Dispatched", "Assigned"]) {
	r = one({ Status: s });
	eq([r.statusClass, r.cells.status, r.cells.eta, r.cells.miles, r.cells.location, r.reasons], ["not_started", "Assigned", "Pickup ETA to follow", "After pickup", "Ames, IA", []],
		`§3 ${s}: not started, no pickup clock time, miles after pickup, the truck's location`);
}
ok(KILL.dispatchedNoClock(D), "§3 Dispatched: 'Pickup ETA to follow'");
r = one({ Status: "Dispatched" }, { legs: { pickup: null, loaded: { minutes: 445, miles: 412 } } });
eq([r.cells.eta, r.reasons], ["Pickup ETA to follow", []], "§3 not started needs no pickup leg");
r = one({ Status: "Assigned" }, { fix: fixAt(NOW - 40 * MIN) });
eq([r.cells.location, r.cells.eta, r.cells.miles, r.reasons], ["Ames, IA", "Pickup ETA to follow", "After pickup", ["Stale ELD data, last seen 40m ago"]], "§3 not started, a fix 40 minutes old: its town shows; the ETA and miles do not depend on it; the internal copy names the age");
r = one({ Status: "Dispatched" }, { legs: { pickup: { minutes: 95, miles: 80 }, loaded: null } });
eq([r.cells.miles, r.reasons], ["After pickup", []], "§3 not started with no loaded leg: miles after pickup all the same (no loaded figure is shown)");
// The same truck on a load in transit and on the next one, queued: the queued pickup is never timed before the delivery.
d = build([L(), L({ "Load ID": "100000002", Status: "Dispatched" })]);
eq(d.chr.text.split("\n").slice(5, 7), [
	"100000001 | 104 | In Transit | Ames, IA | 287 | Today, 11:45 AM CST | ",
	"100000002 | 104 | Assigned | Ames, IA | After pickup | Pickup ETA to follow | ",
], "§3 a load queued behind the truck's current load: no pickup time, no miles yet");
r = one({ Status: "Heading to Shipper" });
eq([r.statusClass, r.cells.status, r.cells.eta, r.cells.miles, r.cells.location], ["pre_pickup", "Assigned", "Pickup ETA Today, 9:05 AM CST; delivery ETA: After pickup", "After pickup", "Ames, IA"],
	"§3 Heading to Shipper: the pickup ETA from the pickup leg, delivery and miles after pickup");
r = one({ Status: "Heading to Shipper" }, { legs: { pickup: { minutes: 95, miles: 80 }, loaded: null } });
eq([r.cells.miles, r.reasons], ["After pickup", []], "§3 Heading to Shipper with no loaded leg: miles after pickup, nothing flagged");
for (const s of ["At Shipper", "Loading"]) {
	r = one({ Status: s });
	eq([r.statusClass, r.cells.status, r.cells.eta, r.cells.miles], ["at_pickup", "Assigned", "7h 25m drive after loading", "After pickup"], `§3 ${s}: the loaded leg's drive time, no clock time, miles after pickup`);
}
eq(one({ Status: "Loading" }, { legs: { loaded: { minutes: 45, miles: 30 } } }).cells.eta, "45m drive after loading", "§3 under an hour: minutes only");
eq(one({ Status: "Loading" }, { legs: { loaded: { minutes: 720, miles: 700 } } }).cells.eta, "12h drive after loading", "§3 whole hours: hours only");
for (const s of ["Dispatched", "Assigned", "Heading to Shipper", "Loading"]) {
	eq(one({ Status: s }, { appointment: "12/04/2026 08:00" }).late, false, `§3 ${s} is never judged against the appointment`);
}

// ------------------------------------------------------------------ §4
section("§4  the fix and the legs (Q3, Q4)");
for (const [label, ms] of [["1 second", 1000], ["6 hours", 6 * 60 * MIN], ["3 days", 3 * 24 * 60 * MIN]]) {
	r = one({}, { fix: fixAt(NOW + ms) });
	eq([r.cells.location, r.cells.eta, r.cells.miles, r.stale, r.ahead, r.reasons], [UTF, UTF, UTF, true, true, ["ELD time ahead of the clock"]],
		`§4 a fix stamped ${label} ahead of the clock: location, ETA and truck-based miles to follow`);
}
ok(KILL.aheadNotFresh(D), "§4 (the 1-second case, as §13 runs it)");
r = one({}, { fix: fixAt(NOW) });
eq([r.cells.location, r.cells.eta, r.stale, r.ahead], ["Ames, IA", "Today, 11:45 AM CST", false, false], "§4 a fix stamped exactly now is fresh");
eq(one({}, { fix: fixAt(NOW - 30 * MIN) }).stale, false, "§4 exactly 30 minutes is still fresh");
r = one({}, { fix: fixAt(NOW - 30 * MIN - 1) });
eq([r.cells.location, r.cells.eta, r.stale, r.reasons], ["Ames, IA", "Today, 11:45 AM CST", true, ["Stale ELD data, last seen 30m ago"]], "§4 30 minutes and 1 ms: stale for the internal copy only; the town and the ETA stay (2 hours)");
r = one({}, { fix: fixAt(NOW - 31 * MIN) });
eq([r.cells.location, r.cells.eta, r.cells.miles, r.stale, r.ahead], ["Ames, IA", "Today, 11:45 AM CST", "287", true, false], "§4 a fix 31 minutes old: location, ETA and miles from where it was");
eq(r.reasons, ["Stale ELD data, last seen 31m ago"], "§4 ...the internal copy says how old");
ok(!/ago/.test(build([L({}, { fix: fixAt(NOW - 31 * MIN) })]).chr.text), "§4 ...CHR's copy says no age");
r = one({}, { fix: fixAt(NOW - 29 * MIN) });
eq([r.cells.location, r.cells.eta, r.stale], ["Ames, IA", "Today, 11:45 AM CST", false], "§4 a fix 29 minutes old is fresh");
eq(one({}, { fix: fixAt(NOW - 125 * MIN) }).reasons, ["Stale ELD data, last seen 2h 5m ago"], "§4 hours and minutes in the age");
r = one({}, { fix: null });
eq([r.cells.location, r.cells.eta, r.cells.miles, r.noFix, r.reasons], [UTF, UTF, UTF, true, ["No ELD position"]], "§4 no fix: to follow, 'No ELD position'");
eq(one({}, { fix: { city: "Ames", state: "IA", atMs: NOW } }).noFix, true, "§4 a fix without coordinates is no fix");
r = one({ Status: "Loading" }, { fix: fixAt(NOW - 40 * MIN) });
eq([r.cells.location, r.cells.eta, r.cells.miles], ["Ames, IA", "7h 25m drive after loading", "After pickup"], "§4 at the shipper with a fix 40 minutes old: its town, the drive after loading, miles after pickup");
r = one({ Status: "Loading" }, { fix: fixAt(NOW - 3 * HOUR) });
eq([r.cells.location, r.cells.eta, r.cells.miles], ["Ames, IA", UTF, "After pickup"], "§4 ...3 hours old with no speed (not reported stopped): its town, no drive time");
r = one({ Status: "Dispatched" }, { fix: fixAt(NOW + 6 * 60 * MIN) });
eq([r.cells.location, r.cells.eta, r.reasons], [UTF, "Pickup ETA to follow", ["ELD time ahead of the clock"]], "§4 not started, a fix ahead of the clock: location to follow");
r = one({}, { legs: { delivery: null } });
eq([r.cells.location, r.cells.eta, r.cells.miles, r.routing, r.reasons], ["Ames, IA", UTF, UTF, true, ["Routing unavailable (delivery leg)"]], "§4 In Transit, fresh fix, no delivery leg: the location shows; ETA and miles to follow, 'Routing unavailable', no straight-line ETA");
r = one({ Status: "Heading to Shipper" }, { legs: { pickup: null, loaded: { minutes: 445, miles: 412 } } });
eq([r.cells.location, r.cells.eta, r.cells.miles, r.reasons], ["Ames, IA", UTF, "After pickup", ["Routing unavailable (pickup leg)"]], "§4 Heading to Shipper, fresh fix, no pickup leg: the location shows, ETA to follow, miles after pickup");
r = one({ Status: "At Shipper" }, { legs: { loaded: null } });
eq([r.cells.location, r.cells.eta, r.cells.miles, r.reasons], ["Ames, IA", UTF, "After pickup", ["Routing unavailable (loaded leg)"]], "§4 at the shipper, fresh fix, no loaded leg: the location shows; one reason");
r = one({}, { legs: { delivery: null }, fix: fixAt(NOW - 31 * MIN) });
eq([r.cells.location, r.cells.eta, r.reasons], ["Ames, IA", UTF, ["Stale ELD data, last seen 31m ago", "Routing unavailable (delivery leg)"]], "§4 a fix 31 minutes old and no leg: the town shows, ETA to follow, both named internally");
r = one({}, { legs: { delivery: null }, fix: null });
eq([r.cells.location, r.cells.eta, r.reasons], [UTF, UTF, ["No ELD position"]], "§4 no fix and no leg: location and ETA to follow");
eq(one({}, { legs: { delivery: { minutes: -5, miles: 10 } } }).routing, true, "§4 a leg with negative minutes is no leg");
eq(one({}, { legs: { delivery: { minutes: "abc", miles: 10 } } }).routing, true, "§4 a leg that is not a number is no leg");
eq(one({}, { legs: null }).routing, true, "§4 no legs at all: routing unavailable");
d = build([L({}, { fix: null }), L({ "Load ID": "100000002" }, { legs: { delivery: null } }), L({ "Load ID": "100000003" }), L({ "Load ID": "100000004" }, { fix: fixAt(NOW + MIN) })]);
eq([d.flags.stale, d.flags.ahead, d.flags.noFix, d.flags.routing, d.flags.late], [1, 1, 1, 1, 0], "§4 the flags count the rows (a fix ahead of the clock counts as stale too)");
ok(d.chr.text.includes("100000001 | 104 | In Transit | Update to follow | Update to follow | Update to follow"), "§4 CHR's copy shows 'Update to follow' (no fix)");
ok(d.chr.text.includes("100000002 | 104 | In Transit | Ames, IA | Update to follow | Update to follow"), "§4 ...and the location with only the ETA to follow (fresh fix, no leg)");
ok(!/No ELD position|Routing unavailable|Stale ELD|ahead of the clock/.test(d.chr.text + d.chr.html), "§4 ...and never the internal reasons");
ok(d.internal.text.includes("- Load 100000001: No ELD position") && d.internal.text.includes("- Load 100000002: Routing unavailable (delivery leg)")
	&& d.internal.text.includes("- Load 100000004: ELD time ahead of the clock"), "§4 the internal copy lists each row and why");

// ------------------------------------------------------------------ §5
section("§5  behind appointment (Q5), multi-stop (Q8)");
d = build([L({}, { appointment: "12/04/2026 10:00" })]);
r = d.rows[0];
eq([r.late, r.cells.notes, d.flags.late, d.flags.ccInternal], [true, "Behind appointment", 1, true], "§5 ETA 11:45 against a 10:00 appointment: late, noted, the internal inbox Cc'd");
ok(/<td style="[^"]*color:#b00020;font-weight:bold;[^"]*">Behind appointment<\/td>/i.test(d.chr.html), "§5 ...the row is red and bold in the HTML");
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
ok(KILL.multiNoVerdict(D), "§5 a multi-stop row behind its appointment cell: no verdict, no Cc, the multi-stop note only");
d = build([L({}, { multiStop: E.multiStopSignal({ history: true }), appointment: "12/04/2026 10:00" })]);
ok(!d.rows[0].late && !d.chr.html.includes("#b00020") && !d.internal.text.includes("Behind appointment"), "§5 ...not red, and not flagged in the internal copy");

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
for (const [label, city, state, why] of [
	["the driver's name as the city", "Testdriver", "IA", "person-shaped check"],
	["a city off the pattern", "Ames 50010", "IA", "city check"],
	["a markup-looking city", "<script>", "IA", "city check"],
	["no city", "", "IA", "no city value"],
	["a city equal to a planted driver name part", "Tom", "TX", "person-shaped check"],
	["a city holding a planted driver name part as a word", "Port Tom", "TX", "person-shaped check"],
	["a city holding it as a word, any case", "Tom's Landing", "TX", "person-shaped check"],
	["a state that is no state", "Ames", "ZZ", "state check"],
	["a state name, not its code", "Ames", "Iowa", "state check"],
	["a driver name in the state", "Ames", "Canary", "state check"],
	["no state", "Ames", "", "no state value"],
]) {
	r = build([L({}, { fix: fixAt(NOW - MIN, city, state) })], { personNames: ["Tom Madeup"] }).rows[0];
	eq([r.cells.location, r.reasons], [UTF, [`Location dropped (${why})`]], `§6 ${label}: the location is dropped`);
}
eq(one({}, { fix: fixAt(NOW - MIN, "Ames", "ia") }).cells.location, "Ames, IA", "§6 a lower-case state code is upper-cased");
eq(one({}, { fix: fixAt(NOW - MIN, "Ames", "IA 50010") }).cells.location, "Ames, IA", "§6 a state with its ZIP: the code only");
eq(one({}, { fix: fixAt(NOW - MIN, "St. Louis", "MO") }).cells.location, "St. Louis, MO", "§6 a city with a period passes");
eq(one().dropped, [], "§6 (check) a clean row drops nothing");
// A city is checked by whole words, so a place named from a name part is kept.
ok(KILL.cityWholeWord(D), "§6 a driver named Jack: the city 'Jacksonville' is kept");
eq(build([L({}, { fix: fixAt(NOW - MIN, "Tomball", "TX") })], { personNames: ["Tom Madeup"] }).rows[0].cells.location, "Tomball, TX", "§6 a driver named Tom: the city 'Tomball' is kept");
eq(build([L({}, { fix: fixAt(NOW - MIN, "JACK", "FL") })], { personNames: ["Jack Madeup"] }).rows[0].cells.location, UTF, "§6 ...the city 'JACK' (any case) is dropped");
ok(KILL.unitSubstring(D), "§6 a unit keeps the substring rule: 'TOMMY4' is dropped for a driver named Tom");
for (const unit of ["Tom", "Tom104", "TOM-7"]) {
	r = build([L({}, { unit })], { personNames: ["Tom Madeup"] }).rows[0];
	eq([r.cells.unit, r.reasons], [UTF, ["Unit dropped (person-shaped check)"]], `§6 a unit equal to or holding a planted name part (${unit}): dropped`);
}
// Accents are folded before the name parts are made and before the check.
eq(D.personTokens(["Canary Núñez", "José Madeup"]), ["canary", "nunez", "jose", "madeup"], "§6 accented names give their plain name parts");
ok(KILL.accentFold(D), "§6 a driver named Núñez: the unit 'NUNEZ1' is dropped");
eq(one({ Driver: "José Madeup" }, { unit: "JOSE7" }).cells.unit, UTF, "§6 the row's own accented Driver cell: the unit 'JOSE7' is dropped");
r = build([L({}, { fix: fixAt(NOW - MIN, "Nunez", "TX") })], { personNames: ["Madeup Núñez"] }).rows[0];
eq([r.cells.location, r.reasons], [UTF, ["Location dropped (person-shaped check)"]], "§6 ...and the city 'Nunez'");
eq(build([L({}, { fix: fixAt(NOW - MIN, "San Nunez", "TX") })], { personNames: ["Madeup Núñez"] }).rows[0].cells.location, UTF, "§6 ...and 'San Nunez' (the name part as a word)");
eq(build([L({}, { fix: fixAt(NOW - MIN, "Nunezville", "TX") })], { personNames: ["Madeup Núñez"] }).rows[0].cells.location, "Nunezville, TX", "§6 ...but not 'Nunezville'");
ok(D.personShaped("NÚÑEZ7", D.personTokens(["Núñez"])), "§6 an accented value matches the folded name part");
// The module's own words are not data, so a name part inside them changes nothing.
r = build([L({}, { legs: { delivery: { minutes: 1365, miles: 1204.2 } }, appointment: "" })], { personNames: ["Tom Madeup"] }).rows[0];
eq([r.cells.eta, r.reasons], ["Tomorrow, 6:15 AM CST", []], "§6 a driver named Tom: the ETA 'Tomorrow, 6:15 AM CST' is shown as built");
r = build([L({ Status: "Assigned" })], { personNames: ["Ned Madeup"] }).rows[0];
eq([r.cells.status, r.reasons], ["Assigned", []], "§6 a driver named Ned: the status 'Assigned' is shown as built");
d = build([L({}, { multiStop: true }), L({ "Load ID": "100000002" }, { appointment: "12/04/2026 10:00" })], { personNames: ["Ina Madeup", "Hin Madeup"] });
eq(d.rows.map((x) => x.cells.notes), ["Multi-stop: ETA to final stop", "Behind appointment"], "§6 notes are the module's own words: never checked against names");
r = build([L({ Status: "Loading" })], { personNames: ["Ive Madeup", "Aft Madeup"] }).rows[0];
eq([r.cells.eta, r.cells.miles], ["7h 25m drive after loading", "After pickup"], "§6 nor are the drive-time and after-pickup labels");
r = build([L({ Status: "Dispatched" })], { personNames: ["Ick Madeup"] }).rows[0];
eq(r.cells.eta, "Pickup ETA to follow", "§6 nor 'Pickup ETA to follow'");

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
				fix: fixAt(NOW - MIN, field === "city" ? v : "Ames", field === "state" ? v : "IA"),
				appointment: `12/04/2026 10:00 ${v}`,
				receiver: { address: `${v}, ${CANARY.street}, Joliet, IL 60431`, lat: 41.52, lng: -88.08 },
				multiStop: true,
			};
			loads.push(L(rowOver, over));
		}
	}
	loads.push(L({ "Load ID": "100000999", Driver: OTHER_DRIVER }, { unit: "Madeup", fix: fixAt(NOW - MIN, "Otherdriver", "IL") }));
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
	d = build([L({}, { unit: DENY }), L({ "Load ID": "100000002" })], { denyList: DENY });
	eq([d.chr, d.flags.held, d.flags.ccInternal, d.flags.noDenyList], [null, true, false, false], "§8 a protected number in a cell: held, nothing for CHR");
	const all = `${d.internal.subject}\n${d.internal.html}\n${d.internal.text}\n${JSON.stringify(d.rows)}`;
	ok(!all.includes(DENY), "§8 the internal copy and the rows never hold the matched text");
	ok(d.internal.subject.startsWith("[HELD] [Internal] LogisX Fleet ETA Update"), "§8 the internal subject says held");
	ok(d.internal.text.includes("was held") && d.internal.text.includes("Rows to check: Load 100000001.") && !d.internal.text.includes("100000002"), "§8 ...and names the row by load number only");
	ok(d.rows.every((x) => !("cells" in x)), "§8 held rows carry no cells");
	d = build([L({}, { appointment: "12/04/2026 10:00" })], { denyList: DENY });
	eq([d.flags.held, d.chr !== null, d.flags.ccInternal], [false, true, true], "§8 (check) a deny list that matches nothing holds nothing");
	// A long message: the redactor reads 4000 characters per call; the match sits past that in every part.
	const many = [];
	for (let i = 0; i < 60; i++) many.push(L({ "Load ID": String(100000200 + i) }));
	many.push(L({ "Load ID": "100000299" }, { unit: DENY }));
	const unheld = build(many);
	ok(unheld.chr && unheld.chr.text.indexOf(DENY) > 4000 && unheld.chr.html.indexOf(DENY) > 4000 && unheld.internal.text.indexOf(DENY) > 4000,
		"§8 (check) 61 rows put the value past 4000 characters of the text, the HTML and the internal copy");
	ok(KILL.holdPast4000(D), "§8 a match past 4000 characters still holds");
	const R = E.createRedactor({ denyList: DENY });
	ok(D.hitsAnywhere(R, `${"x".repeat(3995)}${DENY}${"y".repeat(5000)}`), "§8 hitsAnywhere(): a match across the 4000 edge is found");
	ok(KILL.windowOverlap(D), "§8 hitsAnywhere(): a match across index 3000 (the first window's end) is found");
	ok(!D.hitsAnywhere(R, "x".repeat(10000)), "§8 hitsAnywhere(): no match, no hit");
	ok(!D.hitsAnywhere(R, ""), "§8 hitsAnywhere(): empty text");
	// A Load ID holding the protected number is withheld before any row is built.
	d = build([L({ "Load ID": "170001112" }), L({ "Load ID": "100000002" })], { denyList: DENY });
	eq([d.rows.length, d.flags.withheld, d.flags.held], [1, 1, false], "§8 a Load ID holding a protected number: left out, counted, the rest goes");
	ok(d.internal.text.includes("1 CHR load(s) left out: the Load ID holds a protected number.") && !`${d.internal.html}${d.chr.html}`.includes("170001112"), "§8 ...the internal copy counts it, never names it");
	d = build([L({ "Load ID": "170001112", Email: "made-up@example.test" })], { denyList: DENY });
	eq(d.flags.withheld, 0, "§8 another broker's load holding it is not counted as CHR's");
	// No deny list: nothing can be checked, so nothing goes (fail closed).
	ok(KILL.noDenyListHolds(D), "§8 an empty deny list: held, nothing for CHR, the internal note says why");
	for (const [label, list] of [["unset", undefined], ["blank", "   "], ["only values too short to read", "123, 45"]]) {
		d = build([L()], { denyList: list });
		eq([d.chr, d.flags.held, d.flags.noDenyList, d.internal.text], [null, true, true, "CHR deny list not loaded; nothing was sent to CHR."], `§8 a deny list ${label}: held`);
	}
	d = build([L()], { denyList: "" });
	ok(d.internal.subject.startsWith("[HELD] [Internal] ") && d.rows.every((x) => !("cells" in x)) && !d.internal.html.includes("100000001"), "§8 ...under a held subject, with no row data in the note or the rows");
	// The CHR connection's own values (carrier code, client id) are matched as exact text.
	ok(KILL.denyExact(D), "§8 a cell holding the connection's own value: held, the value nowhere in the result");
	ok(KILL.exactNotADenyList(D), "§8 the connection's values with no deny list: still held as not loaded");
	eq(build([L()], { denyExact: ["MADEUPCODE1", "", null, "short"] }).flags.held, false, "§8 a connection value nowhere in the message (and blank or short ones): nothing held");
	d = build([], { denyList: "" });
	eq([d.chr, d.flags.held, d.internal.text], [null, true, "CHR deny list not loaded; nothing was sent to CHR."], "§8 ...also with zero loads");
}

// ------------------------------------------------------------------ §9
section("§9  zero loads, subject, greeting, escaping");
d = build([]);
eq([d.chr, d.flags], [null, { late: 0, stale: 0, ahead: 0, noFix: 0, routing: 0, dropped: 0, withheld: 0, notNine: 0, duplicates: 0, held: false, noDenyList: false, ccInternal: false }], "§9 zero loads: nothing for CHR (Q6)");
eq(d.internal.text, "No CHR loads Assigned or In Transit at 7:30 AM CST; nothing was sent to CHR.", "§9 ...the internal one-line note");
eq(d.internal.subject, "[Internal] LogisX Fleet ETA Update – C.H. Robinson Loads | Dec 4, 2026 – 7:30 AM CST", "§9 ...under the internal subject");
d = build([L({ Status: "Delivered" })], { nowMs: at("2026-07-15T19:30:00Z"), slotMs: at("2026-07-15T19:30:00Z") });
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
ok(KILL.greetingSubstring(D), "§9 greetingOf(): a name part inside a word of the greeting is refused too (the substring rule)");
eq(D.escapeHtml(`<script>alert("x") & 'y'</script>`), "&lt;script&gt;alert(&quot;x&quot;) &amp; &#39;y&#39;&lt;/script&gt;", "§9 escapeHtml()");
const hostile = { late: false, cells: { load: "<SCRIPT>alert(1)</SCRIPT>", unit: "A&B", status: "\"q\"", location: "<img src=x>", miles: "<Script>", eta: "'e'", notes: "</td></tr></table>" } };
const rendered = D.renderCopy({ subject: "s", greeting: "<b>Hi</b>", slotMs: NOW, rows: [hostile] });
ok(!/<script|<img|<\/td><\/tr><\/table><\/td>|<b>hi/i.test(rendered.html) && rendered.html.includes("&lt;SCRIPT&gt;alert(1)&lt;/SCRIPT&gt;") && rendered.html.includes("A&amp;B"), "§9 every cell and the greeting are escaped in the HTML, in any case");
ok(rendered.text.includes("<SCRIPT>alert(1)</SCRIPT>"), "§9 the plain-text copy keeps the text as text");
ok(!/<script/i.test(build([L({}, { fix: fixAt(NOW - MIN, "<script>", "IA") })]).chr.html), "§9 a markup city never reaches the message");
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
eq(due("2026-12-04T13:30:00Z", Y), { due: K("2026-12-04", "07:30"), missed: [] }, "§10 at the slot itself: due");
eq(due("2026-12-04T13:29:59Z", Y), { due: null, missed: [] }, "§10 a second before: nothing due");
eq(due("2026-12-04T14:14:00Z", Y), { due: K("2026-12-04", "07:30"), missed: [] }, "§10 44 minutes after: still due (caught up)");
eq(due("2026-12-04T14:15:00Z", Y), { due: K("2026-12-04", "07:30"), missed: [] }, "§10 exactly 45 minutes after: still due");
eq(due("2026-12-04T14:16:00Z", Y), { due: null, missed: [K("2026-12-04", "07:30")] }, "§10 46 minutes after: not due, missed (never a late send)");
eq(due("2026-12-04T14:16:00Z", [...Y, K("2026-12-04", "07:30")]), { due: null, missed: [] }, "§10 a claimed slot is neither due nor missed");
eq(due("2026-12-04T13:40:00Z", [...Y, K("2026-12-04", "07:30")]), { due: null, missed: [] }, "§10 a claimed slot is not returned again inside its window");
eq(due("2026-12-04T13:40:00Z", new Set([...Y, K("2026-12-04", "07:30")])), { due: null, missed: [] }, "§10 ...claimed keys as a Set");
ok(KILL.claimedRows(S),"§10 ...claimed as rows with slot_key (as a table read returns them)");
eq(due("2026-12-04T13:40:00Z", new Set([{ slot_key: K("2026-12-04", "07:30") }, { slot_key: Y[0] }, { slot_key: Y[1] }])), { due: null, missed: [] }, "§10 ...rows in a Set too");
eq(due("2026-12-04T13:40:00Z", [...Y, 123, null, undefined, {}, { slot_key: 5 }, [K("2026-12-04", "07:30")], { key: K("2026-12-04", "07:30") }]), { due: K("2026-12-04", "07:30"), missed: [] }, "§10 entries that are not keys or slot_key rows are ignored: they claim nothing");
eq(due("2026-12-04T13:40:00Z", K("2026-12-04", "07:30")), { due: K("2026-12-04", "07:30"), missed: Y }, "§10 a bare string is not a list of keys: it claims nothing");
eq(due("2026-12-04T13:40:00Z", []), { due: K("2026-12-04", "07:30"), missed: Y }, "§10 a restart after a day down: today's slot due, yesterday's two missed");
eq(due("2026-12-04T20:45:00Z", Y), { due: K("2026-12-04", "14:30"), missed: [K("2026-12-04", "07:30")] }, "§10 the afternoon slot due; the unclaimed morning one missed");
eq(due("2026-12-04T13:40:00Z", Y.concat("garbage")), { due: K("2026-12-04", "07:30"), missed: [] }, "§10 unknown keys change nothing");
eq(due("2026-12-05T06:05:00Z", []), { due: null, missed: [K("2026-12-04", "07:30"), K("2026-12-04", "14:30")] }, "§10 00:05 CST (06:05 UTC): yesterday is Dec 4 on the Central clock; both its slots missed, nothing due");
eq(due("2026-12-05T06:05:00Z", [K("2026-12-04", "07:30"), K("2026-12-04", "14:30")]), { due: null, missed: [] }, "§10 ...and nothing once both are recorded");
eq(due("2026-12-05T05:55:00Z", Y).missed, [K("2026-12-04", "07:30"), K("2026-12-04", "14:30")], "§10 23:55 CST, the UTC date already Dec 5: still Dec 4's slots");
eq(due("2026-12-06T13:00:00Z", []), { due: null, missed: [K("2026-12-05", "07:30"), K("2026-12-05", "14:30")] }, "§10 only today's and yesterday's slots are ever missed");
eq(due("2026-03-08T12:40:00Z", [K("2026-03-07", "07:30"), K("2026-03-07", "14:30")]), { due: K("2026-03-08", "07:30"), missed: [] }, "§10 2026-03-08 07:40 CDT: the morning slot due");
eq(due("2026-03-08T13:30:00Z", [K("2026-03-07", "07:30"), K("2026-03-07", "14:30")]), { due: null, missed: [K("2026-03-08", "07:30")] }, "§10 2026-03-08 08:30 CDT (07:30 by the other offset): missed, not due");
eq(due("2026-03-08T06:30:00Z", []).missed, [K("2026-03-07", "07:30"), K("2026-03-07", "14:30")], "§10 00:30 CST on 2026-03-08: yesterday is Mar 7");
eq(due("2026-03-09T05:30:00Z", []).missed, [K("2026-03-08", "07:30"), K("2026-03-08", "14:30")], "§10 00:30 CDT on 2026-03-09 (24 h earlier is still Mar 7): yesterday is Mar 8");
eq(due("2026-11-01T12:40:00Z", [K("2026-10-31", "07:30"), K("2026-10-31", "14:30")]), { due: null, missed: [] }, "§10 2026-11-01 06:40 CST (07:40 by the other offset): not yet due");
eq(due("2026-11-01T13:40:00Z", [K("2026-10-31", "07:30"), K("2026-10-31", "14:30")]), { due: K("2026-11-01", "07:30"), missed: [] }, "§10 2026-11-01 07:40 CST: due");
eq(due("2026-11-01T05:30:00Z", []).missed, [K("2026-10-31", "07:30"), K("2026-10-31", "14:30")], "§10 00:30 CDT on 2026-11-01: yesterday is Oct 31");
eq(due("2026-11-02T05:30:00Z", []).missed, [K("2026-10-31", "07:30"), K("2026-10-31", "14:30"), K("2026-11-01", "07:30"), K("2026-11-01", "14:30")], "§10 23:30 CST on 2026-11-01 (24 h earlier is still Nov 1): yesterday is Oct 31");
ok(KILL.yesterdayCalendar(S), "§10 (the two DST cases above, as §13 runs them)");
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
const D_SRC = fs.readFileSync(D_FILE, "utf8");
const S_SRC = fs.readFileSync(S_FILE, "utf8");
for (const [file, src, allowed] of [
	[D_FILE, D_SRC, ["./broker-contact", "./chr-events", "./eld-position", "./eta-digest-schedule", "./eta-on-time", "./kpi-schedule", "./stop-zone", "./voice-note-gate"]],
	[S_FILE, S_SRC, ["./app-time", "./kpi-schedule"]],
]) {
	const name = path.basename(file);
	const requires = [...src.matchAll(/require\(\s*["']([^"']{1,80})["']\s*\)/g)].map((m) => m[1]).sort();
	eq(requires, allowed, `§12 ${name} requires only the lib modules it reuses`);
	ok(!/\bfs\.|\bprocess\b|\bfetch\(|Date\.now\(\)|new Date\(\)|\.prepare\(|\benv\b/.test(src), `§12 ${name}: no files, environment, network, clock or database`);
	ok(!/"America\/|'America\//.test(src), `§12 ${name}: names no zone literal (CENTRAL_ZONE comes from lib/app-time.js)`);
	ok(!/sendEmail|appendGmailDraft|nodemailer|imap|n8n|webhook|smtp/i.test(src), `§12 ${name}: builds text only, sends nothing`);
}
ok(Object.isFrozen(D.COLUMNS) && Object.isFrozen(S.SLOT_TIMES), "§12 the lists are frozen");

// ------------------------------------------------------------------ §13
section("§13 MUTANTS");
{
	// A module compiled from (mutated) source in memory, resolving its requires
	// from lib/ as the real one does. Nothing is written.
	const loadFrom = (file, src) => {
		const m = new Module(file, module);
		m.filename = file;
		m.paths = Module._nodeModulePaths(path.dirname(file));
		m._compile(src, file);
		return m.exports;
	};
	const MUTANTS = [
		["the hold check reads only the first 4000 characters of each part", D_FILE, "if (copies.some((c) => [c.subject, c.html, c.text].some((t) => hitsAnywhere(red, t)))) {", "if (copies.some((c) => [c.subject, c.html, c.text].some((t) => red.hits(t)))) {", "holdPast4000"],
		["hitsAnywhere() windows without overlap", D_FILE, "const HIT_STEP = 2000;", "const HIT_STEP = 3000;", "windowOverlap"],
		["'Tomorrow' as now + 24 h instead of the next calendar day", D_FILE, "if (day === addDays(today, 1)) return", "if (day === S.centralDay(nowMs + 86400000)) return", "tomorrowCalendar"],
		["'yesterday' as now - 24 h instead of the previous calendar day", S_FILE, "const passed = [...slotsOn(addDays(today, -1)), ...slotsOn(today)].filter((s) => s.ms <= nowMs);", "const passed = [...slotsOn(dayInZone(new Date(nowMs - 86400000), ZONE)), ...slotsOn(today)].filter((s) => s.ms <= nowMs);", "yesterdayCalendar"],
		["a fix ahead of the clock allowed an ETA", D_FILE, "if (!Number.isFinite(ageMs) || ageMs < 0) return false;\n\tif (eldPosition.fixAllowsEta(ageMs)) return true;", "if (!Number.isFinite(ageMs)) return false;\n\tif (eldPosition.fixAllowsEta(ageMs)) return true;", "aheadNotFresh"],
		["Dispatched given a live pickup clock time", D_FILE, "\tdispatched: \"not_started\",", "\tdispatched: \"pre_pickup\",", "dispatchedNoClock"],
		["Job Status 'Assigned' left out", D_FILE, "\tassigned: \"not_started\",\n", "", "assignedListed"],
		["accents not folded", D_FILE, "return String(s == null ? \"\" : s).normalize(\"NFD\").replace(/\\p{M}/gu, \"\");", "return String(s == null ? \"\" : s);", "accentFold"],
		["a multi-stop row judged against the appointment cell", D_FILE, "if (cls === \"in_transit\" && verdictMs !== null && !multi) {", "if (cls === \"in_transit\" && verdictMs !== null) {", "multiNoVerdict"],
		["a load's later row of one status replacing the first", D_FILE, "const prev = picked.get(loadNumber);", "const prev = picked.get(`${loadNumber}?`);", "dedupe"],
		["the first row listed whatever its status", D_FILE, "if (CLASS_RANK[cls] > CLASS_RANK[prev.cls]) Object.assign(prev, { cls, status: key, load });", "", "dedupeFurthest"],
		["the listed row's own driver left out of the tokens", D_FILE, "prev.drivers.push(proj.driverName);", "", "listedRowOwnDriver"],
		["the greeting checked by whole words", D_FILE, "return g && GREETING_RE.test(g) && !personShaped(g, tokens) ? g : DEFAULT_GREETING;", "return g && GREETING_RE.test(g) && !personShaped(g, tokens, { wholeWord: true }) ? g : DEFAULT_GREETING;", "greetingSubstring"],
		["a city checked by substring", D_FILE, "(v) => CITY_RE.test(v), \"city\", { wholeWord: true });", "(v) => CITY_RE.test(v), \"city\");", "cityWholeWord"],
		["a unit checked by whole words", D_FILE, "function personShaped(v, tokens, { wholeWord = false } = {}) {", "function personShaped(v, tokens, { wholeWord = true } = {}) {", "unitSubstring"],
		["the connection's values not matched", D_FILE, "exact: Array.isArray(denyExact) ? denyExact : []", "exact: []", "denyExact"],
		["the connection's values counted as a deny list", D_FILE, "noDenyList: E.createRedactor({ denyList }).count === 0,", "noDenyList: red.count === 0,", "exactNotADenyList"],
		["no deny list: nothing held", D_FILE, "if (flags.noDenyList) {", "if (false) {", "noDenyListHolds"],
		["claimed rows not read by their slot_key", S_FILE, "else if (c && typeof c === \"object\" && typeof c.slot_key === \"string\") out.add(c.slot_key);", "", "claimedRows"],
		["the row's Job Status not carried (the class's label instead)", D_FILE, "jobStatus: Object.prototype.hasOwnProperty.call(JOB_STATUS_LABEL, status) ? JOB_STATUS_LABEL[status] : STATUS_LABEL[cls],", "jobStatus: STATUS_LABEL[cls],", "jobStatusCarried"],
		["loaded miles shown before pickup", D_FILE, "if (cls !== \"in_transit\") {\n\t\tmiles = AFTER_PICKUP;", "if (cls !== \"in_transit\") {\n\t\tmiles = loaded ? `${milesText(loaded.miles)} (loaded)` : UPDATE_TO_FOLLOW;", "noLoadedBeforePickup"],
		["the town only from a fresh fix (30 minutes)", D_FILE, "const location = placed ? accept(", "const location = fresh ? accept(", "parkedKeepsTown"],
		["an ETA from a stopped truck's fix only within 2 hours", D_FILE, "return eldPosition.lastKnownPlaceShows(ageMs) && truckStopped(fix, Number(fix && fix.atMs) + ageMs);", "return false;", "parkedGivesEta"],
		["an ETA from any fix whose town shows", D_FILE, "return eldPosition.lastKnownPlaceShows(ageMs) && truckStopped(fix, Number(fix && fix.atMs) + ageMs);", "return eldPosition.lastKnownPlaceShows(ageMs);", "movingOldNoEta"],
		["a stopped truck given a clock-time ETA counted from now", D_FILE, "const stopped = hasFix && truckStopped(fix, nowMs);", "const stopped = false;", "stoppedNoClock"],
		["15 minutes in one place not read as a stop", D_FILE, "if (Number.isFinite(since) && atMs - since >= STOPPED_EVIDENCE_MS) return true;", "", "stillFifteenStopped"],
		["one stopped speed reading counted as a stop", D_FILE, "return ageMs > STOPPED_EVIDENCE_MS && fix.moveUnseen !== true;", "return true;", "freshZeroMoving"],
		["a move with no speed to show it ignored", D_FILE, "return ageMs > STOPPED_EVIDENCE_MS && fix.moveUnseen !== true;", "return ageMs > STOPPED_EVIDENCE_MS;", "zeroOnlyNotStopped"],
	];
	for (const [name, file, from, to, kill] of MUTANTS) {
		const src = file === D_FILE ? D_SRC : S_SRC;
		if (!src.includes(from)) { failures.push(`§13 mutant anchor not found (${name}): ${from}`); continue; }
		let mutant = null;
		try { mutant = loadFrom(file, src.replace(from, to)); } catch (e) { failures.push(`§13 mutant did not compile (${name}): ${e.message}`); continue; }
		ok(!KILL[kill](mutant), `§13 MUTANT ${name}: caught by ${kill}`);
	}
	ok(Object.values(KILL).length === MUTANTS.length && MUTANTS.every((m) => KILL[m[4]]), "§13 every guarding case has its mutant");
}

// ------------------------------------------------------------------ §14
section("§14 three cases from the owner's review of the customer link");
{
	// 1. A load In Transit was read as "the truck is at the receiver": the row carries its Job Status.
	ok(KILL.jobStatusCarried(D), "§14 1. an In Transit row carries jobStatus \"In Transit\"; a Heading to Shipper row \"Heading to Shipper\"");
	r = one({ Status: "At Shipper" });
	eq([r.cells.status, r.jobStatus], ["Assigned", "At Shipper"], "§14 1. ...the email's Status cell keeps its two groups; jobStatus names the step");
	// 2. "(loaded)" miles on rows still before pickup.
	ok(KILL.noLoadedBeforePickup(D), "§14 2. Dispatched, Assigned, Heading to Shipper, At Shipper, Loading: miles \"After pickup\"");
	d = build(["Dispatched", "Assigned", "Heading to Shipper", "At Shipper", "Loading", "In Transit"].map((s, i) => L({ "Load ID": String(100000301 + i), Status: s })));
	ok(Boolean(d.chr) && !/\(loaded\)/.test(d.chr.text + d.chr.html + d.internal.text), "§14 2. ...no \"(loaded)\" anywhere in either copy");
	eq((d.rows.find((x) => x.statusClass === "in_transit") || { cells: {} }).cells.miles, "287", "§14 2. ...In Transit counts the miles from the truck to the receiver");
	// 3. A truck parked for hours was read as stale: its town stays, and reported stopped, its ETA too.
	ok(KILL.parkedKeepsTown(D), "§14 3. a fix 4 h 30 min old: the town shows");
	ok(KILL.parkedGivesEta(D), "§14 3. ...reported stopped: the miles left and \"Stopped · 4h 15m drive left\" from where it stands");
	r = one({}, { fix: parkedAt(NOW - 270 * MIN) });
	eq([r.stale, r.reasons], [true, ["Stale ELD data, last seen 4h 30m ago"]], "§14 3. ...the internal copy still says how long the ELD has been quiet");
	d = build([L({}, { fix: parkedAt(NOW - 270 * MIN) })]);
	ok(d.chr.text.includes("100000001 | 104 | In Transit | Parkedtown, LA | 287 | Stopped · 4h 15m drive left | ") && !/ago|stale/i.test(d.chr.text + d.chr.html),
		"§14 3. ...CHR's copy: the town, the miles and the drive left; no clock time, no age, no word of staleness");
	// 4. A parked truck shown with a clock-time ETA as if it were driving.
	// "Stopped" needs evidence, never one speed reading: 15 minutes in one place, or a quiet feed after a stopped fix.
	ok(KILL.stoppedNoClock(D), "§14 4. fixes in one place 20 minutes (the newest 2 minutes old, 0 m/s): \"Stopped\" and the drive left, never a clock time");
	ok(KILL.stillFifteenStopped(D), "§14 4. ...15 minutes in one place up to the newest fix is a stop; 14 is not");
	ok(KILL.freshZeroMoving(D), "§14 4. a fresh 0 m/s fix while moving (a light, no stop evidence): a clock-time ETA, not \"Stopped\"");
	ok(KILL.zeroOnlyNotStopped(D), "§14 4. a device that only ever sends 0 and moved into its last place: not \"Stopped\", even quiet 20 minutes since");
	r = one({}, { fix: { ...fixAt(NOW - 16 * MIN), speed: 0 } });
	eq(r.cells.eta, "Stopped · 4h 15m drive left", "§14 4. quiet 16 minutes after a stopped fix (no move unseen): \"Stopped\"");
	r = one({}, { fix: { ...fixAt(NOW - 15 * MIN), speed: 0 } });
	eq(r.cells.eta, "Today, 11:45 AM CST", "§14 4. ...quiet exactly 15 minutes: still moving, a clock-time ETA");
	r = one({}, { fix: { ...fixAt(NOW - 20 * MIN), speed: 20, stoppedSinceMs: NOW - 60 * MIN } });
	eq(r.cells.eta, "Today, 11:45 AM CST", "§14 4. a newest fix that reports moving: never \"Stopped\", whatever came before");
	eq(D.STOPPED_EVIDENCE_MS, 15 * MIN, "§14 4. the evidence window: 15 minutes, the click panel's movement window");
	r = one({}, { fix: parkedAt(NOW - 270 * MIN), appointment: "12/04/2026 10:00" });
	eq([r.late, r.cells.notes], [true, "Behind appointment"], "§14 4. ...stopped, its drive alone past the appointment: still shown late (it can't make it even leaving now)");
	d = build([L({}, { fix: parkedAt(NOW - 270 * MIN), appointment: "12/04/2026 14:00", page: {} })]);
	eq([d.rows[0].late, d.rows[0].cells.notes, d.rows[0].page && d.rows[0].page.onTime], [false, "", null], "§14 4. ...stopped with time to spare: never claimed on time (no verdict)");
	r = one({}, { fix: { ...fixAt(NOW - 5 * MIN), speed: 20 } });
	eq(r.cells.eta, "Today, 11:45 AM CST", "§14 4. ...moving: the clock-time ETA, as before");
	r = one({ Status: "Loading" }, { fix: parkedAt(NOW - 60 * MIN) });
	eq(r.cells.eta, "7h 25m drive after loading", "§14 4. ...at the shipper, stopped: the drive after loading, as before (no clock time there either)");
	ok(KILL.movingOldNoEta(D), "§14 3. a moving fix 2 h and 1 ms old: the town, but no ETA or miles measured from it");
	r = one({}, { fix: movingAt(NOW - 2 * HOUR) });
	eq([r.cells.location, r.cells.eta], ["Ames, IA", "Today, 11:45 AM CST"], "§14 3. ...exactly 2 hours: the ETA still shows");
	r = one({}, { fix: fixAt(NOW - 4 * HOUR) });
	eq([r.cells.location, r.cells.eta, r.cells.miles], ["Ames, IA", UTF, UTF], "§14 3. a fix 4 hours old with no readable speed: the town only (not known to be stopped)");
	r = one({}, { fix: parkedAt(NOW - 72 * HOUR) });
	eq([r.cells.location, r.cells.eta], ["Parkedtown, LA", "Stopped · 4h 15m drive left"], "§14 3. stopped, exactly 72 hours: the town and the drive left");
	r = one({}, { fix: parkedAt(NOW - 72 * HOUR - 1) });
	eq([r.cells.location, r.cells.eta, r.cells.miles, r.position], [UTF, UTF, UTF, null], "§14 3. 72 hours and 1 ms: no town, no ETA");
	r = one({ Status: "Heading to Shipper" }, { fix: parkedAt(NOW - 5 * HOUR) });
	eq([r.cells.location, r.cells.eta], ["Parkedtown, LA", "Stopped · 1h 35m drive to pickup; delivery ETA: After pickup"], "§14 3. Heading to Shipper, parked 5 hours: stopped, the drive to pickup from where it stands");
	// The Job Status read from the column the dashboard's Active Loads shows ("Job Status"), each value as the app writes it.
	const JS_HEADERS = ["Load ID", "Job Status", "Driver", "Email", "Pickup Address", "Drop-off Address", "Drop-off Appointment"];
	const written = ["Dispatched", "Assigned", "Heading to Shipper", "At Shipper", "Loading", "In Transit"];
	eq(written.map((s, i) => {
		const row = { "Load ID": String(100000401 + i), "Job Status": s, Driver: CANARY.name, Email: "made-up.agent@chrobinson.com", "Pickup Address": "1 Test Rd, Ames, IA 50010", "Drop-off Address": "2 Sample Ave, Joliet, IL 60431" };
		const out = D.buildDigest({ nowMs: NOW, headers: JS_HEADERS, denyList: TEST_DENY, loads: [{ ...L(), row }] });
		return out.rows[0] ? out.rows[0].jobStatus : "left out";
	}), written, "§14 1. a sheet whose column is \"Job Status\": jobStatus is that cell's value, one case per value, exactly as the dashboard shows it");
	const stopped = (speed) => safe(() => D.fixReportsStopped({ speed }));
	const MOVING = require(path.join(ROOT, "lib", "voice-note-gate.js")).MOVING_MPS;
	eq([0, MOVING, MOVING + 0.01, -1, "", null, "0"].map(stopped), [true, true, false, false, false, false, true],
		"§14 3. fixReportsStopped(): a readable speed at or below dispatch's 5 mph; none, blank or negative is not stopped");
	const P = require(path.join(ROOT, "lib", "eld-position.js"));
	eq([P.LAST_KNOWN_PLACE_MAX_FIX_AGE_MS, ...[0, 72 * HOUR, 72 * HOUR + 1, -1, null].map((a) => safe(() => P.lastKnownPlaceShows(a)))],
		[72 * HOUR, true, true, false, false, false], "§14 3. lib/eld-position.js lastKnownPlaceShows(): 0 to 72 hours, never ahead or unknown");
	const IDLE_FILE = path.join(ROOT, "lib", "fleet-track-idle.js");
	eq(fs.existsSync(IDLE_FILE) ? require(IDLE_FILE).MAX_FIX_AGE_MS : null, 72 * HOUR, "§14 3. ...the same 72 hours the trucks-without-a-load table reads");
	eq([{ atMs: NOW - 3 * HOUR, speed: 0 }, { atMs: NOW - 3 * HOUR, speed: 20 }, { atMs: NOW + 1, speed: 0 }, null, { speed: 0 }].map((f) => safe(() => D.fixGivesEta(f, NOW))),
		[true, false, false, false, false], "§14 3. fixGivesEta(): stopped 3 hours yes, moving 3 hours no; ahead, none or no time: no");
}

console.log(`\n${"=".repeat(64)}`);
if (failures.length) {
	console.log(`FAILURES (${failures.length}):`);
	failures.forEach((f) => console.log(`  ✗ ${f}`));
	console.log(`\n${pass} passed, ${failures.length} failed`);
	process.exit(1);
}
console.log(`✓ ${pass} assertions passed`);
