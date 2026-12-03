"use strict";
// WHEN THE CHR ETA DIGEST RUNS: 07:30 and 14:30 every day on the Central clock
// (CENTRAL_ZONE in lib/app-time.js), the clock C.H. Robinson's loads are
// planned on, whatever the business zone or the server's own zone.
//
// Each slot is a wall clock turned into an instant by wallClockToMs(), never a
// server-local Date (production runs in UTC). Days are stepped as calendar
// dates (lib/kpi-schedule.js addDays()), never as 24 hours of an instant: the
// days the clocks change are 23 or 25 hours long.
//
// Catch-up: a slot is run only within 45 minutes after its time. A slot that
// has passed by more than that, unclaimed, is reported as missed (today's and
// yesterday's only) and is never mailed late.
//
// Pure: no I/O, no clock; `nowMs` is always an argument.

const { dayInZone, wallClockToMs, CENTRAL_ZONE } = require("./app-time");
const { addDays } = require("./kpi-schedule");

const ZONE = CENTRAL_ZONE;
const SLOT_TIMES = Object.freeze([Object.freeze({ hour: 7, minute: 30 }), Object.freeze({ hour: 14, minute: 30 })]);
const CATCH_UP_MS = 45 * 60 * 1000;

const pad2 = (n) => String(n).padStart(2, "0");

function slotOn(day, t) {
	const [y, m, d] = day.split("-").map(Number);
	const time = `${pad2(t.hour)}:${pad2(t.minute)}`;
	return Object.freeze({ key: `${day}T${time} ${ZONE}`, day, time, ms: wallClockToMs(ZONE, y, m, d, t.hour, t.minute, 0) });
}

// The day's two slots, earliest first: { key, day, time, ms }.
function slotsOn(day) {
	return SLOT_TIMES.map((t) => slotOn(day, t));
}

// The claimed keys: strings, or rows carrying a string slot_key. Anything else
// is ignored rather than turned into text that could match nothing.
function keySet(claimed) {
	const out = new Set();
	if (!claimed || typeof claimed === "string" || typeof claimed[Symbol.iterator] !== "function") return out;
	for (const c of claimed) {
		if (typeof c === "string") out.add(c);
		else if (c && typeof c === "object" && typeof c.slot_key === "string") out.add(c.slot_key);
	}
	return out;
}

// The slot to run now, and the slots to record as missed.
//   due: the most recent slot at or before nowMs, at most CATCH_UP_MS after it
//        and not in `claimed` (the keys already claimed or recorded, as strings
//        or as rows with slot_key); else null.
//   missed: yesterday's and today's slots passed by more than CATCH_UP_MS and
//        not in `claimed`, earliest first.
function dueSlot({ nowMs, claimed } = {}) {
	if (!Number.isFinite(nowMs)) throw new TypeError("dueSlot: nowMs must be epoch milliseconds");
	const taken = keySet(claimed);
	const today = dayInZone(new Date(nowMs), ZONE);
	const passed = [...slotsOn(addDays(today, -1)), ...slotsOn(today)].filter((s) => s.ms <= nowMs);
	const latest = passed.length ? passed[passed.length - 1] : null;
	const due = latest && nowMs - latest.ms <= CATCH_UP_MS && !taken.has(latest.key) ? latest : null;
	const missed = passed.filter((s) => nowMs - s.ms > CATCH_UP_MS && !taken.has(s.key));
	return { due, missed };
}

// Built from parts: the runtime may put a narrow no-break space before AM/PM.
const CLOCK_FORMAT = new Intl.DateTimeFormat("en-US", { timeZone: ZONE, hour: "numeric", minute: "2-digit", hour12: true, timeZoneName: "short" });
const DATE_FORMAT = new Intl.DateTimeFormat("en-US", { timeZone: ZONE, month: "short", day: "numeric", year: "numeric" });

function partsOf(format, ms) {
	const p = {};
	for (const x of format.formatToParts(new Date(ms))) p[x.type] = x.value;
	return p;
}

// An instant on the Central clock with that instant's own abbreviation:
// "7:30 AM CST", "2:30 PM CDT".
function clockLabel(ms) {
	const p = partsOf(CLOCK_FORMAT, ms);
	return `${p.hour}:${p.minute} ${String(p.dayPeriod || "").toUpperCase()} ${p.timeZoneName}`;
}

// The slot's label for the subject and the zero-loads note. Takes a slot or
// its instant.
function slotLabel(slot) {
	return clockLabel(slot && typeof slot === "object" ? slot.ms : slot);
}

// "Dec 4, 2026": the instant's date on the Central clock.
function dateLabel(ms) {
	const p = partsOf(DATE_FORMAT, ms);
	return `${p.month} ${p.day}, ${p.year}`;
}

// The instant's calendar day on the Central clock, "YYYY-MM-DD".
function centralDay(ms) {
	return dayInZone(new Date(ms), ZONE);
}

module.exports = {
	ZONE,
	SLOT_TIMES,
	CATCH_UP_MS,
	slotsOn,
	dueSlot,
	clockLabel,
	slotLabel,
	dateLabel,
	centralDay,
};
