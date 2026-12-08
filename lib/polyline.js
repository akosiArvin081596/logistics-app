"use strict";
// A route's points as Google's encoded polyline text (precision 5), for the
// customer tracking page. The text holds only the characters "?" to "~", never a
// digit, so the page's check for a protected number can't read a run of
// coordinates as one long number. client/src/lib/polyline.js decodes it.
//
// Pure: no I/O.

const PRECISION = 1e5;
// The characters an encoded polyline is made of ("?" to "~").
const POLYLINE_RE = /^[\x3f-\x7e]{2,40000}$/;

// At most `max` of `points`, evenly spread, the first and last always kept.
function thin(points, max) {
	if (!Array.isArray(points) || points.length <= max || max < 2) return Array.isArray(points) ? points : [];
	const out = new Array(max);
	const stride = (points.length - 1) / (max - 1);
	for (let i = 0; i < max; i++) out[i] = points[Math.round(i * stride)];
	return out;
}

function encodeValue(v) {
	let n = v < 0 ? ~(v << 1) : v << 1;
	let s = "";
	while (n >= 0x20) {
		s += String.fromCharCode((0x20 | (n & 0x1f)) + 63);
		n >>= 5;
	}
	return s + String.fromCharCode(n + 63);
}

// [{ latitude, longitude }] -> encoded text, or null when fewer than two points are usable.
function encodePolyline(points, { max = 200 } = {}) {
	const ok = (Array.isArray(points) ? points : []).filter((p) => p && Number.isFinite(p.latitude) && Number.isFinite(p.longitude)
		&& Math.abs(p.latitude) <= 90 && Math.abs(p.longitude) <= 180);
	const pts = thin(ok, max);
	if (pts.length < 2) return null;
	let lat = 0;
	let lng = 0;
	let out = "";
	for (const p of pts) {
		const la = Math.round(p.latitude * PRECISION);
		const ln = Math.round(p.longitude * PRECISION);
		out += encodeValue(la - lat) + encodeValue(ln - lng);
		lat = la;
		lng = ln;
	}
	return out;
}

module.exports = { POLYLINE_RE, thin, encodePolyline };
