#!/usr/bin/env node
/**
 * Tests for ELD FEED SILENCE detection — the sweep that notices when a truck's
 * ELD stops reporting.
 *
 * WHY IT LOADS THE FUNCTIONS OUT OF server.js SOURCE INSTEAD OF require()-ING IT.
 * Same reason as scripts/test-truck-retirement.js and test-investor-expense-scoping.js:
 * server.js opens SQLite, reads a service account key and starts listening on
 * import. Extracting the text keeps this honest in the way that matters — it
 * exercises THE CODE THAT SHIPS, not a copy that can quietly drift. Every
 * extraction asserts the function is found exactly once, so a rename or a second
 * definition fails the run loudly rather than silently testing nothing.
 *
 * WHAT WENT WRONG, measured on production 2026-09-19. Nothing detected a dead
 * feed, and three different shapes of silence were live simultaneously:
 *
 *   LogisX-#2372  x78f4qtVukzwiF6ur7D04A   last fix 2026-08-11  (39 days)
 *   LogisX-#302   18000505841 (Linxup)     last fix 2026-07-27  (54 days)
 *   (orphan)      18000507597 (Linxup)     linked to NO truck, degraded to
 *                                          exactly 1 ping/day from 2026-09-06
 *
 * THE PROPERTY UNDER TEST is not "a silent truck alerts". It is that SILENCE
 * CANNOT BE LAUNDERED — not by a process restart, not by a device that keeps a
 * single daily heartbeat alive, not by an alert that already fired once and is
 * therefore never mentioned again, and not by an email that failed to send. Each
 * of those is a way for the detector to look present and report nothing, which
 * is indistinguishable from the bug it replaces.
 *
 * It matters because this is a MONEY path, not a dashboard. getEldTravelDaysByVehicle()
 * is coverage-aware: a load window with NO pings falls back to the FULL scheduled
 * window, moving the load onto the `estimated` basis — more driver days than were
 * worked, so more driver pay and less investor profit, with nothing logged.
 *
 * Proved five ways, and all five are required:
 *
 *   §1 TEXTUAL. Assertions against the shipped source: the flag really is
 *      CLAUDE.md's THIRD shape (default ON), the ledger really is the
 *      standing-condition shape and not fuel_event_alerts' point-event shape,
 *      alerted_at really is stamped only after delivery, and the last-fix query
 *      exists exactly ONCE in the file. A behavioural test cannot catch a second
 *      hand-rolled copy of a query — the copy simply would not be exercised.
 *
 *   §2 PURE. lib/eld-feed-health.js driven directly, including the "" retirement
 *      inversion that has already been shipped backwards twice in the money math
 *      (PR #205, PR #216).
 *
 *   §3 BEHAVIOURAL, against a REAL SQLite database seeded with the production
 *      shape above. The shipped queries are EXECUTED, not inspected, so a sweep
 *      that emits syntactically valid nonsense fails here.
 *
 *   §4 LIFECYCLE. alert -> dedupe -> resolve -> re-open, with first_seen
 *      preserved across the whole round trip.
 *
 *   §5 MUTANTS. Each deliberately reintroduces one plausible mistake and must be
 *      caught, including the two that would make this feature silently useless:
 *      fuel_event_alerts' bare `alerted_at` short-circuit, and stamping
 *      alerted_at before the send. Also the opposite failure, a feed that is too
 *      LOUD: one flapping at the trickle floor mails once a day, not on every
 *      re-open (the re-open cooldown), and the daily cap counts SENDS in a window
 *      measured by instant, not ledger rows compared as text.
 *
 * §6 covers the newest stored Linxup position on GET /api/eld/linxup/health
 * (lib/linxup-stored.js, read with index seeks only) and the Data issues panel
 * that shows it beside the in-memory counters. Made-up device ids only.
 *
 * ⚠️ EVERY SCRATCH DATABASE IS IN MEMORY, NEVER THE REPO'S app.db — freshDb()
 * says why it is not a file. It also creates routemate_vehicles with the EXACT
 * production column list — which has no `source` column, whatever CLAUDE.md's
 * Linxup paragraph implies. §1 and §3 both pin that: `source` lives on
 * routemate_telemetry, and querying it on the mirror throws `no such column`.
 *
 * Run: node scripts/test-eld-feed-staleness.js
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const Database = require("better-sqlite3");

const ROOT = path.join(__dirname, "..");
const SRC = require("./lib/server-source").serverSource();
const { liftRoute } = require("./lib/server-lift");
const feedLib = require(path.join(ROOT, "lib", "eld-feed-health.js"));
const alertChannels = require(path.join(ROOT, "lib", "alert-channels.js"));

// ------------------------------------------------------------------ harness
let passed = 0;
const failures = [];
function ok(name, cond, detail) {
	if (cond) { passed++; return; }
	failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
}
function eq(name, actual, expected) {
	ok(name, actual === expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
function section(t) { console.log(`\n── ${t}`); }

// ---------------------------------------------------------------- extraction
// ⚠️ COMMENTS ARE STRIPPED BEFORE ANY "this text must/must not appear" MATCH.
// The repo has already been bitten by this once: ci.yml's test-suite tripwire
// matched its OWN comment text and failed 100% of runs. Here the same shape bit
// twice — §1.27 asserts the alert metadata carries no `loadId`, and the code
// carries a comment explaining WHY it carries no loadId; §1.30 counts call sites
// of a function whose name appears in the comment above its one refactored
// caller. Both would have "failed" against correct code.
function stripComments(s) {
	return s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

// ⚠️ EVERY LIFT IS MEMOIZED BY NAME — safe only because SRC is read once and never
// changes, so a lift is a pure function of its name and a second one proves
// nothing the first did not. The exactly-once guards still run, on each name's
// first lift. Unmemoized, every loadShipped() re-lifted 11 functions and 2
// constants: ~330 lifts per run, each a few full scans of a 2.8 MB file, ~0.3 s
// of CPU — the share of this runner that stretches on a contended CPU. Mutants
// are applied to the joined text inside loadShipped(), never to a cached lift.
const LIFTED = new Map();

function extract(name) {
	const key = `function ${name}`;
	if (LIFTED.has(key)) return LIFTED.get(key);
	const needle = `\nfunction ${name}(`;
	const asyncNeedle = `\nasync function ${name}(`;
	const hits = SRC.split(needle).length - 1 + SRC.split(asyncNeedle).length - 1;
	if (hits !== 1) throw new Error(`expected exactly 1 definition of ${name}() in server.js, found ${hits}`);
	const isAsync = SRC.includes(asyncNeedle);
	const start = SRC.indexOf(isAsync ? asyncNeedle : needle) + 1;
	let depth = 0;
	for (let j = SRC.indexOf("{", start); j < SRC.length; j++) {
		if (SRC[j] === "{") depth++;
		else if (SRC[j] === "}") {
			depth--;
			if (depth === 0) { LIFTED.set(key, SRC.slice(start, j + 1)); return LIFTED.get(key); }
		}
	}
	throw new Error(`unbalanced braces extracting ${name}()`);
}

// The shipped ledger DDL, taken out of server.js rather than retyped — see the
// note at its use in freshDb(). Asserts it appears exactly once so a second
// CREATE (or a rename) fails the run loudly.
const LEDGER_DDL = (() => {
	const m = SRC.match(/CREATE TABLE IF NOT EXISTS eld_feed_alerts \([\s\S]*?\n\t\)/g);
	if (!m || m.length !== 1) throw new Error(`expected exactly 1 eld_feed_alerts DDL in server.js, found ${m ? m.length : 0}`);
	return m[0];
})();

// The whole shipped surface. Extracted together so they close over one injected
// `db` and one set of injected constants — i.e. the real call graph, not stubs
// of each other.
const FNS = [
	"eldLatestCleanFixByVehicle",
	"eldFixCountsByVehicle",
	"eldFeedSnapshot",
	"eldFeedVerdicts",
	"eldFeedHealthReport",
	"eldAlertSendsInWindow",
	"recordEldAlertSend",
	"alertEldFeedSilence",
	"sweepEldFeedSilence",
	"maybeSweepEldFeedSilence",
	"escHtml",
];

// Single-line constants taken out of server.js, like the functions: the re-open
// cooldown and the send log's key are part of the shipped behaviour under test.
function extractConst(name) {
	const key = `const ${name}`;
	if (LIFTED.has(key)) return LIFTED.get(key);
	const needle = `\nconst ${name} = `;
	const hits = SRC.split(needle).length - 1;
	if (hits !== 1) throw new Error(`expected exactly 1 const ${name} in server.js, found ${hits}`);
	const start = SRC.indexOf(needle) + 1;
	LIFTED.set(key, SRC.slice(start, SRC.indexOf("\n", start)));
	return LIFTED.get(key);
}
const SERVER_STATE_DDL = (() => {
	const m = SRC.match(/CREATE TABLE IF NOT EXISTS server_state \([\s\S]*?\n\t\)/g);
	if (!m || m.length !== 1) throw new Error(`expected exactly 1 server_state DDL in server.js, found ${m ? m.length : 0}`);
	return m[0];
})();

// Build the shipped functions against a real fixture DB and recording stubs.
// ONLY the outside world is stubbed: mail, sockets, the notification INSERT and
// the business-day clock. Every query, the ledger and all of the decision logic
// are the shipped ones.
function loadShipped(db, opts = {}, mutate = (s) => s) {
	const env = {
		ELD_STALE_ALERT_ENABLED: opts.enabled === undefined ? true : opts.enabled,
		ELD_STALE_HOURS: opts.staleHours || feedLib.DEFAULT_STALE_HOURS,
		ELD_STALE_MIN_FIXES: opts.minFixes || feedLib.DEFAULT_MIN_FIXES_24H,
		ELD_UNLINKED_LOOKBACK_HOURS: opts.lookbackHours || feedLib.DEFAULT_UNLINKED_LOOKBACK_HOURS,
		ELD_STALE_ALERT_MAX_PER_DAY: opts.maxPerDay === undefined ? 25 : opts.maxPerDay,
	};
	const rec = { emails: [], emits: [], notifications: [], logs: [] };
	const sendEmail = async (to, subject, html) => {
		rec.emails.push({ to, subject, html });
		return opts.mailFails ? false : true;
	};
	const insertDispatchNotification = {
		run: (type, title, body, metadata) => {
			if (opts.notifyThrows) throw new Error("notification channel down");
			rec.notifications.push({ type, title, body, metadata });
			db.prepare("INSERT INTO dispatch_notifications (type, title, body, metadata) VALUES (?,?,?,?)")
				.run(type, title, body, metadata);
			return { lastInsertRowid: rec.notifications.length };
		},
	};
	const io = { to: () => ({ emit: (ev, payload) => rec.emits.push({ ev, payload }) }) };
	const quiet = { log: () => {}, warn: () => {}, error: (...a) => rec.logs.push(a.join(" ")) };

	const preamble =
		`const ELD_STALE_ALERT_ENABLED = ${JSON.stringify(env.ELD_STALE_ALERT_ENABLED)};\n` +
		`const ELD_STALE_HOURS = ${env.ELD_STALE_HOURS};\n` +
		`const ELD_STALE_MIN_FIXES = ${env.ELD_STALE_MIN_FIXES};\n` +
		`const ELD_UNLINKED_LOOKBACK_HOURS = ${env.ELD_UNLINKED_LOOKBACK_HOURS};\n` +
		`const ELD_STALE_ALERT_MAX_PER_DAY = ${env.ELD_STALE_ALERT_MAX_PER_DAY};\n` +
		// The sweep with driver availability off, as production runs it until the
		// flag is approved; scripts/test-driver-availability.js runs it on.
		`const DRIVER_AVAILABILITY_ENABLED = false;\n` +
		`${extractConst("ELD_STALE_REOPEN_COOLDOWN_MS")}\n` +
		`${extractConst("ELD_ALERT_SEND_LOG_KEY")}\n` +
		`const eldFeedSweepHealth = { lastRun: null, lastError: null, lastFeeds: 0, lastAlerted: 0, lastResolved: 0 };\n` +
		`let eldFeedSweepRunning = false;\n`;

	const body = FNS.map(extract).join("\n\n");
	const src = mutate(`${preamble}${body}\nreturn { ${FNS.join(", ")}, eldFeedSweepHealth };`);
	// The live notice goes per role through emitDispatchNotice() (scripts/
	// test-broker-contact-redaction.js runs that helper); here it is recorded as
	// one emit to the dispatch room.
	const emitDispatchNotice = (notice) => io.to("dispatch").emit("dispatch-notification", notice);
	const built = new Function(
		"db", "eldFeedHealth", "alertChannels", "appTodayKey", "sendEmail", "insertDispatchNotification", "io", "emitDispatchNotice", "console", "process",
		src,
	)(db, opts.lib || feedLib, alertChannels, () => opts.todayKey || "2026-09-19", sendEmail, insertDispatchNotification, io, emitDispatchNotice, quiet,
		{ env: { GMAIL_USER: "ops@example.invalid", GMAIL_APP_PASSWORD: "app-password-under-test" } });
	return { ...built, rec, db };
}

// ------------------------------------------------------------------ fixtures
// Production shape as read on 2026-09-19. Seeded RELATIVE TO NOW so the fixture
// cannot rot into a different verdict as the calendar moves — the gaps are the
// property under test, not the absolute dates.
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

// ⚠️ IN MEMORY, NEVER A FILE — this is what keeps the runner inside the CI
// timeout. Every write in this runner is an autocommit statement, and against a
// FILE each one is a durable transaction: a journal written, fsync'd, deleted.
// The 23 fixtures (~740 rows each) and their sweeps made ~18,000 of them per run,
// 93% of the wall time, measured: about 5 s on a Mac, where fsync is cheap, and
// on CI 17 s, 40 s and past the harness's 60 s for one unchanged tree, because
// fsync is the cost that moves with a busy host — four copies at once on an
// otherwise idle Mac already tripled it. Nothing here tests durability: every
// assertion is about the shipped DDL and queries, which SQLite runs the same in
// memory. The file version also leaked one os.tmpdir() directory per fixture.
function freshDb() {
	const db = new Database(":memory:");
	db.exec(`
		CREATE TABLE trucks (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			unit_number TEXT NOT NULL UNIQUE,
			status TEXT NOT NULL DEFAULT 'Active',
			routemate_vehicle_id TEXT DEFAULT '',
			retired_at TEXT DEFAULT ''
		);
		CREATE TABLE routemate_telemetry (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			routemate_vehicle_id TEXT NOT NULL,
			latitude REAL, longitude REAL, speed REAL DEFAULT 0,
			bearing TEXT DEFAULT '', odometer REAL DEFAULT 0, engine_hours REAL DEFAULT 0,
			fuel_pct INTEGER, geocoded_location TEXT DEFAULT '',
			location_date_ms INTEGER DEFAULT 0,
			fetched_at DATETIME DEFAULT CURRENT_TIMESTAMP,
			dropped_reason TEXT DEFAULT '',
			source TEXT DEFAULT ''
		);
		CREATE TABLE dispatch_notifications (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			type TEXT NOT NULL, title TEXT NOT NULL, body TEXT DEFAULT '',
			metadata TEXT DEFAULT '{}', read INTEGER DEFAULT 0,
			created_at DATETIME DEFAULT CURRENT_TIMESTAMP
		);
	`);
	// ⚠️ THE LEDGER IS CREATED FROM THE **SHIPPED** DDL, lifted verbatim out of
	// server.js — never a copy typed here. A hand-written fixture schema is a
	// second definition of the table, and the moment the shipped one gains a
	// column or a constraint the tests keep passing against a table production
	// does not have. It also means this run is the only thing proving the shipped
	// DDL is valid SQLite at all: `node --check` parses JavaScript, not the SQL
	// string inside it, so a typo there would otherwise surface on boot in prod.
	db.exec(LEDGER_DDL);
	// The send log behind the daily cap lives in server_state — same rule, the
	// shipped DDL.
	db.exec(SERVER_STATE_DDL);
	// ⚠️ EXACT PRODUCTION COLUMN LIST — there is deliberately NO `source` column
	// here. CLAUDE.md's Linxup paragraph reads as if routemate_vehicles gained
	// one in PR #351; it did not, the ALTER landed on routemate_telemetry. Any
	// code that queries routemate_vehicles.source therefore throws `no such
	// column` in §3 instead of silently working against a forgiving fixture.
	db.exec(`
		CREATE TABLE routemate_vehicles (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			routemate_vehicle_id TEXT NOT NULL UNIQUE,
			vehicle_id TEXT DEFAULT '', vin TEXT DEFAULT '', make TEXT DEFAULT '',
			model TEXT DEFAULT '', year INTEGER DEFAULT 0, fuel_type TEXT DEFAULT '',
			license_num TEXT DEFAULT '', eld_id TEXT DEFAULT '', gps_ids TEXT DEFAULT '[]',
			state TEXT DEFAULT '', active INTEGER DEFAULT 1, raw_json TEXT DEFAULT '',
			last_synced_at DATETIME DEFAULT CURRENT_TIMESTAMP
		);
	`);
	return db;
}

const VID = {
	t2372: "x78f4qtVukzwiF6ur7D04A",   // Routemate, dark 39 days
	t302: "18000505841",               // Linxup, dark 54 days
	t33: "2Y_aT-AYiR1Yek5krywLVQ",     // healthy
	t91: "wL8e55NU0KjcB2ynE2wf1g",     // healthy
	orphan: "18000507597",             // Linxup, no truck, 1 ping/day
	retired: "retired-device-01",
	trickle: "trickle-device-01",
};

function seedProduction(db, now) {
	const truck = db.prepare("INSERT INTO trucks (unit_number, status, routemate_vehicle_id, retired_at) VALUES (?,?,?,?)");
	truck.run("LogisX-#2372", "Active", VID.t2372, "");
	truck.run("LogisX-#302", "Active", VID.t302, "");
	truck.run("LogisX-#33", "Active", VID.t33, "");
	truck.run("Logisx-#91", "Active", VID.t91, "");
	truck.run("INV-24-A", "Active", "", "");                       // never linked
	truck.run("LogisX-#RETIRED", "Active", VID.retired, "2026-06-30"); // retired, still Active
	truck.run("LogisX-#TRICKLE", "Active", VID.trickle, "");       // fresh but starved

	const ins = db.prepare(
		"INSERT INTO routemate_telemetry (routemate_vehicle_id, latitude, longitude, speed, location_date_ms, dropped_reason, source) VALUES (?,?,?,?,?,?,?)",
	);
	const many = (vid, count, spanMs, endMs, source) => {
		for (let i = 0; i < count; i++) ins.run(vid, 29.7 + i * 1e-5, -95.4, 20, Math.round(endMs - (i * spanMs) / count), "", source);
	};

	// Healthy: ~5,760/day in production. 300 over the last 24 h is far above the
	// 10-fix floor and keeps the fixture fast.
	many(VID.t33, 300, DAY, now - 5 * 60 * 1000, "routemate");
	many(VID.t91, 300, DAY, now - 5 * 60 * 1000, "routemate");
	// Dark trucks: their history is real, it just stops.
	many(VID.t2372, 50, DAY, now - 39 * DAY, "routemate");
	many(VID.t302, 50, DAY, now - 54 * DAY, "");     // '' = pre-source-column Linxup
	// Retired truck: also dark, and must NOT alert.
	many(VID.retired, 20, DAY, now - 60 * DAY, "routemate");
	// (c) TRICKLE: fresh enough that (a) can never fire — last fix 3 h ago — but
	// only one fix a day, which is 18000507597's degraded shape.
	for (let d = 0; d < 6; d++) ins.run(VID.trickle, 29.7, -95.4, 0, now - 3 * HOUR - d * DAY, "", "");
	// (b) ORPHAN: 1 ping/day, last seen 4 days ago, linked to no truck at all.
	for (let d = 4; d < 12; d++) ins.run(VID.orphan, 29.7, -95.4, 0, now - d * DAY, "", "");
	// A dropped row must never count as the feed being alive: this is the most
	// recent row for #302 by id, and it is tagged, so last-fix must ignore it.
	ins.run(VID.t302, 0, 0, 0, now - 60 * 1000, "invalid_coords", "");
	return db;
}

function openAlerts(db) {
	return db.prepare("SELECT * FROM eld_feed_alerts WHERE resolved_at IS NULL ORDER BY alert_key").all();
}
function alertRow(db, vid) {
	return db.prepare("SELECT * FROM eld_feed_alerts WHERE alert_key = ?").get(`vid:${vid}`);
}

// ═══════════════════════════════════════════════════ §1 TEXTUAL (shipped source)
section("§1 textual — the shipped source says what this test assumes");

{
	// THE FLAG. CLAUDE.md documents three shapes and warns that only the middle
	// one is self-describing, so the name proves nothing — this pins the shape at
	// the definition site, which is the only place that decides the default.
	const flagLine = SRC.match(/const ELD_STALE_ALERT_ENABLED\s*=\s*([\s\S]*?);\n/);
	ok("§1.1 ELD_STALE_ALERT_ENABLED is defined", !!flagLine);
	const expr = flagLine ? flagLine[1].replace(/\s+/g, " ").trim() : "";
	eq("§1.2 flag is CLAUDE.md's THIRD shape (default ON)",
		expr, `!/^(false|0|no|off)$/i.test(String(process.env.ELD_STALE_ALERT_ENABLED ?? "").trim())`);
	ok("§1.3 flag is NOT the '=== \"true\"' default-off shape", !/=== *"true"/.test(expr));
	ok("§1.4 flag is NOT the '/^(true|1|yes|on)$/' default-off shape", !/\^\(true/.test(expr));
	eq("§1.5 exactly one definition of the flag",
		(SRC.match(/const ELD_STALE_ALERT_ENABLED\s*=/g) || []).length, 1);

	// Evaluate the SHIPPED expression against every value that matters, rather
	// than re-typing the regex here — a test that re-types it proves nothing.
	if (expr) {
		const evalFlag = (v) => new Function("process", `return ${expr};`)({ env: v === undefined ? {} : { ELD_STALE_ALERT_ENABLED: v } });
		eq("§1.6 unset -> ON", evalFlag(undefined), true);
		eq("§1.7 'true' -> ON", evalFlag("true"), true);
		eq("§1.8 '' -> ON", evalFlag(""), true);
		eq("§1.9 'false' -> OFF", evalFlag("false"), false);
		eq("§1.10 '0' -> OFF", evalFlag("0"), false);
		eq("§1.11 'no' -> OFF", evalFlag("no"), false);
		eq("§1.12 'off' -> OFF", evalFlag("off"), false);
		eq("§1.13 'OFF' (case) -> OFF", evalFlag("OFF"), false);
		eq("§1.14 ' false ' (whitespace) -> OFF", evalFlag(" false "), false);
		eq("§1.15 'yes' -> ON (kill switch, not an enable switch)", evalFlag("yes"), true);
	}
}

{
	// THE LEDGER. Standing-condition shape, copied from expense_duplicate_alerts.
	eq("§1.16 eld_feed_alerts created exactly once",
		(SRC.match(/CREATE TABLE IF NOT EXISTS eld_feed_alerts/g) || []).length, 1);
	for (const col of ["alert_key TEXT PRIMARY KEY", "first_seen DATETIME", "alerted_at DATETIME", "resolved_at DATETIME"]) {
		ok(`§1.17 ledger has \`${col}\``, SRC.includes(col));
	}
	ok("§1.18 ledger column is alert_condition, never bare `condition`",
		/alert_condition TEXT DEFAULT/.test(SRC) && !/\n\t\t+condition TEXT/.test(SRC));

	const alertFn = extract("alertEldFeedSilence");
	// ⚠️ THE HALF THAT SEPARATES THIS FROM fuel_event_alerts. A bare alerted_at
	// short-circuit silences a feed forever after its first ping — including
	// after it was repaired and died again, which is the failure nobody watches for.
	// The open row is done only once it owes no channel (lib/alert-channels.js):
	// one told in-app whose email failed is retried, email only.
	ok("§1.19 dedupe is guarded by `!seen.resolved_at` and no channel owed (standing condition, not point event)",
		/seen\s*&&\s*!seen\.resolved_at\s*&&\s*!alertChannels\.owesRow\(db, "eld_feed_alerts", seen\)/.test(alertFn));
	ok("§1.20 first_seen preserved across re-open via COALESCE", /COALESCE\(\(SELECT first_seen FROM eld_feed_alerts/.test(alertFn));
	ok("§1.21 re-open clears resolved_at", /resolved_at\s*=\s*NULL/.test(alertFn));
	// ⚠️ alerted_at is stamped ONLY after confirmed delivery, and the source order
	// is what proves it: the UPDATE must come after `delivered` is computed.
	const deliveredAt = alertFn.indexOf("const delivered = emailed || notified");
	const stampAt = alertFn.indexOf("UPDATE eld_feed_alerts SET alerted_at");
	ok("§1.22 alerted_at is stamped only on confirmed delivery", deliveredAt > -1 && stampAt > deliveredAt);
	ok("§1.23 the stamp is idempotent (`alerted_at IS NULL` guard)", /WHERE alert_key = \? AND alerted_at IS NULL/.test(alertFn));
	ok("§1.24 emit triple: dispatch notification row", /insertDispatchNotification\.run\(/.test(alertFn));
	ok("§1.25 emit triple: socket to the dispatch room (per role, emitDispatchNotice())", /emitDispatchNotice\(/.test(alertFn));
	ok("§1.26 emit triple: email", /sendEmail\(/.test(alertFn));
	// A feed alert is not about a load; inventing a loadId sends a dispatcher to
	// an arbitrary load's modal (NotificationsView routes on metadata.loadId).
	ok("§1.27 metadata carries NO loadId", !/loadId/.test(stripComments(alertFn)));
}

{
	// THE LAST-FIX QUERY. Shared with /api/admin/fleet-health — one copy, or the
	// panel and the alerter drift apart about what "last fix" means.
	const CODE = stripComments(SRC);
	eq("§1.28 last-fix query exists exactly once in server.js",
		(CODE.match(/MAX\(id\) AS max_id/g) || []).length, 1);
	eq("§1.29 eldLatestCleanFixByVehicle defined once",
		(CODE.match(/function eldLatestCleanFixByVehicle\(/g) || []).length, 1);
	// 1 def + 8 calls: the snapshot, fleet-health, GET /api/trucks, the ELD
	// picker, the link route, Move device's device check (eldMoveDeviceCheck())
	// and the feed alert's context (twice) — every one the shared helper, none a copy.
	eq("§1.30 every last-fix reader calls the shared helper (8 call sites total)",
		(CODE.match(/eldLatestCleanFixByVehicle\(/g) || []).length, 9);
	ok("§1.31 last-fix ignores dropped rows", /MAX\(id\) AS max_id[\s\S]{0,200}dropped_reason = ''/.test(CODE));
	// ⚠️ THE TWO CLOCKS. MAX(id) is RECEIVE ORDER; MAX(location_date_ms) is the
	// newest moment the device reported. They agree only while rows arrive in
	// time order, so a silence detector built on MAX(id) calls a healthy truck
	// dark after any out-of-order delivery, re-ingest or backfill.
	ok("§1.32 the query also selects MAX(location_date_ms) as last_fix_ms",
		/MAX\(location_date_ms\) AS last_fix_ms/.test(CODE));
	const snapFn = stripComments(extract("eldFeedSnapshot"));
	ok("§1.33 the staleness clock reads last_fix_ms, never location_date_ms",
		/tel\.last_fix_ms/.test(snapFn) && !/tel\.location_date_ms/.test(snapFn));
	eq("§1.34 both snapshot legs use it", (snapFn.match(/tel\.last_fix_ms/g) || []).length, 2);

	// ⚠️ THE routemate_vehicles.source TRAP. CLAUDE.md's Linxup paragraph reads as
	// if the mirror gained a `source` column in PR #351. It did not — the ALTER
	// landed on routemate_telemetry. Querying it on the mirror throws in prod.
	const badMirror = /FROM routemate_vehicles[\s\S]{0,400}?\bsource\b/.test(SRC)
		|| /SELECT[^;]{0,200}\brv\.source\b/.test(SRC);
	ok("§1.35 nothing selects routemate_vehicles.source (it does not exist)", !badMirror);
	ok("§1.36 provenance is read from routemate_telemetry.source", /rt\.source/.test(SRC));
}

{
	// HEALTH ENDPOINTS. DB-derived, so a restart cannot launder a silence.
	eq("§1.37 eldFeedHealthReport defined once", (SRC.match(/function eldFeedHealthReport\(/g) || []).length, 1);
	eq("§1.38 both health endpoints call it", (SRC.match(/eldFeedHealthReport\(Date\.now\(\)\)/g) || []).length, 2);
	const report = extract("eldFeedHealthReport");
	ok("§1.39 ledger timestamps served as explicit ISO-8601 Z",
		(report.match(/strftime\('%Y-%m-%dT%H:%M:%SZ'/g) || []).length >= 3);
	ok("§1.40 health report never reads a token/secret", !/TOKEN|API_KEY|SECRET/.test(report));
	// The sweep is hourly and its boot run is delayed past the boot burst.
	ok("§1.41 sweep is registered on an interval", /setInterval\(eldFeedTick, ELD_STALE_SWEEP_MS\)/.test(SRC));
	ok("§1.42 boot run is delayed, not immediate", /setTimeout\(eldFeedTick, 5 \* 60 \* 1000\)/.test(SRC));
	ok("§1.43 sweep default cadence is hourly", /ELD_STALE_SWEEP_MINUTES \?\? "60"/.test(SRC));
	// Parameterized SQL only — no interpolation of a vehicle id into a query.
	const sweepSrc = [extract("eldFeedSnapshot"), extract("eldLatestCleanFixByVehicle"), extract("eldFixCountsByVehicle"), extract("alertEldFeedSilence")].join("\n");
	ok("§1.44 no vehicle id is interpolated into SQL", !/\$\{\s*vid\s*\}|\$\{\s*vehicleId\s*\}/.test(sweepSrc));
	ok("§1.45 IN() lists are built from placeholders", /map\(\(\) => "\?"\)\.join\(","\)/.test(sweepSrc));
}

{
	// .env.example documents the flag WITH the default-ON reasoning.
	const envExample = fs.readFileSync(path.join(ROOT, ".env.example"), "utf8");
	ok("§1.46 .env.example documents ELD_STALE_ALERT_ENABLED", /ELD_STALE_ALERT_ENABLED/.test(envExample));
	ok("§1.47 .env.example documents ELD_STALE_HOURS", /ELD_STALE_HOURS/.test(envExample));
	ok("§1.48 .env.example documents ELD_STALE_MIN_FIXES", /ELD_STALE_MIN_FIXES/.test(envExample));
	ok("§1.49 .env.example spells out that it DEFAULTS ON", /ELD_STALE[\s\S]{0,1200}DEFAULT[S]? \*\*ON\*\*|DEFAULTS \*\*ON\*\*[\s\S]{0,1200}ELD_STALE/.test(envExample));
}

// ═══════════════════════════════════════════════════════ §2 PURE decision logic
section("§2 pure — lib/eld-feed-health.js");

{
	// ⚠️ THE "" INVERSION. Every production truck has retired_at = '', so reading
	// it as "retired long ago" silences the entire fleet at once. This is the same
	// inversion already shipped backwards twice in the money math (PR #205, #216).
	eq("§2.1 '' is NOT retired", feedLib.isRetiredOn("", "2026-09-19"), false);
	eq("§2.2 null is NOT retired", feedLib.isRetiredOn(null, "2026-09-19"), false);
	eq("§2.3 past date IS retired", feedLib.isRetiredOn("2026-06-30", "2026-09-19"), true);
	eq("§2.4 today IS retired (inclusive)", feedLib.isRetiredOn("2026-09-19", "2026-09-19"), true);
	eq("§2.5 tomorrow is NOT retired yet", feedLib.isRetiredOn("2026-09-20", "2026-09-19"), false);
	eq("§2.6 far-future is NOT retired", feedLib.isRetiredOn("2027-01-01", "2026-09-19"), false);
	// Malformed -> keep monitoring. The conservative direction for a detector is
	// the OPPOSITE of the conservative direction for billing, and both are "not
	// retired" here only by coincidence — assert it so nobody 'simplifies' it.
	eq("§2.7 '2026-13-01' (impossible month) -> NOT retired", feedLib.isRetiredOn("2026-13-01", "2026-09-19"), false);
	eq("§2.8 '2026-06' (month only) -> NOT retired", feedLib.isRetiredOn("2026-06", "2026-09-19"), false);
	eq("§2.9 'yesterday' (garbage) -> NOT retired", feedLib.isRetiredOn("yesterday", "2026-09-19"), false);
	eq("§2.10 unknown clock -> NOT retired", feedLib.isRetiredOn("2026-01-01", ""), false);

	// The alert key is validated, not merely trimmed — it reaches a PRIMARY KEY,
	// a mail Subject and a pm2 log line from free text and a webhook body.
	eq("§2.11 valid Routemate id keys directly", feedLib.feedAlertKey("x78f4qtVukzwiF6ur7D04A", 0), "vid:x78f4qtVukzwiF6ur7D04A");
	eq("§2.12 valid Linxup id keys directly", feedLib.feedAlertKey("18000505841", 0), "vid:18000505841");
	eq("§2.13 newline collapses to a daily bucket", feedLib.feedAlertKey("abc\nSubject: x", 0), "vid:unkeyed:1970-01-01");
	eq("§2.14 overlong collapses to a daily bucket", feedLib.feedAlertKey("x".repeat(65), 0), "vid:unkeyed:1970-01-01");
	eq("§2.15 empty collapses to a daily bucket", feedLib.feedAlertKey("", 0), "vid:unkeyed:1970-01-01");
	eq("§2.16 a 64-char id is still accepted", feedLib.feedAlertKey("x".repeat(64), 0), `vid:${"x".repeat(64)}`);

	const NOW = Date.parse("2026-09-19T12:00:00Z");
	const O = { nowMs: NOW, staleHours: 24, minFixes24h: 10, unlinkedLookbackHours: 168, todayKey: "2026-09-19" };
	const truck = (over) => feedLib.judgeTruckFeed({
		truckId: 1, unitNumber: "T", status: "Active", retiredAt: "", vehicleId: "v1",
		lastFixMs: NOW - 60 * 1000, fixes24h: 300, ...over,
	}, O);

	eq("§2.17 healthy feed -> ok", truck().state, "ok");
	eq("§2.18 healthy feed does not alert", truck().alert, false);
	// (a)
	eq("§2.19 54-day silence -> stale", truck({ lastFixMs: NOW - 54 * DAY, fixes24h: 0 }).state, "stale");
	eq("§2.20 54-day silence alerts", truck({ lastFixMs: NOW - 54 * DAY, fixes24h: 0 }).alert, true);
	eq("§2.21 39-day silence -> stale", truck({ lastFixMs: NOW - 39 * DAY, fixes24h: 0 }).state, "stale");
	eq("§2.22 exactly at the threshold -> stale", truck({ lastFixMs: NOW - 24 * HOUR, fixes24h: 0 }).state, "stale");
	eq("§2.23 just inside the threshold -> not stale", truck({ lastFixMs: NOW - 23.9 * HOUR }).state, "ok");
	eq("§2.24 linked but never reported -> never_reported", truck({ lastFixMs: null, fixes24h: 0 }).state, "never_reported");
	eq("§2.25 never_reported alerts", truck({ lastFixMs: null, fixes24h: 0 }).alert, true);
	// (c) — the case (a) is structurally blind to.
	const trickle = truck({ lastFixMs: NOW - 3 * HOUR, fixes24h: 1 });
	eq("§2.26 1 ping/day -> trickle", trickle.state, "trickle");
	eq("§2.27 trickle alerts", trickle.alert, true);
	ok("§2.28 ⚠️ (a) ALONE WOULD NOT FIRE on the trickle — proving (c) is load-bearing",
		trickle.silentHours < O.staleHours);
	eq("§2.29 exactly at the fix floor -> ok", truck({ fixes24h: 10 }).state, "ok");
	eq("§2.30 one below the fix floor -> trickle", truck({ fixes24h: 9 }).state, "trickle");
	// Precedence: a stale feed reports stale, not both.
	eq("§2.31 stale wins over trickle", truck({ lastFixMs: NOW - 54 * DAY, fixes24h: 0 }).state, "stale");
	// Deliberate non-alerts.
	eq("§2.32 retired truck -> retired", truck({ retiredAt: "2026-06-30", lastFixMs: NOW - 60 * DAY, fixes24h: 0 }).state, "retired");
	eq("§2.33 retired truck does NOT alert", truck({ retiredAt: "2026-06-30", lastFixMs: NOW - 60 * DAY, fixes24h: 0 }).alert, false);
	eq("§2.34 unlinked truck -> no_device", truck({ vehicleId: "", lastFixMs: null }).state, "no_device");
	eq("§2.35 unlinked truck does NOT alert", truck({ vehicleId: "", lastFixMs: null }).alert, false);
	eq("§2.36 Inactive truck -> inactive", truck({ status: "Inactive", lastFixMs: NOW - 54 * DAY }).state, "inactive");
	eq("§2.37 OOS truck does NOT alert", truck({ status: "OOS", lastFixMs: NOW - 54 * DAY }).alert, false);
	eq("§2.38 retirement is checked before the link", truck({ retiredAt: "2026-06-30", vehicleId: "" }).state, "retired");

	// (b)
	const orph = (over) => feedLib.judgeOrphanFeed({ vehicleId: "18000507597", lastFixMs: NOW - 4 * DAY, fixes24h: 1, ...over }, O);
	eq("§2.39 orphan with recent telemetry -> orphan", orph().state, "orphan");
	eq("§2.40 orphan alerts", orph().alert, true);
	ok("§2.41 ⚠️ the orphan is 4 days silent — a 24 h window would have MISSED it",
		orph().silentHours > O.staleHours && orph().alert === true);
	eq("§2.42 orphan outside the lookback -> orphan_idle", orph({ lastFixMs: NOW - 200 * DAY }).state, "orphan_idle");
	eq("§2.43 orphan outside the lookback does NOT alert", orph({ lastFixMs: NOW - 200 * DAY }).alert, false);
	eq("§2.44 orphan with no telemetry at all -> orphan_idle", orph({ lastFixMs: null }).state, "orphan_idle");

	// Whole-fleet roll-up, ordered worst-first.
	const judged = feedLib.judgeEldFeeds({
		trucks: [
			{ truckId: 1, unitNumber: "a", status: "Active", retiredAt: "", vehicleId: "a", lastFixMs: NOW - 2 * DAY, fixes24h: 0 },
			{ truckId: 2, unitNumber: "b", status: "Active", retiredAt: "", vehicleId: "b", lastFixMs: NOW - 54 * DAY, fixes24h: 0 },
			{ truckId: 3, unitNumber: "c", status: "Active", retiredAt: "", vehicleId: "c", lastFixMs: NOW - 60 * 1000, fixes24h: 300 },
		],
		orphans: [{ vehicleId: "z", lastFixMs: NOW - 4 * DAY, fixes24h: 1 }],
	}, O);
	eq("§2.45 every feed is judged", judged.feeds.length, 4);
	eq("§2.46 three alert", judged.alerts.length, 3);
	eq("§2.47 worst (longest silence) sorts first", judged.alerts[0].vehicleId, "b");
	const sum = feedLib.summarizeFeeds(judged.feeds);
	eq("§2.48 summary counts alerting", sum.alerting, 3);
	eq("§2.49 summary counts ok", sum.ok, 1);
	eq("§2.50 summary counts total", sum.total, 4);
}
{
	// The alert cap's window and the re-open cooldown, compared as epoch ms.
	const T = Date.UTC(2026, 8, 23, 4, 0, 0);   // 2026-09-23 04:00 UTC
	eq("§2.51 an ISO stamp reads as its instant", feedLib.stampMs("2026-09-22T10:00:00.000Z"), Date.UTC(2026, 8, 22, 10));
	eq("§2.52 ⚠️ a bare SQLite stamp reads as UTC, never local time", feedLib.stampMs("2026-09-22 10:00:00"), Date.UTC(2026, 8, 22, 10));
	ok("§2.53 an unreadable stamp is NaN, not zero", Number.isNaN(feedLib.stampMs("yesterday")) && Number.isNaN(feedLib.stampMs("")));
	const W = feedLib.ALERT_WINDOW_MS;
	const sends = [
		new Date(T - 23 * HOUR).toISOString(),   // inside
		new Date(T - 25 * HOUR).toISOString(),   // outside
		"2026-09-22T00:00:00.000Z",              // on the cutoff's own DATE, 28 h before: outside
		"2026-09-22 05:00:00",                   // SQLite form, 23 h before: inside
		"not a stamp",
	];
	eq("§2.54 ⚠️ the window counts by instant — the cutoff's own date is not 'inside'",
		JSON.stringify(feedLib.sendsInWindow(sends, T, W)), JSON.stringify([sends[0], sends[3]]));
	eq("§2.55 no send log is zero sends", feedLib.sendsInWindow(null, T, W).length, 0);
	const C = feedLib.DEFAULT_REOPEN_COOLDOWN_HOURS * HOUR;
	eq("§2.56 a resolved feed alerted 2 h ago is still cooling down", feedLib.reopenCooldownActive(new Date(T - 2 * HOUR).toISOString(), T, C), true);
	eq("§2.57 …one alerted 25 h ago may alert again", feedLib.reopenCooldownActive(new Date(T - 25 * HOUR).toISOString(), T, C), false);
	eq("§2.58 …and one never delivered has no cooldown", feedLib.reopenCooldownActive(null, T, C), false);
	eq("§2.59 the cooldown is a day", feedLib.DEFAULT_REOPEN_COOLDOWN_HOURS, 24);
}

// ═══════════════════════════════════════ §2b PURE — driver availability (R11)
// A truck whose driver is recorded off is expected to be quiet: the alert
// pauses while he is off and for one stale window after he returns, counted
// from the day after his last day off at 00:00 Eastern, then a feed still dark
// alerts as a fresh stale alert. No database: the rows-to-fields function and
// the name matching live in lib/driver-availability.js, with server.js's own
// normalizeDriverName() passed in (lifted out of the source).
section("§2b pure — driver availability pauses and resumes the alert");
{
	// Values compared as JSON here: several checks compare pairs.
	const eq = (name, actual, expected) => ok(name, JSON.stringify(actual) === JSON.stringify(expected),
		`expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
	let availLib = null;
	try { availLib = require(path.join(ROOT, "lib", "driver-availability.js")); } catch { availLib = null; }
	ok("§2b.0 lib/driver-availability.js exists", !!availLib);
	const A = availLib || {};
	const call = (name, ...args) => (typeof A[name] === "function" ? A[name](...args) : undefined);
	const normalizeDriverName = new Function(`${extract("normalizeDriverName")}\nreturn normalizeDriverName;`)();
	const ET = "America/New_York";
	const O = { staleHours: 24, minFixes24h: 10, unlinkedLookbackHours: 168 };
	// #91's shape: linked, Active, dark for days.
	const dark = (nowMs, fields) => feedLib.judgeTruckFeed({
		truckId: 11, unitNumber: "LogisX-#91", status: "Active", retiredAt: "", vehicleId: "wL8e55NU0KjcB2ynE2wf1g",
		lastFixMs: nowMs - 6 * DAY, fixes24h: 0, ...fields,
	}, { ...O, nowMs, todayKey: fields.todayKey || "" });
	const fieldsOn = (rows, todayKey) => call("availabilityFields", rows, todayKey) || {};
	const truckFields = (todayKey, rows, nowMs) => {
		const f = fieldsOn(rows, todayKey);
		return { todayKey, driverOffUntil: f.driverOffUntil, driverLastOffTo: f.driverLastOffTo,
			driverReturningFromMs: call("returningFromMs", f.driverLastOffTo, ET), nowMs };
	};
	const row = (id, from, to, extra) => ({ id, directory_id: 1, kind: "vacation", from_date: from, to_date: to, cancelled_at: null, ...extra });

	{
		const now = Date.parse("2026-10-16T16:00:00Z");   // Oct 16 noon EDT
		const v = dark(now, truckFields("2026-10-16", [row(1, "2026-10-14", "2026-10-20")]));
		eq("§2b.1 driver off today: state driver_off", v.state, "driver_off");
		eq("§2b.2 ...and no alert", v.alert, false);
		eq("§2b.3 ...the verdict names the last day off", v.driverOffUntil, "2026-10-20");
	}
	{
		// Off Oct 14-20: grace from Oct 21 00:00 EDT (04:00Z) for 24 h.
		const from = call("returningFromMs", "2026-10-20", ET);
		eq("§2b.4 grace starts the day after the last day off, 00:00 Eastern", from, Date.parse("2026-10-21T04:00:00Z"));
		const rows = [row(1, "2026-10-14", "2026-10-20")];
		const at = (iso, today) => dark(Date.parse(iso), truckFields(today, rows));
		eq("§2b.5 back on Oct 21, 10:00 PM EDT: driver_returning, no alert",
			[at("2026-10-22T02:00:00Z", "2026-10-21").state, at("2026-10-22T02:00:00Z", "2026-10-21").alert], ["driver_returning", false]);
		eq("§2b.6 Oct 21, 11:59 PM EDT: still inside the grace", at("2026-10-22T03:59:00Z", "2026-10-21").state, "driver_returning");
		eq("§2b.7 Oct 22, 12:01 AM EDT: grace over, the dark feed alerts as stale",
			[at("2026-10-22T04:01:00Z", "2026-10-22").state, at("2026-10-22T04:01:00Z", "2026-10-22").alert], ["stale", true]);
	}
	{
		// Off through Oct 31: grace from Nov 1 00:00 EDT (04:00Z) for 24 elapsed
		// hours, i.e. until Nov 1 11:00 PM EST, across the clock change.
		const rows = [row(1, "2026-10-25", "2026-10-31")];
		eq("§2b.8 Oct 31: grace starts Nov 1 00:00 EDT", call("returningFromMs", "2026-10-31", ET), Date.parse("2026-11-01T04:00:00Z"));
		const before = dark(Date.parse("2026-11-02T03:59:00Z"), truckFields("2026-11-01", rows));   // Nov 1 10:59 PM EST
		const after = dark(Date.parse("2026-11-02T04:01:00Z"), truckFields("2026-11-01", rows));    // Nov 1 11:01 PM EST
		eq("§2b.9 Nov 1, 10:59 PM EST: no alert (24 elapsed hours, not 24 wall hours)", [before.state, before.alert], ["driver_returning", false]);
		eq("§2b.10 Nov 1, 11:01 PM EST: alert", [after.state, after.alert], ["stale", true]);
	}
	{
		// Back-to-back rows: "off" is checked before "returning".
		const now = Date.parse("2026-10-21T16:00:00Z");
		const b2b = truckFields("2026-10-21", [row(1, "2026-10-14", "2026-10-20"), row(2, "2026-10-21", "2026-10-25")]);
		eq("§2b.11 back-to-back rows (Oct 14-20, Oct 21-25) on Oct 21: driver_off, not driver_returning", dark(now, b2b).state, "driver_off");
		eq("§2b.12 ...off until the end of the second row", b2b.driverOffUntil, "2026-10-25");
		const gap = truckFields("2026-10-21", [row(1, "2026-10-14", "2026-10-20"), row(2, "2026-10-22", "2026-10-25")]);
		eq("§2b.13 a one-day gap (Oct 14-20, Oct 22-25) on Oct 21: driver_returning", dark(now, gap).state, "driver_returning");
		eq("§2b.14 ...with the last finished row's end as driverLastOffTo", gap.driverLastOffTo, "2026-10-20");
	}
	{
		const f = fieldsOn([row(1, "2026-10-14", "2026-10-20", { cancelled_at: "2026-10-15T12:00:00Z" })], "2026-10-16");
		eq("§2b.15 a cancelled row covering today: not off", [f.driverOffUntil, f.driverLastOffTo], [null, null]);
		const f2 = fieldsOn([row(1, "2026-10-01", "2026-10-03"), row(2, "2026-10-08", "2026-10-10"), row(3, "2026-10-20", "2026-10-22")], "2026-10-16");
		eq("§2b.16 no row covering today: driverOffUntil null; driverLastOffTo the latest end before today",
			[f2.driverOffUntil, f2.driverLastOffTo], [null, "2026-10-10"]);
		eq("§2b.17 no rows at all", [fieldsOn([], "2026-10-16").driverOffUntil, fieldsOn([], "2026-10-16").driverLastOffTo], [null, null]);
	}
	{
		// A driver's request (plan B Revision 2, PR 4) pauses nothing until it is
		// approved. The server's reader keeps such rows out, and liveRows() drops
		// them too, so rows handed in unfiltered still can't pause an alert.
		const now = Date.parse("2026-10-16T16:00:00Z");
		const asked = (status, today = "2026-10-16") => truckFields(today, [row(1, "2026-10-14", "2026-10-20", { request_status: status, source: "driver" })]);
		const seen = (v) => [v.state, v.alert];
		eq("§2b.45 a waiting request over today pauses nothing: stale, alert", seen(dark(now, asked("requested"))), ["stale", true]);
		eq("§2b.46 ...nor a declined one", seen(dark(now, asked("declined"))), ["stale", true]);
		eq("§2b.47 an approved one pauses it, as staff time off does", seen(dark(now, asked("approved"))), ["driver_off", false]);
		eq("§2b.48 ...and so does a row read without request_status (saved before requests)", seen(dark(now, truckFields("2026-10-16", [row(1, "2026-10-14", "2026-10-20")]))), ["driver_off", false]);
		const back = Date.parse("2026-10-21T16:00:00Z");
		eq("§2b.49 a waiting request that ended yesterday gives no returning grace; an approved one does",
			[dark(back, asked("requested", "2026-10-21")).state, dark(back, asked("approved", "2026-10-21")).state], ["stale", "driver_returning"]);
	}
	{
		// Whose availability counts for a truck: its driver's. The newest open
		// assignment, else trucks.assigned_driver, matched through
		// normalizeDriverName() on both sides.
		const off = [{ ...row(1, "2026-10-14", "2026-10-20"), directory_name: "Hobart  Rawley" }];
		const byDriver = call("groupAvailabilityByDriver", off, normalizeDriverName) || new Map();
		const forTruck = (openAssignments, assignedDriver) => call("truckAvailabilityFields", {
			openAssignments, assignedDriver, byDriver, todayKey: "2026-10-16", normalize: normalizeDriverName, timeZone: ET,
		}) || {};
		eq("§2b.18 the truck's open assignment names him (other spacing and case): off",
			forTruck([{ id: 27, driver_name: "hobart rawley ", start_date: "2026-09-22T01:28:00.000Z" }], "").driverOffUntil, "2026-10-20");
		eq("§2b.19 no open assignment: trucks.assigned_driver decides",
			forTruck([], "HOBART RAWLEY").driverOffUntil, "2026-10-20");
		const relief = forTruck([
			{ id: 27, driver_name: "Hobart Rawley", start_date: "2026-09-22T01:28:00.000Z" },
			{ id: 31, driver_name: "Silas Knox", start_date: "2026-10-15T13:00:00.000Z" },
		], "Hobart Rawley");
		eq("§2b.20 a relief driver on the newest open assignment: the truck's driver is not off", [relief.driverName, relief.driverOffUntil], ["Silas Knox", null]);
		const now = Date.parse("2026-10-16T16:00:00Z");
		eq("§2b.21 ...so the dark feed alerts", dark(now, { ...relief, todayKey: "2026-10-16" }).alert, true);
		const own = forTruck([{ id: 27, driver_name: "Hobart Rawley", start_date: "2026-09-22T01:28:00.000Z" }], "");
		eq("§2b.22 his own truck while he is off: no alert", dark(now, { ...own, todayKey: "2026-10-16" }).alert, false);
	}
	{
		// The owner's rule (2026-10-15): after "Assign anyway", a confirmed load
		// covering today overrides the time off, so the truck's dark-ELD alert
		// fires as normal; one that does not cover today changes nothing. The
		// review's rules (2026-10-15): a confirmation counts on the truck its
		// load names (the driver's own truck only when it names none), and only
		// while the load, as Job Tracking has it now, still has that driver and
		// is not cancelled or removed. Its days are the load's days now.
		const off = [{ ...row(1, "2026-10-14", "2026-10-22"), directory_name: "Hobart Rawley" }];
		const byDriver = call("groupAvailabilityByDriver", off, normalizeDriverName) || new Map();
		const loadKey = (s) => String(s == null ? "" : s).trim().toLowerCase().replace(/^#/, "");
		const conf = { id: 9, load_id: "7300", directory_name: "hobart  rawley", load_from: "2026-10-16", load_to: "2026-10-17" };
		const sheet = (o) => new Map([["7300", { driver: "Hobart Rawley", truck: "Logisx-#91", pickupKey: "2026-10-16", dropoffKey: "2026-10-17", cancelled: false, ...o }]]);
		const standing = (todayKey, loads, confs = [conf]) => call("standingConfirmations", { confirmations: confs, loads, todayKey, normalize: normalizeDriverName, loadKey }) || [];
		// The fleet's own unit-number rule, lifted from server.js (the one ELD
		// linking uses), and the fleet's units.
		const unitNumberToken = new Function(`${extract("unitNumberToken")}\nreturn unitNumberToken;`)();
		const FLEET = ["LogisX-#91", "LogisX-#33", "INV-24-A"];
		const fields = (todayKey, st, unitNumber = "LogisX-#91", knownUnits = FLEET) => call("truckAvailabilityFields", {
			openAssignments: [{ id: 27, driver_name: "Hobart Rawley", start_date: "2026-09-22T01:28:00.000Z" }], assignedDriver: "", unitNumber,
			unitToken: unitNumberToken, knownUnits,
			byDriver, standing: st, todayKey, normalize: normalizeDriverName, timeZone: ET,
		}) || {};
		const now = Date.parse("2026-10-16T16:00:00Z");
		const judge = (f, todayKey = "2026-10-16", at = now) => dark(at, { ...f, todayKey });
		const own = fields("2026-10-16", standing("2026-10-16", sheet({})));
		eq("§2b.28 a confirmed load covering today, naming his truck (other case): driverConfirmedLoadToday", own.driverConfirmedLoadToday, true);
		eq("§2b.29 ...his dark truck alerts as stale, not driver_off", [judge(own).state, judge(own).alert], ["stale", true]);
		eq("§2b.30 a load naming no truck counts on his own truck: alerts", judge(fields("2026-10-16", standing("2026-10-16", sheet({ truck: "" })))).state, "stale");
		eq("§2b.31 a load naming another truck (#33): his own parked truck stays driver_off",
			judge(fields("2026-10-16", standing("2026-10-16", sheet({ truck: "LogisX-#33" })))).state, "driver_off");
		eq("§2b.32 the load reassigned to another driver since: ignored, driver_off",
			judge(fields("2026-10-16", standing("2026-10-16", sheet({ driver: "Silas Knox" })))).state, "driver_off");
		eq("§2b.33 the load cancelled: ignored, driver_off", judge(fields("2026-10-16", standing("2026-10-16", sheet({ cancelled: true })))).state, "driver_off");
		eq("§2b.34 the load gone from Job Tracking: ignored, driver_off", judge(fields("2026-10-16", standing("2026-10-16", new Map()))).state, "driver_off");
		eq("§2b.35 the load's days moved to Oct 19-20 since: not today, driver_off",
			judge(fields("2026-10-16", standing("2026-10-16", sheet({ pickupKey: "2026-10-19", dropoffKey: "2026-10-20" })))).state, "driver_off");
		eq("§2b.36 Job Tracking unreadable (no load index): the confirmation counts as recorded, on his own truck",
			judge(fields("2026-10-16", standing("2026-10-16", null))).state, "stale");
		eq("§2b.37 no confirmations: driver_off", judge(fields("2026-10-16", [])).state, "driver_off");
		// Back on Oct 23 (grace) with a confirmed load that day: it wins over
		// driver_returning too.
		const backNow = Date.parse("2026-10-23T16:00:00Z");
		const backLoads = sheet({ pickupKey: "2026-10-23", dropoffKey: "2026-10-24" });
		eq("§2b.38 a confirmed load covering a returning day: stale, not driver_returning",
			judge(fields("2026-10-23", standing("2026-10-23", backLoads)), "2026-10-23", backNow).state, "stale");
		eq("§2b.39 ...without it: driver_returning", judge(fields("2026-10-23", []), "2026-10-23", backNow).state, "driver_returning");
		// The re-check's rule (2026-10-15), the safe direction: a Truck cell spelled
		// otherwise ("91") still names his truck, through the fleet's unit-number
		// rule; a cell naming no known unit counts on his own truck; one naming
		// another known truck ("33") leaves his own paused.
		eq("§2b.40 the load's Truck cell reads \"91\": it names LogisX-#91, which alerts",
			judge(fields("2026-10-16", standing("2026-10-16", sheet({ truck: "91" })))).state, "stale");
		eq("§2b.41 the Truck cell names no known unit (\"T-999\"): counts on his own truck, which alerts",
			judge(fields("2026-10-16", standing("2026-10-16", sheet({ truck: "T-999" })))).state, "stale");
		eq("§2b.42 the Truck cell reads \"33\" (another known truck): his own stays driver_off",
			judge(fields("2026-10-16", standing("2026-10-16", sheet({ truck: "33" })))).state, "driver_off");
		eq("§2b.43 a unit with no trailing digits matches as written (\"inv-24-a\" names INV-24-A, not his truck)",
			judge(fields("2026-10-16", standing("2026-10-16", sheet({ truck: "inv-24-a" })))).state, "driver_off");
		eq("§2b.44 with no fleet list given, a cell naming another truck still counts on his own (never a missed alert)",
			judge(fields("2026-10-16", standing("2026-10-16", sheet({ truck: "LogisX-#33" })), "LogisX-#91", null)).state, "stale");
	}
	{
		// The judge's order: retirement, link and status come first.
		const now = Date.parse("2026-10-16T16:00:00Z");
		const offFields = truckFields("2026-10-16", [row(1, "2026-10-14", "2026-10-20")]);
		eq("§2b.23 an OOS truck whose driver is off is still 'inactive'", dark(now, { ...offFields, status: "OOS" }).state, "inactive");
		eq("§2b.24 a truck with no device whose driver is off is still 'no_device'", dark(now, { ...offFields, vehicleId: "" }).state, "no_device");
		eq("§2b.25 with no availability fields the verdict is unchanged (stale)", dark(now, { todayKey: "2026-10-16" }).state, "stale");
	}
	{
		const now = Date.parse("2026-10-21T16:00:00Z");
		const feeds = [
			dark(now, truckFields("2026-10-21", [row(1, "2026-10-20", "2026-10-24")])),
			dark(now, truckFields("2026-10-21", [row(2, "2026-10-14", "2026-10-20")])),
			dark(now, { todayKey: "2026-10-21" }),
		];
		const sum = feedLib.summarizeFeeds(feeds);
		eq("§2b.26 summarizeFeeds counts driver_off and driver_returning", [sum.driver_off, sum.driver_returning, sum.stale, sum.alerting, sum.total], [1, 1, 1, 1, 3]);
		eq("§2b.27 ...and has both keys when none are present", [feedLib.summarizeFeeds([]).driver_off, feedLib.summarizeFeeds([]).driver_returning], [0, 0]);
	}
}

// ─────────────────────────────────────────── §6 helpers (run from run())
// The shipped telemetry indexes, lifted from server.js, so the plan check below
// sees the indexes production has.
function telemetryIndexDdl() {
	return SRC.match(/CREATE INDEX IF NOT EXISTS idx_rm_tel_\w+\s+ON routemate_telemetry\([^)]*\)[^`]*/g) || [];
}

// Made-up feed: a Routemate vehicle newer than any Linxup row, two Linxup devices
// inside the window (one with a dropped row as its newest, one with a late,
// older delivery), one Linxup device silent past the window, and a '' row.
function seedStoredLinxup(db, now) {
	const ins = db.prepare(
		"INSERT INTO routemate_telemetry (routemate_vehicle_id, latitude, longitude, speed, location_date_ms, dropped_reason, source) VALUES (?,?,?,?,?,?,?)",
	);
	for (let i = 0; i < 20; i++) ins.run("rm-made-up-01", 29.7, -95.4, 20, now - i * 60 * 1000, "", "routemate");
	for (let i = 0; i < 10; i++) ins.run("10000000001", 29.7, -95.4, 20, now - 2 * HOUR - i * 60 * 1000, "", "linxup");
	ins.run("10000000002", 0, 0, 0, now - HOUR, "invalid_coords", "linxup");
	for (let i = 1; i <= 3; i++) ins.run("10000000002", 29.7, -95.4, 20, now - i * DAY, "", "linxup");
	for (let i = 0; i < 3; i++) ins.run("10000000002", 29.7, -95.4, 20, now - 40 * DAY - i * HOUR, "", "linxup");
	ins.run("10000000003", 29.7, -95.4, 20, now - 45 * DAY, "", "linxup");
	ins.run("10000000004", 29.7, -95.4, 20, now - 60 * 1000, "", "");
	ins.run("10000000001", 29.7, -95.4, 20, now - 3 * DAY, "", "linxup");
	return db;
}

// The shipped route registration, run with stubs for everything but its own body.
function healthRoute({ db, stored, feedReport }) {
	const text = liftRoute(SRC, 'app.get("/api/eld/linxup/health", requireRole("Super Admin"), (req, res) => {');
	let handler = null;
	const app = { get: (p, gate, h) => { handler = h; } };
	const logs = [];
	const quiet = { log() {}, warn() {}, error: (...a) => logs.push(a.join(" ")) };
	const linxupHealth = { lastReceived: null, lastWritten: null, lastError: null, counts: {}, unlinked: 0, speedUnit: { verdicts: {}, lastAlarm: null } };
	new Function(
		"app", "requireRole", "eldFeedHealthReport", "linxupStored", "db", "linxupHealth",
		"LINXUP_ENABLED", "LINXUP_WEBHOOK_TOKEN", "LINXUP_SPEED_UNIT", "console",
		text,
	)(app, () => "gate", feedReport, stored, db, linxupHealth, true, "made-up-token", "mph", quiet);
	let body = null;
	handler({}, { json: (b) => { body = b; } });
	return { body, logs };
}

async function linxupStoredChecks() {
	let lib = null;
	try { lib = require(path.join(ROOT, "lib", "linxup-stored.js")); } catch { lib = null; }
	ok("§6.1 lib/linxup-stored.js exists and exports linxupStoredPositions", !!lib && typeof lib.linxupStoredPositions === "function");

	if (lib) {
		const now = Date.now();
		const db = seedStoredLinxup(freshDb(), now);
		const r = lib.linxupStoredPositions(db, now);
		eq("§6.2 the newest stored Linxup position is the newest position time across Linxup devices (a dropped row counts)",
			r.newestPositionAt, new Date(now - HOUR).toISOString());
		eq("§6.3 Linxup positions in the last 30 days (a Routemate, a '' and an older-than-30-days row don't count)", r.positionsInWindow, 15);
		eq("§6.4 Linxup devices in the last 30 days (a device silent past the window doesn't count)", r.devicesInWindow, 2);
		eq("§6.5 the window is 30 days", r.windowDays, 30);
		db.close();

		const none = freshDb();
		const ins = none.prepare("INSERT INTO routemate_telemetry (routemate_vehicle_id, location_date_ms, source) VALUES (?,?,?)");
		ins.run("rm-made-up-01", now - 60 * 1000, "routemate");
		ins.run("10000000004", now - 60 * 1000, "");
		const n = lib.linxupStoredPositions(none, now);
		eq("§6.6 none stored: newestPositionAt is null, not a made-up time", n.newestPositionAt, null);
		eq("§6.7 none stored: no positions and no devices", [n.positionsInWindow, n.devicesInWindow].join(","), "0,0");
		none.close();
		eq("§6.8 an empty table answers null too", lib.linxupStoredPositions(freshDb(), now).newestPositionAt, null);

		// Every read is an index seek: no index covers `source`, so a plan that
		// scans the telemetry table would read every row on each page load.
		const pdb = seedStoredLinxup(freshDb(), now);
		const ddl = telemetryIndexDdl();
		ok("§6.9 the shipped telemetry indexes are found in server.js", ddl.some((d) => d.includes("idx_rm_tel_vid_date")), `found ${ddl.length}`);
		for (const d of ddl) pdb.exec(d);
		const seen = [];
		const spy = {
			prepare(sql) {
				const st = pdb.prepare(sql);
				return {
					all: (...a) => { seen.push([sql, a]); return st.all(...a); },
					get: (...a) => { seen.push([sql, a]); return st.get(...a); },
				};
			},
		};
		lib.linxupStoredPositions(spy, now);
		const plans = seen.map(([sql, a]) => pdb.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...a).map((p) => p.detail).join(" | "));
		ok("§6.10 the reads ran", plans.length >= 2, `plans=${plans.length}`);
		ok("§6.11 no read scans the telemetry table", plans.every((p) => !/\bSCAN (routemate_telemetry|rt)\b/.test(p)), plans.join(" || "));
		pdb.close();
	}

	// The route: the stored value rides beside the in-memory counters, and its own
	// read failure leaves the rest of the answer whole.
	const feedReport = () => ({ feeds: [{ vehicleId: "10000000001" }], summary: { total: 1 }, thresholds: {}, lastSweep: null, lastSweepError: null });
	{
		const db = seedStoredLinxup(freshDb(), Date.now());
		const stored = lib || { linxupStoredPositions: () => ({ newestPositionAt: null, windowDays: 30, positionsInWindow: 0, devicesInWindow: 0 }) };
		const { body } = healthRoute({ db, stored, feedReport });
		ok("§6.12 the route answers storedPositions from the database", !!body.storedPositions && typeof body.storedPositions.newestPositionAt === "string",
			JSON.stringify(body.storedPositions));
		ok("§6.13 ...beside the in-memory counters and the feeds", "lastReceived" in body && Array.isArray(body.feeds) && body.feeds.length === 1);
		db.close();
	}
	{
		const throwing = { linxupStoredPositions: () => { throw new Error("made-up read failure"); } };
		const { body, logs } = healthRoute({ db: null, stored: throwing, feedReport });
		eq("§6.14 a failed read answers storedPositions: null", body.storedPositions, null);
		ok("§6.15 ...and the rest of the answer is intact", body.provider === "linxup" && body.hasToken === true && body.feeds.length === 1
			&& body.feedSummary && "lastReceived" in body && "messageCounts" in body, JSON.stringify(body));
		ok("§6.16 ...and the error is logged", logs.some((l) => l.includes("[linxup]") && l.includes("made-up read failure")), logs.join(" | "));
	}
	{
		const fixed = { linxupStoredPositions: () => ({ newestPositionAt: "2026-01-02T03:04:05.000Z", windowDays: 30, positionsInWindow: 3, devicesInWindow: 1 }) };
		const { body } = healthRoute({ db: null, stored: fixed, feedReport: () => { throw new Error("made-up feed failure"); } });
		eq("§6.17 a failed feed report doesn't take the stored value with it", body.storedPositions && body.storedPositions.newestPositionAt, "2026-01-02T03:04:05.000Z");
	}

	// The panel: both lines, each labelled for what it is.
	const m = await import(pathToFileURL(path.join(ROOT, "client", "src", "lib", "dataIssues.js")).href);
	const base = { enabled: true, hasToken: true, speedUnit: "mph", messageCounts: {}, unlinkedPositions: 0 };
	const full = m.linxupReport({ ...base, storedPositions: { newestPositionAt: "2026-01-02T03:04:05.000Z", windowDays: 30, positionsInWindow: 1234, devicesInWindow: 2 } });
	eq("§6.18 linxupReport passes the stored reading through",
		JSON.stringify(full.stored), JSON.stringify({ newestAt: "2026-01-02T03:04:05.000Z", windowDays: 30, positions: 1234, devices: 2 }));
	const empty = m.linxupReport({ ...base, storedPositions: { newestPositionAt: null, windowDays: 30, positionsInWindow: 0, devicesInWindow: 0 } });
	ok("§6.19 none stored is a reading with no time (shown as \"None stored\")", !!empty.stored && empty.stored.newestAt === null);
	eq("§6.20 an unread value is null, never \"None stored\"", m.linxupReport({ ...base, storedPositions: null }).stored, null);
	eq("§6.21 a payload without the field is null too", m.linxupReport(base).stored, null);
	ok("§6.22 linxupStoredNote is exported", typeof m.linxupStoredNote === "function");
	if (typeof m.linxupStoredNote === "function") {
		eq("§6.23 the note counts positions and devices", m.linxupStoredNote(full.stored), "1,234 positions from 2 devices in the last 30 days");
		eq("§6.24 ...in the singular for one", m.linxupStoredNote({ positions: 1, devices: 1, windowDays: 30 }), "1 position from 1 device in the last 30 days");
		eq("§6.25 ...and says none for none", m.linxupStoredNote(empty.stored), "none in the last 30 days");
		eq("§6.26 ...and nothing without a reading", m.linxupStoredNote(null), "");
	}

	const view = fs.readFileSync(path.join(ROOT, "client", "src", "views", "DataIssuesView.vue"), "utf8");
	const a = view.indexOf("4. Linxup unlinked positions");
	const b = view.indexOf("5. Fuel range verification", a);
	const panel = a > 0 && b > a ? view.slice(a, b) : "";
	ok("§6.27 the Linxup section is found in the view", panel.length > 0);
	ok("§6.28 the in-memory line is labelled \"since the last restart\"", panel.includes("Last message since the last restart"));
	ok("§6.29 ...and no longer says a bare \"never\"", !/\|\|\s*'never'/.test(panel));
	ok("§6.30 the panel shows the newest stored Linxup position", panel.includes("Newest stored Linxup position") && /fmtWhen\(linxup\.stored\.newestAt\)/.test(panel));
	ok("§6.31 ...\"None stored\" when there is none", panel.includes("None stored"));
	ok("§6.32 ...and a failed read is not shown as none", /v-if="!linxup\.stored">Couldn't be read/.test(panel));
}

// ════════════════════════════════════ §3 BEHAVIOURAL — real DB, shipped queries
section("§3 behavioural — the shipped sweep against a real SQLite database");

async function run() {
	{
		const now = Date.now();
		const db = seedProduction(freshDb(), now);
		const S = loadShipped(db);

		// The shipped snapshot query — executed, not inspected.
		const snap = S.eldFeedSnapshot(now);
		eq("§3.1 snapshot sees every truck", snap.trucks.length, 7);
		eq("§3.2 snapshot finds the orphan device", snap.orphans.filter((o) => o.vehicleId === VID.orphan).length, 1);
		const t302 = snap.trucks.find((t) => t.vehicleId === VID.t302);
		ok("§3.3 ⚠️ a dropped row does NOT count as the feed being alive",
			t302.lastFixMs < now - 50 * DAY, `last fix was ${Math.round((now - t302.lastFixMs) / DAY)}d ago`);

		const r = await S.sweepEldFeedSilence();

		// (a) — the 54-day gap.
		const a302 = alertRow(db, VID.t302);
		ok("§3.4 #302's 54-day gap produced a ledger row", !!a302);
		eq("§3.5 #302 is recorded as `stale`", a302 && a302.alert_condition, "stale");
		eq("§3.6 #302 carries its unit number", a302 && a302.truck_unit, "LogisX-#302");
		ok("§3.7 #302 was delivered (alerted_at stamped)", !!(a302 && a302.alerted_at));
		eq("§3.8 exactly ONE notification for #302",
			db.prepare("SELECT COUNT(*) c FROM dispatch_notifications WHERE metadata LIKE ?").get(`%${VID.t302}%`).c, 1);
		eq("§3.9 exactly ONE email for #302", S.rec.emails.filter((e) => e.html.includes(VID.t302)).length, 1);
		eq("§3.10 exactly ONE socket emit for #302", S.rec.emits.filter((e) => e.payload.metadata.vehicleId === VID.t302).length, 1);

		// (a) — #2372's 39-day gap, the Routemate half of the same condition.
		ok("§3.11 #2372's 39-day gap also alerts", !!alertRow(db, VID.t2372));
		// (b)
		const orphanRow = alertRow(db, VID.orphan);
		ok("§3.12 (b) the unlinked device alerts", !!orphanRow);
		eq("§3.13 (b) is recorded as `orphan`", orphanRow && orphanRow.alert_condition, "orphan");
		// (c)
		const trickleRow = alertRow(db, VID.trickle);
		ok("§3.14 (c) the 1-ping/day trickle alerts", !!trickleRow);
		eq("§3.15 (c) is recorded as `trickle`", trickleRow && trickleRow.alert_condition, "trickle");
		ok("§3.16 ⚠️ (c)'s feed is FRESH — condition (a) could never have caught it",
			trickleRow && trickleRow.silent_hours < feedLib.DEFAULT_STALE_HOURS);

		// Deliberate non-alerts.
		ok("§3.17 the retired truck does NOT alert", !alertRow(db, VID.retired));
		ok("§3.18 healthy #33 does NOT alert", !alertRow(db, VID.t33));
		ok("§3.19 healthy #91 does NOT alert", !alertRow(db, VID.t91));
		eq("§3.20 INV-24-A (no device) does NOT alert",
			db.prepare("SELECT COUNT(*) c FROM eld_feed_alerts WHERE truck_unit = 'INV-24-A'").get().c, 0);

		eq("§3.21 exactly four feeds alert in total", openAlerts(db).length, 4);
		eq("§3.22 sweep reports what it did", r.alerted, 4);
		eq("§3.23 sweep resolved nothing on a first run", r.resolved, 0);

		// INV-24-A is SURFACED even though it never alerts — being absent from the
		// health view is how it stayed unnoticed in the first place.
		const health = S.eldFeedHealthReport(now);
		const inv = health.feeds.find((f) => f.unitNumber === "INV-24-A");
		ok("§3.24 INV-24-A appears in the feeds array", !!inv);
		eq("§3.25 INV-24-A is reported as no_device", inv && inv.state, "no_device");
		eq("§3.26 INV-24-A is not flagged alerting", inv && inv.alerting, false);
		db.close();
	}

	// ─────────────────────────────────────────────── §4 lifecycle
	section("§4 lifecycle — dedupe, resolve, re-open, first_seen");
	{
		const now = Date.now();
		const db = seedProduction(freshDb(), now);
		const S = loadShipped(db);

		await S.sweepEldFeedSilence();
		// ⚠️ THAT SWEEP RAN AN HOUR AGO — BY CONSTRUCTION, NOT BY WAITING. §4.4, §4.7,
		// §4.8a, §4.10 and §4.12 each compare a stamp this sweep wrote with whatever a
		// later sweep writes, and in real time the two are milliseconds apart. With
		// the in-memory fixture the dedupe sweeps below ran in the SAME millisecond
		// as alerted_at in 28 of 40 runs, so a restamp would pass §4.4 unseen; and
		// first_seen is kept to the SECOND, so a reset fails §4.7 or §4.10 only when
		// a second boundary happens to fall in between. The old disk-bound fixture
		// was slow enough to hide the first and, on a slow runner, sometimes the
		// second. An hour is the sweep's real cadence: it makes any later write
		// distinguishable and stays well inside the 24 h re-open cooldown §4.8 needs.
		db.prepare("UPDATE eld_feed_alerts SET first_seen = datetime(first_seen, '-1 hour'), alerted_at = ? WHERE alert_key = ?")
			.run(new Date(Date.now() - HOUR).toISOString(), `vid:${VID.t302}`);
		const first = alertRow(db, VID.t302);
		const firstSeen = first.first_seen;
		const alertedAt = first.alerted_at;
		const ageH = (stamp) => db.prepare("SELECT (julianday('now') - julianday(?)) * 24 AS h").get(stamp).h;
		ok("§4.0 ⚠️ the first alert's stamps really are an hour old, so no later write can match them by timing",
			ageH(alertedAt) > 0.99 && ageH(firstSeen) > 0.99, `alerted_at ${ageH(alertedAt)} h, first_seen ${ageH(firstSeen)} h`);
		const notifCount1 = db.prepare("SELECT COUNT(*) c FROM dispatch_notifications").get().c;
		const mail1 = S.rec.emails.length;

		// DEDUPE — the same unresolved condition must not ping again.
		await S.sweepEldFeedSilence();
		await S.sweepEldFeedSilence();
		eq("§4.1 no second alert while still unresolved", S.rec.emails.length, mail1);
		eq("§4.2 no second notification while still unresolved",
			db.prepare("SELECT COUNT(*) c FROM dispatch_notifications").get().c, notifCount1);
		eq("§4.3 still exactly one ledger row for #302",
			db.prepare("SELECT COUNT(*) c FROM eld_feed_alerts WHERE alert_key = ?").get(`vid:${VID.t302}`).c, 1);
		eq("§4.4 alerted_at is not restamped", alertRow(db, VID.t302).alerted_at, alertedAt);

		// RESOLVE — a fresh ping arrives. One clock read for every row below: the
		// fixes must differ by construction, never by how fast the inserts run (see
		// flap() in §5).
		const freshAt = Date.now();
		const fresh = db.prepare(
			"INSERT INTO routemate_telemetry (routemate_vehicle_id, latitude, longitude, speed, location_date_ms, dropped_reason, source) VALUES (?,?,?,?,?,?,?)",
		).run(VID.t302, 29.7, -95.4, 20, freshAt - 60 * 1000, "", "linxup");
		// One ping is enough to clear (a) but not (c), so top the feed up past the
		// fix floor — otherwise this would resolve `stale` and immediately re-open
		// as `trickle`, which is correct behaviour but tests a different thing.
		for (let i = 2; i <= 40; i++) {
			db.prepare("INSERT INTO routemate_telemetry (routemate_vehicle_id, latitude, longitude, speed, location_date_ms, dropped_reason, source) VALUES (?,?,?,?,?,?,?)")
				.run(VID.t302, 29.7, -95.4, 20, freshAt - i * 60 * 1000, "", "linxup");
		}
		const r2 = await S.sweepEldFeedSilence();
		const resolvedRow = alertRow(db, VID.t302);
		ok("§4.5 a fresh ping RESOLVES the alert", !!resolvedRow.resolved_at);
		ok("§4.6 the sweep counted the resolution", r2.resolved >= 1);
		eq("§4.7 first_seen is untouched by resolution", resolvedRow.first_seen, firstSeen);

		// RE-OPEN — the device dies a second time, the same day. Inside the re-open
		// cooldown that is held, not mailed: the row stays resolved and its last
		// alert is the cooldown's clock.
		db.prepare("DELETE FROM routemate_telemetry WHERE routemate_vehicle_id = ? AND location_date_ms > ?")
			.run(VID.t302, freshAt - DAY);
		const mail2 = S.rec.emails.length;
		await S.sweepEldFeedSilence();
		const held = alertRow(db, VID.t302);
		ok("§4.8 ⚠️ within the re-open cooldown a re-silence is NOT mailed again", S.rec.emails.length === mail2);
		ok("§4.8a …the row stays resolved and keeps its last alert as the clock", !!held.resolved_at && held.alerted_at === alertedAt);
		const heldFeed = S.eldFeedHealthReport(Date.now()).feeds.find((f) => f.vehicleId === VID.t302);
		ok("§4.8b …and the health report says the alert is held, until a day after it went out",
			!!heldFeed && heldFeed.alerting === true && !!heldFeed.alertHeldUntil
				&& Math.abs(Date.parse(heldFeed.alertHeldUntil) - (Date.parse(alertedAt) + DAY)) < 1000,
			JSON.stringify(heldFeed && { alerting: heldFeed.alerting, alertHeldUntil: heldFeed.alertHeldUntil, alertedAt }));
		// A day on, still dark: now it re-opens and reports. This is the case a bare
		// `alerted_at` short-circuit would silence forever.
		const dayOld = new Date(Date.now() - 25 * HOUR).toISOString();
		db.prepare("UPDATE eld_feed_alerts SET alerted_at = ? WHERE alert_key = ?").run(dayOld, `vid:${VID.t302}`);
		await S.sweepEldFeedSilence();
		const reopened = alertRow(db, VID.t302);
		eq("§4.9 past the cooldown the re-silence clears resolved_at (the row re-opens)", reopened.resolved_at, null);
		eq("§4.10 ⚠️ first_seen SURVIVES the round trip", reopened.first_seen, firstSeen);
		ok("§4.11 the re-open alerts again", S.rec.emails.length > mail2);
		eq("§4.11a still exactly one ledger row (upsert, not a second row)",
			db.prepare("SELECT COUNT(*) c FROM eld_feed_alerts WHERE alert_key = ?").get(`vid:${VID.t302}`).c, 1);
		ok("§4.12 alerted_at is restamped on the re-open", reopened.alerted_at !== dayOld && reopened.alerted_at !== alertedAt);
		void fresh;
		db.close();
	}

	// Resolution by RETIREMENT and by going Inactive — both are legitimate
	// closures and both must clear the row, or a recurrence can never re-open.
	{
		const now = Date.now();
		const db = seedProduction(freshDb(), now);
		const S = loadShipped(db);
		await S.sweepEldFeedSilence();
		ok("§4.13 #2372 is open before retirement", !alertRow(db, VID.t2372).resolved_at);
		db.prepare("UPDATE trucks SET retired_at = '2026-09-01' WHERE routemate_vehicle_id = ?").run(VID.t2372);
		await S.sweepEldFeedSilence();
		ok("§4.14 retiring the truck resolves its alert", !!alertRow(db, VID.t2372).resolved_at);
		db.prepare("UPDATE trucks SET retired_at = '', status = 'Inactive' WHERE routemate_vehicle_id = ?").run(VID.t2372);
		await S.sweepEldFeedSilence();
		ok("§4.15 an Inactive truck stays resolved", !!alertRow(db, VID.t2372).resolved_at);
		db.close();
	}

	// DELIVERY GATING. An alert that never went out must not look, in this table,
	// exactly like one that did.
	{
		const now = Date.now();
		const db = seedProduction(freshDb(), now);
		const S = loadShipped(db, { mailFails: true, notifyThrows: true });
		await S.sweepEldFeedSilence();
		const row = alertRow(db, VID.t302);
		ok("§4.16 an undelivered alert still records the sighting", !!row);
		eq("§4.17 ⚠️ alerted_at stays NULL when nothing was delivered", row.alerted_at, null);
		// The sighting was an hour ago, for the same reason as §4's first sweep: the
		// retry must not be able to keep first_seen merely by landing in its second.
		db.prepare("UPDATE eld_feed_alerts SET first_seen = datetime(first_seen, '-1 hour') WHERE alert_key = ?").run(`vid:${VID.t302}`);
		const firstSeen = alertRow(db, VID.t302).first_seen;
		ok("§4.17a the sighting really is an hour old, so the retry cannot keep first_seen by timing",
			db.prepare("SELECT (julianday('now') - julianday(?)) * 24 AS h").get(firstSeen).h > 0.99);
		// ... and therefore retries rather than going quiet forever.
		const S2 = loadShipped(db, {});
		await S2.sweepEldFeedSilence();
		ok("§4.18 the next sweep RETRIES the undelivered alert", S2.rec.emails.length > 0);
		ok("§4.19 the retry stamps alerted_at", !!alertRow(db, VID.t302).alerted_at);
		eq("§4.20 first_seen was never lost across the retry", alertRow(db, VID.t302).first_seen, firstSeen);
		db.close();
	}

	// The in-app notification alone counts as delivery — it is the channel that
	// still works with no GMAIL_* configured at all.
	{
		const db = seedProduction(freshDb(), Date.now());
		const S = loadShipped(db, { mailFails: true });
		await S.sweepEldFeedSilence();
		ok("§4.21 a dispatch notification alone counts as delivery", !!alertRow(db, VID.t302).alerted_at);
		db.close();
	}

	// ─────────────────────────────────────────────── §5 flag + health + mutants
	section("§5 flag, health endpoints, and mutants");
	{
		const db = seedProduction(freshDb(), Date.now());
		const S = loadShipped(db, { enabled: false });
		await S.maybeSweepEldFeedSilence();
		eq("§5.1 ELD_STALE_ALERT_ENABLED=false writes no ledger row",
			db.prepare("SELECT COUNT(*) c FROM eld_feed_alerts").get().c, 0);
		eq("§5.2 ELD_STALE_ALERT_ENABLED=false sends no mail", S.rec.emails.length, 0);
		eq("§5.3 ELD_STALE_ALERT_ENABLED=false sends no notification",
			db.prepare("SELECT COUNT(*) c FROM dispatch_notifications").get().c, 0);
		// ...and ON is the default, proven against the same fixture.
		const S2 = loadShipped(db, {});
		await S2.maybeSweepEldFeedSilence();
		ok("§5.4 with the flag ON the same fixture alerts", db.prepare("SELECT COUNT(*) c FROM eld_feed_alerts").get().c > 0);
		db.close();
	}

	{
		// HEALTH REPORT — DB-derived, so it survives a restart. Simulated by
		// throwing the whole closure away and rebuilding it from source against
		// the SAME database, which is exactly what pm2 does.
		const now = Date.now();
		const db = seedProduction(freshDb(), now);
		const S = loadShipped(db);
		await S.sweepEldFeedSilence();
		const before = S.eldFeedHealthReport(now);

		const S2 = loadShipped(db);   // "restart": all in-memory state is gone
		const after = S2.eldFeedHealthReport(now);
		eq("§5.5 ⚠️ the feeds array SURVIVES a restart", JSON.stringify(after.feeds), JSON.stringify(before.feeds));
		eq("§5.6 feed count matches the fleet + orphans", after.feeds.length, 8);
		const f302 = after.feeds.find((f) => f.vehicleId === VID.t302);
		eq("§5.7 the silent feed is still reported as stale after a restart", f302.state, "stale");
		ok("§5.8 its ledger first_seen survived the restart", !!f302.firstSeen);
		ok("§5.9 its alertedAt survived the restart", !!f302.alertedAt);
		ok("§5.10 lastFixAt is an explicit ISO-8601 Z string", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(f302.lastFixAt));
		ok("§5.11 firstSeen is an explicit ISO-8601 Z string", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(f302.firstSeen));
		ok("§5.12 the report echoes no token or key", !/token|secret|api_?key/i.test(JSON.stringify(after)));
		eq("§5.13 thresholds are published so the number is not a mystery", after.thresholds.staleHours, feedLib.DEFAULT_STALE_HOURS);
		eq("§5.14 summary agrees with the feeds array", after.summary.total, after.feeds.length);
		eq("§5.15 four feeds are alerting", after.summary.alerting, 4);
		// Provenance is reported, never branched on — and '' is the COMMON case.
		ok("§5.16 provenance is surfaced per feed", after.feeds.every((f) => typeof f.source === "string"));
		eq("§5.17 ⚠️ a pre-source-column Linxup feed reports source '' and is STILL listed", f302.source, "");
		db.close();
	}

	{
		// ⚠️ MUTANT 1 — fuel_event_alerts' bare `alerted_at` short-circuit. Correct
		// for a point event (a refuel cannot recur), catastrophic here: the feed is
		// silenced forever after its first ping, including after a repair-and-die.
		const db = seedProduction(freshDb(), Date.now());
		const S = loadShipped(db, {}, (s) => s.replace(
			"if (seen && !seen.resolved_at && !alertChannels.owesRow(db, \"eld_feed_alerts\", seen)) return",
			"if (seen && seen.alerted_at) return",
		));
		await S.sweepEldFeedSilence();
		const topUpAt = Date.now();   // one clock read for every row (see flap())
		for (let i = 1; i < 40; i++) {
			db.prepare("INSERT INTO routemate_telemetry (routemate_vehicle_id, latitude, longitude, speed, location_date_ms, dropped_reason, source) VALUES (?,?,?,?,?,?,?)")
				.run(VID.t302, 29.7, -95.4, 20, topUpAt - i * 60 * 1000, "", "linxup");
		}
		await S.sweepEldFeedSilence();                                   // resolves
		db.prepare("DELETE FROM routemate_telemetry WHERE routemate_vehicle_id = ? AND location_date_ms > ?").run(VID.t302, topUpAt - DAY);
		// Past the re-open cooldown, so the SHIPPED code would report here (§4.9–§4.11)
		// and only the mutant's short-circuit can keep it quiet.
		db.prepare("UPDATE eld_feed_alerts SET alerted_at = ? WHERE alert_key = ?").run(new Date(Date.now() - 25 * HOUR).toISOString(), `vid:${VID.t302}`);
		const before = S.rec.emails.length;
		await S.sweepEldFeedSilence();                                   // re-silence
		ok("§5.18 MUTANT (bare alerted_at short-circuit) is CAUGHT — the re-open goes silent",
			S.rec.emails.length === before);
		db.close();
	}

	{
		// ⚠️ MUTANT 2 — stamp alerted_at before the send. A transient Gmail 4xx then
		// suppresses the feed forever, and the table cannot tell the two apart.
		const db = seedProduction(freshDb(), Date.now());
		const S = loadShipped(db, { mailFails: true, notifyThrows: true }, (s) =>
			s.replace("const delivered = emailed || notified;", "const delivered = true;"));
		await S.sweepEldFeedSilence();
		ok("§5.19 MUTANT (stamp before send) is CAUGHT — an undelivered alert looks delivered",
			!!alertRow(db, VID.t302).alerted_at);
		db.close();
	}

	{
		// ⚠️ MUTANT 3 — drop condition (c). The trickle stops being reported and the
		// detector silently becomes "stale only", which is where this started.
		const db = seedProduction(freshDb(), Date.now());
		const S = loadShipped(db, { minFixes: 1 });   // floor of 1 ⇒ (c) can never fire
		await S.sweepEldFeedSilence();
		ok("§5.20 MUTANT (no trickle floor) is CAUGHT — the 1-ping/day feed goes unreported",
			!alertRow(db, VID.trickle));
		db.close();
	}

	{
		// ⚠️ MUTANT 4 — judge retirement with new Date() instead of a string compare,
		// and read '' as "retired long ago". That silences the WHOLE fleet, because
		// every production row has retired_at = ''.
		const inverted = (retiredAt) => String(retiredAt || "").trim() === "" ? true : false;
		ok("§5.21 MUTANT (empty retired_at read as retired) is CAUGHT — it silences every truck",
			inverted("") === true && feedLib.isRetiredOn("", "2026-09-19") === false);
	}

	{
		// ⚠️ MUTANT 5 — count clean rows with COUNT(*) instead of
		// COUNT(DISTINCT location_date_ms). A device re-pushing one timestamp then
		// reads as a healthy feed.
		// ⚠️ THE TIMESTAMP IS HOISTED OUT OF THE LOOP AND THAT IS THE WHOLE POINT.
		// Calling Date.now() inside the loop makes the 50 rows differ by a
		// millisecond or two, which is 50 DISTINCT timestamps — i.e. it quietly
		// builds a HEALTHY feed and the assertion below "fails" against correct
		// code. This test made exactly that mistake on its first run.
		const dupTs = Date.now() - 3 * HOUR;
		const db = seedProduction(freshDb(), Date.now());
		const dup = (target) => {
			for (let i = 0; i < 50; i++) {
				target.prepare("INSERT INTO routemate_telemetry (routemate_vehicle_id, latitude, longitude, speed, location_date_ms, dropped_reason, source) VALUES (?,?,?,?,?,?,?)")
					.run(VID.trickle, 29.7, -95.4, 0, dupTs, "", "");
			}
		};
		dup(db);
		const S = loadShipped(db);
		await S.sweepEldFeedSilence();
		ok("§5.22 50 copies of ONE timestamp is still a trickle (COUNT DISTINCT holds)", !!alertRow(db, VID.trickle));
		const mutant = loadShipped(freshDb(), {}, (s) => s.replace("COUNT(DISTINCT location_date_ms)", "COUNT(*)"));
		seedProduction(mutant.db, Date.now());
		dup(mutant.db);
		await mutant.sweepEldFeedSilence();
		ok("§5.23 MUTANT (COUNT(*) instead of COUNT DISTINCT) is CAUGHT — duplicates read as healthy",
			!alertRow(mutant.db, VID.trickle));
		db.close();
		mutant.db.close();
	}

	{
		// ⚠️ MUTANT 6 — ask routemate_vehicles for a `source` column. CLAUDE.md
		// implies it exists; production says otherwise, and the fixture is built to
		// the production column list so this throws exactly as it would on the box.
		const db = seedProduction(freshDb(), Date.now());
		let threw = "";
		try { db.prepare("SELECT source FROM routemate_vehicles LIMIT 1").get(); }
		catch (e) { threw = e.message; }
		ok("§5.24 MUTANT (routemate_vehicles.source) is CAUGHT — `no such column`", /no such column/.test(threw), threw);
		// ...while the column DOES exist on routemate_telemetry.
		let telOk = false;
		try { db.prepare("SELECT source FROM routemate_telemetry LIMIT 1").get(); telOk = true; } catch { /* noop */ }
		ok("§5.25 routemate_telemetry.source is the real column", telOk);
		db.close();
	}

	{
		// The daily cap is independent of the per-feed dedupe — the backstop that
		// still holds if the key space is ever wrong. sendEmail is SHARED with
		// onboarding, outreach and the invoice batch.
		const db = seedProduction(freshDb(), Date.now());
		const S = loadShipped(db, { maxPerDay: 2 });
		await S.sweepEldFeedSilence();
		const stamped = db.prepare("SELECT COUNT(*) c FROM eld_feed_alerts WHERE alerted_at IS NOT NULL").get().c;
		eq("§5.26 the daily cap bounds delivered alerts", stamped, 2);
		ok("§5.27 capped feeds are still RECORDED, not lost",
			db.prepare("SELECT COUNT(*) c FROM eld_feed_alerts").get().c >= 2);
		db.close();
	}

	// ⚠️ THE FLAPPING FEED. A device hovering at the trickle floor crosses it back
	// and forth: each dip resolves the row, each drop re-opens it. The daily cap
	// counted LEDGER ROWS and a re-open overwrites alerted_at, so one such feed
	// counted once however often it mailed — every other hourly sweep, all day.
	//
	// ⚠️ ONE CLOCK READ PER FLAP, NEVER ONE PER ROW — the §5.22 trap again. The
	// sweep counts COUNT(DISTINCT location_date_ms), so the top-up rows must differ
	// BY CONSTRUCTION. They were stamped `Date.now() - … - i`, one read per row:
	// wherever an insert takes about a millisecond the clock and the `- i` cancel,
	// and on CI the 15 rows collapsed onto one or two timestamps, never cleared the
	// floor, and the feed never flapped — §5.28 passed vacuously while §5.29 and
	// §5.30 failed, and every run on a fast machine passed. `flips` now proves each
	// cycle really crossed the floor both ways, and §5.29a replays the whole block
	// on a simulated slow runner, so that shape fails here on every machine.
	async function flap(S, db, cycles) {
		const topUp = db.prepare("INSERT INTO routemate_telemetry (routemate_vehicle_id, latitude, longitude, speed, location_date_ms, dropped_reason, source) VALUES (?,?,?,?,?,?,?)");
		const base = Date.now() - 2 * HOUR;
		const trickleAlerting = () => S.eldFeedVerdicts(Date.now()).alerts.some((f) => f.vehicleId === VID.trickle);
		let flips = 0;
		for (let c = 0; c < cycles; c++) {
			for (let i = 1; i <= feedLib.DEFAULT_MIN_FIXES_24H + 5; i++) topUp.run(VID.trickle, 29.7, -95.4, 0, base - c * 1000 - i, "", "");
			const cleared = !trickleAlerting();
			await S.sweepEldFeedSilence();   // over the floor: resolves
			db.prepare("DELETE FROM routemate_telemetry WHERE routemate_vehicle_id = ? AND location_date_ms > ?").run(VID.trickle, base - 60 * 1000);
			const dropped = trickleAlerting();
			await S.sweepEldFeedSilence();   // back under: bad again
			if (cleared && dropped) flips++;
		}
		return flips;
	}
	const trickleMails = (S) => S.rec.emails.filter((e) => e.html.includes(VID.trickle)).length;
	async function flappingChecks(mutate, lib) {
		const db = seedProduction(freshDb(), Date.now());
		const S = loadShipped(db, { lib }, mutate);
		await S.sweepEldFeedSilence();                 // the first alert
		let flips = await flap(S, db, 6);              // six dips and drops in one day
		const sameDay = trickleMails(S);
		db.prepare("UPDATE eld_feed_alerts SET alerted_at = ? WHERE alert_key = ?").run(new Date(Date.now() - 25 * HOUR).toISOString(), `vid:${VID.trickle}`);
		flips += await flap(S, db, 1);                 // a day after that alert, still flapping
		const nextDay = trickleMails(S);
		db.close();
		return { sameDay, nextDay, flips };
	}
	// A slow runner, simulated: Date.now() steps exactly 1 ms per call (or jumps to
	// the real clock when that is further ahead) — the CI shape, where each SQLite
	// insert takes about a millisecond. Restored however the block ends.
	async function withSteppedClock(fn) {
		const realNow = Date.now;
		let last = realNow();
		Date.now = () => (last = Math.max(last + 1, realNow()));
		try { return await fn(); } finally { Date.now = realNow; }
	}
	{
		const r = await flappingChecks();
		eq("§5.27a ⚠️ the fixture really flaps — all 7 top-ups clear the floor and all 7 deletes drop back under it", r.flips, 7);
		eq("§5.28 ⚠️ a feed flapping at the trickle floor all day mails ONCE", r.sameDay, 1);
		eq("§5.29 …and once more a day later if it is still flapping", r.nextDay, 2);
		const slow = await withSteppedClock(() => flappingChecks());
		eq("§5.29a the same on a simulated slow runner (Date.now() stepping 1 ms per call — the shape that collapsed the old fixture on CI)",
			JSON.stringify(slow), JSON.stringify({ sameDay: 1, nextDay: 2, flips: 7 }));
		const m = await flappingChecks((s) => s.replace(
			"if (seen && seen.resolved_at && eldFeedHealth.reopenCooldownActive(seen.alerted_at, Date.now(), ELD_STALE_REOPEN_COOLDOWN_MS)) {",
			"if (false) {"));
		ok("§5.30 MUTANT (no re-open cooldown) is CAUGHT — the flapping feed mails on every re-open", m.sameDay > 1 && m.flips === 7, `sameDay=${m.sameDay} flips=${m.flips}`);
	}

	// THE CAP COUNTS SENDS, in a window measured by instant.
	async function capWindowChecks(mutate, lib) {
		const out = {};
		{
			// Three sends in the last day and a cap of three: nothing more goes out.
			const sentAt = Date.now();
			const db = seedProduction(freshDb(), sentAt);
			const recent = [3, 9, 20].map((h) => new Date(sentAt - h * HOUR).toISOString());
			db.prepare("INSERT INTO server_state (key, value) VALUES (?, ?)").run("eld_feed_alert_sends", JSON.stringify(recent));
			const S = loadShipped(db, { maxPerDay: 3, lib }, mutate);
			await S.sweepEldFeedSilence();
			out.capped = S.rec.emails.length;
			db.close();
		}
		{
			// Three sends from BEFORE the 24 h cutoff, on the cutoff's own date: they
			// do not count, so the sweep reports. Compared as text against SQLite's
			// "… …" cutoff, "…T00:00:00.000Z" sorts after it and all three would.
			const db = seedProduction(freshDb(), Date.now());
			const day = new Date(Date.now() - DAY).toISOString().slice(0, 10);
			db.prepare("INSERT INTO server_state (key, value) VALUES (?, ?)").run("eld_feed_alert_sends", JSON.stringify([0, 1, 2].map(() => `${day}T00:00:00.000Z`)));
			const S = loadShipped(db, { maxPerDay: 3, lib }, mutate);
			await S.sweepEldFeedSilence();
			out.stale = S.rec.emails.length;
			out.logged = JSON.parse(db.prepare("SELECT value FROM server_state WHERE key = 'eld_feed_alert_sends'").get().value).length;
			db.close();
		}
		return out;
	}
	{
		const r = await capWindowChecks();
		eq("§5.31 ⚠️ the cap counts SENDS: three in the last day, cap three — nothing more is mailed", r.capped, 0);
		eq("§5.32 sends older than 24 h do not count, even on the cutoff's own date", r.stale, 3);
		eq("§5.33 the send log is pruned to the window when written (3 new, the 3 stale dropped)", r.logged, 3);
		const rows = await capWindowChecks((s) => s.replace(
			"const alertedToday = eldAlertSendsInWindow(Date.now()).length;",
			"const alertedToday = db.prepare(\"SELECT COUNT(*) AS c FROM eld_feed_alerts WHERE alerted_at > datetime('now', '-1 day')\").get().c;"));
		ok("§5.34 MUTANT (cap counts ledger rows) is CAUGHT — three recent sends do not stop a fourth", rows.capped > 0, `capped=${rows.capped}`);
		// The window compared as TEXT against SQLite's cutoff form — the original
		// stretch. Built as a mutated copy of the lib, loaded the way the shipped one is.
		const libSrc = fs.readFileSync(path.join(ROOT, "lib", "eld-feed-health.js"), "utf8");
		const textWindow = libSrc.replace(
			"const t = stampMs(s);\n\t\treturn Number.isFinite(t) && t > from;",
			"return typeof s === \"string\" && s > new Date(from).toISOString().replace(\"T\", \" \").slice(0, 19);");
		if (textWindow === libSrc) throw new Error("mutant anchor not found: sendsInWindow");
		const mod = { exports: {} };
		new Function("module", "exports", "require", textWindow)(mod, mod.exports, require);
		const txt = await capWindowChecks(undefined, mod.exports);
		ok("§5.35 MUTANT (window compared as text) is CAUGHT — stale same-date sends block the alert", txt.stale === 0, `stale=${txt.stale}`);
	}

	// ──────────────────────────────────────── §6 Linxup stored positions
	section("§6 Linxup stored positions — the health route and the Data issues panel");
	await linxupStoredChecks();

	// ---------------------------------------------------------------- report
	console.log(`\n${"─".repeat(60)}`);
	if (failures.length) {
		console.error(`FAIL — ${failures.length} failed, ${passed} passed\n`);
		for (const f of failures) console.error(`  ✗ ${f}`);
		process.exit(1);
	}
	console.log(`PASS — ${passed} assertions, 0 failures`);
}

run().catch((e) => {
	console.error("test run threw:", e && e.stack || e);
	process.exit(1);
});
