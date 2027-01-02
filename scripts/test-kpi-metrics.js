#!/usr/bin/env node
/**
 * The KPI bot's formulas (lib/kpi-metrics.js) and catalog (lib/kpi-catalog.js).
 *
 * §1  helpers: the delivered statuses, month series, display strings, compare()
 *     (a missing or zero base is 'missing'), before/after windows, confidence,
 *     the derived AI dispatch start.
 * §2  loads delivered: delivered statuses only, cancelled rows ignored, undated
 *     loads counted and kept out of the months, gap months "No records" (never
 *     0), MoM / YoY / trailing-3-month YoY, a zero base 'missing'.
 * §3  freight: stated tons (lb / 2,000), details before the rate con, coverage,
 *     the estimate (average stated weight) and its 20-load floor.
 * §4  revenue: each delivered load's Payment, per month; gaps, YoY, coverage.
 * §5  ELD miles and truck utilization: distinct truck-days, service dates, the
 *     before/after windows (equal, never overlapping, event day = after).
 * §6  paid-mile share v2 and the R10 mile metrics: missing (never 0) with no
 *     rate-con miles gathered; their formulas: scripts/test-kpi-miles.js.
 * §7  on-time: strict and by-day rates, exclusions counted, the review warning.
 * §8  fleet: today's count applies Inactive, history never does, snapshots win.
 * §9  fuel: MPG over months with both, savings vs a baseline (missing without
 *     one), $/gal from receipts with gallons, CO2 at 10.18 kg/gal, Rejected out.
 * §10 tasks: AI and automation counts by kind; dispatch calls not tracked; hours
 *     saved by AI, a range from the two kinds of task the owner named.
 * §11 catalog: keys, order, constants, settingsHashFor(), approvalIsValid().
 * §12 buildKpiResponse(): the GET /api/admin/kpis shape, approvals and stale
 *     approvals, a missing snapshot, a broken payload, payload size.
 * §13 nothing identifying leaves: every load id, driver key and truck id in the
 *     fixtures is a sentinel, and neither output contains one.
 * §14 MUTANTS: each plausible regression, applied to the shipped source, must
 *     fail the section that guards it.
 * §15 weekly figures (R16, computeKpis({ weekly: true })): Saturday-Friday weeks
 *     (DST Sundays, a year end, a month-straddling week), 13 complete weeks plus
 *     the week to date (never compared), each week the sum of its days, ELD rows
 *     in the week of their stored day, parity with the monthly series over whole
 *     weeks, "No data" / "No records" / a straddling week, comparisons withheld
 *     under 90% coverage, the Friday fleet count, the four monthly-only metrics
 *     and their reasons; weekly only for exactly true, nothing monthly changed,
 *     the weekly-off output pinned to the base's bytes; buildKpiResponse()'s
 *     weekly block from stored rows only. Set KPI_BASE_LIB=<a base checkout's
 *     lib/> to also compare against that base directly. A comparison withheld
 *     when only the week before is thin (L1); a Saturday and a Friday load
 *     counted in their own week (L2, loads and revenue).
 * §16 R4, the Monday email's fields: last week, the week before and each
 *     metric's previous week from stored rows only (a year end, a week with no
 *     figure, a week with no stored row); kpi.weekly_since passed through and
 *     approval.coversWeekly at its boundaries (K29); stored weekly rows served
 *     only when their week to date runs to the answer's day (L5); a weekly
 *     failure leaves the metric's monthly figure and never fails the run (L6).
 *
 * Fixtures are fake ("Zed Sentinel" names, sentinel ids). Pure: no server, no
 * database, no files written.
 *
 * Run: node scripts/test-kpi-metrics.js    # exits 1 on failure
 */
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const Module = require("module");

// §15: sha256 of the weekly-off output on these fixtures (computeKpis() as of
// 2026-10-09 and 2026-11-09, with no inputs, and §12's buildKpiResponse()),
// taken from the base before weekly figures existed. Re-pin only for a change
// to the monthly figures that is meant, and say why in its PR.
const BASE_DIGEST = "c5643af762a1ea4748a4e1485fd66daf61ccb7fd4739a3e201d21748a3950dce";
// A metric added after the pin is left out of the comparison, so the same digest
// still proves that no other figure moved.
const ADDED_SINCE_PIN = ["ai_hours_saved"];
const withoutNew = (o) => ({ ...o, metrics: o.metrics.filter((m) => !ADDED_SINCE_PIN.includes(m.key)) });

const ROOT = path.join(__dirname, "..");
const LIB = path.join(ROOT, "lib");
const SOURCES = {
	metrics: fs.readFileSync(path.join(LIB, "kpi-metrics.js"), "utf8"),
	catalog: fs.readFileSync(path.join(LIB, "kpi-catalog.js"), "utf8"),
};

let pass = 0;
const failures = [];
function die(msg) { console.error(`FAILED: ${msg}`); process.exit(1); }

// ── loading the shipped source, mutated or not ──────────────────────────────
// A copy of a lib module compiled from source text, its requires resolved from
// lib/ except the ones `overrides` replaces (a mutated catalog under the real
// metrics module).
function compileLib(file, src, overrides) {
	const filename = path.join(LIB, file);
	const req = Module.createRequire(filename);
	const localRequire = (id) => (overrides && Object.prototype.hasOwnProperty.call(overrides, id) ? overrides[id] : req(id));
	const m = { exports: {} };
	new Function("module", "exports", "require", "__filename", "__dirname", src)(m, m.exports, localRequire, filename, LIB);
	return m.exports;
}
function swap(src, from, to) {
	const n = src.split(from).length - 1;
	if (n !== 1) die(`mutant anchor not found exactly once (${n}): ${from}`);
	return src.replace(from, () => to);
}
const REAL = { metrics: compileLib("kpi-metrics.js", SOURCES.metrics), catalog: compileLib("kpi-catalog.js", SOURCES.catalog) };

// ── fixtures ─────────────────────────────────────────────────────────────────
const AS_OF = "2026-10-09";
const DAY_MS = 86400000;
const dayAdd = (day, n) => new Date(Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10), 12) + n * DAY_MS).toISOString().slice(0, 10);
const weekday = (day) => new Date(`${day}T12:00:00Z`).getUTCDay();
const isWeekend = (day) => weekday(day) === 0 || weekday(day) === 6;
function eachDay(from, to, f) { for (let d = from; d <= to; d = dayAdd(d, 1)) f(d); }

const DRIVER = (x) => `zed sentinel driver ${x}`;
const TRUCK = (n) => `TRUCK-SENTINEL-${n}`;
let seq = 0;
const nextId = () => `LOAD-SENTINEL-${++seq}`;
const W40 = "Commodity: paper rolls. Weight: 40,000 lbs";

function load(day, status, o) {
	const x = o || {};
	return {
		loadId: x.id || nextId(), status, day, contractIdBlank: !!x.ai,
		driverKey: x.driver === undefined ? DRIVER("a") : x.driver, truckKey: "zed-sentinel-truck",
		detailsText: x.details === undefined ? W40 : x.details,
		revenue: x.revenue === undefined ? null : x.revenue,
	};
}

function world(over) {
	seq = 0;
	const o = over || {};
	const loads = [];
	const ratecon = [];
	const add = (day, status, x) => { const l = load(day, status, x); loads.push(l); return l; };
	// 2025
	add("2025-04-15", "Delivered", { id: "LOAD-SENTINEL-77", driver: DRIVER("a") });
	const rc1 = add("2025-04-28", "Delivered", { driver: DRIVER("b"), details: "Commodity: paper rolls" });
	ratecon.push({ loadId: rc1.loadId, status: "ok", weightLb: 38000 });
	add("2025-05-06", "Delivered", { details: "Gross Weight: 43,764 lb" });
	const rc2 = add("2025-05-20", "Delivered", { driver: DRIVER("b"), details: "Commodity: frozen food" });
	ratecon.push({ loadId: rc2.loadId, status: "conflict", weightLb: null });
	add("2025-06-10", "Delivered", { ai: true, details: "42000#" });
	add("2025-07-08", "Delivered", { details: "Weight: 41,000 lbs" });
	add("2025-07-22", "Delivered", { driver: DRIVER("b"), details: "19,050 kg" });
	add("2025-08-05", "Delivered", { details: "Weight: 39,500" });
	add("2025-08-19", "Delivered", { driver: DRIVER("b"), details: "Commodity: produce" });
	add("2025-09-03", "Delivered");
	add("2025-09-10", "POD Received", { driver: DRIVER("b") });
	add("2025-09-17", "Completed", { details: "Weight: 44,000 lbs" });
	add("2025-09-24", " delivered ", { driver: DRIVER("b"), details: "Commodity: produce" });
	add("2025-09-25", "Delivery Scheduled");
	add("2025-10-07", "Delivery Scheduled");
	add("2025-10-14", "In Transit");
	add("2025-11-04", "Delivered");
	add("2025-11-18", "Delivered");
	// December 2025 to March 2026: no rows at all.
	// 2026
	add("2026-04-09", "Delivered", { ai: true, driver: DRIVER("c") });
	add("2026-04-12", "Delivered", { ai: true, driver: DRIVER("c") });
	add("2026-04-20", "Delivered", { ai: true, driver: DRIVER("d") });
	add("2026-04-25", "Delivered", { driver: DRIVER("d") });
	for (const [d, x] of [["2026-05-05", "c"], ["2026-05-14", "d"], ["2026-05-26", "c"], ["2026-06-03", "c"], ["2026-06-17", "d"], ["2026-06-29", "e"],
		["2026-07-07", "c"], ["2026-07-15", "d"], ["2026-07-28", "e"], ["2026-08-04", "c"], ["2026-08-18", "d"], ["2026-08-31", "e"]]) {
		add(d, "Delivered", { driver: DRIVER(x) });
	}
	add("2026-09-02", "Delivered", { driver: DRIVER("c") });
	const dw = add("2026-09-08", "Delivered", { driver: DRIVER("d"), details: "Weight: 42,000 lbs" });
	ratecon.push({ loadId: dw.loadId, status: "ok", weightLb: 40000 });
	add("2026-09-14", "Delivered", { driver: DRIVER("e") });
	const cf = add("2026-09-21", "Delivered", { driver: DRIVER("c"), details: "Est. Weight 40,000 lbs; Actual Weight: 42,500 lbs" });
	ratecon.push({ loadId: cf.loadId, status: "ok", weightLb: 41000 });
	add("2026-09-23", "Delivered", { driver: DRIVER("f") });
	add("2026-09-29", "Delivered", { driver: DRIVER("d") });
	add("2026-09-25", "Delivery Scheduled", { driver: DRIVER("c") });
	add("2026-09-26", "Cancelled", { ai: true, driver: DRIVER("g") });
	add("2026-10-02", "Delivered", { driver: DRIVER("c") });
	add("2026-10-06", "Delivered", { driver: DRIVER("d") });
	// Undated: no day, before April 2025, after the run day.
	add(null, "Delivered", { driver: DRIVER("h") });
	add("2024-12-01", "Delivered", { driver: DRIVER("h") });
	add("2026-12-01", "Delivered", { driver: DRIVER("h") });

	// Revenue: each delivered, dated load's Payment, in load order per month, so
	// the months add up to round figures; undated loads carry one too (it must
	// stay out of the months).
	const REVENUE = {
		"2025-04": [4500, 4500], "2025-05": [5500, 5500], "2025-06": [6000], "2025-07": [7000, 7000], "2025-08": [6250, 6250],
		"2025-09": [4350, 4350, 4350, 4350], "2025-11": [7500, 7500], "2026-04": [7500, 7500, 7500, 7500],
		"2026-05": [12000, 11500, 11500], "2026-06": [14000, 13500, 13500], "2026-07": [15000, 14500, 14500],
		"2026-08": [14250.5, 14000, 14000], "2026-09": [9000, 9000, 9000, 9000, 9000, 8344.12], "2026-10": [4000, 4000],
	};
	for (const l of loads) {
		if (!/^(delivered|completed|pod received)$/i.test(String(l.status).trim())) continue;
		const list = l.day && l.day >= "2025-04-01" && l.day <= (o.asOfDay || AS_OF) ? REVENUE[l.day.slice(0, 7)] : null;
		l.revenue = list && list.length ? list.shift() : 5000;
	}
	if (o.unpaid) for (const l of loads) if (l.day === o.unpaid) l.revenue = 0;

	// ELD: truck 1 every day from 2026-05-28 (weekdays 400 mi, weekends 0.5 mi of
	// yard moves), truck 2 weekdays from 2026-06-15 (300 mi), and a second row
	// for truck 1 on Tuesday 2026-09-15 (a re-run of the rollup: one truck-day).
	const eldDaily = [];
	eachDay("2026-05-28", "2026-10-08", (d) => eldDaily.push({ day: d, truckId: TRUCK(1), miles: isWeekend(d) ? 0.5 : 400 }));
	eachDay("2026-06-15", "2026-10-08", (d) => { if (!isWeekend(d)) eldDaily.push({ day: d, truckId: TRUCK(2), miles: 300 }); });
	eldDaily.push({ day: "2026-09-15", truckId: TRUCK(1), miles: 100 });

	const trucks = [
		{ id: TRUCK(1), status: "Active", createdDay: "2026-04-01", inServiceDay: "2026-04-10", retiredDay: null, hasEld: true },
		{ id: TRUCK(2), status: "Active", createdDay: "2026-06-01", inServiceDay: null, retiredDay: null, hasEld: true },
		{ id: TRUCK(3), status: "Inactive", createdDay: "2026-05-01", inServiceDay: "2026-05-01", retiredDay: null, hasEld: false },
		{ id: TRUCK(4), status: "Active", createdDay: "2026-04-20", inServiceDay: "2026-04-20", retiredDay: "2026-08-15", hasEld: false },
		{ id: TRUCK(5), status: "Maintenance", createdDay: "2026-09-20", inServiceDay: "2026-09-20", retiredDay: null, hasEld: false },
	];

	const fuelReceipts = [
		{ day: "2026-04-15", amount: 2400, gallons: 500, status: "Approved" },
		{ day: "2026-05-10", amount: 2900, gallons: 600, status: "Approved" },
		{ day: "2026-05-30", amount: 2000, gallons: 400, status: null },
		{ day: "2026-06-05", amount: 3000, gallons: 600, status: "Approved" },
		{ day: "2026-06-15", amount: 3500, gallons: 700, status: "Approved" },
		{ day: "2026-06-25", amount: 3500, gallons: 700, status: "Approved" },
		{ day: "2026-07-14", amount: 10500, gallons: 2100, status: "Approved" },
		{ day: "2026-08-12", amount: 10250, gallons: 2050, status: "Approved" },
		{ day: "2026-08-20", amount: 300, gallons: null, status: "Pending" },
		{ day: "2026-09-04", amount: 6000, gallons: 1200, status: "Approved" },
		{ day: "2026-09-18", amount: 4000, gallons: 800, status: "Approved" },
		{ day: "2026-09-19", amount: 4500, gallons: 900, status: "Rejected" },
		{ day: "2026-09-22", amount: 400, gallons: null, status: "Approved" },
		{ day: "2026-10-03", amount: 1500, gallons: 300, status: "Approved" },
	];

	const ev = (at, source) => ({ at, source });
	const arrivals = [
		{ loadId: "LOAD-SENTINEL-77", appointmentText: "9/3/2025 08:00", destLng: -96.8, eldArriveMs: null, receiverEvents: [], deliveredDay: "2025-09-03" },
		{ loadId: nextId(), appointmentText: "6/3/2026 08:00", destLng: -96.8, eldArriveMs: Date.parse("2026-06-03T12:00:00Z"), receiverEvents: [], deliveredDay: "2026-06-03" },
		{ loadId: nextId(), appointmentText: "8/4/2026 08:00", destLng: -96.8, eldArriveMs: Date.parse("2026-08-04T15:00:00Z"), receiverEvents: [], deliveredDay: "2026-08-04" },
		{ loadId: nextId(), appointmentText: "9/2/2026 08:00", destLng: -96.8, eldArriveMs: Date.parse("2026-09-02T12:45:00Z"), receiverEvents: [], deliveredDay: "2026-09-02" },
		{ loadId: nextId(), appointmentText: "Appt: 9/8/2026 08:00-14:00", destLng: -84.4, eldArriveMs: 0, receiverEvents: [ev("2026-09-08 17:30:00", "geofence")], deliveredDay: "2026-09-08" },
		{ loadId: nextId(), appointmentText: "9/14/2026 10:00", destLng: -118.2, eldArriveMs: Date.parse("2026-09-15T15:30:00Z"), receiverEvents: [], deliveredDay: "2026-09-15" },
		{ loadId: nextId(), appointmentText: "9/21/2026", destLng: -96.8, eldArriveMs: Date.parse("2026-09-21T15:00:00Z"), receiverEvents: [], deliveredDay: "2026-09-21" },
		{ loadId: nextId(), appointmentText: "9/23/2026 09:00", destLng: null, eldArriveMs: Date.parse("2026-09-23T14:00:00Z"), receiverEvents: [], deliveredDay: "2026-09-23" },
		{ loadId: nextId(), appointmentText: "9/29/2020 09:00", destLng: -96.8, eldArriveMs: Date.parse("2026-09-29T14:00:00Z"), receiverEvents: [], deliveredDay: "2026-09-29" },
		{ loadId: nextId(), appointmentText: "9/30/2026 09:00", destLng: -96.8, eldArriveMs: 0, receiverEvents: [], deliveredDay: "2026-09-30" },
		{ loadId: nextId(), appointmentText: "9/14/2026 08:00", destLng: -96.8, eldArriveMs: null, receiverEvents: [ev("2026-09-14 12:00:00", "manual")], deliveredDay: "2026-09-14" },
		// The fall-back day: 09:00 Eastern is 14:00 UTC on 2026-11-01.
		{ loadId: nextId(), appointmentText: "11/1/2026 09:00", destLng: -80.2, eldArriveMs: Date.parse("2026-11-01T13:30:00Z"), receiverEvents: [], deliveredDay: "2026-11-01" },
	];

	const lm = (day, loaded, deadhead, x) => ({
		loadId: nextId(), day, loadedMiles: loaded, deadheadMiles: deadhead, basis: "eld",
		loadedBasis: "eld", deadheadBasis: "eld", inProgress: false, overlap: false, ...(x || {}),
	});
	const loadMiles = [
		lm("2026-07-10", 500, 100, { loadedBasis: "none", deadheadBasis: "none", basis: "none" }),
		lm("2026-08-30", 800, 200), lm("2026-09-03", 800, 200), lm("2026-09-10", 800, 200), lm("2026-09-17", 800, 200),
		lm("2026-09-24", 600, 400), lm("2026-10-01", 800, 200),
		lm("2026-09-28", 100, 900, { inProgress: true }),
		lm("2026-09-12", 100, 900, { overlap: true }),
		lm("2026-09-15", 700, 300, { loadedBasis: "partial", basis: "partial" }),
		lm("2026-09-20", null, 1000),
	];

	const activity = {
		aiReceipts: ["2026-05-03", "2026-09-04", "2026-09-18", "not-a-day"],
		aiExpenseInsights: ["2026-09-30"],
		geofenceStatuses: ["2026-06-02", "2026-09-03", "2026-09-04"],
		invoiceAutogenRuns: ["2026-09-05"],
	};

	return {
		asOfDay: o.asOfDay || AS_OF,
		settings: { aiDispatchStart: null, dedicatedStart: "2026-08-30", baselineMpg: 6.5, ...(o.settings || {}) },
		loads, ratecon, eldDaily, trucks,
		fleetHistory: [{ day: "2026-08-31", value: 5 }],
		fuelReceipts, arrivals, loadMiles, activity,
	};
}

// ── reference figures, computed straight from the fixture ────────────────────
function eldMilesIn(from, to) {
	let t = 0;
	for (const r of world().eldDaily) if (r.day >= from && r.day <= to) t += r.miles;
	return t;
}
function weekdaysIn(from, to) {
	let n = 0;
	eachDay(from, to, (d) => { if (!isWeekend(d)) n++; });
	return n;
}
const close = (a, b, eps) => typeof a === "number" && Math.abs(a - b) <= (eps == null ? 1e-9 : eps);

// The weekly rows as server.js kpiStoreResult() stores them, newest metric last.
function storedWeekly(o) {
	return o.metrics.flatMap((m) => (m.weekly && m.weekly.mode === "weekly" ? m.weekly.rows : []).map((x) => ({
		metric_key: m.key, week_start: x.weekStart, week_end: x.weekEnd, to_day: x.to, partial: x.partial ? 1 : 0, label: x.label, value: x.value,
		display: x.display, coverage: x.coverage, vs_label: x.vs ? x.vs.label : null, vs_display: x.vs ? x.vs.display : null,
		vs_status: x.vs ? x.vs.status : null, computed_at: "2026-10-09T08:00:00.000Z",
	})));
}

// ── the battery ──────────────────────────────────────────────────────────────
// `srcs` are the sources `mods` were compiled from, for the cases that compile
// them again over a catalog that throws (§16 L6).
function battery(mods, srcs = SOURCES) {
	const r = [];
	const t = (cond, name, detail) => r.push({ ok: !!cond, name: detail === undefined ? name : `${name} (${detail})` });
	const M = mods.metrics;
	const C = mods.catalog;
	let out;
	let out2;
	try {
		out = M.computeKpis(world());
		out2 = M.computeKpis(world({ asOfDay: "2026-11-09" }));
	} catch (e) {
		t(false, "§0 computeKpis runs on the fixtures", e && e.message);
		return r;
	}
	const get = (o, key) => o.metrics.find((m) => m.key === key);
	const ser = (m, period) => m.series.find((s) => s.period === period);
	const cmp = (m, kind) => m.comparisons.find((c) => c.kind === kind);

	// §1 helpers
	{
		t(M.isDeliveredStatus("Delivered") && M.isDeliveredStatus(" pod received ") && M.isDeliveredStatus("COMPLETED"), "§1 Delivered / POD Received / Completed are delivered");
		t(!M.isDeliveredStatus("Delivery Scheduled") && !M.isDeliveredStatus("Undelivered") && !M.isDeliveredStatus("Cancelled") && !M.isDeliveredStatus(""), "§1 Delivery Scheduled, Undelivered, Cancelled, blank are not");
		const ms = M.monthSeries("2025-11", "2026-02");
		t(JSON.stringify(ms) === JSON.stringify(["2025-11", "2025-12", "2026-01", "2026-02"]), "§1 monthSeries crosses a year end", ms.join(","));
		t(M.addDays("2026-03-07", 1) === "2026-03-08" && M.addDays("2026-03-08", 1) === "2026-03-09" && M.addDays("2026-11-01", 1) === "2026-11-02", "§1 addDays steps one calendar day across both DST changes");
		t(M.formatDisplay("usd", 53344.12) === "$53,344" && M.formatDisplay("usd", -1153.85) === "-$1,154", "§1 usd display", M.formatDisplay("usd", 53344.12));
		t(M.formatDisplay("lb_tons", 1953.4) === "1,953 t" && M.formatDisplay("lb_tons", 62) === "62.0 t", "§1 tons display");
		t(M.formatDisplay("pct", 30) === "30.0%" && M.formatDisplay("mpg", 8) === "8.0 mpg" && M.formatDisplay("miles", 22245.4) === "22,245 mi", "§1 pct / mpg / miles display");
		t(M.formatDisplay("t_co2", 122.23) === "122 t CO2" && M.formatDisplay("trucks", 1) === "1 truck" && M.formatDisplay("trucks", 8) === "8 trucks", "§1 CO2 and trucks display");
		t(M.formatDisplay("count", null) === "No data" && M.formatDisplay("count", NaN) === "No data", "§1 null displays No data, never 0");
		const c1 = M.compare({ kind: "yoy", label: "x", basePeriod: "2025-09", value: 6, baseValue: 4, unit: "count" });
		t(c1.status === "ok" && c1.deltaPct === 50 && c1.display === "+50.0%", "§1 compare: 6 vs 4 is +50.0%", JSON.stringify(c1));
		const c0 = M.compare({ kind: "yoy", label: "x", basePeriod: "2025-10", value: 5, baseValue: 0, unit: "count" });
		t(c0.status === "missing" && c0.deltaPct === null, "§1 compare: a zero base is missing, not +Infinity", JSON.stringify(c0));
		const cn = M.compare({ kind: "yoy", label: "x", basePeriod: "2025-10", value: 5, baseValue: null, unit: "count" });
		t(cn.status === "missing" && cn.deltaPct === null, "§1 compare: a missing base is missing");
		const cp = M.compare({ kind: "mom", label: "x", basePeriod: "2026-08", value: 36, baseValue: 30, unit: "pct" });
		t(cp.display === "+6.0 pts" && cp.deltaPct === 20, "§1 compare: a rate's display is in points, deltaPct relative", JSON.stringify(cp));
		t(M.confidenceFor("real", "ok", 0.9, []) === "high" && M.confidenceFor("real", "partial", 0.5, []) === "medium"
			&& M.confidenceFor("proxy", "ok", 1, []) === "medium" && M.confidenceFor("estimate", "ok", 1, []) === "low"
			&& M.confidenceFor("real", "ok", 1, ["w"]) === "low" && M.confidenceFor("real", "missing", null, []) === "none"
			&& M.confidenceFor("not_tracked", "not_tracked", null, []) === "none", "§1 confidence rules");
		const d1 = M.deriveAiDispatchStart(["2025-06-10", "2026-04-20", "2026-04-09", "2026-04-12"]);
		t(d1.value === "2026-04-09" && /3 such loads in the 14 days from 2026-04-09/.test(d1.evidence), "§1 derived AI start skips a lone early load", JSON.stringify(d1));
		t(M.deriveAiDispatchStart(["2026-04-01", "2026-04-15", "2026-04-29"]).value === null, "§1 three loads spread over 29 days are no start");
		// before/after on a synthetic metric: one sample per day, value 10 before 2026-06-01 and 20 from it.
		const measure = (from, to) => {
			let n = 0;
			let s = 0;
			eachDay(from, to, (d) => { n++; s += d < "2026-06-01" ? 10 : 20; });
			return { value: n ? s / n : null, n };
		};
		const ba = M.beforeAfter({ event: "dedicated", date: "2026-06-01", dataStart: "2026-05-01", asOfDay: "2026-07-15", measure, unit: "count", sampleWord: "days", notSetNote: "n" });
		t(ba.status === "ok" && ba.before.n === 31 && ba.after.n === 31 && ba.before.value === 10 && ba.after.value === 20 && ba.deltaPct === 100,
			"§1 before/after: equal 31-day windows, the event day counts as after, no overlap", JSON.stringify(ba));
		const few = M.beforeAfter({ event: "dedicated", date: "2026-06-01", dataStart: "2026-05-25", asOfDay: "2026-07-15", measure, unit: "count", sampleWord: "days", notSetNote: "n" });
		t(few.status === "insufficient" && few.before.n === 7, "§1 before/after: 7 days before is insufficient (needs 14)", JSON.stringify(few));
		const none = M.beforeAfter({ event: "ai_dispatch", date: "2026-04-09", dataStart: "2026-05-28", asOfDay: "2026-07-15", measure, unit: "count", sampleWord: "days", notSetNote: "n" });
		t(none.status === "missing" && none.before.value === null, "§1 before/after: records starting after the date leave no before ('missing')");
		const unset = M.beforeAfter({ event: "dedicated", date: null, dataStart: "2026-05-28", asOfDay: "2026-07-15", measure, unit: "count", sampleWord: "days", notSetNote: "Set it." });
		t(unset.status === "date_not_set" && unset.before === null && unset.note === "Set it.", "§1 before/after: no date is date_not_set");
	}

	// §2 loads delivered
	{
		const m = get(out, "loads_delivered");
		t(m.current.label === "September 2026" && m.current.from === "2026-09-01" && m.current.to === "2026-09-30", "§2 current is the last complete month");
		t(m.value === 6 && m.display === "6", "§2 September 2026: 6 delivered (Delivery Scheduled and Cancelled not counted)", m.value);
		t(ser(m, "2025-09").value === 4, "§2 September 2025: Delivered, POD Received, Completed and ' delivered ' count", ser(m, "2025-09").value);
		t(ser(m, "2025-10").value === 0 && ser(m, "2025-10").display === "0", "§2 October 2025 has rows but no deliveries: a real 0");
		for (const p of ["2025-12", "2026-01", "2026-02", "2026-03"]) {
			t(ser(m, p).value === null && ser(m, p).display === "No records", `§2 ${p} has no rows: No records, not 0`, JSON.stringify(ser(m, p)));
		}
		t(m.series[0].period === "2025-04" && m.series[m.series.length - 1].period === "2026-10" && m.series.length === 19, "§2 series runs April 2025 to the run month");
		const all = m.totals.find((x) => x.label === "All time");
		const mtd = m.totals.find((x) => x.label === "Month to date");
		t(all.value === 39 && all.from === "2025-04-15" && all.to === AS_OF, "§2 all time: 39 dated deliveries, from the first load's day", `${all.value} ${all.from}`);
		t(mtd.value === 2 && mtd.from === "2026-10-01", "§2 month to date: 2", mtd.value);
		t(m.coverage.num === 39 && m.coverage.den === 42, "§2 three undated deliveries are counted in coverage", JSON.stringify(m.coverage));
		t(m.breakdown.some((b) => /Undated/.test(b.label) && b.value === 3), "§2 breakdown reports the 3 undated loads");
		t(cmp(m, "mom").deltaPct === 100 && cmp(m, "mom").basePeriod === "2026-08", "§2 MoM: 6 vs 3 = +100%", JSON.stringify(cmp(m, "mom")));
		t(cmp(m, "yoy").deltaPct === 50 && cmp(m, "yoy").baseValue === 4 && cmp(m, "yoy").label === "vs September 2025", "§2 YoY: 6 vs 4 = +50%", JSON.stringify(cmp(m, "yoy")));
		t(cmp(m, "t3m_yoy").value === 12 && cmp(m, "t3m_yoy").baseValue === 8 && cmp(m, "t3m_yoy").deltaPct === 50
			&& cmp(m, "t3m_yoy").label === "Jul–Sep 2026 vs Jul–Sep 2025", "§2 trailing 3 months YoY: 12 vs 8", JSON.stringify(cmp(m, "t3m_yoy")));
		t(m.status === "ok" && m.confidence === "high", "§2 status ok, confidence high", `${m.status}/${m.confidence}`);
		const m2 = get(out2, "loads_delivered");
		t(m2.value === 2 && cmp(m2, "yoy").status === "missing" && cmp(m2, "yoy").deltaPct === null && cmp(m2, "yoy").baseValue === 0,
			"§2 October 2026 (2) vs October 2025 (0): YoY on a zero base is missing", JSON.stringify(cmp(m2, "yoy")));
		const a = get(out, "active_units");
		t(a.value === 4 && ser(a, "2025-09").value === 2, "§2 active units: 4 drivers in September 2026, 2 a year earlier", a.value);
		t(a.confidence === "medium", "§2 active units is a proxy: medium confidence");
	}

	// §3 freight
	{
		const m = get(out, "freight_tons_stated");
		// September 2026: four loads at 40,000 lb, the details' 42,000 (not the
		// rate con's 40,000), and the rate con's 41,000 (the details conflict).
		t(close(m.value, 243000 / 2000), "§3 September 2026 stated tons = 243,000 lb / 2,000", m.value);
		t(m.display === "122 t", "§3 display", m.display);
		t(close(ser(m, "2025-09").value, 124000 / 2000) && ser(m, "2025-09").coverage === 0.75, "§3 September 2025: 3 of 4 loads weighed, 62 t", JSON.stringify(ser(m, "2025-09")));
		t(ser(m, "2025-10").value === 0, "§3 a month with rows but no deliveries weighs 0 t");
		t(ser(m, "2026-01").display === "No records", "§3 gap months are No records");
		t(m.coverage.num === 36 && m.coverage.den === 39, "§3 coverage: 36 of 39 dated deliveries state a weight", JSON.stringify(m.coverage));
		const fromRc = m.breakdown.find((b) => /rate confirmation/.test(b.label));
		const fromDetails = m.breakdown.find((b) => /load details/.test(b.label));
		t(fromRc && fromRc.value === 2 && fromDetails && fromDetails.value === 34, "§3 breakdown by source: 34 details, 2 rate cons", JSON.stringify(m.breakdown));
		const totalLb = 490262 + 963000;
		const all = m.totals.find((x) => x.label === "All time");
		t(close(all.value, Math.round((totalLb / 2000) * 10) / 10), "§3 all-time stated tons", all.value);
		const e = get(out, "freight_tons_estimated");
		const avg = totalLb / 36;
		const allE = e.totals.find((x) => x.label === "All time");
		t(close(allE.value, Math.round(((totalLb + 3 * avg) / 2000) * 10) / 10), "§3 estimate adds 3 unweighed loads at the average stated weight", allE.value);
		t(e.confidence === "low" && e.status === "ok", "§3 an estimate is low confidence", e.confidence);
		t(e.assumptions.some((s) => /40,368 lb per load, from 36 loads/.test(s)), "§3 the estimate states its average", JSON.stringify(e.assumptions));
		const thin = world();
		thin.loads = thin.loads.slice(0, 18);
		const e2 = get(M.computeKpis(thin), "freight_tons_estimated");
		t(e2.status === "missing" && /Fewer than 20/.test(e2.missingReason) && e2.value === null, "§3 fewer than 20 weighed loads: the estimate is missing", e2.missingReason);
		t(M.statedWeight("Weight: 42,000 lbs", { status: "ok", weightLb: 40000 }).lb === 42000, "§3 statedWeight: the details win");
		t(M.statedWeight("Commodity: produce", { status: "ok", weightLb: 40000 }).source === "ratecon", "§3 statedWeight: the rate con fills a details gap");
		t(M.statedWeight("", { status: "conflict", weightLb: null }) === null && M.statedWeight("", { status: "ok", weightLb: 90000 }) === null, "§3 statedWeight: a rate-con conflict or an implausible figure is no weight");
	}

	// §4 revenue
	{
		const m = get(out, "revenue");
		t(m.value === 53344.12 && m.display === "$53,344", "§4 September 2026 revenue", `${m.value} ${m.display}`);
		t(cmp(m, "yoy").deltaPct === 206.6 && cmp(m, "yoy").baseValue === 17400, "§4 YoY vs September 2025", JSON.stringify(cmp(m, "yoy")));
		t(close(cmp(m, "t3m_yoy").value, 139594.62, 0.01) && cmp(m, "t3m_yoy").baseValue === 43900, "§4 trailing 3 months", JSON.stringify(cmp(m, "t3m_yoy")));
		t(ser(m, "2026-02").display === "No records", "§4 a month with no delivered loads is No records");
		const m2 = get(out2, "revenue");
		t(cmp(m2, "yoy").status === "missing" && cmp(m2, "yoy").baseValue === null, "§4 October 2025 had no delivered load: no base for a YoY");
		t(m.coverage.ratio === 1 && m.coverage.what === "delivered loads with a revenue figure", "§4 every delivered load has a revenue figure");
		const thinBase = get(M.computeKpis(world({ unpaid: "2025-09-10" })), "revenue");
		t(cmp(thinBase, "yoy").status === "missing" && cmp(thinBase, "t3m_yoy").status === "missing" && cmp(thinBase, "mom").status === "ok"
			&& thinBase.assumptions.some((a) => /at least 90%/.test(a)),
			"§4 a base month where under 90% of delivered loads have revenue is no base for a YoY, and the page says why", JSON.stringify(thinBase.comparisons));
		t(!m.assumptions.some((a) => /at least 90%/.test(a)), "§4 ...and the note appears only when a comparison was held back");
		const unpaid = get(M.computeKpis(world({ unpaid: "2026-09-29" })), "revenue");
		t(unpaid.value === 45000 && unpaid.coverage.num === unpaid.coverage.den - 1 && ser(unpaid, "2026-09").coverage === 0.8333,
			"§4 a delivered load with no Payment adds nothing and lowers the coverage", JSON.stringify({ v: unpaid.value, c: unpaid.coverage, s: ser(unpaid, "2026-09") }));
	}

	// §5 miles and utilization
	{
		const m = get(out, "miles_driven");
		t(close(m.value, eldMilesIn("2026-09-01", "2026-09-30"), 0.1), "§5 September 2026 ELD miles", m.value);
		t(ser(m, "2026-04").display === "No data" && ser(m, "2025-09").display === "No data", "§5 months before ELD records read No data");
		t(cmp(m, "yoy").status === "missing", "§5 no YoY before a year of ELD records");
		const u = get(out, "truck_utilization");
		// September 2026: both trucks in the fleet all 30 days, active on the 22 weekdays.
		const wd = weekdaysIn("2026-09-01", "2026-09-30");
		t(close(u.value, Math.round(((2 * wd) / 60) * 1000) / 10), "§5 utilization: distinct truck-days with more than 1 mile", `${u.value} vs ${(2 * wd) / 60 * 100}`);
		const ai = u.beforeAfter.find((b) => b.event === "ai_dispatch");
		t(ai.date === "2026-04-09" && ai.status === "missing", "§5 before AI dispatch: ELD records begin after it, so missing", JSON.stringify(ai));
		const ded = u.beforeAfter.find((b) => b.event === "dedicated");
		// 40-day windows: 2026-07-21..08-29 before, 08-30..10-08 (the last ELD day) after.
		t(ded.status === "ok" && ded.before.n === 80 && ded.after.n === 80, "§5 before/after dedicated: 40 truck-days per truck each side", JSON.stringify(ded));
		const bWd = weekdaysIn("2026-07-21", "2026-08-29");
		const aWd = weekdaysIn("2026-08-30", "2026-10-08");
		t(close(ded.before.value, Math.round(((2 * bWd) / 80) * 1000) / 10) && close(ded.after.value, Math.round(((2 * aWd) / 80) * 1000) / 10),
			"§5 before/after values: weekday share on each side", `${ded.before.value} ${ded.after.value}`);
		const nodate = get(M.computeKpis(world({ settings: { dedicatedStart: null } })), "truck_utilization").beforeAfter.find((b) => b.event === "dedicated");
		t(nodate.status === "date_not_set", "§5 no dedicated start: date_not_set");
		const admin = get(M.computeKpis(world({ settings: { aiDispatchStart: "2026-07-01" } })), "truck_utilization").beforeAfter.find((b) => b.event === "ai_dispatch");
		t(admin.date === "2026-07-01" && admin.status === "ok", "§5 an admin AI start overrides the derived one", JSON.stringify(admin));
		t(out.derived.aiDispatchStart.value === "2026-04-09", "§5 derived.aiDispatchStart", JSON.stringify(out.derived));
		t(u.coverage.num === 2 && u.coverage.den === 5 && u.status === "partial", "§5 coverage: 2 of 5 trucks have ELD mileage", JSON.stringify(u.coverage));
	}

	// §6 paid-mile share: v2 (R10) reads the rate-con miles, not the ELD legs of
	// load_eld_miles; its formulas are pinned in scripts/test-kpi-miles.js. Here:
	// the old ELD-leg input alone gives no figure, never a 0.
	{
		const m = get(out, "paid_mile_share");
		t(m.status === "missing" && m.value === null && m.beforeAfter.length === 0, "§6 with no rate-con miles gathered, paid-mile share is missing (the load_eld_miles legs no longer feed it)", JSON.stringify({ s: m.status, v: m.value }));
		for (const k of ["loaded_miles", "paid_miles", "deadhead_miles", "unloaded_miles"]) {
			t(get(out, k).status === "missing" && get(out, k).value === null, `§6 ${k}: no loads gathered, missing, never 0`);
		}
	}

	// §7 on time
	{
		const m = get(out, "on_time_rate");
		t(m.value === 66.7 && m.display === "66.7%", "§7 September 2026 strict: 2 of 3 timed appointments", m.value);
		t(m.warnings.includes(M.ON_TIME_WARNING) && m.confidence === "low", "§7 the review warning is always there");
		const byDay = m.breakdown.find((b) => /by day/.test(b.label));
		t(byDay && byDay.value === 83.3, "§7 by day: 5 of 6 judged arrivals on or before the appointment day", JSON.stringify(byDay));
		const n = (re) => (m.breakdown.find((b) => re.test(b.label)) || {}).value;
		t(n(/no arrival/) === 2 && n(/receiver location/) === 1 && n(/unreadable/) === 0 && n(/more than 3 days/) === 1, "§7 exclusions are counted",
			JSON.stringify(m.breakdown));
		t(n(/by day only/) === 1 && n(/1 hour/) === 2, "§7 date-only judged by day; 2 verdicts flip within an hour (an arrival exactly 1 h early does not)", JSON.stringify(m.breakdown));
		const all = m.totals.find((x) => x.label === "All time");
		t(all.value === 60 && all.from === "2026-06-03", "§7 all time from the first judged arrival: 3 of 5", JSON.stringify(all));
		t(ser(m, "2025-09").display === "No data", "§7 2025 has no arrivals: No data");
		const mtd = get(out2, "on_time_rate").totals.find((x) => x.label === "Month to date");
		t(mtd.value === 100, "§7 the fall-back day: 08:30 EST arrival for a 09:00 Eastern appointment is on time", JSON.stringify(mtd));
		// The receiver's address reaches the reading (lib/stop-zone.js): one with no
		// longitude but an address is placed by its state, not left out.
		const placed = world();
		placed.arrivals = placed.arrivals.map((a) => (a.appointmentText === "9/23/2026 09:00" ? { ...a, destAddress: "Indianapolis, IN 46204" } : a));
		const pm = get(M.computeKpis(placed), "on_time_rate");
		const pn = (re) => (pm.breakdown.find((b) => re.test(b.label)) || {}).value;
		t(pn(/receiver location/) === 0, "§7 a receiver with an address and no longitude is placed by its state", JSON.stringify(pm.breakdown));
	}

	// §8 fleet
	{
		const m = get(out, "fleet_trucks");
		t(m.value === 3 && m.display === "3 trucks" && m.current.label === "October 9, 2026", "§8 today: 3 trucks (Inactive and retired out)", m.value);
		t(ser(m, "2026-09").value === 4, "§8 end of September: the now-Inactive truck still counts in history", ser(m, "2026-09").value);
		t(ser(m, "2026-08").value === 5, "§8 end of August: the snapshot taken that day wins", ser(m, "2026-08").value);
		t(ser(m, "2026-07").value === 4 && ser(m, "2026-04").value === 2, "§8 July 4, April 2 by service dates");
		t(ser(m, "2026-03").display === "No data" && ser(m, "2025-09").display === "No data", "§8 before the first truck: No data");
		t(cmp(m, "mom").baseValue === 4 && cmp(m, "mom").deltaPct === -25, "§8 vs end of September", JSON.stringify(cmp(m, "mom")));
		t(cmp(m, "yoy").status === "missing", "§8 YoY missing until a year of trucks exists");
	}

	// §9 fuel
	{
		const mpg = get(out, "fuel_mpg");
		const sepMiles = eldMilesIn("2026-09-01", "2026-09-30");
		t(close(mpg.value, Math.round((sepMiles / 2000) * 100) / 100), "§9 September MPG = ELD miles / 2,000 gal (Rejected out)", mpg.value);
		const mpgAll = mpg.totals.find((x) => x.label === "All time");
		const allMiles = eldMilesIn("2026-05-28", "2026-10-08");
		t(close(mpgAll.value, Math.round((allMiles / (400 + 2000 + 2100 + 2050 + 2000 + 300)) * 100) / 100), "§9 all-time MPG leaves out receipts from before the first ELD day", mpgAll.value);
		t(mpg.coverage.num === 9 && mpg.coverage.den === 11, "§9 coverage: 9 of 11 receipts since ELD show gallons", JSON.stringify(mpg.coverage));
		const sv = get(out, "fuel_savings");
		const expected = (sepMiles / 6.5 - 2000) * (10000 / 2000);
		t(close(sv.value, Math.round(expected * 100) / 100, 0.011) && sv.value > 0, "§9 savings = (miles / 6.5 - gallons) x $/gal on receipts with gallons", `${sv.value} vs ${expected}`);
		t(sv.confidence === "low", "§9 savings is an estimate");
		const noBase = get(M.computeKpis(world({ settings: { baselineMpg: null } })), "fuel_savings");
		t(noBase.status === "missing" && noBase.missingReason === "No baseline MPG set" && noBase.value === null && noBase.series.every((s) => s.value === null),
			"§9 no baseline: missing, never a number", JSON.stringify({ s: noBase.status, r: noBase.missingReason, v: noBase.value }));
		const co2 = get(out, "co2_tonnes");
		const allCo2 = co2.totals.find((x) => x.label === "All time");
		t(close(allCo2.value, Math.round(((9950 * 10.18) / 1000) * 10) / 10), "§9 all-time CO2 = 9,950 gal x 10.18 kg / 1,000 (Rejected out)", allCo2.value);
		t(close(co2.value, 20.4), "§9 September CO2", co2.value);
		t(co2.coverage.num === 11 && co2.coverage.den === 13, "§9 CO2 coverage: 11 of 13 receipts show gallons", JSON.stringify(co2.coverage));
	}

	// §10 tasks
	{
		const ai = get(out, "ai_tasks");
		t(ai.value === 3, "§10 September 2026 AI tasks: 2 receipts + 1 insight (the cancelled email load is not one)", ai.value);
		const allAi = ai.totals.find((x) => x.label === "All time");
		t(allAi.value === 8 && ai.coverage.num === 8 && ai.coverage.den === 9, "§10 all time: 4 email loads + 3 receipts + 1 insight", JSON.stringify({ all: allAi.value, cov: ai.coverage }));
		t(ser(ai, "2025-07").display === "No records" && ser(ai, "2025-05").display === "No data", "§10 a gap is No records; before the first task No data");
		t(ai.breakdown.length === 3 && ai.breakdown.find((b) => /email/.test(b.label)).value === 4, "§10 breakdown by kind", JSON.stringify(ai.breakdown));
		const auto = get(out, "automated_tasks");
		t(auto.value === 3 && auto.breakdown.length === 2, "§10 automation: 2 geofence statuses + 1 invoice run in September", auto.value);
		const calls = get(out, "dispatch_calls");
		t(calls.status === "not_tracked" && calls.missingReason === "No call or voice system records dispatch calls." && calls.value === null
			&& calls.confidence === "none" && calls.series.every((s) => s.value === null && s.display === "Not tracked"), "§10 dispatch calls: not tracked");

		// Hours saved by AI: the tasks times 5 to 10 minutes, always a range.
		const hrs = get(out, "ai_hours_saved") || { totals: [], series: [], comparisons: [], breakdown: [], assumptions: [], coverage: {} };
		const allHrs = hrs.totals.find((x) => x.label === "All time") || {};
		t(hrs.display === "0.2 to 0.3 hours" && close(hrs.value, 2 * 5 / 60, 1e-5), "§10 hours saved in September: 2 receipts, not the insight nor the cancelled email load", JSON.stringify([hrs.value, hrs.display]));
		t(allHrs.display === "0.6 to 1.2 hours" && hrs.coverage.num === 7 && hrs.coverage.den === 8, "§10 hours saved, all time: 4 email loads + 3 receipts", JSON.stringify([allHrs, hrs.coverage]));
		t((ser(hrs, "2025-07") || {}).display === "No records" && (ser(hrs, "2025-07") || {}).value === null && (ser(hrs, "2025-05") || {}).display === "No data",
			"§10 hours saved: a month with no task is No records, never 0 hours");
		t(JSON.stringify(hrs.breakdown.map((b) => [b.label, b.display])) === JSON.stringify([["Rate confirmations read from email", "4"], ["Receipts read by AI", "3"]]),
			"§10 hours saved shows the count behind it, by kind", JSON.stringify(hrs.breakdown));
		const hrsDef = C.metricByKey("ai_hours_saved") || { assumptions: [] };
		t(hrsDef.kind === "estimate" && hrs.confidence === "low"
			&& hrsDef.assumptions[0] === "Assumes each task would take a person 5 to 10 minutes, the owner's figure. It is an estimate, not a measurement.",
		"§10 hours saved is an estimate that states its assumption", JSON.stringify([hrsDef.kind, hrs.confidence, hrsDef.assumptions[0]]));
		const few = M.computeKpis({ asOfDay: AS_OF, activity: { aiReceipts: ["2026-08-04", "2026-09-04", "2026-09-18"], aiExpenseInsights: ["2026-07-07", "2026-06-07"] } });
		const fewHrs = get(few, "ai_hours_saved") || { series: [], comparisons: [] };
		t((ser(fewHrs, "2026-07") || {}).display === "No data" && (fewHrs.comparisons[0] || {}).display === "+100.0%" && (fewHrs.comparisons[0] || {}).display === get(few, "ai_tasks").comparisons[0].display,
			"§10 hours saved: insights alone start nothing, and a change reads as the tasks' own", JSON.stringify(fewHrs.comparisons[0]));
		t(M.formatDisplay("hours", 12) === "12 to 24 hours" && M.formatDisplay("hours", 119 * 5 / 60) === "9.9 to 19.8 hours" && M.formatDisplay("hours", null) === "No data",
			"§10 hours display: one decimal while the low end is under 10 hours, whole hours from there", JSON.stringify([M.formatDisplay("hours", 12), M.formatDisplay("hours", 119 * 5 / 60)]));
	}

	// §11 catalog
	{
		const keys = ["freight_tons_stated", "freight_tons_estimated", "loads_delivered", "revenue", "miles_driven", "on_time_rate", "fleet_trucks",
			"active_units", "fuel_mpg", "fuel_savings", "co2_tonnes", "ai_tasks", "ai_hours_saved", "automated_tasks", "dispatch_calls", "truck_utilization", "paid_mile_share",
			"loaded_miles", "paid_miles", "deadhead_miles", "unloaded_miles"];
		t(JSON.stringify(C.METRIC_KEYS) === JSON.stringify(keys), "§11 the twenty-one keys, in order");
		t(JSON.stringify(out.metrics.map((m) => m.key)) === JSON.stringify(keys), "§11 computeKpis returns them in that order");
		t(C.CO2_KG_PER_GALLON_DIESEL === 10.18 && C.LB_PER_TON === 2000 && C.KPI_SERIES_START === "2025-04", "§11 constants");
		t(/EPA-420-F-23-014/.test(C.CO2_SOURCE.label) && C.CO2_SOURCE.url === "https://www.epa.gov/greenvehicles/greenhouse-gas-emissions-typical-passenger-vehicle", "§11 the EPA source");
		t(C.metricByKey("co2_tonnes").assumptions[0] === "Tailpipe CO2 only, from receipt gallons; gallons for trailer refrigeration units on the same receipts are included.", "§11 CO2 assumption text");
		t(C.metricByKey("fuel_savings").assumptions[0] === "Compared with a truck at the baseline MPG set on this page driving the same ELD miles, priced at the average $/gal actually paid.", "§11 savings assumption text");
		t(C.metricByKey("freight_tons_estimated").assumptions[0] === "Loads with no stated weight are assumed to weigh the average of loads that state one.", "§11 estimate assumption text");
		const kinds = { freight_tons_estimated: "estimate", fuel_savings: "estimate", ai_hours_saved: "estimate", active_units: "proxy", dispatch_calls: "not_tracked" };
		// At version 2: the fuel metrics (their receipts leave out what a driver
		// bought for himself, Personal receipts) and paid_mile_share (R10's paid
		// miles); every other metric is at 1.
		const V2 = new Set(["fuel_mpg", "fuel_savings", "co2_tonnes", "paid_mile_share"]);
		t(C.METRICS.every((m) => m.kind === (kinds[m.key] || "real") && m.definitionVersion === (V2.has(m.key) ? 2 : 1) && typeof m.definition === "string" && m.definition.length > 20), "§11 kinds and versions");
		t(JSON.stringify(C.metricByKey("truck_utilization").settingsUsed) === JSON.stringify(["aiDispatchStart", "dedicatedStart"])
			&& JSON.stringify(C.metricByKey("paid_mile_share").settingsUsed) === JSON.stringify(["dedicatedStart"])
			&& JSON.stringify(C.metricByKey("fuel_savings").settingsUsed) === JSON.stringify(["baselineMpg"]), "§11 settingsUsed");
		t(C.settingsHashFor("loads_delivered", { baselineMpg: 7 }) === "", "§11 a metric that reads no setting hashes to ''");
		t(C.settingsHashFor("fuel_savings", { baselineMpg: 6.5, recipients: ["x"] }) === C.settingsHashFor("fuel_savings", { recipients: ["y"], baselineMpg: 6.5 })
			&& C.settingsHashFor("fuel_savings", { baselineMpg: 6.5 }) !== C.settingsHashFor("fuel_savings", { baselineMpg: 7 }), "§11 the hash reads only the metric's settings");
		const ok = { approved: 1, definition_version: 2, settings_hash: C.settingsHashFor("fuel_savings", { baselineMpg: 6.5 }) };
		t(C.approvalIsValid(ok, "fuel_savings", { baselineMpg: 6.5 }) === true, "§11 a current approval is valid");
		t(C.approvalIsValid({ ...ok, definition_version: 0 }, "fuel_savings", { baselineMpg: 6.5 }) === false, "§11 an approval of an earlier definition lapses");
		t(C.approvalIsValid(ok, "fuel_savings", { baselineMpg: 7 }) === false, "§11 an approval lapses when a setting it used changes");
		t(C.approvalIsValid({ ...ok, approved: 0 }, "fuel_savings", { baselineMpg: 6.5 }) === false && C.approvalIsValid(null, "fuel_savings", {}) === false
			&& C.approvalIsValid(ok, "zed_unknown", {}) === false, "§11 unapproved, missing or unknown is not valid");
	}

	// §12 buildKpiResponse
	let response;
	{
		const settings = { aiDispatchStart: null, dedicatedStart: "2026-08-30", baselineMpg: 6.5, recipients: ["ops@example.invalid"] };
		const snapshots = out.metrics.filter((m) => m.key !== "dispatch_calls").map((m) => ({
			day: AS_OF, metric_key: m.key, value: m.value, display: m.display, status: m.status, confidence: m.confidence,
			definition_version: 1, computed_at: "2026-10-09 08:00:00",
			payload: JSON.stringify({ current: m.current, totals: m.totals, comparisons: m.comparisons, beforeAfter: m.beforeAfter,
				coverage: m.coverage, warnings: m.warnings, assumptions: m.assumptions, breakdown: m.breakdown, missingReason: m.missingReason,
				loadIds: ["LOAD-SENTINEL-77"] }),
		}));
		snapshots.find((s) => s.metric_key === "automated_tasks").payload = "{";
		snapshots.push({ day: AS_OF, metric_key: "zed_unknown_metric", value: 1, display: "1", status: "ok", confidence: "high", definition_version: 1, payload: "{}" });
		const series = out.metrics.flatMap((m) => m.series.map((s) => ({ metric_key: m.key, period: s.period, value: s.value, display: s.display, coverage: s.coverage }))).reverse();
		const approvals = [
			{ metric_key: "loads_delivered", approved: 1, definition_version: 1, settings_hash: "", approved_by: "super_admin", approved_at: "2026-10-09 12:00:00" },
			{ metric_key: "fuel_savings", approved: 1, definition_version: 2, settings_hash: C.settingsHashFor("fuel_savings", { baselineMpg: 6 }), approved_by: "super_admin", approved_at: "2026-10-08T12:00:00Z" },
			{ metric_key: "revenue", approved: 1, definition_version: 0, settings_hash: "", approved_by: "super_admin", approved_at: "2026-10-01T12:00:00Z" },
			{ metric_key: "co2_tonnes", approved: 0, definition_version: 2, settings_hash: "", approved_by: null, approved_at: null },
		];
		const job = { enabled: { snapshot: true, digest: true }, lastRun: { id: 3, kind: "nightly", status: "ok", startedAt: "2026-10-09T08:00:00Z", finishedAt: "2026-10-09T08:00:04Z", durationMs: 4000, errors: [] } };
		response = M.buildKpiResponse({ asOfDay: AS_OF, timeZone: "America/New_York", job, settings, derived: out.derived, snapshots, series, approvals, generatedAt: "2026-10-09T13:00:00Z", defaultRecipientConfigured: true });
		const rm = (key) => response.metrics.find((m) => m.key === key);
		t(response.asOfDay === AS_OF && response.timeZone === "America/New_York" && response.generatedAt === "2026-10-09T13:00:00Z", "§12 header fields");
		t(response.job.enabled.snapshot === true && response.job.lastRun.id === 3 && response.job.snapshotSchedule === "Daily at 4:00 AM Eastern"
			&& response.job.preview.status === "pending", "§12 job passes through over the defaults");
		t(response.settings.aiDispatchStart.value === "2026-04-09" && response.settings.aiDispatchStart.source === "derived" && /from 2026-04-09/.test(response.settings.aiDispatchStart.evidence),
			"§12 the derived AI start and its evidence", JSON.stringify(response.settings.aiDispatchStart));
		t(response.settings.dedicatedStart.value === "2026-08-30" && response.settings.dedicatedStart.source === "admin" && response.settings.baselineMpg === 6.5
			&& response.settings.recipients.length === 1 && response.settings.defaultRecipientConfigured === true, "§12 settings block");
		const adminAi = M.buildKpiResponse({ asOfDay: AS_OF, settings: { aiDispatchStart: "2026-05-01" }, derived: out.derived, snapshots: [], series: [], approvals: [] });
		t(adminAi.settings.aiDispatchStart.value === "2026-05-01" && adminAi.settings.aiDispatchStart.source === "admin", "§12 an admin AI start is source admin");
		t(JSON.stringify(response.metrics.map((m) => m.key)) === JSON.stringify(C.METRIC_KEYS), "§12 every catalog metric, in order, and no unknown key");
		const ld = rm("loads_delivered");
		t(ld.approval.approved === true && ld.approval.by === "super_admin" && ld.approval.at === "2026-10-09T12:00:00Z" && ld.approval.stale === false, "§12 a valid approval", JSON.stringify(ld.approval));
		t(rm("fuel_savings").approval.approved === false && rm("fuel_savings").approval.stale === true, "§12 an approval under another baseline is stale, not approved");
		t(rm("revenue").approval.approved === false && rm("revenue").approval.stale === true, "§12 an approval of an earlier definition is stale, not approved");
		t(rm("co2_tonnes").approval.approved === false && rm("co2_tonnes").approval.stale === false && rm("ai_tasks").approval.approved === false, "§12 unapproved and never-approved");
		t(ld.value === 6 && ld.display === "6" && ld.current.label === "September 2026" && ld.computedDay === AS_OF && ld.series.length === 19
			&& ld.series[0].period === "2025-04", "§12 stored values, current and series (sorted) come back");
		t(ld.label === "Loads delivered" && ld.unit === "count" && ld.kind === "real" && ld.group === "volume" && ld.definitionVersion === 1, "§12 catalog fields merged");
		const est = rm("freight_tons_estimated");
		t(est.assumptions[0] === C.metricByKey("freight_tons_estimated").assumptions[0] && est.assumptions.some((s) => /per load, from 36 loads/.test(s)), "§12 catalog and runtime assumptions merged");
		t(rm("on_time_rate").warnings.includes(M.ON_TIME_WARNING), "§12 warnings come back");
		const dc = rm("dispatch_calls");
		t(dc.status === "missing" && dc.missingReason === "No snapshot yet" && dc.value === null && dc.confidence === "none" && dc.computedDay === null, "§12 no snapshot: missing, No snapshot yet");
		const at = rm("automated_tasks");
		t(at.status === "ok" && Array.isArray(at.totals) && at.totals.length === 0 && at.breakdown === null, "§12 a broken payload reads as empty, without throwing");
		const old = M.buildKpiResponse({ asOfDay: AS_OF, settings, derived: out.derived, snapshots: [{ ...snapshots[0], definition_version: 0 }], series: [], approvals: [] });
		t(old.metrics[0].warnings.some((w) => /earlier definition/.test(w)), "§12 a snapshot of an earlier definition says so");
		const big = out.metrics.map((m) => Buffer.byteLength(JSON.stringify({ current: m.current, totals: m.totals, comparisons: m.comparisons, beforeAfter: m.beforeAfter,
			coverage: m.coverage, warnings: m.warnings, assumptions: m.assumptions, breakdown: m.breakdown, missingReason: m.missingReason }), "utf8"));
		t(Math.max(...big) <= 4096, "§12 every payload fits in 4 KB", `largest ${Math.max(...big)} bytes`);
		const empty = M.computeKpis({ asOfDay: AS_OF });
		t(empty.errors.length === 0 && empty.metrics.length === 21 && empty.metrics.every((m) => m.status === (m.key === "dispatch_calls" ? "not_tracked" : "missing")),
			"§12 no inputs at all: every metric missing, nothing thrown", JSON.stringify(empty.metrics.filter((m) => m.status !== "missing").map((m) => m.key)));
		t(out.errors.length === 0 && out2.errors.length === 0, "§12 no metric failed on the fixtures", JSON.stringify(out.errors));
	}

	// §13 nothing identifying leaves
	{
		const leaks = (o) => /sentinel/i.test(JSON.stringify(o));
		t(!leaks(out) && !leaks(out2), "§13 computeKpis output holds no load id, driver key or truck id");
		t(!leaks(response), "§13 the response holds none either (an extra payload key is never read)");
	}

	// §15 weekly figures (R16)
	{
		const W = (o) => ({ ...world(o), weekly: true });
		let wk;
		let wk31;
		let thinOut;
		try {
			wk = M.computeKpis(W());
			wk31 = M.computeKpis(W({ asOfDay: "2026-10-31" }));
			thinOut = M.computeKpis(W({ unpaid: "2026-09-29" }));
		} catch (e) {
			t(false, "§15 computeKpis runs with weekly: true", e && e.message);
			return r;
		}
		const wOf = (o, key) => (get(o, key) || {}).weekly || {};
		const rowsOf = (o, key) => (Array.isArray(wOf(o, key).rows) ? wOf(o, key).rows : []);
		const ws = typeof M.weekStartOf === "function" ? M.weekStartOf : () => null;
		const wl = typeof M.weekLabel === "function" ? M.weekLabel : () => null;
		t(typeof M.weekStartOf === "function" && typeof M.weekLabel === "function", "§15 weekStartOf() and weekLabel() are exported");
		t(ws("2026-10-03") === "2026-10-03" && ws("2026-10-09") === "2026-10-03" && ws("2026-10-04") === "2026-10-03" && ws("2026-10-10") === "2026-10-10",
			"§15 a Saturday starts a week and a Friday ends it");
		t(ws("2026-03-08") === "2026-03-07" && ws("2026-11-01") === "2026-10-31", "§15 the DST Sundays stay in their Saturday's week");
		t(ws("2027-01-01") === "2026-12-26" && ws("2026-12-31") === "2026-12-26" && ws("2027-01-02") === "2027-01-02", "§15 a week across the year end is one week");
		t(wl("2026-10-17", "2026-10-23") === "Oct 17-23, 2026" && wl("2026-10-31", "2026-11-06") === "Oct 31-Nov 6, 2026"
			&& wl("2026-12-26", "2027-01-01") === "Dec 26, 2026-Jan 1, 2027" && wl("2026-10-31", "2026-10-31") === "Oct 31, 2026",
		"§15 week labels", JSON.stringify([wl("2026-10-17", "2026-10-23"), wl("2026-10-31", "2026-11-06"), wl("2026-12-26", "2027-01-01")]));

		// The series: 13 complete weeks, oldest first, then the week to date.
		const ld = rowsOf(wk, "loads_delivered");
		const starts = [];
		for (let i = 13; i >= 0; i--) starts.push(dayAdd("2026-10-03", -7 * i));
		t(wOf(wk, "loads_delivered").mode === "weekly" && ld.length === 14 && JSON.stringify(ld.map((x) => x.weekStart)) === JSON.stringify(starts),
			"§15 13 complete weeks plus the week to date, oldest first", JSON.stringify(ld.map((x) => x.weekStart)));
		t(ld.length === 14 && ld.slice(0, 13).every((x) => x.partial === false && x.weekEnd === dayAdd(x.weekStart, 6) && x.to === x.weekEnd && weekday(x.weekStart) === 6 && x.vs),
			"§15 each complete week runs Saturday to Friday and carries its comparison");
		const open = ld[13] || {};
		t(open.partial === true && open.to === AS_OF && open.weekStart === "2026-10-03" && open.label === "Oct 3-9, 2026 (to date)" && open.vs === null,
			"§15 the week to date runs to the as-of day, says so, and is never compared", JSON.stringify(open));
		t(ld[12] && ld[12].label === "Sep 26-Oct 2, 2026", "§15 a week crossing a month end is one week", ld[12] && ld[12].label);

		// Each week is the sum of its days, from the fixture directly.
		const fx = world();
		const isDel = (l) => /^(delivered|completed|pod received)$/i.test(String(l.status).trim());
		const live = fx.loads.filter((l) => !/^(cancel|canceled|cancelled)$/i.test(String(l.status).trim()) && l.day);
		const expLd = (w) => { const rows = live.filter((l) => l.day >= w.weekStart && l.day <= w.to); return rows.length ? rows.filter(isDel).length : null; };
		t(ld.length === 14 && ld.every((x) => x.value === expLd(x)), "§15 loads delivered: each week counts its days' deliveries (cancelled rows out)",
			JSON.stringify(ld.map((x) => [x.weekStart, x.value, expLd(x)])));
		const rv = rowsOf(wk, "revenue");
		const expRv = (w) => {
			const d = live.filter((l) => isDel(l) && l.day >= w.weekStart && l.day <= w.to && l.revenue > 0);
			return d.length ? Math.round(d.reduce((s, l) => s + l.revenue, 0) * 100) / 100 : null;
		};
		t(rv.length === 14 && rv.every((x) => (x.value === null ? expRv(x) === null : close(x.value, expRv(x), 0.001))),
			"§15 revenue: each week adds its delivered loads' Payment (cancelled and dropped rows out)", JSON.stringify(rv.map((x) => [x.weekStart, x.value, expRv(x)])));
		const md = rowsOf(wk, "miles_driven");
		t(md.length === 14 && md.every((x) => close(x.value, Math.round(eldMilesIn(x.weekStart, x.to) * 10) / 10, 0.001)),
			"§15 miles driven: each week adds its ELD days", JSON.stringify(md.map((x) => [x.weekStart, x.value])));

		// M1: an ELD row counts in the week of its stored (truck-local) day.
		const eldX = W();
		eldX.eldDaily = eldX.eldDaily.concat([{ day: "2026-10-03", truckId: TRUCK(1), miles: 777 }]);
		const mdX = rowsOf(M.computeKpis(eldX), "miles_driven");
		t(mdX.length === 14 && md.length === 14 && close(mdX[13].value, md[13].value + 777, 0.001) && mdX[12].value === md[12].value,
			"§15 an ELD row on a Saturday stays in that Saturday's week: its stored day, never converted", JSON.stringify([mdX[12], mdX[13]]));

		// Parity: with the as-of day 2026-10-31, the 14 weeks are exactly August to October.
		const r31 = rowsOf(wk31, "loads_delivered");
		t(r31.length === 14 && r31[0].weekStart === "2026-08-01" && r31[13].to === "2026-10-31", "§15 as of 2026-10-31 the 14 weeks cover August 1 to October 31");
		const TOL = { count: 0, usd: 0.2, lb_tons: 1, t_co2: 1, miles: 1 };
		for (const key of ["loads_delivered", "revenue", "miles_driven", "freight_tons_stated", "freight_tons_estimated", "co2_tonnes", "ai_tasks", "automated_tasks"]) {
			const weeks = rowsOf(wk31, key).reduce((s, x) => s + (x.value || 0), 0);
			const months = ["2026-08", "2026-09", "2026-10"].reduce((s, p) => s + ((ser(get(wk31, key), p) || {}).value || 0), 0);
			t(rowsOf(wk31, key).length === 14 && Math.abs(weeks - months) <= TOL[C.metricByKey(key).unit] + 1e-9,
				`§15 parity: ${key}'s weeks add up to its August-October months`, `${weeks} vs ${months}`);
		}

		// Before the records, gaps, and a week that straddles the first record.
		const em = rowsOf(M.computeKpis(W({ asOfDay: "2026-07-10" })), "miles_driven");
		const straddle = em.find((x) => x.weekStart === "2026-05-23");
		t(em.length === 14 && em.filter((x) => x.to < "2026-05-28").every((x) => x.value === null && x.display === "No data") && straddle && straddle.value === 800,
			"§15 weeks before the ELD records read No data; the week holding the first record is measured from it", JSON.stringify(straddle));
		const gl = rowsOf(M.computeKpis(W({ asOfDay: "2026-01-09" })), "loads_delivered");
		const dec = gl.find((x) => x.weekStart === "2025-12-06");
		const oct = gl.find((x) => x.weekStart === "2025-10-11");
		t(dec && dec.value === null && dec.display === "No records" && oct && oct.value === 0 && oct.display === "0",
			"§15 a week with no rows reads No records; a week with rows but no delivery reads 0", JSON.stringify([dec, oct]));

		// Comparisons: last week against the week before, under the monthly coverage rule.
		const cur = rv[12] || {};
		t(cur.vs && cur.vs.kind === "wow" && cur.vs.status === "ok" && cur.vs.label === "vs Sep 19-25" && close(cur.vs.value, rv[12].value) && close(cur.vs.baseValue, rv[11].value),
			"§15 revenue: last week compared with the week before", JSON.stringify(cur.vs));
		const thin = rowsOf(thinOut, "revenue");
		t(thin[12] && thin[12].coverage === 0.5 && thin[12].vs && thin[12].vs.status === "withheld" && thin[12].vs.deltaPct === null,
			"§15 a comparison is withheld when a week's revenue coverage is under 90%", JSON.stringify(thin[12]));
		const ldThin = rowsOf(thinOut, "loads_delivered");
		t(ldThin[12] && ldThin[12].vs && ldThin[12].vs.status === "ok", "§15 ...while a metric without the coverage rule still compares");
		// L1: only the week before is thin (Sep 19-25, one of its two loads unpaid).
		const thinBase = rowsOf(M.computeKpis(W({ unpaid: "2026-09-21" })), "revenue");
		t(thinBase[11] && thinBase[11].coverage === 0.5 && thinBase[12] && thinBase[12].coverage === 1 && thinBase[12].vs && thinBase[12].vs.status === "withheld" && thinBase[12].vs.deltaPct === null,
			"§15 L1: a comparison is withheld when only the week before is under 90%", JSON.stringify(thinBase[12] && thinBase[12].vs));

		// L2: a load on a week's Saturday and one on its Friday count in that week.
		const edge = W();
		edge.loads.push(load("2026-09-19", "Delivered", { id: "LOAD-SENTINEL-SAT", driver: DRIVER("c"), revenue: 1111 }), load("2026-09-25", "Delivered", { id: "LOAD-SENTINEL-FRI", driver: DRIVER("d"), revenue: 2222 }));
		const edgeOut = M.computeKpis(edge);
		const edgeLive = edge.loads.filter((l) => !/^(cancel|canceled|cancelled)$/i.test(String(l.status).trim()) && l.day);
		const edgeLd = (w) => { const rows = edgeLive.filter((l) => l.day >= w.weekStart && l.day <= w.to); return rows.length ? rows.filter(isDel).length : null; };
		const edgeRv = (w) => {
			const d = edgeLive.filter((l) => isDel(l) && l.day >= w.weekStart && l.day <= w.to && l.revenue > 0);
			return d.length ? Math.round(d.reduce((s, l) => s + l.revenue, 0) * 100) / 100 : null;
		};
		const eLd = rowsOf(edgeOut, "loads_delivered");
		const eRv = rowsOf(edgeOut, "revenue");
		t(eLd.length === 14 && eLd.every((x) => x.value === edgeLd(x)) && eLd[11].value === 4,
			"§15 L2: a Saturday load and a Friday load count in their own week (loads)", JSON.stringify(eLd.slice(10, 13).map((x) => [x.weekStart, x.value, edgeLd(x)])));
		t(eRv.length === 14 && eRv.every((x) => (x.value === null ? edgeRv(x) === null : close(x.value, edgeRv(x), 0.001))) && close(eRv[11].value, edgeRv(eRv[11]), 0.001),
			"§15 L2: ...and their Payment in that week's revenue", JSON.stringify(eRv.slice(10, 13).map((x) => [x.weekStart, x.value, edgeRv(x)])));

		// Trucks in fleet: each week's Friday count; this week's is today's.
		const ft = rowsOf(wk, "fleet_trucks");
		t(ft.length === 14 && ft[12].value === 4 && ft[13].value === 3 && ft[13].partial === true && ft[12].vs && ft[12].vs.label === "vs Sep 19-25",
			"§15 trucks in fleet: the Friday count, and today's for this week", JSON.stringify(ft.slice(11)));

		// Which metrics are weekly.
		for (const key of ["fuel_mpg", "fuel_savings", "paid_mile_share", "unloaded_miles"]) {
			const b = wOf(wk, key);
			t(b.mode === "monthly_only" && typeof b.reason === "string" && /^Monthly only: /.test(b.reason) && !("rows" in b),
				`§15 ${key} is monthly only, with its reason and no weekly rows`, JSON.stringify(b));
		}
		t(wOf(wk, "dispatch_calls").mode === "not_tracked" && !("rows" in wOf(wk, "dispatch_calls")), "§15 dispatch calls: not tracked, no weekly rows");
		const weeklyKeys = C.METRIC_KEYS.filter((k) => wOf(wk, k).mode === "weekly");
		t(weeklyKeys.length === 16, "§15 16 of the 21 metrics are weekly", weeklyKeys.join());
		t(rowsOf(wk, "paid_miles").length === 14 && rowsOf(wk, "paid_miles").every((x) => x.value === null),
			"§15 a weekly metric with no figure this run still has its 14 weeks, none a number");

		// Off is today: weekly only for exactly true, nothing monthly changed.
		const off = M.computeKpis(world());
		const strict = [false, "true", 1, "yes"].map((v) => M.computeKpis({ ...world(), weekly: v }));
		t(strict.every((o) => JSON.stringify(o) === JSON.stringify(off)) && !/"weekly"/.test(JSON.stringify(off)),
			"§15 weekly only for exactly true: false, \"true\", 1 and \"yes\" leave the output with no weekly field");
		const strip = (o) => ({ ...o, metrics: o.metrics.map((m) => { const { weekly: _w, ...rest } = m; return rest; }) });
		t(JSON.stringify(strip(wk)) === JSON.stringify(off), "§15 weekly figures change nothing monthly: the rest of the output equals the weekly-off run");
		t(!/sentinel/i.test(JSON.stringify(wk)) && !/sentinel/i.test(JSON.stringify(wk31)), "§15 nothing identifying in the weekly rows");
		const pinned = [off, out2, M.computeKpis({ asOfDay: AS_OF }), response].map(withoutNew);
		const digest = crypto.createHash("sha256").update(JSON.stringify(pinned)).digest("hex");
		t(digest === BASE_DIGEST, "§15 with weekly off, computeKpis() and buildKpiResponse() are byte for byte the base's (pinned)", digest);

		// buildKpiResponse(): the weekly block from stored rows, only with weekly: true.
		const stored = (o) => o.metrics.flatMap((m) => (m.weekly && m.weekly.mode === "weekly" ? m.weekly.rows : []).map((x) => ({
			metric_key: m.key, week_start: x.weekStart, week_end: x.weekEnd, to_day: x.to, partial: x.partial ? 1 : 0, label: x.label, value: x.value,
			display: x.display, coverage: x.coverage, vs_label: x.vs ? x.vs.label : null, vs_display: x.vs ? x.vs.display : null,
			vs_status: x.vs ? x.vs.status : null, computed_at: "2026-10-09T08:00:00.000Z", extra: "LOAD-SENTINEL-77",
		}))).reverse();
		const baseArgs = { asOfDay: AS_OF, timeZone: "America/New_York", settings: { recipients: [] }, derived: out.derived, snapshots: [], series: [], approvals: [], generatedAt: "2026-10-09T13:00:00Z" };
		const plain = M.buildKpiResponse(baseArgs);
		t(JSON.stringify(M.buildKpiResponse({ ...baseArgs, weekly: "true", weeklyRows: stored(wk) })) === JSON.stringify(plain) && !("weekly" in plain),
			"§15 buildKpiResponse(): without weekly: true, stored weekly rows are never read");
		const unknownRow = { metric_key: "zed_unknown", week_start: "2026-10-03", week_end: "2026-10-09", to_day: "2026-10-09", partial: 1, label: "x", value: 1, display: "1", coverage: null, vs_label: null, vs_display: null, vs_status: null };
		const resp = M.buildKpiResponse({ ...baseArgs, weekly: true, weeklyRows: stored(thinOut).concat([unknownRow]) });
		const rw = (key) => ((resp.metrics || []).find((m) => m.key === key) || {}).weekly || {};
		t(resp.weekly && resp.weekly.weekRule === C.WEEK_RULE && resp.weekly.approvalNote === "This approval also covers its weekly figures."
			&& /Saturday to Friday/.test(C.WEEK_RULE) && /each truck's local day/.test(C.WEEK_RULE), "§15 the answer names the week rule and the approve dialog's sentence", JSON.stringify(resp.weekly));
		const lw = rw("loads_delivered");
		t(lw.mode === "weekly" && lw.weekRule === C.WEEK_RULE && Array.isArray(lw.series) && lw.series.length === 14 && lw.series[0].weekStart === "2026-07-04"
			&& lw.current && lw.current.weekStart === "2026-09-26" && lw.toDate && lw.toDate.partial === true && lw.toDate.to === AS_OF,
		"§15 the weekly block from stored rows, oldest first: last week and this week so far", JSON.stringify({ c: lw.current, d: lw.toDate }));
		t(lw.series && lw.series[0] && JSON.stringify(Object.keys(lw.series[0])) === JSON.stringify(["weekStart", "weekEnd", "to", "label", "value", "display", "coverage", "partial"]),
			"§15 a week row carries exactly its fields");
		t(lw.comparison && lw.comparison.kind === "wow" && lw.comparison.label === "vs Sep 19-25" && lw.comparison.status === "ok" && lw.comparison.note === "",
			"§15 the comparison is last week's stored one", JSON.stringify(lw.comparison));
		const rvw = rw("revenue");
		t(rvw.comparison && rvw.comparison.status === "withheld" && rvw.comparison.display === "Not available" && /90%/.test(rvw.comparison.note),
			"§15 a withheld comparison carries its note", JSON.stringify(rvw.comparison));
		t(rw("fuel_mpg").mode === "monthly_only" && /^Monthly only/.test(rw("fuel_mpg").reason) && !("series" in rw("fuel_mpg")) && rw("dispatch_calls").mode === "not_tracked",
			"§15 a monthly-only or not-tracked metric's block is its reason");
		t(!/sentinel/i.test(JSON.stringify(resp)) && !(resp.metrics || []).some((m) => m.key === "zed_unknown"), "§15 only the named columns of known metrics are read from a stored row");
		const none = M.buildKpiResponse({ ...baseArgs, weekly: true, weeklyRows: [] });
		const nw = ((none.metrics || []).find((m) => m.key === "loads_delivered") || {}).weekly || {};
		t(nw.mode === "weekly" && Array.isArray(nw.series) && nw.series.length === 0 && nw.current === null && nw.toDate === null && nw.comparison === null,
			"§15 before the first weekly run: an empty block, nothing computed", JSON.stringify(nw));
	}

	// §16 R4: the Monday email's fields, L5 and L6.
	{
		const W = (o) => ({ ...world(o), weekly: true });
		const SINCE = "2026-10-05T12:00:00.000Z";
		let wk;
		let wkYear;
		let wkGap;
		try {
			wk = M.computeKpis(W());
			wkYear = M.computeKpis(W({ asOfDay: "2027-01-08" }));
			wkGap = M.computeKpis(W({ asOfDay: "2026-01-09" }));
		} catch (e) {
			t(false, "§16 computeKpis runs with weekly: true", e && e.message);
			return r;
		}
		const baseArgs = { asOfDay: AS_OF, timeZone: "America/Chicago", settings: { recipients: [] }, derived: wk.derived, snapshots: [], series: [], approvals: [], generatedAt: "2026-10-09T13:00:00Z" };
		const on = (over) => M.buildKpiResponse({ ...baseArgs, weekly: true, weeklyRows: storedWeekly(wk), weeklySince: SINCE, ...(over || {}) });
		const wOf = (resp, key) => (((resp.metrics || []).find((m) => m.key === key) || {}).weekly) || {};
		const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

		// Last week and the week before, from the stored rows.
		const resp = on();
		const top = resp.weekly || {};
		t(same(Object.keys(top), ["weekRule", "approvalNote", "since", "lastWeek", "weekBefore"]) && top.since === SINCE,
			"§16 the answer's weekly fields: the week rule, the approve sentence, kpi.weekly_since, last week and the week before", JSON.stringify(Object.keys(top)));
		t(/^Weeks run Saturday to Friday, the same week as the drivers' turns and their invoices\. Load dates use the US Central calendar; /.test(top.weekRule || ""),
			"§16 the week rule's first sentence names the drivers' turns and their invoices, then the business calendar", top.weekRule);
		t(same(top.lastWeek, { weekStart: "2026-09-26", weekEnd: "2026-10-02", label: "Sep 26-Oct 2, 2026", shortLabel: "Sep 26-Oct 2" }),
			"§16 last week is the last complete stored week, labelled by the server", JSON.stringify(top.lastWeek));
		t(same(top.weekBefore, { weekStart: "2026-09-19", weekEnd: "2026-09-25", label: "Sep 19-25, 2026", shortLabel: "Sep 19-25" }),
			"§16 the week before is the stored week just before it", JSON.stringify(top.weekBefore));
		const lw = wOf(resp, "loads_delivered");
		t(same(Object.keys(lw), ["mode", "weekRule", "series", "current", "previous", "toDate", "comparison"]) && lw.previous && same(lw.previous, lw.series[11]) && same(lw.current, lw.series[12])
			&& lw.previous.partial === false, "§16 each weekly metric's previous is its stored row of the week before, next to current", JSON.stringify(lw.previous));
		t("previous" in lw && !("previous" in wOf(resp, "fuel_mpg")) && !("previous" in wOf(resp, "dispatch_calls")), "§16 a monthly-only or not-tracked block has no previous");
		const ye = M.buildKpiResponse({ ...baseArgs, asOfDay: "2027-01-08", weekly: true, weeklyRows: storedWeekly(wkYear), weeklySince: SINCE });
		t(ye.weekly && same(ye.weekly.lastWeek, { weekStart: "2026-12-26", weekEnd: "2027-01-01", label: "Dec 26, 2026-Jan 1, 2027", shortLabel: "Dec 26-Jan 1" })
			&& same(ye.weekly.weekBefore, { weekStart: "2026-12-19", weekEnd: "2026-12-25", label: "Dec 19-25, 2026", shortLabel: "Dec 19-25" })
			&& wOf(ye, "loads_delivered").previous && wOf(ye, "loads_delivered").previous.weekStart === "2026-12-19",
		"§16 a last week across the year end", JSON.stringify(ye.weekly && ye.weekly.lastWeek));
		const gap = M.buildKpiResponse({ ...baseArgs, asOfDay: "2026-01-09", weekly: true, weeklyRows: storedWeekly(wkGap), weeklySince: SINCE });
		const gp = wOf(gap, "loads_delivered").previous || {};
		t(gap.weekly && gap.weekly.lastWeek && gap.weekly.lastWeek.weekStart === "2025-12-27" && gp.weekStart === "2025-12-20" && gp.value === null && gp.display === "No records",
			"§16 a week with no figure is the week before as stored: \"No records\", never 0", JSON.stringify(gp));
		const noLd = on({ weeklyRows: storedWeekly(wk).filter((x) => !(x.metric_key === "loads_delivered" && x.week_start === "2026-09-19")) });
		t(wOf(noLd, "loads_delivered").previous === null && noLd.weekly.weekBefore && wOf(noLd, "revenue").previous && wOf(noLd, "revenue").previous.weekStart === "2026-09-19",
			"§16 a metric with no stored row for the week before has previous null; the others keep theirs");
		const noWb = on({ weeklyRows: storedWeekly(wk).filter((x) => x.week_start !== "2026-09-19") });
		t(noWb.weekly.weekBefore === null && noWb.weekly.lastWeek && noWb.weekly.lastWeek.weekStart === "2026-09-26" && wOf(noWb, "revenue").previous === null,
			"§16 no stored week before at all: weekBefore null, and no previous is taken from an older week");

		// K29: an approval covers the weekly figures only when given at or after kpi.weekly_since.
		const ap = (key, at, extra) => ({ metric_key: key, approved: 1, definition_version: C.metricByKey(key).definitionVersion, settings_hash: "", approved_by: "super_admin", approved_at: at, ...(extra || {}) });
		const approvals = [
			ap("loads_delivered", SINCE), ap("revenue", "2026-10-05T11:59:59.999Z"), ap("miles_driven", "2026-10-06T08:00:00.000Z"),
			ap("on_time_rate", "2026-10-05 12:00:00"), ap("active_units", "2026-10-05 11:59:59"),
			ap("co2_tonnes", "2026-10-07T08:00:00.000Z", { definition_version: 0 }), ap("ai_tasks", "2026-10-07T08:00:00.000Z", { approved: 0 }),
		];
		const k = on({ approvals });
		const cov = (resp2, key) => ((resp2.metrics || []).find((m) => m.key === key) || {}).approval || {};
		t(cov(k, "loads_delivered").approved === true && cov(k, "loads_delivered").coversWeekly === true, "§16 K29: an approval given at kpi.weekly_since covers the weekly figures");
		t(cov(k, "revenue").approved === true && cov(k, "revenue").coversWeekly === false, "§16 K29: one given a millisecond before it does not; the monthly approval stands");
		t(cov(k, "miles_driven").coversWeekly === true, "§16 K29: one given after it does");
		t(cov(k, "on_time_rate").coversWeekly === true && cov(k, "active_units").coversWeekly === false, "§16 K29: a stored SQLite stamp is read as UTC, at and before");
		t(cov(k, "co2_tonnes").approved === false && cov(k, "co2_tonnes").coversWeekly === false && cov(k, "ai_tasks").coversWeekly === false && cov(k, "fleet_trucks").coversWeekly === false,
			"§16 K29: an invalid, unapproved or absent approval covers nothing");
		t((k.metrics || []).every((m) => typeof m.approval.coversWeekly === "boolean") && same(Object.keys(cov(k, "revenue")), ["approved", "by", "at", "stale", "coversWeekly"]),
			"§16 every metric's approval says whether it covers the weekly figures");
		const noSince = on({ approvals, weeklySince: null });
		const badSince = on({ approvals, weeklySince: "soon" });
		t((noSince.metrics || []).every((m) => m.approval.coversWeekly === false) && (badSince.metrics || []).every((m) => m.approval.coversWeekly === false)
			&& noSince.weekly.since === null && cov(noSince, "loads_delivered").approved === true, "§16 K29: no readable kpi.weekly_since, nothing covers the weekly figures");
		const off = M.buildKpiResponse({ ...baseArgs, approvals, weeklySince: SINCE, weeklyRows: storedWeekly(wk) });
		t(!("weekly" in off) && (off.metrics || []).every((m) => !("coversWeekly" in m.approval) && !("weekly" in m)), "§16 weekly off: no new field, whatever is passed");

		// L5: the stored rows are served only when their week to date runs to the answer's day.
		const later = on({ asOfDay: "2026-10-10" });
		const lb = wOf(later, "loads_delivered");
		t(later.weekly && later.weekly.lastWeek === null && later.weekly.weekBefore === null && later.weekly.since === SINCE
			&& C.METRIC_KEYS.filter((key) => wOf(later, key).mode === "weekly").every((key) => {
				const b = wOf(later, key);
				return b.series.length === 0 && b.current === null && b.previous === null && b.toDate === null && b.comparison === null;
			}), "§16 L5: rows from an earlier day's run are never served: every weekly block empty, no last week", JSON.stringify(lb));
		const mixed = storedWeekly(wk).map((x) => (x.metric_key === "revenue" && x.partial === 1 ? { ...x, to_day: "2026-10-08" } : x));
		t(on({ weeklyRows: mixed }).weekly.lastWeek === null, "§16 L5: one week to date from another day is enough to hold them all back");
		t(!!on().weekly.lastWeek && on().weekly.lastWeek.weekStart === "2026-09-26" && wOf(on(), "loads_delivered").series.length === 14, "§16 L5: rows from the answer's own day are served");

		// L6: a weekly failure leaves the metric's monthly figure and never fails the run.
		const strip = (m) => { const { weekly: _w, ...rest } = m || {}; return rest; };
		const throwing = (key, always) => {
			let calls = 0;
			return { ...C, weeklyModeOf: (k2) => { if (k2 === key && (always || calls++ === 0)) throw new Error("weekly failure under test"); return C.weeklyModeOf(k2); } };
		};
		const runOver = (cat) => {
			try {
				return compileLib("kpi-metrics.js", srcs.metrics, { "./kpi-catalog": cat }).computeKpis(W());
			} catch (e) {
				return { threw: e && e.message };
			}
		};
		const once = runOver(throwing("revenue", false));
		const onceRv = once.metrics ? get(once, "revenue") : null;
		t(onceRv && same(strip(onceRv), strip(get(wk, "revenue"))) && same(once.errors, [{ metric: "revenue", code: "KPI_WEEKLY_FAILED" }]),
			"§16 L6: a weekly failure leaves the monthly figure as it was and records a code", JSON.stringify(once.threw || once.errors));
		t(onceRv && onceRv.status !== "missing" && onceRv.weekly && onceRv.weekly.mode === "weekly" && onceRv.weekly.rows.length === 14 && onceRv.weekly.rows.every((x) => x.value === null && x.display === "Not available")
			&& same(get(once, "loads_delivered").weekly, get(wk, "loads_delivered").weekly), "§16 L6: ...its weeks read Not available, and every other metric's weeks are unchanged");
		const always = runOver(throwing("revenue", true));
		t(always.metrics && same(strip(get(always, "revenue")), strip(get(wk, "revenue"))) && same(get(always, "revenue").weekly, { mode: "weekly", rows: [] }),
			"§16 L6: a failure in the empty weeks too never fails the run", JSON.stringify(always.threw || (always.metrics && get(always, "revenue").weekly)));
		const shell = runOver(throwing("dispatch_calls", true));
		t(shell.metrics && same(strip(get(shell, "dispatch_calls")), strip(get(wk, "dispatch_calls"))) && same(shell.errors, [{ metric: "dispatch_calls", code: "KPI_WEEKLY_FAILED" }]),
			"§16 L6: a metric whose weekly block is only its reason fails safe too", JSON.stringify(shell.threw || shell.errors));
	}
	return r;
}

function record(results) {
	for (const x of results) {
		if (x.ok) pass++;
		else failures.push(x.name);
	}
}

// ── run ──────────────────────────────────────────────────────────────────────
const started = Date.now();
const real = battery(REAL);
const bySection = new Map();
for (const x of real) {
	const s = (x.name.match(/^§\d+/) || ["§?"])[0];
	if (!bySection.has(s)) bySection.set(s, { ok: 0, n: 0 });
	const e = bySection.get(s);
	e.n++;
	if (x.ok) e.ok++;
}
for (const [s, e] of bySection) console.log(`${s}: ${e.ok}/${e.n} checks`);
// Listed here as well as at the end, so they show even when a stale mutant
// anchor stops the run below.
for (const x of real) if (!x.ok) console.log(`  ✗ ${x.name}`);
record(real);

// §15 against a base checkout's lib/ itself, when one is named: the weekly-off
// output of both, byte for byte, on the same fixtures.
if (process.env.KPI_BASE_LIB) {
	const baseDir = path.resolve(process.env.KPI_BASE_LIB);
	const read = (f) => fs.readFileSync(path.join(baseDir, f), "utf8");
	const baseCat = compileLib("kpi-catalog.js", read("kpi-catalog.js"));
	const base = compileLib("kpi-metrics.js", read("kpi-metrics.js"), { "./kpi-catalog": baseCat });
	const both = [world(), world({ asOfDay: "2026-11-09" }), { asOfDay: AS_OF }, { ...world(), weekly: false }];
	const same = both.every((inputs) => JSON.stringify(withoutNew(base.computeKpis(inputs))) === JSON.stringify(withoutNew(REAL.metrics.computeKpis(inputs))));
	console.log(`§15 against ${baseDir}: weekly-off output ${same ? "identical" : "DIFFERS"}`);
	record([{ ok: same, name: "§15 the weekly-off output equals the named base's, byte for byte" }]);
}

// §14 MUTANTS: each must fail a check in the section that guards it.
console.log("\n§14 mutants");
const MUTANTS = [
	["delivered regex widened (/deliver/ matches Delivery Scheduled)", "§2", { metrics: [["const DELIVERED_STATUS_RE = /^(delivered|completed|pod received)$/i;", "const DELIVERED_STATUS_RE = /deliver|completed|pod received/i;"]] }],
	["cancelled rows kept", "§10", { metrics: [["const live = arr(input.loads).filter((l) => l && !DROPPED_STATUS_RE.test(trimmed(l.status)));", "const live = arr(input.loads).filter((l) => l);"]] }],
	["expense insights counted as hours saved", "§10", { metrics: [["f.kind === RATECON_TASK || f.kind === RECEIPT_TASK", "true"]] }],
	["hours saved shown as one number", "§10", { metrics: [["return `${fixed(value, digits)} to ${fixed(high, digits)} hours`;", "return `${fixed(value, digits)} hours`;"]] }],
	["YoY on a zero base", "§1", { metrics: [["if (v == null || b == null || b === 0) {", "if (v == null || b == null) {"]] }],
	["gap months read as 0", "§2", { metrics: [["if (!m.rows) return { value: null, display: NO_RECORDS, coverage, present: false };", "if (!m.rows) return { value: 0, display: formatDisplay(unit, 0), coverage, present: true };"]] }],
	["2,204.6 lb per ton", "§3", { metrics: [["return lb / catalog.LB_PER_TON;", "return lb / 2204.6;"]] }],
	["a $0 Payment counted as a revenue figure", "§4", { metrics: [["revenue: delivered && isNum(l.revenue) && l.revenue > 0 ? l.revenue : null,", "revenue: delivered && isNum(l.revenue) ? l.revenue : null,"]] }],
	["comparisons ignore month coverage", "§4", { metrics: [["if (isNum(spec.minCompareCoverage) && !cells.every(", "if (false && !cells.every("]] }],
	["CO2 factor 10.21", "§9", { metrics: [["const kgPerGallon = catalog.CO2_KG_PER_GALLON_DIESEL;", "const kgPerGallon = 10.21;"]] }],
	["rejected receipts counted", "§9", { metrics: [["String(r.status == null ? \"\" : r.status) !== \"Rejected\"", "true"]] }],
	["$/gal over all spend", "§9", { metrics: [["const pricePerGallon = fw.spendGal / fw.gal;", "const pricePerGallon = fw.spendAll / fw.gal;"]] }],
	["fuel savings computed without a baseline", "§9", { metrics: [["if (!hasBaseline) return missingResult(", "if (false) return missingResult("]] }],
	["fuel savings sign flipped", "§9", { metrics: [["return (fw.miles / baseline - fw.gal) * pricePerGallon;", "return (fw.gal - fw.miles / baseline) * pricePerGallon;"]] }],
	["truck-days counted per row, not per distinct (truck, day)", "§5", { metrics: [["for (const td of truckDays.values()) {", "for (const td of eldRows) {"]] }],
	["paid-mile share shown with no load in scope (ELD miles alone)", "§6", { metrics: [["return start ? minDay([start, eldStart]) : null;", "return eldStart;"]] }],
	["today's Inactive applied to history", "§8", { metrics: [["return snapshots.has(day) ? snapshots.get(day) : fleetCount(day, false);", "return snapshots.has(day) ? snapshots.get(day) : fleetCount(day, true);"]] }],
	["before/after windows overlap on the event day", "§1", { metrics: [["const beforeTo = addDays(date, -1);", "const beforeTo = date;"]] }],
	["an approval survives a definition change", "§12", { catalog: [["\t\t&& row.definition_version === def.definitionVersion\n", ""]] }],
	["the rate con's weight before the details'", "§3", { metrics: [["return fromDetails || fromRatecon;", "return fromRatecon || fromDetails;"]] }],
	["a load id leaks into the breakdown", "§13", { metrics: [["display: formatDisplay(\"count\", undatedDelivered.length) }", "display: undatedDelivered.map((l) => l.loadId).join(\", \") }"]] }],
	["a driver key leaks into the breakdown", "§13", { metrics: [["display: formatDisplay(\"units\", drivers.size) }", "display: [...drivers].join(\", \") }"]] }],
	// R16: the weekly figures.
	["a Monday-based week", "§15", { metrics: [["return addDays(day, -((new Date(noon(day)).getUTCDay() + 1) % 7));", "return addDays(day, -((new Date(noon(day)).getUTCDay() + 6) % 7));"]] }],
	["ELD days converted to Eastern", "§15", { metrics: [[".map((r) => ({ truckId: trimmed(r.truckId), day: r.day, miles: r.miles }));", ".map((r) => ({ truckId: trimmed(r.truckId), day: new Date(r.day).toLocaleDateString(\"en-CA\", { timeZone }), miles: r.miles }));"]] }],
	["Friday left out of its week", "§15", { metrics: [["const weekEnd = addDays(weekStart, 6);", "const weekEnd = addDays(weekStart, 5);"]] }],
	["the week to date compared", "§15", { metrics: [["const vs = w.partial ? null : ", "const vs = "]] }],
	["the weekly coverage rule skipped", "§15", { metrics: [["if (isNum(min) && !(isNum(c.coverage) && c.coverage >= min)) {", "if (false) {"]] }],
	["a monthly-only metric given a series", "§15", { catalog: [["\tfuel_mpg: FUEL_MONTHLY,\n", ""]] }],
	["the flag read as any truthy value", "§15", { metrics: [["const weekly = input.weekly === true;", "const weekly = !!input.weekly;"]] }],
	["weekly figures folded into the monthly series", "§15", { metrics: [["\t\tif (block) res.weekly = block;\n",
		"\t\tif (block) { res.weekly = block; res.series = res.series.concat(block.rows.map((w) => ({ period: w.weekStart, value: w.value, display: w.display, coverage: w.coverage }))); }\n"]] }],
	["a stored weekly row read whole", "§15", { metrics: [["\t\t\trow: { weekStart: r.week_start, weekEnd: r.week_end, to: r.to_day,", "\t\t\trow: { ...r, weekStart: r.week_start, weekEnd: r.week_end, to: r.to_day,"]] }],
	// PR 1's review: L1's mutant C and L2's mutant A.
	["the week before's coverage ignored (L1)", "§15", { metrics: [["baseValue: side(base.c, flag), unit,", "baseValue: side(base.c, { blocked: false }), unit,"]] }],
	["the weekly measured window a day late (L2)", "§15", { metrics: [["c: cellOf(w.weekStart, w.to, w) }));", "c: cellOf(addDays(w.weekStart, 1), addDays(w.to, 1), w) }));"]] }],
	// R4: the Monday email's fields, L5 and L6.
	["stored rows served when they are not current (L5)", "§16", { metrics: [["const current = open.length > 0 && open.every((r) => r.to_day === asOfDay);", "const current = true;"]] }],
	["an approval covers the weekly figures whenever it is valid (K29)", "§16", { metrics: [["approval.coversWeekly = valid && Number.isFinite(sinceMs) && Date.parse(approval.at) >= sinceMs;", "approval.coversWeekly = valid;"]] }],
	["last week taken from the week to date", "§16", { metrics: [["for (const r of list) if (r.partial !== 1 && isDay(r.week_start)", "for (const r of list) if (isDay(r.week_start)"]] }],
	["the week before taken from any older stored week", "§16", { metrics: [["if (starts.has(addDays(latest, -7))) weekBefore = week(addDays(latest, -7));", "{ const older = [...starts].sort().filter((s2) => s2 < latest).pop(); if (older) weekBefore = week(older); }"]] }],
	["previous taken from the series' second-to-last row", "§16", { metrics: [["previous: before ? before.row : null,", "previous: weeks.length > 2 ? weeks[weeks.length - 3].row : null,"]] }],
	["a weekly failure blanks the monthly figure (L6)", "§16", { metrics: [["\t\tctx.weeklyFailed.add(key);\n\t\treturn weeklyShellSafe(key, ctx);", "\t\tthrow _e;"]] }],
	["the empty weeks unguarded (L6)", "§16", { metrics: [["\t\tfor (const m of metrics) if (!m.weekly) m.weekly = weeklyShellSafe(m.key, ctx);", "\t\tfor (const m of metrics) if (!m.weekly) m.weekly = weeklyShell(m.key, ctx);"]] }],
	["a weekly failure left out of the run's codes (L6)", "§16", { metrics: [["\t\tfor (const key of ctx.weeklyFailed) errors.push({ metric: key, code: WEEKLY_FAILED });\n", ""]] }],
];
for (const [name, section, edits] of MUTANTS) {
	let catalogSrc = SOURCES.catalog;
	let metricsSrc = SOURCES.metrics;
	for (const [from, to] of edits.catalog || []) catalogSrc = swap(catalogSrc, from, to);
	for (const [from, to] of edits.metrics || []) metricsSrc = swap(metricsSrc, from, to);
	let results;
	try {
		const cat = compileLib("kpi-catalog.js", catalogSrc);
		const met = compileLib("kpi-metrics.js", metricsSrc, { "./kpi-catalog": cat });
		results = battery({ metrics: met, catalog: cat }, { metrics: metricsSrc, catalog: catalogSrc });
	} catch (e) {
		results = [{ ok: false, name: `${section} the mutant threw: ${e && e.message}` }];
	}
	const caught = results.filter((x) => !x.ok && x.name.startsWith(section));
	const ok = caught.length > 0;
	if (ok) pass++; else failures.push(`MUTANT ${name}: not caught by ${section}`);
	console.log(`  ${ok ? "caught" : "MISSED"}  ${name}${ok ? ` (${section}: ${caught[0].name})` : ""}`);
}

const ms = Date.now() - started;
if (failures.length) {
	console.error(`\nFAILURES (${failures.length}):`);
	for (const f of failures) console.error(`  ✗ ${f}`);
	console.error(`\n${pass} passed, ${failures.length} failed (${ms} ms)`);
	process.exit(1);
}
console.log(`\n✓ ${pass} assertions passed (${ms} ms)`);
