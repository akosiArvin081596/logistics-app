"use strict";
// Job Tracking rows out of place, for Data Issues: values past the last header
// column, or values with no Load ID. A load written from the wrong column looks
// like that, and no screen shows it. Pure; it returns no cell but a load number.

const LOAD_ID_HEADER_RE = /load.?id|job.?id/i;
// What a load number written in the wrong place usually is.
const LOAD_ID_LIKE_RE = /^\d{6,10}$/;
const MAX_ROWS = 200;
const MAX_COLUMNS = 60;

function columnLetter(index) {
	let n = Math.max(0, Math.floor(index)) + 1;
	let out = "";
	while (n > 0) {
		const rem = (n - 1) % 26;
		out = String.fromCharCode(65 + rem) + out;
		n = Math.floor((n - 1) / 26);
	}
	return out;
}

const filled = (v) => v !== null && v !== undefined && String(v).trim() !== "";

// `values`: the tab as the Sheets API reads it, header row first. A tab with no
// header or no Load ID column is not judged (readable: false), never read as clean.
function findStrayRows(values) {
	const rows = Array.isArray(values) ? values : [];
	const headers = Array.isArray(rows[0]) ? rows[0] : [];
	let lastHeader = -1;
	headers.forEach((h, i) => { if (filled(h)) lastHeader = i; });
	const loadIdAt = headers.findIndex((h) => LOAD_ID_HEADER_RE.test(String(h == null ? "" : h)));
	if (lastHeader < 0) return { readable: false, code: "JOB_TRACKING_SHAPE", error: "Job Tracking has no header row, so its rows can't be checked." };
	if (loadIdAt < 0) return { readable: false, code: "JOB_TRACKING_SHAPE", error: "Job Tracking has no Load ID column, so its rows can't be checked." };

	const found = [];
	let total = 0;
	for (let i = 1; i < rows.length; i++) {
		const row = Array.isArray(rows[i]) ? rows[i] : [];
		const cols = [];
		for (let j = 0; j < row.length; j++) if (filled(row[j])) cols.push(j);
		if (!cols.length) continue;
		const pastHeaders = cols[cols.length - 1] > lastHeader;
		const noLoadId = !filled(row[loadIdAt]);
		if (!pastHeaders && !noLoadId) continue;
		total++;
		if (found.length >= MAX_ROWS) continue;
		const likeAt = cols.find((j) => j !== loadIdAt && LOAD_ID_LIKE_RE.test(String(row[j]).trim()));
		found.push({
			row: i + 1,
			columns: cols.slice(0, MAX_COLUMNS).map(columnLetter),
			columnCount: cols.length,
			loadId: noLoadId ? "" : String(row[loadIdAt]).trim().slice(0, 40),
			loadIdLike: likeAt === undefined ? "" : String(row[likeAt]).trim(),
			loadIdLikeColumn: likeAt === undefined ? "" : columnLetter(likeAt),
			pastHeaders,
			noLoadId,
		});
	}
	return {
		readable: true,
		lastHeaderColumn: columnLetter(lastHeader),
		loadIdColumn: columnLetter(loadIdAt),
		rowsScanned: Math.max(0, rows.length - 1),
		rows: found,
		total,
		truncated: total > found.length,
	};
}

module.exports = { findStrayRows, columnLetter, MAX_ROWS, MAX_COLUMNS };
