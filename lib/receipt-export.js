"use strict";
// The receipts export (GET /api/expenses/receipts-download): which expenses a
// request asks for, and the name each receipt and each row gets in the ZIP.
// Who may ask, and reading the files, stay in server.js and lib/receipt-files.js.

const path = require("path");

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const NO_TRUCK = "No truck";
// Every expense in the dates is listed, a rejected one too: `status` tells them
// apart, because a rejected expense is not spend (EXPENSE_PNL_FILTER).
const COLUMNS = Object.freeze(["date", "truck", "expense_id", "driver", "load_id", "type", "vendor", "amount", "status",
	"description", "gallons", "odometer", "file_name"]);

function safeName(value) {
	return String(value).replace(/[^a-zA-Z0-9._-]/g, "_");
}

// The trucks are read from the URL itself: req.query turns a repeated `truck`
// into an array, or an object past its limit.
function parseExportQuery(url) {
	const q = new URL(url, "http://localhost").searchParams;
	const trucks = [...new Set(q.getAll("truck").map((t) => t.trim()).filter(Boolean))];
	const all = q.get("all") === "1";
	const from = q.get("from") || "";
	const to = q.get("to") || "";
	if (!from || !to || (!all && !trucks.length)) return { error: "truck (or all=1), from, and to query params are required (YYYY-MM-DD)" };
	if (all && trucks.length) return { error: "Ask for all trucks or for named trucks, not both" };
	if (!DAY_RE.test(from) || !DAY_RE.test(to)) return { error: "Dates must be YYYY-MM-DD" };
	if (to < from) return { error: "'to' must be on or after 'from'" };
	return { all, trucks, from, to, countOnly: q.get("check") === "1" };
}

// All trucks means every expense in the dates, one with no truck included.
function exportExpenses(db, { all, trucks, from, to }) {
	const named = all ? "" : `AND LOWER(TRIM(truck_unit)) IN (${trucks.map(() => "LOWER(?)").join(", ")})`;
	return db.prepare(
		`SELECT id, date, truck_unit, driver, load_id, type, vendor, amount, status, description, photo_data, gallons, odometer
		 FROM expenses
		 WHERE date >= ? AND date <= ? ${named}
		 ORDER BY date ASC, id ASC`
	).all(from, to, ...(all ? [] : trucks));
}

function zipFileName({ all, trucks, from, to }) {
	const who = all ? "all-trucks" : trucks.length === 1 ? safeName(trucks[0]) : `${trucks.length}-trucks`;
	return `${who}-receipts-${from}-to-${to}.zip`;
}

// One truck's receipts sit together in receipts/; more than one get a folder each.
// A unit number of dots must not read as a parent folder.
function receiptEntryName(expense, ext, { all, trucks }) {
	const unit = String(expense.truck_unit || "").trim();
	const folder = all || trucks.length > 1 ? `${unit ? safeName(unit).replace(/^\.+/, "_") : NO_TRUCK}/` : "";
	return folder + safeName(`${expense.date}_exp-${expense.id}${expense.load_id ? "_load-" + expense.load_id : ""}${ext}`);
}

// receiptPath(photoData) is the stored file's path, or "" when there is none to send.
// Returns the CSV's rows and the files to pack: [{ expenseId, path, name }].
function planExport(expenses, ask, receiptPath) {
	const files = [];
	const rows = [COLUMNS.slice()];
	for (const e of expenses) {
		const src = receiptPath(e.photo_data || "");
		const name = src ? receiptEntryName(e, path.extname(src).toLowerCase() || ".bin", ask) : "";
		if (src) files.push({ expenseId: e.id, path: src, name });
		rows.push([e.date, String(e.truck_unit || "").trim(), e.id, e.driver, e.load_id, e.type, e.vendor,
			Number(e.amount || 0).toFixed(2), e.status, e.description, e.gallons || "", e.odometer || "", name || "(no file)"]);
	}
	return { files, rows };
}

// One ZIP at a time, server-wide: a whole year's receipts is hundreds of MB.
// Returns the function that frees the slot, or null while another ZIP runs.
let running = false;
function takeExportSlot() {
	if (running) return null;
	running = true;
	let held = true;
	return () => {
		if (!held) return;
		held = false;
		running = false;
	};
}

module.exports = { COLUMNS, NO_TRUCK, parseExportQuery, exportExpenses, zipFileName, planExport, takeExportSlot, exportRunning: () => running };
