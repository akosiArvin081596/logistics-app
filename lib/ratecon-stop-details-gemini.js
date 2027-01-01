// The rate-con stop details' own Gemini call: its prompt and schema (lib/ratecon-stop-details.js), one
// attempt, cut at `timeoutMs`. Separate from the 24-field extraction (server.js runRateConGemini()),
// whose request it never touches. Every reader of a rate con's stop details uses this one call, so they
// all ask Gemini the same way.
//
//   const read = createStopDetailsReader({ fetch, apiKey, model, onUnavailable });
//   const details = await read(base64, { timeoutMs });   // bounded details, or null when none
//
// It throws on any failure (lib/gemini-errors.js shapes a refused answer); `onUnavailable(err)` hears a
// refused key or a spent quota first. The answer is bounded (normalizeStopDetails()) but not masked:
// the caller masks it with the load's deny-list context before keeping or showing it.
"use strict";

const { geminiFailure, geminiAnswered } = require("./gemini-errors");
const sd = require("./ratecon-stop-details");

const MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models/";

function createStopDetailsReader({ fetch, apiKey, model, onUnavailable } = {}) {
	if (typeof fetch !== "function") throw new Error("ratecon-stop-details-gemini: needs fetch");
	const heard = typeof onUnavailable === "function" ? onUnavailable : () => {};

	async function readStopDetails(base64, { timeoutMs } = {}) {
		if (!apiKey || !model) throw Object.assign(new Error("stop details: no Gemini key or model"), { code: "GEMINI_NOT_SET" });
		if (typeof base64 !== "string" || !base64) throw Object.assign(new Error("stop details: no PDF"), { code: "NO_PDF" });
		const ms = Math.min(sd.GEMINI_CALL.timeoutMs, Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : sd.GEMINI_CALL.timeoutMs);
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), ms);
		try {
			// The key in a header, never the URL, so no log line or error that quotes the URL holds it.
			const resp = await fetch(`${MODELS_URL}${encodeURIComponent(model)}:generateContent`, {
				method: "POST",
				headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
				body: JSON.stringify(sd.geminiRequestBody(base64)),
				signal: controller.signal,
			});
			if (!resp.ok) {
				throw geminiFailure(resp.status, await resp.text().catch(() => ""));
			}
			geminiAnswered();
			return sd.readGeminiAnswer(await resp.json());
		} catch (err) {
			if (err && err.kind === "unavailable") {
				try { heard(err); } catch { /* a listener that fails never changes the failure */ }
			}
			throw err;
		} finally {
			clearTimeout(timer);
		}
	}

	return readStopDetails;
}

module.exports = { createStopDetailsReader, MODELS_URL };
