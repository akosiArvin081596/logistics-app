// When Google refuses the app's Gemini key, every Gemini feature stops at once: emailed rate
// cons, a rate con dropped on the board, receipt scans, invoice drafts. This tells Super Admins
// and Dispatchers that it happened and why, and again when it is over.
//
// One tracker per process, fed by lib/gemini-errors.js (onGeminiOutcome). notify() gets a
// notice to store and send; status() is what the dashboard banner shows while it lasts.
// The texts are fixed per cause and never quote Google's message, which can carry project
// numbers. Pure: time and notify are injected.
"use strict";

const REPEAT_MS = 6 * 60 * 60 * 1000;
const UNAVAILABLE_TYPE = "ai-unavailable";
const RESTORED_TYPE = "ai-restored";

const STOPS = "Until it's fixed, emailed rate cons don't become loads, dropping a rate con on the board fails, "
	+ "and receipt scans and invoice drafts need manual entry.";
const MEANWHILE = "Meanwhile a Super Admin can enter loads by hand under New Job.";

const CAUSES = Object.freeze({
	billing: {
		title: "Google Gemini needs a billing payment",
		why: "the AI Studio billing account has an outstanding balance",
		fix: "A Super Admin pays it at aistudio.google.com/billing.",
	},
	key: {
		title: "Google Gemini rejects the app's key",
		why: "the app's API key is revoked, wrong or restricted",
		fix: "The key on the server (GEMINI_API_KEY) needs replacing.",
	},
	quota: {
		title: "Google Gemini's quota is used up",
		why: "the app's quota or rate limit is used up",
		fix: "It comes back when the quota resets, or a Super Admin raises it in AI Studio.",
	},
	access: {
		title: "Google Gemini refuses the app",
		why: "the Google project behind the app's key was refused (the API may be off, or the account suspended)",
		fix: "A Super Admin checks the project in AI Studio.",
	},
});

function causeOf(err) {
	return err && Object.prototype.hasOwnProperty.call(CAUSES, err.outage) ? err.outage : "access";
}

function textFor(cause) {
	const c = CAUSES[cause];
	return { title: c.title, body: `Google is refusing the app's AI requests: ${c.why}. ${STOPS} ${c.fix} ${MEANWHILE}` };
}

const RESTORED = Object.freeze({
	type: RESTORED_TYPE,
	cause: "",
	title: "Google Gemini is working again",
	body: "Rate cons, receipt scans and invoice drafts are read again. Drop any rate con from the missing-rate-con notice onto the Job Board.",
});

function createGeminiOutage({ now = Date.now, notify = () => {}, repeatMs = REPEAT_MS } = {}) {
	let down = null; // { cause, since, lastRefusedAt, notifiedAt } while Google refuses

	function failed(err) {
		if (!err || err.kind !== "unavailable") return;
		const cause = causeOf(err);
		const t = now();
		if (!down || down.cause !== cause) {
			down = { cause, since: t, lastRefusedAt: t, notifiedAt: t };
			notify({ type: UNAVAILABLE_TYPE, cause, ...textFor(cause) });
			return;
		}
		down.lastRefusedAt = t;
		// Still down after a whole shift: say it once more, never on every call.
		if (t - down.notifiedAt >= repeatMs) {
			down.notifiedAt = t;
			notify({ type: UNAVAILABLE_TYPE, cause, ...textFor(cause) });
		}
	}

	function answered() {
		if (!down) return;
		down = null;
		notify({ ...RESTORED });
	}

	// null while Gemini answers; the banner's fields while it refuses.
	function status() {
		if (!down) return null;
		return {
			cause: down.cause,
			since: new Date(down.since).toISOString(),
			lastRefusedAt: new Date(down.lastRefusedAt).toISOString(),
			...textFor(down.cause),
		};
	}

	return { failed, answered, status };
}

module.exports = { createGeminiOutage, CAUSES, REPEAT_MS, UNAVAILABLE_TYPE, RESTORED_TYPE };
