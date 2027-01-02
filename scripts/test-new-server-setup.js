#!/usr/bin/env node
/**
 * The new server's setup script (scripts/deploy/new-server/setup.sh) and the
 * workflow that runs it on a real Ubuntu 26.04 (.github/workflows/new-server-setup.yml).
 *
 *   §1 inputs: each account, this server and the old one are required, with no
 *      default; root and any other account, a name or a range for an address, an
 *      unknown site or option are refused (exit 2); so is a system that isn't
 *      Ubuntu 26.04.
 *   §2 the files: no server address anywhere; Node, folders, ports, pm2 names and
 *      the upload blocks are the ones the rest of the repo uses; port 22 is opened
 *      before anything is closed; settings and key files are never opened.
 *   §3 the workflow: its own file, no secret, never a fork's code, a read-only
 *      token that isn't kept, pinned actions, a timeout.
 *   §4 --privileged refuses anywhere but a GitHub-hosted Ubuntu 26.04 as root.
 *   §5 (workflow, --privileged delivered) the machine as GitHub delivers it holds
 *      other programs: refused, and nothing changed.
 *   §6 (workflow, --privileged empty) once emptied: each refusal on its own, the
 *      dry run, the full run with port 22 watched from outside, the second run
 *      with 0 changes, then sign-in, firewall, both accounts' walls, the sites,
 *      the visitor's address, a build, a PDF, a backup and the daily check.
 *
 * Everything here is made up: accounts' keys, passwords, certificates and data.
 *   node scripts/test-new-server-setup.js
 *   (workflow) node scripts/test-new-server-setup.js --privileged delivered|empty
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const FOLDER = path.join(ROOT, "scripts", "deploy", "new-server");
const SETUP = path.join(FOLDER, "setup.sh");
const WORKFLOW = path.join(ROOT, ".github", "workflows", "new-server-setup.yml");
const PRD = "logisx-prd", STG = "logisx-stg";
const PRD_DIR = "/var/www/logistics-app", STG_DIR = "/var/www/logisx-staging";
const SITES = [["app.logisx.com", 3000], ["staging-app.logisx.com", 3003], ["staging-logisx.abedubas.dev", 3003]];
const ACCOUNTS = ["--production-account", PRD, "--staging-account", STG];
const FORK_SKIP = "github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository";

let pass = 0, fail = 0;
function ok(cond, label, detail) {
	if (cond) { pass++; console.log(`  ok    ${label}`); }
	else { fail++; console.error(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`); }
	return !!cond;
}
function eq(label, got, want) {
	const g = JSON.stringify(got), w = JSON.stringify(want);
	return ok(g === w, label, `got ${g}, want ${w}`);
}
const read = (f) => { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function walk(dir) {
	return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
		const p = path.join(dir, e.name);
		return e.isDirectory() ? walk(p) : [p];
	});
}
// Every byte any run of the script printed, searched for planted secrets at the end.
let PRINTED = "";
function sh(cmd, args, opts = {}) {
	const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 400 * 1024 * 1024, timeout: 20 * 60 * 1000, ...opts });
	// Half a listing would hide what changed after the cut.
	if (r.error && r.error.code === "ENOBUFS") throw new Error(`${cmd} printed more than this test keeps`);
	return { code: r.status === null ? `no exit (${r.signal || (r.error && r.error.code)})` : r.status, out: `${r.stdout || ""}${r.stderr || ""}`, stdout: r.stdout || "" };
}
function setup(args) {
	const r = sh("bash", [SETUP, ...args]);
	PRINTED += r.out;
	return r;
}

// ------------------------------------------------------------------ §1, §2
function inputs() {
	console.log("§1 inputs");
	const servers = ["--this-server", "198.51.100.7", "--old-server", "198.51.100.8"];
	const cases = [
		["no account given", servers, /no account given: --production-account/],
		["no staging account given", ["--production-account", PRD, ...servers], /no account given: --staging-account/],
		["root for production", ["--production-account", "root", "--staging-account", STG, ...servers], /production runs as logisx-prd/],
		["root for staging", ["--production-account", PRD, "--staging-account", "root", ...servers], /staging runs as logisx-stg/],
		["one account for both", ["--production-account", PRD, "--staging-account", PRD, ...servers], /staging runs as logisx-stg/],
		["this server not named", [...ACCOUNTS, "--old-server", "198.51.100.8"], /--this-server is required/],
		["the old server not named", [...ACCOUNTS, "--this-server", "198.51.100.7"], /--old-server is required/],
		["a range for the old server", [...ACCOUNTS, "--this-server", "198.51.100.7", "--old-server", "198.51.100.0/24"], /not a name or a range/],
		["a name for the old server", [...ACCOUNTS, "--this-server", "198.51.100.7", "--old-server", "old.example"], /not a name or a range/],
		["a site it doesn't host", [...ACCOUNTS, ...servers, "--request-certificate", "shop.example"], /not one of this server's sites/],
		["a certificate without an address for its notices", [...ACCOUNTS, ...servers, "--request-certificate", "staging-app.logisx.com"], /--certificate-email/],
		["an option it doesn't know", [...ACCOUNTS, ...servers, "--force"], /unknown option/],
		["an option without its value", [...ACCOUNTS, "--this-server"], /needs a value/],
	];
	for (const [name, args, why] of cases) {
		const r = setup([...args, "--apply"]);
		ok(r.code === 2 && why.test(r.out) && /Nothing was changed/.test(r.out), `§1 ${name}: refused`, `exit ${r.code}: ${r.out.slice(-200)}`);
	}
	if (!/^VERSION_ID="?26\.04"?$/m.test(read("/etc/os-release"))) {
		const r = setup([...ACCOUNTS, ...servers, "--apply"]);
		ok(r.code === 2 && /this needs Ubuntu 26\.04/.test(r.out), "§1 a system that isn't Ubuntu 26.04: refused", `exit ${r.code}: ${r.out.slice(-200)}`);
	}
}

// A location block's directives, in one spacing.
function block(text, location) {
	const at = text.indexOf(`location ${location} {`);
	if (at < 0) return null;
	return text.slice(text.indexOf("{", at) + 1, text.indexOf("}", at)).split("\n")
		.map((l) => l.replace(/#.*$/, "").trim().replace(/\s+/g, " ")).filter(Boolean).sort();
}

function files() {
	console.log("§2 the files");
	const code = read(SETUP);
	const all = walk(FOLDER);
	const ADDRESS = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
	const addresses = all.flatMap((f) => (read(f).match(ADDRESS) || []).filter((a) => !/^(127\.0\.0\.1|198\.51\.100\.\d+|203\.0\.113\.\d+)$/.test(a)).map((a) => `${path.basename(f)}: ${a}`));
	eq("§2 no server address in the folder (documentation ranges aside)", addresses, []);
	for (const f of all.filter((p) => /\.sh$/.test(p))) {
		const r = sh("bash", ["-n", f]);
		ok(r.code === 0, `§2 ${path.relative(FOLDER, f)} parses`, r.out);
	}

	const constant = (name) => (new RegExp(`^${name}=(.*)$`, "m").exec(code) || [])[1];
	eq("§2 Node is .nvmrc's", constant("NODE_VERSION"), `v${read(path.join(ROOT, ".nvmrc")).trim().replace(/^v/, "")}`);
	ok(/^[0-9a-f]{64}$/.test(constant("NODE_SHA256") || ""), "§2 Node's checksum is a full sha256");
	const pm2App = require(path.join(ROOT, "ecosystem.config.js")).apps[0];
	const own = JSON.parse(read(path.join(FOLDER, "files", "pm2/package.json"))), pinned = JSON.parse(read(path.join(FOLDER, "files", "pm2/package-lock.json")));
	const parts = Object.entries(pinned.packages).filter(([name]) => name);
	eq("§2 pm2 is the one package, at the exact version the script names", own.dependencies, { pm2: constant("PM2_VERSION") });
	eq("§2 …and the lockfile has that version", pinned.packages["node_modules/pm2"].version, constant("PM2_VERSION"));
	const pins = { "js-yaml": "4.3.3", semver: "7.8.6", ws: "8.23.4" };
	eq("§2 three of pm2's parts are pinned by name", own.overrides, pins);
	eq("§2 …and the lockfile has each once, at that version", parts.filter(([name]) => pins[name.split("node_modules/").pop()]).map(([name, p]) => `${name} ${p.version}`).sort(), Object.entries(pins).map(([name, v]) => `node_modules/${name} ${v}`).sort());
	eq("§2 every part of pm2 has a checksum and comes from npm's registry", parts.filter(([, p]) => !/^sha512-/.test(p.integrity || "") || !/^https:\/\/registry\.npmjs\.org\//.test(p.resolved || "")).map(([name]) => name), []);
	eq("§2 no part runs an install script on Linux", parts.filter(([, p]) => p.hasInstallScript && !(p.os && !p.os.includes("linux"))).map(([name]) => name), []);
	eq("§2 production's folder is pm2's", constant("PRODUCTION_DIR"), pm2App.cwd);
	eq("§2 pm2 runs the Node this script links", pm2App.interpreter, "/opt/node22/bin/node");
	eq("§2 the three sites and their ports", constant("SITES"), `(${SITES.map((s) => s.join(":")).join(" ")})`);

	const filled = new Set([...code.matchAll(/s\|@([A-Z_]+)@\|/g)].map((m) => m[1]));
	const named = sh("grep", ["-rhoE", "@[A-Z_]+@", path.join(FOLDER, "files")]).stdout.split("\n").filter(Boolean).map((n) => n.slice(1, -1));
	eq("§2 the script fills in every name its files use", [...new Set(named)].filter((n) => !filled.has(n)), []);
	const forProduction = namedCommitBlock("f".repeat(40));
	ok(forProduction.startsWith(`runuser -l ${PRD} -c 'set -e\ncd ${PRD_DIR}\n`) && (forProduction.match(/'/g) || []).length === 2 && !/<|staging|stg/.test(forProduction), "§2 the README's block for a named commit reads the same for production");
	const profile = read(path.join(ROOT, "scripts", "deploy", "apparmor", "logisx-chromium"));
	ok([PRD, STG].every((a) => profile.includes(`home/${a}/.cache/puppeteer`)), "§2 the safety profile knows both accounts' PDF browser folders");
	const lock = read(path.join(ROOT, "scripts", "deploy", "remote-deploy.sh"));
	ok(lock.includes("/run/logisx-deploy-$LOCK_UID") && /^d \/run\/logisx-deploy-@PRODUCTION_UID@ 0700 /m.test(read(path.join(FOLDER, "files", "tmpfiles.conf"))),
		"§2 the lock folders are the ones a deploy looks for");

	const site = read(path.join(FOLDER, "files", "nginx", "site.conf")).replaceAll("@PORT@", "3000");
	const runbook = read(path.join(ROOT, "docs", "runbooks", "nginx-upload-timeouts.md"));
	for (const location of ["/api/documents/", "/api/expenses"]) {
		const want = block(runbook, location);
		ok(want && want.length >= 10, `§2 the runbook's block for ${location} is readable`);
		eq(`§2 ${location} is the runbook's block`, block(site, location), want);
	}
	const main = site.slice(site.lastIndexOf("location / {"));
	ok(/Upgrade\s+\$http_upgrade/.test(main) && /Connection\s+"upgrade"/.test(main), "§2 live updates go through location /");

	// The order inside firewall(), and a check right before the switch.
	const firewall = code.slice(code.indexOf("\nfirewall() {"), code.indexOf("\n}\n", code.indexOf("\nfirewall() {")));
	const at = (s) => firewall.indexOf(s);
	ok(at("for port in 22 80 443") > 0 && at("for port in 22 80 443") < at("default deny incoming") && at("default deny incoming") < at("--force enable"),
		"§2 port 22 is opened first, then the rest is closed, then the firewall goes on");
	ok(at("port 22 is not open in the new rules") > 0 && at("port 22 is not open in the new rules") < at("run ufw default deny"), "§2 it checks port 22's rule right before it closes anything");
	const ufw = [...code.matchAll(/\bufw\s+(?!show|status|allow|default|--force enable|ALLOW)[^\n]*/g)].map((m) => m[0]).filter((l) => !/^ufw (fail2ban|>\/dev)/.test(l));
	eq("§2 no other firewall command (none that could close 22)", ufw.filter((l) => /^ufw (delete|deny|reject|reset|limit|disable|insert|prepend)/.test(l)), []);

	ok(at("IPV6=yes") > 0 && at("IPV6=yes") < at("for port in 22 80 443"), "§2 IPv6 is switched on before the ports are opened, so each port opens for both");

	const settings = (...name) => read(path.join(FOLDER, "files", ...name)).split("\n").filter((l) => l.trim() && !/^\s*#/.test(l));
	eq("§2 ssh takes keys only", settings("ssh", "logisx.conf").sort(), ["KbdInteractiveAuthentication no", "PasswordAuthentication no", "PermitEmptyPasswords no", "PermitRootLogin prohibit-password", "PubkeyAuthentication yes"]);
	ok(/put_file "\$FILES\/ssh\/logisx\.conf" "\$path" 644/.test(code) && /local path=\/etc\/ssh\/sshd_config\.d\/00-logisx\.conf /.test(code), "§2 …from a file that sorts first, because ssh keeps the first value it reads");
	const npm = code.split("\n").filter((l) => /\bnpm (ci|i|install|exec)\b/.test(l) && !/^\s*#/.test(l));
	ok(npm.length === 1 && / npm ci .*--ignore-scripts /.test(npm[0]), "§2 pm2 is installed without running any part's install script", npm.join(" | "));
	const nightly = settings("backup.cron").filter((l) => !/^[A-Z]+=/.test(l));
	ok(nightly.length === 1 && /^0 2 \* \* \* @PRODUCTION_ACCOUNT@ \[ -x @PRODUCTION_DIR@\/backup\.sh \]/.test(nightly[0]), "§2 the nightly backup is one line, run by production's account", nightly.join(" | "));
	eq("§2 staging's memory limit is 3 GB, with a hard stop at 3.5 GB and 1 GB of swap", settings("systemd", "staging-memory.conf"), ["[Slice]", "MemoryHigh=3G", "MemoryMax=3584M", "MemorySwapMax=1G"]);
	ok(code.includes('"$FILES/systemd/staging-memory.conf" "/etc/systemd/system/user-$STAGING_UID.slice.d/'), "§2 …on staging's own group");
	const commands = [...read(path.join(FOLDER, "README.md")).matchAll(/^\s*(runuser .*)$/gm)].map((m) => m[1]);
	ok(commands.length >= 3 && commands.every((l) => l.startsWith("runuser -l ")), "§2 every README command for an account starts in that account's own home", commands.join(" | "));

	const secret = [...code.matchAll(/^.*(?:\.env|service-account-key|authorized_keys).*$/gm)].map((m) => m[0].trim()).filter((l) => !l.startsWith("#"));
	ok(secret.length === 5 && secret.every((l) => /^private_file |^local path=\/root\/\.ssh|^grep -q '\^authorizedkeysfile/.test(l)), "§2 settings and key files are only looked at, by private_file", secret.join(" | "));
	const looker = code.slice(code.indexOf("\nprivate_file() {"), code.indexOf("\n}\n", code.indexOf("\nprivate_file() {")));
	ok(/stat -c/.test(looker) && !/\b(cat|head|grep|sed|source|read)\b/.test(looker), "§2 private_file never opens the file");
	ok(!/\b(reboot|shutdown|poweroff)\s/.test(code.replace(/reboot-required/g, "")), "§2 nothing restarts the server");
}

// Runs one part of setup.sh by itself, with made-up answers from the system around it.
function part(from, to, before, after = "") {
	const code = read(SETUP), start = code.indexOf(from);
	if (start < 0) return { code: "not in setup.sh", out: "" };
	const text = code.slice(start, code.indexOf(to, start) + to.length);
	return (env, edit = (t) => t) => sh("bash", ["-c", `set -euo pipefail\nshopt -s nullglob\nfail() { echo "FAILED: $1"; exit 1; }\nforeign() { echo "$1"; }\nPRODUCTION_ACCOUNT=${PRD} STAGING_ACCOUNT=${STG} PRODUCTION_UID=880 STAGING_UID=881\n${before}\n${edit(text)}\n${after}`], { env: { ...process.env, ...env } });
}
function parts() {
	console.log("§2 single parts of the script, with made-up answers");
	const box = fs.mkdtempSync(path.join(os.tmpdir(), "logisx-setup-"));
	const opt = path.join(box, "opt");
	const folders = part("\tfor path in /opt/node*", "\n\tdone\n", `NODE_DIR=${opt}/node-v22.23.2-linux-x64 PM2_DIR=${opt}/pm2-7.1.4 SWAP_FILE=${box}/none`);
	const found = (ours, names) => {
		fs.rmSync(opt, { recursive: true, force: true });
		for (const n of names) fs.mkdirSync(path.join(opt, n), { recursive: true });
		return folders({ OURS: ours }, (t) => t.replaceAll("/opt/", `${opt}/`)).out.replaceAll(opt, "/opt").split("\n").filter(Boolean);
	};
	const now = ["node-v22.23.2-linux-x64", "node22", "pm2-7.1.4"];
	eq("§2 a server set up before: this Node and pm2 are ours", found("1", now), []);
	eq("§2 …and so are an older Node and an older pm2", found("1", [...now, "node-v22.0.0-linux-x64", "pm2-7.1.3"]), []);
	eq("§2 …but no other Node folder", found("1", [...now, "node-20"]), ["another Node or pm2: /opt/node-20"]);
	for (const name of ["node-v22.0.0-linux-x64", "pm2-7.1.3", "node-v22.23.2-linux-x64", "pm2-7.1.4", "node-20"]) eq(`§2 a server never set up: /opt/${name} is not ours`, found("0", [name]).length, 1);

	const numbers = part('\tfor name in "$PRODUCTION_ACCOUNT:$PRODUCTION_UID"', "\n\tdone\n",
		'id() { return 1; }\ngetent() { local key; shift; for key in "$@"; do grep -E "^$key:|:$key:" <<<"$MADE_UP" || true; done; }');
	const groups = (ours, made) => [...new Set(numbers({ OURS: ours, MADE_UP: made }).out.split("\n").filter(Boolean))];
	eq("§2 group numbers nobody has", groups("0", "users:x:100:"), []);
	eq("§2 another group with staging's number is named", groups("0", "made-up:x:881:"), ["a group: made-up, number 881"]);
	eq("§2 …and with production's, on a server set up before too", groups("1", `made-up:x:880:\n${STG}:x:881:`), ["a group: made-up, number 880"]);
	eq("§2 production's group with another number is named", groups("1", `${PRD}:x:990:\n${STG}:x:881:`), [`a group: ${PRD}, number 990`]);
	eq("§2 both groups, made by this script", groups("1", `${PRD}:x:880:\n${STG}:x:881:`), []);

	const lists = part("update_lists() {", "\n}\n", 'WORK=$BOX LOG=$BOX/log asked=0\n: >"$LOG"\nsleep() { :; }\napt-get() { asked=$((asked + 1)); echo "$asked" >"$BOX/tries"; [ "$asked" -gt "$BUSY" ] || { echo "$SAYS"; return 100; }; }', "update_lists");
	const update = (busy, says) => { const r = typeof lists === "function" ? lists({ BOX: box, BUSY: String(busy), SAYS: says }) : lists; return { ...r, tries: Number(read(path.join(box, "tries"))) }; };
	const LOCKED = "E: Unable to lock directory /var/lib/apt/lists/";
	const waited = update(3, LOCKED);
	ok(waited.code === 0 && waited.tries === 4 && (waited.out.match(/waiting/g) || []).length === 1, "§2 while another program updates the package lists, the setup waits and says so once", `exit ${waited.code}, ${waited.tries} tries: ${waited.out}`);
	const never = update(1e6, LOCKED);
	ok(never.code === 1 && never.tries === 180 && /still held after 15 minutes/.test(never.out), "§2 …for 15 minutes at most", `exit ${never.code}, ${never.tries} tries: ${never.out}`);
	const other = update(1e6, "E: The list of sources could not be read.");
	ok(other.code === 1 && other.tries === 1 && /apt-get update failed/.test(other.out), "§2 any other error stops at once", `exit ${other.code}, ${other.tries} tries: ${other.out}`);
	fs.rmSync(box, { recursive: true });
}

// ---------------------------------------------------------------------- §3
function workflow() {
	console.log("§3 the workflow");
	const text = read(WORKFLOW);
	if (!ok(!!text, "§3 it is there")) return;
	const code = text.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
	ok(!/pull_request_target|workflow_run|secrets\.|^\s*environment:|actions\/cache|id-token|write/m.test(code), "§3 no secret, environment, cache or write right, and no trigger that runs a fork's code with ours");
	ok(/^permissions:\n {2}contents: read$/m.test(code), "§3 a read-only token");
	ok(/persist-credentials: false/.test(code), "§3 the checkout doesn't keep it");
	const jobs = code.slice(code.indexOf("\njobs:\n")).match(/^ {2}[\w-]+:$/gm) || [];
	eq("§3 one job", jobs.length, 1);
	ok(code.includes(`if: ${FORK_SKIP}`), "§3 it skips a fork's pull request");
	ok(/runs-on: ubuntu-26\.04$/m.test(code), "§3 on Ubuntu 26.04");
	const pinned = (f) => [...read(f).matchAll(/uses: (\S+@\S+)/g)].map((m) => m[1]);
	const known = pinned(path.join(ROOT, ".github", "workflows", "ci.yml"));
	ok(pinned(WORKFLOW).length > 0 && pinned(WORKFLOW).every((u) => known.includes(u)), "§3 only ci.yml's pinned actions");
	ok(code.indexOf("--privileged delivered") > 0 && code.indexOf("--privileged delivered") < code.indexOf("--privileged empty"), "§3 refused as delivered first, then emptied and set up");
	for (const p of ["scripts/deploy/new-server/**", "scripts/deploy/apparmor/**", "scripts/test-new-server-setup.js", ".github/workflows/new-server-setup.yml"]) {
		eq(`§3 a change of ${p} runs it, in a pull request and on main`, code.split(`- ${p}\n`).length - 1, 2);
	}
	ok(!/new-server-setup|--privileged/.test(read(path.join(ROOT, ".github", "workflows", "ci.yml"))), "§3 production's gate (ci.yml) runs none of this");
}

// ---------------------------------------------------------------------- §4
function privilegedRefusal({ platform, uid, env, release, mode }) {
	const why = [];
	if (platform !== "linux" || env.RUNNER_ENVIRONMENT !== "github-hosted") why.push("it changes the whole machine: only a GitHub-hosted runner");
	if (uid !== 0) why.push("it needs root");
	if (!/^VERSION_ID="?26\.04"?$/m.test(release)) why.push("it needs Ubuntu 26.04");
	if (mode !== "delivered" && mode !== "empty") why.push("--privileged takes delivered or empty");
	return why.length ? why.join("; ") : null;
}
function gate() {
	console.log("§4 --privileged's own gate");
	const good = { platform: "linux", uid: 0, env: { RUNNER_ENVIRONMENT: "github-hosted" }, release: 'VERSION_ID="26.04"', mode: "empty" };
	eq("§4 a GitHub-hosted 26.04 as root: goes", privilegedRefusal(good), null);
	for (const [name, change] of [["a Mac", { platform: "darwin" }], ["a server of ours", { env: {} }], ["a self-hosted runner", { env: { RUNNER_ENVIRONMENT: "self-hosted" } }],
		["not root", { uid: 1000 }], ["another Ubuntu", { release: 'VERSION_ID="24.04"' }], ["no mode", { mode: "" }]]) {
		ok(!!privilegedRefusal({ ...good, ...change }), `§4 ${name}: refused`);
	}
	const r = sh(process.execPath, [__filename, "--privileged", "nonsense"]);
	ok(r.code === 2 && /--privileged takes/.test(r.out), "§4 the command itself refuses too, before anything runs", r.out);
}

// ------------------------------------------------- §5, §6: on the 26.04 machine
const NS = "logisx-outside";
// This machine, and a network beside it: the old server, a stranger, and the
// address port 22 is watched from. Wrong sign-ins come from an address of their own: the
// server may shut it out.
const NET = { self: "10.99.0.1", old: "10.99.0.2", stranger: "10.99.0.3", watcher: "10.99.0.4", guesser: "10.99.0.5", self6: "fd99::1", old6: "fd99::2", watcher6: "fd99::4" };
const RUN = [...ACCOUNTS, "--this-server", NET.self, "--old-server", NET.old];
const outside = (args, opts) => sh("ip", ["netns", "exec", NS, ...args], opts);
const as = (account, args, opts) => sh("runuser", ["-u", account, "--", ...args], { cwd: "/", ...opts });
const counts = (out) => ({ changed: Number((/^(?:Changed|Would change): (\d+)$/m.exec(out) || [])[1]), missing: Number((/^Still missing: (\d+)$/m.exec(out) || [])[1]) });

// Everything a run may change: names, rights, owners, times and links, plus
// accounts, units, firewall rules, swap and the loaded profile.
function snapshot() {
	const places = ["/etc", "/home", "/var/www", "/usr/local", "/var/lib/logisx-setup", "/var/spool/cron", "/root", "/swapfile"].filter((p) => fs.existsSync(p));
	const lines = sh("find", [...places, "-xdev", "(", "-path", "/home/runner", "-o", "-path", "/root/.cache", ")", "-prune", "-o", "-printf", "%p %y %m %u:%g %T@ %s %l\n"]).stdout.split("\n");
	lines.push(...sh("find", ["/opt", "-maxdepth", "1", "-printf", "%p %y %m %l\n"]).stdout.split("\n"));
	// A transient unit is a running program of the machine, not a file.
	lines.push(...sh("systemctl", ["list-unit-files", "--no-legend", "--no-pager"]).stdout.split("\n").filter((l) => !/\stransient\s/.test(l)).map((l) => `unit ${l}`));
	for (const cmd of ["iptables", "ip6tables"]) lines.push(...sh(cmd, ["-S"]).stdout.split("\n").map((l) => `${cmd} ${l}`));
	lines.push(...sh("swapon", ["--show=NAME,SIZE", "--noheadings"]).stdout.split("\n").map((l) => `swap ${l}`));
	lines.push(...sh("timedatectl", ["show", "-p", "Timezone"]).stdout.split("\n"));
	// A folder's time moves with unrelated files; its contents are listed anyway.
	return new Set(lines.filter(Boolean).map((l) => l.replace(/^(\S+ d \S+ \S+) \S+ \S+ $/, "$1")));
}
function unchanged(label, before, after) {
	const diff = [...[...after].filter((l) => !before.has(l)).map((l) => `+ ${l}`), ...[...before].filter((l) => !after.has(l)).map((l) => `- ${l}`)];
	ok(diff.length === 0, label, `${diff.length} differences:\n${diff.slice(0, 20).join("\n")}`);
}

function network() {
	const ip = (...a) => { const r = sh("ip", a); if (r.code !== 0) throw new Error(`ip ${a.join(" ")}: ${r.out}`); };
	ip("netns", "add", NS);
	ip("link", "add", "logisx0", "type", "veth", "peer", "name", "logisx1", "netns", NS);
	ip("addr", "add", `${NET.self}/24`, "dev", "logisx0");
	ip("-6", "addr", "add", `${NET.self6}/64`, "dev", "logisx0", "nodad");
	ip("link", "set", "logisx0", "up");
	for (const a of [NET.old, NET.stranger, NET.watcher, NET.guesser]) ip("-n", NS, "addr", "add", `${a}/24`, "dev", "logisx1");
	for (const a of [NET.old6, NET.watcher6]) ip("-n", NS, "-6", "addr", "add", `${a}/64`, "dev", "logisx1", "nodad");
	ip("-n", NS, "link", "set", "logisx1", "up");
	ip("-n", NS, "link", "set", "lo", "up");
}

// Opens a connection to port 22 again and again, over IPv4 and IPv6, until told to stop.
function watchPort22() {
	const js = `
		const net = require("net"); let tries = 0, failed = [], stop = false;
		const once = (host, from) => new Promise((done) => {
			const s = net.connect({ host, port: 22, localAddress: from });
			const end = (e) => { tries++; if (e) failed.push(new Date().toISOString() + " " + host + " " + e); s.destroy(); done(); };
			s.setTimeout(3000, () => end("timeout")); s.once("connect", () => end()); s.once("error", (e) => end(e.code));
		});
		process.on("SIGTERM", () => { stop = true; });
		(async () => { while (!stop) { await once("${NET.self}", "${NET.watcher}"); await once("${NET.self6}", "${NET.watcher6}"); await new Promise((r) => setTimeout(r, 150)); }
			console.log(JSON.stringify({ tries, failed })); })();`;
	const child = spawn("ip", ["netns", "exec", NS, process.execPath, "-e", js], { stdio: ["ignore", "pipe", "inherit"] });
	let out = "";
	child.stdout.on("data", (d) => { out += d; });
	return () => new Promise((done) => { child.on("close", () => done(JSON.parse(out || '{"tries":0,"failed":["the watcher stopped"]}'))); child.kill("SIGTERM"); });
}
const reaches = (host, port, from) => outside(["bash", "-c", `exec 3<>/dev/tcp/${host}/${port}`], { timeout: 4000, env: { ...process.env, FROM: from || "" } }).code === 0;

const refusedCleanly = (name, args, why, before = snapshot()) => {
	const r = setup([...args, "--apply"]);
	ok(r.code === 2 && why.test(r.out), `${name}: refused`, `exit ${r.code}: ${r.out.slice(-400)}`);
	unchanged(`${name}: nothing changed`, before, snapshot());
	return r;
};

function delivered() {
	console.log("§5 the machine as GitHub delivers it");
	network();
	const r = refusedCleanly("§5 a server with other programs", RUN, /this server is not empty/);
	console.log(r.out.split("\n").map((l) => `        ${l}`).join("\n"));
	ok(/a program: /.test(r.out), "§5 it names the programs it found");
}

// Plants one thing, expects the refusal, and takes it away again.
function planted(name, make, unmake, why, args = RUN) {
	make();
	try { refusedCleanly(name, args, why); } finally { unmake(); }
}

async function refusals() {
	console.log("§6 refusals on an empty server");
	const keys = "/root/.ssh/authorized_keys";
	refusedCleanly("§6 another server than the one named", [...ACCOUNTS, "--this-server", "198.51.100.7", "--old-server", NET.old], /not the server named in --this-server/);
	refusedCleanly("§6 the old server", [...ACCOUNTS, "--this-server", NET.self, "--old-server", NET.self6], /the server named in --old-server/);
	refusedCleanly("§6 no old server on a server never set up", [...ACCOUNTS, "--this-server", NET.self, "--old-server", "none"], /only for a server this script has set up before/);

	const fake = "/root/other-release";
	fs.writeFileSync(fake, 'ID=ubuntu\nVERSION_ID="25.10"\nPRETTY_NAME="Ubuntu 25.10"\n');
	const wrong = sh("unshare", ["-m", "bash", "-c", 'mount --bind "$1" "$(readlink -f /etc/os-release)" && shift && exec bash "$@"', "-", fake, SETUP, ...RUN, "--apply"]);
	ok(wrong.code === 2 && /this needs Ubuntu 26\.04, and this is Ubuntu 25\.10/.test(wrong.out), "§6 another Ubuntu version: refused", wrong.out);
	fs.rmSync(fake);

	planted("§6 a server with another site's folder", () => fs.mkdirSync("/var/www/other-site", { recursive: true }), () => fs.rmSync("/var/www/other-site", { recursive: true }), /a folder or file of a site: \/var\/www\/other-site/);
	planted("§6 a server with another site in nginx", () => { fs.mkdirSync("/etc/nginx/sites-enabled", { recursive: true }); fs.writeFileSync("/etc/nginx/sites-enabled/shop.example", "# made up\n"); },
		() => fs.rmSync("/etc/nginx", { recursive: true }), /a site or setting of nginx: shop\.example/);
	planted("§6 a server where LogisX already runs, set up by someone else", () => fs.mkdirSync(PRD_DIR, { recursive: true }), () => fs.rmSync(PRD_DIR, { recursive: true }), /a folder or file of a site: \/var\/www\/logistics-app/);
	planted("§6 a server with someone's scheduled jobs", () => fs.writeFileSync("/etc/cron.d/someone", "# made up\n"), () => fs.rmSync("/etc/cron.d/someone"), /scheduled jobs: \/etc\/cron\.d\/someone/);
	planted("§6 a server with pm2 of root", () => fs.mkdirSync("/root/.pm2"), () => fs.rmSync("/root/.pm2", { recursive: true }), /pm2 of root/);

	for (const folder of OLDER) planted(`§6 a server with ${folder}, not from this script`, () => fs.mkdirSync(folder), () => fs.rmdirSync(folder), new RegExp(`not made by this script: ${folder}`));
	for (const number of ["880", "881"]) planted(`§6 a server where another group has number ${number}`, () => sh("groupadd", ["--gid", number, "made-up"]), () => sh("groupdel", ["made-up"]), new RegExp(`a group: made-up, number ${number}`));
	planted("§6 a server where ssh has served no sign-in yet", () => fs.renameSync("/run/sshd", "/run/sshd.aside"), () => fs.renameSync("/run/sshd.aside", "/run/sshd"), /sign in by ssh once, then run this again/);

	const holder = spawn(process.execPath, ["-e", 'require("net").createServer().listen(443, "127.0.0.1")'], { stdio: "ignore" });
	await sleep(1500);
	planted("§6 a server where another program holds port 443, even only for itself", () => {}, () => holder.kill(), /a program that answers on 443: node/);

	const good = fs.readFileSync(keys);
	planted("§6 no sign-in key", () => fs.rmSync(keys), () => fs.writeFileSync(keys, good, { mode: 0o600 }), /root has no sign-in key/);
	planted("§6 a sign-in file without a valid key", () => fs.writeFileSync(keys, "ssh-ed25519 notakey made-up\n"), () => fs.writeFileSync(keys, good), /root has no valid sign-in key/);
	planted("§6 a key that only runs a fixed command", () => fs.writeFileSync(keys, `command="echo no" ${good}`), () => fs.writeFileSync(keys, good), /root has no valid sign-in key/);
	planted("§6 a sign-in file ssh would ignore", () => fs.chmodSync(keys, 0o666), () => fs.chmodSync(keys, 0o600), /ssh would ignore root's sign-in key/);
}

// What an earlier version of the script would have installed.
const OLDER = ["/opt/node-v22.0.0-linux-x64", "/opt/pm2-7.1.3"];
const KEY = "/root/made-up-key";
const PLANTED = { password: `planted-password-${crypto.randomBytes(8).toString("hex")}`, key: `planted-key-${crypto.randomBytes(8).toString("hex")}` };
const ssh = (who, command, opts = []) => outside(["ssh", "-i", KEY, "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR", "-o", "BatchMode=yes", "-b", NET.old, ...opts, `${who}@${NET.self}`, command]);
const get = (site, url, { from = NET.old, headers = [], scheme = "https" } = {}) =>
	outside(["curl", "-sk", "-m", "20", "--interface", from, "--resolve", `${site}:80:${NET.self}`, "--resolve", `${site}:443:${NET.self}`, "-w", "\n%{http_code}", ...headers.flatMap((h) => ["-H", h]), `${scheme}://${site}${url}`]);

// Answers every request with what reached it, and accepts a WebSocket.
const APP = `require("http").createServer((q, s) => { let n = 0; q.on("data", (d) => { n += d.length; }); q.on("end", () => s.end(JSON.stringify({ headers: q.headers, bytes: n, uid: process.getuid() }))); })
.on("upgrade", (q, s) => s.end("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n\\r\\n")).listen(process.env.PORT || 3000);\n`;

async function empty() {
	await refusals();

	console.log("§6 the run");
	firewallIPv6("no");
	const fresh = snapshot();
	const dry = setup(RUN);
	ok(dry.code === 0 && counts(dry.out).changed > 40, "§6 a dry run lists the changes", `exit ${dry.code}: ${dry.out.slice(-600)}`);
	unchanged("§6 …and makes none", fresh, snapshot());

	const stop = watchPort22();
	// A new server is often busy with its own updates.
	spawn("python3", ["-c", 'import fcntl, time; f = open("/var/lib/apt/lists/lock", "w"); fcntl.lockf(f, fcntl.LOCK_EX); time.sleep(20)'], { stdio: "inherit" });
	await sleep(1500);
	const first = setup([...RUN, "--apply"]);
	console.log(first.out.split("\n").map((l) => `        ${l}`).join("\n"));
	if (!ok(first.code === 0, "§6 the full run ends well", `exit ${first.code}`)) {
		console.log(sh("ss", ["-Hltnp"]).out);
		console.log(read("/var/log/logisx-setup.log").split("\n").slice(-80).join("\n"));
		await stop();
		return;
	}
	const again = (label, args = RUN) => {
		const before = snapshot();
		const r = setup([...args, "--apply"]);
		ok(r.code === 0 && counts(r.out).changed === 0, `${label}: 0 changes`, `exit ${r.code}:\n${r.out.split("\n").filter((l) => /^ {2}change|FAILED/.test(l)).join("\n")}`);
		unchanged(`${label}: nothing on the server changed`, before, snapshot());
		return r;
	};
	ok(/waiting .*package lists/.test(first.out), "§6 it waited for another program that held the package lists");
	const second = again("§6 the second run");
	const watched = await stop();
	ok(watched.tries > 50 && watched.failed.length === 0, `§6 port 22 answered all ${watched.tries} times, over IPv4 and IPv6, through both runs`, watched.failed.slice(0, 5).join(", "));
	ok(/production's code: not there/.test(second.out) && /staging's settings file: not there/.test(second.out) && /logisx-stg's sign-in keys, for deploys: not there/.test(second.out) && /staging-app\.logisx\.com's certificate/.test(second.out),
		"§6 it lists the code, settings, deploy keys and certificates as still missing");

	for (const folder of OLDER) fs.mkdirSync(folder);
	again("§6 a run beside an older Node and an older pm2");
	ok(OLDER.every((folder) => fs.existsSync(folder)), "§6 …leaves both where they are");
	for (const folder of OLDER) fs.rmdirSync(folder);

	signIn(again);
	walls();
	await sites(again);
	await apps(again);
	dailyCheck();

	console.log("§6 secrets");
	const everything = PRINTED + read("/var/log/logisx-setup.log");
	ok(everything.length > 5000 && !everything.includes(PLANTED.password) && !everything.includes(PLANTED.key), "§6 no planted password or key in anything printed or logged");
	eq("§6 the log is for root only", fs.statSync("/var/log/logisx-setup.log").mode & 0o777, 0o600);
}

const firewallIPv6 = (value) => { if (sh("sed", ["-i", `s/^IPV6=.*/IPV6=${value}/`, "/etc/default/ufw"]).code !== 0) throw new Error("no /etc/default/ufw"); };

function signIn(again) {
	console.log("§6 sign-in and firewall");
	const pub = read(`${KEY}.pub`);
	for (const a of [PRD, STG]) {
		fs.writeFileSync(`/home/${a}/.ssh/authorized_keys`, `${pub.trim()} ${PLANTED.key}\n`, { mode: 0o600 });
		sh("chown", [`${a}:${a}`, `/home/${a}/.ssh/authorized_keys`]);
	}
	for (const a of ["root", PRD, STG]) {
		const r = ssh(a, "id -un");
		ok(r.code === 0 && r.stdout.trim() === a, `§6 ${a} signs in with a key`, r.out);
		const p = ssh(a, "true", ["-b", NET.guesser, "-o", "PubkeyAuthentication=no", "-o", "PreferredAuthentications=password,keyboard-interactive"]);
		ok(p.code !== 0 && /Permission denied \(publickey\)/.test(p.out), `§6 ${a} is offered no password sign-in`, p.out);
	}
	const bare = ssh(STG, "command -v node npm && node --version");
	ok(bare.code === 0 && bare.out.includes("v22."), "§6 a deploy's ssh session finds node and npm by their bare names", bare.out);

	const listen = () => {
		const all = [3000, 3003, 8080].map((port) => spawn(process.execPath, ["-e", `require("net").createServer((s) => s.end()).listen(${port}, "::")`], { stdio: "ignore" }));
		sh("sleep", ["2"]);
		return () => { for (const l of all) l.kill(); sh("sleep", ["1"]); };
	};
	let silence = listen();
	for (const host of [NET.self, NET.self6]) {
		for (const port of [22, 80, 443]) ok(reaches(host, port), `§6 from outside, ${port} answers on ${host}`);
		for (const port of [3000, 3003, 8080]) ok(!reaches(host, port), `§6 from outside, ${port} is closed on ${host}, though something listens`);
	}
	// The setup refuses a server where unknown programs answer.
	silence();
	// A firewall that is on, without IPv6, and with a port open for IPv4 only.
	sh("ufw", ["delete", "allow", "443/tcp"]);
	firewallIPv6("no");
	sh("ufw", ["reload"]);
	sh("ufw", ["allow", "443/tcp"]);
	ok(reaches(NET.self, 443) && !reaches(NET.self6, 443), "§6 with IPv6 off in the firewall, 443 answers on IPv4 only");
	const repaired = setup([...RUN, "--apply"]);
	ok(repaired.code === 0 && counts(repaired.out).changed === 4, "§6 a run switches IPv6 on and opens the three ports again", repaired.out.slice(-800));
	again("§6 the run after that");
	silence = listen();
	eq("§6 …and from outside those three answer on IPv6 too, and no other", [22, 80, 443, 3000, 3003, 8080].filter((port) => reaches(NET.self6, port)), [22, 80, 443]);
	silence();
	// Spaced out: ssh itself turns an address away for a while after several quick ones.
	const banned = () => sh("fail2ban-client", ["status", "sshd"]).out;
	for (let i = 0; i < 12 && !banned().includes(NET.guesser); i++) {
		ssh("made-up", "true", ["-b", NET.guesser]);
		sh("sleep", ["6"]);
	}
	ok(/Banned IP list:\s+10\.99\.0\.5$/m.test(banned()), "§6 fail2ban shuts out an address that keeps guessing names", banned());
	ok(ssh("made-up", "true", ["-b", NET.guesser, "-o", "ConnectTimeout=5"]).code === 255 && ssh("root", "true").code === 0, "§6 …and nobody else");
	const apt = sh("apt-config", ["dump"]).stdout;
	ok(/Unattended-Upgrade::Automatic-Reboot "false";/.test(apt) && /APT::Periodic::Unattended-Upgrade "1";/.test(apt), "§6 security updates by themselves, no restart by itself");
}

function walls() {
	console.log("§6 the accounts");
	const secrets = { [PRD]: `${PRD_DIR}/.env`, [STG]: `${STG_DIR}/.env` };
	for (const a of [PRD, STG]) {
		const file = secrets[a], other = a === PRD ? STG : PRD;
		// World-readable on purpose: the folder around it has to hold.
		fs.writeFileSync(file, `MADE_UP=${PLANTED.password}\n`, { mode: 0o644 });
		fs.chmodSync(file, 0o644);
		sh("chown", [`${a}:${a}`, file]);
		ok(as(a, ["cat", file]).code === 0, `§6 ${a} reads its own file`);
		for (const who of [other, "www-data", "nobody"]) {
			ok(as(who, ["cat", file]).code !== 0, `§6 ${who} can't read ${a}'s file`);
			ok(as(who, ["ls", `/home/${a}`]).code !== 0, `§6 ${who} can't look into ${a}'s home`);
		}
		eq(`§6 ${a} is in its own group only`, as(a, ["id", "-Gn"]).stdout.trim(), a);
		ok(as(a, ["sudo", "-n", "true"]).code !== 0, `§6 ${a} can't become root`);
		ok(/^\S+ L /.test(sh("passwd", ["-S", a]).stdout), `§6 ${a} has no password`);
		eq(`§6 ${a} has a normal login shell`, sh("getent", ["passwd", a]).stdout.trim().split(":")[6], "/bin/bash");
	}
	const loose = setup(RUN);
	ok(/production's settings file: others may reach it, its rights are 644/.test(loose.out), "§6 a settings file others may read is reported");
	for (const f of Object.values(secrets)) fs.chmodSync(f, 0o600);
	ok(/in place +production's settings file/.test(setup(RUN).out), "§6 …and one only its owner can read is in place");

	for (const a of [PRD, STG]) {
		const folder = `/run/logisx-deploy-${sh("id", ["-u", a]).stdout.trim()}`;
		fs.rmSync(folder, { recursive: true });
		sh("systemd-tmpfiles", ["--create", "--boot", "/etc/tmpfiles.d/logisx-deploy.conf"]);
		const s = sh("stat", ["-c", "%F %a %U", folder]).stdout.trim();
		eq(`§6 ${a}'s deploy lock folder comes back at a start`, s, `directory 700 ${a}`);
	}
	eq("§6 4 GB of swap in use", sh("swapon", ["--show=NAME,SIZE", "--noheadings", "--bytes"]).stdout.trim().split(/\s+/), ["/swapfile", String(4 * 1024 ** 3 - 4096)]);
}

async function sites(again) {
	console.log("§6 nginx");
	for (const [site] of SITES) {
		const before = get(site, "/", { scheme: "http" });
		ok(/503$/.test(before.stdout.trim()), `§6 ${site} without a certificate serves nothing yet`, before.out);
	}
	fs.mkdirSync("/var/www/letsencrypt/.well-known/acme-challenge", { recursive: true });
	fs.writeFileSync("/var/www/letsencrypt/.well-known/acme-challenge/made-up", "answer");
	const challenge = get("staging-app.logisx.com", "/.well-known/acme-challenge/made-up", { scheme: "http" });
	ok(/^answer\n200$/.test(challenge.stdout.trim()), "§6 …but answers the certificate check", challenge.out);
	fs.rmSync("/var/www/letsencrypt/.well-known", { recursive: true });

	for (const [site] of SITES) certificate(site, 90);
	const r = setup([...RUN, "--apply"]);
	ok(r.code === 0 && counts(r.out).changed === SITES.length, "§6 with the certificates there, a run adds HTTPS to the three sites and nothing else", r.out.slice(-800));
	again("§6 the run after that");

	const apps = [[PRD, PRD_DIR, 3000], [STG, STG_DIR, 3003]].map(([a, dir, port]) => {
		const file = `/home/${a}/made-up-app.js`;
		fs.writeFileSync(file, APP);
		return spawn("runuser", ["-u", a, "--", "env", `PORT=${port}`, "/opt/node22/bin/node", file], { stdio: "ignore", cwd: "/" });
	});
	await sleep(2500);
	for (const [site, port] of SITES) {
		const secure = get(site, "/api/health");
		const seen = (() => { try { return JSON.parse(secure.stdout.trim().split("\n")[0]); } catch { return {}; } })();
		eq(`§6 ${site} reaches the app on ${port}, as its own account`, seen.uid, port === 3000 ? 880 : 881);
		ok(/301$/.test(get(site, "/", { scheme: "http" }).stdout.trim()), `§6 ${site} sends plain http to https`);
	}
	const site = SITES[0][0];
	const visitor = (from, headers) => { try { return JSON.parse(get(site, "/", { from, headers }).stdout.trim().split("\n")[0]).headers; } catch { return {}; } };
	const claimed = "203.0.113.9";
	const passed = visitor(NET.old, [`X-Real-IP: ${claimed}`, `X-Forwarded-For: ${claimed}`]);
	eq("§6 a visitor passed on by the old server keeps the real address", [passed["x-real-ip"], String(passed["x-forwarded-for"]).split(", ").pop()], [claimed, claimed]);
	const liar = visitor(NET.stranger, [`X-Real-IP: ${claimed}`, `X-Forwarded-For: ${claimed}`]);
	eq("§6 anyone else who claims an address is seen with their own", [liar["x-real-ip"], String(liar["x-forwarded-for"]).split(", ").pop()], [NET.stranger, NET.stranger]);
	const upgrade = get(site, "/socket.io/", { headers: ["Connection: Upgrade", "Upgrade: websocket"] });
	ok(/101$/.test(upgrade.stdout.trim()), "§6 live updates get through", upgrade.out);

	const post = (bytes, url) => outside(["bash", "-c", `head -c ${bytes} /dev/zero | curl -sk -m 60 --interface ${NET.old} --resolve ${site}:443:${NET.self} -H 'Expect:' --data-binary @- -o /dev/null -w '%{http_code}' https://${site}${url}`]).stdout.trim();
	for (const url of ["/api/documents/1", "/api/expenses"]) {
		eq(`§6 a 49 MB upload to ${url} goes through`, post(49 * 1024 * 1024, url), "200");
		eq(`§6 a 51 MB upload to ${url} does not`, post(51 * 1024 * 1024, url), "413");
	}
	const timing = read(`/var/log/nginx/${site}.timing.log`);
	ok(/ rt=\S+ urt=\S+ ust=200 rl=\d+ host=/.test(timing) && timing.includes(`${claimed} - `), "§6 the timing log has its fields, and the visitor's real address");
	const unknown = outside(["curl", "-s", "-m", "10", "--resolve", `shop.example:80:${NET.self}`, "http://shop.example/"]);
	eq("§6 an unknown name gets no answer", unknown.code, 52);
	ok(outside(["curl", "-sk", "-m", "10", "--resolve", `shop.example:443:${NET.self}`, "https://shop.example/"]).code === 35, "§6 …nor over https");
	for (const a of apps) a.kill();
	for (const a of [PRD, STG]) fs.rmSync(`/home/${a}/made-up-app.js`);

	const broken = "/etc/nginx/conf.d/logisx-broken.conf";
	fs.writeFileSync(broken, "made_up_nonsense;\n");
	const args = [...RUN];
	args[args.indexOf(NET.old)] = NET.stranger;
	const before = snapshot();
	const refused = setup([...args, "--apply"]);
	const after = snapshot();
	ok(refused.code === 1 && /nginx refused its new settings; they are back as they were/.test(refused.out), "§6 settings nginx refuses are put back", refused.out.slice(-400));
	const moved = [...after].filter((l) => l.startsWith("/etc/nginx") && !before.has(l));
	eq("§6 …exactly as they were", moved, []);
	// nginx -t passes when another program holds a port; only the reload fails, and quietly.
	const holder = spawn(process.execPath, ["-e", 'require("net").createServer().listen(9443, "127.0.0.1")'], { stdio: "ignore" });
	await sleep(1500);
	fs.writeFileSync(broken, "server { listen 127.0.0.1:9443; }\n");
	const ignored = setup([...args, "--apply"]);
	ok(ignored.code === 1 && /nginx refused its new settings; they are back as they were/.test(ignored.out), "§6 settings the running nginx ignores are put back too", ignored.out.slice(-400));
	ok(/Address already in use/.test(read("/var/log/logisx-setup.log").slice(-3000)), "§6 …and the log says why");
	holder.kill();
	fs.rmSync(broken);
	setup([...RUN, "--apply"]);
	again("§6 the run after the repair");

	args[args.indexOf(NET.stranger)] = "none";
	const over = setup([...args, "--apply"]);
	ok(over.code === 0 && counts(over.out).changed === 1 && !fs.existsSync("/etc/nginx/conf.d/logisx-visitor-address.conf"), "§6 once the move is over, no server is believed any more", over.out.slice(-600));
	ok(setup([...RUN, "--apply"]).code === 0, "§6 …and it can be given back");
}

// A certificate of our own making, with this many days left of 90.
function certificate(site, left) {
	const dir = `/etc/letsencrypt/live/${site}`;
	fs.mkdirSync(dir, { recursive: true });
	const day = (n) => `${new Date(Date.now() + n * 86400e3).toISOString().replace(/[-:T]/g, "").slice(0, 14)}Z`;
	const r = sh("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-subj", `/CN=${site}`, "-addext", `subjectAltName=DNS:${site}`,
		"-not_before", day(left - 90), "-not_after", day(left), "-keyout", `${dir}/privkey.pem`, "-out", `${dir}/fullchain.pem`]);
	if (r.code !== 0) throw new Error(r.out);
}

// The README's own block, for production and this commit: what people will paste is what runs here.
const NAMED_COMMIT = "## Bring the code here to a named commit, before the first start";
function namedCommitBlock(commit) {
	const section = read(path.join(FOLDER, "README.md")).split(`${NAMED_COMMIT}\n`)[1] || "";
	const block = (/```bash\n([\s\S]*?)\n```/.exec(section.split("\n## ")[0]) || [])[1] || "";
	return block.replaceAll("<commit>", commit).replaceAll(STG_DIR, PRD_DIR).replaceAll(STG, PRD);
}

const cloneCommand = (account, dir) => ((/^runuser .*git clone .*$/m.exec(read(path.join(FOLDER, "README.md"))) || [])[0] || "false").replaceAll(STG_DIR, dir).replaceAll(STG, account);

// Staging's memory group: its app, its pm2 and its ssh sessions.
const STG_GROUP = "/sys/fs/cgroup/user.slice/user-881.slice";
const STG_LIMITS = { "memory.high": String(3 * 1024 ** 3), "memory.max": String(3584 * 1024 ** 2), "memory.swap.max": String(1024 ** 3) };
const stagingLimits = () => Object.fromEntries(Object.keys(STG_LIMITS).map((name) => [name, read(`${STG_GROUP}/${name}`).trim()]));
const limitStaging = (high, max, swap) => sh("systemctl", ["set-property", "--runtime", "user-881.slice", `MemoryHigh=${high}`, `MemoryMax=${max}`, `MemorySwapMax=${swap}`]);
const stagingBuild = () => ssh(STG, `cd ${STG_DIR} && rm -rf client/dist && npm ci --no-audit --no-fund --loglevel=error && npm run build:client >/dev/null && ls client/dist/index.html`);

function measuredBuild(label) {
	const events = () => Object.fromEntries(read(`${STG_GROUP}/memory.events`).trim().split("\n").map((l) => l.split(" ")).map(([name, n]) => [name, Number(n)]));
	// Each build reads its files from disk again: what an earlier one left in memory would favour the later one.
	sh("bash", ["-c", "sync; echo 3 >/proc/sys/vm/drop_caches"]);
	// A reset counts only for the handle that wrote it.
	const peak = fs.openSync(`${STG_GROUP}/memory.peak`, "r+");
	fs.writeSync(peak, "reset\n");
	const before = events(), start = Date.now();
	const build = stagingBuild();
	const seconds = (Date.now() - start) / 1000, after = events(), bytes = Buffer.alloc(64);
	const size = fs.readSync(peak, bytes, 0, 64, 0);
	fs.closeSync(peak);
	const count = Object.fromEntries(["high", "max", "oom_kill"].map((name) => [name, after[name] - before[name]]));
	console.log(`        ${label}: ${seconds.toFixed(1)} s, peak ${Math.round(Number(bytes.toString("utf8", 0, size)) / 1024 ** 2)} MB, high ${count.high}, max ${count.max}, oom_kill ${count.oom_kill}`);
	return { code: build.code, out: build.out, ...count };
}

// The same build with staging's limit and without it, in turns.
function compareBuilds() {
	const limited = [], free = [];
	try {
		for (let i = 0; i < 2; i++) {
			limited.push(measuredBuild("with the limit   "));
			limitStaging("infinity", "infinity", "infinity");
			eq("§6 staging's limit is off for a comparison", Object.values(stagingLimits()), ["max", "max", "max"]);
			free.push(measuredBuild("without the limit"));
			limitStaging("3G", "3584M", "1G");
		}
	} finally {
		limitStaging("3G", "3584M", "1G");
		fs.rmSync("/run/systemd/system.control/user-881.slice.d", { recursive: true, force: true });
		sh("systemctl", ["daemon-reload"]);
	}
	ok([...limited, ...free].every((b) => b.code === 0), "§6 every one of those builds ends well", [...limited, ...free].map((b) => b.out.slice(-400)).join("\n"));
	eq("§6 with the limit, no build reaches the hard limit or loses a process", limited.map((b) => [b.max, b.oom_kill]), [[0, 0], [0, 0]]);
	eq("§6 staging's limit is back", stagingLimits(), STG_LIMITS);
	eq("§6 …from the setup's own file", sh("systemctl", ["show", "-p", "MemoryHigh", "-p", "MemoryMax", "-p", "MemorySwapMax", "--value", "user-881.slice"]).stdout.split("\n").filter(Boolean).sort(), Object.values(STG_LIMITS).sort());
}

async function apps(again) {
	console.log("§6 LogisX itself");
	// The first copy of the code, as the README describes it. Main has one commit more than this checkout.
	sh("git", ["config", "--system", "--add", "safe.directory", "*"]);
	const origin = "/srv/made-up-origin.git";
	sh("git", ["clone", "-q", "--bare", "--no-hardlinks", ROOT, origin]);
	const git = (...args) => sh("git", ["-C", origin, "-c", "user.name=made-up", "-c", "user.email=made-up@example.com", ...args]);
	const named = git("rev-parse", "HEAD").stdout.trim();
	const later = git("commit-tree", `${named}^{tree}`, "-p", named, "-m", "made up").stdout.trim();
	git("update-ref", "refs/heads/main", later);
	git("symbolic-ref", "HEAD", "refs/heads/main");
	for (const [a, dir] of [[STG, STG_DIR], [PRD, PRD_DIR]]) {
		fs.rmSync(`${dir}/.env`);
		const clone = sh("bash", ["-c", cloneCommand(a, dir).replace("https://github.com/akosiArvin081596/logistics-app.git", origin)], { cwd: "/root" });
		ok(clone.code === 0 && fs.existsSync(`${dir}/.git`), `§6 the README's command, run from root's folder, puts the code into ${a}'s empty folder`, clone.out);
	}
	const prd = (...args) => as(PRD, ["git", "-C", PRD_DIR, ...args]);
	const wrong = sh("bash", ["-c", namedCommitBlock("0".repeat(40))]);
	ok(wrong.code !== 0 && /STOPPED: that commit is not on main/.test(wrong.out) && prd("rev-parse", "HEAD").stdout.trim() === later, "§6 a commit that isn't on main is refused, and the code stays", wrong.out.slice(-600));
	const brought = sh("bash", ["-c", namedCommitBlock(named)]);
	ok(brought.code === 0 && brought.stdout.trim().endsWith(`client/dist/index.html\nready at ${named}`), "§6 the README's block brings production's code to the named commit and builds it", `exit ${brought.code}: ${brought.out.slice(-1500)}`);
	eq("§6 …with no tracked file changed, on the branch a deploy moves", [prd("status", "--porcelain", "--untracked-files=no").stdout, prd("symbolic-ref", "--short", "HEAD").stdout.trim()], ["", "main"]);
	ok(prd("merge-base", "--is-ancestor", "main", later).code === 0 && prd("checkout", "main").code === 0 && prd("merge", "--ff-only", later).code === 0, "§6 …so a deploy of a later commit can move it forward");
	const build = stagingBuild();
	if (!ok(build.code === 0, "§6 logisx-stg installs and builds LogisX over ssh, inside staging's memory limit", `exit ${build.code}: ${build.out.slice(-1500)}`)) {
		console.log(ssh(STG, "true", ["-v", "-o", "LogLevel=DEBUG1"]).out.slice(-2500));
		console.log(sh("fail2ban-client", ["status", "sshd"]).out, sh("journalctl", ["-u", "ssh", "-n", "25", "--no-pager"]).out);
	}
	eq("§6 staging's limit is 3 GB, with a hard stop at 3.5 GB and 1 GB of swap", stagingLimits(), STG_LIMITS);
	compareBuilds();

	const pdf = `const p = require("${STG_DIR}/node_modules/puppeteer"); (async () => { const b = await p.launch({ headless: true }); const t = await b.newPage();
		await t.setContent("<h1>Made-up statement</h1>"); const f = await t.pdf(); await b.close(); console.log(Buffer.from(f.slice(0, 5)).toString(), f.length); })().catch((e) => { console.error(e.message); process.exit(1); });`;
	eq("§6 the kernel keeps unknown programs from making their own sandbox", read("/proc/sys/kernel/apparmor_restrict_unprivileged_userns").trim(), "1");
	// A clean environment, as pm2's unit gives: this machine's own names folders of another account.
	const printed = as(STG, ["env", "-i", `HOME=/home/${STG}`, "PATH=/opt/node22/bin:/usr/local/bin:/usr/bin:/bin", "/opt/node22/bin/node", "-e", pdf]);
	ok(printed.code === 0 && /^%PDF- \d{4,}/.test(printed.stdout), "§6 logisx-stg prints a PDF, with Chrome's own sandbox on", printed.out.slice(-800));

	console.log("§6 backups");
	const r = setup([...RUN, "--apply"]);
	ok(r.code === 0 && /nightly copy of the upload folders: on, 30 nights/.test(r.out), "§6 with the code there, a run switches the upload copies on", r.out.slice(-800));
	again("§6 the run after that");
	await processManager(again);

	console.log("§6 tonight's backup");
	const fill = `const d = new (require("better-sqlite3"))("app.db"); d.exec("CREATE TABLE made_up (n INTEGER); INSERT INTO made_up VALUES (1)"); d.close();
		for (const t of ["uploads", "storage", "evidence-archive"]) { require("fs").mkdirSync(t, { recursive: true }); require("fs").writeFileSync(t + "/made-up.txt", "made up"); }`;
	const filled = as(PRD, ["/opt/node22/bin/node", "-e", fill], { cwd: PRD_DIR });
	ok(filled.code === 0, "§6 a made-up database and made-up uploads", filled.out);
	const cron = read("/etc/cron.d/logisx-backup").split("\n").find((l) => /^0 2 \* \* \* /.test(l)) || "";
	const [, who, line] = /^0 2 \* \* \* (\S+) (.+)$/.exec(cron) || [];
	eq("§6 the nightly line runs as production's account", who, PRD);
	eq("§6 …on a clock in UTC", /^Timezone=(Etc\/)?UTC$/.test(sh("timedatectl", ["show", "-p", "Timezone"]).stdout.trim()), true);
	sh("runuser", ["-u", PRD, "--", "env", "-i", `HOME=/home/${PRD}`, "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "/bin/bash", "-c", line || "false"], { cwd: `/home/${PRD}` });
	const log = read(`${PRD_DIR}/backups/backup.log`);
	ok(/\[backup\] completed:/.test(log) && !/FAILED/.test(log), "§6 that line backs up the database and the upload folders", log.slice(-1200));
	const night = fs.existsSync(`${PRD_DIR}/backups/trees`) ? fs.readdirSync(`${PRD_DIR}/backups/trees`).filter((n) => /^\d{8}$/.test(n)) : [];
	ok(night.length === 1 && read(`${PRD_DIR}/backups/trees/${night[0]}/uploads/made-up.txt`) === "made up", "§6 the uploads are in tonight's copy");
	for (const who2 of [STG, "www-data", "nobody"]) ok(as(who2, ["ls", `${PRD_DIR}/backups`]).code !== 0, `§6 ${who2} can't look into production's backups`);
	const rotate = sh("logrotate", ["--debug", "/etc/logrotate.conf"]);
	ok(rotate.code === 0 && !/^error:/m.test(rotate.out), "§6 logrotate accepts every rule", rotate.out.split("\n").filter((l) => /error/.test(l)).join("\n"));
	ok(sh("needrestart", ["-b"]).code === 0, "§6 needrestart accepts its settings");
}

// Made-up apps under the real pm2: production through LogisX's own ecosystem.config.js.
async function processManager(again) {
	console.log("§6 pm2");
	const unit = (a) => `pm2-${a}.service`;
	const active = (a) => sh("systemctl", ["is-active", unit(a)]).stdout.trim();
	const pm2 = (a, args, cwd) => as(a, ["env", "-i", `HOME=/home/${a}`, "PATH=/usr/local/bin:/usr/bin:/bin", "pm2", ...args], { cwd });
	const list = (a) => { const r = pm2(a, ["jlist"], "/"); try { return JSON.parse(r.stdout.slice(r.stdout.indexOf("["))); } catch { return r.out; } };
	const uid = async (port) => {
		for (let i = 0; i < 20; i++) {
			const r = sh("curl", ["-s", "-m", "5", `http://127.0.0.1:${port}/`]);
			if (r.code === 0) try { return JSON.parse(r.stdout).uid; } catch { return r.stdout; }
			await sleep(1000);
		}
		return "no answer";
	};
	const journal = (a) => sh("journalctl", ["-u", unit(a), "-n", "30", "--no-pager"]).out;
	for (const a of [PRD, STG]) {
		ok(active(a) === "active", `§6 ${a}'s pm2 runs with nothing saved`, journal(a));
		eq(`§6 …and has started no app`, list(a), []);
	}
	const bare = ssh(STG, "command -v pm2 && pm2 --version");
	ok(bare.code === 0 && bare.stdout.trim().endsWith("7.1.4"), "§6 a deploy's ssh session finds pm2 by its bare name", bare.out);

	const server = `${PRD_DIR}/server.js`;
	fs.renameSync(server, `${server}.aside`);
	fs.writeFileSync(server, APP);
	const started = pm2(PRD, ["start", "ecosystem.config.js"], PRD_DIR);
	ok(started.code === 0 && pm2(PRD, ["save"], PRD_DIR).code === 0, "§6 production's own pm2 file starts there", started.out.slice(-800));
	eq("§6 …as production's account", await uid(3000), 880);
	fs.writeFileSync(`/home/${STG}/made-up-app.js`, APP);
	const signedIn = ssh(STG, "PORT=3003 pm2 start ~/made-up-app.js --name logisx-staging --interpreter /opt/node22/bin/node && pm2 save");
	ok(signedIn.code === 0, "§6 staging's starts from an ssh session", signedIn.out.slice(-800));
	// Past the 10 seconds after which the system clears away a signed-out account's session.
	await sleep(20000);
	ok(active(STG) === "active", "§6 staging's pm2 stays after that session ends", journal(STG));
	eq("§6 …and so does its app", await uid(3003), 881);
	const group = (a) => list(a).map((p) => read(`/proc/${p.pid}/cgroup`).trim());
	eq("§6 staging's app is inside staging's memory limit", group(STG), [`0::/user.slice/user-881.slice/${unit(STG)}`]);
	eq("§6 …which still holds", stagingLimits(), STG_LIMITS);
	eq("§6 production's app is outside it", group(PRD), [`0::/system.slice/${unit(PRD)}`]);

	const pids = () => [PRD, STG].map((a) => list(a).map((p) => p.pid));
	const running = pids();
	again("§6 a run while both apps are up");
	eq("§6 …restarts neither", pids(), running);

	for (const a of [PRD, STG]) ok(sh("systemctl", ["stop", unit(a)]).code === 0 && active(a) === "inactive", `§6 ${a}'s pm2 stops cleanly`, journal(a));
	ok(sh("curl", ["-s", "-m", "3", "http://127.0.0.1:3000/"]).code === 7, "§6 …and takes its app with it");
	for (const a of [PRD, STG]) sh("systemctl", ["start", unit(a)]);
	eq("§6 after a start, as after a server restart, both apps are back", [await uid(3000), await uid(3003)], [880, 881]);
	sh("kill", ["-9", read(`/home/${PRD}/.pm2/pm2.pid`).trim()]);
	await sleep(5000);
	eq("§6 when pm2 itself is killed, it comes back with its app", [await uid(3000), active(PRD)], [880, "active"]);

	const late = sh("bash", ["-c", namedCommitBlock("0".repeat(40))]);
	ok(late.code !== 0 && /STOPPED: LogisX has been started here/.test(late.out), "§6 once an app was started, the README's block for the code refuses", late.out.slice(-600));
	ok(/in place +production's saved pm2 list/.test(setup(RUN).out), "§6 a saved list is no longer missing");
	fs.renameSync(`${server}.aside`, server);
}

function dailyCheck() {
	console.log("§6 the daily check");
	const check = () => sh("/usr/local/sbin/logisx-server-check", []).out.split("\n").filter((l) => l && !/a restart is needed|the disk is/.test(l));
	const clean = check().filter((l) => !/no problems/.test(l));
	eq("§6 nothing to say on a healthy server", clean, []);
	certificate("staging-app.logisx.com", 10);
	ok(check().some((l) => /staging-app\.logisx\.com runs out in \d+ days and was not renewed/.test(l)), "§6 a certificate that wasn't renewed in time is named", check().join(" | "));
	certificate("staging-app.logisx.com", -1);
	ok(check().some((l) => /staging-app\.logisx\.com has run out/.test(l)), "§6 …and one that has run out");
	ok(sh("systemctl", ["start", "logisx-server-check.service"]).code !== 0 && sh("systemctl", ["is-failed", "logisx-server-check.service"]).code === 0, "§6 the daily run then shows as failed");
	certificate("staging-app.logisx.com", 90);
	sh("systemctl", ["stop", "fail2ban"]);
	ok(check().some((l) => /fail2ban\.service is not running/.test(l)), "§6 a stopped service is named");
	sh("systemctl", ["start", "fail2ban"]);
	for (const folder of [PRD_DIR, `/home/${STG}`, `${PRD_DIR}/backups`]) {
		const was = fs.statSync(folder).mode & 0o777;
		fs.chmodSync(folder, 0o755);
		ok(check().some((l) => l.includes(`${folder} must be a folder of`)), `§6 ${folder} open to others is named`);
		fs.chmodSync(folder, was);
	}
	eq("§6 …and closed again, nothing is left to say", check().filter((l) => !/no problems/.test(l)), []);
}

// --------------------------------------------------------------------- main
async function main() {
	const at = process.argv.indexOf("--privileged");
	if (at > 0) {
		const mode = process.argv[at + 1] || "";
		const why = privilegedRefusal({ platform: process.platform, uid: process.getuid ? process.getuid() : -1, env: process.env, release: read("/etc/os-release"), mode });
		if (why) { console.error(`refusing --privileged: ${why}`); process.exit(2); }
		if (mode === "delivered") delivered(); else await empty();
	} else {
		inputs();
		files();
		parts();
		workflow();
		gate();
		console.log(`skip: §5 and §6 (a real server set up twice) need a GitHub-hosted Ubuntu 26.04; .github/workflows/new-server-setup.yml runs them (${os.platform()} here)`);
	}
	console.log(`\n${pass} passed, ${fail} failed`);
	process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
