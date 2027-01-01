#!/usr/bin/env node
"use strict";
/**
 * The STAGING GATE on deploy-drift.yml's heal. Runs ON THE GITHUB RUNNER.
 *
 * WHY IT EXISTS
 * -------------
 * deploy.yml lets production take a push only after staging went green
 * (`needs: staging`). A drift heal must honour the same prerequisite, and the
 * box cannot see staging's verdict. So before any heal, this asks GitHub one
 * question: did THIS EXACT commit pass the `staging` job of a push-triggered
 * Deploy run? Only "yes" heals. Every other answer is a state of its own, and
 * every one of them is FAIL-CLOSED. None heals, and all but "still running"
 * and "staging never reached the VPS" raise an alarm.
 *
 * "Staging never reached the VPS" is the one "no" that is not a verdict at
 * all: the runner could not open an ssh connection, so staging neither
 * deployed nor rejected the commit. That Deploy run is re-run on new runners
 * instead (action `rerun`), up to MAX_RERUN_ATTEMPT times, and staging still
 * decides: the re-run deploys and smoke-checks staging first, and production
 * follows only if it passes.
 *
 * It also owns the state → action table, so the workflow YAML only branches
 * on one value (`action`) and the table is unit-tested
 * (scripts/test-drift-gate.js) instead of spread across `if:` expressions.
 *
 * USAGE (deploy-drift.yml)
 *   BOX_STATE=<state from remote-drift-check.sh> TARGET_SHA=<origin/main sha>
 *   GITHUB_REPOSITORY=owner/repo
 *   GITHUB_TOKEN=<workflow token, actions: read + checks: read>
 *   node scripts/deploy/drift-gate.js
 * Prints DRIFT_STATE / DRIFT_ACTION / GATE_VERDICT / GATE_DETAIL lines (plus
 * GATE_URL / GATE_RUN_ID / GATE_RUN_ATTEMPT when known) and, when
 * $GITHUB_OUTPUT is set, appends state, action, verdict, detail, url, hint,
 * run_id and run_attempt.
 */

// lookupStaging() also gates a manual production deploy
// (scripts/deploy/dispatch-gate.js), so the same verdict decides both.
// ⚠️ deploy.yml's staging job is looked up BY NAME. Renaming it (the `name:`,
// not the job id) makes every heal fail closed as unverified until this moves
// with it. scripts/test-drift-gate.js pins the two together.
const DEPLOY_WORKFLOW_FILE = "deploy.yml";
const STAGING_JOB_NAME = "staging";

const SHA_RE = /^[0-9a-f]{40}$/;

// ⚠️ How a staging job that NEVER REACHED THE VPS is told apart from one that
// failed for real. scripts/deploy/ssh-retry.sh prints this ::error:: line only
// after every one of its transport retries has failed, so a staging job whose
// deploy or smoke script actually said no never carries it and still alarms.
// Either rule is enough:
//   - the title, which ssh-retry.sh prints from 2026-09-24 on;
//   - the message prefix, because before that ssh-retry.sh printed the SAME
//     message without a title, and runs from then must classify too.
// scripts/test-deploy-scripts.js runs ssh-retry.sh and feeds the line it
// prints back through neverReachedVps(), so the two cannot drift apart.
// deploy-rerun.yml's classifier matches the same title and prefix, pinned to
// these two by scripts/test-drift-gate.js §10.
// An annotation is a hint, not proof; that is enough here because acting on
// it only ever re-runs the Deploy run, a bounded number of times, and every
// re-run still goes through staging before production.
const UNREACHED_TITLE = "VPS unreachable";
const UNREACHED_MESSAGE_PREFIX = "ssh failed to connect after ";

// The last attempt of a Deploy run that may be re-run, so a run has at most 4.
// Whether a runner reaches the VPS depends on the runner, so one re-run can
// land on another that cannot. deploy-rerun.yml and deploy-drift.yml hold the
// same number; scripts/test-drift-gate.js §10 pins them equal.
const MAX_RERUN_ATTEMPT = 3;

// What the workflow does with each state. Anything not listed (an unknown or
// empty state, e.g. unparseable ssh output) must ALARM, never heal.
const ACTIONS = Object.freeze({
	"in-sync": "none",
	// On main's commit but not serving the app (the API, or the 503 "being
	// updated" page). Nothing to heal, and never a pass.
	"in-sync-unhealthy": "alarm",
	"behind-healable": "heal",
	"behind-staging-pending": "notice",
	"behind-staging-unreached": "rerun",
	"behind-already-attempted": "alarm",
	"behind-and-unhealthy": "alarm",
	"behind-staging-failed": "alarm",
	"behind-staging-unverified": "alarm",
	"behind-staging-unreached-retried": "alarm",
	"verified-record-inconsistent": "alarm",
	// The box's deploy lock was held: a deploy, rollback or record step was
	// running, so the check read nothing. Not an incident; the next tick reads.
	"deploy-in-progress": "notice",
	// The lock has been held for over 30 minutes: nothing deploys that long.
	"deploy-lock-stuck": "alarm",
	// The box could not read main's tip from origin, so it cannot compare, and
	// it could not fetch for its next deploy either.
	"remote-unreadable": "alarm",
});

const HINTS = Object.freeze({
	"in-sync": "production is on main.",
	"in-sync-unhealthy":
		"production's last verified deploy is main's commit, but it is not serving the app: its API does not answer 200, or / is not the app's page (a 503 there is the \"being updated\" page: client/dist/index.html is missing on the box). Nothing is behind, so nothing heals: an incident for a human. Check the app on the box (pm2 status and its error log, client/dist), then redeploy main by hand once the cause is known (Actions → Deploy → production, ref=main), which rebuilds the client.",
	"behind-healable":
		"production's last verified deploy is behind main but it is serving, and main's commit PASSED staging: the shape of a deploy that failed on transport, or one that died after its checkout (HEAD moved, never verified). Healing once, a full deploy of main's commit with the same smoke check, edge check and auto-rollback as deploy.yml.",
	"behind-staging-pending":
		"production is behind main, but the Deploy run for main's commit has not finished yet (its staging job, with the staging smoke and the wait for CI on main, or its production job). The deploy is still on its way; the next tick re-checks.",
	"behind-already-attempted":
		"an automatic attempt at main's commit is already recorded on the box: an earlier heal, a production auto-rollback, or a manual pin to another ref. Not retrying. Fix main, or deploy it by hand once it is safe (Actions → Deploy → production, ref=main).",
	"behind-and-unhealthy":
		"production is behind main AND not serving the app: its API does not answer 200, or / is not the app's page (a 503 there is the \"being updated\" page: client/dist/index.html is missing on the box). That is an incident, not a missed deploy; healing would paper over it.",
	"behind-staging-failed":
		"main's staging job failed (its deploy, the staging smoke, or the wait for CI on main), so production must not get the commit. Open the failed staging job first. If CI on main failed or timed out for a reason unrelated to the commit, re-run that CI run, then re-run the Deploy run's failed jobs (gh run rerun <run-id> --failed): staging redeploys, smoke-checks, finds CI green, and production follows. Fix main only when CI or the smoke is genuinely red; the next green staging then deploys production normally.",
	"behind-staging-unverified":
		"no staging verdict exists for main's commit (no push-triggered Deploy run, e.g. [skip ci], or the GitHub API lookup failed). Not healing without one.",
	"behind-staging-unreached":
		"production is behind main because main's staging job never reached the VPS: every ssh attempt exited 255 and ssh-retry.sh gave up, so staging produced no verdict at all. Re-running that Deploy run's failed jobs on new runners. Staging deploys and smoke-checks the same commit again, and production follows only if staging passes.",
	"behind-staging-unreached-retried":
		"main's staging job never reached the VPS (every ssh attempt exited 255), and its Deploy run has already been re-run 3 times (automatically or by hand) or reports no attempt number. Not re-running it again. 255 is not only the network: a refused deploy key, a changed host key and a dropped session end the same way. Check those, then re-run it by hand: gh run rerun <run-id> --failed.",
	"deploy-in-progress":
		"a deploy of production is running right now: either the box's deploy lock was held (a deploy, rollback or record step), so the drift check read nothing, or main's commit is checked out but not answering while its Deploy run is still running (the app restarting). The next tick reads the box once it is done.",
	"remote-unreadable":
		"the box could not read main's tip from origin (git ls-remote failed or timed out), so drift cannot tell whether production is behind, and the next deploy's fetch would fail the same way. Check the box's access to GitHub (its deploy key, DNS, the network).",
	"deploy-lock-stuck":
		"the box's deploy lock has been held for over 30 minutes, longer than any deploy, rollback or record step takes, so every deploy of production now fails fast. Find the holder on the box (fuser -v on the lock file the check names) before deploying again.",
	"verified-record-inconsistent":
		"production's record of its last verified deploy (git ref refs/logisx/verified-deploy) names a commit HEAD does not contain, or no commit at all: HEAD was moved back past it outside the deploy scripts, a manual deploy of an older ref died after its checkout, or a verified pin off main was followed by a deploy of main that died after its checkout. Which commit serves is unknown, so nothing heals. Check the box, then deploy main by hand (Actions → Deploy → production, ref=main); a verified deploy rewrites the record.",
});

const PENDING = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);

function actionFor(state) {
	return Object.prototype.hasOwnProperty.call(ACTIONS, state) ? ACTIONS[state] : "alarm";
}

function hintFor(state) {
	return HINTS[state] || `unrecognised drift state '${state}' — treated as an alarm.`;
}

function mayRerun(runAttempt) {
	return Number.isSafeInteger(runAttempt) && runAttempt >= 1 && runAttempt <= MAX_RERUN_ATTEMPT;
}

/**
 * The box's verdict (remote-drift-check.sh) refined by the staging verdict.
 * Only `behind-healable` can change. The box's own alarms always win, and an
 * in-sync box never needs the API at all.
 *
 * `runAttempt` (the Deploy run's own `run_attempt`) matters only for
 * `unreached`. It is GitHub's count of how many times that run has been run,
 * automatic or by hand, and attempts 1 to MAX_RERUN_ATTEMPT may be re-run.
 * That counter is the limit: unlike the heal, the re-run needs no marker on the
 * box. Anything else alarms, including a missing or non-numeric value, because
 * a run that several new runners could not connect for needs a human, not a
 * loop.
 */
function refineState(boxState, verdict, runAttempt) {
	if (boxState !== "behind-healable") return boxState;
	switch (verdict) {
		case "passed":
			return "behind-healable";
		case "pending":
			return "behind-staging-pending";
		case "failed":
			return "behind-staging-failed";
		case "unreached":
			return mayRerun(runAttempt) ? "behind-staging-unreached" : "behind-staging-unreached-retried";
		default:
			return "behind-staging-unverified";
	}
}

// One copy of "which job is staging", for the verdict and for the lookup that
// decides whether to fetch its annotations.
function findStagingJob(jobs) {
	return (Array.isArray(jobs) ? jobs : []).find((j) => j && j.name === STAGING_JOB_NAME);
}

/**
 * Pure. `annotations` = a failed staging job's check-run annotations. True
 * when one of them is ssh-retry.sh's give-up line (see UNREACHED_TITLE).
 *
 * ⚠️ Failure level only. ssh-retry.sh prints a warning on every retry it
 * survives, so a job that reconnected and then failed for real carries
 * warnings too; only the error it prints after the LAST attempt means the
 * runner never got through.
 */
function neverReachedVps(annotations) {
	return (Array.isArray(annotations) ? annotations : []).some(
		(a) =>
			!!a &&
			a.annotation_level === "failure" &&
			(a.title === UNREACHED_TITLE || String(a.message || "").startsWith(UNREACHED_MESSAGE_PREFIX))
	);
}

/**
 * Pure. `runs` = workflow_runs from the list-runs API; `jobsByRun` = { [runId]:
 * jobs[] } from the list-jobs API (filter=latest, i.e. the newest attempt);
 * `annotationsByJob` = { [jobId]: annotations[] } for a staging job that
 * concluded `failure`, or { [jobId]: { error } } when they could not be read.
 *
 * Only the NEWEST push-triggered run for the SHA counts. A newer attempt at the
 * same commit supersedes an older one: if it failed, an older success must not
 * sneak a heal through.
 *
 * Every verdict about a run carries its id and run_attempt (runId, runAttempt):
 * refineState() needs the attempt, and deploy-drift.yml's rerun job the id.
 */
function stagingVerdict(runs, jobsByRun, sha, annotationsByJob) {
	const candidates = (Array.isArray(runs) ? runs : [])
		.filter((r) => r && r.event === "push" && (!sha || r.head_sha === sha))
		.sort((a, b) => Number(b.id || 0) - Number(a.id || 0));
	if (candidates.length === 0) {
		return { verdict: "unverified", detail: "no push-triggered Deploy run exists for this commit", url: "" };
	}
	const run = candidates[0];
	const jobs = (jobsByRun && jobsByRun[run.id]) || [];
	const staging = findStagingJob(jobs);
	const url = (staging && staging.html_url) || run.html_url || "";
	const ids = { runId: run.id, runAttempt: run.run_attempt };
	// ⚠️ PENDING FIRST, before any job is read. A run that is not completed
	// has not given its answer yet. A re-run still waiting in the queue lists
	// its PREVIOUS attempt's jobs, finished and maybe failed, and reading
	// those as its verdict would alarm on (or re-run, or heal) a run that is
	// about to answer for itself. The drift check does not share a queue with
	// any Deploy job, so a Deploy run it sees may be queued or running any of
	// its jobs (staging with its smoke and CI wait, or production); any run not
	// completed is on its way.
	// Never key this on the staging JOB's run_attempt instead: after a re-run
	// of production alone, staging keeps attempt 1 in a run on attempt 2, and
	// its pass must still count (the heal).
	if (PENDING.has(run.status)) {
		const attempt = Number.isSafeInteger(run.run_attempt) ? run.run_attempt : "unknown";
		return {
			verdict: "pending",
			detail: `Deploy run ${run.id} (attempt ${attempt}) is '${run.status}': its jobs are not its final answer yet`,
			// The run, not a job: the job listed may be a previous attempt's.
			url: run.html_url || url,
			...ids,
		};
	}
	if (staging && staging.status === "completed") {
		if (staging.conclusion === "success") {
			return { verdict: "passed", detail: `staging succeeded in Deploy run ${run.id}`, url, ...ids };
		}
		// Only `failure` can be a job that never got through: ssh-retry.sh gives
		// up with exit 255, which fails the step. A cancelled or timed-out
		// staging job stays `failed` whatever its annotations say.
		const notes =
			staging.conclusion === "failure" && annotationsByJob && Object.prototype.hasOwnProperty.call(annotationsByJob, staging.id)
				? annotationsByJob[staging.id]
				: undefined;
		if (Array.isArray(notes) && neverReachedVps(notes)) {
			const attempt = Number.isSafeInteger(run.run_attempt) ? run.run_attempt : "unknown";
			return { verdict: "unreached", detail: `staging never reached the VPS in Deploy run ${run.id} (attempt ${attempt})`, url, ...ids };
		}
		// ⚠️ Annotations that could not be read leave the verdict at `failed`,
		// exactly as before they were consulted: without them a transport
		// failure cannot be told from a real one, and only a real one is safe
		// to assume.
		const unread = notes && !Array.isArray(notes) && notes.error
			? `; its annotations could not be read (${notes.error}), so a transport failure cannot be told from a real one`
			: "";
		return { verdict: "failed", detail: `staging concluded '${staging.conclusion}' in Deploy run ${run.id}${unread}`, url, ...ids };
	}
	if (staging) {
		return {
			verdict: "pending",
			detail: `Deploy run ${run.id} is '${run.status}', staging job '${staging.status}'`,
			url,
			...ids,
		};
	}
	// Completed run, no staging job at all: an invalid workflow file, a
	// startup failure, a run cancelled before its first job, or a renamed job.
	return {
		verdict: "failed",
		detail: `Deploy run ${run.id} completed ('${run.conclusion}') without a '${STAGING_JOB_NAME}' job`,
		url,
		...ids,
	};
}

class FatalHttpError extends Error {}

async function getJson(url, { token, fetchImpl, sleepImpl, backoffMs = [2000, 5000], timeoutMs = 15000 }) {
	const headers = {
		Accept: "application/vnd.github+json",
		"X-GitHub-Api-Version": "2022-11-28",
		"User-Agent": "logisx-deploy-drift",
	};
	if (token) headers.Authorization = `Bearer ${token}`;
	let lastErr;
	for (const wait of [0, ...backoffMs]) {
		if (wait) await sleepImpl(wait);
		try {
			const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
			if (res.status === 429 || res.status >= 500) {
				lastErr = new Error(`HTTP ${res.status} from ${url}`);
				continue;
			}
			// Any other non-2xx will not fix itself on a retry (401/403/404).
			if (!res.ok) throw new FatalHttpError(`HTTP ${res.status} from ${url}`);
			return await res.json();
		} catch (err) {
			if (err instanceof FatalHttpError) throw err;
			lastErr = err;
		}
	}
	throw lastErr;
}

async function lookupStaging({
	repo,
	sha,
	token,
	apiBase = "https://api.github.com",
	fetchImpl = globalThis.fetch,
	sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
	backoffMs,
	missingRetryMs = 20000,
}) {
	const opts = { token, fetchImpl, sleepImpl, backoffMs };
	const base = apiBase.replace(/\/+$/, "");
	const runsUrl =
		`${base}/repos/${repo}/actions/workflows/${DEPLOY_WORKFLOW_FILE}/runs` +
		`?head_sha=${encodeURIComponent(sha)}&event=push&per_page=20`;
	// ⚠️ Filtered again client-side. If the API ever ignored head_sha, the
	// newest run for SOME OTHER commit could otherwise approve this one.
	const listRuns = async () => {
		const body = await getJson(runsUrl, opts);
		const all = Array.isArray(body && body.workflow_runs) ? body.workflow_runs : [];
		const newestRun = all
			.filter((r) => r && r.event === "push" && r.head_sha === sha)
			.sort((a, b) => Number(b.id || 0) - Number(a.id || 0))[0];
		return { all, newestRun };
	};
	let { all: runs, newestRun: newest } = await listRuns();
	// A push's Deploy run appears a few seconds after the push. A drift run that
	// reads the box in that gap would find no run and raise a false alarm, so
	// look once more after a short wait. Waiting a fixed time on each lookup
	// does not depend on how often the schedule fires; a commit time would.
	if (!newest && missingRetryMs > 0) {
		await sleepImpl(missingRetryMs);
		({ all: runs, newestRun: newest } = await listRuns());
	}
	const jobsByRun = {};
	const annotationsByJob = {};
	if (newest) {
		const jobsBody = await getJson(
			`${base}/repos/${repo}/actions/runs/${newest.id}/jobs?filter=latest&per_page=100`,
			opts
		);
		jobsByRun[newest.id] = Array.isArray(jobsBody && jobsBody.jobs) ? jobsBody.jobs : [];
		// A FAILED staging job's annotations say whether it failed or never got
		// through (neverReachedVps). A job's id is its check-run id. Only a
		// COMPLETED run's failed staging job costs this third call: a pass, a
		// run still queued or running (whose jobs may be a previous attempt's,
		// see stagingVerdict) and an in-sync box never make it.
		const staging = findStagingJob(jobsByRun[newest.id]);
		if (
			newest.status === "completed" &&
			staging && staging.status === "completed" && staging.conclusion === "failure" &&
			/^\d+$/.test(String(staging.id))
		) {
			try {
				const notes = await getJson(`${base}/repos/${repo}/check-runs/${staging.id}/annotations?per_page=100`, opts);
				annotationsByJob[staging.id] = Array.isArray(notes) ? notes : { error: "the annotations response was not a list" };
			} catch (err) {
				// Fail closed: the verdict stays `failed` (an alarm), as it was
				// before annotations were read at all.
				annotationsByJob[staging.id] = { error: err && err.message ? err.message : String(err) };
			}
		}
	}
	return stagingVerdict(runs, jobsByRun, sha, annotationsByJob);
}

/**
 * Is a Deploy run of `sha` still running? Runs of ANY event count: a push, or
 * a manual production deploy dispatched from main (a dispatch's head_sha is
 * the tip of the branch it ran from). Answers { verdict: "pending", ... } for
 * the newest such run, or { verdict: "none", ... }. Throws on an API failure.
 */
async function deployRunning({
	repo,
	sha,
	token,
	apiBase = "https://api.github.com",
	fetchImpl = globalThis.fetch,
	sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
	backoffMs,
}) {
	const base = apiBase.replace(/\/+$/, "");
	const body = await getJson(
		`${base}/repos/${repo}/actions/workflows/${DEPLOY_WORKFLOW_FILE}/runs?head_sha=${encodeURIComponent(sha)}&per_page=20`,
		{ token, fetchImpl, sleepImpl, backoffMs }
	);
	// Filtered again client-side, as lookupStaging() does.
	const runs = (Array.isArray(body && body.workflow_runs) ? body.workflow_runs : []).filter((r) => r && r.head_sha === sha);
	const running = runs.filter((r) => PENDING.has(r.status)).sort((a, b) => Number(b.id || 0) - Number(a.id || 0))[0];
	if (running) {
		return {
			verdict: "pending",
			detail: `Deploy run ${running.id} (${running.event}) of main's commit is '${running.status}'`,
			url: running.html_url || "",
			runId: running.id,
			runAttempt: running.run_attempt,
		};
	}
	return { verdict: "none", detail: `none of the ${runs.length} Deploy run(s) of main's commit is still running`, url: "" };
}

/** The whole decision, with the network injected. Never throws. */
async function decide({ boxState, targetSha, boxHead, repo, token, apiBase, fetchImpl, sleepImpl, backoffMs, missingRetryMs }) {
	let gate = { verdict: "", detail: "not needed", url: "" };
	// Behind and not answering, with main's own commit already checked out: a
	// deploy of that commit may be restarting the app. The box lock is released
	// once remote-deploy.sh exits, and the app then boots for 2–16 s while the
	// smoke check polls it. While a Deploy run of main's commit is still
	// running (any event: a push, or a manual production deploy dispatched
	// from main), that is a deploy in progress; otherwise the box's alarm stands.
	// in-sync-unhealthy is never softened this way: production already runs
	// main's verified commit, so no deploy is on its way to it. A redeploy of
	// that very commit, or pm2 restarting a crashed process, reads as unhealthy
	// only when its boot outlasts the check's three tries at the API (about
	// 30 s), and an alarm then is the safe mistake.
	if (boxState === "behind-and-unhealthy" && SHA_RE.test(targetSha || "") && boxHead === targetSha && repo) {
		let seen;
		try {
			seen = await deployRunning({ repo, sha: targetSha, token, apiBase, fetchImpl, sleepImpl, backoffMs });
		} catch (err) {
			seen = { verdict: "unverified", detail: `GitHub API lookup failed: ${err && err.message ? err.message : err}`, url: "" };
		}
		if (seen.verdict === "pending") {
			const state = "deploy-in-progress";
			return { state, action: actionFor(state), hint: hintFor(state), ...seen };
		}
		gate = { ...seen, detail: `${seen.detail}, so the app not answering is an incident` };
		return { state: boxState, action: actionFor(boxState), hint: hintFor(boxState), ...gate };
	}
	if (boxState === "behind-healable") {
		if (!SHA_RE.test(targetSha || "")) {
			gate = { verdict: "unverified", detail: `the drift check reported no usable main SHA ('${targetSha || ""}')`, url: "" };
		} else if (!repo) {
			gate = { verdict: "unverified", detail: "GITHUB_REPOSITORY is not set", url: "" };
		} else {
			try {
				gate = await lookupStaging({ repo, sha: targetSha, token, apiBase, fetchImpl, sleepImpl, backoffMs, missingRetryMs });
			} catch (err) {
				gate = { verdict: "unverified", detail: `GitHub API lookup failed: ${err && err.message ? err.message : err}`, url: "" };
			}
		}
	}
	const state = refineState(boxState || "", gate.verdict, gate.runAttempt);
	return { state, action: actionFor(state), hint: hintFor(state), ...gate };
}

function oneLine(s) {
	return String(s == null ? "" : s).replace(/[\r\n]+/g, " ").trim();
}

// run_id and run_attempt reach deploy-drift.yml's rerun job, the one job that
// holds a write token and builds an API path from them. Digits or nothing.
function digitsOnly(v) {
	const s = String(v == null ? "" : v);
	return /^\d+$/.test(s) ? s : "";
}

async function main() {
	// DRIFT_GATE_RETRY_MS (comma-separated waits) and DRIFT_GATE_MISSING_RETRY_MS
	// are for tests only. Defaults: two HTTP retries after 2 s and 5 s, and one
	// re-look 20 s after finding no Deploy run at all.
	const retryEnv = process.env.DRIFT_GATE_RETRY_MS;
	const backoffMs = retryEnv === undefined ? undefined : retryEnv.split(",").filter(Boolean).map(Number);
	const missingEnv = process.env.DRIFT_GATE_MISSING_RETRY_MS;
	const result = await decide({
		boxState: (process.env.BOX_STATE || "").trim(),
		targetSha: (process.env.TARGET_SHA || "").trim(),
		boxHead: (process.env.BOX_HEAD || "").trim(),
		repo: process.env.GITHUB_REPOSITORY || "",
		token: process.env.GITHUB_TOKEN || "",
		apiBase: process.env.GITHUB_API_URL || "https://api.github.com",
		backoffMs,
		missingRetryMs: missingEnv === undefined ? undefined : Number(missingEnv),
	});
	const out = {
		state: result.state,
		action: result.action,
		verdict: result.verdict || "n/a",
		detail: oneLine(result.detail),
		url: oneLine(result.url),
		hint: oneLine(result.hint),
		run_id: digitsOnly(result.runId),
		run_attempt: digitsOnly(result.runAttempt),
	};
	console.log(`DRIFT_STATE=${out.state}`);
	console.log(`DRIFT_ACTION=${out.action}`);
	console.log(`GATE_VERDICT=${out.verdict}`);
	console.log(`GATE_DETAIL=${out.detail}`);
	if (out.url) console.log(`GATE_URL=${out.url}`);
	if (out.run_id) console.log(`GATE_RUN_ID=${out.run_id}`);
	if (out.run_attempt) console.log(`GATE_RUN_ATTEMPT=${out.run_attempt}`);
	if (process.env.GITHUB_OUTPUT) {
		const fs = require("fs");
		fs.appendFileSync(
			process.env.GITHUB_OUTPUT,
			Object.entries(out)
				.map(([k, v]) => `${k}=${v}\n`)
				.join("")
		);
	}
}

module.exports = {
	ACTIONS,
	HINTS,
	DEPLOY_WORKFLOW_FILE,
	STAGING_JOB_NAME,
	UNREACHED_TITLE,
	UNREACHED_MESSAGE_PREFIX,
	MAX_RERUN_ATTEMPT,
	actionFor,
	hintFor,
	refineState,
	neverReachedVps,
	stagingVerdict,
	getJson,
	lookupStaging,
	deployRunning,
	decide,
};

if (require.main === module) {
	main().catch((err) => {
		// decide() never throws, so this is a bug in the plumbing itself. Fail the
		// step: a gate that cannot run must not be read as a pass.
		console.error(`::error::drift-gate crashed: ${err && err.stack ? err.stack : err}`);
		process.exit(1);
	});
}
