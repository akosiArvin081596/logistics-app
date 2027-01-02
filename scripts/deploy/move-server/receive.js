// Fetches an export from the other server into a folder of its own, for copy.js
// and restore-test.js. A file counts only once its sha256 matches.
"use strict";

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const c = require("./common.js");

const QUIET_MS = 120000;

// The manifest comes from the other server, so its names are checked before
// any of them becomes a path here.
function checkManifest(m, modes) {
	const isHash = (x) => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
	const isSize = (x) => Number.isSafeInteger(x) && x >= 0;
	const fine = m.format === 1 && c.isCommit(m.commit) && Array.isArray(m.history) && m.history.every((h) => typeof h === "string")
		&& m.files !== null && typeof m.files === "object"
		&& Object.entries(m.files).every(([p, f]) => {
			const parts = p.split("/");
			return c.TREES.includes(parts[0]) && !p.includes("\0") && parts.every((x) => x && x !== "." && x !== "..")
				&& (f === null || (isSize(f.size) && isHash(f.sha) && Number.isFinite(f.time)));
		})
		&& (m.db === null || (isSize(m.db.size) && isHash(m.db.sha) && isHash(m.db.schema) && m.db.tables !== null && typeof m.db.tables === "object"));
	if (!fine) throw new c.Stop("the other server's list can't be used.");
	if (!modes.includes(m.mode)) throw new c.Stop(`the export there is "${String(m.mode).replace(/[^a-z]/g, "")}", and this needs ${modes.map((x) => `"${x}"`).join(" or ")}.`);
	return m;
}

const wanted = (m) => [...Object.entries(m.files).filter(([, f]) => f).map(([name, f]) => ({ name, ...f })), ...(m.db ? [{ name: "app.db", size: m.db.size, sha: m.db.sha, time: null }] : [])];

function isHere(base, w) {
	const st = fs.lstatSync(path.join(base, w.name), { throwIfNoEntry: false });
	return !!st && st.isFile() && st.size === w.size && c.sha256(path.join(base, w.name)) === w.sha;
}

class Reader {
	constructor(stream, awake) { this.it = stream[Symbol.asyncIterator](); this.awake = awake; this.buf = Buffer.alloc(0); }
	async more() {
		this.awake();
		const { value, done } = await this.it.next();
		if (done) throw new c.Stop("the connection was cut off. Run this again: it goes on where it stopped.");
		this.buf = this.buf.length ? Buffer.concat([this.buf, value]) : value;
	}
	async line() {
		let at;
		while ((at = this.buf.indexOf(10)) < 0) {
			if (this.buf.length > 1000) throw new c.Stop("the other server's answer can't be used.");
			await this.more();
		}
		const text = this.buf.subarray(0, at).toString();
		this.buf = this.buf.subarray(at + 1);
		try { return JSON.parse(text); } catch { throw new c.Stop("the other server's answer can't be used."); }
	}
	async take(bytes, put) {
		while (bytes > 0) {
			if (!this.buf.length) await this.more();
			const part = this.buf.subarray(0, bytes);
			put(part);
			bytes -= part.length;
			this.buf = this.buf.subarray(part.length);
		}
	}
}

// Unfinished files are named after their checksum, so one is only ever
// continued with the same content.
async function download(ctx, o, wants, base) {
	const partial = path.join(base, "partial");
	fs.mkdirSync(partial, { recursive: true, mode: 0o700 });
	for (const w of wants) {
		w.part = path.join(partial, w.sha);
		const size = fs.statSync(w.part, { throwIfNoEntry: false })?.size ?? 0;
		if (size > w.size) fs.rmSync(w.part);
		w.offset = size > w.size ? 0 : size;
	}
	const child = spawn("ssh", c.sshArgs(o, "files"), { stdio: ["pipe", "pipe", "pipe"] });
	const err = [];
	let timer;
	const awake = () => { clearTimeout(timer); timer = setTimeout(() => child.kill("SIGKILL"), ctx.root ? ctx.answerMs : QUIET_MS); };
	child.on("error", () => { /* seen as a cut-off below */ });
	child.stdin.on("error", () => { /* same */ });
	child.stderr.on("data", (d) => err.push(d));
	const failed = [];
	try {
		const r = new Reader(child.stdout, awake);
		child.stdin.end(JSON.stringify(wants.map((w) => [w.name, w.offset])));
		for (const [i, w] of wants.entries()) {
			const head = await r.line();
			if (head.n !== i || (!head.gone && head.bytes !== w.size - w.offset)) throw new c.Stop("the other server's answer can't be used.");
			if (head.gone) { failed.push(w.name); continue; }
			const fd = fs.openSync(w.part, "a", 0o600);
			try { await r.take(head.bytes, (part) => fs.writeSync(fd, part)); } finally { fs.closeSync(fd); }
			if (c.sha256(w.part) !== w.sha) { fs.rmSync(w.part); failed.push(w.name); continue; }
			if (w.time !== null) fs.utimesSync(w.part, new Date(), new Date(w.time));
			fs.renameSync(w.part, path.join(base, w.name));
		}
		if ((await r.line()).end !== true) throw new c.Stop("the other server's answer can't be used.");
	} finally {
		clearTimeout(timer);
		child.kill("SIGKILL");
		if (err.length) c.details(ctx, "the other server said", [Buffer.concat(err).toString().trim()]);
	}
	fs.rmSync(partial, { recursive: true });
	if (failed.length) {
		c.details(ctx, "did not arrive as listed", failed);
		throw new c.Stop(`${failed.length} files did not arrive as listed. Run this again. If it stops here again, they changed since the export: make a new export there first.`);
	}
}

// Brings `base` in line with the manifest. Only files an earlier run fetched
// may be dropped; anything else that is extra is left for the comparison.
async function receive(ctx, o, manifest, base) {
	fs.mkdirSync(base, { recursive: true, mode: 0o700 });
	const listFile = path.join(base, "manifest.json");
	const before = c.readJson(listFile, { files: {}, db: null });
	const gone = Object.keys(before.files).filter((p) => !Object.hasOwn(manifest.files, p) || (before.files[p] === null) !== (manifest.files[p] === null));
	for (const p of gone.sort().reverse()) {
		const f = path.join(base, p);
		if (before.files[p]) fs.rmSync(f, { force: true });
		else if (fs.existsSync(f) && !fs.readdirSync(f).length) fs.rmdirSync(f);
	}
	if (before.db && !manifest.db) fs.rmSync(path.join(base, "app.db"), { force: true });
	c.writeJson(listFile, manifest);
	for (const p of Object.keys(manifest.files).filter((x) => manifest.files[x] === null).sort()) fs.mkdirSync(path.join(base, p), { recursive: true, mode: 0o700 });
	const all = wanted(manifest);
	const todo = all.filter((w) => !isHere(base, w));
	c.needSpace(ctx, todo.reduce((n, w) => n + w.size, 0));
	c.say(`${all.length - todo.length} of ${all.length} files are here already, fetching ${todo.length} (${(todo.reduce((n, w) => n + w.size, 0) / 1e6).toFixed(1)} MB)`);
	if (todo.length) await download(ctx, o, todo, base);
	return todo.length;
}

const fetchManifest = async (ctx, o, modes) => checkManifest(await c.ask(ctx, o, "manifest"), modes);

module.exports = { fetchManifest, receive, wanted, isHere };
