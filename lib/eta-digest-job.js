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
//           its appointment.
// Zero loads, or a CHR deny-list hit: the internal note alone, in both modes. A
// refused CHR address, or no usable internal address: the slot is held, nothing
// is sent, and Super Admins get an in-app notice. A replica starts no tick and
// holds no mailbox; its preview answers only with CHR_ETA_DIGEST_PREVIEW_ENABLED,
// which replica:start --enable sets for one start.
//
// ONE MAIL PER SLOT. A slot is claimed with an INSERT (slot_key is UNIQUE) before
// anything is built or sent, so another tick, process or restart finds the row
// and sends nothing. The Message-ID is recorded before the SMTP call. A send
// whose answer is lost is recorded unanswered and never sent again; a slot more
// than 45 minutes old is recorded missed and never mailed late.
//
// WHAT LEAVES IT. CHR's copy holds load numbers, units, City ST, miles, ETAs and
// fixed notes only. Logs, notices, audit rows and the table hold slot keys,
// counts and codes: never a driver, an address or a cell of a load.

const E = require("./chr-events");
const D = require("./eta-digest");
const S = require("./eta-digest-schedule");
const Send = require("./eta-digest-send");
const rules = require("./auto-invoice-rules");
const eldPosition = require("./eld-position");
const { addDays } = require("./kpi-schedule");
const { DROPOFF_APPOINTMENT_COL_RE } = require("./eta-on-time");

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
const SYSTEM_ACTOR = Object.freeze({ session: Object.freeze({ user: Object.freeze({ id: 0, username: "eta-digest", role: "system" }) }) });
const NOTICE_TITLE = "C.H. Robinson ETA digest";
const COUNTRY_PART_RE = /^(?:USA?|United States)$/i;

const DEP_NAMES = Object.freeze([
	"db", "settings", "denyList", "now", "getJobTrackingCached", "liveJobTrackingView", "truckResolver", "deviceResolver",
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

// The start-up lines, in fixed words: never a value.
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
		? "[eta-digest] live: digests at 7:30 AM and 2:30 PM Central to C.H. Robinson"
		: "[eta-digest] shadow: digests at 7:30 AM and 2:30 PM Central to the internal inbox only"]);
	if (s.mode === "live" && s.toRefused) lines.push(["warn", "[eta-digest] CHR_ETA_DIGEST_TO is not one address on chrobinson.com: every slot is held"]);
	if (!s.internalTo) lines.push(["warn", `[eta-digest] CHR_ETA_DIGEST_INTERNAL_TO is ${s.internalRefused ? "not one address off chrobinson.com" : "not set"}: every slot is held`]);
	return lines;
}

// ------------------------------------------------------------------ inputs

// "City, ST" from a fix's geocoded place: the two comma parts before a trailing
// country part. lib/eta-digest.js checks each by its own rules.
function placeOf(raw) {
	const parts = String(raw == null ? "" : raw).slice(0, 300).split(",").map((p) => p.trim()).filter(Boolean);
	let end = parts.length - 1;
	if (end > 0 && COUNTRY_PART_RE.test(parts[end])) end--;
	return end >= 1 ? { city: parts[end - 1], state: parts[end] } : { city: "", state: "" };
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

const pointOk = (p) => Boolean(p) && Number.isFinite(p.latitude) && Number.isFinite(p.longitude) && Math.abs(p.latitude) <= 90 && Math.abs(p.longitude) <= 180;

// The legs each listed status shows, so no other is asked for: `truck` legs
// start at the truck and need a fresh fix; `always` legs start at the shipper.
// lib/eta-digest.js decides the row again from what it is handed.
const LEGS_BY_STATUS = Object.freeze({
	"in transit": Object.freeze({ truck: ["delivery"], always: [] }),
	"heading to shipper": Object.freeze({ truck: ["pickup"], always: ["loaded"] }),
	dispatched: Object.freeze({ truck: [], always: ["loaded"] }),
	assigned: Object.freeze({ truck: [], always: ["loaded"] }),
	"at shipper": Object.freeze({ truck: [], always: ["loaded"] }),
	loading: Object.freeze({ truck: [], always: ["loaded"] }),
});
// lib/eta-digest.js's status column rule: "Status" (or "Job Status"), else any "status".
const STATUS_COL_RE = /^(job[\s._-]?)?status$/i;
const ANY_STATUS_COL_RE = /status/i;

function statusKey(row, headers) {
	const col = headers.find((h) => STATUS_COL_RE.test(h)) || headers.find((h) => ANY_STATUS_COL_RE.test(h));
	return col ? String(row[col] == null ? "" : row[col]).slice(0, 64).trim().replace(/\s{1,64}/g, " ").toLowerCase() : "";
}

// The legs to ask for: a truck leg only from a fix taken in the last 30 minutes
// and not stamped ahead of the clock (no ETA is given from either).
function legsNeeded(status, fix, nowMs) {
	const rule = LEGS_BY_STATUS[status];
	if (!rule) return [];
	const age = fix ? nowMs - Number(fix.atMs) : NaN;
	const fresh = Number.isFinite(age) && age >= 0 && age <= D.STALE_FIX_MS;
	return [...(fresh ? rule.truck : []), ...rule.always];
}

// The newest clean fix of a device: named columns only.
const FIX_SQL = `SELECT location_date_ms AS ms, latitude AS lat, longitude AS lng, geocoded_location AS place
	FROM routemate_telemetry
	WHERE routemate_vehicle_id = ? AND dropped_reason = ''
	ORDER BY location_date_ms DESC LIMIT 1`;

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
			error_code TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL,
			finished_at TEXT NOT NULL DEFAULT ''
		)
	`);
	for (const [level, line] of startLines(settings)) (level === "warn" ? log.warn : log.log)(line);

	const readFix = typeof d.readFix === "function" ? d.readFix : (() => {
		let read = null;
		return (device, truckId) => {
			read = read || db.prepare(FIX_SQL);
			const r = read.get(device);
			if (!r) return null;
			const fix = { ms: Number(r.ms), lat: Number(r.lat), lng: Number(r.lng) };
			if (!Number.isFinite(fix.ms) || !pointOk({ latitude: fix.lat, longitude: fix.lng }) || (fix.lat === 0 && fix.lng === 0)) return null;
			// The newest fix taken before the device's link to this truck: every
			// older one was too (lib/eld-position.js).
			if (eldPosition.fixPredatesLink(fix.ms, d.linkedSinceMs(truckId, device))) return null;
			const place = placeOf(r.place);
			return { lat: fix.lat, lng: fix.lng, atMs: fix.ms, city: place.city, state: place.state };
		};
	})();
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

	async function legOf(from, to) {
		if (!pointOk(from) || !pointOk(to)) return null;
		let answer;
		try {
			// Only { alternatives: true } asks Google for live traffic (TRAFFIC_AWARE_OPTIMAL).
			answer = await d.route(from, to, { alternatives: true });
		} catch {
			return null;
		}
		return legOfRoute(answer);
	}

	// The digest for the slot at slotMs, built at nowMs. Reads only; sends and
	// writes nothing.
	async function build(slotMs, nowMs, { preview = false } = {}) {
		const view = d.liveJobTrackingView(await d.getJobTrackingCached());
		const headers = Array.isArray(view && view.headers) ? view.headers : [];
		const data = Array.isArray(view && view.data) ? view.data : [];
		const red = E.createRedactor({ denyList });
		const loadIdCol = headers.find((h) => E.COLUMN_RULES.loadId.test(h));
		const apptCol = headers.find((h) => DROPOFF_APPOINTMENT_COL_RE.test(h));
		let trucks = null;
		let devices = null;
		const truckAt = (name) => (trucks || (trucks = d.truckResolver())).forDriverAt(name, nowMs);
		const deviceAt = (id) => (devices || (devices = d.deviceResolver())).vehicleForTruckAt(id, nowMs);
		const unitRead = db.prepare("SELECT unit_number FROM trucks WHERE id = ?");
		const loads = [];
		for (const row of data) {
			// Every row goes to buildDigest(), which picks and counts the loads; only a
			// CHR load with a listed status is given its truck, fix and legs.
			const proj = E.projectRow(row, headers);
			const status = statusKey(row, headers);
			if (E.chrLoadTest(proj, { redactor: red }).verdict !== "chr" || !LEGS_BY_STATUS[status]) {
				loads.push({ row });
				continue;
			}
			const truck = proj.driverName ? truckAt(proj.driverName) : null;
			const truckId = truck ? Number(truck.truck_id) : NaN;
			const unitRow = Number.isFinite(truckId) ? unitRead.get(truckId) : null;
			const device = Number.isFinite(truckId) ? String(deviceAt(truckId) || "").trim() : "";
			const fix = device ? readFix(device, truckId) : null;
			// The geofence's own points, under the Load ID as written.
			const points = d.stopPointsFor(row, headers, loadIdCol ? String(row[loadIdCol] || "").trim() : "") || {};
			const here = fix ? { latitude: fix.lat, longitude: fix.lng } : null;
			const ends = { pickup: [here, points.origin], loaded: [points.origin, points.dest], delivery: [here, points.dest] };
			const legs = {};
			for (const name of legsNeeded(status, fix, nowMs)) legs[name] = await legOf(...ends[name]);
			loads.push({
				row,
				unit: unitRow ? String(unitRow.unit_number == null ? "" : unitRow.unit_number) : "",
				fix,
				legs,
				appointment: apptCol ? String(row[apptCol] == null ? "" : row[apptCol]) : "",
				receiver: { address: proj.dropoffAddress, lat: points.dest ? points.dest.latitude : null, lng: points.dest ? points.dest.longitude : null },
				multiStop: E.multiStopSignal({ instructionStops: instructionStopsFor(proj.loadKey) }),
			});
		}
		return D.buildDigest({ nowMs, slotMs, headers, loads, personNames: driverNames(), denyList, greeting: settings.greeting, preview });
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
	function stop(slot, state, code, body) {
		const nowMs = clock();
		if (!finish(slot.key, state, nowMs, { code })) return { state: "lost_claim" };
		audit(`chr_eta_digest_${state}`, slot.key, `${state} (${code}): ${mode}; nothing was sent`);
		notify(`${NOTICE_TITLE}: not sent`, `${slotWords(slot)} ${body}`);
		log.warn(`[eta-digest] ${slot.key}: ${state} (${code})`);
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
		if (digest.flags.held) return { kind: "note", to: internal, cc: [], copy: digest.internal, state: "held", code: "DENY_LIST_HIT" };
		if (!digest.chr) return { kind: "note", to: internal, cc: [], copy: digest.internal, state: "suppressed", code: "NO_LOADS" };
		if (mode !== "live") return { kind: "internal", to: internal, cc: [], copy: digest.internal, state: "sent", code: "" };
		return { kind: "chr", to: settings.to, cc: digest.flags.ccInternal ? [internal] : [], copy: digest.chr, state: "sent", code: "" };
	}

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
		const mb = d.mailbox() || {};
		if (!mb.user || !mb.pass) return stop(slot, "failed", "NO_MAILBOX", "was not sent: the company mailbox is not set up for sending (GMAIL_USER and its app password).");
		let digest;
		try {
			digest = await build(slot.ms, clock(), { preview: mode === "shadow" });
		} catch {
			return stop(slot, "failed", "BUILD_FAILED", "could not be built, so nothing was sent. The next slot builds it again.");
		}
		const m = compose(digest);
		if (!recipientsOk(m)) return stop(slot, "held", "RECIPIENT_CHECK", "was held: its recipients failed the last check before sending. Nothing was sent.");
		const f = digest.flags;
		const counts = { rows: digest.rows.length, stale: f.stale + f.noFix, late: f.late, routing: f.routing };
		const messageId = newMessageId(mb.user);
		if (db.prepare(`UPDATE ${TABLE} SET message_id = ? WHERE slot_key = ? AND state = 'claimed'`).run(messageId, slot.key).changes !== 1) return { state: "lost_claim" };
		try {
			await d.sendMail({ user: mb.user, pass: mb.pass, to: m.to, cc: m.cc, subject: m.copy.subject, html: m.copy.html, text: m.copy.text, messageId });
		} catch (e) {
			const code = e && typeof e.code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(e.code) ? e.code : "ERROR";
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
		if (!finish(slot.key, m.state, nowMs, { code: m.code, counts })) {
			log.error(`[eta-digest] ${slot.key}: sent, but the claim was no longer open`);
			return { state: "lost_claim" };
		}
		const where = m.kind === "chr" ? `to ${E.CHR_DOMAIN}${m.cc.length ? " with the internal inbox Cc'd" : ""}` : "to the internal inbox";
		audit(`chr_eta_digest_${m.state}`, slot.key, `${m.state}${m.code ? ` (${m.code})` : ""}: ${mode}, ${counts.rows} row(s), ${counts.late} late, ${counts.stale} without a fresh fix, ${counts.routing} without a route; ${where}`);
		if (m.state === "held") {
			notify(`${NOTICE_TITLE}: held`, `${slotWords(slot)} was held: the CHR deny list matched the message. Nothing went to C.H. Robinson; the internal inbox has the notice.`);
		}
		log.log(`[eta-digest] ${slot.key}: ${m.state}${m.code ? ` (${m.code})` : ""}, ${counts.rows} row(s)`);
		return { state: m.state, code: m.code };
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
		if (!insertRow(due.key, "claimed", nowMs)) return { ran: true, slot: due.key, claimed: false };
		return { ran: true, slot: due.key, claimed: true, ...(await runSlot(due)) };
	}

	// One tick: the due slot, if any, once. Never two at a time in this process.
	async function tick() {
		if (!jobOn || ticking) return { ran: false };
		ticking = true;
		try {
			return await runTick();
		} catch {
			log.error("[eta-digest] tick failed");
			return { ran: true, error: true };
		} finally {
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

	let previewing = false;
	function mount(app, { requireRole } = {}) {
		if (typeof requireRole !== "function") throw new Error("eta-digest-job: mount needs requireRole");
		// Builds the digest now and answers the internal copy's HTML. Sends nothing
		// and writes nothing; one build at a time.
		app.get(PREVIEW_PATH, requireRole("Super Admin"), async function etaDigestPreview(req, res) {
			if (mode === "off") return res.status(404).json({ error: "Not found", code: "FEATURE_OFF" });
			if (previewing) return res.status(429).json({ error: "A preview is being built. Try again in a moment.", code: "PREVIEW_BUSY" });
			previewing = true;
			try {
				const nowMs = clock();
				const digest = await build(previewSlot(nowMs).ms, nowMs, { preview: true });
				const copy = digest.internal;
				const page = `<!doctype html><html><head><meta charset="utf-8"><title>CHR ETA digest preview</title></head><body>\n` +
					`<p style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#52606d;">Subject: ${D.escapeHtml(copy.subject)}</p>\n${copy.html}\n</body></html>`;
				return res.status(200).set("Cache-Control", "no-store").type("html").send(page);
			} catch {
				log.error("[eta-digest] the preview could not be built");
				return res.status(500).json({ error: "The preview could not be built.", code: "PREVIEW_FAILED" });
			} finally {
				previewing = false;
			}
		});
	}

	return {
		settings,
		mode,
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
	legsNeeded,
	create,
};
