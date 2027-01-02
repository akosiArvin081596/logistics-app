#!/usr/bin/env node
/**
 * AI receipt sorting, rules sort-v1 (lib/receipt-sort-rules.js): the pure judge.
 * Every category alone, every reason alone and together, mixed tickets (ticket tax,
 * per-line tax, the remainder), the 1-cent tolerance, caps at the edge, fuel and DEF,
 * bad reads, frozen inputs, a suspected duplicate, and the module's purity. Every receipt, driver, truck and
 * amount here is made up.
 *
 * Run: node scripts/test-receipt-sort-rules.js    # exits 1 on failure
 */
"use strict";

const fs = require("fs");
const path = require("path");
const C = require("../lib/receipt-sort-contract");

const LIB = path.join(__dirname, "..", "lib", "receipt-sort-rules.js");

let pass = 0;
let fail = 0;
function check(label, actual, expected) {
	const a = JSON.stringify(actual);
	const e = JSON.stringify(expected);
	if (a === e) { pass++; console.log(`  ok    ${label}`); return; }
	fail++;
	console.log(`  FAIL  ${label}\n        expected ${e}\n        actual   ${a}`);
}
const section = (t) => console.log(`\n${t}`);

let S = null;
try {
	S = require(LIB);
} catch (err) {
	console.log(`  (lib/receipt-sort-rules.js could not be loaded: ${err.code || err.message})`);
}
// Every check runs; without the module each one fails on its own line.
const call = (fn, ...args) => {
	if (!S || typeof S[fn] !== "function") return { missing: fn };
	try { return S[fn](...args); } catch (err) { return { threw: err.message }; }
};
const pick = (v, keys) => (v && typeof v === "object" ? Object.fromEntries(keys.map((k) => [k, v[k]])) : v);

// ── A made-up world ─────────────────────────────────────────────────────────
const DAY = "2026-11-04";
const line = (category, cents, over = {}) => ({
	text: `Sample ${category} item`, cents, category, confidence: "high", gallons: null, taxCents: null, ...over,
});
function read(lines, over = {}) {
	const total = lines.reduce((s, l) => s + l.cents + (l.taxCents || 0), 0) + (over.taxCents || 0);
	return { ok: true, isReceipt: true, confidence: "high", date: DAY, totalCents: total, taxCents: null, lines, ...over };
}
// The receipt as filed matches the read's total unless a case says otherwise.
// A fuelVerdict or duplicateSuspected passed as undefined stays undefined: only a missing key takes
// the default (the fuel rules approve; the duplicate check found none).
function input(opts = {}) {
	const { lines = [], readOver = {}, receiptOver = {}, dieselGallonsThatDay = 100, settings } = opts;
	const own = (k) => Object.prototype.hasOwnProperty.call(opts, k);
	const fuelVerdict = own("fuelVerdict") ? opts.fuelVerdict : "approve";
	const duplicateSuspected = own("duplicateSuspected") ? opts.duplicateSuspected : false;
	const r = read(lines, readOver);
	const receipt = { id: 601, type: "Other", status: "Pending", driver: "Sample Driver A", truck_unit: "T-101",
		amount: r.totalCents / 100, date: DAY, ...receiptOver };
	return { read: r, receipt, fuelVerdict, dieselGallonsThatDay, settings, duplicateSuspected };
}
const judged = (opts) => call("judge", input(opts));
const v3 = (opts) => pick(judged(opts), ["verdict", "personalCents", "reasons"]);
const reasonsOf = (opts) => { const r = judged(opts); return r && r.reasons; };
const approve = { verdict: "approve", personalCents: 0, reasons: [] };
const lookFor = (...reasons) => ({ verdict: "look", personalCents: 0, reasons });
const diesel = (cents = 40000, gallons = 96.18) => line("diesel", cents, { gallons });

section("§1 the module: the contract's version, and pure");
check("rules version is the contract's", S && S.RULES_VERSION, C.RULES_VERSION);
{
	let src = "";
	try { src = fs.readFileSync(LIB, "utf8").replace(/\/\/.*$/gm, ""); } catch { /* reported below */ }
	const requires = [...src.matchAll(/require\(\s*"([^"]+)"\s*\)/g)].map((m) => m[1]).sort();
	check("requires only the contract", requires, ["./receipt-sort-contract"]);
	check("reads no clock, environment, network or file",
		src ? [/Date\.now\(/, /new Date\(/, /process\.env/, /\bfetch\(/, /readFileSync|writeFileSync|require\("fs"\)/].map((re) => re.test(src)) : null,
		[false, false, false, false, false]);
	const codes = [...src.matchAll(/"([A-Z][A-Z_]+)"/g)].map((m) => m[1]);
	const verdicts = [...src.matchAll(/(?:result|look)\(\s*"([a-z_]+)"/g)].map((m) => m[1]);
	check("every reason code and verdict it names is the contract's; it builds no list of its own",
		[codes.length > 0 && codes.every((c) => C.REASONS.includes(c)), verdicts.length > 0 && verdicts.every((v) => C.VERDICTS.includes(v)),
			/Object\.freeze\(\s*\[/.test(src)],
		[true, true, false]);
}
{
	const r = judged({ lines: [line("food", 1249)] });
	check("the output's shape", r && Object.keys(r), ["verdict", "personalCents", "reasons", "personalByCategory", "rulesVersion"]);
	check("rulesVersion on every verdict", [r && r.rulesVersion, call("judge", null).rulesVersion], [C.RULES_VERSION, C.RULES_VERSION]);
}

section("§2 every category alone");
check("diesel, the fuel rules approving", v3({ lines: [diesel()] }), approve);
check("DEF, 4 gal against 100 diesel gal that day", v3({ lines: [line("def", 1500, { gallons: 4 })] }), approve);
check("truck wash $95.00", v3({ lines: [line("truck_wash", 9500)] }), approve);
check("repairs $420.00", v3({ lines: [line("repairs", 42000)] }), approve);
check("tires $610.00", v3({ lines: [line("tires", 61000)] }), approve);
check("roadside $275.00", v3({ lines: [line("roadside", 27500)] }), approve);
check("showers $15.00", v3({ lines: [line("showers", 1500)] }), approve);
check("food: the whole receipt personal", pick(judged({ lines: [line("food", 1249)] }), ["verdict", "personalCents", "reasons", "personalByCategory"]),
	{ verdict: "personal", personalCents: 1249, reasons: [], personalByCategory: { food: 1249 } });
check("tobacco: the whole receipt personal", v3({ lines: [line("tobacco", 899)] }), { verdict: "personal", personalCents: 899, reasons: [] });
check("clothing: the whole receipt personal", v3({ lines: [line("clothing", 2400)] }), { verdict: "personal", personalCents: 2400, reasons: [] });
check("other (a toll): D looks", v3({ lines: [line("other", 1100)] }), lookFor("OTHER_LINE"));

section("§3 each reason alone");
check("UNREAD: no read", pick(call("judge", { read: null, receipt: { amount: 12, date: DAY }, duplicateSuspected: false }), ["verdict", "personalCents", "reasons"]), lookFor("UNREAD"));
check("LOW_CONFIDENCE: the receipt read at medium", v3({ lines: [line("food", 1249)], readOver: { confidence: "medium" } }), lookFor("LOW_CONFIDENCE"));
check("LOW_CONFIDENCE: one line of three at low", v3({ lines: [line("truck_wash", 9500), line("showers", 1500, { confidence: "low" }), line("repairs", 1000)] }),
	lookFor("LOW_CONFIDENCE"));
check("OTHER_LINE: a scale ticket", v3({ lines: [line("other", 1400)] }), lookFor("OTHER_LINE"));
check("LINES_NOT_TOTAL: lines $95.00, printed total $95.02 (filed $95.02)",
	v3({ lines: [line("truck_wash", 9500)], readOver: { totalCents: 9502 } }), lookFor("LINES_NOT_TOTAL"));
check("TOTAL_MISMATCH: printed $95.00, filed $95.02", v3({ lines: [line("truck_wash", 9500)], receiptOver: { amount: 95.02 } }), lookFor("TOTAL_MISMATCH"));
check("DATE_MISMATCH: printed a day before it was filed", v3({ lines: [line("truck_wash", 9500)], receiptOver: { date: "2026-11-05" } }), lookFor("DATE_MISMATCH"));
check("OVER_CAP: a $150.01 wash", v3({ lines: [line("truck_wash", 15001)] }), lookFor("OVER_CAP"));
check("FUEL_RULES_HOLD: the fuel rules held the receipt", v3({ lines: [diesel()], fuelVerdict: "hold" }), lookFor("FUEL_RULES_HOLD"));
check("DEF_OVER_SHARE: 11 gal against 100 diesel gal", v3({ lines: [line("def", 4100, { gallons: 11 })] }), lookFor("DEF_OVER_SHARE"));
check("NOT_A_RECEIPT: a photo of something else", v3({ lines: [line("food", 1249)], readOver: { isReceipt: false } }), lookFor("NOT_A_RECEIPT"));

section("§4 together, in the contract's order; a look wins whatever else");
check("eight reasons at once", reasonsOf({
	lines: [diesel(), line("def", 4100, { gallons: 30 }), line("truck_wash", 16000, { confidence: "medium" }), line("other", 500)],
	readOver: { totalCents: 99999, date: "2026-11-03" }, receiptOver: { amount: 10 }, fuelVerdict: "hold",
}), ["LOW_CONFIDENCE", "OTHER_LINE", "LINES_NOT_TOTAL", "TOTAL_MISMATCH", "DATE_MISMATCH", "OVER_CAP", "FUEL_RULES_HOLD", "DEF_OVER_SHARE"]);
check("food with a toll: look, nothing personal", v3({ lines: [line("food", 1249), line("other", 600)] }), lookFor("OTHER_LINE"));
check("diesel and food with one low line: look, nothing personal",
	v3({ lines: [diesel(), line("food", 899, { confidence: "low" })], readOver: { taxCents: 63 } }), lookFor("LOW_CONFIDENCE"));

section("§5 mixed tickets: personal lines plus their share of tax");
{
	const mixed = (lines, readOver = {}) => pick(judged({ lines, readOver }), ["verdict", "personalCents", "reasons", "personalByCategory"]);
	check("diesel $400.00 + food $8.99, ticket tax $0.63: 63 x 899 / 40899 rounds to 1 cent",
		mixed([diesel(), line("food", 899)], { taxCents: 63 }),
		{ verdict: "approve_personal", personalCents: 900, reasons: [], personalByCategory: { food: 900 } });
	check("diesel $200 + food $10 + tobacco $15, ticket tax $2.25: an even split",
		mixed([diesel(20000, 48), line("food", 1000), line("tobacco", 1500)], { taxCents: 225 }),
		{ verdict: "approve_personal", personalCents: 2525, reasons: [], personalByCategory: { food: 1010, tobacco: 1515 } });
	check("the remainder of the floors goes to the largest personal line",
		mixed([diesel(9000, 2.2), line("food", 333), line("tobacco", 333), line("clothing", 334)], { taxCents: 100 }),
		{ verdict: "approve_personal", personalCents: 1010, reasons: [], personalByCategory: { food: 336, tobacco: 336, clothing: 338 } });
	check("of two equal personal lines the first takes the remainder",
		mixed([line("repairs", 2000), line("food", 500), line("tobacco", 500)], { taxCents: 5 }),
		{ verdict: "approve_personal", personalCents: 1002, reasons: [], personalByCategory: { food: 502, tobacco: 500 } });
	const perLine = [diesel(30000, 72.1), line("food", 1000, { taxCents: 83 }), line("tobacco", 800, { taxCents: 66 })];
	check("tax printed per line is used as printed",
		mixed(perLine), { verdict: "approve_personal", personalCents: 1949, reasons: [], personalByCategory: { food: 1083, tobacco: 866 } });
	check("per-line tax wins over a ticket tax printed as well",
		mixed(perLine, { taxCents: 149, totalCents: 31949 }).personalByCategory, { food: 1083, tobacco: 866 });
	check("no tax: the personal lines as printed", mixed([line("showers", 1500), line("food", 1249)]).personalCents, 1249);
	// 77 x 333 / 9333 = 2.75: the share rounds to 3, the floor is 2, the remainder 1 goes to food.
	check("the shares come back as integer cents", call("personalShares", [diesel(9000), line("food", 333)], 77), [{ category: "food", cents: 336 }]);
	check("a whole-personal ticket with tax is the receipt as filed, tax split by line amount",
		mixed([line("food", 1249), line("tobacco", 899)], { taxCents: 150 }),
		{ verdict: "personal", personalCents: 2298, reasons: [], personalByCategory: { food: 1337, tobacco: 961 } });
}

section("§6 lines, tax and totals: within 1 cent passes, 2 cents look");
check("lines 1 cent under the printed total pass", v3({ lines: [line("truck_wash", 9500)], readOver: { totalCents: 9501 } }), approve);
check("lines 1 cent over the printed total pass", v3({ lines: [line("truck_wash", 9500)], readOver: { totalCents: 9499 } }), approve);
check("lines 2 cents under look", reasonsOf({ lines: [line("truck_wash", 9500)], readOver: { totalCents: 9502 } }), ["LINES_NOT_TOTAL"]);
check("lines 2 cents over look", reasonsOf({ lines: [line("truck_wash", 9500)], readOver: { totalCents: 9498 } }), ["LINES_NOT_TOTAL"]);
check("ticket tax counts toward the total", v3({ lines: [line("truck_wash", 9500)], readOver: { taxCents: 760 } }), approve);
check("no printed total: both total reasons", reasonsOf({ lines: [line("truck_wash", 9500)], readOver: { totalCents: null }, receiptOver: { amount: 95 } }),
	["LINES_NOT_TOTAL", "TOTAL_MISMATCH"]);
check("filed 1 cent off the printed total passes", [v3({ lines: [line("truck_wash", 9500)], receiptOver: { amount: 95.01 } }),
	v3({ lines: [line("truck_wash", 9500)], receiptOver: { amount: 94.99 } })], [approve, approve]);
check("filed 2 cents off looks", [reasonsOf({ lines: [line("truck_wash", 9500)], receiptOver: { amount: 95.02 } }),
	reasonsOf({ lines: [line("truck_wash", 9500)], receiptOver: { amount: 94.98 } })], [["TOTAL_MISMATCH"], ["TOTAL_MISMATCH"]]);
check("a whole-personal receipt 1 cent off is the amount filed, its breakdown too",
	pick(judged({ lines: [line("food", 1249)], readOver: { totalCents: 1250 }, receiptOver: { amount: 12.5 } }), ["verdict", "personalCents", "personalByCategory"]),
	{ verdict: "personal", personalCents: 1250, personalByCategory: { food: 1250 } });
check("a filed amount that can't be read looks",
	[null, 0, -95, "abc", undefined].map((amount) => reasonsOf({ lines: [line("truck_wash", 9500)], receiptOver: { amount } })),
	[["TOTAL_MISMATCH"], ["TOTAL_MISMATCH"], ["TOTAL_MISMATCH"], ["TOTAL_MISMATCH"], ["TOTAL_MISMATCH"]]);
check("a filed amount as text reads the same; float noise doesn't count",
	[v3({ lines: [line("truck_wash", 9500)], receiptOver: { amount: "95.00" } }), v3({ lines: [line("repairs", 41210)], receiptOver: { amount: 412.1 } })],
	[approve, approve]);

section("§7 the dates");
check("a filed stamp with a time is its day", v3({ lines: [line("showers", 1500)], receiptOver: { date: `${DAY} 09:12:00` } }), approve);
check("no read date, another format, or no such day look",
	[null, "11/04/2026", "2026-02-30"].map((date) => reasonsOf({ lines: [line("showers", 1500)], readOver: { date } })),
	[["DATE_MISMATCH"], ["DATE_MISMATCH"], ["DATE_MISMATCH"]]);
check("a receipt filed on no real day never passes", reasonsOf({ lines: [line("showers", 1500)], readOver: { date: "2026-02-30" }, receiptOver: { date: "2026-02-30" } }),
	["DATE_MISMATCH"]);
check("29 Feb in a leap year is a day; in 2026 it isn't", [call("dayKey", "2028-02-29"), call("dayKey", "2026-02-29")], ["2028-02-29", ""]);

section("§8 caps at the edge and one cent over");
{
	const edge = (cat, cap) => [v3({ lines: [line(cat, cap)] }).verdict, reasonsOf({ lines: [line(cat, cap + 1)] })];
	check("truck wash $150.00 / $150.01", edge("truck_wash", 15000), ["approve", ["OVER_CAP"]]);
	check("showers $30.00 / $30.01", edge("showers", 3000), ["approve", ["OVER_CAP"]]);
	check("repairs $750.00 / $750.01", edge("repairs", 75000), ["approve", ["OVER_CAP"]]);
	check("tires $750.00 / $750.01", edge("tires", 75000), ["approve", ["OVER_CAP"]]);
	check("roadside $750.00 / $750.01", edge("roadside", 75000), ["approve", ["OVER_CAP"]]);
	check("two wash lines on one ticket count together", reasonsOf({ lines: [line("truck_wash", 10000), line("truck_wash", 5001)] }), ["OVER_CAP"]);
	check("the cap is before tax", v3({ lines: [line("truck_wash", 15000)], readOver: { taxCents: 1200 } }), approve);
	check("a cap from the settings wins; the others keep their default",
		[v3({ lines: [line("truck_wash", 15001)], settings: { capsCents: { truck_wash: 20000 } } }).verdict,
			reasonsOf({ lines: [line("showers", 3001)], settings: { capsCents: { truck_wash: 20000 } } })],
		["approve", ["OVER_CAP"]]);
	check("a cap that can't be read holds that category only",
		[reasonsOf({ lines: [line("showers", 100)], settings: { capsCents: { showers: "30" } } }),
			v3({ lines: [line("truck_wash", 100)], settings: { capsCents: { showers: -1 } } }).verdict],
		[["OVER_CAP"], "approve"]);
	check("no cap on diesel, DEF or personal lines", [v3({ lines: [diesel(120000, 250)] }).verdict, v3({ lines: [line("food", 90000)] }).verdict],
		["approve", "personal"]);
}

section("§9 diesel and DEF");
check("diesel needs the fuel rules' approve, exactly",
	["hold", "wait", undefined, null, "APPROVE", true].map((fuelVerdict) => reasonsOf({ lines: [diesel()], fuelVerdict })),
	Array(6).fill(["FUEL_RULES_HOLD"]));
check("a fuel verdict doesn't matter with no diesel line", v3({ lines: [line("truck_wash", 9500)], fuelVerdict: "hold" }), approve);
check("DEF on the ticket of a passing diesel line approves whatever its share",
	v3({ lines: [diesel(), line("def", 9000, { gallons: 30 })], dieselGallonsThatDay: null }), approve);
check("DEF beside a held diesel line falls to the share: 5 gal passes, 30 gal looks",
	[reasonsOf({ lines: [diesel(), line("def", 1800, { gallons: 5 })], fuelVerdict: "hold" }),
		reasonsOf({ lines: [diesel(), line("def", 9000, { gallons: 30 })], fuelVerdict: "hold" })],
	[["FUEL_RULES_HOLD"], ["FUEL_RULES_HOLD", "DEF_OVER_SHARE"]]);
check("DEF alone: 10.00 gal of 100 passes, 10.01 looks",
	[v3({ lines: [line("def", 3700, { gallons: 10 })] }).verdict, reasonsOf({ lines: [line("def", 3700, { gallons: 10.01 })] })],
	["approve", ["DEF_OVER_SHARE"]]);
check("two DEF lines count together", reasonsOf({ lines: [line("def", 2000, { gallons: 6 }), line("def", 2000, { gallons: 4.5 })] }), ["DEF_OVER_SHARE"]);
check("DEF with no gallons read, or no diesel that day, looks",
	[reasonsOf({ lines: [line("def", 1500)] }), reasonsOf({ lines: [line("def", 1500, { gallons: 0 })] }),
		...[null, 0, -5, "100", NaN].map((d) => reasonsOf({ lines: [line("def", 1500, { gallons: 4 })], dieselGallonsThatDay: d }))],
	Array(7).fill(["DEF_OVER_SHARE"]));
check("a DEF share from the settings: 5%: 5.00 gal passes, 5.01 looks",
	[v3({ lines: [line("def", 1800, { gallons: 5 })], settings: { defSharePct: 5 } }).verdict,
		reasonsOf({ lines: [line("def", 1800, { gallons: 5.01 })], settings: { defSharePct: 5 } })],
	["approve", ["DEF_OVER_SHARE"]]);
check("a DEF share that can't be read holds", ["10", -1, 101, NaN].map((defSharePct) => reasonsOf({ lines: [line("def", 1500, { gallons: 4 })], settings: { defSharePct } })),
	Array(4).fill(["DEF_OVER_SHARE"]));
{
	// Plan §11: under fuel rules v1, rule 19 holds a diesel ticket that also prints DEF or food,
	// so the fuel pass's verdict for such a ticket is "hold" and the diesel line looks here.
	let A = null;
	try { A = require("../lib/receipt-auto-approve"); } catch { /* reported below */ }
	const fuelTicket = [{ label: "Product", value: "Diesel #2" }, { label: "Price/Gal", value: "$4.159" }];
	const rule19 = (d) => (A ? A.mixedTicket({ amount: 400, gallons: 96.18, details: [...fuelTicket, d] }).mixed : "fuel rules missing");
	const fuel = (d) => (rule19(d) === true ? "hold" : "approve");
	check("fuel rules v1 hold a diesel ticket with DEF or food on it, so the sort looks at it",
		[rule19({ label: "DEF", value: "2.5 gal" }), reasonsOf({ lines: [diesel(), line("def", 900, { gallons: 2.5 })], fuelVerdict: fuel({ label: "DEF", value: "2.5 gal" }) }),
			rule19({ label: "Sandwich", value: "$8.99" }), reasonsOf({ lines: [diesel(), line("food", 899)], fuelVerdict: fuel({ label: "Sandwich", value: "$8.99" }) })],
		[true, ["FUEL_RULES_HOLD"], true, ["FUEL_RULES_HOLD"]]);
}

section("§10 a read that can't be trusted is UNREAD");
{
	const unread = (r) => pick(call("judge", { read: r, receipt: { amount: 15, date: DAY }, fuelVerdict: "approve", duplicateSuspected: false }), ["verdict", "reasons"]);
	const good = read([line("showers", 1500)]);
	const U = { verdict: "look", reasons: ["UNREAD"] };
	check("the good read approves (the baseline)", unread(good), { verdict: "approve", reasons: [] });
	check("no read, a failed read, an outage", [unread(undefined), unread({ ok: false, error: "failed" }), unread({ ok: false, error: "unavailable" })], [U, U, U]);
	check("a category outside the list, fractional or negative cents",
		[unread(read([line("snacks", 1500)])), unread(read([line("showers", 15.5)])), unread(read([line("showers", -1500)]))], [U, U, U]);
	check("41 lines, a 121-character line, lines that aren't a list, no lines",
		[unread(read(Array.from({ length: 41 }, () => line("showers", 10)))), unread(read([line("showers", 1500, { text: "x".repeat(121) })])),
			unread({ ...good, lines: "Shower $15" }), unread(read([]))], [U, U, U, U]);
	check("a total, a tax or a line's tax as text; gallons as text; isReceipt missing",
		[unread({ ...good, totalCents: "1500" }), unread({ ...good, taxCents: 1.5 }), unread(read([line("showers", 1500, { taxCents: "0" })])),
			unread(read([line("def", 1500, { gallons: "4" })])), unread({ ...good, isReceipt: undefined })], [U, U, U, U, U]);
	// No input carries no duplicate answer either, so DUPLICATE comes with UNREAD.
	check("no input at all", [pick(call("judge"), ["verdict", "reasons"]), pick(call("judge", "receipt"), ["verdict", "reasons"])],
		Array(2).fill({ verdict: "look", reasons: ["UNREAD", "DUPLICATE"] }));
	check("a non-receipt read says so, before anything else",
		pick(call("judge", { read: { ...good, isReceipt: false, confidence: "low" }, duplicateSuspected: false }), ["verdict", "reasons"]),
		{ verdict: "look", reasons: ["NOT_A_RECEIPT"] });
}
{
	// 40 lines of $0.10 against a $4.00 filing: a full read is judged, not refused.
	const forty = read(Array.from({ length: 40 }, () => line("showers", 10)));
	check("a 40-line read is judged on its lines", pick(call("judge", { read: forty, receipt: { amount: 4, date: DAY }, duplicateSuspected: false }), ["verdict", "reasons"]),
		{ verdict: "approve", reasons: [] });
}

section("§11 frozen inputs are left as they came");
{
	const deepFreeze = (o) => { if (o && typeof o === "object") { Object.freeze(o); Object.values(o).forEach(deepFreeze); } return o; };
	const i = input({ lines: [diesel(30000, 72.1), line("food", 333), line("tobacco", 333), line("clothing", 334)], readOver: { taxCents: 100 },
		settings: { capsCents: { truck_wash: 20000 }, defSharePct: 10 } });
	const before = JSON.stringify(i);
	deepFreeze(i);
	const a = call("judge", i);
	const b = call("judge", i);
	check("judges frozen inputs without throwing, the same way twice", [pick(a, ["verdict", "personalCents"]), JSON.stringify(a) === JSON.stringify(b)],
		[{ verdict: "approve_personal", personalCents: 1003 }, true]);
	check("the inputs are unchanged", JSON.stringify(i), before);
	check("the contract's defaults are unchanged", [C.DEFAULT_SETTINGS.capsCents.truck_wash, C.DEFAULT_SETTINGS.defSharePct], [15000, 10]);
}

section("§12 a suspected duplicate: D looks; only an explicit false clears it");
{
	const food = [line("food", 1425)];
	check("the contract lists DUPLICATE after TOTAL_MISMATCH", C.REASONS.indexOf("DUPLICATE"), C.REASONS.indexOf("TOTAL_MISMATCH") + 1);
	check("suspected: a $14.25 food receipt looks, nothing personal", v3({ lines: food, duplicateSuspected: true }), lookFor("DUPLICATE"));
	check("suspected: a $420.00 repair looks", v3({ lines: [line("repairs", 42000)], duplicateSuspected: true }), lookFor("DUPLICATE"));
	check("not suspected: the food receipt is personal as before", v3({ lines: food, duplicateSuspected: false }),
		{ verdict: "personal", personalCents: 1425, reasons: [] });
	const noFact = input({ lines: food });
	delete noFact.duplicateSuspected;
	check("no duplicate answer at all: looks", pick(call("judge", noFact), ["verdict", "personalCents", "reasons"]), lookFor("DUPLICATE"));
	check("anything but false looks: undefined, null, 0, \"false\", an object",
		[undefined, null, 0, "false", {}].map((d) => reasonsOf({ lines: food, duplicateSuspected: d })), Array(5).fill(["DUPLICATE"]));
	check("with other reasons, in the contract's order",
		reasonsOf({ lines: [line("truck_wash", 9500)], receiptOver: { amount: 95.02, date: "2026-11-05" }, duplicateSuspected: true }),
		["TOTAL_MISMATCH", "DUPLICATE", "DATE_MISMATCH"]);
	check("an unread or non-receipt read keeps its reason and adds DUPLICATE",
		[pick(call("judge", { read: null, receipt: { amount: 12, date: DAY }, duplicateSuspected: true }), ["verdict", "reasons"]),
			reasonsOf({ lines: food, readOver: { isReceipt: false }, duplicateSuspected: true })],
		[{ verdict: "look", reasons: ["UNREAD", "DUPLICATE"] }, ["DUPLICATE", "NOT_A_RECEIPT"]]);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
