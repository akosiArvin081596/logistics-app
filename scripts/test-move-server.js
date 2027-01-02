#!/usr/bin/env node
// The move scripts (scripts/deploy/move-server/), on made-up data. A "server" is
// a temporary folder. `ssh` is a stand-in that runs the real door.js the way
// sshd would for the temporary key; `pm2` is a stand-in that keeps its list in a
// file. PATH holds only these two, so a script that needed any other tool of the
// server would fail here.
//
//   §1 a clean copy: ahead, final, in place, started; data still in the WAL
//      arrives; the source is unchanged; a second run changes nothing
//   §2 each mismatch stops it: a missing row, a missing table, a changed file of
//      the same size, a missing file, an extra file, a cut-off copy (which the
//      next run continues), a damaged database, a file changed since the export
//   §3 the start guard: refused for each sign of a running copy, for no answer,
//      an unusable answer and a hanging one, and for data older than the other's
//   §4 the restore test: refused when LogisX runs here or nobody answers
//   §5 there, and back with a row added in between; owner and mode both ways
//      …and back by a deploy, which starts LogisX itself: that run is recorded
//   §6 production and staging can't be mixed up; inputs without a default
//   §7 what the temporary key can and can't do
//   §8 pm2's list: saved only when no other program would change
//   §9 no planted name or setting ever reached the screen
//   §10 the nginx files and SWITCH.md: what must be in them, and no address
//
// Not proven here: a real sshd, a real pm2, two real accounts, real sizes.
// Standalone: node scripts/test-move-server.js
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const { spawn, spawnSync } = require("child_process");
const Database = require("better-sqlite3");

const DIR = path.join(__dirname, "deploy", "move-server");
const { wantedMode, wrongAccess, checkFolder } = require(path.join(DIR, "copy.js"));
const { dataProblem } = require(path.join(DIR, "start.js"));

let failures = 0, passed = 0;
const ok = (name, cond, detail) => {
	if (cond) { passed++; console.log(`  ok   ${name}`); } else { failures++; console.log(`  FAIL ${name}${detail !== undefined ? `  (${JSON.stringify(detail).slice(0, 600)})` : ""}`); }
};
const eq = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b), { actual: a, expected: b });
const throws = (fn) => { try { fn(); return false; } catch { return true; } };

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "logisx-move-")));
const BIN = path.join(TMP, "bin");
const ME = os.userInfo().username;
const PERSON = "Zelda Quillfeather";
const SETTING = "planted-setting-7f3a";
const APP_DIR = { production: "var/www/logistics-app", staging: "var/www/logisx-staging" };
const PM2_NAME = { production: "logistics-app", staging: "logisx-staging" };
const screen = [];
const started = new Set();

// ── The stand-ins ───────────────────────────────────────────────────────────
function makeTools() {
	fs.mkdirSync(path.join(TMP, "hosts"), { recursive: true });
	fs.mkdirSync(BIN);
	for (const app of ["production", "staging"]) fs.writeFileSync(path.join(TMP, `${app}-door`), app);
	const tool = (name, body) => fs.writeFileSync(path.join(BIN, name), `#!${process.execPath}\n"use strict";\nconst fs = require("fs"), path = require("path"), cp = require("child_process");\n${body}`, { mode: 0o755 });
	// The key decides the app; the client's request is only text to the door.
	tool("ssh", `
const a = process.argv.slice(2);
const request = a.pop(), host = a.pop().split("@")[1];
const need = ["BatchMode=yes", "StrictHostKeyChecking=yes", "IdentitiesOnly=yes"];
if (!need.every((n) => a.includes(n))) { console.error("unsafe ssh options"); process.exit(255); }
const h = JSON.parse(fs.readFileSync(path.join(${JSON.stringify(TMP)}, "hosts", host), "utf8"));
if (h.mode === "down") { console.error("connect to host " + host + " port 22: refused"); process.exit(255); }
if (h.mode === "hang") setTimeout(() => {}, 60000);
else if (h.mode === "garbage") console.log("Welcome to " + host);
else if (h.mode === "partial") console.log(JSON.stringify({ app: "production", machine: "x", stopped: true }));
else {
	const app = fs.readFileSync(a[a.indexOf("-i") + 1], "utf8");
	const d = cp.spawn(process.execPath, [${JSON.stringify(path.join(DIR, "door.js"))}, "--app=" + app, "--root=" + h.root], { env: { PATH: process.env.PATH, SSH_ORIGINAL_COMMAND: request }, stdio: ["pipe", "pipe", "inherit"] });
	process.stdin.pipe(d.stdin);
	d.stdin.on("error", () => {});
	let left = request === "files" && h.cut ? h.cut : Infinity;
	d.stdout.on("data", (b) => { if (left > 0) process.stdout.write(b.subarray(0, left)); left -= b.length; if (left <= 0) { d.kill("SIGKILL"); process.exitCode = 255; process.stdin.destroy(); } });
	d.on("close", (c) => { process.exitCode = c === null ? 255 : c; process.stdin.destroy(); });
}
`);
	tool("pm2", `
const home = process.env.PM2_HOME, root = path.dirname(home), a = process.argv.slice(2);
fs.appendFileSync(home + "/calls", a.join(" ") + "|" + process.cwd() + "|" + Object.keys(process.env).filter((k) => !k.startsWith("__")).sort().join(",") + "\\n");
const file = home + "/list.json", list = JSON.parse(fs.readFileSync(file, "utf8"));
if (a[0] === "jlist") console.log("[PM2] a line that is not the list\\n" + JSON.stringify(list));
if (a[0] === "save") fs.writeFileSync(home + "/dump.pm2", JSON.stringify(list.map((p) => ({ name: p.name, ...p.pm2_env }))));
if (a[0] === "start" || a[0] === "restart") {
	const name = a.includes("--name") ? a[a.indexOf("--name") + 1] : a.includes("--only") ? a[a.indexOf("--only") + 1] : a[1];
	const hit = list.find((p) => p.name === name);
	if (hit) hit.pm2_env.status = "online"; else list.push({ name, pm2_env: { status: "online" } });
	fs.writeFileSync(file, JSON.stringify(list));
	{
		const s = cp.spawn(process.execPath, ["-e", 'require("http").createServer((q, r) => r.end(process.argv[2])).listen(Number(process.argv[1]), "127.0.0.1")', fs.readFileSync(root + "/port", "utf8"), fs.existsSync(home + "/no-page") ? "being updated" : '<div id="app">'], { detached: true, stdio: "ignore" });
		fs.writeFileSync(home + "/app.pid", String(s.pid));
		s.unref();
	}
}
`);
}

const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

let serverNo = 0;
async function makeServer({ data = true, app = "production" } = {}) {
	const host = `server${++serverNo}.test`;
	const root = path.join(TMP, host);
	const s = { host, root, app, dir: path.join(root, APP_DIR[app]), pm2: path.join(root, "pm2"), port: await freePort() };
	s.work = path.join(s.dir, "backups", "move");
	for (const d of [path.join(root, "etc"), s.pm2, path.join(root, "proc", "1"), path.join(root, "proc", "77")]) fs.mkdirSync(d, { recursive: true });
	for (const a of Object.values(APP_DIR)) { fs.mkdirSync(path.join(root, a), { recursive: true }); fs.chmodSync(path.join(root, a), 0o750); }
	fs.writeFileSync(path.join(root, "etc", "machine-id"), crypto.randomUUID());
	fs.writeFileSync(path.join(root, "port"), String(s.port));
	fs.writeFileSync(path.join(root, "proc", "1", "cmdline"), "init\0");
	fs.writeFileSync(path.join(root, "proc", "77", "cmdline"), "PM2 v7: God Daemon (/made/up)");
	fs.writeFileSync(path.join(s.pm2, "pm2.pid"), "77");
	setList(s, []);
	host_(s, {});
	if (data) fillData(s);
	started.add(s);
	return s;
}
const host_ = (s, how) => fs.writeFileSync(path.join(TMP, "hosts", s.host), JSON.stringify({ root: s.root, ...how }));
const entry = (name, status) => ({ name, pm2_env: { status, SESSION: SETTING } });
function setList(s, list, saved = list) {
	fs.writeFileSync(path.join(s.pm2, "list.json"), JSON.stringify(list));
	fs.writeFileSync(path.join(s.pm2, "dump.pm2"), JSON.stringify(saved.map((p) => ({ name: p.name, ...p.pm2_env }))));
}
const savedStatus = (s, name) => JSON.parse(fs.readFileSync(path.join(s.pm2, "dump.pm2"), "utf8")).find((p) => p.name === name)?.status;
const pm2Calls = (s) => (fs.existsSync(path.join(s.pm2, "calls")) ? fs.readFileSync(path.join(s.pm2, "calls"), "utf8").trim().split("\n") : []);

// The last rows stay in the WAL, as after a program that ended without closing.
function fillData(s) {
	const made = path.join(s.root, "made.db");
	const db = new Database(made);
	db.pragma("journal_mode = WAL");
	db.pragma("wal_autocheckpoint = 0");
	db.exec("CREATE TABLE loads (id INTEGER PRIMARY KEY, driver TEXT); CREATE TABLE \"odd \"\"name\" (x); CREATE INDEX by_driver ON loads (driver)");
	db.pragma("wal_checkpoint(TRUNCATE)");
	for (let i = 0; i < 40; i++) db.prepare("INSERT INTO loads (driver) VALUES (?)").run(`${PERSON} ${i}`);
	for (const end of ["", "-wal"]) fs.copyFileSync(made + end, path.join(s.dir, `app.db${end}`));
	db.close();
	const put = (name, text) => { const f = path.join(s.dir, name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); fs.utimesSync(f, 1700000000, 1700000000); };
	put(`uploads/${PERSON} license.pdf`, "a made-up licence");
	put("uploads/pods/line\nbreak ünï.jpg", crypto.randomBytes(200000));
	put("uploads/empty.txt", "");
	put("storage/signed/one.pdf", "signed");
	put("storage/receipt-images/cache.jpg", "a cache");
	put("evidence-archive/2026/e.json", "{}");
	fs.mkdirSync(path.join(s.dir, "uploads", "empty-folder"));
	put("backups/trees/20270101/uploads/old.pdf", "a nightly copy of the uploads");
}
const addRow = (s, text) => { const db = new Database(path.join(s.dir, "app.db")); db.prepare("INSERT INTO loads (driver) VALUES (?)").run(text); db.close(); };
const rows = (file) => { const db = new Database(file, { readonly: true }); try { return db.prepare("SELECT COUNT(*) c FROM loads").get().c; } finally { db.close(); } };

function run(s, script, args, { input } = {}) {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [path.join(DIR, `${script}.js`), `--root=${s.root}`, ...args], { env: { PATH: BIN, HOME: TMP, TZ: "UTC" }, stdio: ["pipe", "pipe", "pipe"] });
		let out = "";
		child.stdout.on("data", (d) => { out += d; });
		child.stderr.on("data", (d) => { out += d; });
		child.stdin.end(input || "");
		child.on("close", (code) => { screen.push(out); resolve({ code, out }); });
	});
}
const who = (app = "production") => [`--app=${app}`, `--account=${ME}`];
const to = (s, app = "production") => [...who(app), `--other=${ME}@${s.host}`, `--key=${path.join(TMP, `${app}-door`)}`];
const exportOn = (s, mode, app) => run(s, "export", [...who(app), `--mode=${mode}`, "--apply"]);

// Every file with its content, time and mode: two equal pictures mean no change.
function picture(dir, skip = () => false) {
	const out = {};
	const walk = (d) => {
		for (const e of fs.readdirSync(d, { withFileTypes: true })) {
			const f = path.join(d, e.name), rel = path.relative(dir, f);
			if (skip(rel)) continue;
			const st = fs.lstatSync(f);
			if (e.isSymbolicLink()) out[rel] = `link ${fs.readlinkSync(f)}`;
			else if (e.isDirectory()) { out[rel] = `folder ${(st.mode & 0o777).toString(8)}`; walk(f); } else out[rel] = `${crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex")} ${st.mtimeMs} ${(st.mode & 0o777).toString(8)}`;
		}
	};
	walk(dir);
	return out;
}
const own = (rel) => rel.startsWith("backups/move") || rel === "app.db-shm";
function stopApp(s) {
	const f = path.join(s.pm2, "app.pid");
	if (fs.existsSync(f)) { try { process.kill(Number(fs.readFileSync(f, "utf8"))); } catch { /* gone */ } fs.rmSync(f); }
}
async function stopCleanly(s) {
	stopApp(s);
	for (let i = 0; i < 50; i++) { if (await new Promise((r) => { const c = net.connect(s.port, "127.0.0.1", () => { c.destroy(); r(false); }); c.on("error", () => r(true)); })) break; await new Promise((r) => setTimeout(r, 20)); }
	setList(s, [entry(PM2_NAME[s.app], "stopped")]);
}

// ── Cases ───────────────────────────────────────────────────────────────────
async function cleanCopy() {
	const a = await makeServer(), b = await makeServer({ data: false });
	setList(a, [entry("logistics-app", "online")]);
	const source = picture(a.dir, own);

	let r = await run(a, "export", [...who(), "--mode=ahead"]);
	ok("§1 export without --apply: says what it would do", r.code === 0 && /dry run/.test(r.out), r);
	ok("§1 …and writes nothing", !fs.existsSync(a.work));
	r = await exportOn(a, "ahead");
	ok("§1 export ahead while LogisX runs", r.code === 0 && /4 files/.test(r.out) === false && /5 files/.test(r.out), r);
	r = await run(b, "copy", to(a));
	ok("§1 copy without --apply writes nothing", r.code === 0 && /would fetch 5 of 5/.test(r.out) && !fs.existsSync(path.join(b.dir, "backups")), r);
	r = await run(b, "copy", [...to(a), "--apply"]);
	ok("§1 copy ahead: everything matches", r.code === 0 && /everything matches/.test(r.out), r);
	r = await run(b, "copy", [...to(a), "--install", "--apply"]);
	ok("§1 an export made ahead is never put in place", r.code === 1 && /needs "final"/.test(r.out) && !fs.existsSync(path.join(b.dir, "app.db")), r);
	r = await exportOn(a, "final");
	ok("§1 a final export is refused while pm2 runs LogisX", r.code === 1 && /not stopped here: pm2 runs it/.test(r.out), r);

	setList(a, [entry("logistics-app", "stopped")]);
	fs.writeFileSync(path.join(a.dir, "uploads", "late.pdf"), "came after the copy ahead");
	fs.rmSync(path.join(a.dir, "uploads", "empty.txt"));
	r = await exportOn(a, "final");
	ok("§1 final export once it is stopped: all 40 rows, those in the WAL included", r.code === 0 && / 40 rows/.test(r.out), r);
	r = await run(b, "copy", [...to(a), "--install", "--apply"]);
	ok("§1 only what is new is fetched, and it goes in place", r.code === 0 && /4 of 6 files are here already, fetching 2/.test(r.out) && /in place/.test(r.out), r);
	eq("§1 the rows arrived", rows(path.join(b.dir, "app.db")), 40);
	ok("§1 a file deleted on the source since the copy ahead is not brought along", !fs.existsSync(path.join(b.dir, "uploads", "empty.txt")));
	ok("§1 the cache and the nightly copies of the uploads stay behind", !fs.existsSync(path.join(b.dir, "storage", "receipt-images")) && !fs.existsSync(path.join(b.dir, "backups", "trees")));
	ok("§1 an empty folder and the files' times arrive", fs.existsSync(path.join(b.dir, "uploads", "empty-folder")) && fs.statSync(path.join(b.dir, "storage", "signed", "one.pdf")).mtimeMs === 1700000000000);
	const after = picture(a.dir, own);
	delete after["uploads/late.pdf"]; delete source["uploads/empty.txt"];
	eq("§1 the source is unchanged", after, source);
	const modes = Object.entries(picture(b.dir, own)).filter(([n]) => n !== "backups" && !n.startsWith("app.db-"));
	ok("§1 every file arrives for its owner only", modes.length > 8 && modes.every(([, v]) => /(folder 700| 600)$/.test(v)), modes.filter(([, v]) => !/(folder 700| 600)$/.test(v)));

	fs.rmSync(path.join(b.dir, "app.db-shm"), { force: true }); fs.rmSync(path.join(b.dir, "app.db-wal"), { force: true });
	const placed = picture(b.root, (rel) => rel.endsWith("calls"));
	r = await run(b, "copy", [...to(a), "--install", "--apply"]);
	ok("§1 a second run says it is in place already", r.code === 0 && /in place already/.test(r.out), r);
	eq("§1 …and changes nothing", picture(b.root, (rel) => rel.endsWith("calls")), placed);

	r = await run(b, "start", to(a));
	ok("§1 start without --apply starts nothing", r.code === 0 && /would start/.test(r.out) && !pm2Calls(b).some((x) => x.startsWith("start")), r);
	r = await run(b, "start", [...to(a), "--apply"]);
	ok("§1 start: healthy, and pm2's list is saved", r.code === 0 && /healthy/.test(r.out) && savedStatus(b, "logistics-app") === "online", r);
	const call = pm2Calls(b).find((x) => x.startsWith("start")) || "";
	ok("§1 …through ecosystem.config.js, in the app's folder, with a bare environment", call === `start ecosystem.config.js --only logistics-app|${b.dir}|HOME,LANG,PATH,PM2_HOME`, call);
	r = await run(b, "start", [...to(a), "--apply"]);
	ok("§1 a second start changes nothing", r.code === 0 && /runs here already/.test(r.out) && pm2Calls(b).filter((x) => x.startsWith("start")).length === 1, r);
	r = await run(b, "copy", [...to(a), "--install", "--apply"]);
	ok("§1 nothing is put in place under a running LogisX", r.code === 1 && /not stopped here/.test(r.out), r);
	return { a, b };
}

async function mismatches() {
	const fresh = async () => {
		const a = await makeServer(), b = await makeServer({ data: false });
		const e = await exportOn(a, "final");
		if (e.code !== 0) throw new Error(`export failed: ${e.out}`);
		return { a, b, inc: path.join(b.work, "incoming") };
	};
	const edit = (sql) => ({ inc }) => { const db = new Database(path.join(inc, "app.db")); db.exec(sql); db.close(); };
	const kinds = [
		["a missing row", edit("DELETE FROM loads WHERE id = 7"), /rows in loads: 40 expected, 39 here/],
		["a missing table", edit("DROP TABLE \"odd \"\"name\""), /table missing: odd "name/],
		["a changed file of the same size", ({ inc }) => fs.writeFileSync(path.join(inc, "storage/signed/one.pdf"), "SIGNED"), /changed: storage\/signed\/one\.pdf/],
		["a missing file", ({ inc }) => fs.rmSync(path.join(inc, "evidence-archive/2026/e.json")), /missing: evidence-archive\/2026\/e\.json/],
		["an extra file", ({ inc }) => fs.writeFileSync(path.join(inc, `uploads/${PERSON} extra.pdf`), "x"), /extra: uploads\/Zelda Quillfeather extra\.pdf/],
		["an extra folder", ({ inc }) => fs.mkdirSync(path.join(inc, "uploads/more")), /extra: uploads\/more/],
		["a damaged database", ({ inc }) => { const f = path.join(inc, "app.db"), fd = fs.openSync(f, "r+"); fs.writeSync(fd, crypto.randomBytes(4096), 0, 4096, 4096); fs.closeSync(fd); }, /the database is damaged/],
		["a database that is not one", ({ inc }) => fs.writeFileSync(path.join(inc, "app.db"), "nothing like it"), /the database is damaged/],
	];
	const { a, b, inc } = await fresh();
	let r = await run(b, "copy", [...to(a), "--apply"]);
	ok("§2 the copy to spoil is clean first", r.code === 0, r);
	r = await run(b, "copy", [...who(), "--check"]);
	ok("§2 --check on a clean copy passes", r.code === 0 && /everything matches/.test(r.out), r);
	const clean = path.join(TMP, "clean");
	fs.cpSync(inc, clean, { recursive: true, preserveTimestamps: true });
	for (const [name, spoil, line] of kinds) {
		fs.rmSync(inc, { recursive: true });
		fs.cpSync(clean, inc, { recursive: true, preserveTimestamps: true });
		fs.rmSync(path.join(b.work, "details.log"), { force: true });
		spoil({ inc });
		r = await run(b, "copy", [...who(), "--check"]);
		const log = path.join(b.work, "details.log");
		ok(`§2 ${name} stops it`, r.code === 1 && /STOP: \d+ mismatches/.test(r.out), r);
		ok(`§2 …and is named only in details.log, which only its owner can read`, fs.existsSync(log) && line.test(fs.readFileSync(log, "utf8")) && (fs.statSync(log).mode & 0o777) === 0o600);
	}
	fs.rmSync(inc, { recursive: true });
	fs.cpSync(clean, inc, { recursive: true });
	fs.writeFileSync(path.join(inc, "uploads", "stranger.pdf"), "x");
	r = await run(b, "copy", [...to(a), "--install", "--apply"]);
	ok("§2 a file nobody copied stops --install too, with nothing in place", r.code === 1 && /1 extra/.test(r.out) && !fs.existsSync(path.join(b.dir, "app.db")), r);

	const x = await fresh();
	host_(x.a, { cut: 90000 });
	r = await run(x.b, "copy", [...to(x.a), "--install", "--apply"]);
	ok("§2 a copy cut off half-way stops, with nothing in place", r.code === 1 && /cut off/.test(r.out) && !fs.existsSync(path.join(x.b.dir, "app.db")), r);
	const parts = fs.readdirSync(path.join(x.inc, "partial"));
	ok("§2 …and keeps the unfinished file", parts.length === 1 && fs.statSync(path.join(x.inc, "partial", parts[0])).size > 0, parts);
	host_(x.a, { cut: 40000 });
	r = await run(x.b, "copy", [...to(x.a), "--install", "--apply"]);
	ok("§2 cut off again, further on", r.code === 1 && /cut off/.test(r.out), r);
	host_(x.a, {});
	r = await run(x.b, "copy", [...to(x.a), "--install", "--apply"]);
	ok("§2 …then the next run goes on and it is in place", r.code === 0 && rows(path.join(x.b.dir, "app.db")) === 40, r);

	const y = await fresh();
	fs.writeFileSync(path.join(y.a.dir, "storage/signed/one.pdf"), "SIGNED");
	fs.rmSync(path.join(y.a.dir, "evidence-archive/2026/e.json"));
	r = await run(y.b, "copy", [...to(y.a), "--install", "--apply"]);
	ok("§2 files changed or gone since the export stop it", r.code === 1 && /2 files did not arrive as listed/.test(r.out) && !fs.existsSync(path.join(y.b.dir, "app.db")), r);

	const z = await makeServer();
	fs.symlinkSync("/etc", path.join(z.dir, "uploads", "link"));
	r = await exportOn(z, "final");
	ok("§2 a link among the uploads stops the export", r.code === 1 && /1 entries are not plain files/.test(r.out), r);
	const w = await makeServer();
	fs.writeFileSync(path.join(w.dir, "app.db"), crypto.randomBytes(9000)); fs.rmSync(path.join(w.dir, "app.db-wal"));
	r = await exportOn(w, "final");
	ok("§2 a damaged source database stops the export", r.code === 1 && /could not be copied safely/.test(r.out), r);
}

async function startGuard() {
	const a = await makeServer(), b = await makeServer({ data: false });
	await exportOn(a, "final");
	await run(b, "copy", [...to(a), "--install", "--apply"]);
	const refused = async (name, pattern, prepare, undo) => {
		const close = await prepare();
		const r = await run(b, "start", [...to(a), "--apply"]);
		ok(`§3 refused: ${name}`, r.code === 1 && pattern.test(r.out) && !pm2Calls(b).some((x) => x.startsWith("start")), r);
		await (close || undo || (() => setList(a, [])))();
	};
	await refused("pm2 runs the other copy", /pm2 runs it/, () => setList(a, [entry("logistics-app", "online")]));
	await refused("pm2 keeps restarting it", /pm2 runs it/, () => setList(a, [entry("logistics-app", "waiting restart")]));
	await refused("only its port answers", /answers on its port/, async () => { const s = http.createServer((q, r) => r.end()); await new Promise((r) => s.listen(a.port, "127.0.0.1", r)); return () => new Promise((r) => { s.closeAllConnections(); s.close(r); }); });
	const proc = path.join(a.root, "proc", "4242");
	await refused("only its program is found", /its program is running/, () => { fs.mkdirSync(proc); fs.writeFileSync(path.join(proc, "cmdline"), "node /var/www/logistics-app/server.js"); return () => fs.rmSync(proc, { recursive: true }); });
	await refused("a restart would bring it back", /saved list would start it/, () => setList(a, [entry("logistics-app", "stopped")], [entry("logistics-app", "online")]));
	await refused("pm2's list can't be read", /no usable answer/, () => fs.writeFileSync(path.join(a.pm2, "list.json"), "\"broken\""));
	await refused("the saved list can't be read", /no usable answer/, () => fs.writeFileSync(path.join(a.pm2, "dump.pm2"), "{"));
	await refused("pm2's number belongs to another program", /no usable answer/, () => { fs.writeFileSync(path.join(a.root, "proc/77/cmdline"), "something else"); return () => fs.writeFileSync(path.join(a.root, "proc/77/cmdline"), "PM2 v7: God Daemon (/made/up)"); });
	for (const mode of ["down", "garbage", "hang"]) await refused(`the other server: ${mode}`, /no usable answer/, () => { host_(a, { mode }); return () => host_(a, {}); });
	await refused("an answer with parts missing", /does not show that LogisX is stopped: its answer is not complete/, () => { host_(a, { mode: "partial" }); return () => host_(a, {}); });
	await refused("a half-placed copy here", /half put in place/, () => { fs.writeFileSync(path.join(b.work, "placing"), ""); return () => fs.rmSync(path.join(b.work, "placing")); });
	const r0 = await run(b, "start", [...who(), `--other=${ME}@${b.host}`, `--key=${path.join(TMP, "production-door")}`, "--apply"]);
	ok("§3 refused: the other server is this one", r0.code === 1 && /this same server/.test(r0.out), r0);

	// pm2 itself is not running there: that is an answer, and asking must not start it.
	fs.rmSync(path.join(a.pm2, "pm2.pid")); fs.rmSync(path.join(a.pm2, "calls"), { force: true });
	fs.writeFileSync(path.join(b.pm2, "no-page"), "");
	let r = await run(b, "start", [...to(a), "--apply"]);
	ok("§3 pm2 is never called where it isn't running", pm2Calls(a).length === 0);
	ok("§3 started but not healthy: says so, and the list is not saved", r.code === 1 && /not healthy/.test(r.out) && savedStatus(b, "logistics-app") === undefined, r);
	r = await run(a, "start", [...to(b), "--apply"]);
	ok("§3 the old copy can't start while the new one runs", r.code === 1 && /does not show that LogisX is stopped/.test(r.out), r);
	await stopCleanly(b);
	r = await run(a, "start", [...to(b), "--apply"]);
	ok("§3 …nor when it is stopped but holds newer records", r.code === 1 && /holds newer records/.test(r.out) && !pm2Calls(a).some((x) => x.startsWith("start")), r);

	// Giving up half-way: the old copy must be able to start again.
	const c = await makeServer(), d = await makeServer({ data: false });
	await exportOn(c, "final");
	r = await run(c, "start", [...to(d), "--apply"]);
	ok("§3 given up after the final export: the old copy starts again", r.code === 0 && /healthy/.test(r.out), r);
	await stopCleanly(c);
	await exportOn(c, "final");
	await run(d, "copy", [...to(c), "--install", "--apply"]);
	r = await run(c, "start", [...to(d), "--apply"]);
	ok("§3 given up after the copy was in place: the old copy starts again", r.code === 0 && /healthy/.test(r.out), r);
	await stopCleanly(c);
	addRow(c, "written after the copy");
	r = await run(d, "start", [...to(c), "--apply"]);
	ok("§3 …and the copy made before that can't start any more", r.code === 1 && /holds newer records/.test(r.out), r);

	// The new server stopped in the middle of putting the copy in place.
	const e = await makeServer(), g = await makeServer({ data: false });
	await exportOn(e, "final");
	await run(g, "copy", [...to(e), "--apply"]);
	fs.renameSync(path.join(g.work, "incoming", "app.db"), path.join(g.dir, "app.db"));
	fs.writeFileSync(path.join(g.work, "placing"), "");
	r = await run(g, "start", [...to(e), "--apply"]);
	ok("§3 given up half-way through placing: the new server can't start", r.code === 1 && /half put in place/.test(r.out) && !pm2Calls(g).some((x) => x.startsWith("start")), r);
	r = await run(e, "start", [...to(g), "--apply"]);
	ok("§3 …and the old copy starts again, with all its rows", r.code === 0 && /healthy/.test(r.out) && rows(path.join(e.dir, "app.db")) === 40, r);
	eq("§3 a server with data that was never copied", dataProblem([], { history: [], hasData: true }) !== null, true);
	eq("§3 an empty new server doesn't hold the old one back", dataProblem([], { history: [], hasData: false }), null);
}

async function restoreTest() {
	const a = await makeServer(), b = await makeServer({ data: false });
	setList(a, [entry("logistics-app", "online")]);
	let r = await exportOn(a, "nightly");
	ok("§4 no nightly copy: the export says so", r.code === 1 && /no nightly copy/.test(r.out), r);
	const copy = path.join(a.root, "n.db");
	const live = new Database(path.join(a.dir, "app.db"), { readonly: true });
	await live.backup(copy); live.close();
	fs.writeFileSync(path.join(a.dir, "backups", "app.db.20270102_020000.gz"), zlib.gzipSync(fs.readFileSync(copy)));
	fs.writeFileSync(path.join(a.dir, "backups", "app.db.20261231_020000.gz"), "an older one that is never opened");
	r = await exportOn(a, "nightly");
	ok("§4 the newest nightly copy is used, while LogisX runs there", r.code === 0 && /20270102_020000/.test(r.out) && / 40 rows/.test(r.out), r);
	r = await run(b, "restore-test", to(a));
	ok("§4 without --apply it restores nothing", r.code === 0 && !fs.existsSync(path.join(b.dir, "backups")), r);
	for (const mode of ["down", "garbage", "hang"]) {
		host_(a, { mode });
		r = await run(b, "restore-test", [...to(a), "--apply"]);
		ok(`§4 refused when the other server gives no answer (${mode})`, r.code === 1 && /no usable answer/.test(r.out), r);
	}
	host_(a, {});
	setList(b, [entry("logistics-app", "online")]);
	r = await run(b, "restore-test", [...to(a), "--apply"]);
	ok("§4 refused when LogisX runs on this server", r.code === 1 && /runs on this server/.test(r.out), r);
	fs.writeFileSync(path.join(b.pm2, "list.json"), "\"broken\"");
	r = await run(b, "restore-test", [...to(a), "--apply"]);
	ok("§4 refused when it can't tell whether LogisX runs here", r.code === 1 && /could not be read/.test(r.out), r);
	setList(b, [entry("logisx-staging", "online")]);
	r = await run(b, "restore-test", [...to(a), "--apply"]);
	ok("§4 it passes beside a running staging, and says the time", r.code === 0 && /restore test passed/.test(r.out) && /took \d+ seconds/.test(r.out), r);
	eq("§4 every row is there", rows(path.join(b.work, "restore-test", "app.db")), 40);
	ok("§4 the app's own folder stays empty, and nothing was started", !fs.existsSync(path.join(b.dir, "app.db")) && !pm2Calls(b).some((x) => x.startsWith("start")));
	r = await run(b, "copy", [...to(a), "--install", "--apply"]);
	ok("§4 a nightly export is never put in place", r.code === 1 && /needs "final"/.test(r.out), r);
}

// A deploy restarts the app by its name in pm2, which also starts a stopped one.
async function deployStart(s) {
	spawnSync(path.join(BIN, "pm2"), ["restart", PM2_NAME[s.app]], { env: { PATH: BIN, PM2_HOME: s.pm2 }, cwd: s.dir });
	for (let i = 0; i < 250; i++) { if (await new Promise((r) => http.get({ host: "127.0.0.1", port: s.port }, (q) => { q.resume(); r(true); }).on("error", () => r(false)))) return; await new Promise((r) => setTimeout(r, 20)); }
}

async function backByDeploy() {
	const a = await makeServer(), b = await makeServer({ data: false });
	const ids = (s) => JSON.parse(fs.readFileSync(path.join(s.work, "history.json"), "utf8"));
	const all = () => picture(a.root, (rel) => rel === "pm2/calls");
	await exportOn(a, "final");
	await run(b, "copy", [...to(a), "--install", "--apply"]);
	await run(b, "start", [...to(a), "--apply"]);
	await stopCleanly(b); await stopCleanly(a);
	await exportOn(b, "final");
	await run(a, "copy", [...to(b), "--install", "--apply"]);
	let r = await run(a, "start", to(b));
	ok("§5 deploy: the guard says yes before it, and starts nothing", r.code === 0 && /would start LogisX here/.test(r.out) && !pm2Calls(a).some((x) => /^(re)?start/.test(x)), r);

	await deployStart(a);
	const before = all(), was = ids(a);
	eq("§5 deploy: both servers hold the same last run, and a restart would not bring LogisX back", [was.at(-1) === ids(b).at(-1), savedStatus(a, "logistics-app")], [true, "stopped"]);
	r = await run(a, "start", to(b));
	ok("§5 deploy: without --apply it only says what it would record", r.code === 0 && /would record this start/.test(r.out) && /would save pm2's list/.test(r.out), r);
	eq("§5 deploy: …and changes nothing", all(), before);
	r = await run(a, "start", [...to(b), "--apply"]);
	eq("§5 deploy: recorded as one new run, and the list is saved", [r.code, ids(a).length, ids(a).slice(0, -1), savedStatus(a, "logistics-app")], [0, was.length + 1, was, "online"]);
	ok("§5 deploy: …without starting LogisX again", !pm2Calls(a).some((x) => x.startsWith("start")), pm2Calls(a));
	const after = all();
	r = await run(a, "start", [...to(b), "--apply"]);
	ok("§5 deploy: run again, it says that nothing was changed", r.code === 0 && /Nothing was changed/.test(r.out), r);
	eq("§5 deploy: …and nothing is", all(), after);

	await stopCleanly(a);
	r = await run(b, "start", [...to(a), "--apply"]);
	ok("§5 deploy: the other server can't start its older data after that", r.code === 1 && /holds newer records/.test(r.out) && pm2Calls(b).filter((x) => x.startsWith("start")).length === 1, r);

	// Another program differs: the run is recorded all the same, the list is not saved.
	setList(a, [entry("logistics-app", "stopped"), entry("another-app", "online")], [entry("logistics-app", "stopped")]);
	fs.writeFileSync(path.join(a.work, "history.json"), JSON.stringify(was));
	await deployStart(a);
	r = await run(a, "start", [...to(b), "--apply"]);
	ok("§5 deploy: another program differs: recorded, but the list is not saved", r.code === 1 && /list was NOT saved: 1 other/.test(r.out) && ids(a).length === was.length + 1 && savedStatus(a, "logistics-app") === "stopped", r);
	await run(a, "start", [...to(b), "--apply"]);
	eq("§5 deploy: …and a second try records no second run", ids(a).length, was.length + 1);
}

async function thereAndBack() {
	const a = await makeServer(), b = await makeServer({ data: false });
	const kept = path.join(a.dir, "storage/signed/one.pdf");
	fs.chmodSync(kept, 0o644); fs.chmodSync(path.join(a.dir, "uploads"), 0o755); fs.chmodSync(path.join(a.dir, "app.db"), 0o640);
	await exportOn(a, "final");
	await run(b, "copy", [...to(a), "--install", "--apply"]);
	eq("§5 there: a file others could read arrives closed", (fs.statSync(path.join(b.dir, "storage/signed/one.pdf")).mode & 0o777).toString(8), "600");
	let r = await run(b, "start", [...to(a), "--apply"]);
	ok("§5 it runs on the new server", r.code === 0, r);
	addRow(b, `${PERSON} on the new server`);
	fs.writeFileSync(path.join(b.dir, "uploads", "new-there.pdf"), "added on the new server", { mode: 0o644 });
	await stopCleanly(b);

	const dir0 = new Set(fs.readdirSync(a.dir));
	r = await exportOn(b, "final");
	ok("§5 back: final export on the new server, one row more", r.code === 0 && / 41 rows/.test(r.out), r);
	r = await run(a, "copy", [...to(b), "--install", "--apply"]);
	ok("§5 back: in place on the old server, what was there is kept", r.code === 0 && /kept in backups\/move\/aside/.test(r.out), r);
	const mode = (n) => (fs.statSync(path.join(a.dir, n)).mode & 0o777).toString(8);
	eq("§5 back: known files and folders have the mode they had here, a new one is closed", [mode("storage/signed/one.pdf"), mode("uploads"), mode("app.db"), mode("uploads/new-there.pdf")], ["644", "755", "640", "600"]);
	const aside = path.join(a.work, "aside", fs.readdirSync(path.join(a.work, "aside"))[0]);
	ok("§5 back: the earlier database, its WAL and the cache are in the kept copy", ["app.db", "app.db-wal", "storage/receipt-images/cache.jpg"].every((n) => fs.existsSync(path.join(aside, n))) && !fs.existsSync(path.join(a.dir, "app.db-wal")));
	eq("§5 back: the added row is there", rows(path.join(a.dir, "app.db")), 41);
	ok("§5 back: nothing else in the app's folder moved", [...dir0].filter((n) => !/^app\.db-/.test(n)).every((n) => fs.existsSync(path.join(a.dir, n))) && fs.existsSync(path.join(a.dir, "backups/trees/20270101/uploads/old.pdf")));
	r = await run(a, "start", [...to(b), "--apply"]);
	ok("§5 back: the old server starts", r.code === 0 && /healthy/.test(r.out), r);
	await stopCleanly(a);
	addRow(a, "written after going back");
	r = await run(a, "copy", [...to(b), "--install", "--apply"]);
	ok("§5 a copy that is older than what is here is refused", r.code === 1 && /newer records than the copy/.test(r.out), r);

	eq("§5 a wrong owner is seen", wrongAccess([{ name: "x", uid: 0, mode: 0o100600, want: 0o600 }, { name: "y", uid: 991, mode: 0o100600, want: 0o600 }], 991), ["x"]);
	eq("§5 a wrong mode is seen", wrongAccess([{ name: "x", uid: 991, mode: 0o100644, want: 0o600 }], 991), ["x"]);
	eq("§5 modes: new file, new folder, known file", [wantedMode(undefined, false), wantedMode(undefined, true), wantedMode(0o100644, false)], [0o600, 0o700, 0o644]);
	ok("§5 an app folder everyone can enter is refused for a limited account only", throws(() => checkFolder(0o40755, 991)) && !throws(() => checkFolder(0o40750, 991)) && !throws(() => checkFolder(0o40755, 0)));
	const c = await makeServer({ data: false }), d = await makeServer();
	await exportOn(d, "final");
	fs.chmodSync(c.dir, 0o755);
	if (process.getuid() !== 0) {
		r = await run(c, "copy", [...to(d), "--install", "--apply"]);
		ok("§5 …by copy.js itself, before anything is fetched", r.code === 1 && /can enter the app's folder/.test(r.out) && !fs.existsSync(c.work), r);
	}
}

async function appsAndInputs() {
	const a = await makeServer(), b = await makeServer({ data: false });
	await exportOn(a, "final");
	const mixed = (app, key) => [`--app=${app}`, `--account=${ME}`, `--other=${ME}@${a.host}`, `--key=${path.join(TMP, `${key}-door`)}`];
	let r = await run(b, "copy", [...mixed("staging", "production"), "--install", "--apply"]);
	ok("§6 production's copy is refused for staging", r.code === 1 && /different app/.test(r.out), r);
	r = await run(b, "start", [...mixed("staging", "production"), "--apply"]);
	ok("§6 …and production's answer doesn't count for staging's start", r.code === 1, r);
	r = await run(b, "copy", [...mixed("production", "staging"), "--install", "--apply"]);
	ok("§6 staging's key gives production nothing", r.code === 1, r);
	const s = await makeServer({ app: "staging" }), t = await makeServer({ app: "staging", data: false });
	await exportOn(s, "final", "staging");
	r = await run(t, "copy", [...to(s, "staging"), "--install", "--apply"]);
	ok("§6 staging's own copy goes into staging's folder only", r.code === 0 && fs.existsSync(path.join(t.dir, "app.db")) && !fs.existsSync(path.join(t.root, APP_DIR.production, "app.db")), r);
	r = await run(t, "start", [...to(s, "staging"), "--apply"]);
	ok("§6 staging starts by its own fixed name, folder and Node", r.code === 0 && pm2Calls(t).some((x) => x.startsWith(`start server.js --name logisx-staging --interpreter /opt/node22/bin/node|${t.dir}|`)), r);

	const before = picture(b.root, (rel) => rel.endsWith("calls"));
	const good = { app: "--app=production", account: `--account=${ME}`, mode: "--mode=final", other: `--other=${ME}@${a.host}`, key: `--key=${path.join(TMP, "production-door")}` };
	const needs = { export: ["app", "account", "mode"], copy: ["app", "account", "other", "key"], "restore-test": ["app", "account", "other", "key"], start: ["app", "account", "other", "key"], state: ["app", "account"] };
	fs.writeFileSync(path.join(b.dir, "app.db"), "");
	for (const [script, list] of Object.entries(needs)) {
		for (const left of list) {
			r = await run(b, script, list.filter((x) => x !== left).map((x) => good[x]));
			ok(`§6 ${script} without --${left} is refused`, r.code === 2, r);
		}
		r = await run(b, script, [...list.map((x) => good[x]), "--force"]);
		ok(`§6 ${script} refuses an option it doesn't know`, r.code === 2, r);
	}
	fs.rmSync(path.join(b.dir, "app.db"));
	for (const [name, args] of [["another app", ["--app=both", good.account]], ["an inherited word as the app", ["--app=constructor", good.account]], ["another account", [good.app, "--account=somebody-else"]]]) {
		r = await run(b, "state", args);
		ok(`§6 refused: ${name}`, r.code === 2, r);
	}
	r = await run(b, "copy", [good.app, good.account, "--other=-oProxyCommand=x@y", good.key]);
	ok("§6 an address that is really an option is refused", r.code === 2, r);
	eq("§6 none of these changed anything", picture(b.root, (rel) => rel.endsWith("calls")), before);
}

async function door() {
	const a = await makeServer();
	const knock = (request, input, app = "production") => new Promise((resolve) => {
		const child = spawn(process.execPath, [path.join(DIR, "door.js"), `--app=${app}`, `--root=${a.root}`], { env: { PATH: BIN, ...(request === undefined ? {} : { SSH_ORIGINAL_COMMAND: request }) } });
		const out = []; let err = "";
		child.stdout.on("data", (d) => out.push(d)); child.stderr.on("data", (d) => { err += d; });
		child.stdin.on("error", () => {}); child.stdin.end(input || "");
		child.on("close", (code) => { screen.push(err); resolve({ code, out: Buffer.concat(out).toString(), err }); });
	});
	let r = await knock("manifest");
	ok("§7 no export yet: nothing to give", r.code === 1 && r.out === "", r);
	await exportOn(a, "ahead");
	const before = picture(a.dir);
	for (const request of [undefined, "", "bash", "state; ls", "files --delete", "rsync --server --sender . /", "scp -f app.db"]) {
		r = await knock(request);
		ok(`§7 refused: ${request === undefined ? "no request" : JSON.stringify(request)}`, r.code === 1 && r.out === "", r);
	}
	fs.writeFileSync(path.join(a.dir, "settings.txt"), SETTING);
	fs.writeFileSync(path.join(a.root, "outside.txt"), SETTING);
	const gone = async (name, file) => { const x = await knock("files", JSON.stringify([[file, 0]])); ok(`§7 not sent: ${name}`, x.out === "{\"n\":0,\"gone\":true}\n{\"end\":true}\n", x); };
	await gone("a file beside the folders", "settings.txt");
	await gone("a path that climbs out", "uploads/../settings.txt");
	await gone("an absolute path", path.join(a.root, "outside.txt"));
	await gone("a cache", "storage/receipt-images/cache.jpg");
	await gone("the database, when the export has none", "app.db");
	await gone("a folder", "uploads");
	await gone("a file newer than the export", "uploads/new.pdf");
	fs.rmSync(path.join(a.dir, "storage/signed/one.pdf")); fs.symlinkSync(path.join(a.root, "outside.txt"), path.join(a.dir, "storage/signed/one.pdf"));
	await gone("a listed file that became a link", "storage/signed/one.pdf");
	fs.rmSync(path.join(a.dir, "evidence-archive/2026"), { recursive: true });
	fs.mkdirSync(path.join(a.root, "elsewhere")); fs.writeFileSync(path.join(a.root, "elsewhere/e.json"), SETTING);
	fs.symlinkSync(path.join(a.root, "elsewhere"), path.join(a.dir, "evidence-archive/2026"));
	await gone("a listed file whose folder became a link", "evidence-archive/2026/e.json");
	r = await knock("files", "not json");
	ok("§7 an unreadable list of files: an error, and no text of it", r.code === 1 && !/not json/.test(r.err), r);
	r = await knock("manifest", "", "staging");
	ok("§7 staging's door doesn't hand out production's list", r.code === 1 && r.out === "", r);
	r = await knock("state");
	const state = JSON.parse(r.out);
	eq("§7 state: these fields and no others", Object.keys(state), ["app", "machine", "stopped", "reasons", "history", "hasData"]);
	const now = picture(a.dir);
	eq("§7 the door wrote nothing", Object.keys(before).filter((k) => !/signed\/one|evidence-archive/.test(k) && now[k] !== before[k]), []);
}

async function lists() {
	const a = await makeServer(), b = await makeServer({ data: false });
	await exportOn(a, "final");
	await run(b, "copy", [...to(a), "--install", "--apply"]);
	setList(b, [entry("another-app", "online")], [entry("another-app", "stopped"), entry("third-app", "online")]);
	const saved = fs.readFileSync(path.join(b.pm2, "dump.pm2"), "utf8");
	let r = await run(b, "state", who());
	ok("§8 state names the programs a save would change", r.code === 0 && /STOPPED/.test(r.out) && /another-app/.test(r.out) && /third-app/.test(r.out), r);
	r = await run(b, "start", [...to(a), "--apply"]);
	ok("§8 LogisX starts, but the list is not saved over them", r.code === 1 && /NOT saved/.test(r.out) && fs.readFileSync(path.join(b.pm2, "dump.pm2"), "utf8") === saved, r);
	setList(b, [entry("another-app", "online"), entry("logistics-app", "online")]);
	r = await run(b, "state", who());
	ok("§8 state: running, and the rest matches", r.code === 0 && /RUNNING/.test(r.out) && /matches for every other/.test(r.out), r);
}

function files() {
	const names = fs.readdirSync(path.join(DIR, "nginx"));
	const text = Object.fromEntries(names.map((n) => [n, fs.readFileSync(path.join(DIR, "nginx", n), "utf8")]));
	const all = fs.readdirSync(DIR).filter((n) => /\.(js|md)$/.test(n)).map((n) => fs.readFileSync(path.join(DIR, n), "utf8")).concat(Object.values(text)).join("\n");
	const addresses = (all.match(/\b\d{1,3}(\.\d{1,3}){3}\b/g) || []).filter((x) => x !== "127.0.0.1");
	eq("§10 no server address in any file", addresses, []);
	const code = (n) => text[n].replace(/^\s*#.*$/gm, "");
	for (const n of names) ok(`§10 ${n}: braces match, and the visitor's address is set, never added to`, (code(n).match(/\{/g) || []).length === (code(n).match(/\}/g) || []).length && !/proxy_add_x_forwarded_for/.test(code(n)));
	const secure = code("to-new-server.conf");
	ok("§10 to-new-server.conf sends the name and checks the certificate against it", ["proxy_ssl_server_name on;", "proxy_ssl_name $host;", "proxy_ssl_verify on;", "proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;"].every((x) => secure.includes(x)));
	const forms = code("forms.conf");
	const count = (re) => (forms.match(re) || []).length;
	eq("§10 forms.conf: two listeners, on this server only, each with the certificate check", [count(/listen /g), count(/listen 127\.0\.0\.1:/g), count(/include \/etc\/nginx\/logisx-move\/to-new-server\.conf;/g), count(/proxy_pass https:/g), count(/proxy_pass /g)], [2, 2, 2, 2, 2]);
	eq("§10 forms.conf believes X-Real-IP from this server only", [count(/set_real_ip_from 127\.0\.0\.1;/g), count(/set_real_ip_from/g), count(/real_ip_header X-Real-IP;/g)], [2, 2, 2]);
	ok("§10 certificate-check.conf passes on that one path and no other", (code("certificate-check.conf").match(/location /g) || []).length === 1 && /location \^~ \/\.well-known\/acme-challenge\/ \{/.test(code("certificate-check.conf")));
	const order = fs.readFileSync(path.join(DIR, "SWITCH.md"), "utf8");
	for (const w of ["deploy.yml", "deploy-drift.yml", "deploy-rerun.yml", "backup-freshness.yml"]) {
		ok(`§10 SWITCH.md switches ${w} off and on again`, order.includes(`gh workflow disable ${w}`) && order.includes(`gh workflow enable ${w}`));
		ok(`§10 …and ${w} exists`, fs.existsSync(path.join(__dirname, "..", ".github", "workflows", w)));
	}
	const back = order.slice(order.indexOf("#### B. NEW has newer code"), order.indexOf("#### NEW can't be reached"));
	const at = ["Arvin puts DNS back", "Steps A2, A3 and A4", "put_back before-switch", "   from_other start\n", "gh workflow enable deploy.yml", "gh workflow run deploy.yml", "   from_other start --apply\n"].map((x) => back.indexOf(x));
	ok("§10 back with newer code: visitors, data and the guard come before the deploy, the record after it", at.every((n, i) => n >= 0 && (i === 0 || n > at[i - 1])), at);
	for (const m of new Set([...order.matchAll(/\b(?:move|from_other) ([a-z-]+)(?= --|\n|`)/g)].map((x) => x[1]))) ok(`§10 SWITCH.md calls a script that exists: ${m}`, fs.existsSync(path.join(DIR, `${m}.js`)));

	// The root window's own text from SWITCH.md, on a made-up site file.
	const etc = path.join(TMP, "nginx"), site = path.join(etc, "sites-available", "app"), kept = path.join(TMP, "kept");
	for (const d of ["sites-available", "sites-enabled"]) fs.mkdirSync(path.join(etc, d), { recursive: true });
	const before = "server {\n\tlisten 80;\n\tserver_name app.logisx.com;\n\treturn 301 https://$host$request_uri;\n}\nserver {\n\tlisten 443 ssl;\n\tserver_name app.logisx.com;\n\tlocation /api/expenses {\n\t\tproxy_pass http://127.0.0.1:3000;\n\t}\n\tlocation / {\n\t\tproxy_pass http://127.0.0.1:3000;\n\t\tproxy_set_header X-Real-IP $remote_addr;\n\t}\n}\n";
	const other = "server {\n\tserver_name other.example app.logisx.com.example;\n\tproxy_pass http://127.0.0.1:3000;\n}\n";
	fs.writeFileSync(site, before); fs.symlinkSync(site, path.join(etc, "sites-enabled", "app"));
	fs.writeFileSync(path.join(etc, "sites-enabled", "other"), other);
	const block = order.slice(order.indexOf("mkdir -p /root/logisx-move"), order.indexOf("```", order.indexOf("mkdir -p /root/logisx-move")));
	const root = (command) => spawnSync("bash", ["-c", `nginx() { echo "nginx $*"; }\nAPP_DIR=x PORT=3000 SITES=app.logisx.com NEW_SERVER=new.example\n${block}\n${command}`.replaceAll("/etc/nginx/sites-enabled", path.join(etc, "sites-enabled")).replaceAll("/root/logisx-move", kept)], { encoding: "utf8" });
	const pass = "edit_sites before-switch to-new-server \"http://127.0.0.1:$PORT\"";
	ok("§10 SWITCH.md uses the command tested here", order.includes(pass));
	let r = root(pass);
	const now = fs.readFileSync(site, "utf8");
	ok("§10 pass on: both locations name the new server, every server block has the include, the rest is as it was", (now.match(/proxy_pass https:\/\/new\.example;/g) || []).length === 2 && (now.match(/include \/etc\/nginx\/logisx-move\/to-new-server\.conf;/g) || []).length === 2 && now.replaceAll("https://new.example;", "http://127.0.0.1:3000;").replace(/ {4}include .*\n/g, "") === before, { now, r });
	r = root(pass);
	ok("§10 pass on twice: refused, nothing added", r.status === 1 && /done already/.test(r.stdout) && fs.readFileSync(site, "utf8") === now, r);
	r = root("put_back before-switch");
	ok("§10 put back: the site file is exactly as before", fs.readFileSync(site, "utf8") === before, r);
	ok("§10 another project's site is never touched", fs.readFileSync(path.join(etc, "sites-enabled", "other"), "utf8") === other);
	ok("§10 SWITCH.md says who decides about the settings", /Arvin decides how/.test(order));
}

(async () => {
	makeTools();
	try {
		// Side by side: every part has its own servers, and most of the time is waiting.
		await Promise.all([cleanCopy, mismatches, startGuard, restoreTest, thereAndBack, backByDeploy, appsAndInputs, door, lists].map((part) => part()));
		const shown = screen.join("\n");
		ok(`§9 the made-up name and setting are on no screen (${screen.length} runs)`, screen.length > 80 && !shown.includes("Zelda") && !shown.includes("Quillfeather") && !shown.includes(SETTING));
		ok("§9 nor is a file's name", !/license|one\.pdf|e\.json|stranger/.test(shown));
		files();
	} catch (e) {
		failures++;
		console.log(`  FAIL the runner itself: ${e.stack}`);
	} finally {
		for (const s of started) stopApp(s);
		fs.rmSync(TMP, { recursive: true, force: true });
	}
	console.log(failures ? `\n${failures} failed, ${passed} passed` : `\nall ${passed} passed`);
	process.exit(failures ? 1 : 0);
})();
