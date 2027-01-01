"use strict";
// AI receipt sorting, rules sort-v1: the pure judge. It sorts one receipt from the
// reader's lines into approve, personal, approve_personal or look. No DB, network,
// clock, environment or file: the pass gathers every fact and stores what this returns.
// Money is integer cents throughout; the read is model output, so every field is re-checked.

const {
	RULES_VERSION, CATEGORIES, APPROVED, PERSONAL, REASONS, DEFAULT_SETTINGS, MAX_LINES, MAX_LINE_TEXT,
} = require("./receipt-sort-contract");

// Lines plus tax may miss the printed total, and the printed total the filed amount, by this much.
const TOLERANCE_CENTS = 1;
const CAPPED = Object.freeze(Object.keys(DEFAULT_SETTINGS.capsCents));

const isCents = (v) => Number.isInteger(v) && v >= 0;
const isCentsOrNull = (v) => v == null || isCents(v);
const sum = (arr) => arr.reduce((s, n) => s + n, 0);
const isApproved = (l) => APPROVED.includes(l.category);
const isPersonal = (l) => PERSONAL.includes(l.category);

// The filed amount (REAL dollars, or numeric text) in cents; null unless positive.
function filedCents(v) {
	const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
	return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
}

// A calendar day key, or "" when the text isn't a real date. No Date object: no zone can move it.
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
function dayKey(v) {
	if (typeof v !== "string") return "";
	const s = v.trim().slice(0, 10);
	const m = DAY_RE.exec(s);
	if (!m) return "";
	const y = Number(m[1]);
	const d = Number(m[3]);
	const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
	const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][Number(m[2]) - 1];
	return days && d >= 1 && d <= days ? s : "";
}

// The read's lines when the read has the contract's shape, else null (the receipt is UNREAD).
function readLines(read) {
	if (!read || typeof read !== "object" || read.ok !== true || typeof read.isReceipt !== "boolean") return null;
	if (!isCentsOrNull(read.totalCents) || !isCentsOrNull(read.taxCents)) return null;
	if (read.date != null && typeof read.date !== "string") return null;
	const lines = read.lines;
	if (!Array.isArray(lines) || lines.length > MAX_LINES) return null;
	for (const l of lines) {
		if (!l || typeof l !== "object" || typeof l.text !== "string" || l.text.length > MAX_LINE_TEXT) return null;
		if (!isCents(l.cents) || !CATEGORIES.includes(l.category) || !isCentsOrNull(l.taxCents)) return null;
		if (l.gallons != null && !(typeof l.gallons === "number" && Number.isFinite(l.gallons) && l.gallons >= 0)) return null;
	}
	return lines;
}

// A cap left out of the settings is the default; one that can't be read holds every line of it.
function capCents(settings, category) {
	const caps = settings && typeof settings === "object" ? settings.capsCents : null;
	const v = caps && typeof caps === "object" ? caps[category] : undefined;
	if (v === undefined) return DEFAULT_SETTINGS.capsCents[category];
	return isCents(v) ? v : -1;
}
function defSharePct(settings) {
	const v = settings && typeof settings === "object" ? settings.defSharePct : undefined;
	if (v === undefined) return DEFAULT_SETTINGS.defSharePct;
	return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100 ? v : 0;
}

// DEF gallons, to the hundredth, up to pct of the truck's diesel gallons that day.
// A DEF line with no gallons, or no diesel that day, holds.
function defWithinShare(defLines, dieselGallons, pct) {
	if (defLines.some((l) => !(l.gallons > 0))) return false;
	if (typeof dieselGallons !== "number" || !Number.isFinite(dieselGallons) || dieselGallons <= 0) return false;
	const defHundredths = sum(defLines.map((l) => Math.round(l.gallons * 100)));
	return defHundredths * 100 <= pct * Math.round(dieselGallons * 100);
}

// Index of the largest line (the first of equals).
function largest(lines) {
	let big = 0;
	lines.forEach((l, i) => { if (l.cents > lines[big].cents) big = i; });
	return big;
}

// Each personal line's cents plus its tax. Tax printed per line is used as printed; else
// the ticket tax is split by line amount over every line, the personal share rounded to
// the cent and the remainder of the per-line floors given to the largest personal line.
function personalShares(lines, ticketTaxCents) {
	const personal = lines.filter(isPersonal);
	if (!personal.length) return [];
	if (lines.some((l) => l.taxCents != null)) {
		return personal.map((l) => ({ category: l.category, cents: l.cents + (l.taxCents || 0) }));
	}
	const tax = ticketTaxCents || 0;
	const all = sum(lines.map((l) => l.cents));
	if (!tax || !all) return personal.map((l) => ({ category: l.category, cents: l.cents }));
	const share = Math.round((tax * sum(personal.map((l) => l.cents))) / all);
	const each = personal.map((l) => Math.floor((tax * l.cents) / all));
	each[largest(personal)] += share - sum(each);
	return personal.map((l, i) => ({ category: l.category, cents: l.cents + each[i] }));
}

// Move the shares to the target total on the largest line, so the breakdown adds up to personalCents.
function fitShares(shares, target) {
	const out = shares.map((s) => ({ ...s }));
	const diff = target - sum(out.map((s) => s.cents));
	if (diff && out.length) {
		const big = largest(out);
		out[big].cents = Math.max(0, out[big].cents + diff);
	}
	return out;
}

function byCategory(shares) {
	const out = {};
	for (const cat of PERSONAL) {
		const c = sum(shares.filter((s) => s.category === cat).map((s) => s.cents));
		if (c > 0) out[cat] = c;
	}
	return out;
}

const result = (verdict, personalCents, reasons, personalByCategory = {}) => ({
	verdict, personalCents, reasons, personalByCategory, rulesVersion: RULES_VERSION,
});
// Reasons in the contract's order, each once.
const look = (reasons) => result("look", 0, REASONS.filter((r) => reasons.has(r)));

// The verdict for one receipt.
//   read                 the reader's normalized output (lib/receipt-sort-contract.js), or null
//   receipt              the expense row as filed: { amount (dollars), date, ... }
//   fuelVerdict          the fuel rules v1 verdict for this receipt ("approve" passes), if any
//   dieselGallonsThatDay that truck's diesel gallons that day, for the DEF share
//   settings             the switch's settings; anything left out is the contract's default
//   duplicateSuspected   whether the receipt may be the same purchase filed twice; only false clears it
function judge(input) {
	const { read, receipt, fuelVerdict, dieselGallonsThatDay, settings, duplicateSuspected } = input && typeof input === "object" ? input : {};
	// Without the duplicate check's answer the rules never sort the receipt.
	const duplicate = duplicateSuspected !== false;
	const lookFor = (code) => look(new Set(duplicate ? [code, "DUPLICATE"] : [code]));
	const lines = readLines(read);
	if (!lines) return lookFor("UNREAD");
	if (!read.isReceipt) return lookFor("NOT_A_RECEIPT");
	if (!lines.length) return lookFor("UNREAD");
	const rec = receipt && typeof receipt === "object" ? receipt : {};
	const reasons = new Set();
	if (duplicate) reasons.add("DUPLICATE");

	if (read.confidence !== "high" || lines.some((l) => l.confidence !== "high")) reasons.add("LOW_CONFIDENCE");
	if (lines.some((l) => !isApproved(l) && !isPersonal(l))) reasons.add("OTHER_LINE");

	// Ticket tax when printed once; else the per-line taxes.
	const tax = read.taxCents != null ? read.taxCents : sum(lines.map((l) => l.taxCents || 0));
	const total = read.totalCents;
	if (total == null || Math.abs(sum(lines.map((l) => l.cents)) + tax - total) > TOLERANCE_CENTS) reasons.add("LINES_NOT_TOTAL");
	const filed = filedCents(rec.amount);
	if (filed == null || total == null || Math.abs(total - filed) > TOLERANCE_CENTS) reasons.add("TOTAL_MISMATCH");
	const day = dayKey(read.date);
	if (!day || day !== dayKey(rec.date)) reasons.add("DATE_MISMATCH");

	// A cap is on the category's line amounts on this ticket, before tax.
	for (const cat of CAPPED) {
		const mine = lines.filter((l) => l.category === cat);
		if (mine.length && sum(mine.map((l) => l.cents)) > capCents(settings, cat)) reasons.add("OVER_CAP");
	}

	const fuelPasses = fuelVerdict === "approve";
	const hasDiesel = lines.some((l) => l.category === "diesel");
	if (hasDiesel && !fuelPasses) reasons.add("FUEL_RULES_HOLD");
	const defLines = lines.filter((l) => l.category === "def");
	if (defLines.length && !(hasDiesel && fuelPasses)
		&& !defWithinShare(defLines, dieselGallonsThatDay, defSharePct(settings))) reasons.add("DEF_OVER_SHARE");

	if (reasons.size) return look(reasons);

	const shares = personalShares(lines, read.taxCents);
	if (lines.every(isPersonal)) {
		return result("personal", filed, [], byCategory(fitShares(shares, filed)));
	}
	const raw = sum(shares.map((s) => s.cents));
	// Never more than the receipt as filed.
	const personalCents = Math.min(raw, filed);
	if (personalCents <= 0) return result("approve", 0, []);
	return result("approve_personal", personalCents, [], byCategory(fitShares(shares, personalCents)));
}

module.exports = { RULES_VERSION, TOLERANCE_CENTS, judge, dayKey, personalShares };
