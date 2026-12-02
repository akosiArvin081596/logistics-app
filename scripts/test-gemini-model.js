#!/usr/bin/env node
/**
 * One Gemini model setting for the whole app (lib/gemini-model.js).
 *
 *   §1 the lib: unset, empty or blank answers the default; a set value is used,
 *      trimmed; GEMINI_AI_MODEL alone changes nothing; the setting's name stays
 *      GEMINI_OCR_MODEL, which the ops key check reads
 *   §2 source: every Gemini caller takes its model from the lib, and none of them
 *      names a model of its own; expense-ai no longer reads GEMINI_AI_MODEL
 *
 * LOGISX_ROOT points the runner at another checkout (a base copy, to show it
 * fails there). No server, no network.
 * Run: node scripts/test-gemini-model.js
 */

"use strict";

const fs = require("fs");
const path = require("path");
const { serverSource } = require("./lib/server-source");

const ROOT = path.resolve(process.env.LOGISX_ROOT || path.join(__dirname, ".."));

let failures = 0;
function ok(label, cond, detail) {
	if (cond) {
		console.log(`  ok   ${label}`);
	} else {
		failures++;
		console.log(`  FAIL ${label}${detail === undefined ? "" : ` (${typeof detail === "string" ? detail : JSON.stringify(detail)})`}`);
	}
}
function eq(label, got, want) {
	ok(`${label} = ${JSON.stringify(want)}`, JSON.stringify(got) === JSON.stringify(want), { got });
}

console.log(`§1 lib/gemini-model.js (${ROOT})`);
let lib = null;
try {
	lib = require(path.join(ROOT, "lib", "gemini-model.js"));
} catch (e) {
	ok("§1 lib/gemini-model.js loads", false, e.code || e.message);
}
if (lib) {
	const { geminiModel, GEMINI_MODEL_SETTING, DEFAULT_GEMINI_MODEL } = lib;
	eq("§1 the setting's name", GEMINI_MODEL_SETTING, "GEMINI_OCR_MODEL");
	eq("§1 the default", DEFAULT_GEMINI_MODEL, "gemini-3.5-flash");
	eq("§1 unset", geminiModel({}), "gemini-3.5-flash");
	eq("§1 set", geminiModel({ GEMINI_OCR_MODEL: "made-up-model-7" }), "made-up-model-7");
	eq("§1 whitespace trimmed", geminiModel({ GEMINI_OCR_MODEL: "  made-up-model-7\n" }), "made-up-model-7");
	eq("§1 empty string", geminiModel({ GEMINI_OCR_MODEL: "" }), "gemini-3.5-flash");
	eq("§1 blank", geminiModel({ GEMINI_OCR_MODEL: "   " }), "gemini-3.5-flash");
	eq("§1 GEMINI_AI_MODEL alone has no effect", geminiModel({ GEMINI_AI_MODEL: "made-up-ai-model" }), "gemini-3.5-flash");
	eq("§1 GEMINI_AI_MODEL beside the setting has no effect", geminiModel({ GEMINI_AI_MODEL: "made-up-ai-model", GEMINI_OCR_MODEL: "made-up-model-7" }), "made-up-model-7");
	const saved = process.env.GEMINI_OCR_MODEL;
	process.env.GEMINI_OCR_MODEL = "made-up-from-process";
	eq("§1 no argument reads process.env", geminiModel(), "made-up-from-process");
	if (saved === undefined) delete process.env.GEMINI_OCR_MODEL;
	else process.env.GEMINI_OCR_MODEL = saved;
	ok("§1 the lib requires nothing (the ops check loads it alone)", !/\brequire\s*\(/.test(fs.readFileSync(path.join(ROOT, "lib", "gemini-model.js"), "utf8")));
}

console.log("§2 every Gemini caller reads the one setting");
const MODEL_LITERAL_RE = /gemini-\d/;
const literalLines = (text) => text.split("\n").map((l, i) => [i + 1, l]).filter(([, l]) => MODEL_LITERAL_RE.test(l)).map(([n]) => n);
let server = null;
try {
	server = serverSource({ root: ROOT });
} catch {
	server = null;
}
ok("§2 the server source reads", server !== null);
if (server !== null) {
	const literals = literalLines(server);
	ok(`§2 the server names no Gemini model (lines: ${literals.join(", ") || "none"})`, literals.length === 0);
	ok("§2 the server requires the setting's lib", /require\("\.\/lib\/gemini-model"\)/.test(server));
	const decl = server.split("\n").filter((l) => /^const GEMINI_OCR_MODEL = /.test(l));
	eq("§2 the server declares GEMINI_OCR_MODEL once, from the lib with process.env", decl, ['const GEMINI_OCR_MODEL = require("./lib/gemini-model").geminiModel(process.env);']);
}
const CALLERS = [
	["lib/receipt-ocr.js", /require\("\.\/gemini-model"\)/],
	["lib/expense-ai.js", /require\("\.\/gemini-model"\)/],
	["lib/driver-instructions-runtime.js", /require\("\.\/gemini-model"\)/],
	["scripts/repair-job-tracking-addresses.js", /require\(path\.join\(ROOT, "lib", "gemini-model\.js"\)\)/],
];
const read = (rel) => {
	try {
		return fs.readFileSync(path.join(ROOT, rel), "utf8");
	} catch {
		return null;
	}
};
for (const [rel, requireRe] of CALLERS) {
	const text = read(rel);
	ok(`§2 ${rel} exists`, text !== null);
	if (text === null) continue;
	const literals = literalLines(text);
	ok(`§2 ${rel} names no Gemini model (lines: ${literals.join(", ") || "none"})`, literals.length === 0);
	ok(`§2 ${rel} requires the setting's lib`, requireRe.test(text));
}
const expenseAi = read("lib/expense-ai.js");
if (expenseAi !== null) ok("§2 lib/expense-ai.js no longer reads GEMINI_AI_MODEL", !/GEMINI_AI_MODEL/.test(expenseAi));
for (const rel of ["lib/receipt-ocr.js", "lib/expense-ai.js"]) {
	const text = read(rel);
	if (text !== null) ok(`§2 ${rel} reads the model through geminiModel(process.env)`, /model: geminiModel\(process\.env\),/.test(text));
}

if (failures) {
	console.log(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("\nall passed");
