#!/usr/bin/env node
// What the temporary key can do on the server being copied from: three fixed
// requests, all read-only. ssh runs this whatever the other side asks for
// (command="…" in authorized_keys, SWITCH.md), and the request arrives as text.
//
//   node door.js --app=<production|staging>
"use strict";

const fs = require("fs");
const path = require("path");
const { pipeline } = require("stream/promises");
const c = require("./common.js");

// A file is sent only if the manifest lists it and no link leads elsewhere.
function openListed(ctx, manifest, name) {
	const isDb = name === "app.db";
	if (!isDb && !manifest.files[name]) return null;
	if (isDb && !manifest.db) return null;
	const file = isDb ? path.join(ctx.work, "export", "app.db") : path.join(ctx.dir, name);
	const top = isDb ? ctx.work : ctx.dir;
	try {
		if (fs.realpathSync(path.dirname(file)) !== path.join(fs.realpathSync(top), path.relative(top, path.dirname(file)))) return null;
		return fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
	} catch (e) {
		if (["ENOENT", "ELOOP", "ENOTDIR"].includes(e.code)) return null;
		throw e;
	}
}

async function sendFiles(ctx, manifest) {
	const asked = [];
	for await (const d of process.stdin) asked.push(d);
	const wants = JSON.parse(Buffer.concat(asked).toString());
	for (const [i, [name, offset]] of wants.entries()) {
		const size = name === "app.db" ? manifest.db?.size : manifest.files[name]?.size;
		const fd = openListed(ctx, manifest, name);
		if (fd === null || !Number.isInteger(offset) || offset < 0 || offset > size || fs.fstatSync(fd).size < size) {
			if (fd !== null) fs.closeSync(fd);
			process.stdout.write(`${JSON.stringify({ n: i, gone: true })}\n`);
			continue;
		}
		const bytes = size - offset;
		process.stdout.write(`${JSON.stringify({ n: i, bytes })}\n`);
		if (!bytes) { fs.closeSync(fd); continue; }
		const src = fs.createReadStream(null, { fd, start: offset, end: size - 1 });
		await pipeline(src, process.stdout, { end: false });
		if (src.bytesRead !== bytes) throw new Error("a file became shorter while it was sent");
	}
	process.stdout.write(`${JSON.stringify({ end: true })}\n`);
}

async function main() {
	const o = c.options([]);
	const ctx = c.context(o);
	const request = process.env.SSH_ORIGINAL_COMMAND;
	if (request === "state") {
		const { reasons } = await c.look(ctx);
		// A half-placed copy was never started, so it holds no data of its own.
		const hasData = fs.existsSync(path.join(ctx.dir, "app.db")) && !fs.existsSync(c.placing(ctx));
		process.stdout.write(JSON.stringify({ app: ctx.name, machine: c.machine(ctx), stopped: reasons.length === 0, reasons, history: c.history(ctx), hasData }));
		return;
	}
	if (request !== "manifest" && request !== "files") throw new c.Stop("this key can't do that.");
	const manifest = c.readJson(path.join(ctx.work, "export", "manifest.json"), null);
	if (!manifest || manifest.app !== ctx.name) throw new c.Stop("there is no export here.");
	if (request === "manifest") process.stdout.write(JSON.stringify(manifest));
	else await sendFiles(ctx, manifest);
}

c.run(main);
