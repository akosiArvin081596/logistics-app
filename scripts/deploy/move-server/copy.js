#!/usr/bin/env node
// Runs on the server being copied to. Fetches the other server's export into
// backups/move/incoming, compares all of it, and with --install puts it in place.
//
//   node copy.js --app=<production|staging> --account=<name> --other=<account>@<address> --key=<file> [--install] [--apply]
//   … --check   only compares what was fetched earlier; changes nothing
//
// Nothing is overwritten: what was in place moves to backups/move/aside/<time>.
"use strict";

const fs = require("fs");
const path = require("path");
const c = require("./common.js");
const { fetchManifest, receive, wanted, isHere } = require("./receive.js");

const DB_FILES = ["app.db", "app.db-wal", "app.db-shm"];

// A file this server had before keeps the mode it had here; a new one is for
// its owner only, whatever it was on the other server.
const wantedMode = (earlier, isFolder) => (earlier === undefined ? (isFolder ? 0o700 : 0o600) : earlier & 0o777);

// Owner or mode that is not as it should be. `uid` is the account LogisX runs as.
function wrongAccess(entries, uid) {
	return entries.filter((e) => e.uid !== uid || (e.mode & 0o777) !== e.want).map((e) => e.name);
}

// The app adds files of its own later, so the folder itself must keep others out.
function checkFolder(mode, uid) {
	if (uid !== 0 && mode & 0o007) throw new c.Stop("other accounts can enter the app's folder. Close it first (chmod o-rwx).");
}

function alreadyInPlace(ctx, manifest) {
	// The other server may have run again without changing its data. Its last run
	// must be known here; a run of this server's own may stand behind it.
	if (!c.history(ctx).includes(manifest.history[manifest.history.length - 1])) return false;
	const wal = fs.statSync(path.join(ctx.dir, "app.db-wal"), { throwIfNoEntry: false });
	if (fs.existsSync(c.placing(ctx)) || c.dataCommit(ctx) !== manifest.commit || (wal && wal.size) || !isHere(ctx.dir, { name: "app.db", size: manifest.db.size, sha: manifest.db.sha })) return false;
	return Object.values(c.diffFiles(manifest.files, ctx.dir).bad).every((l) => !l.length);
}

function checkInstall(ctx, manifest) {
	checkFolder(fs.statSync(ctx.dir).mode, process.getuid());
	const last = c.history(ctx).pop();
	if (last && !manifest.history.includes(last)) throw new c.Stop("this server holds newer records than the copy. Copy in the other direction first.");
}

function install(ctx, manifest, base) {
	const aside = path.join(ctx.work, "aside", new Date().toISOString().replace(/[:.]/g, "-"));
	fs.mkdirSync(aside, { recursive: true, mode: 0o700 });
	// Until this marker is gone, start.js refuses: the data may be half old, half new.
	fs.writeFileSync(c.placing(ctx), "", { mode: 0o600 });
	const moved = [...DB_FILES, ...c.TREES].filter((n) => fs.existsSync(path.join(ctx.dir, n)));
	for (const n of moved) fs.renameSync(path.join(ctx.dir, n), path.join(aside, n));

	const names = [...Object.keys(manifest.files), "app.db"];
	const earlier = (n) => fs.lstatSync(path.join(aside, n), { throwIfNoEntry: false })?.mode;
	const wants = new Map(names.map((n) => [n, wantedMode(earlier(n), manifest.files[n] === null)]));
	for (const n of names) fs.chmodSync(path.join(base, n), wants.get(n));
	for (const n of [...c.TREES, "app.db"]) if (fs.existsSync(path.join(base, n))) fs.renameSync(path.join(base, n), path.join(ctx.dir, n));

	const wrong = wrongAccess(names.map((name) => ({ name, want: wants.get(name), ...pick(fs.lstatSync(path.join(ctx.dir, name))) })), process.getuid());
	if (wrong.length) {
		c.details(ctx, "wrong owner or access", wrong);
		throw new c.Stop(`${wrong.length} files have the wrong owner or access. LogisX will not start until this is settled.`);
	}
	// Kept for start.js. Not checked here: on the way back the data comes before the code.
	c.setDataCommit(ctx, manifest.commit);
	c.setHistory(ctx, manifest.history);
	fs.rmSync(c.placing(ctx));
	fs.rmSync(base, { recursive: true });
	c.say(`in place. ${moved.length ? "What was here before is kept in backups/move/aside." : "There was nothing here before."}`);
}
const pick = ({ uid, mode }) => ({ uid, mode });

async function main(use) {
	const o = c.options(["other", "key", "install", "check"]);
	if (o.check && (o.apply || o.install)) throw new c.Stop("--check goes alone.", 2);
	const ctx = c.context(o);
	c.checkAccount(o, ctx);
	use(ctx);
	const base = path.join(ctx.work, "incoming");
	if (o.check) {
		const manifest = c.readJson(path.join(base, "manifest.json"), null);
		if (!manifest || manifest.app !== ctx.name) throw new c.Stop("nothing was fetched here yet.");
		const n = c.compare(ctx, manifest, base);
		if (n) throw new c.Stop(`${n} mismatches. The names are in details.log in the work folder.`);
		return c.say("everything matches");
	}

	const manifest = await fetchManifest(ctx, o, o.install ? ["final"] : ["ahead", "final"]);
	if (o.install) {
		const { runs, reasons } = await c.look(ctx);
		if (runs) throw new c.Stop(`LogisX is not stopped here: ${reasons.join("; ")}.`);
		if (alreadyInPlace(ctx, manifest)) return c.say("this copy is in place already. Nothing was changed.");
		checkInstall(ctx, manifest);
	}
	if (!o.apply) {
		const todo = wanted(manifest).filter((w) => !isHere(base, w));
		return c.say(`dry run: would fetch ${todo.length} of ${wanted(manifest).length} files and compare them${o.install ? ", then put them in place" : ""}. Nothing was written.`);
	}
	c.makeWork(ctx);
	c.lock(ctx);
	await receive(ctx, o, manifest, base);
	const n = c.compare(ctx, manifest, base);
	if (n) throw new c.Stop(`${n} mismatches. Nothing was put in place. The names are in details.log in the work folder.`);
	c.say("everything matches");
	if (!o.install) return;
	if ((await c.look(ctx)).runs) throw new c.Stop("LogisX was started here in the meantime. Nothing was put in place.");
	install(ctx, manifest, base);
}

if (require.main === module) c.run(main);
module.exports = { wantedMode, wrongAccess, checkFolder };
