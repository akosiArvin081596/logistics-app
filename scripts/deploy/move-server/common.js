// Shared parts of the move scripts (see SWITCH.md): the two apps, safe printing,
// the list of files, the comparison, and "is LogisX stopped on this server?".
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const { execFileSync, spawn, spawnSync } = require("child_process");
const { rowCounts } = require("../../replica/remote/manifest.js");

const NODE = "/opt/node22/bin/node";
const APPS = {
	production: { dir: "/var/www/logistics-app", pm2: "logistics-app", port: 3000 },
	staging: { dir: "/var/www/logisx-staging", pm2: "logisx-staging", port: 3003 },
};
const TREES = ["uploads", "storage", "evidence-archive"];
// Rebuilt by the app on demand, so scripts/backup-trees.sh leaves them out too.
const CACHES = new Set(["storage/receipt-images", "storage/receipt-pdfs"]);
const SPARE_BYTES = 2 * 1024 ** 3;

// The only errors whose text reaches the screen: every other message may hold a
// file name or a row, and those can hold people's names.
class Stop extends Error {
	constructor(message, code = 1) { super(message); this.code = code; }
}
const say = (text) => console.log(text);

const SWITCHES = ["apply", "dry-run", "install", "check", "before-deploy"];

function options(allowed) {
	const out = { apply: false };
	for (const a of process.argv.slice(2)) {
		const m = a.match(/^--([a-z-]+)(?:=(.*))?$/s);
		if (!m || !["app", "account", "root", "apply", "dry-run", ...allowed].includes(m[1])) throw new Stop("an option is not known. Nothing was done.", 2);
		// "--install=false" would otherwise count as given.
		if (SWITCHES.includes(m[1]) && m[2] !== undefined) throw new Stop(`--${m[1]} takes no value.`, 2);
		out[m[1]] = m[2] === undefined ? true : m[2];
	}
	if (out.apply && out["dry-run"]) throw new Stop("--apply and --dry-run can't go together.", 2);
	if (!Object.hasOwn(APPS, out.app)) throw new Stop("say which app: --app=production or --app=staging.", 2);
	return out;
}

// --root is for the tests: a folder that stands in for a whole server.
function context(o) {
	const root = typeof o.root === "string" ? o.root : "";
	const app = APPS[o.app];
	const dir = root + app.dir;
	return {
		...app, dir, root, name: o.app, appDir: app.dir,
		port: root ? Number(fs.readFileSync(`${root}/port`, "utf8")) : app.port,
		work: path.join(dir, "backups", "move"),
		// From the account, not the shell: sudo can leave another account's HOME set.
		pm2Home: root ? `${root}/pm2` : process.env.PM2_HOME || path.join(os.userInfo().homedir, ".pm2"),
		answerMs: root ? 7000 : 45000,
		healthMs: root ? 5000 : 120000,
	};
}

function checkAccount(o, ctx) {
	if (typeof o.account !== "string" || !o.account) throw new Stop("say which account runs LogisX on this server: --account=<name>.", 2);
	if (o.account !== os.userInfo().username) throw new Stop("this is not the account named in --account. Nothing was done.", 2);
	if (!fs.existsSync(ctx.dir)) throw new Stop("the app's folder is not on this server. Install the code first.");
	const db = path.join(ctx.dir, "app.db");
	if (fs.existsSync(db) && fs.statSync(db).uid !== process.getuid()) throw new Stop("the database here belongs to another account.");
}

// ── The work folder ─────────────────────────────────────────────────────────
function makeWork(ctx) {
	fs.mkdirSync(ctx.work, { recursive: true, mode: 0o700 });
	fs.chmodSync(ctx.work, 0o700);
}

function writeJson(file, value) {
	const tmp = `${file}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
	fs.renameSync(tmp, file);
}
const readJson = (file, missing) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : missing);

function details(ctx, title, lines) {
	if (!fs.existsSync(ctx.work)) return;
	fs.appendFileSync(path.join(ctx.work, "details.log"), `${new Date().toISOString()} ${title}\n${lines.map((l) => `  ${l}\n`).join("")}`, { mode: 0o600 });
}

// Two runs at once would write the same unfinished files.
function lock(ctx) {
	const file = path.join(ctx.work, "lock");
	try {
		fs.writeFileSync(file, String(process.pid), { flag: "wx", mode: 0o600 });
	} catch (e) {
		if (e.code !== "EEXIST") throw e;
		let alive = true;
		try { process.kill(Number(fs.readFileSync(file, "utf8")) || -1, 0); } catch (k) { alive = k.code !== "ESRCH"; }
		if (alive) throw new Stop("another move script is working here. Wait for it, then run this again. If \"pgrep -af move-server\" shows none, one was cut off: rm backups/move/lock");
		fs.writeFileSync(file, String(process.pid));
	}
	process.on("exit", () => { try { fs.unlinkSync(file); } catch { /* already gone */ } });
}

function needSpace(ctx, bytes) {
	const s = fs.statfsSync(ctx.dir);
	if (s.bavail * s.bsize < bytes + SPARE_BYTES) throw new Stop("there is not enough free disk space here.");
}

// Which runs of LogisX this server's data comes from, oldest first. A start adds
// an id and a copy carries the list, so the newer data can be told from the older.
const history = (ctx) => readJson(path.join(ctx.work, "history.json"), []);
const setHistory = (ctx, ids) => writeJson(path.join(ctx.work, "history.json"), ids);
const newId = () => crypto.randomUUID();
const placing = (ctx) => path.join(ctx.work, "placing");

const isCommit = (x) => typeof x === "string" && /^[0-9a-f]{40}$/.test(x);
// The commit the data in place was last used with on the other server. Null
// means that this data never came by a copy, "" that the note is damaged.
function dataCommit(ctx) {
	const file = path.join(ctx.work, "code.json");
	if (!fs.existsSync(file)) return null;
	try {
		const { commit } = JSON.parse(fs.readFileSync(file, "utf8"));
		return isCommit(commit) ? commit : "";
	} catch { return ""; }
}
const setDataCommit = (ctx, commit) => writeJson(path.join(ctx.work, "code.json"), { commit });

function git(ctx, args) {
	const env = { PATH: ctx.root ? process.env.PATH : "/usr/local/bin:/usr/bin:/bin", HOME: os.userInfo().homedir, LANG: "C.UTF-8" };
	return spawnSync("git", args, { cwd: ctx.dir, env, encoding: "utf8", timeout: 60000 });
}

function commitHere(ctx) {
	const r = git(ctx, ["rev-parse", "--verify", "HEAD^{commit}"]);
	const commit = r.status === 0 ? r.stdout.trim() : "";
	if (isCommit(commit)) return commit;
	details(ctx, "git gave no commit", [String(r.stderr || r.error?.code || r.status).trim()]);
	throw new Stop("the commit of the code here could not be read.");
}

// Older code must not open a database that newer code has used. A commit that
// git doesn't know here counts as not contained.
function checkCode(ctx) {
	const want = dataCommit(ctx);
	if (want === null) return;
	if (!want) throw new Stop("the note of the data's commit is damaged here. Put the copy in place again (SWITCH.md 3.3), then run this again.");
	const here = commitHere(ctx);
	if (here !== want && git(ctx, ["merge-base", "--is-ancestor", want, here]).status !== 0) throw new Stop("the code here does not contain the commit the data was last used with. Bring the code here up to date first.");
}

// Told apart without showing the id itself.
const machine = (ctx) => crypto.createHash("sha256").update(`logisx-move ${fs.readFileSync(`${ctx.root}/etc/machine-id`, "utf8")}`).digest("hex");

// ── Files and database ──────────────────────────────────────────────────────
function sha256(file) {
	const h = crypto.createHash("sha256");
	const fd = fs.openSync(file, "r");
	try {
		const buf = Buffer.allocUnsafe(1 << 20);
		for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) h.update(buf.subarray(0, n));
	} finally { fs.closeSync(fd); }
	return h.digest("hex");
}

// { "uploads": null, "uploads/a.pdf": {size, sha, time} }: null is a folder.
function listFiles(base) {
	const out = {};
	const odd = [];
	const walk = (rel) => {
		out[rel] = null;
		for (const e of fs.readdirSync(path.join(base, rel), { withFileTypes: true })) {
			const r = `${rel}/${e.name}`;
			if (CACHES.has(r)) continue;
			if (e.name.includes("\uFFFD")) odd.push(r);
			else if (e.isDirectory()) walk(r);
			else if (e.isFile()) {
				const f = path.join(base, r);
				const st = fs.statSync(f);
				out[r] = { size: st.size, sha: sha256(f), time: st.mtimeMs };
			} else odd.push(r);
		}
	};
	for (const t of TREES) {
		const st = fs.lstatSync(path.join(base, t), { throwIfNoEntry: false });
		if (st && !st.isDirectory()) odd.push(t);
		else if (st) walk(t);
	}
	return { files: out, odd };
}

function dropSideFiles(db) {
	for (const end of ["-wal", "-shm"]) fs.rmSync(db + end, { force: true });
}

// Only ever given a copy, never the live database: reading leaves side files.
function readCopy(db) {
	const Database = require("better-sqlite3");
	try {
		const h = new Database(db, { readonly: true, fileMustExist: true });
		try {
			if (h.pragma("integrity_check", { simple: true }) !== "ok") return null;
			const schema = h.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
			return { tables: rowCounts(Database, db), schema: crypto.createHash("sha256").update(JSON.stringify(schema)).digest("hex") };
		} finally { h.close(); }
	} catch (e) {
		if (/^SQLITE_(CORRUPT|NOTADB)/.test(e.code || "")) return null;
		throw e;
	} finally { dropSideFiles(db); }
}

function diffFiles(want, base) {
	const { files: have, odd } = listFiles(base);
	const bad = { missing: [], changed: [], extra: [...odd] };
	for (const [p, w] of Object.entries(want)) {
		if (!Object.hasOwn(have, p)) bad.missing.push(p);
		else if ((w === null) !== (have[p] === null) || (w && (w.size !== have[p].size || w.sha !== have[p].sha))) bad.changed.push(p);
	}
	for (const p of Object.keys(have)) if (!Object.hasOwn(want, p)) bad.extra.push(p);
	return { have, bad };
}

// Everything that differs between the manifest and the copy in `base`. Never
// for the live folder: reading a copy's database drops its side files.
function compare(ctx, manifest, base) {
	const want = manifest.files;
	const { have, bad } = diffFiles(want, base);
	bad.database = [];
	const count = (o) => Object.values(o).filter(Boolean).length;
	say(`files: ${count(want)} expected, ${count(have)} here, ${bad.missing.length} missing, ${bad.changed.length} changed, ${bad.extra.length} extra`);
	if (manifest.db) {
		const db = path.join(base, "app.db");
		if (!fs.existsSync(db)) bad.database.push("the database is missing");
		else {
			if (fs.statSync(db).size !== manifest.db.size || sha256(db) !== manifest.db.sha) bad.database.push("the database file differs");
			const got = readCopy(db);
			if (!got) bad.database.push("the database is damaged");
			else {
				const a = manifest.db.tables, b = got.tables;
				for (const t of new Set([...Object.keys(a), ...Object.keys(b)])) {
					if (!Object.hasOwn(b, t)) bad.database.push(`table missing: ${t}`);
					else if (!Object.hasOwn(a, t)) bad.database.push(`table extra: ${t}`);
					else if (a[t] !== b[t]) bad.database.push(`rows in ${t}: ${a[t]} expected, ${b[t]} here`);
				}
				if (got.schema !== manifest.db.schema) bad.database.push("the tables are not defined the same way");
			}
		}
		say(`database: ${Object.keys(manifest.db.tables).length} tables expected, ${bad.database.length} mismatches`);
	}
	const total = Object.values(bad).reduce((n, l) => n + l.length, 0);
	if (total) details(ctx, `comparison, ${total} mismatches`, Object.entries(bad).flatMap(([k, l]) => l.map((x) => `${k}: ${x}`)));
	return total;
}

// ── Is LogisX stopped on this server? ───────────────────────────────────────
function pm2(ctx, args, cwd) {
	const dirs = ctx.root ? process.env.PATH.split(":") : [path.dirname(process.execPath), "/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"];
	const bin = dirs.map((d) => path.join(d, "pm2")).find((f) => fs.existsSync(f));
	if (!bin) throw new Stop("pm2 was not found here, so nothing can be said about LogisX.");
	// pm2 hands its own environment to the app, so it gets only what it needs.
	const env = { PATH: dirs.join(":"), HOME: os.userInfo().homedir, PM2_HOME: ctx.pm2Home, LANG: "C.UTF-8" };
	try {
		return execFileSync(bin, args, { cwd: cwd || ctx.dir, env, encoding: "utf8", timeout: 60000, maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
	} catch (e) {
		details(ctx, `pm2 ${args[0]} failed`, [String(e.code || e.status)]);
		throw new Stop(`pm2 did not answer "${args[0]}".`);
	}
}

// Name and status only: the rest of pm2's list holds settings.
const brief = (list) => list.map((p) => ({ name: String(p.name), status: String((p.pm2_env || p).status) }));

function pm2Lists(ctx) {
	let running = [];
	const pidFile = path.join(ctx.pm2Home, "pm2.pid");
	const pid = fs.existsSync(pidFile) ? fs.readFileSync(pidFile, "utf8").trim() : "";
	// `pm2 jlist` starts pm2 when it isn't running, so look for it first.
	if (/^\d+$/.test(pid) && fs.existsSync(`${ctx.root}/proc/${pid}`)) {
		if (!fs.readFileSync(`${ctx.root}/proc/${pid}/cmdline`, "utf8").includes("God Daemon")) throw new Stop("pm2's own number belongs to another program, so its list can't be trusted.");
		const line = pm2(ctx, ["jlist"]).split("\n").filter((l) => l.startsWith("[")).pop();
		try { running = brief(JSON.parse(line)); } catch { throw new Stop("pm2's list could not be read."); }
	}
	const dump = path.join(ctx.pm2Home, "dump.pm2");
	let saved = [];
	try { if (fs.existsSync(dump)) saved = brief(JSON.parse(fs.readFileSync(dump, "utf8"))); } catch { throw new Stop("pm2's saved list could not be read."); }
	return { running, saved };
}

// Other programs that a restart would bring back differently from now. One
// program can be in the list several times, so each entry is matched once.
function otherDifferences(ctx, { running, saved }) {
	const key = (l) => l.filter((p) => p.name !== ctx.pm2).map((p) => `${p.name} (${p.status === "stopped" ? "stopped" : "started"})`).sort();
	const left = (from, others) => {
		const rest = [...others];
		return from.filter((x) => { const i = rest.indexOf(x); if (i >= 0) rest.splice(i, 1); return i < 0; });
	};
	const a = key(running), b = key(saved);
	return [...left(a, b).map((x) => `runs as ${x}, saved differently`), ...left(b, a).map((x) => `saved as ${x}, runs differently`)];
}

function portOpen(ctx) {
	return new Promise((resolve, reject) => {
		const s = net.connect({ host: "127.0.0.1", port: ctx.port });
		s.setTimeout(ctx.answerMs, () => { s.destroy(); reject(new Stop("LogisX's port gave no clear answer.")); });
		s.on("connect", () => { s.destroy(); resolve(true); });
		s.on("error", (e) => (e.code === "ECONNREFUSED" ? resolve(false) : reject(new Stop("LogisX's port gave no clear answer."))));
	});
}

function processFound(ctx) {
	const pids = fs.readdirSync(`${ctx.root}/proc`).filter((n) => /^\d+$/.test(n));
	if (!pids.length) throw new Stop("the list of running programs could not be read.");
	return pids.some((p) => {
		try { return fs.readFileSync(`${ctx.root}/proc/${p}/cmdline`, "utf8").includes(`${ctx.appDir}/server.js`); } catch (e) {
			if (e.code === "ENOENT" || e.code === "ESRCH") return false;
			throw new Stop("the list of running programs could not be read.");
		}
	});
}

// Asked inside the server, never over the web: a server that passes visitors on
// would answer with the other server's page. Every reason must be gone.
async function look(ctx) {
	const lists = pm2Lists(ctx);
	const mine = (l) => l.filter((p) => p.name === ctx.pm2 && p.status !== "stopped");
	const reasons = [];
	if (mine(lists.running).length) reasons.push("pm2 runs it");
	if (await portOpen(ctx)) reasons.push("something answers on its port");
	if (processFound(ctx)) reasons.push("its program is running");
	const runs = reasons.length > 0;
	if (mine(lists.saved).length) reasons.push("pm2's saved list would start it after a restart");
	return { runs, reasons, lists };
}

// ── The other server ────────────────────────────────────────────────────────
function sshArgs(o, request) {
	if (typeof o.other !== "string" || !/^[a-z_][a-z0-9_-]*@[0-9A-Za-z][0-9A-Za-z.:-]*$/.test(o.other)) throw new Stop("say which server is the other one: --other=<account>@<address>.", 2);
	if (typeof o.key !== "string" || !fs.existsSync(o.key)) throw new Stop("the file named in --key=<file> is not there.", 2);
	return ["-T", "-C", "-i", o.key, "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
		"-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4", o.other, request];
}

function ask(ctx, o, request) {
	return new Promise((resolve, reject) => {
		const child = spawn("ssh", sshArgs(o, request), { stdio: ["ignore", "pipe", "pipe"] });
		const out = [], err = [];
		const none = () => { details(ctx, `no answer to ${request}`, [Buffer.concat(err).toString().trim()]); reject(new Stop("the other server gave no usable answer.")); };
		const timer = setTimeout(() => { child.kill("SIGKILL"); none(); }, ctx.answerMs);
		child.stdout.on("data", (d) => out.push(d));
		child.stderr.on("data", (d) => err.push(d));
		child.on("error", () => { clearTimeout(timer); none(); });
		child.on("close", (code) => {
			clearTimeout(timer);
			try {
				const v = JSON.parse(Buffer.concat(out).toString());
				if (code !== 0 || v === null || typeof v !== "object") throw new Error("not an answer");
				if (v.app !== ctx.name) return reject(new Stop("the other server answered for a different app."));
				if (v.machine === machine(ctx)) return reject(new Stop("the other server is this same server."));
				resolve(v);
			} catch { none(); }
		});
	});
}

// Every script ends here, so no unexpected message can reach the screen.
async function run(main) {
	let ctx = null;
	try {
		await main((c) => { ctx = c; });
	} catch (e) {
		if (e instanceof Stop) console.error(`STOP: ${e.message}`);
		else {
			if (ctx) details(ctx, "unexpected error", [String(e.stack || e)]);
			console.error(`STOP: something unexpected went wrong (${/^[A-Z_0-9]+$/.test(e.code || "") ? e.code : "no code"}). See details.log in the work folder, if there is one.`);
		}
		process.exitCode = e instanceof Stop ? e.code : 1;
	}
}

module.exports = {
	NODE, TREES, Stop, say, options, context, checkAccount, makeWork, writeJson, readJson, details, lock, needSpace,
	history, setHistory, newId, placing, dataCommit, setDataCommit, isCommit, commitHere, checkCode, machine, sha256, listFiles, dropSideFiles, readCopy, diffFiles, compare,
	pm2, pm2Lists, otherDifferences, portOpen, look, sshArgs, ask, run,
};
