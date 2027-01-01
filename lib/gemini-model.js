// The one Gemini model setting. Every Gemini caller in the app, and the ops key
// check that requires this file on the server, read the model here, so they can
// never disagree. Pure: no requires, reads only the env object it is given.

"use strict";

const GEMINI_MODEL_SETTING = "GEMINI_OCR_MODEL";
const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash";

function geminiModel(env = process.env) {
	return String(env[GEMINI_MODEL_SETTING] ?? "").trim() || DEFAULT_GEMINI_MODEL;
}

module.exports = { GEMINI_MODEL_SETTING, DEFAULT_GEMINI_MODEL, geminiModel };
