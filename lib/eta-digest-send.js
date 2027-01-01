"use strict";
// THE CHR ETA DIGEST'S SENDER (lib/eta-digest-job.js): one message, by SMTP from
// the company mailbox, on lib/auto-invoice-send.js createSmtpSender()'s pattern.
// It differs only where the digest needs it: an HTML and a plain-text part, and
// at most one Cc (the internal inbox). The envelope is exactly To plus that Cc,
// whatever the headers say; file and URL access are off; the Message-ID is the
// job's, recorded before the call. A failure rejects with { code, outcome }
// (smtpOutcome(): "refused" or "login" before the message, "unknown" after it may
// have gone), never the server's own text, which can carry an address.
//
// Pure except createSender(), which is handed nodemailer and opens a connection
// only when its sender is called.

const crypto = require("crypto");
const rules = require("./auto-invoice-rules");
const { smtpOutcome, SMTP_TIMEOUTS } = require("./auto-invoice-send");

const FROM_NAME = "LogisX Dispatch Operations";
const CC_MAX = 1;
const TEXT_MAX = 200000;

// A Message-ID on the mailbox's own domain, unique to one send.
function newMessageId(user) {
	const at = String(user || "").lastIndexOf("@");
	const domain = at >= 0 ? String(user).slice(at + 1).toLowerCase() : "";
	return `<${crypto.randomUUID()}.eta-digest@${/^[a-z0-9.-]{1,128}$/.test(domain) ? domain : "logisx.invalid"}>`;
}

// One plain address, exactly as written: no display name, list, angle brackets
// or line break.
function plainAddress(v) {
	return typeof v === "string" && v.length > 0 && rules.normalizeEmail(v) === v;
}

const MESSAGE_ID_RE = /^<[A-Za-z0-9.-]{1,80}@[a-z0-9.-]{1,128}>$/;

// The message's own shape, before any connection: null when it may go, else the
// check that failed.
function messageRefusal({ user, pass, to, cc = [], subject, html, text, messageId } = {}) {
	if (!plainAddress(user) || typeof pass !== "string" || !pass) return "MAILBOX";
	if (!plainAddress(to)) return "RECIPIENT";
	if (!Array.isArray(cc) || cc.length > CC_MAX || !cc.every(plainAddress)) return "RECIPIENT";
	const all = [to, ...cc].map((a) => a.toLowerCase());
	if (new Set(all).size !== all.length) return "RECIPIENT";
	if (typeof subject !== "string" || !subject || /[\r\n]/.test(subject) || subject.length > 300) return "CONTENT";
	if (typeof html !== "string" || !html || html.length > TEXT_MAX || typeof text !== "string" || !text || text.length > TEXT_MAX) return "CONTENT";
	if (typeof messageId !== "string" || !MESSAGE_ID_RE.test(messageId)) return "MESSAGE_ID";
	return null;
}

const safeCode = (e) => {
	const c = e && e.code;
	return typeof c === "string" && /^[A-Za-z0-9_]{1,40}$/.test(c) ? c : "ERROR";
};

// The sender the job is given. Resolves { ok: true }; rejects with { code,
// outcome }.
function createSender({ nodemailer } = {}) {
	return async function sendDigestMail(message = {}) {
		const m = message && typeof message === "object" ? message : {};
		const refused = nodemailer ? messageRefusal(m) : "SEND_SETUP";
		if (refused) throw Object.assign(new Error("digest send not set up"), { code: refused === "SEND_SETUP" ? refused : `SEND_${refused}`, outcome: "refused" });
		const cc = Array.isArray(m.cc) ? m.cc : [];
		const transport = nodemailer.createTransport({ service: "gmail", auth: { user: m.user, pass: m.pass }, ...SMTP_TIMEOUTS });
		let phase = "verify";
		try {
			// Connect and log in on a connection that carries no message, so a
			// failure there is known to come before it.
			await transport.verify();
			phase = "send";
			const mail = {
				from: { name: FROM_NAME, address: m.user },
				to: m.to,
				subject: m.subject,
				html: m.html,
				text: m.text,
				messageId: m.messageId,
				// Exactly these recipients on the envelope, whatever the headers say.
				envelope: { from: m.user, to: [m.to, ...cc] },
				disableFileAccess: true,
				disableUrlAccess: true,
			};
			if (cc.length) mail.cc = cc.slice();
			await transport.sendMail(mail);
			return { ok: true };
		} catch (e) {
			throw Object.assign(new Error("digest send failed"), { code: safeCode(e), outcome: smtpOutcome(e, phase) });
		} finally {
			try {
				transport.close();
			} catch {
				// closing a transport that never opened
			}
		}
	};
}

module.exports = {
	FROM_NAME,
	CC_MAX,
	newMessageId,
	plainAddress,
	messageRefusal,
	createSender,
};
