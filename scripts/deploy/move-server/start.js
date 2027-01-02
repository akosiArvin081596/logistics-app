#!/usr/bin/env node
// The start guard: starts LogisX on this server only when the other server shows
// that its copy is stopped. LogisX sends emails, invoices and tracking by itself,
// so two running copies would send them twice. No answer means no start, and
// there is no option to skip the check.
//
//   node start.js --app=<production|staging> --account=<name> --other=<account>@<address> --key=<file> [--apply]
//   … --before-deploy   starts nothing: every check but the one of the code here,
//                       for when a deploy brings the code and starts LogisX
"use strict";

const fs = require("fs");
const http = require("http");
const path = require("path");
const c = require("./common.js");

function page(port, url) {
	return new Promise((resolve) => {
		const req = http.get({ host: "127.0.0.1", port, path: url, timeout: 5000 }, (res) => {
			let text = "";
			res.on("data", (d) => { text += d; });
			res.on("end", () => resolve(res.statusCode === 200 ? text : null));
			res.on("error", () => resolve(null));
		});
		req.on("timeout", () => req.destroy());
		req.on("error", () => resolve(null));
	});
}
// The same two checks as a deploy's: the API answers, and the page is the real
// one (without the client build every page is an error while the API answers).
const healthy = async (port) => await page(port, "/api/config/maintenance") !== null && /id="app"/.test(await page(port, "/") || "");

async function waitHealthy(ctx) {
	for (const until = Date.now() + ctx.healthMs; Date.now() < until;) {
		if (await healthy(ctx.port)) return true;
		await new Promise((r) => setTimeout(r, 500));
	}
	return false;
}

// Production's settings for pm2 are in the repo; staging has no file, so its
// fixed values are here. Its memory limit is set on the account, not in pm2.
function startCommand(ctx, known) {
	if (ctx.name === "production") return ["start", "ecosystem.config.js", "--only", ctx.pm2];
	return known ? ["start", ctx.pm2] : ["start", "server.js", "--name", ctx.pm2, "--interpreter", c.NODE];
}

// The other server's data is older than ours, or the same, when our history
// holds its last run. With data but no history it was never part of a copy.
function dataProblem(mine, other) {
	const last = other.history[other.history.length - 1];
	if (last !== undefined) return mine.includes(last) ? null : "the other server holds newer records. Copy them here first.";
	return other.hasData ? "no copy was made from the other server yet. Copy its data here first." : null;
}

function saveList(ctx, lists) {
	const others = c.otherDifferences(ctx, lists);
	if (others.length) throw new c.Stop(`LogisX runs, but pm2's list was NOT saved: ${others.length} other programs differ from the saved list. Run state.js, settle them, then run "pm2 save".`);
	c.pm2(ctx, ["save"]);
	c.say("pm2's list is saved, so a restart of the server brings LogisX back");
}

// A deploy or a person can start LogisX too, but that records no run. Without
// it, older data could later start on the other server: what it has now, or this
// server's own last export.
function recordStart(ctx, o, other, lists) {
	const last = c.history(ctx).pop();
	const made = c.readJson(path.join(ctx.work, "export", "manifest.json"), null);
	const given = [other.history, made?.mode === "final" ? made.history : []];
	const newRun = last !== undefined && given.some((ids) => ids[ids.length - 1] === last);
	const unsaved = !lists.saved.some((p) => p.name === ctx.pm2 && p.status !== "stopped");
	c.say("LogisX runs here already and is healthy");
	if (!newRun && !unsaved) return c.say("Nothing was changed.");
	if (!o.apply) {
		if (newRun) c.say("dry run: would record this start");
		if (unsaved) c.say("dry run: would save pm2's list");
		return c.say("Nothing was changed.");
	}
	c.makeWork(ctx);
	c.lock(ctx);
	if (newRun) {
		c.setHistory(ctx, [...c.history(ctx), c.newId()]);
		c.say("this start is recorded, so the other server can't start its older data");
	}
	if (unsaved) saveList(ctx, lists);
}

async function main(use) {
	const o = c.options(["other", "key", "before-deploy"]);
	if (o["before-deploy"] && o.apply) throw new c.Stop("--before-deploy only looks. It can't go with --apply.", 2);
	const ctx = c.context(o);
	c.checkAccount(o, ctx);
	use(ctx);
	const other = await c.ask(ctx, o, "state");
	if (other.stopped !== true || !Array.isArray(other.reasons) || other.reasons.length || !Array.isArray(other.history) || typeof other.hasData !== "boolean") {
		const why = Array.isArray(other.reasons) && other.reasons.length ? other.reasons.join("; ") : "its answer is not complete";
		throw new c.Stop(`the other server does not show that LogisX is stopped: ${why}.`);
	}
	c.say("the other server shows that LogisX is stopped there");
	if (fs.existsSync(c.placing(ctx))) throw new c.Stop("a copy was only half put in place here. Run copy.js --install again.");
	if (!fs.existsSync(path.join(ctx.dir, "app.db"))) throw new c.Stop("there is no database here. Copy the data first.");
	const problem = dataProblem(c.history(ctx), other);
	if (problem) throw new c.Stop(problem);
	if (!o["before-deploy"]) c.checkCode(ctx);

	const before = await c.look(ctx);
	const mine = before.lists.running.filter((p) => p.name === ctx.pm2);
	if (before.runs) {
		if (o["before-deploy"]) throw new c.Stop(`LogisX runs here already: ${before.reasons.join("; ")}.`);
		if (mine.some((p) => p.status === "online") && await healthy(ctx.port)) return recordStart(ctx, o, other, before.lists);
		throw new c.Stop(`LogisX is neither stopped nor healthy here: ${before.reasons.join("; ")}.`);
	}
	if (o["before-deploy"]) return c.say("ready for the deploy: the deploy brings the code and starts LogisX. Nothing was changed.");
	if (!o.apply) return c.say("dry run: would start LogisX here. Nothing was changed.");

	c.makeWork(ctx);
	c.lock(ctx);
	// Before the start, so that data written from now on always counts as newer.
	c.setHistory(ctx, [...c.history(ctx), c.newId()]);
	c.pm2(ctx, startCommand(ctx, mine.length > 0));
	if (!await waitHealthy(ctx)) throw new c.Stop("LogisX was started but is not healthy. See SWITCH.md, \"When the new copy is not healthy\".");
	c.say("LogisX is running here and healthy");
	saveList(ctx, before.lists);
}

if (require.main === module) c.run(main);
module.exports = { dataProblem };
