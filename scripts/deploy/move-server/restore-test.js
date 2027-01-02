#!/usr/bin/env node
// Runs on the new server: restores the newest nightly copy and the upload
// folders into backups/move/restore-test, compares everything and says how long
// it took. It never starts LogisX and never touches the app's own data.
//
//   node restore-test.js --app=<production|staging> --account=<name> --other=<account>@<address> --key=<file> [--apply]
"use strict";

const path = require("path");
const c = require("./common.js");
const { fetchManifest, receive, wanted } = require("./receive.js");

async function main(use) {
	const o = c.options(["other", "key"]);
	const ctx = c.context(o);
	c.checkAccount(o, ctx);
	use(ctx);
	const { runs, reasons } = await c.look(ctx);
	if (runs) throw new c.Stop(`LogisX runs on this server, so no restore test: ${reasons.join("; ")}.`);
	const manifest = await fetchManifest(ctx, o, ["nightly"]);
	if (!o.apply) return c.say(`dry run: would restore ${wanted(manifest).length} files into a folder of their own and compare them. Nothing was written.`);

	c.makeWork(ctx);
	c.lock(ctx);
	const base = path.join(ctx.work, "restore-test");
	const t0 = Date.now();
	const fetched = await receive(ctx, o, manifest, base);
	const t1 = Date.now();
	const n = c.compare(ctx, manifest, base);
	c.say(`fetching took ${Math.round((t1 - t0) / 1000)} seconds, comparing ${Math.round((Date.now() - t1) / 1000)} seconds`);
	if (fetched < wanted(manifest).length) c.say("part of it was here from an earlier run, so the time is not that of a full restore");
	if (n) throw new c.Stop(`${n} mismatches. The names are in details.log in the work folder.`);
	c.say("the restore test passed. LogisX was not started.");
}

c.run(main);
