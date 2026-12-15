"use strict";
// AI receipt sorting: the shared contract. Pure constants and shape checks that
// the rules (PR 1), the reader (PR 2), the pass (PR 3), the screen (PR 4) and the
// On writes (PR 5) all read, so no slice redefines a category or a verdict.
// No I/O, no requires, no environment reads.

const RULES_VERSION = "sort-v1";

// One category per receipt line. The model may only answer from this list.
const CATEGORIES = Object.freeze([
	"diesel", "def", "truck_wash", "repairs", "tires", "roadside", "showers",
	"food", "tobacco", "clothing",
	"other",
]);
// D, WhatsApp 2026-12-14: approved vs personal (deducted from the settlement).
const APPROVED = Object.freeze(["diesel", "def", "truck_wash", "repairs", "tires", "roadside", "showers"]);
const PERSONAL = Object.freeze(["food", "tobacco", "clothing"]);

// What the rules return for a receipt.
//   approve            - approve the receipt, nothing personal
//   personal           - the whole receipt is personal (personalCents = receipt cents)
//   approve_personal   - approve, and personalCents of it is personal (a mixed ticket)
//   look               - D looks; reasons holds one or more REASONS codes
const VERDICTS = Object.freeze(["approve", "personal", "approve_personal", "look"]);

const REASONS = Object.freeze([
	"UNREAD",            // no read, or the read failed its shape check
	"LOW_CONFIDENCE",    // the receipt or any line below "high"
	"OTHER_LINE",        // a line outside D's list
	"LINES_NOT_TOTAL",   // lines + tax differ from the printed total by more than 1 cent
	"TOTAL_MISMATCH",    // the read total differs from the filed amount by more than 1 cent
	"DUPLICATE",         // suspected the same purchase filed twice (lib/receipt-duplicates.js), or not checked
	"DATE_MISMATCH",    // the read date differs from the filed date
	"OVER_CAP",          // an approved category over its cap
	"FUEL_RULES_HOLD",   // a diesel line whose receipt the fuel rules v1 did not approve
	"DEF_OVER_SHARE",    // DEF gallons over the share of that day's diesel gallons
	"NOT_A_RECEIPT",
]);

// Defaults the Super Admin switch screen can change (cents; DEF share in percent).
const DEFAULT_SETTINGS = Object.freeze({
	mode: "off",                 // "off" | "suggest" | "on"
	capsCents: Object.freeze({ truck_wash: 15000, showers: 3000, repairs: 75000, tires: 75000, roadside: 75000 }),
	defSharePct: 10,
	readsPerPass: 20,
	readsPerDay: 100,
	intervalMin: 30,
});
const MODES = Object.freeze(["off", "suggest", "on"]);

// The reader's output, after its own normalization (PR 2 builds it; PR 1 consumes it):
// {
//   ok: true,
//   isReceipt: boolean,
//   confidence: "high" | "medium" | "low",
//   date: "YYYY-MM-DD" | null,
//   totalCents: integer | null,
//   taxCents: integer | null,          // tax printed once for the ticket, if any
//   lines: [{ text: string <= 120, cents: integer >= 0, category: CATEGORIES[i],
//             confidence: "high" | "medium" | "low", gallons: number | null,
//             taxCents: integer | null }]  // at most 40 lines
// }
// or { ok: false, error: "unavailable" | "transient" | "failed" | "no_key" }:
//   unavailable  the key or the quota is refused; the pass waits
//   transient    a 5xx, a timeout or a network error after the reader's tries; the pass waits
//   failed       an answer came back and failed the shape check, or our request was refused; UNREAD
//   no_key       no key set; the pass waits
const MAX_LINES = 40;
const MAX_LINE_TEXT = 120;

module.exports = {
	RULES_VERSION, CATEGORIES, APPROVED, PERSONAL, VERDICTS, REASONS,
	DEFAULT_SETTINGS, MODES, MAX_LINES, MAX_LINE_TEXT,
};
