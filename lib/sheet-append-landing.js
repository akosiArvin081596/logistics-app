"use strict";
// Where a new sheet row lands. values.append writes from the first column of the
// "table" it finds in the range it is given, so a bare tab name let stray cells far
// right move a new load out of column A, where no screen reads it. Pure.

const brokerContact = require("./broker-contact");

const NOTICE_TYPE = "sheet-row-misplaced";
const ANSWER_CODE = "SHEET_ROW_MISPLACED";

// The tab quoted as A1 notation quotes it (an apostrophe doubled), then columns
// A and B only: Google looks for the table there. Every real Job Tracking row
// holds its Load ID in B, so the table ends at the last real load and starts at A.
function anchorRange(title) {
	return `'${String(title == null ? "" : title).replace(/'/g, "''")}'!A:B`;
}

// The cells of a range Google answered ("'Job Tracking'!X740:AW740", the tab
// unquoted, or one cell): { startColumn, startRow, endColumn, endRow }, or null.
// Only what follows the last "!" is read, so a tab name holding "!" can't mislead it.
const CELLS_RE = /^([A-Z]{1,3})([1-9]\d{0,6})(?::([A-Z]{1,3})([1-9]\d{0,6}))?$/i;
function parseRange(range) {
	if (typeof range !== "string" || range.length > 300) return null;
	const bang = range.lastIndexOf("!");
	if (bang < 1) return null;
	const m = CELLS_RE.exec(range.slice(bang + 1).trim());
	if (!m) return null;
	const startRow = Number(m[2]);
	return {
		startColumn: m[1].toUpperCase(),
		startRow,
		endColumn: (m[3] || m[1]).toUpperCase(),
		endRow: m[4] ? Number(m[4]) : startRow,
	};
}

// One append's answer (the API's `data`). ok only when the new row starts in
// column A, below row 1, on the row right after the table Google says it found (when
// it names one). Row 1 is the header row; no range at all can't be placed either.
function landingVerdict(data) {
	const answer = data && typeof data === "object" ? data : {};
	const updates = answer.updates && typeof answer.updates === "object" ? answer.updates : {};
	const updatedRange = typeof updates.updatedRange === "string" ? updates.updatedRange : "";
	const tableRange = typeof answer.tableRange === "string" ? answer.tableRange : "";
	const updated = parseRange(updatedRange);
	const table = parseRange(tableRange);
	const verdict = {
		ok: false,
		reason: "",
		updatedRange: oneLine(updatedRange, 120),
		tableRange: oneLine(tableRange, 120),
		startCell: updated ? `${updated.startColumn}${updated.startRow}` : "",
		expectedRow: table ? table.endRow + 1 : null,
	};
	if (!updated) verdict.reason = "no_range";
	else if (updated.startColumn !== "A") verdict.reason = "not_column_a";
	else if (updated.startRow === 1) verdict.reason = "header_row";
	else if (table && updated.startRow !== table.endRow + 1) verdict.reason = "not_next_row";
	else verdict.ok = true;
	return verdict;
}

function oneLine(value, max) {
	return String(value == null ? "" : value).replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function esc(value) {
	return String(value == null ? "" : value)
		.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// What a wrong landing sets off, worded once: the audit row, the alert email, the
// Super Admins' notice and the 500's body. They name the tab, the cells Google named
// and the Load ID only; the email and notice drop a Load ID holding an email or phone.
function misplacedReport({ sheet, loadId, verdict } = {}) {
	const v = verdict && typeof verdict === "object" ? verdict : landingVerdict(null);
	const tab = oneLine(sheet, 100) || "the sheet";
	const isJobTracking = tab.toLowerCase() === "job tracking";
	const rawId = oneLine(loadId, 60);
	const shownId = rawId && !brokerContact.hasContact(rawId) ? rawId : "";
	const what = isJobTracking ? (shownId ? `Load ${shownId}` : "A new load") : "A new row";
	const thing = isJobTracking ? "load" : "row";
	const verb = isJobTracking ? "create" : "add";
	const unnamed = v.reason === "no_range" || !v.startCell;
	const wrongRow = !unnamed && v.reason === "not_next_row" && v.expectedRow;
	let where;
	let effect;
	let fix;
	let answer;
	if (unnamed) {
		where = "Google didn't say where it wrote it";
		effect = `If it doesn't start in column A, the app can't show this ${thing}.`;
		fix = "Check the bottom of the sheet: the row should start in column A, on a row of its own.";
		answer = `The ${thing} was saved, but the sheet didn't say where. The office has been alerted to check it, so don't ${verb} it again.`;
	} else if (v.reason === "header_row") {
		where = `Google wrote it starting at cell ${v.startCell}, over the header row`;
		effect = "Every screen reads row 1 as the column names, so this tab's columns may not be found until it is put back.";
		fix = "Restore row 1 from the sheet's version history, then put the new values on a row of their own.";
		answer = `The ${thing} was saved in the wrong place in the sheet, over its header row. The office has been alerted to fix it, so don't ${verb} it again.`;
	} else if (wrongRow) {
		where = `Google wrote it starting at cell ${v.startCell}, not on row ${v.expectedRow} right after the rows above it`;
		effect = "It may sit below a gap, or over cells of another row.";
		fix = `Check row ${v.startCell.replace(/^[A-Z]+/, "")} in the sheet: if it landed over another row's cells, move it to a row of its own.`;
		answer = `The ${thing} was saved in the wrong place in the sheet. The office has been alerted to check it, so don't ${verb} it again.`;
	} else {
		where = `Google wrote it starting at cell ${v.startCell}, not in column A`;
		effect = `The app reads every row from column A across, so it can't show this ${thing}.`;
		fix = "Move its values in the sheet so they start in column A, on a row of its own.";
		answer = isJobTracking
			? "The load was saved in the wrong place in the sheet, so it won't show yet. The office has been alerted to move it, so don't create it again."
			: "The row was saved in the wrong place in the sheet. The office has been alerted to move it, so don't add it again.";
	}
	const listed = isJobTracking ? "Data Issues lists rows like this under \"Job Tracking rows out of place\"." : "";
	const title = `${what} was saved in the wrong place in ${tab}`;

	const html =
		`<p><b>${esc(title)}.</b> ${esc(where)}. ${esc(effect)}</p>` +
		(v.updatedRange
			? `<p>Google's answer: it wrote <code>${esc(v.updatedRange)}</code>` +
				(v.tableRange ? `, after the rows it took as the table, <code>${esc(v.tableRange)}</code>` : "") + ".</p>"
			: "") +
		`<p>Nothing was moved or repaired automatically. ${esc(fix)} If the ${thing} was entered again since, clear this copy instead. ` +
		`The person who saved it was told it went to the wrong place and not to ${verb} it again.</p>` +
		(listed ? `<p>${esc(listed)}</p>` : "") +
		`<p style="color:#888;font-size:12px;">Sent once for this save.</p>`;

	return {
		audit: {
			entityId: `${tab}!${v.updatedRange || "unknown"}`,
			details: JSON.stringify({ sheet: tab, loadId: rawId, updatedRange: v.updatedRange, tableRange: v.tableRange, reason: v.reason, expectedRow: v.expectedRow }),
		},
		email: { subject: title, html },
		notice: {
			type: NOTICE_TYPE,
			title,
			body: [`${where}.`, effect, "Nothing was moved.", fix, listed].filter(Boolean).join(" "),
			metadata: { sheet: tab, updatedRange: v.updatedRange, reason: v.reason },
		},
		answer: { error: answer, code: ANSWER_CODE },
	};
}

module.exports = { NOTICE_TYPE, ANSWER_CODE, anchorRange, parseRange, landingVerdict, misplacedReport };
