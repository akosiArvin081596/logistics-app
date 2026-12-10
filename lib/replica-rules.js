// The rules a local replica of production is held to, in one pure module (no
// fs, no network, no process state): the app reads them at boot in replica mode
// (lib/replica-mode.js), and `npm run replica:pull` ships this file to the
// server, where the settings export applies the same rules to production's .env
// (scripts/replica/remote/settings.js). One copy, so what the export copies and
// what the replica refuses cannot drift apart.
//
// Nothing here prints or returns a setting's value: every function answers with
// names and rules only.
"use strict";

// A setting is a SECRET, and is never copied off the server, when its name
// contains any of these (case-insensitive).
const SECRET_NAME_PARTS = Object.freeze(["KEY", "SECRET", "TOKEN", "PASS", "CREDENTIAL", "PRIVATE", "AUTH", "SMTP", "DSN", "WEBHOOK"]);
const SECRET_NAME_RE = new RegExp(SECRET_NAME_PARTS.join("|"), "i");

// Settings that stay on production although neither their name nor their value
// marks them secret: the payout bank's routing and account numbers printed on
// invoices (INVOICE_BANK_SETTINGS in lib/broker-invoice.js). Never copied, and a
// replica's settings file may not hold them, so a replica's invoice prints "Bank
// details not set". Judged by name before the allowlist, so how the app reads
// them never decides it.
const PRODUCTION_ONLY_SETTINGS = Object.freeze(["INVOICE_BANK_ROUTING", "INVOICE_BANK_ACCOUNT"]);

// The carrier's own account numbers, which the rate-con driver instructions
// withhold (lib/driver-instructions-runtime.js DENY_LIST_SETTING; a runner pins
// this list to it). Only production's .env holds them: never copied, judged by
// name before the allowlist. The current name also carries SECRET, so the
// secret-name rule refuses it first, as every older version of these rules does;
// the retired name (RETIRED_DENY_LIST_SETTING, no longer read) stays listed in
// case production still sets it. The C.H. Robinson connection's carrier code and
// client id (provisional names until CHR's docs) are handled the same way, since
// either may carry the carrier number.
const CARRIER_ACCOUNT_SETTINGS = Object.freeze(["CARRIER_ACCOUNT_NUMBERS_DENY_SECRET", "CARRIER_ACCOUNT_NUMBERS_DENY", "CHR_CARRIER_CODE_SECRET", "CHR_CLIENT_ID"]);

// Settings that name one of production's own targets: the main sheet and the
// archive sheet (#453; replica:start hands a replica the IDs of its own Sheets
// copy), the admin inbox, the app's Gmail account and the label its rate-con
// reconcile reads, the uploads Drive folder, the rate-con Drive folder and the
// account that uploads to it, the broker AP inboxes and the n8n instance and
// workflow (#440, #443), and the server account Chromium runs under while the
// app is root (lib/pdf-browser.js; a replica never runs as root). Only
// production's own .env names them. Never copied, and judged by name before
// the allowlist, so how the app reads them never decides it.
const PRODUCTION_TARGET_SETTINGS = Object.freeze([
	"SPREADSHEET_ID",
	"ARCHIVE_SPREADSHEET_ID",
	"ADMIN_NOTIFY_EMAIL",
	"GMAIL_USER",
	"RATECON_RECONCILE_MAILBOX",
	"GOOGLE_DRIVE_FOLDER_ID",
	"RATECON_DRIVE_FOLDER_ID",
	"RATECON_DRIVE_UPLOADER_EMAIL",
	"BISON_INVOICE_EMAIL",
	"DEFAULT_INVOICE_EMAIL",
	"N8N_BASE_URL",
	"N8N_WORKFLOW_ID",
	"CHROMIUM_RUN_AS",
	"CHR_API_BASE_URL",
	"CHR_TOKEN_URL",
	// The one C.H. Robinson address the day-off note is drafted to: a real person's.
	"TIME_OFF_CHR_DRAFT_TO",
	// Who the automatic invoices' hold and stop emails go to: real people's addresses.
	"AUTO_INVOICE_ALERT_TO",
	// The CHR ETA digest's two addresses (lib/eta-digest-job.js), and its greeting,
	// which names the person at the CHR address.
	"CHR_ETA_DIGEST_TO",
	"CHR_ETA_DIGEST_INTERNAL_TO",
	"CHR_ETA_DIGEST_GREETING",
	// Where a factored invoice tells a broker to pay (lib/triumph-rules.js parseNoaLines()).
	"TRIUMPH_NOA_LINES",
	// Triumph's SFTP drop (lib/triumph-rules.js transportSettings()): its host, the account,
	// the host key's pin and the two folders. The key file's path is an outbound credential,
	// and the host key's type is secret by its name.
	"TRIUMPH_HOST",
	"TRIUMPH_USER",
	"TRIUMPH_HOST_FINGERPRINT",
	"TRIUMPH_SUBMIT_DIR",
	"TRIUMPH_REPORTS_DIR",
]);

// Switches that send: the PDF renderer's launch-failure alert (lib/pdf-browser.js),
// by email and in-app notification, and the CHR ETA digest's mode (shadow or live
// mails the digest; lib/eta-digest-job.js). A replica sends no mail, so it never
// takes one. Never copied, and judged by name before the allowlist.
const PRODUCTION_SEND_SETTINGS = Object.freeze(["CHROMIUM_LAUNCH_ALERT_SEND", "CHR_ETA_DIGEST_MODE"]);

// The two settings that let a Triumph submission go live (lib/triumph-rules.js
// submitMode()). A replica connects to nothing, so it never takes one. Never copied,
// and judged by name before the allowlist.
const PRODUCTION_LIVE_SETTINGS = Object.freeze(["TRIUMPH_SUBMIT_DRY_RUN", "TRIUMPH_LIVE_CONFIRMED_ON"]);

// Settings that describe how a process runs rather than how the business runs.
// replica:start sets each of them itself, so production's values are never
// copied: NODE_ENV=production in particular is a reason for the replica to
// refuse to start.
const RUNTIME_KEYS = Object.freeze([
	"NODE_ENV", "PORT", "BIND_HOST", "DATABASE_PATH", "NODE_OPTIONS",
	"LOCAL_REPLICA", "LOGISX_REPLICA_TASK", "LOGISX_REPLICA_SETTINGS", "LOGISX_REPLICA_DATA_DIR",
	"LOGISX_REPLICA_GUARD_LOG", "LOGISX_REPLICA_LAUNCHER",
]);

// Set by replica:start, and by nothing else: a replica refuses to start without
// it, so it is only ever started the way that sets its environment (no proxy, no
// credential, none of the shell's variables).
const LAUNCHER_ENV = "LOGISX_REPLICA_LAUNCHER";
const LAUNCHER_VALUE = "replica:start";

// Every credential the app (server.js and lib/) or its Google client reads to
// reach a service outside this machine, or that a service uses to reach it.
// A replica refuses to start while any of them is set to anything. Each name
// also matches SECRET_NAME_RE today; the list exists so the refusal still names
// them if that rule ever changes. scripts/test-replica-mode.js fails when
// server.js or lib/ reads a secret-named variable this list does not name
// (SESSION_SECRET aside).
const OUTBOUND_CREDENTIALS = Object.freeze([
	"GMAIL_APP_PASSWORD",
	"GEMINI_API_KEY",
	"GOOGLE_MAPS_API_KEY",
	"GOOGLE_MAPS_BROWSER_KEY",
	"GOOGLE_APPLICATION_CREDENTIALS",
	"ROUTEMATE_API_KEY",
	"SCANKIT_API_KEY",
	"LINXUP_WEBHOOK_TOKEN",
	"N8N_EXTRACT_SECRET",
	"N8N_WEBHOOK_SECRET",
	"N8N_INVOICE_WEBHOOK_URL",
	"SETUP_RECOVERY_TOKEN",
	"ORS_API_KEY",
	// C.H. Robinson's API client; the id is listed although its name is not
	// secret-shaped, since CHR's docs may show it carries the carrier number.
	"CHR_CLIENT_ID",
	"CHR_CLIENT_SECRET",
	"CHR_CARRIER_CODE_SECRET",
	"CHR_TOKEN_URL",
	// The private key Triumph's SFTP signs the app in with (lib/triumph-transfer.js).
	"TRIUMPH_KEY_FILE",
]);

// Signs the replica's own session cookies; it reaches nothing. replica:start
// hands the server a fresh random one on every start, in its environment only
// (never written to disk), so it is the one secret-named variable a replica
// accepts.
const SESSION_SECRET_NAME = "SESSION_SECRET";

// A value that is a URL carrying credentials: userinfo (scheme://user:pass@host
// or scheme://token@host), a query parameter whose name says it is one, or a
// path segment that reads like a token (webhook URLs carry theirs in the path).
const URL_USERINFO_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/?#\s]*@/i;
const URL_CREDENTIAL_PARAM_RE = /[?&](?:[a-z0-9_.-]*(?:key|secret|token|pass|password|pwd|auth|signature|sig|credential|code)[a-z0-9_.-]*)=/i;

function isSecretName(name) {
	return SECRET_NAME_RE.test(String(name || ""));
}

// A long run of key characters with letters and digits mixed: how API keys,
// tokens and secrets look, and how words, flags, numbers and names do not.
function looksLikeToken(s) {
	const v = String(s == null ? "" : s);
	if (v.length < 20 || !/^[A-Za-z0-9_\-+=.~]+$/.test(v)) return false;
	if (!/[0-9]/.test(v) || !/[A-Za-z]/.test(v)) return false;
	return (/[a-z]/.test(v) && /[A-Z]/.test(v)) || /^[0-9a-f]{32,}$/i.test(v) || v.length >= 32;
}

function isCredentialUrl(value) {
	const v = String(value == null ? "" : value).trim();
	if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return false;
	if (URL_USERINFO_RE.test(v) || URL_CREDENTIAL_PARAM_RE.test(v)) return true;
	const pathPart = v.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "").split(/[?#]/)[0];
	return pathPart.split("/").some((seg) => looksLikeToken(decodeURIComponentSafe(seg)));
}

function decodeURIComponentSafe(s) {
	try { return decodeURIComponent(s); } catch { return s; }
}

// A value that is itself a key: one token, no spaces, no path. An identifier
// setting (a name ending in _ID or _IDS, such as a spreadsheet or folder ID)
// looks the same and is not a credential, so it is not judged by its shape.
function isBareKeyValue(name, value) {
	if (/_IDS?$/i.test(String(name || ""))) return false;
	return looksLikeToken(String(value == null ? "" : value).trim());
}

// What the settings export does with one production setting: { copy, rule }.
// `rule` names why a setting is skipped and is safe to print (it never quotes
// the value). With `readByApp` (the names server.js and lib/ read), anything
// else is skipped too: a setting the app never reads cannot change what a
// replica does, and an unknown name is not copied on the strength of its name.
function classifySetting(name, value, { readByApp } = {}) {
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(name || ""))) return { copy: false, rule: "not a plain variable name" };
	if (isSecretName(name)) {
		const part = SECRET_NAME_PARTS.find((p) => new RegExp(p, "i").test(name));
		return { copy: false, rule: `secret: name contains ${part}` };
	}
	if (PRODUCTION_ONLY_SETTINGS.includes(name)) return { copy: false, rule: "production only: payout bank details" };
	if (CARRIER_ACCOUNT_SETTINGS.includes(name)) return { copy: false, rule: "production only: carrier account numbers" };
	if (PRODUCTION_TARGET_SETTINGS.includes(name)) return { copy: false, rule: "production only: names a production target" };
	if (PRODUCTION_SEND_SETTINGS.includes(name)) return { copy: false, rule: "production only: switches on an alert that sends" };
	if (PRODUCTION_LIVE_SETTINGS.includes(name)) return { copy: false, rule: "production only: lets invoices go to an outside party" };
	if (RUNTIME_KEYS.includes(name)) return { copy: false, rule: "runtime: set by replica:start" };
	if (readByApp && !readByApp.has(name)) return { copy: false, rule: "not read by the app" };
	if (isCredentialUrl(value)) return { copy: false, rule: "secret: value is a URL carrying credentials" };
	if (isBareKeyValue(name, value)) return { copy: false, rule: "secret: value looks like a key" };
	if (/[\r\n]/.test(String(value == null ? "" : value))) return { copy: false, rule: "multi-line value" };
	return { copy: true, rule: "business setting" };
}

// The settings names an app's code reads, from its sources. lib/ helpers take
// the environment as a parameter (the routes pass process.env), so a name is
// read when the code:
//   - reads it off an environment: process.env.NAME, or env.NAME, env?.NAME,
//     env["NAME"] on the env a helper is handed (lib/ledger-day-once.js);
//   - names a flag or its first month in quotes ("X_ENABLED", "X_FROM"): how a
//     helper that reads env[flag.from] or env[FLAG] holds the name
//     (lib/load-pay-days.js);
//   - names the variable in a settings table (env: "NAME"), read as env[s.env]
//     (lib/investor-payout-basis.js);
//   - reads a name on READ_OFF_ALIAS as a property of any object (NAME after a
//     dot), which is how a helper reads it off its own alias of the env.
const ENV_READ_RE = /\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)|\benv\??\.([A-Z][A-Z0-9_]*)\b|\benv(?:\?\.)?\[\s*(["'`])([A-Za-z_][A-Za-z0-9_]*)\3\s*\]/g;
const QUOTED_FLAG_RE = /(["'`])([A-Z][A-Z0-9_]*_(?:ENABLED|FROM))\1/g;
const SETTINGS_TABLE_RE = /\benv\s*:\s*(["'`])([A-Z][A-Z0-9_]*)\1/g;
// Reviewed names a helper reads off its own alias of the env, unseen by the patterns above
// (lib/app-time.js: `const e = env || {}; e.APP_TIMEZONE_FROM`). Only listed names count, and
// classifySetting() still judges each by its secret and production rules first.
const READ_OFF_ALIAS = Object.freeze(["APP_TIMEZONE_FROM"]);
const READ_OFF_ALIAS_RES = READ_OFF_ALIAS.map((name) => [name, new RegExp(`\\.${name}\\b`)]);
function namesReadBy(sources) {
	const names = new Set();
	for (const src of sources) {
		const s = String(src);
		for (const m of s.matchAll(ENV_READ_RE)) names.add(m[1] || m[2] || m[4]);
		for (const m of s.matchAll(QUOTED_FLAG_RE)) names.add(m[2]);
		for (const m of s.matchAll(SETTINGS_TABLE_RE)) names.add(m[2]);
		for (const [name, re] of READ_OFF_ALIAS_RES) if (re.test(s)) names.add(name);
	}
	return names;
}

// The names of the outbound credentials an environment sets, for the boot
// refusal. Every variable is judged by its name (OUTBOUND_CREDENTIALS, then the
// secret-name rule) and by its value (a URL carrying credentials). Empty values
// count as unset.
function outboundCredentialsSet(env) {
	const hits = [];
	for (const [name, raw] of Object.entries(env || {})) {
		const value = raw == null ? "" : String(raw);
		if (!value.trim() || name === SESSION_SECRET_NAME) continue;
		if (OUTBOUND_CREDENTIALS.includes(name) || isSecretName(name)) hits.push(name);
		else if (isCredentialUrl(value)) hits.push(`${name} (a URL carrying credentials)`);
	}
	return hits.sort();
}

// Proxy settings an HTTP client may follow (any case), and Node's switch that
// makes its own fetch and http follow them. A replica runs with none.
const PROXY_ENV_NAMES = Object.freeze(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]);
function proxySettingsSet(env) {
	return Object.entries(env || {})
		.filter(([name, v]) => String(v == null ? "" : v).trim() !== ""
			&& (PROXY_ENV_NAMES.includes(name.toUpperCase()) || name === "NODE_USE_ENV_PROXY"))
		.map(([name]) => name)
		.sort();
}

// The snapshot folder on the server: one level under /root/logisx-replica-tmp,
// named by a stamp of this shape (e.g. 20261008T0700Z-3fa1c2d9). The
// production-write guard allows the snapshot's VACUUM INTO only into a folder
// of this shape.
const REMOTE_TMP_PARENT = "/root/logisx-replica-tmp";
const STAMP_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
function isValidStamp(stamp) {
	return typeof stamp === "string" && stamp.length <= 64 && STAMP_RE.test(stamp);
}

// A task (working copy) name: lower-case words, digits and dashes.
const TASK_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
function isValidTask(task) {
	return typeof task === "string" && TASK_RE.test(task);
}

// replica:start --enable <NAME>: the flags one replica task's server may get set
// to "true" (in its environment only, never in the settings file). An allowlist,
// so a flag added to the app later is refused until someone has checked it:
// each name here is off by default where the app reads it, and what it switches
// on is a business rule computed on the task's working copy (its database, its
// Sheets copy, its files), with nothing that leaves this machine.
const ENABLE_ALLOWED = Object.freeze([
	// The ranking for drivers, dormant in production: read only, from the task's own copy. It sends nothing.
	"DRIVER_PERFORMANCE_BOARD_ENABLED",
	// Driving hours on a driver's past weeks: read only, from the task's own daily ELD activity rows (a
	// replica starts no rollup, so they are the copy's). It writes nothing and sends nothing.
	"DRIVER_PERFORMANCE_HOURS_ENABLED",
	// The weekly performance page on a driver's weekly invoice: generate keeps his own week's words in the
	// task's own render_data and draws them into the task's own invoice PDF. It sends nothing.
	"INVOICE_PERFORMANCE_COPY_ENABLED",
	"PAYOUT_RULES_V2_ENABLED",
	"INVESTOR_LEASE_PAYOUTS_ENABLED",
	"PRE_DISPATCH_PAY_DAY_RULE_ENABLED",
	"LEDGER_DAY_ONCE_ENABLED",
	"TRIP_WORK_DAYS_ENABLED",
	// A truck with no in-service date starts on its business creation day
	// (lib/investor-payout-basis.js truckCreatedDay()): its fixed costs and lease days,
	// computed on the task's own database. It sends nothing.
	"TRUCK_CHARGE_APP_DAY_ENABLED",
	// The daily-rate rule (lib/driver-rate-only.js): prices driver days on the
	// task's own database and sheet copy; its start and close records are written
	// to that copy only.
	"DRIVER_RATE_ONLY_ENABLED",
	"PERSONAL_EXPENSE_DEDUCTIONS_ENABLED",
	// The Financials overview: figures read from the task's own books and shown or
	// exported on this machine. It writes nothing and sends nothing.
	"FINANCIALS_OVERVIEW_ENABLED",
	// The before-payroll check: read from the task's own books, invoices and Personal
	// lines and shown on this machine. It writes nothing and sends nothing.
	"PAYROLL_CHECK_ENABLED",
	// ELD device links on the business clock: the truck a re-point day's miles
	// show under, read from the task's own database. The miles rollups that write
	// are scheduled jobs, which a replica never starts. It sends nothing.
	"ELD_APP_DAY_ENABLED",
	// ELD links counted from their instant forward (lib/eld-link-forward.js): pay, IFTA and fuel read each day's device
	// from the task's own device history, and a link passes the narrowed stop, all on the task's own database; it records
	// its FROM there. It needs ELD_LINK_FORWARD_ONLY_FROM (an instant, which --from-month does not set) and starts no
	// scheduled job, which a replica never runs. It sends nothing.
	"ELD_LINK_FORWARD_ONLY_ENABLED",
	// Move device (POST /api/trucks/:truckId/move-eld): does nothing without ELD_LINK_FORWARD_ONLY_ENABLED and its FROM;
	// it reads the task's own Job Tracking copy and writes the task's own trucks, device history and audit rows only.
	// It sends nothing.
	"ELD_MOVE_DEVICE_ENABLED",
	// The legacy expense backfill's assignment window on the business clock: at boot
	// it stamps a truck and owner on unattributed receipts in the task's own
	// database, open months only. It sends nothing.
	"EXPENSE_BACKFILL_APP_DAY_ENABLED",
	// Truck-assignment starts on the business clock in the month-end guards'
	// driver floor, judged on the task's own database. A guard only refuses a
	// write; it sends nothing.
	"APP_DAY_STAMPS_ENABLED",
	// Lets a closed-month invoice be marked Paid on the task's own database; the
	// driver status email a payment sends is the same with the flag off.
	"MARK_PAID_CLOSED_MONTH_ENABLED",
	// Refuses invoice writes in a week touching a closed month, judged on the task's
	// own database, and records each refusal there. It sends nothing; its batch half
	// runs only with INVOICE_AUTOGEN_ENABLED, which --enable refuses.
	"INVOICE_CLOSED_MONTH_GUARD_ENABLED",
	// The row saves refuse a status changed to cancelled, judged on the task's own Job
	// Tracking copy, and record each refusal in its own database. It sends nothing.
	"ROW_EDITOR_CANCEL_GUARD_ENABLED",
	// Restoring a deleted load (lib/deleted-load-restore.js): on a copy it writes only that copy's deleted_loads
	// and audit rows and its in-app notices, to the task's own sockets. Nothing goes out.
	"DELETED_LOAD_RESTORE_ENABLED",
	"PERIOD_FINALIZE_ENABLED",
	"MAINTENANCE_NOTICE_ENABLED",
	// Driver availability (R11): time-off rows in the task's own database, the
	// ELD silence sweep's verdicts and the assign routes' warning. It sends
	// nothing itself; the sweep's mail is ELD_STALE_ALERT_ENABLED's.
	"DRIVER_AVAILABILITY_ENABLED",
	// The driver's own time-off screen (R11 follow-up): his rows from the task's
	// own database on the driver app's payload, read-only. It sends nothing, and
	// works only while DRIVER_AVAILABILITY_ENABLED is on too.
	"DRIVER_TIME_OFF_SCREEN_ENABLED",
	// The time-off loads warning (R11b): reads the task's own Job Tracking copy,
	// read only, and writes "Save anyway" confirmations and their audit rows to the
	// task's own database. It sends nothing, and works only while
	// DRIVER_AVAILABILITY_ENABLED is on too.
	"DRIVER_AVAILABILITY_LOADS_WARNING_ENABLED",
	// Drivers' time-off requests and staff decisions: rows, audit lines and in-app
	// notices in the task's own database, live events to the task's own sockets.
	// It sends nothing (no email, text or Gmail), and works only while
	// DRIVER_TIME_OFF_SCREEN_ENABLED and DRIVER_AVAILABILITY_ENABLED are on too.
	"DRIVER_TIME_OFF_REQUESTS_ENABLED",
	// Driver emergency contacts: rows and their audit lines in the task's own
	// database, read and written by its own routes. It also holds a driver at the
	// onboarding signing step until two are on file; that step's emails, sent with
	// the flag on or off, go through sendEmail(), which a replica refuses.
	"EMERGENCY_CONTACTS_ENABLED",
	// Request a fresh signature (lib/onboarding-resign.js): the request, its audit row and
	// the driver's in-app notice in the task's own database; the archived original and the
	// fresh PDF, rendered on this machine, in its own data folder. It sends nothing.
	"ONBOARDING_RESIGN_ENABLED",
	// Advance lines on broker invoices (B20): lines in the task's own database,
	// printed on the invoice the editor renders. It sends nothing; a replica's
	// invoice draft reaches no mailbox or webhook with the flag on or off.
	"BROKER_INVOICE_LINES_ENABLED",
	// Voice notes in Messages: the recording is checked and stored in the task's
	// own data folder (storage/voice-notes) and its row in the task's own
	// database. Nothing leaves the machine: no transcription, no outside service.
	"MESSAGE_VOICE_NOTES_ENABLED",
	// "Needs Confirmation" pickups: the dashboard's pickup codes and "Mark pickup
	// confirmed", read from and written to the task's own database and Sheets copy
	// (display only, no pay). It sends nothing; the readings come only from the
	// task's own rate-con extracts (n8n's calls never reach a replica).
	"RATECON_PICKUP_CONFIRMATION_REVIEW_ENABLED",
	// The arrival recorder (lib/arrival-recorder.js): who set each status, and for
	// "At Shipper" the truck's position and the shipper's zone, read from and written
	// to the task's own database only. It sends nothing and adds no outside call.
	"ARRIVAL_PICKUP_RECORDER_ENABLED",
	// The receipt status recorder (lib/receipt-status-recorder.js): who set a
	// receipt's status, written to the task's own database by its own status routes
	// and Personal marks. It sends nothing and adds no outside call.
	"RECEIPT_STATUS_RECORDER_ENABLED",
	// The driver stepper's GPS phases (lib/gps-phases.js): `_gpsPhases` on the driver
	// app's payload, read from the task's own database only (mapped points, trucks,
	// fixes). It writes nothing, sends nothing and adds no outside call.
	"DRIVER_STEPPER_GPS_PHASES_ENABLED",
	// PDF receipt pages on the weekly invoice (R3 v2): the task's own receipt
	// files are copied by the local child process into the invoice rendered on
	// this machine, cached in the task's own data folder. It sends nothing, and
	// works only while PERSONAL_EXPENSE_DEDUCTIONS_ENABLED is on too.
	"RECEIPT_PDF_PAGES_ENABLED",
	// The policy renderer's field wrap (lib/policy-renderer.js): long values print wrapped, and a required
	// one that still doesn't fit is refused, in documents rendered on this machine. It sends nothing.
	"POLICY_FIELD_WRAP_ENABLED",
	// Personal lines take their receipt's week (R3): where a line goes is decided
	// on the task's own database and drawn on invoices rendered on this machine.
	// It sends nothing; its sweep is a scheduled job, which a replica never starts.
	"PERSONAL_RECEIPT_WEEK_ENABLED",
	// Correction lines on the next invoice (the approved-invoice lock): lines in the
	// task's own database, drawn on invoices rendered on this machine, priced from
	// its own books and Sheets copy. It sends nothing; their sweep is a scheduled
	// job, which a replica never starts.
	"APPROVED_INVOICE_LOCK_ENABLED",
	// Owner-operators (lib/owner-operator.js): rows in the task's own database and its own
	// PDFs. Nothing is sent: acceptance mail goes through sendEmail(), which a replica
	// refuses, and the batch and final-settlement jobs never start in a replica.
	"OWNER_OPERATOR_ONBOARDING_ENABLED",
	"OWNER_OPERATOR_LOAD_PAY_ENABLED",
	"OWNER_OPERATOR_SETTLEMENTS_ENABLED",
	"OWNER_OPERATOR_ESCROW_ENABLED",
	// A Dispatcher's opaque reference for a load whose Load ID is withheld (the
	// Dispatcher Load ID plan, PR 2): made by the task's own server from its own
	// Job Tracking copy and read back there. It sends nothing and changes no stored
	// value.
	"WITHHELD_LOAD_REFS_ENABLED",
	// Driver fuel gallons (R14): a driverFuel block on the two fuel answers, worked out
	// from figures they already read from the task's own database and Job Tracking copy.
	// Read only: it writes nothing, sends nothing and adds no outside call.
	"DRIVER_FUEL_GALLONS_ENABLED",
	// Weekly KPI figures (R16): a recompute stores them in the task's own
	// kpi_series_weekly table from its own data; the nightly run and the Monday
	// email are scheduled jobs a replica never starts, so nothing is sent.
	"KPI_WEEKLY_ENABLED",
	// Sign-in rows (lib/sign-in.js): `login`, `logout` and `login_refused` audit
	// rows and a staff account's IP and browser, written to the task's own
	// database only. It sends nothing; the 90-day purge of those records is a
	// scheduled job, which a replica does not start, and runs whatever the flag.
	"SIGN_IN_AUDIT_ENABLED",
	// Named logins (lib/sign-in.js): sign-in takes a username first and an email
	// only when one account has it, and Add User applies the password rules, all
	// judged on the task's own database. It sends nothing.
	"NAMED_LOGINS_ENABLED",
	// The KPI Viewer role (lib/users-role-migration.js): the start-up check reads the task's own users
	// table. It writes nothing and sends nothing.
	"KPI_VIEWER_ENABLED",
	// Account disable (lib/account-disable.js): the switch writes the task's own database and
	// ends sessions there; its admin notice goes through sendEmail(), which a replica refuses.
	"ACCOUNT_DISABLE_ENABLED",
	// Chromium's controls (lib/pdf-browser.js) on the task's own renders: a fixed
	// environment (the account switch needs root, which a replica never is), the
	// request allowlist, and Chromium's own sandbox. Each only narrows what the
	// local Chromium may do; nothing is sent. Their alert's send setting is
	// production-only (PRODUCTION_SEND_SETTINGS).
	"CHROMIUM_UNPRIVILEGED_ENABLED",
	"CHROMIUM_REQUEST_ALLOWLIST_ENABLED",
	"CHROMIUM_SANDBOX_ENABLED",
	// POD and BOL photos shaped at upload (lib/pod-upload-shape.js): the page budget runs in a local
	// child process and the Letter page is written by the task's own server into its own uploads
	// folder and database. It sends nothing and adds no outside call.
	"POD_UPLOAD_NORMALIZE_ENABLED",
	// The CHR ETA digest's Super Admin preview (lib/eta-digest-job.js), read only in a replica:
	// it builds the digest from the task's own Job Tracking copy and database. The replica
	// starts no tick, holds no mailbox and gets no route (every ETA reads "Update to follow"),
	// so nothing is sent.
	"CHR_ETA_DIGEST_PREVIEW_ENABLED",
	// The upload card sends POD and BOL pictures through the scan as well: the task's own
	// POST /api/documents/scan, which answers 503 in every replica (SCANKIT_ENABLED is off there
	// whatever it says), so each such page is attached as the photo it was, its source "fallback".
	// Nothing reaches ScanKit.
	"POD_UPLOAD_SCAN_ALL_ENABLED",
]);

// Every other _ENABLED flag the app reads, with why --enable refuses it. The
// network guard would stop the outbound ones anyway; refusing them up front
// keeps a replica task from even trying, and keeps the guard log empty.
const KILL_SWITCH = "a kill switch, on unless set to false: \"true\" is already its value, so --enable could only override production's own choice";
const ENABLE_REFUSED = Object.freeze({
	ROUTEMATE_ENABLED: "the Routemate ELD feed: reaches an outside service (and server.js keeps it off in a replica)",
	LINXUP_ENABLED: "the Linxup ELD feed: reaches an outside service (and server.js keeps it off in a replica)",
	ELD_ACTIVITY_DAILY_ENABLED: `the daily ELD activity rollup is a scheduled job, and a replica starts no scheduled jobs; ${KILL_SWITCH}`,
	SCANKIT_ENABLED: "ScanKit receipt OCR: reaches an outside service (and server.js keeps it off in a replica)",
	RATECON_RECONCILE_ENABLED: "the rate-con reconcile reads the Gmail inbox",
	RATECON_STALL_WATCHDOG_ENABLED: `the rate-con stall watchdog reads the Gmail inbox on a timer, and a replica holds no mailbox and starts no scheduled jobs; ${KILL_SWITCH}`,
	DRIVER_TIME_OFF_CHR_DRAFT_ENABLED: "writes Gmail drafts naming a driver, to C.H. Robinson's contact; its checks are the runners' made-up data, and a replica holds neither the mailbox nor the address",
	RATECON_INDEX_APPLY_ENABLED: "the rate-con index downloads PDFs from Google Drive",
	FUEL_GALLONS_RECOVERY_ENABLED: "gallons recovery sends receipts to Gemini OCR, a metered outside API",
	KPI_DEADHEAD_ROUTES_ENABLED: "deadhead miles call the paid Google Routes API",
	RATECON_DRIVER_INSTRUCTIONS_ENABLED: "the rate-con driver instructions read rate cons with Gemini, a metered outside API, and need the carrier account deny list, which a replica never holds",
	DRIVER_LOAD_INSTRUCTIONS_SCREEN_ENABLED: "the driver's instructions screen works only while RATECON_DRIVER_INSTRUCTIONS_ENABLED is on, which --enable refuses",
	DRIVER_INSTRUCTIONS_REFERENCE_RETRY_ENABLED: "the driver instructions' reference re-read is one more Gemini call, a metered outside API, and works only while RATECON_DRIVER_INSTRUCTIONS_ENABLED is on, which --enable refuses",
	CANCELLED_LOADS_PAGE_ENABLED: "the Cancelled loads list shows real cancels, accounts and reasons; it is checked on the e2e server's made-up data, not on a replica",
	DRIVER_TRAINING_VIDEOS_ENABLED: "driver training videos: the driver page loads a YouTube player in the viewer's browser; nothing to check on real data",
	// Passenger authorizations (lib/passenger-authorization.js) hold a rider's name, a minor's included, and
	// drawn signatures; they are checked on made-up data, not on a replica. The name holds PASS and AUTH, so
	// the secret-name rule refuses it first (and the settings export never copies it): this is that refusal.
	PASSENGER_AUTHORIZATION_ENABLED: "secret: name contains PASS",
	INVOICE_AUTOGEN_ENABLED: "the weekly invoice batch is a scheduled job that submits invoices, and a replica starts no scheduled jobs",
	FUEL_EVENTS_ENABLED: "the fuel-event sweep is a scheduled job that sends alerts, and a replica starts no scheduled jobs",
	CHAT_ORPHAN_SWEEP_ENABLED: "the chat-attachment sweep is a scheduled job that deletes files, and a replica starts no scheduled jobs",
	AUTO_INVOICE_SHADOW_RENDERS_ENABLED: "the render shadow reads Drive and calls Gemini, and a replica starts no scheduled jobs",
	AUTO_INVOICE_DRAFTS_ENABLED: "automatic invoice drafts are a scheduled job that reads Drive, calls Gemini and writes Gmail drafts, and a replica starts no scheduled jobs",
	AUTO_INVOICE_SEND_ENABLED: "automatic invoice sending emails brokers by SMTP from a scheduled job, and a replica starts no scheduled jobs (server.js also keeps it off in a replica)",
	AUTO_INVOICE_ADVANCE_LINES_ENABLED: "advance lines on automatic invoices change what the automatic job bills brokers, and a replica starts no job (startsJob()); its checks are the runners' made-up data",
	AUTO_INVOICE_OFFICE_DELIVERED_ENABLED: "an office user's Delivered makes the invoice at once, reading Drive and Gemini and sending to brokers, and a replica starts no job (startsJob()); its checks are the runners' made-up data",
	INVOICE_STATUS_ENABLED: `the invoice status reads only the task's own database; ${KILL_SWITCH}`,
	// The mailbox pass (lib/invoice-evidence.js) reads the company mailbox on a timer, and server.js keeps it
	// off in a replica. The name holds PASS, so the secret-name rule refuses it first (and the settings export
	// never copies it): this is that refusal.
	INVOICE_MAILBOX_PASS_ENABLED: "secret: name contains PASS",
	TRIUMPH_FACTORING_ENABLED: "marking loads factored decides which party is paid; it is off in every replica (lib/factoring-routes.js), and its checks are the runners' made-up data",
	TRIUMPH_SUBMIT_ENABLED: "submitting sends invoices to Triumph, an outside party; the submit mode reads off in every replica (lib/triumph-rules.js submitMode()), and its checks are the runners' made-up data",
	TRIUMPH_PROCESS_BUTTON_ENABLED: "Process with Triumph marks a load factored and hands its invoice to Triumph, an outside party; it reads off in every replica (lib/triumph-rules.js processButtonEnabled()), and its checks are the runners' made-up data",
	TRIUMPH_STOP_RECORD_ENABLED: "recording a stop writes audit rows, notices and a column from a submit job a replica never runs; its checks are the runners' made-up data",
	TRIUMPH_ADVANCE_LINES_ENABLED: "advance lines on factored invoices change what Triumph is asked to fund, through a submit job a replica never runs; its checks are the runners' made-up data",
	TRIUMPH_BATCH_DEDUPE_ENABLED: "sending each identical BOL or POD once changes what goes to Triumph, an outside party, through a submit job a replica never runs; its checks are the runners' made-up data",
	TRIUMPH_BATCH_IMAGE_RECOMPRESS_ENABLED: "re-compressing a batch's POD and BOL photos changes what goes to Triumph, an outside party, through a submit job a replica never runs; its checks are the runners' made-up data",
	DRIVER_TIME_OFF_ELD_CHECK_ENABLED: "the time-off ELD check is a scheduled job, and a replica starts no scheduled jobs; its replica check is the read-only scripts/time-off-eld-check-report.js",
	ARRIVAL_PICKUP_DATE_ENABLED: "the arrival pickup date does nothing without ARRIVAL_PICKUP_DATE_FROM, a calendar date --from-month can't set; its replica check is a read-only report",
	RECEIPT_AUTO_APPROVE_ENABLED: "receipts auto-approve is a scheduled job that sends receipts to Gemini, a metered outside API, and a replica starts no scheduled jobs; its replica check is the read-only scripts/receipt-auto-approve-report.js --free-rules",
	AUTO_INVOICE_DRIVER_TRIGGER_ENABLED: `a driver's Delivered makes the invoice at once, reading Drive and Gemini and sending to brokers, and a replica starts no job (startsJob()); ${KILL_SWITCH}`,
	AUTO_INVOICE_KNOWN_ADDRESS_ENABLED: `the check on who an automatic invoice may go to lives in a job a replica doesn't start (startsJob()); ${KILL_SWITCH}`,
	KPI_DIGEST_ENABLED: `the KPI digest sends email; ${KILL_SWITCH}`,
	INTEGRITY_CHECK_ENABLED: `the daily integrity check sends its findings by email; ${KILL_SWITCH}`,
	ELD_STALE_ALERT_ENABLED: `the ELD-silence alert sends email; ${KILL_SWITCH}`,
	EXPENSE_DUPLICATE_ALERT_ENABLED: `the duplicate-receipt alert sends email; ${KILL_SWITCH}`,
	FUEL_LOW_ALERT_ENABLED: `the low-fuel alert sends email; ${KILL_SWITCH}`,
	INVOICE_UNDATED_ALERT_ENABLED: `the undated-load alert sends email; ${KILL_SWITCH}`,
	RATECON_EXTRACT_ALERT_ENABLED: `the unusable rate-con alert sends email; ${KILL_SWITCH}`,
	RATECON_REISSUE_HOLD_ENABLED: `the re-issued rate-con hold alerts by email; ${KILL_SWITCH}`,
	RATECON_PERSON_EDIT_HOLD_ENABLED: "the person-edit hold alerts by email like the re-issued rate-con hold, and it runs only on n8n's keep-stored-values calls, which never reach a replica",
	RATECON_DVIR_KEEP_ENABLED: "the DVIR keep decides the Payment n8n writes and alerts by email like the re-issued rate-con hold; it runs only on n8n's keep-stored-values calls, which never reach a replica, and server.js reads it off in every replica",
	RATECON_ADVANCE_READ_ENABLED: "the advance read adds an advance line to a C.H. Robinson load's broker invoice, which changes what the automatic invoice bills; it runs only on n8n's keep-stored-values calls, which never reach a replica, and server.js reads it off in every replica; its checks are the runners' made-up data",
	KPI_SNAPSHOT_ENABLED: `the nightly KPI snapshot is a scheduled job; ${KILL_SWITCH}`,
	PII_MASK_ENABLED: KILL_SWITCH,
	BROKER_CONTACT_VALUE_REDACTION_ENABLED: KILL_SWITCH,
	LOAD_HAUL_ELD_ENABLED: KILL_SWITCH,
	// Read only: a replica answers these routes from its own database and Job Tracking copy.
	DRIVER_PERFORMANCE_ENABLED: KILL_SWITCH,
	// Its routes touch only the task's own database, and a replica's driver session signs in like any other.
	DRIVER_RELEASE_NOTICES_ENABLED: KILL_SWITCH,
	// The customer tracking link answers on the task's own loopback address, from its own database and Job
	// Tracking copy, with no Routes call in a replica. It sends nothing.
	CUSTOMER_TRACK_LINK_ENABLED: KILL_SWITCH,
	CHR_UPDATES_ENABLED: "the C.H. Robinson recorder is a scheduled job, a replica starts no scheduled jobs, and server.js keeps it off in a replica; its replica check is the read-only scripts/chr-dry-run-report.js",
	CHR_SEND_ENABLED: "sends updates to C.H. Robinson, an outside API (and server.js keeps it off in a replica)",
	CHR_LIVE_ALL_ENABLED: "lets every C.H. Robinson load go Live, sending to an outside API (and server.js keeps it off in a replica)",
	CHR_LOCATION_ENABLED: "shares truck positions with C.H. Robinson, an outside API (and server.js keeps it off in a replica)",
});

// The allowed flags that do nothing without their first month (YYYY-MM), and
// the setting that holds it (lib/ledger-day-once.js, lib/load-pay-days.js,
// lib/trip-work-days.js, lib/driver-rate-only.js, lib/investor-payout-basis.js).
// replica:start --from-month sets it for the task;
// without one these flags are refused, so the banner never says "enabled" for a
// rule that stays off.
const ENABLE_FROM = Object.freeze({
	LEDGER_DAY_ONCE_ENABLED: "LEDGER_DAY_ONCE_FROM",
	PRE_DISPATCH_PAY_DAY_RULE_ENABLED: "PRE_DISPATCH_PAY_DAY_RULE_FROM",
	TRIP_WORK_DAYS_ENABLED: "TRIP_WORK_DAYS_FROM",
	DRIVER_RATE_ONLY_ENABLED: "DRIVER_RATE_ONLY_FROM",
	TRUCK_CHARGE_APP_DAY_ENABLED: "TRUCK_CHARGE_APP_DAY_FROM",
});

// A --from-month value: exactly YYYY-MM, a year 2000-2099 and a month 01-12.
function isFromMonth(value) {
	return typeof value === "string" && /^20\d{2}-(0[1-9]|1[0-2])$/.test(value);
}

// Why --enable refuses `name`, or null when it may be set to "true" for one
// replica task. Names only: the value is always "true", so none is accepted.
function enableRefusal(name) {
	if (typeof name !== "string" || !/^[A-Z][A-Z0-9_]*_ENABLED$/.test(name)) {
		return "--enable takes one setting name ending in _ENABLED, in capitals with no value (it is set to true)";
	}
	const v = classifySetting(name, "true");
	if (!v.copy) return `not a business setting (${v.rule})`;
	if (Object.prototype.hasOwnProperty.call(ENABLE_REFUSED, name)) return ENABLE_REFUSED[name];
	if (!ENABLE_ALLOWED.includes(name)) {
		return "not on the replica's --enable allowlist (ENABLE_ALLOWED in lib/replica-rules.js), which takes a flag only once it is checked to reach nothing outside this machine";
	}
	return null;
}

// Chromium (lib/pdf-browser.js) renders PDFs in its own process, beyond the
// app's network guard, and the payout-statement and broker-invoice templates
// link Google Fonts. In replica mode it starts with every host name resolving
// to nothing and every request sent to a closed loopback proxy, so a page can
// load what it carries inline and nothing else.
const CHROMIUM_OFFLINE_ARGS = Object.freeze([
	"--proxy-server=http://127.0.0.1:9",
	"--proxy-bypass-list=<-loopback>",
	"--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost",
]);

module.exports = {
	SECRET_NAME_PARTS,
	SECRET_NAME_RE,
	PRODUCTION_ONLY_SETTINGS,
	CARRIER_ACCOUNT_SETTINGS,
	PRODUCTION_TARGET_SETTINGS,
	PRODUCTION_SEND_SETTINGS,
	PRODUCTION_LIVE_SETTINGS,
	RUNTIME_KEYS,
	LAUNCHER_ENV,
	LAUNCHER_VALUE,
	OUTBOUND_CREDENTIALS,
	SESSION_SECRET_NAME,
	REMOTE_TMP_PARENT,
	CHROMIUM_OFFLINE_ARGS,
	PROXY_ENV_NAMES,
	READ_OFF_ALIAS,
	ENABLE_ALLOWED,
	ENABLE_REFUSED,
	ENABLE_FROM,
	enableRefusal,
	isFromMonth,
	isSecretName,
	looksLikeToken,
	isCredentialUrl,
	isBareKeyValue,
	classifySetting,
	namesReadBy,
	outboundCredentialsSet,
	proxySettingsSet,
	isValidStamp,
	isValidTask,
};
