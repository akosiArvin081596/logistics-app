#!/usr/bin/env node
/**
 * Runs the REAL scripts/deploy/*.sh against a throwaway git sandbox, the way
 * the workflows run them: each script text is fed to `bash -s` on stdin, which
 * is exactly what ssh does on the VPS.
 *
 * WHY IT EXISTS. These scripts deploy production unattended on every approved merge.
 * Each property below is a way they could fail silently or by racing:
 *   §1 THE BOX LOCK: two deploys of one directory must never overlap (two
 *      pulls, two installs, two builds into one client/dist). The second fails
 *      fast with exit 75 and changes nothing, and a deploy and a rollback
 *      share the one lock. The bounded waits: a rollback and the record step
 *      wait for any holder, a deploy only for the drift check's read; a deploy
 *      meeting another deploy still fails at once, and every wait ends in 75.
 *   §2 EXACT-SHA DEPLOYS: with SHA set the box lands on exactly that commit,
 *      stays on branch main, never moves backwards, and refuses a commit that
 *      main does not contain. Without SHA, REF=main keeps its old meaning.
 *   §3 CHECKED GIT STEPS: a failed pull, fast-forward or checkout fails the
 *      deploy, with nothing rebuilt or restarted.
 *   §4 THE DRIFT MARKER'S THREE WRITERS: the heal prep, an auto-rollback, and a
 *      manual pin. After any of them the drift check must ALARM
 *      (behind-already-attempted), never heal: a rolled-back commit, or main
 *      over a human's pin, is a human's call.
 *   §5 remote-drift-check.sh's box states, plus deploy-in-progress while a
 *      deploy holds the box lock, and the heal prep's compare-and-swap (it
 *      refuses when production's record, HEAD or the marker moved since the
 *      check). A box whose API answers but whose every page is the 503 "being
 *      updated" page (or any page without the app's mount point) is
 *      unhealthy: in-sync-unhealthy on main's commit, behind-and-unhealthy
 *      behind it, both alarms, never in-sync or a heal. The API, like the
 *      page, is asked again only while it gives no answer (3 tries), and the
 *      page's temporary file is removed.
 *   §6 ssh-retry.sh retries ONLY transport failures (255); a remote failure
 *      and the lock's 75 pass straight through. Its give-up line is pinned
 *      exactly, and drift-gate.js must read it back as "never reached the
 *      VPS" (such a staging job is re-run, up to 3 times). With no override
 *      it gives up after 2 attempts, 15 s apart. ssh-setup.sh refuses an
 *      empty pinned host key (a file-size test cannot see one).
 *   §7 source pins: the three lock copies are byte-identical, the four scripts
 *      that take the lock compute the same lock file, the lock is
 *      taken before anything is touched (and SHA/PREV validated before it),
 *      every pm2 call and every git fetch/pull/merge closes the lock FD, and
 *      each of the box's two refs has only its named writers.
 *   §8 mutants: each property above, broken on purpose, must turn this runner
 *      red.
 *   §9 THE NATIVE-MODULE PROBE OPENS A DATABASE. require('better-sqlite3')
 *      passes under an ABI-mismatched Node because the binding loads lazily, on
 *      the first `new Database()`. A module that requires fine but cannot open
 *      a database must trigger the rebuild, in the deploy AND the rollback;
 *      one that still cannot after the rebuild restarts nothing, and the
 *      deploy reports DEPLOY_RESULT=unbuilt (§18).
 *      backup.sh's probe is pinned to the same shape.
 *   §10 THE SMOKE CHECK'S LOG TAIL prints with workflow commands switched off
 *      (a random ::stop-commands:: token), so no line of the app's log becomes
 *      an annotation. Run for real against a stub pm2 whose log is full of
 *      command-shaped lines.
 *   §11 NO REMOTE SCRIPT EXITS 255 ITSELF: ssh-retry.sh reads 255 as its own
 *      transport failure. Literal exit codes only, no bare exit, no errexit.
 *   §15 THE RESTART IS PROVEN. pm2 must exit 0 AND the process's pm_uptime,
 *      read BY NAME from `pm2 jlist` (the stub lists another tenant first),
 *      must move. A restart that fails either marks and records nothing, so
 *      the old process can never pass for the new commit. The deploy reports
 *      DEPLOY_RESULT=unproven (the action checks, rolls back and fails the
 *      job; test-deploy-live.js §14 runs that), and the rollback fails. §7
 *      pins the shared restart block byte-identical, with nothing marked
 *      started before its gate. A deploy that cannot read pm2's interpreter
 *      refuses before its checkout: HEAD and main stay where they were.
 *   §16 THE INSTALL LEAVES THE LOCKFILES ALONE. The deploy and the rollback
 *      each install once, with npm_config_save=false, and that line, run for
 *      real (offline), leaves a nested client lockfile as committed while the
 *      bare command rewrites it. The repo's own postinstall leaves it as
 *      committed too, under a root npm install and under npm ci (where it
 *      runs npm ci in client/).
 *   §17 THE SMOKE CHECK READS THE APP'S PAGE. With no client/dist/index.html
 *      the app answers its API and every page with the 503 "being updated"
 *      page; the smoke check must fail on that (and on any 200 page without
 *      the SPA's mount point) with its one annotation, and pass on the app's
 *      page. Only no answer (000) is asked again, 3 tries in all; any answer
 *      is final. The page check is one block, byte-identical in remote-smoke.sh,
 *      remote-rollback.sh and remote-drift-check.sh; the rollback says
 *      ROLLBACK OK or records only past it (test-deploy-record.js §12 runs the
 *      rollback's half), and the drift check reads it with the lock released.
 *   §18 A FAILED INSTALL OR BUILD NEVER TAKES THE APP'S PAGES. The deploy and
 *      the rollback build the client into client/dist.next, beside the build
 *      the app serves, and swap it in only once the build succeeded and left
 *      a whole build: an index.html, and every /assets bundle file it names
 *      in a src= or href= attribute, none empty, and at least one (a comment
 *      or another site's URL holding /assets/ names nothing; one block,
 *      byte-identical in both, pinned; ci.yml runs the same client_whole on
 *      every real Vite build), so
 *      client/dist is there throughout every build. A deploy whose install,
 *      native-module probe or build fails after its checkout restarts
 *      nothing, leaves client/dist byte-for-byte as it was (the smoke check
 *      still passes on it), and reports DEPLOY_RESULT=unbuilt with the
 *      rollback target, which the action rolls production back on
 *      (test-deploy-live.js §14 runs that): the code that runs, and the record
 *      only when a started commit does not answer. Every build swapped in is stamped
 *      with its commit (.build-commit, which express.static never serves),
 *      and the build it replaces is kept, stamped, in client/dist.prev; one a
 *      cut-short swap left there with no client/dist is put back first. The
 *      next swap takes the kept build's stamp off before deleting it, so a
 *      delete cut short leaves nothing a rollback would put back. The
 *      build line, run with the real npm, hands Vite exactly --outDir
 *      dist.next, and client/'s build script is exactly vite build.
 *   §19 THE LOCK FOLDER IS THE DEPLOYING ACCOUNT'S OWN. The deploy, the
 *      rollback, the record step and the drift check share one lock-folder
 *      block (byte-identical, pinned): by default /run/logisx-deploy-<uid>,
 *      never /var/lock or /run/lock. Each, run for real, refuses a folder
 *      that is a link, that another account owns, that its group or others
 *      can write, or that is named by a relative path, with exit 1 and
 *      nothing touched, and never takes the lock anywhere else. A missing
 *      folder is made 0700 (even under umask 000) where its parent allows
 *      it, and refused where it does not.
 *   §20 THE RUNNER'S IP AND ROUTE. ssh-retry.sh leaves a note only after a last
 *      attempt that timed out, its output and exit code unchanged. The last
 *      step of the five jobs that connect then runs trace-path.sh, which ends
 *      ok whatever hangs, fails or is missing, adds no annotation and never
 *      prints the server's address. On GitHub one case runs the real mtr.
 *
 * The verified-deploy record is tested by scripts/test-deploy-record.js (§12),
 * and the started mark, the LIVE commit and the vps-deploy action by
 * scripts/test-deploy-live.js (§13–§14): runners of their own, so each keeps
 * its own time budget. All three build the same sandbox from
 * scripts/deploy-test-sandbox.js.
 *
 * Hermetic: a mkdtemp sandbox, local git only (the "origin" is a bare repo in
 * the sandbox), and stubbed pm2/npm/curl/ssh. No network, no VPS, no secrets.
 * macOS ships no flock(1): there a perl flock(2) shim stands in (same syscall,
 * same fd-inheritance semantics). CI and the VPS use the real util-linux one.
 *
 * Run: node scripts/test-deploy-scripts.js. It runs its cases in up to 8
 * worker processes at once, each with a sandbox of its own ("running it", at
 * the end).
 */
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const { fork, spawn, spawnSync } = require("child_process");

const {
	DEPLOY_DIR, readScript, REAL, SMOKE, ok, record, finish, crash, removeSandbox, tally, absorb,
	T, D, ENV, git, tryGit, writeExec, STUB_EXEC, hasRealFlock,
	C1, C2, C3, S1, MARKER, LOCK_FILE, head, onMain, marker, log, VERIFIED_REF, verified, STARTED_REF, started,
	resetBox, runSh, deployEnv, field, lastField, waitFor, swap, cut, expectCaught, M,
	short, rollback, boxSeen, withLockHeld, holdLock, holderNote, pageAsks, fastBinDir,
	SERVED_INDEX, servedIndex, keptIndex, stampOf, seedBuild, buildLeftovers, OLD_BUILD, apiAsks,
} = require("./deploy-test-sandbox.js");

// A unit of work for one worker process (see "running it" at the end). `secs`:
// roughly how long it takes, for the jobs that take a second or more (most of
// them sit out a held lock). The longest are handed out first.
const job = (name, fn, secs = 0) => ({ name, fn, secs });

// ───────────────────────────────────────────────── §1 the box lock (async)
// runSh without blocking, for contenders that run side by side.
function runShAsync(text, env = {}) {
	return new Promise((resolve) => {
		const c = spawn("bash", ["-s"], { cwd: T, env: { ...ENV, ...env }, timeout: 60000 });
		let stdout = "";
		let stderr = "";
		c.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
		c.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
		c.on("close", (code) => resolve({ code, out: `${stdout}${stderr}`, stdout }));
		c.stdin.end(text);
	});
}

async function lockScenario(S, tag = "") {
	const r = [];
	resetBox(C1);
	const hold = path.join(T, `release-${Math.random().toString(36).slice(2)}`);
	const A = spawn("bash", ["-s"], { cwd: T, env: { ...ENV, ...deployEnv({ SHA: C2, STUB_TAG: "A", STUB_HOLD_FILE: hold }) } });
	let aOut = "";
	A.stdout.on("data", (c) => (aOut += c));
	A.stderr.on("data", (c) => (aOut += c));
	const aDone = new Promise((res) => A.on("close", (code) => res(code)));
	A.stdin.end(S.deploy);
	let aExited = null;
	aDone.then((code) => (aExited = code));
	try {
		await waitFor(() => /install-start tag=A/.test(log("npm")) || aExited !== null, 20000, "deploy A to reach npm install");
		if (!/install-start tag=A/.test(log("npm"))) {
			throw new Error(`deploy A exited (${aExited}) before reaching npm install:\n${aOut}`);
		}
		const B = runSh(S.deploy, deployEnv({ SHA: C2, STUB_TAG: "B" }));
		// The rollback and the record step each wait out their bounded wait for
		// A, side by side. A has checked out C2 and is still installing: C2 is
		// NOT verified. The record step shares the lock, so it can never record a
		// deploy mid-flight.
		const [R, V] = await Promise.all([
			runShAsync(S.rollback, { DIR: D.box, PM2: "logistics-app", PREV: C1, STUB_TAG: "R" }),
			runShAsync(S.record, { DIR: D.box, SHA: C2, STUB_TAG: "V" }),
		]);
		r.push([V.code === 75 && verified() === "", `${tag}§1 recording a verified deploy while a deploy runs is refused (75) and records nothing (got ${V.code}, record '${verified().slice(0, 7)}')`]);
		r.push([B.code === 75, `${tag}§1 a second deploy while one runs must exit 75 (got ${B.code})`]);
		r.push([/lock .* is held/.test(B.out) && B.out.includes(LOCK_FILE), `${tag}§1 the refusal names the held lock file`]);
		r.push([/lock holder: pid=\d+ since=\S+ by=remote-deploy\.sh ref=main sha=/.test(B.out), `${tag}§1 the refusal says who holds it`]);
		r.push([!/current HEAD:/.test(B.out), `${tag}§1 the refused deploy never reached the repo`]);
		r.push([R.code === 75, `${tag}§1 a ROLLBACK during a deploy is refused too — one lock for both (got ${R.code})`]);
		r.push([!/tag=[BR]\b/.test(log("npm") + log("pm2")), `${tag}§1 the refused runs installed, built and restarted nothing`]);
	} finally {
		fs.writeFileSync(hold, "");
	}
	const aCode = await aDone;
	r.push([aCode === 0 && head() === C2, `${tag}§1 the lock holder finishes normally (code ${aCode}, HEAD ${head().slice(0, 7)})`]);
	const C = runSh(S.deploy, deployEnv({ SHA: C2, STUB_TAG: "C" }));
	r.push([C.code === 0, `${tag}§1 the lock is released when the holder exits (next deploy got ${C.code})`]);
	r.push([fs.existsSync(LOCK_FILE) && !LOCK_FILE.startsWith(D.box + path.sep), `${tag}§1 the lock file lives outside the repo tree`]);
	return r;
}

// ─────────────────────────────────────── §2/§3 exact-SHA deploys, checked git
// Named cases, so a mutant re-runs only the case that targets it.
const PIN_CASES = {
	exact(S, tag) {
		const r = [];
		resetBox(C1);
		const x = runSh(S.deploy, deployEnv({ SHA: C2, STUB_TAG: "p" }));
		r.push([x.code === 0 && head() === C2, `${tag}§2 SHA=c2 with origin/main at c3 lands on EXACTLY c2 (code ${x.code}, HEAD ${head().slice(0, 7)})`]);
		r.push([onMain(), `${tag}§2 an exact-SHA deploy stays on branch main (not detached)`]);
		r.push([field(x.out, "DEPLOYED_FROM") === C1 && field(x.out, "DEPLOYED_TO") === C2, `${tag}§2 DEPLOYED_FROM/TO report c1 → c2 (the rollback target is read from this)`]);
		r.push([/^restart tag=p fd9=closed/m.test(log("pm2")), `${tag}§7 pm2 restart runs with the lock FD CLOSED (a pm2 daemon spawned with it would hold the lock forever)`]);
		r.push([!/fd9=open/.test(log("pm2")), `${tag}§7 no pm2 call inherits the lock FD`]);
		return r;
	},
	tip(S, tag) {
		resetBox(C1);
		const x = runSh(S.deploy, deployEnv({}));
		return [[x.code === 0 && head() === C3, `${tag}§2 without SHA, REF=main still means origin/main's tip (HEAD ${head().slice(0, 7)})`]];
	},
	noop(S, tag) {
		// A newer VERIFIED main commit is live: the only no-op there is.
		resetBox(C3, { verified: C3 });
		const x = runSh(S.deploy, deployEnv({ SHA: C2 }));
		return [
			[x.code === 0 && field(x.out, "DEPLOY_NOOP") === "1" && head() === C3, `${tag}§2 a newer VERIFIED main commit is live → no-op, never backwards (code ${x.code}, HEAD ${head().slice(0, 7)})`],
			[!/restart/.test(log("pm2")) && !/install/.test(log("npm")), `${tag}§2 the no-op restarts and installs nothing`],
			[field(x.out, "DEPLOYED_FROM") === C3 && field(x.out, "DEPLOYED_TO") === C3, `${tag}§2 the no-op still reports DEPLOYED_FROM/TO (the verified commit) for the smoke/rollback steps`],
		];
	},
	redeploy(S, tag) {
		resetBox(C2);
		const x = runSh(S.deploy, deployEnv({ SHA: C2 }));
		return [[x.code === 0 && head() === C2 && /restart/.test(log("pm2")), `${tag}§2 re-deploying the live SHA rebuilds and restarts it (what a re-run is for)`]];
	},
	offMain(S, tag) {
		resetBox(C1);
		const x = runSh(S.deploy, deployEnv({ SHA: S1 }));
		return [
			[x.code !== 0 && /not on origin\/main/.test(x.out) && head() === C1, `${tag}§2 a commit main does not contain is refused, box untouched (code ${x.code})`],
			[!/restart/.test(log("pm2")), `${tag}§2 …and nothing is restarted`],
		];
	},
	badInput(S, tag) {
		resetBox(C1);
		const a = runSh(S.deploy, deployEnv({ SHA: C2.slice(0, 7) }));
		const b = runSh(S.deploy, deployEnv({ REF: "side", SHA: C2 }));
		const r = [
			[a.code === 1 && /full 40-character/.test(a.out) && head() === C1, `${tag}§2 an abbreviated SHA is refused`],
			[b.code === 1 && /REF must be main/.test(b.out) && head() === C1, `${tag}§2 SHA with REF other than main is refused`],
		];
		// The rollback's PREV comes from the deploy's output: anything but a full
		// commit id is refused before the lock, with nothing checked out or run.
		resetBox(C2);
		for (const bad of [C1.slice(0, 7), C1.toUpperCase(), `${C1}'`, "HEAD~1"]) {
			const x = runSh(S.rollback, { DIR: D.box, PM2: "logistics-app", PREV: bad });
			r.push([x.code === 1 && /PREV must be a full 40-character/.test(x.out) && head() === C2 && !/ROLLING BACK/.test(x.out) && log("pm2") === "" && log("npm") === "",
				`${tag}§2 the rollback refuses PREV=${JSON.stringify(bad.slice(0, 9))}: not a full commit id, nothing touched (code ${x.code})`]);
		}
		return r;
	},
	mainAhead(S, tag) {
		// Local main already past SHA while HEAD is detached elsewhere: the ff would
		// "succeed" on the wrong commit. Must refuse BEFORE moving HEAD.
		resetBox(C3, { detachAt: C1 });
		const x = runSh(S.deploy, deployEnv({ SHA: C2 }));
		return [[x.code !== 0 && head() === C1, `${tag}§2 local main past SHA → refused with HEAD unmoved (code ${x.code}, HEAD ${head().slice(0, 7)})`]];
	},
	pullFails(S, tag) {
		// §3 a failed pull must fail the deploy, with nothing rebuilt or restarted.
		resetBox(C1);
		fs.writeFileSync(path.join(D.box, "app.txt"), "box-only\n");
		git(D.box, "commit", "-q", "-am", "diverged on the box");
		const diverged = head();
		const x = runSh(S.deploy, deployEnv({}));
		return [
			[x.code !== 0 && /could not fast-forward/.test(x.out), `${tag}§3 a failed pull FAILS the deploy (code ${x.code})`],
			[head() === diverged && !/restart/.test(log("pm2")), `${tag}§3 …and does not restart the old commit as if it were new`],
		];
	},
	unknownRef(S, tag) {
		resetBox(C1);
		const x = runSh(S.deploy, deployEnv({ REF: "no-such-ref" }));
		return [[x.code !== 0 && /cannot check out/.test(x.out) && !/restart/.test(log("pm2")), `${tag}§3 an unknown ref fails instead of redeploying the current commit`]];
	},
	hotfix(S, tag) {
		resetBox(C1);
		fs.writeFileSync(path.join(D.box, "app.txt"), "hand-applied hotfix\n");
		const x = runSh(S.deploy, deployEnv({ SHA: C2 }));
		git(D.box, "checkout", "--", "app.txt");
		return [[x.code === 1 && /local modifications/.test(x.out) && head() === C1, `${tag}§3 a hand-applied hotfix is still never deployed over`]];
	},
};

// ─────────────────────────── §4/§5 marker writers, drift check, heal prep
const checkState = (S, env = {}) => field(runSh(S.check, { DIR: D.box, PM2: "logistics-app", ...env }).out, "DRIFT_STATE");
// ─────────────────────────── §1b who waits for a held lock, and who fails fast
// A holder that lets go after half a second; the contender is given 10 s.
// Each case waits, at its end, for any holder it left (one a mutant failed
// fast against lets go by itself) so the next case starts with the lock free.
const timed = (fn) => { const t0 = Date.now(); const x = fn(); return { ...x, ms: Date.now() - t0 }; };
const settle = () => holdLock().release();
const DRIFT_CASES = {
	checkStates(S, tag) {
		const r = [];
		resetBox(C3);
		r.push([checkState(S) === "in-sync", `${tag}§5 box at origin/main → in-sync`]);
		resetBox(C2);
		r.push([checkState(S) === "behind-healable", `${tag}§5 behind + serving + no marker → behind-healable (the box's view)`]);
		fs.writeFileSync(MARKER, C3);
		r.push([checkState(S) === "behind-already-attempted", `${tag}§5 marker = main → behind-already-attempted`]);
		fs.writeFileSync(MARKER, C1);
		r.push([checkState(S, { STUB_HTTP_CODE: "503" }) === "behind-and-unhealthy", `${tag}§5 behind + not serving → behind-and-unhealthy`]);
		return r;
	},
	checkPage(S, tag) {
		// Healthy is serving the APP: the API answering 200 while every page is
		// the 503 "being updated" page (no client/dist/index.html), or a 200
		// page without the SPA's mount point, is not. The sandbox's curl answers
		// / the way server.js does.
		const r = [];
		const read = (env = {}) => runSh(S.check, { DIR: D.box, PM2: "logistics-app", PATH: `${fastBinDir()}:${ENV.PATH}`, ...env }).out;
		const noBuild = () => fs.rmSync(path.join(D.box, "client", "dist"), { recursive: true, force: true });
		resetBox(C3);
		let out = read();
		r.push([field(out, "DRIFT_STATE") === "in-sync" && field(out, "DRIFT_HTTP") === "200" && field(out, "DRIFT_PAGE") === "200" && pageAsks() === 1,
			`${tag}§5 on main's commit, the API answering and / the app's page → in-sync (got ${field(out, "DRIFT_STATE")}, page ${field(out, "DRIFT_PAGE")}, ${pageAsks()} asks)`]);
		resetBox(C3);
		noBuild();
		out = read();
		r.push([field(out, "DRIFT_STATE") === "in-sync-unhealthy" && field(out, "DRIFT_HTTP") === "200" && field(out, "DRIFT_PAGE") === "503",
			`${tag}§5 on main's commit, the API answering 200 but every page the 503 "being updated" page → in-sync-unhealthy, never in-sync (got ${field(out, "DRIFT_STATE")}, API ${field(out, "DRIFT_HTTP")}, page ${field(out, "DRIFT_PAGE")})`]);
		resetBox(C3);
		out = read({ STUB_PAGE: "other" });
		r.push([field(out, "DRIFT_STATE") === "in-sync-unhealthy", `${tag}§5 …and a 200 page without the app's mount point → in-sync-unhealthy (got ${field(out, "DRIFT_STATE")})`]);
		resetBox(C3);
		out = read({ STUB_HTTP_CODE: "503" });
		r.push([field(out, "DRIFT_STATE") === "in-sync-unhealthy", `${tag}§5 …and an API that does not answer 200 → in-sync-unhealthy (got ${field(out, "DRIFT_STATE")})`]);
		resetBox(C3);
		out = read({ STUB_PAGE_SILENT: "1" });
		r.push([field(out, "DRIFT_STATE") === "in-sync" && pageAsks() === 2, `${tag}§5 a page that answers only on the second try is still the app → in-sync (got ${field(out, "DRIFT_STATE")}, ${pageAsks()} asks)`]);
		resetBox(C2);
		noBuild();
		out = read();
		r.push([field(out, "DRIFT_STATE") === "behind-and-unhealthy" && field(out, "DRIFT_HTTP") === "200",
			`${tag}§5 behind, the API answering 200 but every page the 503 "being updated" page → behind-and-unhealthy, never behind-healable (got ${field(out, "DRIFT_STATE")})`]);
		resetBox(C2);
		out = read();
		r.push([field(out, "DRIFT_STATE") === "behind-healable", `${tag}§5 …and behind, serving the app → behind-healable, as before (got ${field(out, "DRIFT_STATE")})`]);
		return r;
	},
	checkApiStall(S, tag) {
		// A briefly blocked event loop gives no answer (000) for a moment. The
		// API is asked again only then, 3 tries in all, 2 s apart, like the page:
		// a box on main's commit must not read as in-sync-unhealthy for it.
		const r = [];
		const read = (env = {}) => runSh(S.check, { DIR: D.box, PM2: "logistics-app", PATH: `${fastBinDir()}:${ENV.PATH}`, ...env }).out;
		resetBox(C3);
		let out = read({ STUB_API_SILENT: "2" });
		r.push([field(out, "DRIFT_STATE") === "in-sync" && field(out, "DRIFT_HTTP") === "200" && apiAsks() === 3,
			`${tag}§5 an API that answers only on the third try → in-sync (got ${field(out, "DRIFT_STATE")}, API ${field(out, "DRIFT_HTTP")}, ${apiAsks()} asks)`]);
		resetBox(C3);
		out = read({ STUB_API_SILENT: "9" });
		r.push([field(out, "DRIFT_STATE") === "in-sync-unhealthy" && field(out, "DRIFT_HTTP") === "000" && apiAsks() === 3,
			`${tag}§5 …one that never answers → in-sync-unhealthy after 3 tries (got ${field(out, "DRIFT_STATE")}, ${apiAsks()} asks)`]);
		resetBox(C3);
		out = read({ STUB_HTTP_CODE: "503" });
		r.push([field(out, "DRIFT_STATE") === "in-sync-unhealthy" && apiAsks() === 1,
			`${tag}§5 …and any answer is final at once: a 503 → in-sync-unhealthy, asked once (got ${field(out, "DRIFT_STATE")}, ${apiAsks()} asks)`]);
		const tmp = fs.mkdtempSync(path.join(T, "drift-tmp-"));
		resetBox(C3);
		read({ TMPDIR: tmp });
		r.push([fs.readdirSync(tmp).length === 0, `${tag}§5 the drift check removes the temporary file it reads the page into (left ${JSON.stringify(fs.readdirSync(tmp))})`]);
		return r;
	},
	checkLocked(S, tag) {
		// The drift check no longer waits in the production deploy queue, so it
		// can meet a deploy mid-flight. Under the deploy's lock it reads nothing.
		const r = [];
		resetBox(C2);
		const x = withLockHeld(() => runSh(S.check, { DIR: D.box, PM2: "logistics-app", STUB_HTTP_CODE: "503" }));
		r.push([x.code === 0 && field(x.out, "DRIFT_STATE") === "deploy-in-progress" && field(x.out, "DRIFT_REMOTE") === C3,
			`${tag}§5 a held deploy lock → deploy-in-progress, never behind-and-unhealthy from a restart in progress (got ${field(x.out, "DRIFT_STATE")}, exit ${x.code})`]);
		r.push([!/^DRIFT_(LOCAL|HEAD|MARKER|HTTP)=/m.test(x.out), `${tag}§5 …and reports nothing it would have read under the lock`]);
		r.push([checkState(S) === "behind-healable", `${tag}§5 once the lock is free the check reads the box again`]);
		const d = runSh(S.deploy, deployEnv({ SHA: C3 }));
		r.push([d.code === 0 && head() === C3, `${tag}§5 the check lets go of the lock: a deploy right after it runs (exit ${d.code})`]);
		return r;
	},
	checkLockStuck(S, tag) {
		// A holder whose note is over 30 minutes old is stuck, not deploying.
		const r = [];
		resetBox(C2);
		const stuck = withLockHeld(() => {
			const old = new Date(Date.now() - 31 * 60 * 1000);
			fs.utimesSync(LOCK_FILE, old, old);
			return runSh(S.check, { DIR: D.box, PM2: "logistics-app" });
		}, { note: holderNote("remote-deploy.sh") });
		r.push([field(stuck.out, "DRIFT_STATE") === "deploy-lock-stuck", `${tag}§5 a lock held for over 30 minutes → deploy-lock-stuck, an alarm (got ${field(stuck.out, "DRIFT_STATE")})`]);
		const fresh = withLockHeld(() => runSh(S.check, { DIR: D.box, PM2: "logistics-app" }), { note: holderNote("remote-deploy.sh") });
		r.push([field(fresh.out, "DRIFT_STATE") === "deploy-in-progress", `${tag}§5 …and a fresh one is still deploy-in-progress (got ${field(fresh.out, "DRIFT_STATE")})`]);
		return r;
	},
	checkReadsOnly(S, tag) {
		// main's tip comes from origin without a fetch: the clone's refs stay as
		// they were, even a stale origin/main.
		const r = [];
		resetBox(C2);
		git(D.box, "update-ref", "refs/remotes/origin/main", C1);
		const before = git(D.box, "for-each-ref");
		const fetchHead = path.join(D.box, ".git", "FETCH_HEAD");
		const fhBefore = fs.existsSync(fetchHead) ? fs.statSync(fetchHead).mtimeMs : null;
		const x = runSh(S.check, { DIR: D.box, PM2: "logistics-app" });
		const fhAfter = fs.existsSync(fetchHead) ? fs.statSync(fetchHead).mtimeMs : null;
		r.push([field(x.out, "DRIFT_REMOTE") === C3, `${tag}§5 the check reads main's tip from origin itself, not the clone's stale origin/main (got ${short(field(x.out, "DRIFT_REMOTE"))})`]);
		r.push([git(D.box, "for-each-ref") === before && fhBefore === fhAfter, `${tag}§5 …and writes nothing into the clone: no ref moves, no FETCH_HEAD`]);
		git(D.box, "update-ref", "refs/remotes/origin/main", C3);
		return r;
	},
	checkExactMain(S, tag) {
		// ls-remote matches ref TAILS: a branch named a/refs/heads/main also
		// matches "refs/heads/main", and sorts first.
		resetBox(C2);
		git(D.seed, "push", "-q", "origin", `${C1}:refs/heads/a/refs/heads/main`);
		let x;
		try {
			x = runSh(S.check, { DIR: D.box, PM2: "logistics-app" });
		} finally {
			git(D.seed, "push", "-q", "origin", ":refs/heads/a/refs/heads/main");
		}
		return [[field(x.out, "DRIFT_REMOTE") === C3, `${tag}§5 main's tip is refs/heads/main exactly, never a branch whose name ends in it (got ${short(field(x.out, "DRIFT_REMOTE"))})`]];
	},
	checkRemoteUnreadable(S, tag) {
		// No stand-in for main's tip: the clone's last-fetched origin/main would
		// read a box that cannot reach origin as in-sync while main moved on.
		resetBox(C3);
		git(D.box, "remote", "set-url", "origin", path.join(T, "no-such-origin"));
		let x;
		try {
			x = runSh(S.check, { DIR: D.box, PM2: "logistics-app" });
		} finally {
			git(D.box, "remote", "set-url", "origin", D.origin);
		}
		return [[x.code === 0 && field(x.out, "DRIFT_STATE") === "remote-unreadable" && field(x.out, "DRIFT_REMOTE") === "",
			`${tag}§5 an origin the box cannot read → remote-unreadable, never in-sync from a stale origin/main (got ${field(x.out, "DRIFT_STATE")}, exit ${x.code})`]];
	},
	recordWaits(S, tag) {
		resetBox(C2);
		holdLock({ note: holderNote("someone-else"), seconds: 0.5 });
		const x = timed(() => runSh(S.record, { DIR: D.box, SHA: C2, DEPLOY_LOCK_WAIT_S: "10" }));
		settle();
		return [[x.code === 0 && verified() === C2 && /waiting up to 10s/.test(x.out),
			`${tag}§1 the record step waits (bounded) for any holder, then records (exit ${x.code}, ${x.ms} ms)`]];
	},
	rollbackWaits(S, tag) {
		resetBox(C3);
		holdLock({ note: holderNote("someone-else"), seconds: 0.5 });
		const x = timed(() => rollback(S, C2, { DEPLOY_LOCK_WAIT_S: "10" }));
		settle();
		return [[x.code === 0 && head() === C2 && /waiting up to 10s/.test(x.out),
			`${tag}§1 a rollback waits (bounded) for any holder, then rolls back (exit ${x.code}, ${x.ms} ms)`]];
	},
	deployWaitsForCheck(S, tag) {
		resetBox(C2);
		holdLock({ note: holderNote("remote-drift-check.sh"), seconds: 0.5 });
		const x = timed(() => runSh(S.deploy, deployEnv({ SHA: C3, DEPLOY_LOCK_WAIT_S: "10" })));
		settle();
		return [[x.code === 0 && head() === C3 && /waiting up to 10s/.test(x.out),
			`${tag}§1 a deploy waits for the drift check's read, then deploys (exit ${x.code}, ${x.ms} ms)`]];
	},
	deployFailsFast(S, tag) {
		resetBox(C2);
		const h = holdLock({ note: holderNote("remote-deploy.sh") });
		let x;
		try {
			x = timed(() => runSh(S.deploy, deployEnv({ SHA: C3, DEPLOY_LOCK_WAIT_S: "3" })));
		} finally {
			h.release();
		}
		return [[x.code === 75 && x.ms < 2500 && !/waiting up to/.test(x.out) && head() === C2,
			`${tag}§1 a deploy never waits for another deploy: 75 at once (exit ${x.code}, ${x.ms} ms)`]];
	},
	waitBounded(S, tag) {
		resetBox(C2);
		const h = holdLock({ note: holderNote("remote-deploy.sh") });
		let x;
		try {
			x = timed(() => runSh(S.record, { DIR: D.box, SHA: C2, DEPLOY_LOCK_WAIT_S: "1" }));
		} finally {
			h.release();
		}
		return [[x.code === 75 && verified() === "" && /lock .* is held/.test(x.out) && x.ms >= 900,
			`${tag}§1 the record step's wait is bounded: a holder that stays past it → 75, nothing recorded (exit ${x.code}, ${x.ms} ms)`]];
	},
	healPrep(S, tag) {
		// Heal prep: compare-and-swap against what the check saw: production's
		// record, HEAD and the marker.
		const r = [];
		let x;
		resetBox(C2);
		x = runSh(S.heal, { DIR: D.box, TARGET: C3, EXPECT: C2, ...boxSeen() });
		r.push([x.code === 0 && field(x.out, "HEAL_READY") === "yes" && marker() === C3, `${tag}§5 heal prep: box as the check saw it → ready, marker = target`]);
		x = runSh(S.deploy, deployEnv({ SHA: C3 }));
		r.push([x.code === 0 && head() === C3 && checkState(S) === "in-sync", `${tag}§5 the heal's exact-SHA deploy brings the box in sync`]);
		resetBox(C2);
		x = runSh(S.heal, { DIR: D.box, TARGET: C3, EXPECT: C1, ...boxSeen() });
		r.push([field(x.out, "HEAL_READY") === "no" && marker() === "", `${tag}§5 heal prep: the box moved since the check → not ready, NO marker written`]);
		x = runSh(S.heal, { DIR: D.box, TARGET: C3, EXPECT: C2, EXPECT_HEAD: C1, EXPECT_MARKER: "none" });
		r.push([field(x.out, "HEAL_READY") === "no" && /HEAD moved/.test(field(x.out, "HEAL_REASON")) && marker() === "",
			`${tag}§5 heal prep: HEAD moved since the check → not ready, NO marker written (got ${field(x.out, "HEAL_REASON")})`]);
		fs.writeFileSync(MARKER, C1);
		x = runSh(S.heal, { DIR: D.box, TARGET: C3, EXPECT: C2, EXPECT_HEAD: C2, EXPECT_MARKER: "none" });
		r.push([field(x.out, "HEAL_READY") === "no" && /marker changed/.test(field(x.out, "HEAL_REASON")) && marker() === C1,
			`${tag}§5 heal prep: the marker changed since the check → not ready, the marker left as it is (got ${field(x.out, "HEAL_REASON")})`]);
		x = runSh(S.heal, { DIR: D.box, TARGET: C3, EXPECT: C2, EXPECT_HEAD: C2, EXPECT_MARKER: C1 });
		r.push([field(x.out, "HEAL_READY") === "yes" && marker() === C3, `${tag}§5 heal prep: an old marker the check also saw → ready`]);
		resetBox(C2);
		x = runSh(S.heal, { DIR: D.box, TARGET: C3, EXPECT: C2 });
		r.push([x.code !== 0 && field(x.out, "HEAL_READY") === "" && marker() === "", `${tag}§5 heal prep: without HEAD and marker from the check it refuses to run (exit ${x.code})`]);
		fs.writeFileSync(MARKER, C3);
		x = runSh(S.heal, { DIR: D.box, TARGET: C3, EXPECT: C2, ...boxSeen() });
		r.push([field(x.out, "HEAL_READY") === "no", `${tag}§5 heal prep: already attempted → not ready`]);
		fs.rmSync(MARKER, { force: true });
		x = runSh(S.heal, { DIR: D.box, TARGET: S1, EXPECT: C2, ...boxSeen() });
		r.push([field(x.out, "HEAL_READY") === "no" && marker() === "", `${tag}§5 heal prep: a target main does not contain → not ready`]);
		return r;
	},
	rollbackMarker(S, tag) {
		// §4 writer 2: an auto-rollback records the rejected commit; drift must
		// alarm, and never deploy it again by itself.
		const r = [];
		resetBox(C2);
		runSh(S.deploy, deployEnv({ SHA: C3 }));
		const x = runSh(S.rollback, { DIR: D.box, PM2: "logistics-app", PREV: C2 });
		r.push([x.code === 0 && /ROLLBACK OK/.test(x.out) && head() === C2, `${tag}§4 rollback returns the box to PREV (code ${x.code})`]);
		r.push([marker() === C3, `${tag}§4 rollback records the REJECTED commit in the drift marker (got '${marker().slice(0, 7)}')`]);
		r.push([checkState(S) === "behind-already-attempted", `${tag}§4 after an auto-rollback the drift check ALARMS, it does not re-deploy the rejected commit`]);
		r.push([/^restart tag= fd9=closed/m.test(log("pm2")), `${tag}§7 the rollback's pm2 restart closes the lock FD too`]);
		return r;
	},
	pinRollbackKeepsPinMarker(S, tag) {
		// A pin to the commit already live (C2, main at C3) fails its checks and
		// rolls back to that same C2. The pin's marker, main's tip C3, stays: the
		// rejected C2 is not main's tip, so drift could never deploy it anyway,
		// and replacing the marker would let drift deploy C3 over the pin.
		const r = [];
		resetBox(C3, { detachAt: C2, verified: C2, started: C2 });
		const d = runSh(S.deploy, deployEnv({ REF: C2 }));
		r.push([d.code === 0 && marker() === C3 && lastField(d.stdout, "DEPLOYED_FROM") === C2,
			`${tag}§4 a pin to the live C2 sets the marker to main's tip C3 and names C2 as its rollback target (code ${d.code}, marker ${short(marker())})`]);
		const x = rollback(S, lastField(d.stdout, "DEPLOYED_FROM"), { RECORD_STATE: lastField(d.stdout, "DEPLOY_RECORD_STATE") });
		r.push([x.code === 0 && /ROLLBACK OK/.test(x.out) && head() === C2 && marker() === C3 && verified() === C2,
			`${tag}§4 …its rollback to that same C2 keeps the marker on main's tip C3 and records nothing new (marker ${short(marker())}, record ${short(verified())})`]);
		r.push([checkState(S) === "behind-already-attempted", `${tag}§4 …so drift still alarms over the pin; it never deploys C3 over it`]);
		return r;
	},
	manualPin(S, tag) {
		// §4 writer 3: a manual pin off main (the documented rollback path).
		const r = [];
		resetBox(C3);
		let x = runSh(S.deploy, deployEnv({ REF: C1 }));
		r.push([x.code === 0 && head() === C1 && !onMain(), `${tag}§4 a manual REF=<sha> deploy pins the box, detached (code ${x.code})`]);
		r.push([marker() === C3, `${tag}§4 a manual pin records main's tip in the drift marker`]);
		r.push([checkState(S) === "behind-already-attempted", `${tag}§4 drift ALARMS over a manual pin; it never deploys main over it by itself`]);
		x = runSh(S.deploy, deployEnv({ SHA: C3 }));
		r.push([x.code === 0 && head() === C3 && onMain() && checkState(S) === "in-sync", `${tag}§4 deploying main again ends the pin`]);
		return r;
	},
};

// ─────────────────────────────────── §9 the native-module probe opens a DB
// Measured on the VPS 2026-09-19: /usr/bin/node v20 passes
// require('better-sqlite3') and fails `new Database()`. A probe that only
// requires the module therefore waves a wrong-ABI build through to a restart
// that dies on boot.
const PROBE_CASES = {
	healthy(S, tag) {
		resetBox(C1);
		const x = runSh(S.deploy, deployEnv({ SHA: C2 }));
		return [[x.code === 0 && !/rebuild/.test(log("npm")), `${tag}§9 a module that opens a database is not rebuilt (code ${x.code})`]];
	},
	lazyAbi(S, tag) {
		resetBox(C1);
		const x = runSh(S.deploy, deployEnv({ SHA: C2, STUB_BSQL: "lazy-abi" }));
		return [
			[/rebuild/.test(log("npm")) && /native ABI mismatch detected/.test(x.out), `${tag}§9 require() OK but new Database() throws → the deploy REBUILDS better-sqlite3`],
			[x.code === 0 && head() === C2 && /restart/.test(log("pm2")), `${tag}§9 …and once rebuilt it builds and restarts normally (code ${x.code})`],
		];
	},
	stillBroken(S, tag) {
		resetBox(C1);
		const x = runSh(S.deploy, deployEnv({ SHA: C2, STUB_BSQL: "broken" }));
		return [[lastField(x.stdout, "DEPLOY_RESULT") === "unbuilt" && /still fails to load after rebuild/.test(x.out) && !/restart/.test(log("pm2")) && !/^build /m.test(log("npm")),
			`${tag}§9 still unable to open a database after the rebuild → the deploy builds and restarts nothing, and reports DEPLOY_RESULT=unbuilt (code ${x.code}, result ${lastField(x.stdout, "DEPLOY_RESULT") || "none"})`]];
	},
	rollbackLazyAbi(S, tag) {
		resetBox(C2);
		const x = runSh(S.rollback, { DIR: D.box, PM2: "logistics-app", PREV: C1, STUB_BSQL: "lazy-abi" });
		return [[x.code === 0 && /rebuild/.test(log("npm")), `${tag}§9 the rollback's probe opens a database too: require() OK + construction throws → rebuild (code ${x.code})`]];
	},
};

// ─────────────────────────────────────────── §15 the restart is proven
// `pm2 restart` can fail, or "succeed" without restarting anything, while the
// OLD process keeps serving, and every check after it would read that old
// process. So the deploy and the rollback each prove the restart took: pm2
// exits 0 AND this process's pm_uptime, read BY NAME from `pm2 jlist` (the
// stub lists another tenant's process first), moved. Otherwise nothing is
// marked started or recorded, and the deploy (or the rollback) fails.
const RESTART_CASES = {
	deployProven(S, tag) {
		resetBox(C1, { verified: C1, started: C1 });
		const x = runSh(S.deploy, deployEnv({ SHA: C2 }));
		return [[x.code === 0 && started() === C2 && /^restarting logistics-app: pm2 returned 0, start time 1000 -> 1001, status online/m.test(x.out),
			`${tag}§15 a restart pm2 answers 0 for, whose start time moved (1000 → 1001, read by name past another tenant's process), marks C2 started (code ${x.code}, started ${short(started())})`]];
	},
	deployProvenThroughNotice(S, tag) {
		// pm2's CLI prints its out-of-date notice on stdout ahead of jlist's JSON.
		// The deploy still reads the JSON line: it builds with pm2's interpreter
		// (off the PATH here, as /opt/node22 is on the box), and proves the restart.
		resetBox(C1, { verified: C1, started: C1 });
		const x = runSh(S.deploy, deployEnv({ SHA: C2, STUB_PM2_JLIST_NOISE: "1" }));
		return [
			[x.code === 0 && started() === C2 && /^restarting logistics-app: pm2 returned 0, start time 1000 -> 1001, status online/m.test(x.out),
				`${tag}§15 with pm2's out-of-date notice ahead of jlist's JSON, the restart is still proven and C2 marked started (code ${x.code}, started ${short(started())})`],
			[x.out.split("\n").includes(`pm2 interpreter: ${ENV.STUB_NODE}`) && x.out.split("\n").some((l) => l.startsWith(`building with:   ${ENV.STUB_NODE} `)),
				`${tag}§15 …and it builds with pm2's own interpreter, never PATH's node`],
		];
	},
	rollbackThroughNotice(S, tag) {
		resetBox(C3, { verified: C1, started: C3 });
		const x = rollback(S, C2, { RECORD_STATE: "ok", STUB_PM2_JLIST_NOISE: "1" });
		return [[x.code === 0 && /ROLLBACK OK/.test(x.out) && x.out.split("\n").includes(`pm2 interpreter: ${ENV.STUB_NODE}`) && started() === C2 && verified() === C2,
			`${tag}§15 a rollback with pm2's notice ahead of jlist's JSON builds with pm2's interpreter, proves its restart and records C2 (code ${x.code}, record ${short(verified())})`]];
	},
	deployNoInterpreter(S, tag) {
		// jlist does not list the process: no guess at PATH's node.
		resetBox(C1, { verified: C1, started: C1 });
		const x = runSh(S.deploy, deployEnv({ SHA: C2, STUB_PM2_MISSING: "1" }));
		return [
			[x.code === 1 && /::error::cannot read the interpreter pm2 runs logistics-app with/.test(x.out)
				&& !/install-start/.test(log("npm")) && !/^restart /m.test(log("pm2")) && started() === C1 && lastField(x.stdout, "DEPLOY_RESULT") === "",
			`${tag}§15 a deploy that cannot read pm2's interpreter refuses to build: nothing installed, built or restarted (code ${x.code})`],
			// Read before the checkout, as the rollback reads it: a refusal after
			// it left HEAD on C2, never built, with no DEPLOY_RESULT to roll back on.
			[head() === C1 && onMain() && git(D.box, "rev-parse", "main") === C1 && !/::group::fetch \+ checkout/.test(x.out),
				`${tag}§15 …and refuses before its checkout: HEAD and main stay on C1, nothing fetched or checked out (HEAD ${short(head())}, main ${short(git(D.box, "rev-parse", "main"))})`],
		];
	},
	rollbackNoInterpreter(S, tag) {
		resetBox(C3, { verified: C1, started: C3 });
		const x = rollback(S, C2, { RECORD_STATE: "ok", STUB_PM2_MISSING: "1" });
		return [[x.code === 1 && /ROLLBACK FAILED — cannot read the interpreter/.test(x.out) && head() === C3
			&& !/install-start/.test(log("npm")) && !/^restart /m.test(log("pm2")) && marker() === C3 && verified() === C1,
		`${tag}§15 a rollback that cannot read pm2's interpreter refuses before its checkout: HEAD stays C3, nothing built or restarted, the marker still names C3 (code ${x.code}, HEAD ${short(head())})`]];
	},
	deployRestartFails(S, tag) {
		// pm2 answers 1. Its start time moved all the same, so only the exit
		// code can catch this one.
		resetBox(C1, { verified: C1, started: C1 });
		const x = runSh(S.deploy, deployEnv({ SHA: C2, STUB_PM2_RESTART_RC: "1" }));
		return [[x.code === 0 && /^restart /m.test(log("pm2")) && /::error::pm2 exited 1 restarting logistics-app/.test(x.out)
			&& started() === C1 && verified() === C1 && lastField(x.stdout, "DEPLOY_RESULT") === "unproven",
		`${tag}§15 a restart pm2 answers 1 for is reported as DEPLOY_RESULT=unproven, with C2 not marked started, so the action checks, rolls back and never records it (code ${x.code}, result ${lastField(x.stdout, "DEPLOY_RESULT") || "none"}, started ${short(started())})`]];
	},
	deployRestartNoop(S, tag) {
		// pm2 answers 0, but the start time never moved: the old process serves.
		resetBox(C1, { verified: C1, started: C1 });
		const x = runSh(S.deploy, deployEnv({ SHA: C2, STUB_PM2_RESTART_NOOP: "1" }));
		return [[x.code === 0 && /::error::the restart of logistics-app did not take/.test(x.out)
			&& started() === C1 && verified() === C1 && lastField(x.stdout, "DEPLOY_RESULT") === "unproven",
		`${tag}§15 a restart whose start time never moved is reported as DEPLOY_RESULT=unproven, with C2 not marked started (code ${x.code}, result ${lastField(x.stdout, "DEPLOY_RESULT") || "none"}, started ${short(started())})`]];
	},
	rollbackRestartFails(S, tag) {
		resetBox(C3, { verified: C1, started: C3 });
		const x = rollback(S, C2, { RECORD_STATE: "ok", STUB_PM2_RESTART_RC: "1" });
		return [[x.code === 1 && /ROLLBACK FAILED — the restart of logistics-app at [0-9a-f]{40} is not proven/.test(x.out) && !/ROLLBACK OK/.test(x.out)
			&& started() === C3 && verified() === C1 && marker() === C3,
		`${tag}§15 a rollback whose restart pm2 answers 1 for fails without polling: C2 not marked started, not recorded, and the marker still names C3 (code ${x.code}, started ${short(started())}, record ${short(verified())})`]];
	},
	rollbackRestartNoop(S, tag) {
		resetBox(C3, { verified: C1, started: C3 });
		const x = rollback(S, C2, { RECORD_STATE: "ok", STUB_PM2_RESTART_NOOP: "1" });
		return [[x.code === 1 && /::error::the restart of logistics-app did not take/.test(x.out) && !/ROLLBACK OK/.test(x.out)
			&& started() === C3 && verified() === C1 && marker() === C3,
		`${tag}§15 a rollback whose restart never moved the start time fails without polling the old process: nothing marked started or recorded (code ${x.code}, started ${short(started())}, record ${short(verified())})`]];
	},
};

// The block that restarts and proves it, byte-identical in both scripts that
// restart, and nothing marked started before the proof.
function restartBlock(text) {
	const a = text.indexOf("# >>> pm2-restart");
	const b = text.indexOf("# <<< pm2-restart");
	return a >= 0 && b > a ? text.slice(a, b) : null;
}
function restartPins(scripts, tag = "") {
	const d = restartBlock(scripts.deploy);
	const r = restartBlock(scripts.rollback);
	const startedAfterProof = (t) => {
		const end = t.indexOf("# <<< pm2-restart");
		const mark = t.indexOf("refs/logisx/started-deploy \"$");
		const gate = t.indexOf('if [ "$RESTART_OK" != 1 ]; then', end);
		return end > 0 && gate > end && mark > gate;
	};
	return [
		[d && r && d === r, `${tag}§7 the pm2-restart block is byte-identical in remote-deploy.sh and remote-rollback.sh`],
		[startedAfterProof(scripts.deploy) && startedAfterProof(scripts.rollback),
			`${tag}§7 both scripts mark a commit started only after the pm2-restart block, behind its RESTART_OK gate`],
	];
}

// The probe's exact text, shared by the static pin and the mutants below.
const DB_PROBE = `node -e "new (require('better-sqlite3'))(':memory:').close()"`;
const REQUIRE_ONLY_PROBE = `node -e "require('better-sqlite3')"`;
function probePins() {
	const scripts = [
		["remote-deploy.sh", REAL.deploy],
		["remote-rollback.sh", REAL.rollback],
		["backup.sh", fs.readFileSync(path.join(__dirname, "..", "backup.sh"), "utf8")],
	];
	for (const [name, text] of scripts) {
		// Every `-e '...require(better-sqlite3)...'` line outside a comment is a
		// capability probe, whichever quote style it uses.
		const probes = text.split("\n").filter((l) => !/^\s*#/.test(l) && /-e\s+["'][^"']*require\(\s*["']better-sqlite3["']\s*\)/.test(l));
		const opens = probes.filter((l) => /new \(require\(\s*["']better-sqlite3["']\s*\)\)\(\s*["']:memory:["']\s*\)\.close\(\)/.test(l));
		ok(probes.length > 0 && opens.length === probes.length,
			`§9 every better-sqlite3 probe in ${name} opens a database, not just require()s it (${opens.length} of ${probes.length})`);
	}
	ok(REAL.deploy.split(DB_PROBE).length - 1 === 2 && REAL.rollback.split(DB_PROBE).length - 1 === 2,
		"§9 the deploy and the rollback each probe before and after their rebuild — all with the same text the mutants swap");
}

// ─────────────────────────────── §16 the install leaves the lockfiles alone
// The root install's postinstall ran a plain `npm install` in client/, and the
// box's npm rewrote client/package-lock.json on every deploy, leaving the server
// checkouts modified. Each script's install line is run for real with the npm
// on PATH, offline, in a root + client/ layout whose client lockfile is valid
// but not in npm's own layout, so any write to it shows. The bare command with
// that plain postinstall is the control: it must rewrite the file, or this
// check proves nothing. The repo's own postinstall (package.json) is then run
// for real under a root `npm install`, `npm ci` and `npm cit`: none may rewrite
// the client lockfile, and only `npm ci`/`npm cit` may clear client/node_modules
// (the mark of a nested `npm ci`), except when client/node_modules is a link
// (a worktree sharing the main checkout's): the folder it points to must keep
// its contents. The installs run side by side, each in a directory of its own.
async function installPins() {
	const INSTALL = /^\s*(?:npm_config_\w+=\S+\s+)*npm\s+(?:install|i|ci)\b/;
	const PLAIN_POSTINSTALL = "cd client && npm install --no-audit --no-fund";
	const REPO_POSTINSTALL = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")).scripts.postinstall;
	const lockAfter = (cmd, postinstall = PLAIN_POSTINSTALL, { linked = false } = {}) => new Promise((resolve) => {
		const d = fs.mkdtempSync(path.join(T, "install-"));
		const modules = linked ? path.join(d, "shared-client-modules") : path.join(d, "client", "node_modules");
		fs.mkdirSync(modules, { recursive: true });
		fs.mkdirSync(path.join(d, "client"), { recursive: true });
		if (linked) fs.symlinkSync(modules, path.join(d, "client", "node_modules"));
		fs.writeFileSync(path.join(modules, ".mark"), "");
		fs.writeFileSync(path.join(d, "package.json"), JSON.stringify({ name: "root", version: "1.0.0", scripts: { postinstall, test: "true" } }));
		fs.writeFileSync(path.join(d, "package-lock.json"),
			JSON.stringify({ name: "root", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "root", version: "1.0.0" } } }));
		fs.writeFileSync(path.join(d, "client", "package.json"), JSON.stringify({ name: "client", version: "1.0.0" }));
		const lock = JSON.stringify({ name: "client", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "client", version: "1.0.0" } } });
		fs.writeFileSync(path.join(d, "client", "package-lock.json"), lock);
		spawn("sh", ["-c", cmd.replace(/\s*\|\|.*$/, "")], {
			cwd: d, stdio: "ignore", timeout: 60000,
			env: { ...process.env, npm_config_offline: "true", npm_config_update_notifier: "false" },
		}).on("close", (code) => resolve({
			code,
			rewritten: fs.readFileSync(path.join(d, "client", "package-lock.json"), "utf8") !== lock,
			cleared: !fs.existsSync(path.join(modules, ".mark")),
		}));
	});
	const scripts = [["remote-deploy.sh", REAL.deploy], ["remote-rollback.sh", REAL.rollback]].map(([name, text]) =>
		[name, text.split("\n").filter((l) => !/^\s*#/.test(l) && INSTALL.test(l))]);
	const [control, repoInstall, repoCi, repoCit, repoCiLinked, ...runs] = await Promise.all([
		lockAfter("npm install --silent --no-audit --no-fund"),
		lockAfter("npm install --silent --no-audit --no-fund", REPO_POSTINSTALL),
		lockAfter("npm ci --silent --no-audit --no-fund", REPO_POSTINSTALL),
		lockAfter("npm cit --silent --no-audit --no-fund", REPO_POSTINSTALL),
		lockAfter("npm ci --silent --no-audit --no-fund", REPO_POSTINSTALL, { linked: true }),
		...scripts.map(([, installs]) => (installs.length === 1 ? lockAfter(installs[0].trim()) : null)),
	]);
	ok(repoCit.code === 0 && !repoCit.rewritten && repoCit.cleared,
		`§16 the repo's postinstall, under npm cit, runs npm ci in client/ too (code ${repoCit.code}, rewritten ${repoCit.rewritten}, cleared ${repoCit.cleared})`);
	ok(repoCiLinked.code === 0 && !repoCiLinked.rewritten && !repoCiLinked.cleared,
		`§16 under npm ci, a client/node_modules that is a link keeps the folder it points to (code ${repoCiLinked.code}, rewritten ${repoCiLinked.rewritten}, emptied ${repoCiLinked.cleared})`);
	ok(control.code === 0 && control.rewritten && !control.cleared,
		`§16 control: a bare npm install rewrites the client lockfile through the postinstall (code ${control.code}, rewritten ${control.rewritten})`);
	ok(repoInstall.code === 0 && !repoInstall.rewritten && !repoInstall.cleared,
		`§16 the repo's postinstall, under a bare npm install, installs client/ without rewriting its lockfile (code ${repoInstall.code}, rewritten ${repoInstall.rewritten}, cleared ${repoInstall.cleared})`);
	ok(repoCi.code === 0 && !repoCi.rewritten && repoCi.cleared,
		`§16 the repo's postinstall, under npm ci, runs npm ci in client/ (code ${repoCi.code}, rewritten ${repoCi.rewritten}, cleared ${repoCi.cleared})`);
	scripts.forEach(([name, installs], i) => {
		ok(installs.length === 1 && /^\s*npm_config_save=false npm install\b/.test(installs[0]),
			`§16 ${name} installs once, with npm_config_save=false (got ${JSON.stringify(installs.map((l) => l.trim()))})`);
		if (installs.length !== 1) return;
		ok(runs[i].code === 0 && !runs[i].rewritten,
			`§16 ${name}'s install line leaves the client lockfile as committed (code ${runs[i].code}, rewritten ${runs[i].rewritten})`);
	});
}

// ───────────────────────────────────────── §6 runner-side ssh helpers
const RETRY = path.join(DEPLOY_DIR, "ssh-retry.sh");
// A sleep that logs what it was asked to wait and returns at once, first on
// PATH, so ssh-retry.sh's own budget runs without its waits.
let sleepLogBin = null;
function sleepLogBinDir() {
	if (sleepLogBin) return sleepLogBin;
	sleepLogBin = path.join(T, "sleep-log-bin");
	fs.mkdirSync(sleepLogBin, { recursive: true });
	writeExec(path.join(sleepLogBin, "sleep"), '#!/bin/bash\necho "$1" >> "$STUB_SLEEP_LOG"\n');
	return sleepLogBin;
}
function runRetry(codes, backoff, script = RETRY, extraEnv = {}) {
	for (const f of fs.readdirSync(D.logs)) fs.rmSync(path.join(D.logs, f), { force: true });
	const codesFile = path.join(T, "ssh-codes");
	const countFile = path.join(T, "ssh-count");
	fs.writeFileSync(codesFile, codes.join("\n") + "\n");
	fs.rmSync(countFile, { force: true });
	const env = { ...ENV, STUB_SSH_CODES: codesFile, STUB_SSH_COUNT: countFile, ...extraEnv };
	if (backoff !== undefined) env.SSH_RETRY_BACKOFF = backoff;
	const r = spawnSync("bash", [script, "root@203.0.113.9", "DIR='/x' bash -s"], { input: "echo payload\nexit 0", env, encoding: "utf8", timeout: 30000 });
	const n = Number((fs.existsSync(countFile) && fs.readFileSync(countFile, "utf8").trim()) || 0);
	const payloads = Array.from({ length: n }, (_, i) => fs.readFileSync(path.join(D.logs, `ssh-payload.${i + 1}`), "utf8"));
	const args = n ? fs.readFileSync(path.join(D.logs, "ssh-args.1"), "utf8") : "";
	return { code: r.status, out: `${r.stdout}${r.stderr}`, n, payloads, args };
}

// What the runner makes of a workflow command: `::error title=T::M` becomes a
// check-run annotation with level "failure", title T and message M. Enough of
// it to hand ssh-retry.sh's REAL output to drift-gate.js.
function annotationsFrom(out) {
	const unescape = (s) => s.replace(/%0D/gi, "\r").replace(/%0A/gi, "\n").replace(/%3A/gi, ":").replace(/%2C/gi, ",").replace(/%25/g, "%");
	return out.split("\n").map((l) => /^::(error|warning|notice)(?: ([^:]*))?::(.*)$/.exec(l)).filter(Boolean).map(([, level, props = "", message]) => ({
		annotation_level: level === "error" ? "failure" : level,
		title: unescape((/(?:^|,)title=([^,]*)/.exec(props) || [])[1] || ""),
		message: unescape(message),
	}));
}

// ⚠️ ssh-retry.sh's give-up line is a contract with scripts/deploy/drift-gate.js,
// which reads it back as an annotation to tell a staging job that never reached
// the VPS (re-run on a new runner) from one that failed (alarm).
// Title and message are both pinned: the gate matches either, and Deploy runs
// from before the title carry only the message.
const GIVE_UP = "::error title=VPS unreachable::ssh failed to connect after 3 attempts — runner→VPS network, not the deploy";
function giveUpPins(x, tag = "") {
	const gate = require("./deploy/drift-gate.js");
	const notes = annotationsFrom(x.out);
	return [
		[x.out.split("\n").includes(GIVE_UP), `${tag}§6 ssh-retry: gives up with exactly ${JSON.stringify(GIVE_UP)} (got ${JSON.stringify(x.out.split("\n").filter((l) => /^::error/.test(l)))})`],
		[x.out.split("\n").filter((l) => /^::error/.test(l)).length === 1, `${tag}§6 ssh-retry: one error line, printed once, after the LAST attempt`],
		[gate.neverReachedVps(notes), `${tag}§6 drift-gate.js reads that line, as the annotation GitHub makes of it, as "never reached the VPS"`],
		[!gate.neverReachedVps(notes.filter((a) => a.annotation_level !== "failure")), `${tag}§6 …and never the per-attempt warnings on their own`],
	];
}

function sshScenarios() {
	let x = runRetry([255, 255, 0], "0 0 0 0");
	ok(x.code === 0 && x.n === 3, `§6 ssh-retry: two transport failures then success → exit 0 after 3 attempts (code ${x.code}, n ${x.n})`);
	ok(x.payloads.every((p) => p === "echo payload\nexit 0"), "§6 ssh-retry: the full payload is replayed on every attempt");
	ok(/root@203\.0\.113\.9/.test(x.args) && /DIR='\/x' bash -s/.test(x.args) && /deploy_key/.test(x.args), "§6 ssh-retry: destination, remote command and the deploy key are passed to ssh");
	const recovered = annotationsFrom(x.out);
	ok(recovered.length === 2 && recovered.every((a) => a.annotation_level === "warning") && !require("./deploy/drift-gate.js").neverReachedVps(recovered),
		"§6 ssh-retry: a connection that recovered leaves warnings only, which the gate never reads as unreached");
	x = runRetry([3], "0 0 0 0");
	ok(x.code === 3 && x.n === 1, `§6 ssh-retry: a REMOTE failure passes straight through, no retry (code ${x.code}, n ${x.n})`);
	ok(!/^::error/m.test(x.out), "§6 ssh-retry: …and prints no give-up line: a deploy that connected and failed must still alarm");
	x = runRetry([75], "0 0 0 0");
	ok(x.code === 75 && x.n === 1, `§6 ssh-retry: the lock's 75 is NOT retried (code ${x.code}, n ${x.n})`);
	x = runRetry([255, 255, 255], "0 0");
	ok(x.code === 255 && x.n === 3 && /after 3 attempts/.test(x.out), `§6 ssh-retry: gives up after backoff+1 attempts with exit 255 (code ${x.code}, n ${x.n})`);
	record(giveUpPins(x));
	// The budget every workflow gets: no SSH_RETRY_BACKOFF set.
	const sleepLog = path.join(T, "ssh-retry-sleeps");
	fs.rmSync(sleepLog, { force: true });
	x = runRetry(Array(8).fill(255), undefined, RETRY, { STUB_SLEEP_LOG: sleepLog, PATH: `${sleepLogBinDir()}:${ENV.PATH}` });
	const waits = fs.existsSync(sleepLog) ? fs.readFileSync(sleepLog, "utf8").split("\n").filter(Boolean) : [];
	ok(x.code === 255 && x.n === 2, `§6 ssh-retry: with no SSH_RETRY_BACKOFF, a host that never answers is tried exactly 2 times, then exit 255 (code ${x.code}, n ${x.n})`);
	ok(x.out.split("\n").includes(GIVE_UP.replace("after 3 attempts", "after 2 attempts")), `§6 ssh-retry: …and the give-up line says "after 2 attempts" (got ${JSON.stringify(x.out.split("\n").filter((l) => /^::error/.test(l)))})`);
	ok(waits.join() === "15", `§6 ssh-retry: …after one 15 s wait, so a runner that cannot connect gives up in about a minute (waits: ${waits.join(", ") || "none"})`);

	const setup = path.join(DEPLOY_DIR, "ssh-setup.sh");
	const home2 = fs.mkdtempSync(path.join(T, "home-"));
	const runSetup = (key, known) => spawnSync("bash", [setup], { env: { PATH: ENV.PATH, HOME: home2, VPS_SSH_KEY: key, VPS_SSH_KNOWN_HOSTS: known }, encoding: "utf8" });
	let s = runSetup("KEY", "");
	ok(s.status === 1 && /VPS_SSH_KNOWN_HOSTS is empty/.test(s.stdout + s.stderr), "§6 ssh-setup: an EMPTY pinned host key is refused (a file-size test cannot see one)");
	s = runSetup("KEY", " \n\t ");
	ok(s.status === 1, "§6 ssh-setup: a whitespace-only host key is refused too");
	s = runSetup("", "203.0.113.9 ssh-ed25519 AAAA");
	ok(s.status === 1 && /VPS_SSH_KEY is empty/.test(s.stdout + s.stderr), "§6 ssh-setup: an empty deploy key is refused");
	s = runSetup("KEY", "203.0.113.9 ssh-ed25519 AAAA");
	const kf = path.join(home2, ".ssh", "known_hosts");
	const df = path.join(home2, ".ssh", "deploy_key");
	ok(s.status === 0 && fs.readFileSync(kf, "utf8") === "203.0.113.9 ssh-ed25519 AAAA\n" && fs.readFileSync(df, "utf8") === "KEY\n", "§6 ssh-setup: writes the key and the pinned host key");
	ok((fs.statSync(df).mode & 0o777) === 0o600 && (fs.statSync(kf).mode & 0o777) === 0o600 && (fs.statSync(path.dirname(kf)).mode & 0o777) === 0o700, "§6 ssh-setup: 600 files in a 700 directory");
}

// ─────────────────────────────────────────────────────────── §7 source pins
function lockBlock(text) {
	const a = text.indexOf("# >>> deploy-lock");
	const b = text.indexOf("# <<< deploy-lock");
	return a >= 0 && b > a ? text.slice(a, b) : null;
}
function verifiedBlock(text) {
	const a = text.indexOf("# >>> verified-record");
	const b = text.indexOf("# <<< verified-record");
	return a >= 0 && b > a ? text.slice(a, b) : null;
}
// The box's two refs and the only scripts allowed to write each. The record
// (verified-deploy): the record step, after verification, and a rollback that
// serves again. The started mark: the deploy once pm2 reports the app online,
// and a rollback after its restart. Never the smoke check or the drift path.
const REF_WRITERS = {
	[VERIFIED_REF]: ["remote-record-verified.sh", "remote-rollback.sh"],
	[STARTED_REF]: ["remote-deploy.sh", "remote-rollback.sh"],
};
function refPins(scripts, tag = "") {
	const r = [];
	const code = (t) => t.split("\n").filter((l) => !/^\s*#/.test(l));
	const named = new Set(Object.values(scripts).flatMap((t) => t.match(/refs\/logisx\/[A-Za-z0-9._-]+/g) || []));
	r.push([JSON.stringify([...named].sort()) === JSON.stringify(Object.keys(REF_WRITERS).sort()),
		`${tag}§7 the remote scripts name exactly the two refs ${Object.keys(REF_WRITERS).join(" and ")} (got ${[...named].join(", ")})`]);
	// Every update-ref names its ref literally, so each write can be attributed.
	const writes = Object.entries(scripts).flatMap(([n, t]) => code(t).filter((l) => /\bupdate-ref\b/.test(l)).map((l) => [n, (/refs\/logisx\/[A-Za-z0-9._-]+/.exec(l) || [""])[0]]));
	r.push([writes.length >= 4 && writes.every(([, ref]) => ref),
		`${tag}§7 every update-ref in a remote script names its ref literally (${writes.length} found; unattributed in: ${writes.filter(([, ref]) => !ref).map(([n]) => n).join(", ") || "none"})`]);
	for (const [ref, want] of Object.entries(REF_WRITERS)) {
		const got = [...new Set(writes.filter(([, x]) => x === ref).map(([n]) => n))].sort();
		r.push([JSON.stringify(got) === JSON.stringify(want), `${tag}§7 only ${want.join(" and ")} write ${ref} (writers: ${got.join(", ") || "none"})`]);
	}
	return r;
}
// Every git fetch, pull and merge in a script that holds the lock runs with
// the lock FD closed: git may start a credential-cache daemon, which would
// inherit FD 9 and hold the lock after the script has exited.
function gitFdPins(S, tag = "") {
	return [["remote-deploy.sh", S.deploy], ["remote-rollback.sh", S.rollback], ["remote-record-verified.sh", S.record]].map(([name, text]) => {
		const lines = text.split("\n").filter((l) => !/^\s*#/.test(l) && /\bgit (fetch|pull|merge)(?=\s|$)/.test(l));
		const open = lines.filter((l) => !/9>&-/.test(l));
		return [open.length === 0 && (name !== "remote-deploy.sh" || lines.length >= 3),
			`${tag}§7 every git fetch/pull/merge in ${name} closes the lock FD (9>&-) (${lines.length} found; open: ${JSON.stringify(open.map((l) => l.trim()))})`];
	});
}
// The drift check reads the box under the deploy's own lock: the same file,
// computed the same way, taken with -n after ls-remote and before any read,
// released once the refs and the marker are read and before the HTTP probe.
// It never fetches. Who waits for a held lock is set per script.
function checkLockPins(S, tag = "") {
	const lockLines = (text) => text.split("\n").filter((l) => /^LOCK_(UID|DIR|FILE)=/.test(l)).join("\n");
	const code = (text) => text.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
	const c = code(S.check);
	const flockAt = c.indexOf("if ! flock -n 9; then");
	const releaseAt = c.indexOf("exec 9>&-");
	const others = { "remote-rollback.sh": S.rollback, "remote-record-verified.sh": S.record, "remote-drift-check.sh": S.check };
	const differ = Object.keys(others).filter((n) => lockLines(others[n]) !== lockLines(S.deploy));
	return [
		[/^LOCK_UID=/m.test(lockLines(S.deploy)) && differ.length === 0,
			`${tag}§7 the rollback, the record step and the drift check compute the account, the lock folder and the lock file exactly as remote-deploy.sh does (differ: ${differ.join(", ") || "none"})`],
		[flockAt > c.indexOf("git ls-remote origin refs/heads/main") && flockAt < c.indexOf("HEAD_SHA=$(git rev-parse HEAD)"),
			`${tag}§7 remote-drift-check.sh takes the lock (flock -n) after ls-remote and before it reads HEAD`],
		[releaseAt > c.indexOf('LAST=$(cat "$MARKER"') && releaseAt < c.indexOf("CODE=$(curl") && releaseAt < c.indexOf('echo "DRIFT_LOCAL='),
			`${tag}§7 remote-drift-check.sh lets go of the lock once refs and the marker are read, before the HTTP probe`],
		[!/\bgit fetch\b/.test(c), `${tag}§7 remote-drift-check.sh never fetches: it writes nothing into the clone`],
		[/by=remote-drift-check\.sh/.test(c), `${tag}§7 remote-drift-check.sh writes a holder note naming itself, which a deploy reads to decide to wait`],
		[/^LOCK_WAITS_FOR=drift-check$/m.test(S.deploy) && /^LOCK_WAITS_FOR=any$/m.test(S.rollback) && /^LOCK_WAITS_FOR=any$/m.test(S.record),
			`${tag}§7 a deploy waits only for the drift check; a rollback and the record step wait for any holder (bounded)`],
		[/^LOCK_WAIT_S=\$\{DEPLOY_LOCK_WAIT_S:-(1[5-9]|2\d|30)\}$/m.test(S.deploy), `${tag}§7 the bounded wait defaults to 15–30 s`],
	];
}

function sourcePins() {
	const ld = lockBlock(REAL.deploy);
	const lr = lockBlock(REAL.rollback);
	const lv = lockBlock(REAL.record);
	ok(ld && lr && lv && ld === lr && ld === lv, "§7 the deploy-lock block is byte-identical in remote-deploy.sh, remote-rollback.sh and remote-record-verified.sh");
	const lockAtRecord = REAL.record.indexOf("# >>> deploy-lock");
	ok(lockAtRecord > 0 && REAL.record.indexOf('cd "$DIR"') > lockAtRecord && REAL.record.indexOf("git rev-parse HEAD") > lockAtRecord,
		"§7 remote-record-verified.sh takes the lock before it reads the repo");
	ok(REAL.record.indexOf("SHA must be the full") > 0 && REAL.record.indexOf("SHA must be the full") < lockAtRecord, "§7 remote-record-verified.sh validates SHA before it takes the lock");
	// The verified-deploy record: one reading of it, in every script that reads it.
	const vd = verifiedBlock(REAL.deploy);
	ok(vd && vd === verifiedBlock(REAL.check) && vd === verifiedBlock(REAL.heal),
		"§7 the verified-record block is byte-identical in remote-deploy.sh, remote-drift-check.sh and remote-drift-heal.sh");
	record(checkLockPins(REAL));
	record(refPins(REMOTE_SCRIPTS));
	for (const [name, text] of [["remote-deploy.sh", REAL.deploy], ["remote-rollback.sh", REAL.rollback]]) {
		const lockAt = text.indexOf("# >>> deploy-lock");
		const cdAt = text.indexOf('cd "$DIR"');
		ok(lockAt > 0 && cdAt > lockAt, `§7 ${name} takes the lock before it touches the repo`);
		const pm2Lines = text.split("\n").filter((l) => /^\s*[^#]*\bpm2 (restart|jlist|start|reload)\b/.test(l));
		ok(pm2Lines.length > 0 && pm2Lines.every((l) => /9>&-/.test(l)), `§7 every pm2 call in ${name} closes the lock FD (9>&-)`);
		const code = text.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
		ok(!/pm2 (restart|reload|stop|delete) all\b/.test(code), `§7 ${name} never restarts ALL pm2 processes (23 other clients share the box)`);
	}
	record(gitFdPins(REAL));
	ok(REAL.deploy.indexOf("SHA must be a full") < REAL.deploy.indexOf("# >>> deploy-lock"), "§7 SHA is validated before the lock is even taken");
	ok(REAL.rollback.indexOf("PREV must be a full") > 0 && REAL.rollback.indexOf("PREV must be a full") < REAL.rollback.indexOf("# >>> deploy-lock"),
		"§7 the rollback validates PREV before the lock is even taken");
	for (const name of ["deploy", "rollback", "check", "heal"]) {
		ok(/\.drift-heal-attempted/.test(REAL[name]), `§7 ${name} uses the one marker filename, .drift-heal-attempted`);
	}
	const gi = fs.readFileSync(path.join(__dirname, "..", ".gitignore"), "utf8");
	ok(/^\.drift-heal-attempted$/m.test(gi), "§7 the marker stays gitignored (the dirty-tree check must not trip on it)");
}

// ──────────────────────────────────────────────────────────────── §8 mutants
// One job each (see "running it" below).
const mutant = (name, results, secs = 0) => job(`${M}${name}`, async () => expectCaught(name, await results()), secs);
function mutants() {
	// ssh-retry.sh's give-up line (§6): the title, the message and the level
	// are each pinned. Each mutant runs as a real script in the sandbox.
	const retryMutant = ([name, from, to]) => mutant(name, () => {
		const mutated = path.join(T, `ssh-retry-mutant-${Math.random().toString(36).slice(2)}.sh`);
		fs.writeFileSync(mutated, swap(fs.readFileSync(RETRY, "utf8"), from, to));
		return giveUpPins(runRetry([255, 255, 255], "0 0", mutated), M);
	});
	return [
		mutant("no box lock", () => lockScenario({ ...REAL, deploy: cut(REAL.deploy), rollback: cut(REAL.rollback) }, M), 2),
		mutant("SHA ignored", () => PIN_CASES.exact({ ...REAL, deploy: swap(REAL.deploy, 'if [ -n "$SHA" ]; then\n\tif ! git cat-file', 'if false; then\n\tif ! git cat-file') }, M)),
		mutant("no-op check removed (deploys backwards)", () => PIN_CASES.noop({ ...REAL, deploy: swap(REAL.deploy, '[ "$SHA" != "$LIVE" ] && git merge-base', 'false && git merge-base') }, M)),
		mutant("the rollback takes any PREV", () => PIN_CASES.badInput({ ...REAL, rollback: swap(REAL.rollback, 'if ! [[ "$PREV" =~ ^[0-9a-f]{40}$ ]]; then', "if false; then") }, M)),
		mutant("the fast-forward merge keeps the lock FD", () => gitFdPins({ ...REAL, deploy: swap(REAL.deploy, 'git merge --ff-only "$SHA" 9>&-', 'git merge --ff-only "$SHA"') }, M)),
		mutant("the deploy writes the verified record at restart", () => refPins({
			...REMOTE_SCRIPTS,
			"remote-deploy.sh": swap(REMOTE_SCRIPTS["remote-deploy.sh"], 'refs/logisx/started-deploy "$NEW"', 'refs/logisx/verified-deploy "$NEW"'),
		}, M)),
		mutant("the smoke check marks a commit started", () => refPins({
			...REMOTE_SCRIPTS,
			"remote-smoke.sh": `${REMOTE_SCRIPTS["remote-smoke.sh"]}git update-ref refs/logisx/started-deploy HEAD\n`,
		}, M)),
		mutant("failed pull ignored", () => PIN_CASES.pullFails({
			...REAL,
			deploy: swap(REAL.deploy, "if ! { git checkout main && git pull --ff-only origin main 9>&-; }; then", "if ! { git checkout main && git pull --ff-only origin main 9>&- || true; }; then"),
		}, M)),
		mutant("pm2 inherits the lock FD", () => PIN_CASES.exact({ ...REAL, deploy: swap(REAL.deploy, 'pm2 restart "$PM2" --silent 9>&-', 'pm2 restart "$PM2" --silent') }, M)),
		mutant("rollback leaves no marker", () => DRIFT_CASES.rollbackMarker({ ...REAL, rollback: swap(REAL.rollback, 'printf \'%s\' "$FAILED" > "$DIR/.drift-heal-attempted"', "true") }, M)),
		mutant("manual pin leaves no marker", () => DRIFT_CASES.manualPin({ ...REAL, deploy: swap(REAL.deploy, 'printf \'%s\' "$PIN_MAIN" > "$DIR/.drift-heal-attempted"', "true") }, M)),
		mutant("heal prep skips its compare-and-swap", () => DRIFT_CASES.healPrep({ ...REAL, heal: swap(REAL.heal, '[ "$NOW" = "$EXPECT" ] ||', "true ||") }, M), 1),
		mutant("heal prep skips its HEAD compare", () => DRIFT_CASES.healPrep({ ...REAL, heal: swap(REAL.heal, '[ "$HEAD_NOW" = "$EXPECT_HEAD" ] ||', "true ||") }, M), 1),
		mutant("heal prep skips its marker compare", () => DRIFT_CASES.healPrep({ ...REAL, heal: swap(REAL.heal, '[ "${SEEN:-none}" = "$EXPECT_MARKER" ] ||', "true ||") }, M), 1),
		mutant("the drift check ignores a held deploy lock", () => DRIFT_CASES.checkLocked({ ...REAL, check: swap(REAL.check, "if ! flock -n 9; then", "if false; then") }, M)),
		mutant("the drift check never calls a lock stuck", () => DRIFT_CASES.checkLockStuck({ ...REAL, check: swap(REAL.check, "-mmin +30", "-mmin +999999") }, M)),
		mutant("the drift check holds the lock through its HTTP probe", () => checkLockPins({
			...REAL,
			check: swap(swap(REAL.check, "# Refs and the marker are read: let a deploy have the box before the probe.\nexec 9>&-\n", ""),
				'echo "DRIFT_LOCAL=$LOCAL"', 'exec 9>&-\necho "DRIFT_LOCAL=$LOCAL"'),
		}, M)),
		mutant("ls-remote takes the first ref whose tail matches", () => DRIFT_CASES.checkExactMain({
			...REAL,
			check: swap(REAL.check, "awk '$2==\"refs/heads/main\"{print $1}'", "cut -f1 | head -1"),
		}, M)),
		mutant("an unreadable origin falls back to the clone's origin/main", () => DRIFT_CASES.checkRemoteUnreadable({
			...REAL,
			check: swap(REAL.check, '\techo "could not read main\'s tip from origin (git ls-remote)"\n\techo "DRIFT_STATE=remote-unreadable"\n\texit 0\n', "\tREMOTE=$(git rev-parse origin/main)\n"),
		}, M)),
		mutant("the drift check fetches again", () => DRIFT_CASES.checkReadsOnly({
			...REAL,
			check: swap(REAL.check, "REMOTE=$(ls_main 2>/dev/null | awk '$2==\"refs/heads/main\"{print $1}')", "git fetch --quiet origin; REMOTE=$(git rev-parse origin/main)"),
		}, M)),
		mutant("a rollback fails fast on the drift check's read", () => DRIFT_CASES.rollbackWaits({ ...REAL, rollback: swap(REAL.rollback, "LOCK_WAITS_FOR=any", "LOCK_WAITS_FOR=drift-check") }, M), 1),
		mutant("the record step fails fast on the drift check's read", () => DRIFT_CASES.recordWaits({ ...REAL, record: swap(REAL.record, "LOCK_WAITS_FOR=any", "LOCK_WAITS_FOR=drift-check") }, M), 1),
		mutant("a deploy waits for another deploy", () => DRIFT_CASES.deployFailsFast({ ...REAL, deploy: swap(REAL.deploy, "LOCK_WAITS_FOR=drift-check", "LOCK_WAITS_FOR=any") }, M), 3),
		mutant("a deploy ignores the holder's note", () => DRIFT_CASES.deployWaitsForCheck({ ...REAL, deploy: swap(REAL.deploy, ' || [[ "$LOCK_HOLDER" == *"by=remote-drift-check.sh"* ]]', "") }, M), 1),
		mutant("deploy probe only require()s the module (passes under the wrong Node)", () => PROBE_CASES.lazyAbi({ ...REAL, deploy: swap(REAL.deploy, DB_PROBE, REQUIRE_ONLY_PROBE) }, M)),
		mutant("rollback probe only require()s the module", () => PROBE_CASES.rollbackLazyAbi({ ...REAL, rollback: swap(REAL.rollback, DB_PROBE, REQUIRE_ONLY_PROBE) }, M)),
		mutant("deploy restarts even when the rebuild did not help", () => PROBE_CASES.stillBroken({
			...REAL,
			deploy: swap(REAL.deploy, `|| { echo "::error::better-sqlite3 still fails to load after rebuild"; BUILT=0; }`, `|| echo "better-sqlite3 still fails to load after rebuild"`),
		}, M)),
		...[
			["ssh-retry drops the give-up title", "::error title=VPS unreachable::", "::error::"],
			["ssh-retry rewords the give-up message", "ssh failed to connect after $total attempts", "could not reach the VPS after $total attempts"],
			["ssh-retry gives up with a warning, not an error", 'echo "::error title=VPS unreachable::', 'echo "::warning title=VPS unreachable::'],
		].map(retryMutant),
		// §10: the smoke check's log tail with workflow commands left on.
		mutant("the smoke check prints the pm2 log with commands on", () => smokeLogPins(
			swap(swap(SMOKE, 'echo "::stop-commands::$tok"', ":"), 'echo "::$tok::"', ":"), M), 1),
		// §17: the smoke check reads the app's page.
		mutant("the smoke check passes on the API alone", () => smokePagePins(
			swap(SMOKE, 'elif [ "$PAGE_OK" != 1 ]; then', "elif false; then"), M), 1),
		mutant("the smoke check's page check passes without the app's mount point", () => smokePagePins(
			swap(SMOKE, "if [ \"$PAGE_CODE\" = \"200\" ] && grep -q 'id=\"app\"' \"$PAGE_BODY\"; then", 'if [ "$PAGE_CODE" = "200" ]; then'), M), 1),
		mutant("the page check asks again after an answer", () => smokePagePins(
			swap(SMOKE, 'if [ "$PAGE_CODE" != "000" ] || [ "$PAGE_TRY" = 3 ]; then break; fi', 'if [ "$PAGE_CODE" = "200" ] || [ "$PAGE_TRY" = 3 ]; then break; fi'), M), 1),
		mutant("the page check never asks again", () => smokePagePins(
			swap(SMOKE, 'if [ "$PAGE_CODE" != "000" ] || [ "$PAGE_TRY" = 3 ]; then break; fi', "break"), M), 1),
		// §11: a remote script that exits 255 itself, or lets errexit do it.
		mutant("remote-deploy.sh ends with exit 255", () => exitPins({ ...REMOTE_SCRIPTS, "remote-deploy.sh": `${REMOTE_SCRIPTS["remote-deploy.sh"]}exit 255\n` }, M)),
		mutant("remote-rollback.sh turns on errexit", () => exitPins({ ...REMOTE_SCRIPTS, "remote-rollback.sh": swap(REMOTE_SCRIPTS["remote-rollback.sh"], "set -uo pipefail", "set -euo pipefail") }, M)),
		mutant("remote-drift-check.sh gets a bare exit", () => exitPins({ ...REMOTE_SCRIPTS, "remote-drift-check.sh": swap(REMOTE_SCRIPTS["remote-drift-check.sh"], 'cd "$DIR" || exit 1', 'cd "$DIR" || exit') }, M)),

		mutant("the record script skips the deploy lock", () => lockScenario({ ...REAL, record: cut(REAL.record) }, M), 2),

		// §18: a failed install or build never takes the app's pages.
		mutant("the deploy builds straight into client/dist", () => BUILD_CASES.swap({ ...REAL, deploy: swap(REAL.deploy,
			"\tclient_build || BUILT=0\n", "\tnpm run build:client --silent || BUILT=0\n") }, M)),
		mutant("the deploy restarts after a failed build", () => BUILD_CASES["unbuilt-build"]({ ...REAL, deploy: swap(REAL.deploy,
			'if [ "$BUILT" != 1 ]; then\n\techo "::error::$NEW is checked out', 'if false; then\n\techo "::error::$NEW is checked out') }, M)),
		mutant("the deploy ignores a failed install", () => BUILD_CASES["unbuilt-install"]({ ...REAL, deploy: swap(REAL.deploy,
			' || { echo "::error::npm install failed at $NEW"; BUILT=0; }', "") }, M)),
		mutant("the swap takes a build with no index.html", () => BUILD_CASES["unbuilt-empty"]({ ...REAL, deploy: swap(REAL.deploy,
			"\telif ! client_whole client/dist.next; then", "\telif false; then") }, M)),
		mutant("the swap takes a build missing a bundle its index.html names", () => BUILD_CASES["unbuilt-bundleMissing"]({ ...REAL, deploy: swap(REAL.deploy,
			'\t\t[ -s "$1$a" ] || return 1\n', "") }, M)),
		mutant("the swap takes a build whose index.html names no bundle", () => BUILD_CASES["unbuilt-noBundle"]({ ...REAL, deploy: swap(REAL.deploy,
			'\t[ "$n" -gt 0 ]\n', "\ttrue\n") }, M)),
		mutant("client_whole counts /assets/ anywhere in index.html", () => {
			const loose = swap(REAL.deploy, `'(src|href)="/assets/[A-Za-z0-9._-]+\\.(js|css)"'`, "'/assets/[A-Za-z0-9._-]+\\.(js|css)'");
			return [...clientWholePins(loose, M), ...BUILD_CASES.noisyWhole({ ...REAL, deploy: loose }, M)];
		}),
		mutant("client_whole checks only the first bundle it names", () => BUILD_CASES["unbuilt-secondMissing"]({ ...REAL, deploy: swap(REAL.deploy,
			"\t\tn=$((n + 1))\n", "\t\tn=$((n + 1))\n\t\tbreak\n") }, M)),
		mutant("the CI step passes whatever client_whole says", () => ciWholeStepPins(swap(CI_YAML,
			"if ! client_whole client/dist; then", "if false; then"), REAL.deploy, M)),
		mutant("the CI step runs a block that lost its end marker", () => ciWholeStepPins(swap(CI_YAML,
			"*'client_whole() {'*$'\\n''# <<< client-build') ;;", "*'client_whole() {'*) ;;"), REAL.deploy, M)),
		mutant("the kept build is deleted with its stamp still on it", () => BUILD_CASES.keptStampFirst({ ...REAL, deploy: swap(REAL.deploy,
			"! rm -f client/dist.prev/.build-commit || ", "") }, M)),
		mutant("the deploy reads pm2's interpreter after its checkout", () => {
			const a = REAL.deploy.indexOf('echo "::group::resolve the Node this app actually runs on"');
			const end = 'echo "::endgroup::"\n';
			const b = REAL.deploy.indexOf(end, a) + end.length;
			const block = a >= 0 && b > a ? REAL.deploy.slice(a, b) : "(the interpreter group was not found)";
			const moved = swap(swap(REAL.deploy, block, ""), "# >>> client-build", `${block}\n# >>> client-build`);
			return RESTART_CASES.deployNoInterpreter({ ...REAL, deploy: moved }, M);
		}),
		mutant("the drift check reads the API alone", () => DRIFT_CASES.checkPage({ ...REAL, check: swap(REAL.check,
			'if [ "$CODE" = "200" ] && [ "$PAGE_OK" = 1 ]; then HEALTHY=1; fi', 'if [ "$CODE" = "200" ]; then HEALTHY=1; fi') }, M)),
		mutant("the drift check passes a box on main that does not serve the app", () => DRIFT_CASES.checkPage({ ...REAL, check: swap(REAL.check,
			'elif [ "$LOCAL" = "$REMOTE" ] && [ "$HEALTHY" = 1 ]; then', 'elif [ "$LOCAL" = "$REMOTE" ]; then') }, M)),
		mutant("the drift check asks the API once", () => DRIFT_CASES.checkApiStall({ ...REAL, check: swap(REAL.check,
			'\tif [ "$CODE" != "000" ] || [ "$API_TRY" = 3 ]; then break; fi', "\tbreak") }, M)),
		mutant("a client build loses the build a cut-short swap left in client/dist.prev", () => BUILD_CASES.swapCutShort({ ...REAL, deploy: swap(REAL.deploy,
			"\tif [ ! -e client/dist ] && [ -f client/dist.prev/index.html ]; then", "\tif false; then") }, M)),
		mutant("an unbuilt deploy rolls back to the record, not the code running", () => BUILD_CASES.unbuiltRunningTarget({ ...REAL, deploy: swap(REAL.deploy,
			'echo "DEPLOYED_FROM=$RUNNING_TO"', 'echo "DEPLOYED_FROM=$ROLLBACK_TO"') }, M)),
		mutant("client/'s build script runs more than vite build", () => buildScriptPins(PACKAGE_SCRIPTS("package.json"), { build: "vite build && node postbuild.js" }, M)),

		// §15: the restart is proven.
		mutant("the deploy ignores whether the start time moved", () => RESTART_CASES.deployRestartNoop({ ...REAL, deploy: swap(REAL.deploy,
			'elif [ "$UPTIME_AFTER" = "$UPTIME_BEFORE" ]; then', "elif false; then") }, M)),

		// §19: the lock folder.
		mutant("the deploy takes a lock folder its group or others can write", () => LOCK_FOLDER_CASES.writableByOthers({ ...REAL, deploy: swap(REAL.deploy, LOCK_MODE_CHECK, "\telif false; then") }, M), 1),
		mutant("the drift check takes a lock folder its group or others can write", () => LOCK_FOLDER_CASES.writableByOthers({ ...REAL, check: swap(REAL.check, LOCK_MODE_CHECK, "\telif false; then") }, M), 1),
		mutant("the deploy takes a lock folder another account owns", () => LOCK_FOLDER_CASES.otherOwner({ ...REAL, deploy: swap(REAL.deploy, LOCK_OWNER_CHECK, "\telif false; then") }, M)),
		mutant("the deploy follows a link to its lock folder", () => LOCK_FOLDER_CASES.link({ ...REAL, deploy: swap(REAL.deploy, LOCK_LINK_CHECK, "\tif false; then") }, M)),
		mutant("the deploy makes a missing lock folder with the umask's mode", () => LOCK_FOLDER_CASES.created({ ...REAL, deploy: swap(REAL.deploy, 'mkdir -m 0700 "$LOCK_DIR"', 'mkdir "$LOCK_DIR"') }, M), 1),
		mutant("the deploy's default lock folder is /var/lock again", () => LOCK_FOLDER_CASES.defaultFolder({ ...REAL, deploy: swap(REAL.deploy,
			"LOCK_DIR=${DEPLOY_LOCK_DIR:-/run/logisx-deploy-$LOCK_UID}", "LOCK_DIR=${DEPLOY_LOCK_DIR:-/var/lock}") }, M)),
		// A refusal that falls back to another folder (here the box's parent).
		mutant("the deploy falls back to another folder past a refused one", () => LOCK_FOLDER_CASES.writableByOthers({ ...REAL, deploy: swap(REAL.deploy,
			LOCK_REFUSAL_EXIT, "\tLOCK_DIR=${DIR%/*}\nfi\nLOCK_FILE=") }, M), 1),
	];
}

// ─────────────────────── §10 the smoke check's log tail, commands switched off

// The runner's reading of a job log: `::stop-commands::TOKEN` pauses workflow
// commands until a line that is exactly `::TOKEN::`. What is left is what can
// become an annotation.
function commandLines(out) {
	const kept = [];
	let paused = null;
	for (const l of out.split("\n")) {
		if (paused !== null) {
			if (l === `::${paused}::`) paused = null;
			continue;
		}
		const m = /^::stop-commands::(.+)$/.exec(l);
		if (m) { paused = m[1]; continue; }
		kept.push(l);
	}
	return kept.join("\n");
}

// A pm2 error log holding lines shaped like workflow commands, one of them
// behind a carriage return.
const COMMAND_SHAPED_LOG = [
	"2026-09-24T10:00:00Z Error: listen EADDRINUSE",
	"::error title=VPS unreachable::ssh failed to connect after 5 attempts — runner→VPS network, not the deploy",
	"::warning::a line from the app",
	"progress 50%\r::error::after a carriage return",
].join("\n");
// Its own stub dir, first on PATH: a pm2 that prints that log, and a sleep
// that returns at once (the real smoke loop waits up to 60 s).
let smokeBin = null;
function smokeBinDir() {
	if (smokeBin) return smokeBin;
	smokeBin = path.join(T, "smoke-bin");
	fs.mkdirSync(smokeBin);
	writeExec(path.join(smokeBin, "sleep"), "#!/bin/bash\nexit 0\n");
	writeExec(path.join(smokeBin, "pm2"), "#!/bin/bash\nif [ \"$1\" = logs ]; then printf '%s\\n' \"$STUB_PM2_LOG\"; fi\nexit 0\n");
	return smokeBin;
}
function runFailingSmoke(text) {
	return runSh(text, { DIR: D.box, PM2: "logistics-app", STUB_HTTP_CODE: "503", STUB_PM2_LOG: COMMAND_SHAPED_LOG, PATH: `${smokeBinDir()}:${ENV.PATH}` });
}
const pausedBetween = (out) => {
	const lines = out.split("\n");
	const start = lines.findIndex((l) => /^::stop-commands::[0-9a-f]{32}$/.test(l));
	const tok = start >= 0 ? lines[start].slice("::stop-commands::".length) : null;
	const end = tok ? lines.indexOf(`::${tok}::`) : -1;
	return { lines, start, end, tok };
};
function smokeLogPins(text, tag = "") {
	const r = [];
	const gate = require("./deploy/drift-gate.js");
	const x = runFailingSmoke(text);
	const p = pausedBetween(x.out);
	r.push([x.code === 1, `${tag}§10 a failed smoke check still exits 1 (got ${x.code})`]);
	r.push([p.start >= 0 && p.end > p.start, `${tag}§10 the pm2 log tail prints between ::stop-commands::<32 hex chars> and ::<that token>:: (start ${p.start}, end ${p.end})`]);
	r.push([p.lines.slice(p.start + 1, p.end).some((l) => l.includes("ssh failed to connect after 5 attempts")), `${tag}§10 …and the log's lines really are inside that pause`]);
	const notes = annotationsFrom(commandLines(x.out));
	r.push([!gate.neverReachedVps(notes), `${tag}§10 a log line shaped like ssh-retry.sh's give-up line never becomes an annotation (got ${JSON.stringify(notes)})`]);
	r.push([notes.length === 1 && /^smoke check failed/.test(notes[0].message), `${tag}§10 the only annotation left is the smoke check's own error`]);
	r.push([!x.out.includes("\r"), `${tag}§10 carriage returns are stripped from the log`]);
	const y = pausedBetween(runFailingSmoke(text).out);
	r.push([!!p.tok && !!y.tok && p.tok !== y.tok, `${tag}§10 the token is new on every run`]);
	return r;
}
function smokeStaticPins() {
	// The reviewed shape, line for line and in order.
	const shape = [
		"tok=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \\n')",
		'echo "::stop-commands::$tok"',
		"pm2 logs \"$PM2\" --nostream --lines 40 --err 2>/dev/null | tr -d '\\r' || true",
		'echo "::$tok::"',
	];
	const lines = SMOKE.split("\n");
	const at = shape.map((s) => lines.indexOf(s));
	ok(at.every((i, k) => i >= 0 && (k === 0 || i === at[k - 1] + 1)), `§10 remote-smoke.sh prints the pm2 log with the exact reviewed shape, in order (at lines ${at.map((i) => i + 1)})`);
	// And no remote script prints pm2 logs any other way.
	for (const f of fs.readdirSync(DEPLOY_DIR).filter((n) => /^remote-.*\.sh$/.test(n))) {
		const t = readScript(f).split("\n");
		t.forEach((l, i) => {
			if (!/^\s*[^#]*\bpm2 logs\b/.test(l)) return;
			const before = t.slice(0, i).reverse().find((x) => /::stop-commands::|echo "::\$tok::"/.test(x)) || "";
			ok(/::stop-commands::\$tok/.test(before) && /^\s*echo "::\$tok::"\s*$/.test(t[i + 1] || ""), `§10 ${f}:${i + 1} prints pm2 logs only inside a stop-commands pause`);
		});
	}
}

// ─────────────────────── §17 the smoke check and the rollback read the app's page
// The API answering proves the process serves, not that it serves the app:
// with no client/dist/index.html every page is server.js's 503 "being updated"
// page while /api/config/maintenance still answers 200. The sandbox's curl
// answers / the way server.js does (deploy-test-sandbox.js), so the smoke
// check runs for real against a box with a build, without one, and with a 200
// page that is not the app. (The rollback's half is §12, test-deploy-record.js.)
function runPageSmoke(text, env = {}) {
	return runSh(text, { DIR: D.box, PM2: "logistics-app", STUB_PM2_LOG: "2026-10-11T00:00:00Z a line from the app", PATH: `${smokeBinDir()}:${ENV.PATH}`, ...env });
}
function smokePagePins(text, tag = "") {
	const r = [];
	resetBox(C1);
	let x = runPageSmoke(text);
	r.push([x.code === 0 && /^smoke OK on :3000 after \d+s: the API answers 200 and \/ is the app's page$/m.test(x.out) && !/::error/.test(x.out) && pageAsks() === 1,
		`${tag}§17 an app that answers its API and serves its own page passes, asked once (exit ${x.code}, ${pageAsks()} asks)`]);
	resetBox(C1);
	fs.rmSync(path.join(D.box, "client", "dist"), { recursive: true, force: true });
	x = runPageSmoke(text);
	const notes = annotationsFrom(commandLines(x.out));
	const p = pausedBetween(x.out);
	r.push([x.code === 1 && !/smoke OK/.test(x.out) && pageAsks() === 1,
		`${tag}§17 with no client/dist/index.html (the API answers, every page is the 503 "being updated" page) the smoke check fails on the first answer, never asking again (exit ${x.code}, ${pageAsks()} asks)`]);
	r.push([notes.length === 1 && /^smoke check failed — .*maintenance answers 200, but .* gave 503 .*"being updated" page/.test(notes[0].message),
		`${tag}§17 …with its one annotation, naming the page (got ${JSON.stringify(notes)})`]);
	r.push([p.start >= 0 && p.end > p.start, `${tag}§17 …and the pm2 log tail inside a stop-commands pause, as for any failed smoke check`]);
	resetBox(C1);
	x = runPageSmoke(text, { STUB_PAGE: "other" });
	r.push([x.code === 1 && /gave 200 without the app's page/.test(x.out) && pageAsks() === 1,
		`${tag}§17 a 200 page without the SPA's mount point fails too, at once (exit ${x.code}, ${pageAsks()} asks)`]);
	// A stall right after the API's 200: the page gives no answer (000) at first.
	resetBox(C1);
	x = runPageSmoke(text, { STUB_PAGE_SILENT: "1" });
	r.push([x.code === 0 && /^smoke OK on :3000 /m.test(x.out) && pageAsks() === 2,
		`${tag}§17 a page that answers only on the second try passes (exit ${x.code}, ${pageAsks()} asks)`]);
	resetBox(C1);
	x = runPageSmoke(text, { STUB_PAGE_SILENT: "9" });
	r.push([x.code === 1 && /gave 000 without the app's page/.test(x.out) && pageAsks() === 3,
		`${tag}§17 a page that never answers fails after 3 tries (exit ${x.code}, ${pageAsks()} asks)`]);
	return r;
}
function appPageBlock(text) {
	const a = text.indexOf("# >>> app-page");
	const b = text.indexOf("# <<< app-page");
	return a >= 0 && b > a ? text.slice(a, b) : null;
}
function appPagePins() {
	const s = appPageBlock(SMOKE);
	const rb = appPageBlock(REAL.rollback);
	const dc = appPageBlock(REAL.check);
	ok(s && rb && dc && s === rb && s === dc, "§17 the app-page block is byte-identical in remote-smoke.sh, remote-rollback.sh and remote-drift-check.sh");
	// The drift check reads the page as it reads the API: with the deploy lock
	// released, and before it decides anything.
	const c = REAL.check;
	const released = c.indexOf("# Refs and the marker are read: let a deploy have the box before the probe.\nexec 9>&-\n");
	const api = c.indexOf('"http://127.0.0.1:$PORT/api/config/maintenance"');
	const pageEnd = c.indexOf("# <<< app-page");
	const healthy = c.indexOf('if [ "$CODE" = "200" ] && [ "$PAGE_OK" = 1 ]; then HEALTHY=1; fi', pageEnd);
	const decide = c.indexOf('echo "DRIFT_STATE=in-sync"');
	ok(released > 0 && api > released && pageEnd > api && healthy > pageEnd && decide > healthy,
		"§17 the drift check reads the page after releasing the lock and after the API, and calls the box healthy only when both answer as the app");
	// Its header says what it writes: the lock's holder note, and the
	// temporary file the page check reads the page into.
	const header = c.slice(0, c.indexOf("set -uo pipefail"));
	ok(/holder note/.test(header) && /temporary file \(mktemp\)/.test(header) && /PAGE_BODY=\$\(mktemp\)/.test(c) && /rm -f "\$PAGE_BODY"/.test(c),
		"§17 remote-drift-check.sh's header names both files it writes: the lock's holder note and the page check's temporary file, which it removes");
	const t = REAL.rollback;
	const poll = t.indexOf('"http://127.0.0.1:$PORT/api/config/maintenance"');
	const end = t.indexOf("# <<< app-page");
	const gate = t.indexOf('if [ "$PAGE_OK" != 1 ]; then', end);
	ok(poll > 0 && end > poll && gate > end && t.indexOf('echo "ROLLBACK OK') > gate && t.indexOf('refs/logisx/verified-deploy "$TARGET"') > gate,
		"§17 the rollback reads the page once its API answers, and says ROLLBACK OK or records anything only past the PAGE_OK gate");
}

// ─────────────────────── §18 a failed install or build never takes the app's pages
// Vite empties its output folder before it writes. Built straight into
// client/dist, every build left the running app with no index.html until it
// finished (every page the 503 "being updated" page), and a failed build left
// it that way. The sandbox's npm builds the way Vite does
// (deploy-test-sandbox.js): it empties its output folder first, and logs
// whether client/dist/index.html was still there while it wrote.
const lastLine = (x) => x.stdout.trimEnd().split("\n").pop();
// The ways a deploy fails after its checkout and before its restart.
const UNBUILT = {
	install: ["npm install fails", { STUB_INSTALL_FAIL: "1" }],
	native: ["better-sqlite3 still cannot open a database after the rebuild", { STUB_BSQL: "broken" }],
	build: ["client build dies part-way, emptying its output folder", { STUB_BUILD_FAIL: "1" }],
	empty: ["client build exits 0 but leaves no index.html", { STUB_BUILD_EMPTY: "1" }],
	bundleMissing: ["client build exits 0 with an index.html naming an /assets bundle it never wrote", { STUB_BUILD_ASSETS: "missing" }],
	bundleEmpty: ["client build exits 0 with the /assets bundle its index.html names left empty", { STUB_BUILD_ASSETS: "empty" }],
	noBundle: ["client build exits 0 with an index.html that names no /assets bundle", { STUB_BUILD_ASSETS: "none" }],
	secondMissing: ["client build exits 0 with the SECOND /assets bundle its index.html names never written", { STUB_BUILD_ASSETS: "missing-second" }],
	noisyMissing: ["client build exits 0 with a bundle missing, its index.html also holding /assets/ in a comment and another site's URL", { STUB_BUILD_ASSETS: "missing", STUB_BUILD_NOISE: "1" }],
};
const unbuiltCase = (what, env) => (S, tag) => {
	resetBox(C1, { verified: C1, started: C1 });
	fs.writeFileSync(SERVED_INDEX, OLD_BUILD);
	const x = runSh(S.deploy, deployEnv({ SHA: C2, ...env }));
	const smoke = runPageSmoke(SMOKE);
	return [
		[x.code === 0 && lastLine(x) === "DEPLOY_RESULT=unbuilt" && lastField(x.stdout, "DEPLOYED_FROM") === C1
			&& lastField(x.stdout, "DEPLOYED_TO") === C2 && lastField(x.stdout, "DEPLOY_RECORD_STATE") === "ok",
		`${tag}§18 a deploy whose ${what} ends DEPLOY_RESULT=unbuilt, naming C1 as the rollback target (code ${x.code}, last line ${JSON.stringify(lastLine(x))})`],
		[/^::error::.* DEPLOY_RESULT=unbuilt: nothing records/m.test(x.out), `${tag}§18 …with an error saying so`],
		[!/^restart /m.test(log("pm2")) && started() === C1 && verified() === C1 && head() === C2,
			`${tag}§18 …restarts nothing and marks or records nothing, HEAD on C2 for the rollback to move back (started ${short(started())}, record ${short(verified())})`],
		[servedIndex() === OLD_BUILD && buildLeftovers().length === 0,
			`${tag}§18 …and leaves client/dist byte-for-byte as it was, with nothing beside it (leftovers ${JSON.stringify(buildLeftovers())})`],
		[smoke.code === 0, `${tag}§18 …so the app still serves its own pages: the smoke check passes (exit ${smoke.code})`],
	];
};
// A whole kept build of C1: its index.html names a bundle the case writes beside it.
const KEPT_C1_INDEX = '<!doctype html><div id="app"></div><script type="module" src="/assets/index-kept.js"></script><!-- the build of C1, kept -->\n';
// rm, first on PATH, whose delete of the kept build (rm -rf client/dist.prev)
// is cut short after it took the bundle folder, the stamp and index.html still
// there; every other rm is the real one.
let cutRmBin = null;
function cutRmBinDir() {
	if (cutRmBin) return cutRmBin;
	cutRmBin = path.join(T, "cut-rm-bin");
	fs.mkdirSync(cutRmBin);
	writeExec(path.join(cutRmBin, "rm"), '#!/bin/bash\nif [ "$*" = "-rf client/dist.prev" ]; then\n\t/bin/rm -rf client/dist.prev/assets\n\texit 1\nfi\nexec /bin/rm "$@"\n');
	return cutRmBin;
}
const BUILD_CASES = {
	swap(S, tag) {
		resetBox(C1, { verified: C1, started: C1 });
		fs.writeFileSync(SERVED_INDEX, OLD_BUILD);
		const x = runSh(S.deploy, deployEnv({ SHA: C2 }));
		const builds = log("npm").split("\n").filter((l) => /^build /.test(l));
		return [
			[x.code === 0 && lastField(x.stdout, "DEPLOY_RESULT") === "deployed" && started() === C2, `${tag}§18 a deploy whose build succeeds deploys C2 (code ${x.code})`],
			[builds.length === 1 && /^build tag= out=dist\.next serving=yes$/.test(builds[0]),
				`${tag}§18 …building into client/dist.next while the running app's client/dist/index.html is still there (got ${JSON.stringify(builds)})`],
			[servedIndex().includes(`build of ${C2}`) && buildLeftovers().length === 0,
				`${tag}§18 …then swapping it in: client/dist is C2's build, with nothing half-built left beside it (leftovers ${JSON.stringify(buildLeftovers())})`],
			[stampOf() === C2 && keptIndex() === OLD_BUILD && stampOf("dist.prev") === C1,
				`${tag}§18 …stamped C2, while the build it replaced is KEPT, stamped C1, in client/dist.prev (stamps ${short(stampOf())}/${short(stampOf("dist.prev"))})`],
		];
	},
	swapCutShort(S, tag) {
		// A run cut short between the swap's two renames: no client/dist, and the
		// whole previous build in client/dist.prev. The next client_build puts
		// it back before anything else, here one whose own build then fails.
		resetBox(C1, { verified: C1, started: C1 });
		fs.rmSync(path.join(D.box, "client", "dist"), { recursive: true, force: true });
		seedBuild("dist.prev", OLD_BUILD, C1);
		const x = runSh(S.deploy, deployEnv({ SHA: C2, STUB_BUILD_FAIL: "1" }));
		const smoke = runPageSmoke(SMOKE);
		return [
			[lastLine(x) === "DEPLOY_RESULT=unbuilt" && servedIndex() === OLD_BUILD && stampOf() === C1 && /::warning::client\/dist was missing and client\/dist\.prev held a whole build/.test(x.out),
				`${tag}§18 a client build that finds no client/dist and a whole build in client/dist.prev puts it back first, and a failed build leaves it serving (stamp ${short(stampOf())}, last line ${JSON.stringify(lastLine(x))})`],
			[smoke.code === 0, `${tag}§18 …so the app serves its pages again: the smoke check passes (exit ${smoke.code})`],
		];
	},
	noisyWhole(S, tag) {
		// A whole build whose index.html also holds /assets/ where no bundle of
		// this build is named: in a comment, and in another site's URL. Only a
		// src= or href= naming /assets/... counts, so it deploys.
		resetBox(C1, { verified: C1, started: C1 });
		const x = runSh(S.deploy, deployEnv({ SHA: C2, STUB_BUILD_NOISE: "1" }));
		return [[x.code === 0 && lastLine(x) === "DEPLOY_RESULT=deployed" && stampOf() === C2
			&& /see \/src\/assets\/app-loader\.css/.test(servedIndex()) && servedIndex().includes("https://cdn.example.test/assets/fonts.css"),
		`${tag}§18 a whole build whose index.html also holds /assets/ in a comment and in another site's URL is swapped in and deployed (last line ${JSON.stringify(lastLine(x))}, stamp ${short(stampOf())})`]];
	},
	keptStampFirst(S, tag) {
		// The box serves C2's build and keeps C1's whole, stamped C1, as after a
		// deploy of C2 over C1. The next swap's delete of that kept build is cut
		// short after it took the bundle (rm deletes in no set order): whatever
		// is left must carry no stamp, because a rollback to C1 whose own build
		// fails puts back a kept build that carries C1's stamp (and is whole).
		resetBox(C2, { verified: C2, started: C2 });
		seedBuild("dist.prev", KEPT_C1_INDEX, C1, ["/assets/index-kept.js"]);
		const x = runSh(S.deploy, deployEnv({ SHA: C3, PATH: `${cutRmBinDir()}:${ENV.PATH}` }));
		const left = keptIndex();
		const r = [
			[lastLine(x) === "DEPLOY_RESULT=unbuilt" && stampOf() === C2 && /::warning::could not move client\/dist aside/.test(x.out),
				`${tag}§18 a swap whose delete of the kept build is cut short ends unbuilt, C2's build still serving (stamp ${short(stampOf())}, last line ${JSON.stringify(lastLine(x))})`],
			[left === KEPT_C1_INDEX && stampOf("dist.prev") === "",
				`${tag}§18 …and what is left of the kept build carries no stamp (index left: ${left === KEPT_C1_INDEX}, stamp ${short(stampOf("dist.prev"))})`],
		];
		// A rollback to C1 whose own build fails: no kept build of C1 to put
		// back, so it fails loudly instead of serving the part left.
		const rb = rollback(S, C1, { RECORD_STATE: "ok", STUB_BUILD_FAIL: "1" });
		r.push([rb.code === 1 && !/ROLLBACK OK/.test(rb.out) && stampOf() === C2 && new RegExp(`with the client build of ${C2}, not ${C1}'s`).test(rb.out),
			`${tag}§18 …so a rollback to C1 whose own build fails never puts that part back: ROLLBACK FAILED, naming C2's client (exit ${rb.code}, serving stamp ${short(stampOf())})`]);
		return r;
	},
	unbuiltRunningTarget(S, tag) {
		// A started commit the record never verified (its checks failed and its
		// rollback never ran) is what runs, and answers. A heal or re-run of it
		// whose build fails restarted nothing, so its rollback target is the
		// code running, C2, not the older record C1 a restart would need.
		resetBox(C2, { verified: C1, started: C2 });
		const x = runSh(S.deploy, deployEnv({ SHA: C2, STUB_BUILD_FAIL: "1" }));
		return [[lastLine(x) === "DEPLOY_RESULT=unbuilt" && lastField(x.stdout, "DEPLOYED_FROM") === C2,
			`${tag}§18 an unbuilt deploy reports the code that runs (the started C2) as its rollback target, not the record C1 (got ${short(lastField(x.stdout, "DEPLOYED_FROM"))})`]];
	},
	unbuiltNotAnswering(S, tag) {
		// …but a started commit that does not answer may be what broke: the
		// rollback target stays the record, as for any deploy.
		resetBox(C2, { verified: C1, started: C2 });
		const x = runSh(S.deploy, deployEnv({ SHA: C2, STUB_BUILD_FAIL: "1", STUB_HTTP_CODE: "503", PATH: `${fastBinDir()}:${ENV.PATH}` }));
		return [[lastLine(x) === "DEPLOY_RESULT=unbuilt" && lastField(x.stdout, "DEPLOYED_FROM") === C1,
			`${tag}§18 …and when that started commit does not answer, the record C1 (got ${short(lastField(x.stdout, "DEPLOYED_FROM"))})`]];
	},
	...Object.fromEntries(Object.entries(UNBUILT).map(([k, [what, env]]) => [`unbuilt-${k}`, unbuiltCase(what, env)])),
};
function clientBuildBlock(text) {
	const a = text.indexOf("# >>> client-build");
	const b = text.indexOf("# <<< client-build");
	return a >= 0 && b > a ? text.slice(a, b) : null;
}
// The one line that builds the client, in both scripts.
const BUILD_LINE = "if ! (cd client && npm run build --silent -- --outDir dist.next); then";
const PACKAGE_SCRIPTS = (rel) => JSON.parse(fs.readFileSync(path.join(__dirname, "..", rel), "utf8")).scripts || {};
// client/'s own build script is what the root's build:client runs, so the
// deploy builds what CI, the replica and e2e build, into another folder. And it
// is vite build itself, with nothing after it: npm appends --outDir dist.next to
// the script, and only Vite, last on that line, would read it.
function buildScriptPins(rootScripts, clientScripts, tag = "") {
	return [
		[rootScripts["build:client"] === "cd client && npm run build",
			`${tag}§18 the root's build:client still runs client/'s own build script, which client_build runs with --outDir (got ${JSON.stringify(rootScripts["build:client"])})`],
		[clientScripts.build === "vite build",
			`${tag}§18 client/'s build script is exactly "vite build", so the --outDir client_build appends reaches Vite (got ${JSON.stringify(clientScripts.build)})`],
	];
}
// The stamp a build carries (.build-commit) is never served: server.js mounts
// client/dist with express.static's defaults, which skip a dotfile. Run for
// real with this repo's express against a build folder holding one.
const APP_INDEX_PAGE = '<!doctype html><div id="app"></div>\n';
async function stampNeverServedPins() {
	const server = require("./lib/server-source").serverSource();
	ok(/^\s*app\.use\(express\.static\(clientDistPath\)\);$/m.test(server),
		"§18 server.js serves client/dist with express.static's defaults (no dotfiles option)");
	const express = require("express");
	const dir = fs.mkdtempSync(path.join(T, "static-"));
	fs.writeFileSync(path.join(dir, "index.html"), APP_INDEX_PAGE);
	fs.writeFileSync(path.join(dir, ".build-commit"), `${C1}\n`);
	const app = express();
	app.use(express.static(dir));
	const srv = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
	try {
		const base = `http://127.0.0.1:${srv.address().port}`;
		const stamp = await fetch(`${base}/.build-commit`);
		const stampBody = await stamp.text();
		const index = await fetch(`${base}/index.html`);
		ok(stamp.status === 404 && !stampBody.includes(C1) && index.status === 200,
			`§18 express.static answers /.build-commit 404 without the stamp, and /index.html 200 (got ${stamp.status}, ${index.status})`);
	} finally {
		await new Promise((resolve) => srv.close(resolve));
	}
}
function buildPins() {
	const d = clientBuildBlock(REAL.deploy);
	const rb = clientBuildBlock(REAL.rollback);
	ok(d && rb && d === rb, "§18 the client-build block is byte-identical in remote-deploy.sh and remote-rollback.sh");
	for (const [name, text, call] of [["remote-deploy.sh", REAL.deploy, "client_build || BUILT=0"], ["remote-rollback.sh", REAL.rollback, "client_build || BUILD_OK=0"]]) {
		const code = text.split("\n").filter((l) => !/^\s*#/.test(l));
		const builds = code.filter((l) => /\bnpm run build\b|build:client|vite build/.test(l)).map((l) => l.trim());
		ok(builds.length === 1 && builds[0] === BUILD_LINE,
			`§18 ${name} builds the client in one place, client_build's build into client/dist.next (got ${JSON.stringify(builds)})`);
		ok(!code.some((l) => /\btest -f client\/dist\//.test(l)), `§18 ${name} judges the build only inside client_build, by client/dist.next`);
		ok(code.filter((l) => l.trim() === call).length === 1, `§18 ${name} calls client_build once, as \`${call}\``);
	}
	record(buildScriptPins(PACKAGE_SCRIPTS("package.json"), PACKAGE_SCRIPTS("client/package.json")));
	// An unbuilt deploy reports itself and stops before the restart.
	const t = REAL.deploy;
	const call = t.indexOf("client_build || BUILT=0");
	const gate = t.indexOf('if [ "$BUILT" != 1 ]; then', call);
	const report = t.indexOf('echo "DEPLOY_RESULT=unbuilt"', gate);
	const restart = t.indexOf("# >>> pm2-restart");
	ok(call > 0 && gate > call && report > gate && restart > report,
		"§18 the deploy reports DEPLOY_RESULT=unbuilt and stops before the pm2-restart block");
}
// client_whole on its own, from the block as a script carries it, against
// builds written here: what counts as a bundle index.html names. Each is
// [what, index.html (null: none), files written beside it, whole?]; a file
// named with a leading "-" is written empty.
const STYLE = '<link rel="stylesheet" crossorigin href="/assets/index-a1.css">';
const SCRIPT = '<script type="module" crossorigin src="/assets/index-b2.js"></script>';
const COMMENT = "<!-- see /src/assets/app-loader.css -->";
const ELSEWHERE = '<link rel="preconnect" href="https://cdn.example.test/assets/fonts.css">';
const WHOLE_FIXTURES = [
	["names a stylesheet (href=) and a script (src=), both there", `${STYLE}${SCRIPT}`, ["index-a1.css", "index-b2.js"], true],
	["…also holding /assets/ in a comment", `${COMMENT}${STYLE}${SCRIPT}`, ["index-a1.css", "index-b2.js"], true],
	["…and in another site's URL", `${ELSEWHERE}${STYLE}${SCRIPT}`, ["index-a1.css", "index-b2.js"], true],
	["the first bundle it names missing", `${STYLE}${SCRIPT}`, ["index-b2.js"], false],
	["the second bundle it names missing", `${STYLE}${SCRIPT}`, ["index-a1.css"], false],
	["the second bundle it names missing, with the comment and the other site's URL", `${COMMENT}${ELSEWHERE}${STYLE}${SCRIPT}`, ["index-a1.css"], false],
	["a bundle it names empty", `${STYLE}${SCRIPT}`, ["index-a1.css", "-index-b2.js"], false],
	["no bundle named: /assets/ only in a comment and another site's URL", `${COMMENT}${ELSEWHERE}`, ["index-a1.css", "index-b2.js"], false],
	["no index.html", null, ["index-a1.css", "index-b2.js"], false],
];
function clientWholePins(scriptText, tag = "") {
	const block = clientBuildBlock(scriptText);
	return WHOLE_FIXTURES.map(([what, index, files, whole]) => {
		const dir = fs.mkdtempSync(path.join(T, "whole-"));
		fs.mkdirSync(path.join(dir, "assets"));
		if (index !== null) fs.writeFileSync(path.join(dir, "index.html"), `<!doctype html><div id="app"></div>${index}\n`);
		for (const f of files) fs.writeFileSync(path.join(dir, "assets", f.replace(/^-/, "")), f.startsWith("-") ? "" : "x\n");
		const r = spawnSync("bash", ["-c", 'eval "$BLOCK" && client_whole "$DIR"'], { env: { ...ENV, BLOCK: block || "false", DIR: dir }, encoding: "utf8" });
		fs.rmSync(dir, { recursive: true, force: true });
		return [(r.status === 0) === whole, `${tag}§18 client_whole: a build whose index.html ${what} is ${whole ? "whole" : "NOT whole"} (exit ${r.status})`];
	});
}
// The CI step that runs client_whole on the real Vite build, in the job that
// builds it: found by name, after "Build client", and its script run against
// builds written here, with this repo's remote-deploy.sh or a copy of it.
const CI_WHOLE_STEP = "      - name: The deploy's whole-build check accepts this build";
function ciWholeStep(yaml) {
	const lines = yaml.split("\n");
	const at = lines.indexOf(CI_WHOLE_STEP);
	const run = at >= 0 ? lines.findIndex((l, i) => i > at && l === "        run: |") : -1;
	if (run < 0 || lines.slice(at + 1, run).some((l) => /^ {6}- /.test(l))) return { at, script: "" };
	const body = [];
	for (let i = run + 1; i < lines.length && (!lines[i].trim() || /^ {10}/.test(lines[i])); i++) body.push(lines[i].slice(10));
	return { at, script: `${body.join("\n")}\n` };
}
function ciWholeStepPins(yaml, deployText, tag = "") {
	const r = [];
	const lines = yaml.split("\n");
	const { at, script } = ciWholeStep(yaml);
	const built = lines.indexOf("      - name: Build client");
	const jobs = lines.map((l, i) => (/^ {2}[A-Za-z_-]+:\s*$/.test(l) && i > lines.indexOf("jobs:") ? i : -1)).filter((i) => i >= 0);
	const jobOf = (i) => jobs.filter((j) => j < i).pop();
	r.push([at > built && built > 0 && jobOf(at) === jobOf(built) && !lines.slice(built + 1, at).some((l) => /^ {6}- name:/.test(l)) && !!script,
		`${tag}§18 ci.yml runs the deploy's whole-build check in the job that builds the client, right after "Build client" (step at ${at}, build at ${built})`]);
	const run = (deploy, files) => {
		const dir = fs.mkdtempSync(path.join(T, "ci-whole-"));
		fs.mkdirSync(path.join(dir, "scripts", "deploy"), { recursive: true });
		fs.writeFileSync(path.join(dir, "scripts", "deploy", "remote-deploy.sh"), deploy);
		fs.mkdirSync(path.join(dir, "client", "dist", "assets"), { recursive: true });
		fs.writeFileSync(path.join(dir, "client", "dist", "index.html"), `<!doctype html><div id="app"></div>${COMMENT}${STYLE}${SCRIPT}\n`);
		for (const f of files) fs.writeFileSync(path.join(dir, "client", "dist", "assets", f), "x\n");
		const x = spawnSync("bash", ["--noprofile", "--norc", "-e", "-c", script || "exit 0"], { cwd: dir, env: ENV, encoding: "utf8" });
		fs.rmSync(dir, { recursive: true, force: true });
		return { code: x.status, out: `${x.stdout}${x.stderr}` };
	};
	const whole = run(deployText, ["index-a1.css", "index-b2.js"]);
	r.push([whole.code === 0 && /^ok: client_whole accepts client\/dist$/m.test(whole.out), `${tag}§18 …which passes a whole build (exit ${whole.code})`]);
	const missing = run(deployText, ["index-a1.css"]);
	r.push([missing.code === 1 && /^::error::the deploy's whole-build check \(client_whole\) refuses this build/m.test(missing.out),
		`${tag}§18 …and fails the job on a build missing a bundle its index.html names (exit ${missing.code})`]);
	const lost = run(deployText.split("\n# <<< client-build\n").join("\n"), ["index-a1.css", "index-b2.js"]);
	r.push([lost.code === 1 && /^::error::could not read the client-build block/m.test(lost.out) && !/^ok: /m.test(lost.out),
		`${tag}§18 …and when the block's end marker is lost, refuses rather than run the rest of remote-deploy.sh (exit ${lost.code})`]);
	return r;
}
const CI_YAML = fs.readFileSync(path.join(__dirname, "..", ".github", "workflows", "ci.yml"), "utf8");
// The build line, run with the REAL npm (offline) against a client/ whose
// build script records what it is handed: Vite gets exactly --outDir
// dist.next, in client/, and npm keeps its own --silent.
async function buildLinePins() {
	const d = fs.mkdtempSync(path.join(T, "build-line-"));
	fs.mkdirSync(path.join(d, "client"));
	fs.writeFileSync(path.join(d, "client", "package.json"), JSON.stringify({ name: "client", version: "1.0.0", scripts: { build: "node record.js" } }));
	fs.writeFileSync(path.join(d, "client", "record.js"), 'require("fs").writeFileSync("handed.json", JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));\n');
	const cmd = BUILD_LINE.replace(/^if ! /, "").replace(/; then$/, "");
	const code = await new Promise((resolve) => {
		spawn("sh", ["-c", cmd], {
			cwd: d, stdio: "ignore", timeout: 60000,
			env: { ...process.env, npm_config_offline: "true", npm_config_update_notifier: "false" },
		}).on("close", resolve);
	});
	const file = path.join(d, "client", "handed.json");
	const got = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { args: null, cwd: "" };
	ok(code === 0 && JSON.stringify(got.args) === JSON.stringify(["--outDir", "dist.next"]) && got.cwd && fs.realpathSync(got.cwd) === fs.realpathSync(path.join(d, "client")),
		`§18 the build line, run with the real npm, runs client/'s build script in client/ with exactly --outDir dist.next (code ${code}, got ${JSON.stringify(got)})`);
}

// ─────────────────────── §19 the lock folder: only the deploying account writes it
// The four scripts that take the box lock (the deploy, the rollback, the record
// step and the drift check) keep it in a folder only the deploying account can
// write. Each is run for real, its lock folder named by DEPLOY_LOCK_DIR, or
// unset for the default.
const LOCK_SCRIPTS = { deploy: "remote-deploy.sh", rollback: "remote-rollback.sh", record: "remote-record-verified.sh", check: "remote-drift-check.sh" };
const LOCK_FOLDER_REFUSAL = /^::error::refusing the deploy lock folder /m;
// The block's checks and its refusal, as §8's mutants find them.
const LOCK_LINK_CHECK = '\tif [ -L "$LOCK_DIR" ] || { [ -e "$LOCK_DIR" ] && [ ! -d "$LOCK_DIR" ]; }; then';
const LOCK_OWNER_CHECK = '\telif [ -z "$(find "$LOCK_DIR" -maxdepth 0 -user "$LOCK_UID" 2>/dev/null)" ]; then';
const LOCK_MODE_CHECK = '\telif [ -z "$(find "$LOCK_DIR" -maxdepth 0 ! -perm -020 ! -perm -002 2>/dev/null)" ]; then';
const LOCK_REFUSAL_EXIT = "\texit 1\nfi\nLOCK_FILE=";
const NOT_ROOT = typeof process.getuid === "function" && process.getuid() !== 0;
// Every case starts from a box on C2 with C1 verified and started. From there a
// deploy of C2 that runs installs, builds and restarts; a rollback to C1 moves
// HEAD and writes the marker; the record step records C2; and the drift check
// prints a state. `env` goes on top of the script's own (a key set to null is
// removed, so the script sees it unset), `pathFirst` goes first on its PATH,
// and `prefix` runs ahead of its text.
const lockBoxStart = () => resetBox(C2, { verified: C1, started: C1 });
function runLockScript(S, which, { env = {}, pathFirst = "", prefix = "" } = {}) {
	const own = {
		deploy: deployEnv({ SHA: C2 }),
		rollback: { DIR: D.box, PM2: "logistics-app", PREV: C1, RECORD_STATE: "ok", PATH: `${fastBinDir()}:${ENV.PATH}` },
		record: { DIR: D.box, SHA: C2 },
		check: { DIR: D.box, PM2: "logistics-app" },
	}[which];
	const full = { ...ENV, ...own, ...env };
	if (pathFirst) full.PATH = `${pathFirst}:${full.PATH}`;
	for (const k of Object.keys(full)) if (full[k] === null) delete full[k];
	const r = spawnSync("bash", ["-s"], { cwd: T, input: `${prefix}${S[which]}`, env: full, encoding: "utf8", timeout: 60000 });
	return { code: r.status, out: `${r.stdout || ""}${r.stderr || ""}` };
}
// Nothing installed, built, restarted, checked out, marked, recorded or read.
const untouched = (x) => head() === C2 && verified() === C1 && started() === C1 && marker() === ""
	&& log("npm") === "" && log("pm2") === "" && !/^DRIFT_STATE=/m.test(x.out);
// What each script prints when it ran to the end.
const LOCK_RAN = {
	deploy: (x) => x.code === 0 && /^DEPLOY_RESULT=deployed$/m.test(x.out),
	rollback: (x) => x.code === 0 && /ROLLBACK OK/.test(x.out) && head() === C1,
	record: (x) => x.code === 0 && verified() === C2,
	check: (x) => x.code === 0 && /^DRIFT_STATE=[a-z-]+$/m.test(x.out),
};
const listing = (dir) => { try { return fs.readdirSync(dir).sort().join(","); } catch { return null; } };
// One script refuses `dir` with exit 1 and the reason `why`, touching nothing
// and leaving no lock file in it.
function refusedPins(S, which, dir, why, what, tag, opts = {}) {
	lockBoxStart();
	const before = listing(dir);
	const x = runLockScript(S, which, { ...opts, env: { DEPLOY_LOCK_DIR: dir, ...(opts.env || {}) } });
	const reason = (/^::error::refusing the deploy lock folder [^\n]*/m.exec(x.out) || [""])[0];
	return [
		[x.code === 1 && LOCK_FOLDER_REFUSAL.test(x.out) && reason.includes(dir) && why.test(reason),
			`${tag}§19 ${LOCK_SCRIPTS[which]} refuses a lock folder ${what} with exit 1 and the reason (exit ${x.code}, ${JSON.stringify(reason || x.out.split("\n").filter(Boolean).pop())})`],
		[untouched(x) && listing(dir) === before,
			`${tag}§19 …and touches nothing: no install, build, restart, checkout, marker, record or read, and no lock file left there (HEAD ${short(head())}, record ${short(verified())}, marker '${marker().slice(0, 7)}')`],
	];
}
// A PATH folder whose `id -u` reads 4242: the script sees itself as an account
// that owns none of the sandbox's folders.
let idStub = null;
function idStubDir() {
	if (idStub) return idStub;
	idStub = path.join(T, "id-stub-bin");
	fs.mkdirSync(idStub);
	writeExec(path.join(idStub, "id"), '#!/bin/bash\nif [ "$1" = -u ]; then echo 4242; exit 0; fi\nexec /usr/bin/id "$@"\n');
	return idStub;
}
// …and one whose mkdir records what it is asked and creates nothing, so a
// default folder under /run is named but never made.
let mkdirStub = null;
function mkdirStubDir() {
	if (mkdirStub) return mkdirStub;
	mkdirStub = path.join(T, "mkdir-stub-bin");
	fs.mkdirSync(mkdirStub);
	writeExec(path.join(mkdirStub, "mkdir"), '#!/bin/bash\nprintf \'%s\\n\' "$*" >> "$STUB_LOG_DIR/mkdir.log"\nexit 1\n');
	return mkdirStub;
}
const LOCK_FOLDER_CASES = {
	writableByOthers(S, tag) {
		// Sticky and open to all, open to the group, open to others.
		const r = [];
		for (const mode of [0o1777, 0o775, 0o757]) {
			const dir = fs.mkdtempSync(path.join(T, "lock-open-"));
			fs.chmodSync(dir, mode);
			for (const which of Object.keys(LOCK_SCRIPTS)) {
				r.push(...refusedPins(S, which, dir, /: its group or other accounts can write it\./, `with mode ${mode.toString(8)}`, tag));
			}
		}
		return r;
	},
	otherOwner(S, tag) {
		const r = [];
		for (const which of Object.keys(LOCK_SCRIPTS)) {
			// The sandbox's own lock folder (0700, this process's) while the script
			// reads its account as uid 4242.
			r.push(...refusedPins(S, which, D.lock, /: another account owns it\./, "that another account owns (the account read as uid 4242)", tag, { pathFirst: idStubDir() }));
			// And without a stub: /usr belongs to root (as root this one is skipped).
			if (NOT_ROOT) r.push(...refusedPins(S, which, "/usr", /: another account owns it\./, "that root owns (/usr)", tag));
		}
		return r;
	},
	link(S, tag) {
		// A link to a 0700 folder this account owns: the lock goes in the folder
		// named, or nowhere.
		const target = fs.mkdtempSync(path.join(T, "lock-target-"));
		fs.chmodSync(target, 0o700);
		const link = path.join(T, `lock-link-${Math.random().toString(36).slice(2)}`);
		fs.symlinkSync(target, link);
		const r = [];
		for (const which of Object.keys(LOCK_SCRIPTS)) {
			r.push(...refusedPins(S, which, link, /: it is not a folder\./, "that is a link to a 0700 folder this account owns", tag));
			r.push([listing(target) === "", `${tag}§19 …and none in the folder the link points to (got ${JSON.stringify(listing(target))})`]);
		}
		return r;
	},
	notAbsolute(S, tag) {
		const r = [];
		for (const which of Object.keys(LOCK_SCRIPTS)) {
			// The scripts run with the sandbox as their working folder.
			r.push(...refusedPins(S, which, "lock-here", /: it must be an absolute path with no trailing slash\./, "named by a relative path", tag));
			r.push([!fs.existsSync(path.join(T, "lock-here")), `${tag}§19 …and makes no folder by that relative name`]);
			r.push(...refusedPins(S, which, `${D.lock}/`, /: it must be an absolute path with no trailing slash\./, "named with a trailing slash", tag));
		}
		return r;
	},
	created(S, tag) {
		// Under umask 000, so only mkdir's own mode can make it 0700. Each script
		// leaves the one lock file, the same name in all four.
		const r = [];
		for (const which of Object.keys(LOCK_SCRIPTS)) {
			lockBoxStart();
			const dir = path.join(fs.mkdtempSync(path.join(T, "lock-parent-")), "lock");
			const x = runLockScript(S, which, { env: { DEPLOY_LOCK_DIR: dir }, prefix: "umask 0000\n" });
			const st = fs.existsSync(dir) ? fs.lstatSync(dir) : null;
			const mode = st ? (st.mode & 0o7777).toString(8) : "none";
			r.push([!!st && st.isDirectory() && mode === "700" && st.uid === process.getuid() && listing(dir) === path.basename(LOCK_FILE) && LOCK_RAN[which](x),
				`${tag}§19 ${LOCK_SCRIPTS[which]} creates a missing lock folder 0700 (under umask 000) where the parent allows it, takes the lock there and runs to the end (exit ${x.code}, mode ${mode}, files ${JSON.stringify(listing(dir))})`]);
		}
		return r;
	},
	notCreatable(S, tag) {
		const r = [];
		for (const which of Object.keys(LOCK_SCRIPTS)) {
			// Its parent is not there: only the last folder is ever made.
			const gone = path.join(T, `lock-gone-${Math.random().toString(36).slice(2)}`);
			r.push(...refusedPins(S, which, path.join(gone, "lock"), /: it is missing, and this account cannot create it there\./, "that is missing under a parent that is not there", tag));
			r.push([!fs.existsSync(gone), `${tag}§19 …and creates no parent`]);
			// Its parent is one this account cannot write (root could: skipped as root).
			if (NOT_ROOT) {
				const parent = fs.mkdtempSync(path.join(T, "lock-shut-"));
				fs.chmodSync(parent, 0o555);
				r.push(...refusedPins(S, which, path.join(parent, "lock"), /: it is missing, and this account cannot create it there\./, "that is missing under a parent this account cannot write", tag));
				fs.chmodSync(parent, 0o700);
			}
		}
		return r;
	},
	defaultFolder(S, tag) {
		// DEPLOY_LOCK_DIR unset: the account's own folder, /run/logisx-deploy-<uid>.
		// The stub id reads the account as uid 4242; the stub mkdir records what
		// it is asked and creates nothing, so nothing is made under /run.
		const r = [];
		const named = [];
		for (const which of Object.keys(LOCK_SCRIPTS)) {
			lockBoxStart();
			const x = runLockScript(S, which, { env: { DEPLOY_LOCK_DIR: null }, pathFirst: `${idStubDir()}:${mkdirStubDir()}` });
			const m = /^::error::refusing the deploy lock folder (\S+): /m.exec(x.out);
			named.push(m ? m[1] : `(none: ${JSON.stringify(x.out.split("\n").filter(Boolean).pop())})`);
			r.push([x.code === 1 && !!m && m[1] === "/run/logisx-deploy-4242" && log("mkdir") === "-m 0700 /run/logisx-deploy-4242\n" && untouched(x),
				`${tag}§19 ${LOCK_SCRIPTS[which]}'s default lock folder is the account's own, /run/logisx-deploy-<uid>, and a missing one is made 0700 (named ${named[named.length - 1]}, mkdir asked ${JSON.stringify(log("mkdir"))})`]);
		}
		r.push([named.every((d) => d === named[0]) && !named.some((d) => /^\/(var\/lock|run\/lock)(\/|$)/.test(d)),
			`${tag}§19 all four name the same default lock folder, and it is neither /var/lock nor /run/lock nor under them (got ${JSON.stringify(named)})`]);
		return r;
	},
};
function lockFolderBlock(text) {
	const a = text.indexOf("# >>> lock-folder");
	const b = text.indexOf("# <<< lock-folder");
	return a >= 0 && b > a ? text.slice(a, b) : null;
}
function lockFolderPins(S, tag = "") {
	const r = [];
	const blocks = Object.keys(LOCK_SCRIPTS).map((k) => lockFolderBlock(S[k]));
	r.push([blocks.every((b) => b && b === blocks[0]),
		`${tag}§19 the lock-folder block is byte-identical in ${Object.values(LOCK_SCRIPTS).join(", ")}`]);
	const code = (t) => t.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
	for (const [k, name] of Object.entries(LOCK_SCRIPTS)) {
		const t = S[k];
		const end = t.indexOf("# <<< lock-folder");
		const open = t.indexOf('exec 9<>"$LOCK_FILE"');
		const inLock = k === "check" || (t.indexOf("# >>> deploy-lock") < t.indexOf("# >>> lock-folder") && end < t.indexOf("# <<< deploy-lock"));
		r.push([end > 0 && open > end && inLock,
			`${tag}§19 ${name} checks the lock folder before it opens the lock file${k === "check" ? "" : ", inside its deploy-lock block"}`]);
		const c = code(t);
		r.push([(c.match(/^\s*LOCK_DIR=/gm) || []).length === 1 && (c.match(/^\s*LOCK_FILE=/gm) || []).length === 1,
			`${tag}§19 ${name} names its lock folder and file once each: no second folder to fall back to`]);
		r.push([!/\/var\/lock|\/run\/lock/.test(c), `${tag}§19 ${name}'s code names neither /var/lock nor /run/lock`]);
	}
	return r;
}

// ─────────────────────── §11 no remote script takes exit 255 itself
// ssh returns the remote command's status unchanged, and ssh-retry.sh reads 255
// as ssh's own transport failure: it retries, then prints the give-up line that
// deploy-drift.yml re-runs a staging job on. So the remote scripts' own exits
// stay off 255: literal codes only, no bare `exit` (it returns the last
// command's status), and no errexit (which would pass any failing command's
// status out as the script's own).

// The script with comments removed, quote-aware (a `#` inside quotes is text),
// and every quoted string KEPT, so an exit inside a quoted trap is still seen.
function stripShellComments(text) {
	let out = "";
	let q = null;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (q === "'") { out += c; if (c === "'") q = null; continue; }
		if (q === '"') {
			out += c;
			if (c === "\\" && i + 1 < text.length) { out += text[++i]; continue; }
			if (c === '"') q = null;
			continue;
		}
		if (c === "\\" && i + 1 < text.length) { out += c + text[++i]; continue; }
		if (c === "'" || c === '"') { q = c; out += c; continue; }
		if (c === "#" && (i === 0 || /[\s;&|(]/.test(text[i - 1]))) {
			while (i < text.length && text[i] !== "\n") i++;
			if (i < text.length) out += "\n";
			continue;
		}
		out += c;
	}
	return out;
}
// Every shell `exit` (a word of its own, so JavaScript's process.exit() in a
// `node -e` string is not one), with its literal code or null.
function exitFindings(text) {
	const code = stripShellComments(text);
	const re = /(^|[\s;&|({!])exit(?=$|[\s;&|)}])/gm;
	const found = [];
	let m;
	while ((m = re.exec(code))) {
		const lit = /^[ \t]+([0-9]+)(?=$|[\s;&|)}])/m.exec(code.slice(m.index + m[0].length));
		const line = code.slice(0, m.index + m[1].length).split("\n").length;
		found.push({ line, literal: lit ? Number(lit[1]) : null });
	}
	const errexit = /(^|[\s;&|(])set[ \t]+(-[A-Za-z]*e[A-Za-z]*(?=[ \t;]|$)|-o[ \t]+errexit\b)/m.test(code);
	return { found, errexit };
}
function exitPins(scripts, tag = "") {
	const r = [];
	let total = 0;
	for (const [name, text] of Object.entries(scripts)) {
		const { found, errexit } = exitFindings(text);
		total += found.length;
		const bad = found.filter((f) => f.literal === null || f.literal === 255);
		r.push([bad.length === 0,
			`${tag}§11 ${name}: every exit the script itself takes is a literal other than 255, and none is bare, so an ssh 255 is never the script's own. This covers the scripts' own exits only, not a signal death or a dropped session (offending: ${JSON.stringify(bad)})`]);
		r.push([!errexit, `${tag}§11 ${name}: no errexit (set -e would pass any failing command's status, 255 included, out as the script's own)`]);
	}
	r.push([total >= 20, `${tag}§11 the scan saw the scripts' exits (found ${total}); a scan that matched nothing would pass vacuously`]);
	return r;
}
const REMOTE_SCRIPTS = Object.fromEntries(
	fs.readdirSync(DEPLOY_DIR).filter((n) => /^remote-.*\.sh$/.test(n)).sort().map((n) => [n, readScript(n)])
);
function exitScannerSelfCheck() {
	const fx = exitFindings([
		"cd x || exit 1",
		"{ echo hi; exit 75; }",
		"if a; then exit 255; fi",
		"[ -n x ] || exit",
		"exit \"$rc\"",
		"# exit 255 in a comment",
		"node -e 'process.exit(255)'",
		"echo \"a # inside quotes\"; exit 3",
		"x=1 # a trailing comment: exit 255",
	].join("\n"));
	const lits = fx.found.map((f) => f.literal);
	ok(JSON.stringify(lits) === JSON.stringify([1, 75, 255, null, null, 3]),
		`§11 the exit scanner reads literal, bare and variable exits, and skips comments and process.exit() (got ${JSON.stringify(lits)})`);
	ok(exitFindings("set -euo pipefail\n").errexit && exitFindings("set -o errexit\n").errexit && exitFindings("set -e\n").errexit
		&& !exitFindings("set -uo pipefail\n").errexit && !exitFindings("# set -e\n").errexit && !exitFindings("set +e\n").errexit,
	"§11 the errexit check sees -e in any flag cluster and -o errexit, and not set +e or a comment");
	const names = Object.keys(REMOTE_SCRIPTS);
	ok(["remote-backup-check.sh", "remote-deploy.sh", "remote-drift-check.sh", "remote-drift-heal.sh", "remote-rollback.sh", "remote-smoke.sh"].every((n) => names.includes(n)),
		`§11 the scan covers every scripts/deploy/remote-*.sh (got ${names.join(", ")})`);
}

// ─────────────────────── §20 the runner's IP and route, when ssh never connected
// ssh-retry.sh leaves a note after a last attempt that timed out, and each
// connecting job's last step then runs trace-path.sh. How long an attempt took
// is read off a stub clock that the stub ssh moves on, so no case waits 20 s.
const TRACE = path.join(DEPLOY_DIR, "trace-path.sh");
const NOTE = "vps-unreached";
// An empty text when the file is missing, so its checks fail one by one.
const textOf = (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "");
const codeLines = (text) => text.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");

let clockBin = null;
function clockBinDir() {
	if (clockBin) return clockBin;
	clockBin = path.join(T, "clock-bin");
	fs.mkdirSync(clockBin);
	writeExec(path.join(clockBin, "date"), '#!/bin/bash\n[ "$1" = +%s ] && exec cat "$STUB_CLOCK"\nexec /bin/date "$@"\n');
	writeExec(path.join(clockBin, "ssh"), `#!/bin/bash
n=$(( $(cat "$STUB_SSH_COUNT" 2>/dev/null || echo 0) + 1 ))
echo $(( $(cat "$STUB_CLOCK") + $(sed -n "\${n}p" "$STUB_SSH_SECS") )) > "$STUB_CLOCK"
exec "${path.join(D.bin, "ssh")}" "$@"
`);
	return clockBin;
}
// `attempts`: [exit code, seconds it took] for each.
function runTimedRetry(attempts, script = RETRY, env = {}) {
	const temp = fs.mkdtempSync(path.join(T, "runner-temp-"));
	const clock = path.join(T, "stub-clock");
	const secs = path.join(T, "ssh-secs");
	fs.writeFileSync(clock, "1000\n");
	fs.writeFileSync(secs, `${attempts.map(([, s]) => s).join("\n")}\n`);
	const x = runRetry(attempts.map(([c]) => c), "0", script, { STUB_CLOCK: clock, STUB_SSH_SECS: secs, RUNNER_TEMP: temp, PATH: `${clockBinDir()}:${ENV.PATH}`, ...env });
	return { ...x, left: fs.readdirSync(temp) };
}
const GAVE_UP_OUTPUT = "::warning::ssh transport failure (255), attempt 1/2 — retrying in 0s\n"
	+ `${GIVE_UP.replace("after 3 attempts", "after 2 attempts")}\n`;
function notePins(script = RETRY, tag = "") {
	const r = [];
	const timedOut = runTimedRetry([[255, 20], [255, 20]], script);
	r.push([timedOut.left.join() === NOTE, `${tag}§20 a last attempt that timed out (20 s) leaves the note ${NOTE} in RUNNER_TEMP (left ${JSON.stringify(timedOut.left)})`]);
	for (const [what, attempts, code] of [
		["a success", [[0, 1]], 0],
		["a deploy that connected and took 90 s", [[0, 90]], 0],
		["a deploy that connected and failed after 90 s", [[3, 90]], 3],
		["a connection that recovered on its second try", [[255, 20], [0, 2]], 0],
		["a refusal", [[255, 0], [255, 0]], 255],
		["a timeout, then a refusal", [[255, 20], [255, 1]], 255],
	]) {
		const x = runTimedRetry(attempts, script);
		r.push([x.code === code && x.n === attempts.length && x.left.length === 0, `${tag}§20 ${what} leaves no note (exit ${x.code}, ${x.n} attempts, left ${JSON.stringify(x.left)})`]);
	}
	// The deploy action calls it up to four times in one job, on one RUNNER_TEMP:
	// the note is about the latest call only.
	for (const [what, calls, noted] of [
		["a call that timed out, then one that connected", [[[255, 20], [255, 20]], [[0, 2]]], false],
		["a call that timed out, then one that was refused", [[[255, 20], [255, 20]], [[255, 0], [255, 0]]], false],
		["two calls that timed out", [[[255, 20], [255, 20]], [[255, 20], [255, 20]]], true],
		["a call that connected, then one that timed out", [[[0, 2]], [[255, 20], [255, 20]]], true],
	]) {
		const temp = fs.mkdtempSync(path.join(T, "one-job-"));
		const codes = calls.map((attempts) => runTimedRetry(attempts, script, { RUNNER_TEMP: temp }).code);
		const left = fs.readdirSync(temp);
		r.push([codes.join() === calls.map((attempts) => attempts[attempts.length - 1][0]).join() && left.join() === (noted ? NOTE : ""),
			`${tag}§20 ${what}, in one job: ${noted ? "the note is there" : "no note is left"} (exits ${codes.join()}, left ${JSON.stringify(left)})`]);
	}
	// A folder in the note's place: rm fails, and nobody may notice.
	const stuck = fs.mkdtempSync(path.join(T, "stuck-note-"));
	fs.mkdirSync(path.join(stuck, NOTE));
	const worked = runTimedRetry([[0, 1]], script);
	const workedStuck = runTimedRetry([[0, 1]], script, { RUNNER_TEMP: stuck });
	r.push([workedStuck.code === 0 && workedStuck.out === worked.out, `${tag}§20 a note that cannot be cleared changes neither the exit code nor the output (exit ${workedStuck.code}, ${JSON.stringify(workedStuck.out)})`]);
	const refused = runTimedRetry([[255, 0], [255, 0]], script);
	const nowhere = runTimedRetry([[255, 20], [255, 20]], script, { RUNNER_TEMP: path.join(T, "no-such-folder") });
	const unset = runTimedRetry([[255, 20], [255, 20]], script, { RUNNER_TEMP: "" });
	for (const [what, x] of [["with the note", timedOut], ["without it", refused], ["with no folder to leave it in", nowhere], ["with RUNNER_TEMP unset", unset]]) {
		r.push([x.code === 255 && x.out === GAVE_UP_OUTPUT, `${tag}§20 ssh-retry.sh gives up with the same exit 255 and the same two lines ${what} (exit ${x.code}, ${JSON.stringify(x.out)})`]);
	}
	r.push([!/trace-path|\bmtr\b|checkip/.test(codeLines(fs.readFileSync(script, "utf8"))), `${tag}§20 ssh-retry.sh never runs the trace itself: a production rollback would wait for it`]);
	return r;
}

// The trace's own tools. curl, mtr and getent are stubs; STUB_CURL and STUB_MTR
// pick what they do. timeout(1) is the real one, or a perl stand-in on a Mac.
// Nothing else is on PATH, so "mtr is missing" is real on every machine.
const RUNNER_IP = "198.51.100.7";
const SERVER_IP = "203.0.113.9";
const HANG = "trap '' TERM\n(trap '' TERM; sleep 60) &\nsleep 60\nsleep 60\n";
function traceBinDir(withMtr) {
	const dir = path.join(T, withMtr ? "trace-bin" : "trace-bin-no-mtr");
	if (fs.existsSync(dir)) return dir;
	fs.mkdirSync(dir);
	for (const tool of ["bash", "cat", "date", "od", "perl", "sleep", "tr", "timeout"]) {
		const at = spawnSync("sh", ["-c", `command -v ${tool}`], { env: { PATH: process.env.PATH }, encoding: "utf8" }).stdout.trim();
		if (at) fs.symlinkSync(at, path.join(dir, tool));
	}
	if (!fs.existsSync(path.join(dir, "timeout"))) {
		writeExec(path.join(dir, "timeout"), `#!/usr/bin/perl
# timeout -k <kill after> <seconds> <command>: TERM, then KILL, to the whole group.
use strict; shift @ARGV; my $k = shift @ARGV; my $s = shift @ARGV;
my $pid = fork; if (!$pid) { setpgrp(0, 0); exec { $ARGV[0] } @ARGV or do { print STDERR "timeout: failed to run command\\n"; exit 127 } }
my $late = 0;
$SIG{ALRM} = sub { kill($late ? "KILL" : "TERM", -$pid); alarm $k unless $late++; };
alarm $s; 1 while waitpid($pid, 0) < 0; my $st = $?;
exit($late ? ($late > 1 ? 137 : 124) : $st & 127 ? 128 + ($st & 127) : $st >> 8);
`);
	}
	writeExec(path.join(dir, "curl"), `#!/bin/bash
printf '%s\\n' "$*" >> "$STUB_LOG_DIR/trace-curl"
case "$STUB_CURL" in
	hang) ${HANG} ;;
	fail) echo "curl: (6) Could not resolve host" >&2; exit 6 ;;
	junk) echo "::error::not an address" ;;
	*) echo "${RUNNER_IP}" ;;
esac
`);
	writeExec(path.join(dir, "getent"), `#!/bin/bash
[ "$2" = nowhere.example.test ] && exit 2
echo "${SERVER_IP} STREAM $2"
echo "${SERVER_IP} DGRAM"
echo "2001:db8::9 STREAM"
`);
	if (withMtr) {
		writeExec(path.join(dir, "mtr"), `#!/bin/bash
printf '%s\\n' "$*" >> "$STUB_LOG_DIR/trace-mtr"
case "$STUB_MTR" in hang) ${HANG} ;; esac
printf '%s' "$STUB_MTR_OUT"
[ "$STUB_MTR" = fail ] && exit 1
exit 0
`);
	}
	return dir;
}
const report = (...hops) => ["Start: 2027-01-02T10:00:00+0000", "HOST: runner    Loss%   Snt   Last   Avg  Best  Wrst StDev",
	...hops.map((h, i) => `  ${i + 1}.|-- ${h}   0.0%    10    1.0   1.0   1.0   1.0   0.0`)].join("\n") + "\n";
function runTrace(script, { mtr = "", out = report("192.0.2.1", SERVER_IP), curl = "", host = SERVER_IP, limit = "", missing = false, realPath = "" } = {}) {
	for (const f of ["trace-curl", "trace-mtr"]) fs.rmSync(path.join(D.logs, f), { force: true });
	const t0 = Date.now();
	const x = spawnSync("bash", [script], {
		env: {
			PATH: realPath || traceBinDir(!missing), HOME: D.home, LC_ALL: "C", STUB_LOG_DIR: D.logs,
			HOST: host, STUB_MTR: mtr, STUB_MTR_OUT: out, STUB_CURL: curl, ...(limit ? { TRACE_LIMIT_S: limit } : {}),
		},
		encoding: "utf8", timeout: 50000, killSignal: "SIGKILL",
	});
	return { code: x.status, out: `${x.stdout}${x.stderr}`, ms: Date.now() - t0, curl: textOf(path.join(D.logs, "trace-curl")), mtr: textOf(path.join(D.logs, "trace-mtr")) };
}
// Ends ok, with nothing GitHub would turn into an annotation, and never names
// the server: what every trace must do, whatever happened to it.
const harmless = (x, secrets = [SERVER_IP]) => x.code === 0 && annotationsFrom(commandLines(x.out)).length === 0
	&& !secrets.some((s) => x.out.toLowerCase().includes(s.toLowerCase()));
const said = (x) => `(exit ${x.code}, ${x.ms} ms, ${JSON.stringify(x.out.slice(0, 400))})`;
const saysIp = (x) => x.out.split("\n").includes(`runner public IP: ${RUNNER_IP}`);
const TRACE_CASES = {
	works(script, tag) {
		const x = runTrace(script);
		const p = pausedBetween(x.out);
		const shown = p.lines.slice(p.start + 1, p.end);
		return [
			[harmless(x) && saysIp(x), `${tag}§20 the trace prints the runner's public IP and ends ok ${said(x)}`],
			[p.start >= 0 && p.end > p.start && shown.some((l) => /1\.\|-- 192\.0\.2\.1 /.test(l)) && shown.some((l) => /2\.\|-- SERVER /.test(l)),
				`${tag}§20 …and the route, SERVER in place of the server's address, with workflow commands off ${said(x)}`],
			[x.curl === "-fsS --max-time 10 https://checkip.amazonaws.com\n", `${tag}§20 the IP is asked for in one plain request that carries nothing of ours (got ${JSON.stringify(x.curl)})`],
			[["-4", "--no-dns", "--tcp", "--port 22", "--report-wide"].every((o) => ` ${x.mtr} `.includes(` ${o} `)) && x.mtr.trimEnd().endsWith(` ${SERVER_IP}`) && x.mtr.split("\n").length === 2,
				`${tag}§20 …and the route in one mtr report, over TCP to port 22, IPv4, without looking names up (got ${JSON.stringify(x.mtr)})`],
			[/^LIMIT_S=\$\{TRACE_LIMIT_S:-45\}$/m.test(textOf(script)), `${tag}§20 the trace's limit is 45 s in all`],
		];
	},
	hostName(script, tag) {
		const x = runTrace(script, { host: "box.example.test", out: report("192.0.2.1", SERVER_IP, "box.example.test", "2001:db8::9") });
		return [[harmless(x, [SERVER_IP, "box.example.test", "2001:db8::9"]) && (x.out.match(/\|-- SERVER /g) || []).length === 3,
			`${tag}§20 when the secret is a name, the name and every address it has become SERVER ${said(x)}`]];
	},
	cannotRemove(script, tag) {
		const x = runTrace(script, { host: "box.example.test", out: report("192.0.2.1", "BOX.Example.test") });
		return [[harmless(x, ["box.example.test"]) && saysIp(x) && !x.out.includes("192.0.2.1") && /^route not printed/m.test(x.out),
			`${tag}§20 a server address the swap misses → no route at all, and it says so ${said(x)}`]];
	},
	swapBroken(script, tag) {
		if (!fs.existsSync(script)) return [[false, `${tag}§20 no trace-path.sh to break`]];
		const broken = path.join(T, `trace-no-swap-${Math.random().toString(36).slice(2)}.sh`);
		fs.writeFileSync(broken, swap(fs.readFileSync(script, "utf8"), "/SERVER}", "/$secret}"));
		const x = runTrace(broken);
		return [[harmless(x) && !x.out.includes("192.0.2.1") && /^route not printed/m.test(x.out), `${tag}§20 with the swap broken, the last check still keeps the route out of the log ${said(x)}`]];
	},
	hangs(script, tag) {
		const x = runTrace(script, { mtr: "hang", limit: "5" });
		return [[harmless(x) && saysIp(x) && x.ms < 7500, `${tag}§20 an mtr that hangs and ignores TERM is stopped inside the limit (5 s here), and the IP is still printed ${said(x)}`]];
	},
	ipHangs(script, tag) {
		const x = runTrace(script, { curl: "hang", limit: "5" });
		return [[harmless(x) && x.ms < 7500, `${tag}§20 an IP lookup that hangs ends ok inside the limit too ${said(x)}`]];
	},
	fails(script, tag) {
		const x = runTrace(script, { mtr: "fail", out: `mtr: cannot reach ${SERVER_IP}\n::error::boom\nx\r::error::after a carriage return\n` });
		return [[harmless(x) && saysIp(x) && /cannot reach SERVER/.test(x.out) && /mtr failed \(exit 1\)/.test(x.out),
			`${tag}§20 an mtr that fails ends ok, says why without the address, and its text never becomes an annotation ${said(x)}`]];
	},
	missing(script, tag) {
		const x = runTrace(script, { missing: true });
		return [[harmless(x) && saysIp(x) && /mtr is not on this runner/.test(x.out), `${tag}§20 with no mtr on the runner it ends ok and says so ${said(x)}`]];
	},
	noIp(script, tag) {
		const fail = runTrace(script, { curl: "fail" });
		const junk = runTrace(script, { curl: "junk" });
		return [fail, junk].map((x, i) => [harmless(x) && /^runner public IP: not available$/m.test(x.out) && /\|-- SERVER /.test(x.out),
			`${tag}§20 an IP lookup that ${i ? "answers something else" : "fails"} prints "not available", and the route all the same ${said(x)}`]);
	},
	noTarget(script, tag) {
		return ["nowhere.example.test", "", "-x"].map((host) => {
			const x = runTrace(script, { host });
			return [harmless(x, host ? [host] : []) && saysIp(x) && x.mtr === "" && /^route not recorded/m.test(x.out),
				`${tag}§20 a server address that is ${JSON.stringify(host)} → no mtr, no route, and it ends ok ${said(x)}`];
		});
	},
};

// The real mtr, on GitHub's runner image only (the image these jobs run on),
// against this machine's own port 22: a closed port answers too. Its time goes
// to the run's summary page, since a passing runner's output is not printed.
const ON_GITHUB = process.env.GITHUB_ACTIONS === "true";
function realMtrCase() {
	const dir = path.join(T, "real-mtr-bin");
	fs.mkdirSync(dir);
	fs.symlinkSync(path.join(traceBinDir(false), "curl"), path.join(dir, "curl"));
	const x = runTrace(TRACE, { host: "127.0.0.1", realPath: `${dir}:${process.env.PATH}` });
	ok(harmless(x, ["127.0.0.1"]) && /^\s*1\.\|-- SERVER\s+0\.0%\s+10\s/m.test(x.out), `§20 the real mtr reaches a local port over TCP, and the report names it SERVER ${said(x)}`);
	ok(x.ms < 45000, `§20 …inside the trace's 45 s (${x.ms} ms)`);
	if (process.env.GITHUB_STEP_SUMMARY) {
		fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Runner trace: the real mtr against a local port took ${(x.ms / 1000).toFixed(1)} s (limit 45 s).\n\n\`\`\`\n${commandLines(x.out)}\n\`\`\`\n`);
	}
}

// The workflows' half: the last step of every job that connects.
const WORKFLOWS = path.join(__dirname, "..", ".github", "workflows");
const workflowTexts = () => Object.fromEntries(fs.readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f)).map((f) => [f, fs.readFileSync(path.join(WORKFLOWS, f), "utf8")]));
// { "<file> <job id>": [its steps' texts, comments dropped] }, by indentation.
function jobSteps(texts) {
	const out = {};
	for (const [file, text] of Object.entries(texts)) {
		const lines = codeLines(text).split("\n");
		let steps = null;
		for (const l of lines.slice(lines.indexOf("jobs:") + 1)) {
			const id = (/^ {2}([\w-]+):\s*$/.exec(l) || [])[1];
			if (id) steps = out[`${file} ${id}`] = [];
			else if (steps && /^ {6}- /.test(l)) steps.push(`${l}\n`);
			else if (steps && steps.length && l.trim()) steps[steps.length - 1] += `${l}\n`;
		}
	}
	return out;
}
const CONNECTING_JOBS = ["backup-freshness.yml check", "deploy-drift.yml check", "deploy-drift.yml heal", "deploy.yml production", "deploy.yml staging"];
function traceStepPins(texts, tag = "") {
	const r = [];
	const jobs = jobSteps(texts);
	const connects = Object.keys(jobs).filter((j) => /ssh-retry\.sh|actions\/vps-deploy/.test(jobs[j].join(""))).sort();
	r.push([connects.join() === CONNECTING_JOBS.join(), `${tag}§20 the jobs that connect to the box are the five with a trace step (got ${connects.join(", ")})`]);
	// A step that reaches its own limit logs an error, and deploy-rerun.yml would
	// then not re-run the deploy. So the trace must end long before.
	const scriptS = Number((/^LIMIT_S=\$\{TRACE_LIMIT_S:-(\d+)\}$/m.exec(fs.readFileSync(TRACE, "utf8")) || [])[1]);
	for (const job of CONNECTING_JOBS) {
		const steps = jobs[job] || [];
		const last = steps[steps.length - 1] || "";
		const keys = [...last.matchAll(/^ {6}(?:- | {2})([\w-]+):/gm)].map((m) => m[1]);
		r.push([/trace-path\.sh/.test(last) && steps.filter((s) => /trace-path\.sh/.test(s)).length === 1, `${tag}§20 ${job}: the trace is the job's last step, once`]);
		r.push([/^ {8}if: failure\(\)$/m.test(last) && keys.join() === "name,if,timeout-minutes,env,run", `${tag}§20 ${job}: it runs only when the job has already failed, with a time limit and no other setting (keys ${keys.join()})`]);
		const stepS = 60 * Number((/^ {8}timeout-minutes: (\d+)$/m.exec(last) || [])[1]);
		r.push([stepS === 120 && scriptS > 0 && scriptS <= stepS / 2, `${tag}§20 ${job}: the step has a 2-minute limit, and the trace stops itself in half that or less (step ${stepS} s, trace ${scriptS} s)`]);
		r.push([/^ {8}env:\n {10}HOST: \$\{\{ secrets\.VPS_HOST \}\}\n {8}run:/m.test(last), `${tag}§20 ${job}: the server's address reaches it through env, and nothing else does`]);
		const at = last.indexOf("run: |\n");
		const script = at < 0 ? "exit 99" : last.slice(at + 7).replace(/^ {10}/gm, "");
		const dir = fs.mkdtempSync(path.join(T, "trace-step-"));
		fs.mkdirSync(path.join(dir, "scripts", "deploy"), { recursive: true });
		fs.writeFileSync(path.join(dir, "scripts", "deploy", "trace-path.sh"), 'echo "traced $HOST"\nexit 3\n');
		const run = () => spawnSync("bash", ["-e", "-c", script], { cwd: dir, env: { PATH: process.env.PATH, RUNNER_TEMP: dir, HOST: "h" }, encoding: "utf8" });
		const without = run();
		fs.writeFileSync(path.join(dir, NOTE), "");
		const withNote = run();
		r.push([without.status === 0 && without.stdout === "", `${tag}§20 ${job}: with no note it does nothing (exit ${without.status}, ${JSON.stringify(without.stdout)})`]);
		r.push([withNote.status === 0 && withNote.stdout === "traced h\n", `${tag}§20 ${job}: with the note it runs the trace, and is ok even if the trace is not (exit ${withNote.status}, ${JSON.stringify(withNote.stdout)})`]);
	}
	return r;
}
function traceMutants() {
	const retryWith = (from, to) => () => {
		const p = path.join(T, `retry-note-mutant-${Math.random().toString(36).slice(2)}.sh`);
		fs.writeFileSync(p, swap(fs.readFileSync(RETRY, "utf8"), from, to));
		return notePins(p, M);
	};
	const traceWith = (name, from, to) => () => {
		const p = path.join(T, `trace-mutant-${Math.random().toString(36).slice(2)}.sh`);
		fs.writeFileSync(p, swap(fs.readFileSync(TRACE, "utf8"), from, to));
		return TRACE_CASES[name](p, M);
	};
	const stepWith = (from, to) => () => {
		const texts = workflowTexts();
		return traceStepPins({ ...texts, "backup-freshness.yml": swap(texts["backup-freshness.yml"], from, to) }, M);
	};
	return [
		mutant("ssh-retry leaves its note after a refusal too", retryWith('[ "$took" -ge "$CONNECT_TIMEOUT_S" ]', "true")),
		mutant("ssh-retry never clears an earlier call's note", retryWith('[ -z "${RUNNER_TEMP:-}" ] || rm -f "$RUNNER_TEMP/vps-unreached" 2>/dev/null\n', "")),
		mutant("the trace skips its last check for the server's address", traceWith("cannotRemove", '[[ "$route" == *"$secret"* ]]', "false")),
		mutant("the trace prints the route with workflow commands on", traceWith("fails", 'echo "::stop-commands::$tok"', ":")),
		mutant("the trace step runs after a job that passed", stepWith("if: failure()", "if: always()")),
		mutant("the trace step has no time limit", stepWith("        timeout-minutes: 2\n        env:\n          HOST:", "        env:\n          HOST:")),
		mutant("the trace step may outlast two minutes", stepWith("timeout-minutes: 2\n", "timeout-minutes: 20\n")),
		mutant("the trace step ignores the note", stepWith(`if [ -f "$RUNNER_TEMP/${NOTE}" ]; then`, "if true; then")),
		mutant("the trace step can fail", stepWith("trace-path.sh || true", "trace-path.sh")),
	];
}

// ─────────────────────────────────────────────────────────────── running it
// Run one after another, these checks took ~45 s on a Mac: some 730 processes,
// a few hundred ms per real deploy, and lock waits that only time can prove.
// So each case is a job, and WORKERS processes run the jobs side by side, each
// in a sandbox of its own (deploy-test-sandbox.js builds one per process). This
// process hands the jobs out, one at a time as each worker finishes its last,
// then adds up every worker's counts and reports. The longest jobs go first,
// so the short ones fill in around them.
const WORKER_ENV = "DEPLOY_SCRIPTS_TEST_WORKER";
const WORKERS = Math.max(2, Math.min(8, os.availableParallelism()));
const caseJobs = (section, cases, secs = {}) => Object.entries(cases).map(([name, fn]) => job(`${section} ${name}`, () => record(fn(REAL, "")), secs[name]));
const ALL_JOBS = [
	job("§1 the box lock", async () => record(await lockScenario(REAL)), 2),
	...caseJobs("§2/§3", PIN_CASES),
	...caseJobs("§4/§5", DRIFT_CASES, { recordWaits: 1, rollbackWaits: 1, deployWaitsForCheck: 1, waitBounded: 1, healPrep: 1 }),
	...caseJobs("§9", PROBE_CASES),
	...caseJobs("§15", RESTART_CASES),
	job("§7 restart pins", () => record(restartPins(REAL))),
	job("§6 ssh helpers", sshScenarios),
	job("§7 source pins", sourcePins),
	job("§9 probe pins", probePins),
	job("§16 install pins", installPins, 1),
	job("§10 smoke log tail", () => record(smokeLogPins(SMOKE)), 1),
	job("§10 smoke static pins", smokeStaticPins),
	job("§17 smoke reads the app's page", () => record(smokePagePins(SMOKE)), 1),
	job("§17 app-page pins", appPagePins),
	...caseJobs("§18", BUILD_CASES),
	job("§18 build pins", buildPins),
	job("§18 client_whole on its own", () => record(clientWholePins(REAL.deploy))),
	job("§18 CI runs client_whole on the real build", () => record(ciWholeStepPins(CI_YAML, REAL.deploy))),
	job("§18 the build line under the real npm", buildLinePins, 1),
	job("§18 the build stamp is never served", stampNeverServedPins),
	job("§11 exit scanner", exitScannerSelfCheck),
	job("§11 exit pins", () => record(exitPins(REMOTE_SCRIPTS))),
	...caseJobs("§19", LOCK_FOLDER_CASES, { writableByOthers: 1, created: 1 }),
	job("§19 lock-folder pins", () => record(lockFolderPins(REAL))),
	job("§20 the note", () => record(notePins()), 1),
	...Object.entries(TRACE_CASES).map(([name, fn]) => job(`§20 ${name}`, () => record(fn(TRACE, "")), /hangs/i.test(name) ? 4 : 0)),
	...(ON_GITHUB ? [job("§20 the real mtr", realMtrCase, 20)] : []),
	job("§20 the workflows' trace steps", () => record(traceStepPins(workflowTexts()))),
	...mutants(),
	...traceMutants(),
];
const JOBS = [...ALL_JOBS].sort((a, b) => b.secs - a.secs);

// A worker: runs each job it is handed; on `end`, removes its sandbox and
// hands back its counts.
function work() {
	let ended = false;
	process.on("message", async (m) => {
		if (m.end) {
			ended = true;
			removeSandbox();
			process.send({ tally: tally() }, () => process.disconnect());
			return;
		}
		const { name, fn } = JOBS[m.job];
		try {
			await fn();
		} catch (err) {
			ok(false, `${name}: crashed: ${err && err.stack ? err.stack : err}`);
		}
		process.send({ done: m.job });
	});
	// The process that reports is gone (killed by its own timeout): stop too.
	process.on("disconnect", () => {
		if (ended) return;
		removeSandbox();
		process.exit(1);
	});
	process.send({ ready: true });
}

function runWorker(i, nextJob) {
	return new Promise((resolve) => {
		const env = { ...process.env, [WORKER_ENV]: String(i), DEPLOY_TEST_STUB_EXEC: STUB_EXEC };
		const w = fork(__filename, [], { env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
		let out = "";
		let counts = null;
		let current = null;
		w.stdout.on("data", (c) => (out += c));
		w.stderr.on("data", (c) => (out += c));
		w.on("message", (m) => {
			if (m.tally) {
				counts = m.tally;
				return;
			}
			current = nextJob();
			w.send(current === null ? { end: true } : { job: current });
		});
		w.on("close", (code, signal) => {
			if (counts) absorb(counts);
			else ok(false, `worker ${i} exited (${code === null ? signal : code}) before handing back its counts${current === null ? "" : `, during ${JOBS[current].name}`}:\n${out}`);
			resolve();
		});
	});
}

async function coordinate() {
	console.log(`flock: ${hasRealFlock ? "real flock(1) from PATH" : "perl flock(2) shim (no flock(1) on this machine)"}`);
	console.log(`${JOBS.length} jobs in ${WORKERS} worker processes`);
	if (!ON_GITHUB) console.log("§20 the real mtr: NOT run here, only on GitHub's runner");
	let next = 0;
	const nextJob = () => (next < JOBS.length ? next++ : null);
	await Promise.all(Array.from({ length: WORKERS }, (_, i) => runWorker(i, nextJob)));
}

if (process.send && process.env[WORKER_ENV]) {
	work();
} else {
	coordinate().catch(crash).finally(finish);
}
