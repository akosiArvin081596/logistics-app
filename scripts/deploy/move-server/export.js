#!/usr/bin/env node
// Runs on the server being copied from. Lists the upload folders (size and
// sha256 of every file) and makes a safe copy of the database beside the list.
//
//   node export.js --app=<production|staging> --account=<name> --mode=<mode> [--apply]
//     ahead    the folders only, while LogisX runs
//     nightly  the folders and the newest nightly copy of the database
//     final    the folders and the database, only while LogisX is stopped
"use strict";

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { execFileSync } = require("child_process");
const { pipeline } = require("stream/promises");
const c = require("./common.js");
const { rowCounts } = require("../../replica/remote/manifest.js");

const NIGHTLY = /^app\.db\.(\d{8}_\d{6})(\.gz)?$/;

function newestNightly(ctx) {
	const dir = path.join(ctx.dir, "backups");
	const name = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((n) => NIGHTLY.test(n)).sort().pop();
	if (!name) throw new c.Stop("there is no nightly copy of the database here.");
	return { file: path.join(dir, name), stamp: name.match(NIGHTLY)[1], zipped: name.endsWith(".gz") };
}

async function unpackNightly(from, to) {
	const steps = [fs.createReadStream(from.file), ...(from.zipped ? [zlib.createGunzip()] : []), fs.createWriteStream(to, { mode: 0o600 })];
	try { await pipeline(steps); } catch (e) {
		if (/^Z_/.test(e.code || "")) throw new c.Stop("the newest nightly copy can't be unpacked.");
		throw e;
	}
}

// scripts/backup-db.js reads the database without changing it, its side file included.
function snapshot(ctx, dir) {
	const live = path.join(ctx.dir, "app.db");
	try {
		execFileSync(process.execPath, [path.join(__dirname, "..", "..", "backup-db.js"), "--db", live, "--out", dir, "--no-gzip"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	} catch (e) {
		c.details(ctx, "the database copy failed", [String(e.stderr || e.message)]);
		throw new c.Stop("the database could not be copied safely.");
	}
	return path.join(dir, fs.readdirSync(dir).find((n) => NIGHTLY.test(n)));
}

async function main(use) {
	const o = c.options(["mode"]);
	if (!["ahead", "nightly", "final"].includes(o.mode)) throw new c.Stop("say which kind: --mode=ahead, --mode=nightly or --mode=final.", 2);
	const ctx = c.context(o);
	c.checkAccount(o, ctx);
	use(ctx);
	const started = Date.now();
	const live = path.join(ctx.dir, "app.db");
	if (o.mode === "final") {
		if (!fs.existsSync(live)) throw new c.Stop("there is no database here.");
		const { reasons } = await c.look(ctx);
		if (reasons.length) throw new c.Stop(`LogisX is not stopped here: ${reasons.join("; ")}.`);
		if (fs.existsSync(c.placing(ctx))) throw new c.Stop("a copy was only half put in place here. Finish that first.");
	}
	const commit = c.commitHere(ctx);
	const nightly = o.mode === "nightly" ? newestNightly(ctx) : null;
	if (nightly) c.say(`nightly copy of ${nightly.stamp}`);
	if (!o.apply) return c.say(`dry run: would make a ${o.mode} export of ${ctx.name}. Nothing was written.`);

	c.makeWork(ctx);
	c.lock(ctx);
	if (o.mode !== "ahead") c.needSpace(ctx, 2 * fs.statSync(live).size);
	const dir = path.join(ctx.work, "export");
	const fresh = path.join(ctx.work, "export.new");
	fs.rmSync(fresh, { recursive: true, force: true });
	fs.mkdirSync(fresh, { mode: 0o700 });

	const { files, odd } = c.listFiles(ctx.dir);
	if (odd.length) {
		c.details(ctx, "not plain files or folders", odd);
		throw new c.Stop(`${odd.length} entries are not plain files or folders with a readable name. See details.log.`);
	}
	let db = null;
	if (o.mode !== "ahead") {
		const copy = path.join(fresh, "app.db");
		if (nightly) await unpackNightly(nightly, copy);
		else {
			const made = path.join(fresh, "made");
			fs.renameSync(snapshot(ctx, made), copy);
			fs.rmSync(made, { recursive: true, force: true });
		}
		const facts = c.readCopy(copy);
		if (!facts) throw new c.Stop("the copy of the database is damaged.");
		if (o.mode === "final" && JSON.stringify(rowCounts(require("better-sqlite3"), live)) !== JSON.stringify(facts.tables)) throw new c.Stop("the copy does not hold the same rows as the database.");
		db = { size: fs.statSync(copy).size, sha: c.sha256(copy), ...facts };
	}
	// Listing and copying take minutes, and a start in that time would change both.
	if (o.mode === "final" && (await c.look(ctx)).reasons.length) throw new c.Stop("LogisX was started here in the meantime. Stop it, then run this again.");
	if (o.mode === "final" && !c.history(ctx).length) c.setHistory(ctx, [c.newId()]);
	c.writeJson(path.join(fresh, "manifest.json"), { format: 1, app: ctx.name, machine: c.machine(ctx), mode: o.mode, commit, id: c.newId(), history: c.history(ctx), db, files });
	fs.rmSync(dir, { recursive: true, force: true });
	fs.renameSync(fresh, dir);
	const list = Object.values(files).filter(Boolean);
	c.say(`${o.mode} export of ${ctx.name} is ready: ${list.length} files, ${(list.reduce((n, f) => n + f.size, 0) / 1e6).toFixed(1)} MB`);
	if (db) c.say(`database: ${(db.size / 1e6).toFixed(1)} MB, ${Object.keys(db.tables).length} tables, ${Object.values(db.tables).reduce((a, b) => a + b, 0)} rows`);
	c.say(`took ${Math.round((Date.now() - started) / 1000)} seconds`);
}

c.run(main);
