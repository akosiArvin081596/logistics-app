"use strict";
// THE KPI CATALOG: the one list of the company KPIs the KPI bot computes, what
// each one means, and what it assumes. lib/kpi-metrics.js computes them, the
// nightly job stores them, GET /api/admin/kpis and the weekly digest show them,
// and an admin approves each one for public use.
//
// WHY THE DEFINITIONS LIVE HERE AND CARRY A VERSION. An approval says "this
// number, measured this way, may be published". When the way it is measured
// changes, the old approval no longer covers the new number, so it must lapse on
// its own: approvalIsValid() checks the approval row against the catalog's
// definitionVersion and against the settings the metric reads (settingsHashFor).
// Bump a metric's definitionVersion whenever its formula, its sources or its
// assumptions change in a way a reader of the number would care about.
//
// WHY "kind" IS PART OF THE DEFINITION. The digest and the admin page must never
// let an estimate read as a measurement: "real" is counted from records,
// "estimate" fills a gap with a stated assumption, "proxy" stands in for a
// figure the records cannot give, and "not_tracked" has no source at all.
//
// Pure: no I/O, no requires, no environment reads.

// The first month of every KPI series: the month the company's load records
// begin (the Job Tracking sheet's first delivered loads).
const KPI_SERIES_START = "2025-04";

// US short ton. Freight is quoted to customers in pounds; tons here are the
// 2,000 lb ton, never the 2,204.6 lb metric tonne.
const LB_PER_TON = 2000;

// Tailpipe CO2 from burning one US gallon of diesel, in kg. The EPA fact sheet
// "Greenhouse Gas Emissions from a Typical Passenger Vehicle" (EPA-420-F-23-014)
// gives 10,180 grams CO2 per gallon of diesel (checked 2026-10-09). The EPA
// Emission Factors Hub gives a slightly different figure (10.21); the fact sheet
// is the cited source, so a change of factor is a change of source and of
// co2_tonnes's definitionVersion.
const CO2_KG_PER_GALLON_DIESEL = 10.18;
const CO2_SOURCE = Object.freeze({
	label: "U.S. EPA, \"Greenhouse Gas Emissions from a Typical Passenger Vehicle\" (EPA-420-F-23-014): 10,180 grams CO2 per gallon of diesel",
	url: "https://www.epa.gov/greenvehicles/greenhouse-gas-emissions-typical-passenger-vehicle",
});

// Minutes of a person's work one AI task saves, low and high: the owner's figure
// (2027-01-02), not a measurement. A change of minutes is a change of
// ai_hours_saved's definitionVersion.
const AI_TASK_MINUTES = Object.freeze({ low: 5, high: 10 });
const AI_MINUTES_TEXT = `${AI_TASK_MINUTES.low} to ${AI_TASK_MINUTES.high} minutes`;

const KINDS = Object.freeze(["real", "estimate", "proxy", "not_tracked"]);
const UNITS = Object.freeze(["count", "usd", "lb_tons", "miles", "pct", "trucks", "units", "mpg", "gallons", "t_co2", "hours"]);
// Display groups, in the order the admin page and the digest show them.
const GROUPS = Object.freeze(["volume", "revenue", "operations", "fleet", "fuel", "automation"]);

// The settings a metric may read. Each is an admin setting stored in
// app_settings 'kpi.settings'; a metric lists the ones its number depends on in
// settingsUsed, and its approval lapses when any of them changes.
const SETTING_KEYS = Object.freeze(["aiDispatchStart", "dedicatedStart", "baselineMpg"]);

// The contract start (dedicatedStart) is a month or a day: 'YYYY-MM' (precision
// 'month', the contract month) from 2020-01 to 2100-12, or a real calendar date
// 'YYYY-MM-DD' (precision 'day') from 2020-01-01 to 2100-12-31. null for
// anything else. The AI dispatch start stays a full date only.
const SETTING_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const SETTING_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
function dedicatedStartPrecision(value) {
	if (typeof value !== "string") return null;
	if (SETTING_MONTH_RE.test(value)) return value >= "2020-01" && value <= "2100-12" ? "month" : null;
	if (!SETTING_DAY_RE.test(value) || value < "2020-01-01" || value > "2100-12-31") return null;
	const t = new Date(Date.UTC(+value.slice(0, 4), +value.slice(5, 7) - 1, +value.slice(8, 10), 12));
	return t.toISOString().slice(0, 10) === value ? "day" : null;
}

// The dating rule the R10 mile metrics share, word for word.
const MILES_DATING = "Paid and loaded miles are dated by the load's Completion Date (else its drop-off, else its pickup appointment), ELD miles by the day driven. A load that crosses a month end counts its miles in the month of its Completion Date.";
const MILES_TOTAL = "Total miles are every mile the fleet's ELD trucks drove in the period, as Miles driven (ELD) counts them.";
const MILES_SCOPE = "Only delivered loads whose truck has ELD records on the load's day are counted, so the loads and the total miles cover the same trucks.";

// definitionVersion starts at 1; pass a higher one when the metric's formula,
// sources or assumptions change (see the header).
function entry(key, label, kind, unit, group, definition, assumptions, settingsUsed, source, definitionVersion) {
	return Object.freeze({
		key,
		label,
		unit,
		kind,
		group,
		definition,
		definitionVersion: definitionVersion || 1,
		assumptions: Object.freeze(assumptions.slice()),
		source: source || null,
		settingsUsed: Object.freeze(settingsUsed.slice()),
	});
}

// Order matters: the API, the admin page and the digest list metrics in this order.
const METRICS = Object.freeze([
	entry("freight_tons_stated", "Freight moved (stated weights)", "real", "lb_tons", "volume",
		"Total weight of delivered loads whose load details or rate confirmation state a weight, in US tons of 2,000 lb.",
		[
			"Only loads that state a weight are counted; the coverage line shows how many do.",
			"A weight written in the load details is used first, then the weight on the load's rate confirmation.",
			"A document that states two different weights is left out rather than guessed.",
		], []),
	entry("freight_tons_estimated", "Freight moved (estimated, all loads)", "estimate", "lb_tons", "volume",
		"Stated freight weight plus an estimate for the delivered loads that state none, in US tons of 2,000 lb.",
		[
			"Loads with no stated weight are assumed to weigh the average of loads that state one.",
			"Shown only once at least 20 delivered loads state a weight.",
		], []),
	entry("loads_delivered", "Loads delivered", "real", "count", "volume",
		"Number of loads marked Delivered, Completed or POD Received, counted on their completion date, else their drop-off appointment, else their pickup appointment.",
		[
			"Cancelled and deleted loads are left out.",
			"Loads with no usable date are counted in the coverage line but left out of the months.",
			"Each Load ID counts once, as everywhere in the app. Before April 2026 the same Load ID sometimes appears on several delivered rows (often with different appointments), so 2025 may be undercounted.",
		], []),
	entry("revenue", "Gross load revenue", "real", "usd", "revenue",
		"Total of the Payment figure on each delivered load, before driver pay, fuel and other costs, counted in the month Loads delivered dates the load.",
		[
			"This is gross load revenue, not the Financials P&L: Financials dates revenue by the load's assigned date and keeps closed months as settled, so a month can differ.",
			"Invoice adjustments are not included; they change the invoice only.",
			"Each Load ID counts once. In 2025, rows that share a Load ID keep one row's Payment, and many 2025 rows have none, so 2025 revenue is incomplete.",
		], []),
	entry("miles_driven", "Miles driven (ELD)", "real", "miles", "operations",
		"Miles driven by the fleet's trucks, summed from their ELD odometer readings.",
		[
			"Covers only the days since ELD records began; earlier months show no data.",
		], []),
	entry("on_time_rate", "On-time deliveries", "real", "pct", "operations",
		"Share of delivered loads that reached the receiver by the appointment time, judged in the receiver's local time.",
		[
			"Arrival is the ELD arrival at the receiver, else the first geofence arrival; a status a driver sets by hand is not an arrival.",
			"A time window is judged against its end. Date-only and first-come appointments are judged by day only and are left out of the on-time rate.",
			"An appointment more than 3 days from the arrival is treated as misread and left out.",
		], []),
	entry("fleet_trucks", "Trucks in fleet", "real", "trucks", "fleet",
		"Trucks in the fleet on the day: in service by their service dates and not marked Inactive.",
		[
			"Past months count every truck whose service dates cover the month's last day, whatever its status is today.",
		], []),
	entry("active_units", "Active units (drivers with a delivered load)", "proxy", "units", "fleet",
		"Number of different drivers who delivered at least one load in the period.",
		[
			"Stands in for fleet size in the months before truck records began.",
			"Some 2025 driver entries may be partner carriers rather than LogisX drivers.",
		], []),
	// Version 2 (Personal receipts): the fuel metrics read the operational
	// receipt source, which leaves out what a driver bought for himself.
	entry("fuel_mpg", "Fleet fuel economy", "real", "mpg", "fuel",
		"ELD miles divided by the gallons on fuel receipts, over the months that have both.",
		[
			"Rejected receipts are left out, and only receipts that show gallons are counted; the coverage line shows how many do.",
			"Receipts dated before ELD records began are left out, so miles and gallons cover the same days.",
			"Fuel bought without a receipt, or on a receipt that shows no gallons, is missing from the gallons, which makes this figure read high.",
			"A receipt marked wholly Personal is left out; a partly Personal one keeps its gallons.",
		], [], null, 2),
	entry("fuel_savings", "Diesel dollars saved vs baseline", "estimate", "usd", "fuel",
		"Diesel spend saved compared with a truck at the baseline fuel economy driving the same miles.",
		[
			"Compared with a truck at the baseline MPG set on this page driving the same ELD miles, priced at the average $/gal actually paid.",
			"The $/gal counts only the company's dollars on a partly Personal receipt; a receipt marked wholly Personal is left out.",
		], ["baselineMpg"], null, 2),
	entry("co2_tonnes", "Carbon output (tailpipe CO2)", "real", "t_co2", "fuel",
		"Tailpipe carbon dioxide from the diesel on fuel receipts, in metric tonnes.",
		[
			"Tailpipe CO2 only, from receipt gallons; gallons for trailer refrigeration units on the same receipts are included.",
			"Fuel bought without a receipt, or on a receipt that shows no gallons, is missing, which makes this figure read low.",
			"A receipt marked wholly Personal is left out; a partly Personal one keeps its gallons.",
		], [], CO2_SOURCE, 2),
	entry("ai_tasks", "Tasks handled by AI", "real", "count", "automation",
		"Tasks an AI model handled: rate confirmations read from email into new loads, receipts read by AI, and AI expense insights and questions.",
		[
			"A load counts as read by AI when it came in through the email path, which leaves its Contract ID blank.",
		], []),
	entry("ai_hours_saved", "Hours saved by AI", "estimate", "hours", "automation",
		`Hours of work saved by two kinds of AI task: rate confirmations read from email into new loads, and receipts read by AI. Shown as a range, the number of tasks times ${AI_MINUTES_TEXT} each.`,
		[
			`Assumes each task would take a person ${AI_MINUTES_TEXT}, the owner's figure. It is an estimate, not a measurement.`,
			"Counts only rate confirmations read from email and receipts read by AI. Expense insights and questions are not counted, so this covers fewer tasks than Tasks handled by AI.",
			"A load counts as read by AI when it came in through the email path, which leaves its Contract ID blank.",
		], []),
	entry("automated_tasks", "Tasks handled by automation (rules, not AI)", "real", "count", "automation",
		"Tasks handled by fixed rules without AI: load status updates from the geofence and automatic invoice runs.",
		[], []),
	entry("dispatch_calls", "Dispatch calls handled by AI", "not_tracked", "count", "automation",
		"Dispatch phone calls answered by an AI agent.",
		[
			"No call or voice system records dispatch calls, so this cannot be measured yet.",
		], []),
	entry("truck_utilization", "Truck utilization (active days)", "real", "pct", "operations",
		"Share of the days each truck with an ELD was in the fleet on which it drove more than 1 mile.",
		[
			"Counted from each truck's first ELD day, within its service dates.",
			"Before and after compares equal-length windows on each side of the date; the date itself counts as after.",
		], ["aiDispatchStart", "dedicatedStart"]),
	// v2 (R10): paid miles on the rate cons over every ELD mile, no longer loaded
	// over loaded plus ELD deadhead; before/after in whole months.
	entry("paid_mile_share", "Paid-mile share (paid ÷ total ELD miles)", "real", "pct", "operations",
		"Paid miles on the rate confirmations (line haul plus empty movement) divided by all miles the fleet's ELD trucks drove.",
		[
			MILES_TOTAL,
			MILES_DATING,
			"Shown only where at least 90% of the period's loads have their paid miles fully known; the share is never scaled up to make up for the rest.",
			"Before and after compares whole months: up to 3 complete months on each side of the contract month, each with at least 90% of its loads fully known. The contract month is shown on its own, and the current month as month to date.",
		], ["dedicatedStart"], null, 2),
	entry("loaded_miles", "Loaded miles", "real", "miles", "operations",
		"Loaded miles of delivered loads: the miles the rate confirmation states, else Google's lane distance between the stated addresses.",
		[
			MILES_SCOPE,
			MILES_DATING,
			"Google's lane distance can differ from the miles the broker paid, in either direction.",
		], [], null, 1),
	entry("paid_miles", "Paid miles (rate confirmations)", "real", "miles", "operations",
		"Miles the rate confirmations pay for: line haul plus empty movement. Before the contract month a flat-rate load counts Google's lane distance, since no empty leg was paid then.",
		[
			MILES_SCOPE,
			MILES_DATING,
			"Before the contract start, a load whose rate confirmation states no miles counts Google's lane distance as its paid miles, whatever the reason (a flat rate, a rate confirmation that is unreadable, conflicting, not found or not read yet), because no empty leg was paid before the contract.",
			"From the contract start, a load whose rate confirmation states no miles adds its known loaded leg and is not counted as fully known; a load with nothing on file adds nothing.",
		], ["dedicatedStart"], null, 1),
	entry("deadhead_miles", "Deadhead miles", "real", "miles", "operations",
		"Empty movement the rate confirmations state, else the route distance from the truck's previous delivery to this pickup. Not the miles driven.",
		[
			MILES_SCOPE,
			"A load that overlaps the one before it, follows a gap of more than 72 hours, or sits next to a load whose pickup time is unknown has no deadhead figure: it is left out, never counted as 0.",
			"Marked partial while fewer than 90% of loads have a figure; comparisons need 90% of each month's loads.",
		], [], null, 1),
	entry("unloaded_miles", "Unloaded miles (ELD total minus loaded)", "real", "miles", "operations",
		"All miles the fleet's ELD trucks drove minus the loaded miles of their delivered loads.",
		[
			MILES_TOTAL,
			MILES_DATING,
			"Shown only where at least 90% of the period's loads have known loaded miles.",
			"A negative difference is shown as 0 and reported: it means loaded miles were overstated or ELD data is missing.",
		], [], null, 1),
]);

const METRIC_KEYS = Object.freeze(METRICS.map((m) => m.key));
const BY_KEY = new Map(METRICS.map((m) => [m.key, m]));

function metricByKey(key) {
	return BY_KEY.get(String(key)) || null;
}

// One setting value as text, the same however it arrived: a date stays its
// 'YYYY-MM-DD', a number its shortest decimal form, anything unset is "".
function settingText(value) {
	if (value == null || value === "") return "";
	if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
	return String(value).trim();
}

// The settings a metric's number depends on, as one stable string; "" for a
// metric that reads none. `settings` is the SAVED admin settings object
// (app_settings 'kpi.settings': null = not set), never a derived value, so the
// approval route and the response builder hash the same thing. Unknown keys and
// key order in `settings` do not matter: only settingsUsed is read, in its order.
function settingsHashFor(key, settings) {
	const def = metricByKey(key);
	if (!def || def.settingsUsed.length === 0) return "";
	const s = settings && typeof settings === "object" ? settings : {};
	return def.settingsUsed
		.map((k) => `${k}=${settingText(Object.prototype.hasOwnProperty.call(s, k) ? s[k] : null)}`)
		.join("&");
}

// Is a kpi_metric_approvals row a CURRENT approval of `key`? Only when it is
// approved, for the catalog's current definition, and under the settings the
// metric reads now. Anything else (no row, an unknown key, an old definition, a
// changed setting) reads as not approved, so a changed metric is never published
// on an approval given to the old one.
function approvalIsValid(row, key, settings) {
	const def = metricByKey(key);
	if (!def || !row || typeof row !== "object") return false;
	return row.approved === 1
		&& row.definition_version === def.definitionVersion
		&& row.settings_hash === settingsHashFor(key, settings);
}

// WEEKLY FIGURES (R16, KPI_WEEKLY_ENABLED): the metric's own formula over the
// drivers' Saturday-to-Friday week, so no definitionVersion changes for it.
// `calendar` names the business zone's calendar (kpi-metrics.js weekCalendar()).
function weekRuleText(calendar) {
	return `Weeks run Saturday to Friday, the same week as the drivers' turns and their invoices. Load dates use the ${calendar} calendar; ELD miles use each truck's local day, as invoices count them. A week can cross a month, so weeks don't add up to the month.`;
}
const WEEK_RULE = weekRuleText("US Eastern");
// A stored weekly comparison's statuses, one list for the run and the store.
const WEEK_COMPARE_STATUSES = Object.freeze(["ok", "missing", "withheld"]);
// The complete weeks a weekly series holds before the week to date.
const WEEKLY_WEEKS = 13;
const WEEKLY_APPROVAL_NOTE = "This approval also covers its weekly figures.";
const FUEL_MONTHLY = "Monthly only: fuel receipts don't line up with weeks.";
const MILES_MONTHLY = "Monthly only: load miles and ELD miles are dated differently and only line up over a month.";
// The fuel metrics are defined over months that have both ELD miles and receipt
// gallons; the two mile metrics set load miles (the load's day) against ELD
// miles (the day driven), which line up over a month but not over a week.
const MONTHLY_ONLY = Object.freeze({
	fuel_mpg: FUEL_MONTHLY,
	fuel_savings: FUEL_MONTHLY,
	paid_mile_share: MILES_MONTHLY,
	unloaded_miles: MILES_MONTHLY,
});
const NOT_TRACKED_WEEKLY = "Not tracked, so there are no weekly figures.";

// A metric's weekly mode: { mode: "weekly" | "monthly_only" | "not_tracked",
// reason } (reason null for a weekly one); null for an unknown key.
function weeklyModeOf(key) {
	const def = metricByKey(key);
	if (!def) return null;
	if (def.kind === "not_tracked") return { mode: "not_tracked", reason: NOT_TRACKED_WEEKLY };
	if (Object.prototype.hasOwnProperty.call(MONTHLY_ONLY, def.key)) return { mode: "monthly_only", reason: MONTHLY_ONLY[def.key] };
	return { mode: "weekly", reason: null };
}

module.exports = {
	KPI_SERIES_START,
	LB_PER_TON,
	CO2_KG_PER_GALLON_DIESEL,
	CO2_SOURCE,
	AI_TASK_MINUTES,
	KINDS,
	UNITS,
	GROUPS,
	SETTING_KEYS,
	dedicatedStartPrecision,
	METRICS,
	METRIC_KEYS,
	metricByKey,
	settingsHashFor,
	approvalIsValid,
	WEEK_RULE,
	weekRuleText,
	WEEK_COMPARE_STATUSES,
	WEEKLY_WEEKS,
	WEEKLY_APPROVAL_NOTE,
	weeklyModeOf,
};
