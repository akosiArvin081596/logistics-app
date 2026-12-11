"use strict";
// THE CHR ETA DIGEST JOB: at each slot of lib/eta-digest-schedule.js (07:30 and
// 14:30 Central) one message listing C.H. Robinson's Assigned and In Transit
// loads with each truck's place, miles left and ETA. lib/eta-digest.js builds it
// from the inputs gathered here; lib/eta-digest-send.js sends it. server.js's
// <eta-digest-wiring> block hands in the dependencies.
//
// CHR_ETA_DIGEST_MODE, read once by readSettings():
//   off     unset, or anything but "shadow" or "live": no tick, no route call, no
//           mail, no notice; the Super Admin preview answers 404.
//   shadow  each slot's internal copy (CHR's copy plus "Internal only") goes to
//           CHR_ETA_DIGEST_INTERNAL_TO alone, under the preview subject.
//   live    CHR's copy goes to CHR_ETA_DIGEST_TO, one address exactly on
//           chrobinson.com; the internal inbox is Cc'd only when a row is behind
//           its appointment, and gets the internal copy as well whenever a row
//           was flagged or dropped.
// Zero loads, or a CHR deny-list hit: the internal note alone, in both modes. A
// refused CHR address, no usable internal address or no deny list: the slot is
// held, nothing is sent, and Super Admins get an in-app notice. The deny list
// is matched with the CHR connection's own values as well (in memory only). A
// replica starts no tick and holds no mailbox; its preview answers only with
// CHR_ETA_DIGEST_PREVIEW_ENABLED, which replica:start --enable sets for one start.
//
// ONE MAIL TO CHR PER SLOT. A slot is claimed with an INSERT (slot_key is UNIQUE)
// before anything is built or sent, so another tick, process or restart finds the
// row and sends nothing. Each Message-ID is recorded before its SMTP call. A send
// whose answer is lost is recorded unanswered and never sent again; a slot more
// than 45 minutes old is recorded missed and never mailed late.
//
// WHAT LEAVES IT. CHR's copy holds load numbers, units, City ST, miles, ETAs and
// fixed notes only. Logs, notices, audit rows and the table hold slot keys,
// counts and codes: never a driver, an address or a cell of a load. The
// customer tracking page's build (build({ page: true })) also hands each listed
// load's click-panel inputs through lib/eta-digest.js, which hands them back on
// the row untouched (lib/fleet-track-detail.js checks them); they never reach
// either copy of the message.

const E = require("./chr-events");
const D = require("./eta-digest");
const S = require("./eta-digest-schedule");
const Send = require("./eta-digest-send");
const rules = require("./auto-invoice-rules");
const eldPosition = require("./eld-position");
const voiceNote = require("./voice-note-gate");
const geolib = require("geolib");
const { addDays } = require("./kpi-schedule");
const { DROPOFF_APPOINTMENT_COL_RE } = require("./eta-on-time");
const { encodePolyline } = require("./polyline");

const MODES = Object.freeze(["off", "shadow", "live"]);
const TABLE = "chr_eta_digest_runs";
const STATES = Object.freeze(["claimed", "sent", "suppressed", "held", "missed", "failed", "unanswered"]);
const PREVIEW_PATH = "/api/admin/chr-eta-digest/preview";
const MIN_MS = 60 * 1000;
// Clear of a deploy's start-up burst, and well inside the 45-minute catch-up.
const BOOT_DELAY_MS = 3 * MIN_MS;
const TICK_MS = MIN_MS;
// A claim this old that never finished was left by a process that stopped: its
// worst case (every Routes call timing out, then SMTP) is well under it.
const INTERRUPTED_AFTER_MS = 60 * MIN_MS;
const PREVIEW_COOLDOWN_MS = MIN_MS;
const SYSTEM_ACTOR = Object.freeze({ session: Object.freeze({ user: Object.freeze({ id: 0, username: "eta-digest", role: "system" }) }) });
const NOTICE_TITLE = "C.H. Robinson ETA digest";
const COUNTRY_PART_RE = /^(?:USA?|United States)$/i;

const DEP_NAMES = Object.freeze([
	"db", "settings", "denyList", "denyExact", "now", "getJobTrackingCached", "liveJobTrackingView", "truckResolver", "deviceResolver",
	"linkedSinceMs", "readFix", "stopPointsFor", "instructionStopsFor", "driverNames", "route", "sendMail", "newMessageId",
	"mailbox", "notify", "logAudit", "log",
]);
const REQUIRED_DEPS = Object.freeze([
	"db", "settings", "getJobTrackingCached", "liveJobTrackingView", "truckResolver", "deviceResolver", "stopPointsFor",
	"route", "sendMail", "mailbox", "notify", "logAudit",
]);

// ------------------------------------------------------------------ settings

// One address exactly on chrobinson.com: no subdomain, display name, list or
// trailing character (the exact-domain test of AUTO_INVOICE_SEND_DOMAINS).
function chrAddressOk(v) {
	return Send.plainAddress(v) && rules.emailDomain(v) === E.CHR_DOMAIN;
}

// One plain address on any domain but chrobinson.com or a subdomain of it, so
// shadow mode can never address CHR.
function internalAddressOk(v) {
	if (!Send.plainAddress(v)) return false;
	const domain = rules.emailDomain(v);
	return domain !== "" && !E.isChrDomain(domain);
}

// Read once, at start. In a replica the mode is off unless
// CHR_ETA_DIGEST_PREVIEW_ENABLED is exactly "true", and then only the preview
// answers; no address is read there.
function readSettings(env = {}, { replica = false } = {}) {
	const isReplica = replica === true;
	const raw = String(env?.CHR_ETA_DIGEST_MODE ?? "").trim();
	const known = MODES.includes(raw);
	const replicaPreview = isReplica && String((env && env.CHR_ETA_DIGEST_PREVIEW_ENABLED) ?? "").trim() === "true";
	const mode = isReplica ? (replicaPreview ? "shadow" : "off") : (known ? raw : "off");
	const to = mode === "live" && !isReplica ? String(env?.CHR_ETA_DIGEST_TO ?? "").trim() : "";
	const internalTo = isReplica ? "" : String(env?.CHR_ETA_DIGEST_INTERNAL_TO ?? "").trim();
	return Object.freeze({
		mode,
		replica: isReplica,
		modeUnknown: !isReplica && raw !== "" && !known,
		to: chrAddressOk(to) ? to : "",
		toRefused: mode === "live" && !chrAddressOk(to),
		internalTo: internalAddressOk(internalTo) ? internalTo : "",
		internalRefused: internalTo !== "" && !internalAddressOk(internalTo),
		greeting: String(env?.CHR_ETA_DIGEST_GREETING ?? "").slice(0, 200),
	});
}

// The slot times as the schedule module holds them, so the log can't name hours the schedule doesn't run
// (scripts/test-kpi-schedule.js §8 keeps written-out Central times out of lib/).
const SLOT_WORDS = `${S.SLOT_TIMES.map((t) => `${String(t.hour).padStart(2, "0")}:${String(t.minute).padStart(2, "0")}`).join(" and ")} (${S.ZONE})`;

// The start-up lines, in fixed words: never a setting's value.
function startLines(s) {
	if (s.replica) {
		return [["log", s.mode === "off" ? "[eta-digest] off in a replica" : "[eta-digest] replica: the Super Admin preview only (CHR_ETA_DIGEST_PREVIEW_ENABLED); no tick and no mail"]];
	}
	const lines = [];
	if (s.modeUnknown) lines.push(["warn", "[eta-digest] CHR_ETA_DIGEST_MODE is not off, shadow or live: read as off"]);
	if (s.mode === "off") {
		lines.push(["log", "[eta-digest] off (CHR_ETA_DIGEST_MODE): no digest is scheduled"]);
		return lines;
	}
	lines.push(["log", s.mode === "live"
		? `[eta-digest] live: digests at ${SLOT_WORDS} to C.H. Robinson`
		: `[eta-digest] shadow: digests at ${SLOT_WORDS} to the internal inbox only`]);
	if (s.mode === "live" && s.toRefused) lines.push(["warn", "[eta-digest] CHR_ETA_DIGEST_TO is not one address on chrobinson.com: every slot is held"]);
	if (!s.internalTo) lines.push(["warn", `[eta-digest] CHR_ETA_DIGEST_INTERNAL_TO is ${s.internalRefused ? "not one address off chrobinson.com" : "not set"}: every slot is held`]);
	return lines;
}

// ------------------------------------------------------------------ inputs

// RouteMate writes its place as a distance and bearing from a town: "5mi NW of
// Waco, TX". The town is what CHR is shown; anything else fails the city check.
const ROUTEMATE_PREFIX_RE = /^\d{1,4}(?:\.\d{1,2})?\s?(?:mi|km)\s{1,3}(?:N|NNE|NE|ENE|E|ESE|SE|SSE|S|SSW|SW|WSW|W|WNW|NW|NNW)\s{1,3}of\s{1,3}/i;
// What is left of a prefix that did not match whole (a bearing with no distance):
// never shown as a city.
const PREFIX_LEFTOVER_RE = /^(?:N|NNE|NE|ENE|E|ESE|SE|SSE|S|SSW|SW|WSW|W|WNW|NW|NNW)\s{1,3}of\s/i;

// "City, ST" from a fix's geocoded place: the two comma parts before a trailing
// country part, the city without RouteMate's prefix. lib/eta-digest.js checks
// each by its own rules.
function placeOf(raw) {
	const parts = String(raw == null ? "" : raw).slice(0, 300).split(",").map((p) => p.trim()).filter(Boolean);
	let end = parts.length - 1;
	if (end > 0 && COUNTRY_PART_RE.test(parts[end])) end--;
	if (end < 1) return { city: "", state: "" };
	const city = parts[end - 1].replace(ROUTEMATE_PREFIX_RE, "");
	return { city: PREFIX_LEFTOVER_RE.test(city) ? "" : city, state: parts[end] };
}

// A traffic-aware route answer ({ routes, recommendedIdx }) as one leg: the
// recommended route's minutes and miles, or null.
function legOfRoute(r) {
	if (!r || !Array.isArray(r.routes) || !r.routes.length) return null;
	const idx = r.recommendedIdx;
	if (!Number.isInteger(idx) || idx < 0 || idx >= r.routes.length) return null;
	const best = r.routes[idx] || {};
	const minutes = Number(best.durationMin);
	const miles = Number(best.distanceMiles);
	if (!Number.isFinite(minutes) || minutes < 0 || !Number.isFinite(miles) || miles < 0) return null;
	return { minutes, miles };
}

// The customer tracking page's line for a leg: the recommended route's points from the
// same answer, at most PAGE_PATH_POINTS of them, as encoded polyline text; or null.
const PAGE_PATH_POINTS = 200;
function pathOfRoute(r) {
	if (!r || !Array.isArray(r.routes) || !Number.isInteger(r.recommendedIdx)) return null;
	const best = r.routes[r.recommendedIdx];
	return best && Array.isArray(best.points) ? encodePolyline(best.points, { max: PAGE_PATH_POINTS }) : null;
}

// The page's legs at most this many at a time, so a cold build doesn't add up every
// Routes wait. The email's build asks one at a time, as before.
const PAGE_LEG_CONCURRENCY = 4;
// The pickup appointment column the per-load tracker reads: an appointment column first.
const PICKUP_APPOINTMENT_COL_RE = /pickup.*appoint/i;
const PICKUP_DATE_COL_RE = /pickup.*date/i;

// Runs `tasks` (async functions) in order, at most `n` at a time; n = 1 is one after another.
// The first failure stops new ones from starting and is thrown.
async function runAtMost(tasks, n) {
	let next = 0;
	let failed = false;
	const worker = async () => {
		while (!failed && next < tasks.length) {
			const task = tasks[next++];
			try {
				await task();
			} catch (e) {
				failed = true;
				throw e;
			}
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, Math.min(n, tasks.length)) }, worker));
}

const pointOk = (p) => Boolean(p) && Number.isFinite(p.latitude) && Number.isFinite(p.longitude) && Math.abs(p.latitude) <= 90 && Math.abs(p.longitude) <= 180;

// The legs each listed status shows, so no other is asked for: `truck` legs
// start at the truck and need a fix that may give an ETA; `always` legs start at
// the shipper (the page's haul line, and the drive after loading).
// lib/eta-digest.js decides the row again from what it is handed.
const LEGS_BY_STATUS = Object.freeze({
	"in transit": Object.freeze({ truck: ["delivery"], always: [] }),
	"heading to shipper": Object.freeze({ truck: ["pickup"], always: ["loaded"] }),
	dispatched: Object.freeze({ truck: [], always: ["loaded"] }),
	assigned: Object.freeze({ truck: [], always: ["loaded"] }),
	"at shipper": Object.freeze({ truck: [], always: ["loaded"] }),
	loading: Object.freeze({ truck: [], always: ["loaded"] }),
});
// A status cell is sheet text: only the map's own keys count, never "constructor".
const legRuleOf = (status) => (Object.prototype.hasOwnProperty.call(LEGS_BY_STATUS, status) ? LEGS_BY_STATUS[status] : null);
// lib/eta-digest.js's status column rule: "Status" (or "Job Status"), else any "status".
const STATUS_COL_RE = /^(job[\s._-]?)?status$/i;
const ANY_STATUS_COL_RE = /status/i;

function statusKey(row, headers) {
	const col = headers.find((h) => STATUS_COL_RE.test(h)) || headers.find((h) => ANY_STATUS_COL_RE.test(h));
	return col ? String(row[col] == null ? "" : row[col]).slice(0, 64).trim().replace(/\s{1,64}/g, " ").toLowerCase() : "";
}

// The legs to ask for: a truck leg only from a fix lib/eta-digest.js fixGivesEta()
// accepts (no ETA is given from any other).
function legsNeeded(status, fix, nowMs) {
	const rule = legRuleOf(status);
	if (!rule) return [];
	return [...(D.fixGivesEta(fix, nowMs) ? rule.truck : []), ...rule.always];
}

// Past the per-load tracker's 3 hours, a fix counts only when taken at or after
// the open link row's start, whoever opened it: an unknown link time is no
// longer bounded by that window (lib/fleet-track-idle.js holds the same rule).
const OPEN_LINK_SQL = "SELECT assigned_from FROM eld_device_assignments WHERE truck_id = ? AND routemate_vehicle_id = ? AND assigned_until = ''";

// The newest clean fix of a device, named columns only, among fixes stamped at
// or before the build's clock and no more than FIX_AHEAD_OF_RECEIPT_MS after the
// server received them (fetched_at, UTC). A device clock running ahead can so
// neither hide the real fixes nor pass later as a current one.
const FIX_AHEAD_OF_RECEIPT_MS = 5 * 60 * 1000;
const FIX_SQL = `SELECT location_date_ms AS ms, latitude AS lat, longitude AS lng, speed, geocoded_location AS place
	FROM routemate_telemetry
	WHERE routemate_vehicle_id = ? AND dropped_reason = ''
	  AND location_date_ms <= ?
	  AND location_date_ms <= CAST(strftime('%s', fetched_at) AS INTEGER) * 1000 + ?
	ORDER BY location_date_ms DESC LIMIT 1`;

// A truck's fixes in the half hour up to its newest, by the same receipt rule: twice the
// 15 minutes a stop must last, so a stop that long shows across a gap in the feed.
const STOP_LOOKBACK_MS = 2 * D.STOPPED_EVIDENCE_MS;
const RECENT_FIXES_SQL = `SELECT location_date_ms AS ms, latitude AS lat, longitude AS lng, speed
	FROM routemate_telemetry
	WHERE routemate_vehicle_id = ? AND dropped_reason = ''
	  AND location_date_ms <= ? AND location_date_ms >= ?
	  AND location_date_ms <= CAST(strftime('%s', fetched_at) AS INTEGER) * 1000 + ?
	ORDER BY location_date_ms DESC LIMIT 200`;

// ------------------------------------------------------------------ the job

function create(deps) {
	const d = deps && typeof deps === "object" ? deps : {};
	for (const k of Object.keys(d)) {
		if (!DEP_NAMES.includes(k)) throw new Error(`eta-digest-job: ${String(k).slice(0, 40)} is not a dependency of this module`);
	}
	for (const k of REQUIRED_DEPS) if (!d[k]) throw new Error(`eta-digest-job: ${k} is required`);
	if (!d.readFix && typeof d.linkedSinceMs !== "function") throw new Error("eta-digest-job: linkedSinceMs is required without readFix");
	const { db, settings } = d;
	const log = d.log || console;
	const clock = typeof d.now === "function" ? d.now : () => Date.now();
	const denyList = typeof d.denyList === "string" ? d.denyList : "";
	// The CHR connection's own values: held here and handed to the redactor only.
	const denyExact = Object.freeze((Array.isArray(d.denyExact) ? d.denyExact : []).map((v) => String(v == null ? "" : v)));
	const denyListLoaded = E.createRedactor({ denyList }).count > 0;
	// The customer tracking page's last check on what it serves, with the same values: they stay here.
	const pageRedactor = E.createRedactor({ denyList, exact: denyExact });
	const newMessageId = typeof d.newMessageId === "function" ? d.newMessageId : Send.newMessageId;
	const mode = MODES.includes(settings.mode) ? settings.mode : "off";
	const jobOn = mode !== "off" && settings.replica !== true;
	const iso = (ms) => new Date(ms).toISOString();

	db.exec(`
		CREATE TABLE IF NOT EXISTS ${TABLE} (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			slot_key TEXT NOT NULL UNIQUE,
			mode TEXT NOT NULL,
			state TEXT NOT NULL CHECK (state IN (${STATES.map((s) => `'${s}'`).join(", ")})),
			row_count INTEGER NOT NULL DEFAULT 0,
			stale_count INTEGER NOT NULL DEFAULT 0,
			late_count INTEGER NOT NULL DEFAULT 0,
			routing_count INTEGER NOT NULL DEFAULT 0,
			message_id TEXT NOT NULL DEFAULT '',
			note_message_id TEXT NOT NULL DEFAULT '',
			error_code TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL,
			finished_at TEXT NOT NULL DEFAULT ''
		)
	`);
	for (const [level, line] of startLines(settings)) (level === "warn" ? log.warn : log.log)(line);

	const readFix = typeof d.readFix === "function" ? d.readFix : (() => {
		let read = null;
		return (device, truckId, readAt) => {
			read = read || db.prepare(FIX_SQL);
			const r = read.get(device, readAt, FIX_AHEAD_OF_RECEIPT_MS);
			if (!r) return null;
			const fix = { ms: Number(r.ms), lat: Number(r.lat), lng: Number(r.lng) };
			if (!Number.isFinite(fix.ms) || !pointOk({ latitude: fix.lat, longitude: fix.lng }) || (fix.lat === 0 && fix.lng === 0)) return null;
			// The newest fix taken before the device's link to this truck: every
			// older one was too (lib/eld-position.js).
			if (eldPosition.fixPredatesLink(fix.ms, d.linkedSinceMs(truckId, device))) return null;
			const place = placeOf(r.place);
			// Speed in m/s, as both ELD feeds store it: only the page's moving or stopped reads it.
			const speed = r.speed === null || r.speed === undefined ? NaN : Number(r.speed);
			return { lat: fix.lat, lng: fix.lng, atMs: fix.ms, city: place.city, state: place.state, speed };
		};
	})();
	// A fix older than the per-load tracker's window, kept only when taken at or after the
	// truck's open link row for that device; any failure to read the row drops it.
	let openLink = null;
	const oldFixLinked = (truckId, device, fix, atMs) => {
		const fixMs = Number(fix && fix.atMs);
		if (!(atMs - fixMs > eldPosition.PUBLIC_TRACK_MAX_FIX_AGE_MS)) return true;
		let row;
		try {
			openLink = openLink || db.prepare(OPEN_LINK_SQL);
			row = openLink.get(truckId, device);
		} catch (e) {
			log.error(`[eta-digest] a device link could not be read (${errorKind(e)})`);
			return false;
		}
		const since = row ? Date.parse(String(row.assigned_from || "")) : NaN;
		return Number.isFinite(since) && fixMs >= since;
	};
	// The stop evidence lib/eta-digest.js truckStopped() reads, from the device's fixes before its
	// newest (those since its link): stoppedSinceMs, lib/voice-note-gate.js stoppedSinceMs() (the
	// fixes stayed within its GPS noise, 150 m, since then); moveUnseen, the last two distinct
	// fixes further apart than that with no speed above the threshold on either (a device that
	// stores a missing speed as 0). A read that fails is no evidence of a stop.
	let recentRead = null;
	const stopEvidence = (device, truckId, fix) => {
		const atMs = Number(fix.atMs);
		let rows;
		try {
			recentRead = recentRead || db.prepare(RECENT_FIXES_SQL);
			rows = recentRead.all(device, atMs, atMs - STOP_LOOKBACK_MS, FIX_AHEAD_OF_RECEIPT_MS);
		} catch (e) {
			log.error(`[eta-digest] a truck's recent fixes could not be read (${errorKind(e)})`);
			return { stoppedSinceMs: null, moveUnseen: true };
		}
		const linked = typeof d.linkedSinceMs === "function" ? d.linkedSinceMs(truckId, device) : null;
		const fixes = rows
			.map((r) => ({ location_date_ms: Number(r.ms), latitude: Number(r.lat), longitude: Number(r.lng), speed: r.speed === null ? NaN : Number(r.speed) }))
			.filter((f) => !eldPosition.fixPredatesLink(f.location_date_ms, linked));
		const seen = new Set();
		const placed = fixes.filter((f) => Number.isFinite(f.latitude) && Number.isFinite(f.longitude) && (f.latitude !== 0 || f.longitude !== 0)
			&& !seen.has(f.location_date_ms) && seen.add(f.location_date_ms));
		const fast = (f) => Number.isFinite(f.speed) && f.speed > voiceNote.MOVING_MPS;
		const moveUnseen = placed.length >= 2 && geolib.getDistance(placed[0], placed[1]) > voiceNote.GPS_NOISE_M && !fast(placed[0]) && !fast(placed[1]);
		return { stoppedSinceMs: voiceNote.stoppedSinceMs(fixes), moveUnseen };
	};
	const driverNames = typeof d.driverNames === "function"
		? d.driverNames
		: () => db.prepare("SELECT driver_name FROM drivers_directory").all().map((r) => r.driver_name);
	const instructionStopsFor = typeof d.instructionStopsFor === "function" ? d.instructionStopsFor : () => null;

	const notify = (title, body) => {
		try {
			d.notify({ title, body });
		} catch {
			log.error("[eta-digest] an in-app notice could not be written");
		}
	};
	const audit = (action, key, details) => {
		try {
			d.logAudit(SYSTEM_ACTOR, action, "chr_eta_digest", key, details);
		} catch {
			log.error(`[eta-digest] audit ${action} failed`);
		}
	};

	// ---------------------------------------------------------------- build

	// `path`: the page's build also keeps the route's line, from the same answer.
	async function legOf(from, to, { path = false } = {}) {
		if (!pointOk(from) || !pointOk(to)) return null;
		let answer;
		try {
			// Only { alternatives: true } asks Google for live traffic (TRAFFIC_AWARE_OPTIMAL).
			answer = await d.route(from, to, { alternatives: true });
		} catch {
			return null;
		}
		const one = legOfRoute(answer);
		const line = one && path ? pathOfRoute(answer) : null;
		return line ? { ...one, path: line } : one;
	}

	// The digest for the slot at slotMs. Reads only; sends and writes nothing.
	// `leg` (the customer tracking page's reuse and daily cap) is asked for each routable leg
	// instead of Google Routes: handed what the leg is and the call to make, it answers the leg or null.
	// `page` (the customer tracking page): each listed load also carries `page`, the raw
	// inputs of the page's click panel (lib/fleet-track-detail.js checks each one), and each leg its line.
	// `idle` (lib/fleet-track-idle.js create(), the page only): the result also carries `idle`, the
	// trucks without a load, judged from this build's own read, clock and resolvers. The email never has it.
	async function build(slotMs, { preview = false, leg = null, page = false, idle = null } = {}) {
		const forPage = page === true;
		const withIdle = forPage && Boolean(idle) && typeof idle.rows === "function";
		const read = await d.getJobTrackingCached();
		const view = d.liveJobTrackingView(read);
		const headers = Array.isArray(view && view.headers) ? view.headers : [];
		const data = Array.isArray(view && view.data) ? view.data : [];
		const red = E.createRedactor({ denyList, exact: denyExact });
		const loadIdCol = headers.find((h) => E.COLUMN_RULES.loadId.test(h));
		const apptCol = headers.find((h) => DROPOFF_APPOINTMENT_COL_RE.test(h));
		const pickupApptCol = headers.find((h) => PICKUP_APPOINTMENT_COL_RE.test(h)) || headers.find((h) => PICKUP_DATE_COL_RE.test(h));
		const readAt = clock();
		let trucks = null;
		let devices = null;
		const truckAt = (name) => (trucks || (trucks = d.truckResolver())).forDriverAt(name, readAt);
		const deviceAt = (id) => (devices || (devices = d.deviceResolver())).vehicleForTruckAt(id, readAt);
		const unitRead = db.prepare("SELECT unit_number FROM trucks WHERE id = ?");
		const loads = [];
		const listed = [];
		for (const row of data) {
			// Every row goes to buildDigest(), which picks and counts the loads; only a
			// CHR load with a listed status is given its truck, fix and legs.
			const proj = E.projectRow(row, headers);
			const status = statusKey(row, headers);
			if (E.chrLoadTest(proj, { redactor: red }).verdict !== "chr" || !legRuleOf(status)) {
				loads.push({ row });
				continue;
			}
			const truck = proj.driverName ? truckAt(proj.driverName) : null;
			const truckId = truck ? Number(truck.truck_id) : NaN;
			const unitRow = Number.isFinite(truckId) ? unitRead.get(truckId) : null;
			const device = Number.isFinite(truckId) ? String(deviceAt(truckId) || "").trim() : "";
			// Bounded by the clock at this read; nowMs is read after every fix. Whichever feed
			// wrote it (RouteMate or Linxup), the device's newest clean fix is the one read.
			const fixAt = clock();
			const got = device ? readFix(device, truckId, fixAt) : null;
			const fix = got && oldFixLinked(truckId, device, got, fixAt) ? { ...got, ...stopEvidence(device, truckId, got) } : null;
			// The geofence's own points, under the Load ID as written.
			const points = d.stopPointsFor(row, headers, loadIdCol ? String(row[loadIdCol] || "").trim() : "") || {};
			const load = {
				row,
				unit: unitRow ? String(unitRow.unit_number == null ? "" : unitRow.unit_number) : "",
				fix,
				legs: {},
				appointment: apptCol ? String(row[apptCol] == null ? "" : row[apptCol]) : "",
				receiver: { address: proj.dropoffAddress, lat: points.dest ? points.dest.latitude : null, lng: points.dest ? points.dest.longitude : null },
				multiStop: E.multiStopSignal({ instructionStops: instructionStopsFor(proj.loadKey) }),
			};
			if (forPage) {
				load.page = {
					driverName: proj.driverName,
					pickupAddress: proj.pickupAddress,
					dropoffAddress: proj.dropoffAddress,
					pickupAppointment: pickupApptCol ? String(row[pickupApptCol] == null ? "" : row[pickupApptCol]) : "",
					deliveryAppointment: load.appointment,
					origin: points.origin || null,
					dest: points.dest || null,
				};
			}
			loads.push(load);
			listed.push({ load, status, points, loadNumber: proj.loadId, truckId });
		}
		// The clock is read after every fix, so a fix written during this build
		// never reads as ahead of it.
		const nowMs = clock();
		const asks = [];
		for (const { load, status, points, loadNumber } of listed) {
			const here = load.fix ? { latitude: load.fix.lat, longitude: load.fix.lng } : null;
			const ends = { pickup: [here, points.origin], loaded: [points.origin, points.dest], delivery: [here, points.dest] };
			for (const name of legsNeeded(status, load.fix, nowMs)) {
				const [from, to] = ends[name];
				const ask = () => legOf(from, to, { path: forPage });
				// A leg without both points is no call (legOf() answers null), so `leg` never counts one.
				asks.push(async () => {
					load.legs[name] = typeof leg === "function" && pointOk(from) && pointOk(to)
						? await leg({ loadNumber, name, fromTruck: legRuleOf(status).truck.includes(name), unit: load.unit, from, to, nowMs, stopped: D.truckStopped(load.fix, nowMs) }, ask)
						: await ask();
				});
			}
		}
		await runAtMost(asks, forPage ? PAGE_LEG_CONCURRENCY : 1);
		const personNames = driverNames();
		const digest = D.buildDigest({ nowMs, slotMs, headers, loads, personNames, denyList, denyExact, greeting: settings.greeting, preview });
		if (!withIdle) return digest;
		let idleTrucks;
		try {
			idleTrucks = idle.rows({
				jt: read,
				readAt,
				now: clock,
				truckAt,
				deviceAt,
				readFix,
				listedTruckIds: new Set(listed.map((l) => l.truckId).filter(Number.isFinite)),
				personNames,
			});
		} catch (e) {
			// The load rows still go out; the page says the list is unavailable.
			log.error(`[eta-digest] the trucks without a load could not be built (${errorKind(e)})`);
			idleTrucks = { available: false };
		}
		return { ...digest, idle: idleTrucks };
	}

	// ---------------------------------------------------------------- the table

	function insertRow(key, state, nowMs, code = "") {
		const at = iso(nowMs);
		try {
			db.prepare(`INSERT INTO ${TABLE} (slot_key, mode, state, error_code, created_at, finished_at) VALUES (?, ?, ?, ?, ?, ?)`)
				.run(key, mode, state, code, at, state === "claimed" ? "" : at);
			return true;
		} catch (e) {
			if (e && e.code === "SQLITE_CONSTRAINT_UNIQUE") return false;
			throw e;
		}
	}

	function finish(key, state, nowMs, { code = "", counts = null } = {}) {
		const c = counts || {};
		return db.prepare(`UPDATE ${TABLE} SET state = ?, error_code = ?, row_count = ?, stale_count = ?, late_count = ?, routing_count = ?, finished_at = ?
			WHERE slot_key = ? AND state = 'claimed'`)
			.run(state, code, c.rows || 0, c.stale || 0, c.late || 0, c.routing || 0, iso(nowMs), key).changes === 1;
	}

	const slotWords = (slot) => `The ${S.slotLabel(slot.ms)} digest of ${S.dateLabel(slot.ms)}`;

	// A slot that ends here with nothing sent: recorded, audited, told, logged.
	// `kind` is an error's class and code, never its message.
	function stop(slot, state, code, body, kind = "") {
		const nowMs = clock();
		if (!finish(slot.key, state, nowMs, { code })) return { state: "lost_claim" };
		audit(`chr_eta_digest_${state}`, slot.key, `${state} (${code}): ${mode}; nothing was sent`);
		notify(`${NOTICE_TITLE}: not sent`, `${slotWords(slot)} ${body}`);
		log.warn(`[eta-digest] ${slot.key}: ${state} (${code}${kind ? `: ${kind}` : ""})`);
		return { state, code };
	}

	// Claims left by a process that stopped. No Message-ID: the send never began.
	function recoverInterrupted(nowMs) {
		const rows = db.prepare(`SELECT slot_key, message_id FROM ${TABLE} WHERE state = 'claimed' AND created_at < ?`).all(iso(nowMs - INTERRUPTED_AFTER_MS));
		for (const r of rows) {
			const begun = Boolean(r.message_id);
			const state = begun ? "unanswered" : "failed";
			if (!finish(r.slot_key, state, nowMs, { code: "INTERRUPTED" })) continue;
			audit(`chr_eta_digest_${state}`, r.slot_key, `${state} (INTERRUPTED): the process stopped ${begun ? "during the send" : "before the send"}`);
			const slot = S.slotsOn(r.slot_key.slice(0, 10)).find((s) => s.key === r.slot_key);
			const words = slot ? slotWords(slot) : "A digest";
			notify(`${NOTICE_TITLE}: ${begun ? "may have been sent" : "not sent"}`, begun
				? `${words} may have been sent: the server stopped during the send. It will not be sent again; check Sent Mail.`
				: `${words} was not sent: the server stopped before the send. It will not be sent late.`);
			log.warn(`[eta-digest] ${r.slot_key}: ${state} (INTERRUPTED)`);
		}
	}

	// ---------------------------------------------------------------- one slot

	// The one message for a built digest, and how the slot ends when it goes.
	function compose(digest) {
		const internal = settings.internalTo;
		const f = digest.flags;
		const toInternal = (kind) => ({ kind, to: internal, cc: [], copy: digest.internal });
		if (f.held) return { primary: toInternal("note"), note: null, state: "held", code: f.noDenyList ? "NO_DENY_LIST" : "DENY_LIST_HIT" };
		if (!digest.chr) return { primary: toInternal("note"), note: null, state: "suppressed", code: "NO_LOADS" };
		if (mode !== "live") return { primary: toInternal("internal"), note: null, state: "sent", code: "" };
		// Live: dispatch also gets the internal copy whenever a row was flagged or
		// dropped, so a load reading "Update to follow" at CHR is looked at. A fix
		// ahead of the clock is counted in stale.
		const flagged = f.stale + f.noFix + f.routing + f.dropped + f.withheld + f.notNine + f.duplicates > 0;
		return {
			primary: { kind: "chr", to: settings.to, cc: f.ccInternal ? [internal] : [], copy: digest.chr },
			note: flagged ? toInternal("internal") : null,
			state: "sent",
			code: "",
		};
	}

	const errorCode = (e) => (e && typeof e.code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(e.code) ? e.code : "ERROR");
	// An error's class and code for a log line: its message can carry data.
	const errorKind = (e) => {
		const name = e && typeof e.name === "string" && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : "Error";
		const code = errorCode(e);
		return code === "ERROR" ? name : `${name}/${code}`;
	};
	const sendOne = (mb, m, messageId) => d.sendMail({ user: mb.user, pass: mb.pass, to: m.to, cc: m.cc, subject: m.copy.subject, html: m.copy.html, text: m.copy.text, messageId });

	// The last check on the recipients: CHR's copy goes only to the CHR address in
	// live mode (Cc the internal inbox at most); anything else never addresses CHR.
	function recipientsOk(m) {
		const all = [m.to, ...m.cc];
		if (!all.every(Send.plainAddress)) return false;
		if (m.kind === "chr") {
			return mode === "live" && chrAddressOk(m.to) && m.to === settings.to && m.cc.every((a) => a === settings.internalTo && internalAddressOk(a));
		}
		return all.every((a) => internalAddressOk(a) && a === settings.internalTo);
	}

	async function runSlot(slot) {
		if (mode === "live" && settings.toRefused) {
			return stop(slot, "held", "CHR_ADDRESS_REFUSED", "was not sent: CHR_ETA_DIGEST_TO is not one address on chrobinson.com. Nothing went to C.H. Robinson. Fix the setting on the server and restart.");
		}
		if (!settings.internalTo) {
			return stop(slot, "held", settings.internalRefused ? "INTERNAL_ADDRESS_REFUSED" : "NO_INTERNAL_ADDRESS",
				"was not sent: CHR_ETA_DIGEST_INTERNAL_TO is not one address off chrobinson.com. Set it on the server and restart.");
		}
		// Without the deny list nothing can be checked for a protected number: held
		// before anything is built, so no route is asked for either.
		if (!denyListLoaded) {
			return stop(slot, "held", "NO_DENY_LIST", "was not sent: the CHR deny list is not loaded on the server, so nothing could be checked for a protected number. Nothing went to C.H. Robinson.");
		}
		const mb = d.mailbox() || {};
		if (!mb.user || !mb.pass) return stop(slot, "failed", "NO_MAILBOX", "was not sent: the company mailbox is not set up for sending (GMAIL_USER and its app password).");
		let digest;
		try {
			digest = await build(slot.ms, { preview: mode === "shadow" });
		} catch (e) {
			return stop(slot, "failed", "BUILD_FAILED", `could not be built (${errorKind(e)}), so nothing was sent. The next slot builds it again.`, errorKind(e));
		}
		const plan = compose(digest);
		const m = plan.primary;
		if (!recipientsOk(m) || (plan.note && !recipientsOk(plan.note))) {
			return stop(slot, "held", "RECIPIENT_CHECK", "was held: its recipients failed the last check before sending. Nothing was sent.");
		}
		const f = digest.flags;
		const counts = { rows: digest.rows.length, stale: f.stale + f.noFix, late: f.late, routing: f.routing };
		const messageId = newMessageId(mb.user);
		if (db.prepare(`UPDATE ${TABLE} SET message_id = ? WHERE slot_key = ? AND state = 'claimed'`).run(messageId, slot.key).changes !== 1) return { state: "lost_claim" };
		try {
			await sendOne(mb, m, messageId);
		} catch (e) {
			const code = errorCode(e);
			if (e && (e.outcome === "refused" || e.outcome === "login")) {
				return stop(slot, "failed", code, `was not sent: Gmail refused it (${code}). Nothing went out; the next slot sends as usual.`);
			}
			const nowMs = clock();
			if (!finish(slot.key, "unanswered", nowMs, { code, counts })) return { state: "lost_claim" };
			audit("chr_eta_digest_unanswered", slot.key, `unanswered (${code}): ${mode}; Gmail did not answer, so it may have been sent`);
			notify(`${NOTICE_TITLE}: may have been sent`, `${slotWords(slot)} may have been sent: Gmail did not answer. It will not be sent again; check Sent Mail.`);
			log.warn(`[eta-digest] ${slot.key}: unanswered (${code})`);
			return { state: "unanswered", code };
		}
		const nowMs = clock();
		if (!finish(slot.key, plan.state, nowMs, { code: plan.code, counts })) {
			log.error(`[eta-digest] ${slot.key}: sent, but the claim was no longer open`);
			return { state: "lost_claim" };
		}
		// The send that went is audited before anything else is tried.
		const where = m.kind === "chr" ? `to ${E.CHR_DOMAIN}${m.cc.length ? " with the internal inbox Cc'd" : ""}${plan.note ? "; the internal copy follows" : ""}` : "to the internal inbox";
		audit(`chr_eta_digest_${plan.state}`, slot.key, `${plan.state}${plan.code ? ` (${plan.code})` : ""}: ${mode}, ${counts.rows} row(s), ${counts.late} late, ${counts.stale} without a fresh fix, ${counts.routing} without a route; ${where}`);
		if (plan.state === "held") {
			notify(`${NOTICE_TITLE}: held`, `${slotWords(slot)} was held: ${plan.code === "NO_DENY_LIST" ? "the CHR deny list is not loaded" : "the CHR deny list matched the message"}. Nothing went to C.H. Robinson; the internal inbox has the notice.`);
		}
		// Live's internal copy, after CHR's: its failure never undoes CHR's send.
		let noteCode = "";
		if (plan.note) {
			const noteId = newMessageId(mb.user);
			db.prepare(`UPDATE ${TABLE} SET note_message_id = ? WHERE slot_key = ?`).run(noteId, slot.key);
			try {
				await sendOne(mb, plan.note, noteId);
				audit("chr_eta_digest_note_sent", slot.key, "the internal copy (the flagged rows) to the internal inbox");
			} catch (e) {
				noteCode = e && (e.outcome === "refused" || e.outcome === "login") ? "NOTE_FAILED" : "NOTE_UNANSWERED";
				db.prepare(`UPDATE ${TABLE} SET error_code = ? WHERE slot_key = ?`).run(noteCode, slot.key);
				audit("chr_eta_digest_note_failed", slot.key, `the internal copy not sent (${noteCode}, ${errorCode(e)})`);
				notify(`${NOTICE_TITLE}: internal copy not sent`, `${slotWords(slot)} went to C.H. Robinson, but its internal copy (the flagged rows) ${noteCode === "NOTE_FAILED" ? "was refused by Gmail" : "may not have been sent: Gmail did not answer"} (${errorCode(e)}). Check the digest's rows in LogisX.`);
				log.warn(`[eta-digest] ${slot.key}: internal copy ${noteCode}`);
			}
		}
		log.log(`[eta-digest] ${slot.key}: ${plan.state}${plan.code ? ` (${plan.code})` : ""}, ${counts.rows} row(s)${plan.note ? `, internal copy ${noteCode || "sent"}` : ""}`);
		return { state: plan.state, code: plan.code, note: plan.note ? (noteCode || "sent") : "" };
	}

	// ---------------------------------------------------------------- the tick

	let ticking = false;
	async function runTick() {
		const nowMs = clock();
		recoverInterrupted(nowMs);
		const today = S.centralDay(nowMs);
		const keys = [...S.slotsOn(addDays(today, -1)), ...S.slotsOn(today)].map((s) => s.key);
		const taken = new Set(db.prepare(`SELECT slot_key FROM ${TABLE} WHERE slot_key IN (${keys.map(() => "?").join(", ")})`).all(...keys).map((r) => r.slot_key));
		const { due, missed } = S.dueSlot({ nowMs, claimed: taken });
		if (missed.length) {
			// The job's first run records the slots before it apart from a real miss.
			const code = db.prepare(`SELECT COUNT(*) AS n FROM ${TABLE}`).get().n === 0 ? "BEFORE_FIRST_RUN" : "CATCH_UP_PASSED";
			for (const s of missed) {
				if (!insertRow(s.key, "missed", nowMs, code)) continue;
				if (code === "CATCH_UP_PASSED") audit("chr_eta_digest_missed", s.key, "missed (CATCH_UP_PASSED): more than 45 minutes late, so it is never sent");
				log.warn(`[eta-digest] ${s.key}: missed (${code})`);
			}
		}
		if (!due) return { ran: true, slot: null };
		// Only this INSERT decides a send: a slot dueSlot() reads as due again (a
		// claimed entry it did not recognise) meets the UNIQUE key and sends nothing.
		if (!insertRow(due.key, "claimed", nowMs)) return { ran: true, slot: due.key, claimed: false };
		openClaim = due;
		return { ran: true, slot: due.key, claimed: true, ...(await runSlot(due)) };
	}

	// A failure this process hit while its own claim was open: closed here with
	// its own code, so the notice says the job failed, not that the server stopped.
	function closeOwnClaim(slot, kind) {
		const row = db.prepare(`SELECT message_id FROM ${TABLE} WHERE slot_key = ? AND state = 'claimed'`).get(slot.key);
		if (!row) return;
		const begun = Boolean(row.message_id);
		const state = begun ? "unanswered" : "failed";
		if (!finish(slot.key, state, clock(), { code: "TICK_FAILED" })) return;
		audit(`chr_eta_digest_${state}`, slot.key, `${state} (TICK_FAILED, ${kind}): the digest job failed ${begun ? "during" : "before"} the send`);
		notify(`${NOTICE_TITLE}: ${begun ? "may have been sent" : "not sent"}`, begun
			? `${slotWords(slot)} may have been sent: the digest job failed during the send (${kind}). It will not be sent again; check Sent Mail.`
			: `${slotWords(slot)} was not sent: the digest job failed before the send (${kind}). It will not be sent late.`);
	}

	// One tick: the due slot, if any, once. Never two at a time in this process.
	let openClaim = null;
	async function tick() {
		if (!jobOn || ticking) return { ran: false };
		ticking = true;
		openClaim = null;
		try {
			return await runTick();
		} catch (e) {
			const kind = errorKind(e);
			log.error(`[eta-digest] tick failed (${kind})`);
			try {
				if (openClaim) closeOwnClaim(openClaim, kind);
			} catch (e2) {
				log.error(`[eta-digest] the failed tick's claim could not be closed (${errorKind(e2)})`);
			}
			return { ran: true, error: true };
		} finally {
			openClaim = null;
			ticking = false;
		}
	}

	let started = false;
	function start(timers) {
		if (!jobOn || started || !timers) return false;
		started = true;
		const run = () => {
			tick().catch(() => log.error("[eta-digest] tick threw outside its own guard"));
		};
		timers.setTimeout(() => {
			run();
			timers.setInterval(run, TICK_MS);
		}, BOOT_DELAY_MS);
		return true;
	}

	// ---------------------------------------------------------------- the preview

	// The slot a preview is labelled with: the one under way (within its
	// catch-up), else the next.
	function previewSlot(nowMs) {
		const today = S.centralDay(nowMs);
		const slots = [...S.slotsOn(addDays(today, -1)), ...S.slotsOn(today), ...S.slotsOn(addDays(today, 1))];
		const current = slots.filter((s) => s.ms <= nowMs && nowMs - s.ms <= S.CATCH_UP_MS).pop();
		return current || slots.find((s) => s.ms > nowMs);
	}

	// A build asks Google Routes for each active CHR load: at most one a minute
	// for the whole server, the page built last answered in between.
	let previewing = false;
	let previewCache = null;
	function mount(app, { requireRole, limiter = null } = {}) {
		if (typeof requireRole !== "function") throw new Error("eta-digest-job: mount needs requireRole");
		// Builds the digest now and answers the internal copy's HTML. Sends nothing
		// and writes nothing; one build at a time. The role gate runs before the limiter.
		const gates = [requireRole("Super Admin"), ...(typeof limiter === "function" ? [limiter] : [])];
		app.get(PREVIEW_PATH, ...gates, async function etaDigestPreview(req, res) {
			if (mode === "off") return res.status(404).json({ error: "Not found", code: "FEATURE_OFF" });
			const nowMs = clock();
			const send = (page) => res.status(200).set("Cache-Control", "no-store").type("html").send(page);
			if (previewCache && nowMs - previewCache.atMs < PREVIEW_COOLDOWN_MS) return send(previewCache.page);
			if (previewing) return res.status(429).json({ error: "A preview is being built. Try again in a moment.", code: "PREVIEW_BUSY" });
			previewing = true;
			try {
				const slotMs = previewSlot(nowMs).ms;
				// No deny list: the held note, with no sheet read and no route call.
				const digest = denyListLoaded ? await build(slotMs, { preview: true }) : D.buildDigest({ nowMs, slotMs, preview: true });
				const copy = digest.internal;
				const page = `<!doctype html><html><head><meta charset="utf-8"><title>CHR ETA digest preview</title></head><body>\n` +
					`<p style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#52606d;">Subject: ${D.escapeHtml(copy.subject)}</p>\n${copy.html}\n</body></html>`;
				previewCache = { atMs: nowMs, page };
				return send(page);
			} catch (e) {
				log.error(`[eta-digest] the preview could not be built (${errorKind(e)})`);
				return res.status(500).json({ error: "The preview could not be built.", code: "PREVIEW_FAILED" });
			} finally {
				previewing = false;
			}
		});
	}

	return {
		settings,
		mode,
		denyListLoaded,
		denyHits: (text) => D.hitsAnywhere(pageRedactor, text),
		jobs: () => ({ tick: jobOn }),
		build,
		tick,
		start,
		previewSlot,
		mount,
	};
}

module.exports = {
	MODES,
	TABLE,
	STATES,
	PREVIEW_PATH,
	BOOT_DELAY_MS,
	TICK_MS,
	INTERRUPTED_AFTER_MS,
	PREVIEW_COOLDOWN_MS,
	FIX_AHEAD_OF_RECEIPT_MS,
	PAGE_PATH_POINTS,
	PAGE_LEG_CONCURRENCY,
	SYSTEM_ACTOR,
	NOTICE_TITLE,
	DEP_NAMES,
	LEGS_BY_STATUS,
	chrAddressOk,
	internalAddressOk,
	readSettings,
	startLines,
	placeOf,
	legOfRoute,
	pathOfRoute,
	legsNeeded,
	runAtMost,
	create,
};
