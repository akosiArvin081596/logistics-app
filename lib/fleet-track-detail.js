"use strict";
// THE CUSTOMER TRACKING PAGE'S CLICK PANEL: one listed load's values, from the
// `page` inputs lib/eta-digest-job.js build({ page: true }) hands in and
// lib/eta-digest.js hands back on the row (with the raw fix, the legs, the
// on-time verdict and the name parts its checks refuse).
//
//   detailOf(page, { cls, fixAgeMs, zone }) -> {
//     driver               the load's Driver cell as a name, or null
//     origin, destination  "City, ST" of the pickup and drop-off, or null
//     pickupAppointment, deliveryAppointment
//                          the appointment as the on-time badge reads it, or null
//     fix                  { lat, lng, ageMs } of the truck's last fix, or null
//     movement             "moving", "stopped" or null
//     onTime               the digest's on-time verdict: true, false or null
//     route                [{ leg, path }]: to_receiver, to_shipper, loaded
//   }
//
// Every value passes its own check or is null: a name is letters, spaces and
// . ' - only; a town passes the digest's location rules; an appointment is the
// parsed instant written again, never the cell's own text; a line is encoded
// polyline text only (lib/polyline.js). lib/customer-track-links.js decides
// which of them are served.
//
// MOVING OR STOPPED is dispatch's rule: a fix under 15 minutes old above 5 mph
// (MOVING_MPS, lib/voice-note-gate.js, the one lib copy of that threshold) is
// moving, at or below it stopped. An older fix says stopped when the truck is
// (lib/eta-digest.js truckStopped(): evidence, not one reading) while its town
// still shows (72 hours): a parked truck's ELD goes quiet. Any other older fix,
// or no readable speed, says neither.
//
// Pure: no network, database, files, environment or clock. `zone` (the business
// zone, for an appointment nothing else places) comes from the caller.

const D = require("./eta-digest");
const eldPosition = require("./eld-position");
const brokerContact = require("./broker-contact");
const { parseAppointment } = require("./kpi-appointments");
const { MOVING_MPS } = require("./voice-note-gate");
const { POLYLINE_RE } = require("./polyline");

const MOVEMENT_FRESH_MS = 15 * 60 * 1000;
const DRIVER_NAME_RE = /^[A-Za-z][A-Za-z .'-]{0,59}$/;
const COUNTRY_PART_RE = /^(?:US|USA|U\.S\.A?\.?|United States(?: of America)?)$/i;
// The lines each status draws, as [the digest's leg, the panel's name]: from the
// truck to the receiver or the shipper, and the shipper to the receiver.
const PANEL_LEGS = Object.freeze({
	in_transit: [["delivery", "to_receiver"]],
	pre_pickup: [["pickup", "to_shipper"], ["loaded", "loaded"]],
	at_pickup: [["loaded", "loaded"]],
	not_started: [["loaded", "loaded"]],
});

const text = (v, cap) => String(v == null ? "" : v).slice(0, cap).trim();

function driverNameOf(raw) {
	const v = text(raw, 80).replace(/\s{1,80}/g, " ");
	if (!v || !DRIVER_NAME_RE.test(D.fold(v)) || brokerContact.hasContact(v)) return null;
	return v;
}

// "City, ST" from a stop's address: the two comma parts before a trailing
// country part (a line break read as a comma), each by the location cell's rules.
function stopPlace(raw, tokens) {
	const parts = text(raw, 300).replace(/\r?\n/g, ",").split(",").map((p) => p.trim()).filter(Boolean);
	let end = parts.length - 1;
	if (end > 0 && COUNTRY_PART_RE.test(parts[end])) end--;
	if (end < 1) return null;
	const city = parts[end - 1];
	const names = Array.isArray(tokens) ? tokens : [];
	if (!D.CITY_RE.test(city) || D.personShaped(city, names, { wholeWord: true })) return null;
	const st = D.stateCode(parts[end], names);
	return st.code ? `${city}, ${st.code}` : null;
}

const FORMATS = new Map();
function formatter(zone, kind) {
	const key = `${zone}|${kind}`;
	let f = FORMATS.get(key);
	if (!f) {
		if (FORMATS.size > 100) FORMATS.clear();
		const opts = kind === "day"
			? { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }
			: { timeZone: zone, hour: "numeric", minute: "2-digit", timeZoneName: "short", ...(kind === "dated" ? { month: "short", day: "numeric" } : {}) };
		f = new Intl.DateTimeFormat("en-US", opts);
		FORMATS.set(key, f);
	}
	return f;
}
const zoned = (ms, zone, kind) => formatter(zone, kind).format(ms);
// A bare day ("2026-12-04") as "Dec 4", anchored at 12:00 UTC.
const dayText = (day) => {
	const [y, mo, d] = String(day).split("-").map(Number);
	return formatter("UTC", "dated").formatToParts(Date.UTC(y, mo - 1, d, 12)).filter((p) => p.type === "month" || p.type === "day").map((p) => p.value).join(" ");
};

// An appointment cell as the on-time badge reads it (lib/eta-on-time.js, through
// parseAppointment() on the stop's clock): "Dec 4, 2:00 PM CST",
// "Dec 4, 8:00 AM CST - 2:00 PM CST", "Dec 4", "Dec 4, first come, first served".
function appointmentText(raw, { address = "", point = null, zone = null } = {}) {
	const s = text(raw, 200);
	if (!s) return null;
	let a;
	try {
		a = parseAppointment(s, {
			destAddress: text(address, 300),
			destLat: point && Number.isFinite(point.latitude) ? point.latitude : null,
			destLng: point && Number.isFinite(point.longitude) ? point.longitude : null,
			fallbackZone: typeof zone === "string" ? zone : null,
		});
	} catch {
		return null;
	}
	if (!a || a.status !== "ok") return null;
	try {
		if (a.kind === "date_only") return dayText(a.day);
		if (a.kind === "fcfs") return `${dayText(a.day)}, first come, first served`;
		if (!Number.isFinite(a.deadlineMs)) return null;
		if (a.kind === "window" && Number.isFinite(a.startMs) && a.startMs !== a.deadlineMs) {
			const sameDay = zoned(a.startMs, a.zone, "day") === zoned(a.deadlineMs, a.zone, "day");
			return `${zoned(a.startMs, a.zone, "dated")} - ${zoned(a.deadlineMs, a.zone, sameDay ? "time" : "dated")}`;
		}
		return zoned(a.deadlineMs, a.zone, "dated");
	} catch {
		return null;
	}
}

const pointOf = (v) => (v && Number.isFinite(v.latitude) && Number.isFinite(v.longitude) ? v : null);

// `fixAgeMs` is the row's own (the digest's clock): null for no fix or one stamped ahead.
function detailOf(page, { cls, fixAgeMs = null, zone = null } = {}) {
	const p = page && typeof page === "object" ? page : {};
	const raw = p.fix && typeof p.fix === "object" ? p.fix : null;
	const ageMs = Number.isFinite(fixAgeMs) && fixAgeMs >= 0 ? fixAgeMs : null;
	const lat = raw ? Number(raw.lat) : NaN;
	const lng = raw ? Number(raw.lng) : NaN;
	const placed = ageMs !== null && Number.isFinite(lat) && Number.isFinite(lng);
	const speed = raw && raw.speed != null && raw.speed !== "" ? Number(raw.speed) : NaN;
	let moving = null;
	if (placed && Number.isFinite(speed)) {
		if (ageMs < MOVEMENT_FRESH_MS) moving = speed > MOVING_MPS;
		else if (eldPosition.lastKnownPlaceShows(ageMs) && D.truckStopped(raw, Number(raw.atMs) + ageMs)) moving = false;
	}
	// A truck leg was asked only from a fix the digest may measure from (fixGivesEta()).
	const fresh = placed && D.etaFromFixAge(ageMs, raw);
	const legs = p.legs && typeof p.legs === "object" ? p.legs : {};
	const route = [];
	for (const [name, label] of PANEL_LEGS[cls] || []) {
		if (name !== "loaded" && !fresh) continue;
		const leg = legs[name];
		const path = leg && typeof leg.path === "string" && POLYLINE_RE.test(leg.path) ? leg.path : null;
		if (path) route.push({ leg: label, path });
	}
	return {
		driver: driverNameOf(p.driverName),
		origin: stopPlace(p.pickupAddress, p.tokens),
		destination: stopPlace(p.dropoffAddress, p.tokens),
		pickupAppointment: appointmentText(p.pickupAppointment, { address: p.pickupAddress, point: pointOf(p.origin), zone }),
		deliveryAppointment: appointmentText(p.deliveryAppointment, { address: p.dropoffAddress, point: pointOf(p.dest), zone }),
		fix: placed ? { lat, lng, ageMs } : null,
		movement: moving === null ? null : moving ? "moving" : "stopped",
		onTime: p.onTime === true || p.onTime === false ? p.onTime : null,
		route,
	};
}

module.exports = {
	MOVEMENT_FRESH_MS,
	PANEL_LEGS,
	driverNameOf,
	stopPlace,
	appointmentText,
	detailOf,
};
