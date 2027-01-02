# CI/CD

Four workflows. `ci.yml` verifies, `deploy.yml` ships, `deploy-drift.yml` catches a ship that silently never happened, and `backup-freshness.yml` catches a backup that silently never happened.

| | `ci.yml` | `deploy.yml` | `deploy-drift.yml` | `backup-freshness.yml` |
|---|---|---|---|---|
| Fires on | PR into `main`, push to `main`, manual | push to `main` → **staging → production, both automatic**; manual → one chosen target | every 30 min (cron; GitHub actually fires it every 2.5–6 h), manual | 04:00 UTC daily (cron), manual |
| Runs | three jobs side by side: the unit runners in parts (every runner but the timing one, each part on its own runner, 4 at a time) · `npm ci` ×2, `node --check` over server.js, lib, scripts, client build; then `check · unit · build`, which passes only when all of them passed | box lock · lockfile reset · checkout of the **exact pushed commit** · install · build **beside the live build, swapped in** · scoped pm2 restart · smoke · record the commit as **verified**; then on staging the **staging smoke** through the public edge and the wait for **CI on main**; on production the edge + live-update handshake | compare production's last **verified** deploy to `origin/main`, then ask GitHub whether that commit **passed staging** → in-sync, alarm, heal once, or re-run (up to 3 times) a Deploy run whose staging never reached the VPS | age + size + `gzip -t` of the newest nightly `app.db` snapshot, and whether the last **scheduled** run succeeded |
| Duration | ~1.5–2 min (the three unit parts and the build side by side) | a few minutes: staging waits for CI on main | seconds (a heal: a deploy) | seconds |
| Touches production | never | **every push to `main`, once its staging job passed** (deploy, staging smoke, CI on main) | only for a deploy that never landed. Per commit: at most 3 re-runs of main's Deploy run (a count shared with `deploy-rerun.yml`), when its staging job never reached the VPS (production then follows staging as usual), then at most one heal, only once that commit has passed staging, with the same auto-rollback | never — strictly read-only |
| Self-heals | n/a | production rolls back on a failed install, build or verification; a run whose failed jobs never reached the box is re-run on new runners, up to 3 times (`deploy-rerun.yml`, below) | yes: per commit, up to 3 re-runs of the Deploy run, then possibly one heal | **no, by design** |

A fifth, `pr-checks.yml`, runs beside CI on every PR into `main` (opened, edited, pushed, reopened) and never touches the box: **PR title** (a squash merge's subject is the PR title, so it must be a conventional commit, or GitHub's own `Revert "..."` title) and **dependency review** (fails a PR that adds a runtime or development dependency version with a known high or critical vulnerability). Every action in every workflow is pinned by commit SHA; Dependabot's `github-actions` entry moves the pins, and `scripts/test-release-gate.js` §4 fails on an unpinned one.

A sixth, `e2e.yml`, runs the browser e2e harness (`scripts/e2e/ci-run.sh`) on the same triggers as `ci.yml`, on **made-up data only**: the made-up seed, the Google stand-in, servers on the runner with every outbound effect off, and passwords generated for the run. It has `permissions: contents: read`, no secret, no environment and no `pull_request_target`, uses only `ci.yml`'s two pinned actions, and never touches the box. It is its own workflow on purpose: `ci.yml`'s `verify` must need every job in that file (`test-release-gate.js` §4), and `deploy.yml`'s CI wait is sized to `ci.yml`, so a job there would hold up production's gate behind the browser run. It is not a required check. Which sections run, which can't on the seed and why, and how a section fails the job: the "CI" section of [`scripts/e2e/README.md`](../../scripts/e2e/README.md#ci). `scripts/test-e2e-ci-gate.js` pins its permissions, triggers and actions.

`deploy-rerun.yml` runs each time a Deploy run finishes, and re-runs a failed run, up to 3 times, when its runners never reached the box over ssh ([Deploy re-run](#deploy-re-run--when-the-runner-never-reached-the-box), below). It never touches the box itself.

---

## One-time setup

Nothing runs until these four secrets exist as **environment secrets in both `staging` and `production`** (not repository secrets; see 5). **Until then the deploy job fails at the SSH step** — which is the intended failure mode, not a silent no-op.

Add them at **Settings → Environments → `staging` / `production` → Environment secrets**, or with `gh secret set <NAME> --env <staging|production>`, reading the value from a file or stdin so it is never printed.

### 1. `VPS_SSH_KEY` — the deploy private key

Generate a **dedicated** key. Never reuse your personal login key: it opens a box hosting ~23 other clients' apps, and an environment secret is readable by any workflow run on `main`. A separate key can be revoked without locking you out.

```bash
# On your Mac
ssh-keygen -t ed25519 -C "github-actions-logisx-deploy" -f ~/.ssh/logisx_deploy -N ""

# Authorise it on the VPS, logging in as root with your own key (your ~/.ssh/config Host for
# the box, or root@76.13.22.110 with -o IdentityFile=<your key>)
ssh-copy-id -i ~/.ssh/logisx_deploy.pub <your root login to the VPS>

# Store the PRIVATE key in both environments — the whole file, BEGIN/END lines included
gh secret set VPS_SSH_KEY --env staging < ~/.ssh/logisx_deploy
gh secret set VPS_SSH_KEY --env production < ~/.ssh/logisx_deploy
rm ~/.ssh/logisx_deploy   # the environments hold the only copy
```

### 2. `VPS_SSH_KNOWN_HOSTS` — the pinned host key

The workflow refuses to run with this empty. It exists so the deploy never trusts whatever answers on the other end — `ssh-keyscan` at deploy time would accept a substituted host, and this step hands that host a key that can restart production.

```bash
ssh-keyscan -t ed25519 76.13.22.110 | pbcopy
```

Verify the fingerprint matches what your own client already trusts before pasting:

```bash
ssh-keygen -lf <(ssh-keyscan -t ed25519 76.13.22.110 2>/dev/null)
grep 76.13.22.110 ~/.ssh/known_hosts | ssh-keygen -lf -
```

### 3. `VPS_HOST` → `76.13.22.110`  ·  4. `VPS_USER` → `root`

Both are already in this public repo's history, so these are secrets for tidiness, not concealment. Keeping them out of the workflow file means moving the box later is a settings change, not a commit.

### 5. Environments

**Settings → Environments** → create `staging` and `production`.

**Both accept runs from `main` only** (Deployment branches and tags → Selected branches and tags → `main`). The VPS secrets live in these environments, so a workflow run from any other branch, edited workflow or not, gets none of them. Every job that reads a `VPS_` secret declares an environment: the deploys (`deploy.yml`'s staging and production jobs, the drift heal) record a deployment; the read-only jobs (the drift check, backup freshness) use `environment: { name: production, deployment: false }`, which gives them the secrets without a deployment record. `scripts/test-drift-gate.js` §7 fails a job that reads a `VPS_` secret outside an environment.

⚠️ **Neither environment has a required reviewer or a wait timer.** The gate before production is deploy.yml's staging job (below), not a person. Both environments stay, so every deploy is recorded against `staging` or `production` and shows in the repo's Environments view. History: production auto-deployed from 2026-08-25, had a required reviewer from 2026-09-25, and auto-deploys again behind the staging smoke and CI on main. While the reviewer was there, a production job waiting for approval held the production queue (#428 waited 22 h). **Adding a reviewer or a wait timer back brings that wait back**: deploy.yml's production job, a manual production dispatch and the drift heal would each pause, holding the production queue, until answered.

---

## Deploying

**Both start on every push to `main`.** Staging deploys first; production runs **only if the staging job succeeded** (`needs: staging`), and then on its own. On a push the staging job is three parts, and all three must pass:

1. **The deploy** (`.github/actions/vps-deploy`), as below. Then a check that staging now serves **this run's commit**: the action's `result` must be `deployed` (or `noop`) with `to` equal to the pushed SHA. A no-op that leaves a newer commit serving (an old run re-run) fails here, since the smoke would vouch for another build; production would no-op on it anyway.
2. **The staging smoke** (`scripts/deploy/staging-smoke.sh`, at most 2 min), read-only and signed out, through `https://staging-app.logisx.com`:
   - `/api/config/maintenance` answers 200 with the app's JSON (health, through nginx and TLS);
   - `/login` answers 200 with the SPA's `index.html`;
   - every `/assets/*.js|css` file that page names answers 200 **with its own content type** (the SPA fallback answers any unknown path with `index.html` and a 200, so a status alone would pass a missing bundle);
   - `/api/tabs` answers 401 without a session;
   - the live-update handshake answers the app's own `Origin` 200 and a foreign one 403.

   Only no answer or a 5xx is retried (3 tries, 5 s apart). Run it against any copy of the app with `bash scripts/deploy/staging-smoke.sh <base-url>`.
3. **CI on main** (`scripts/deploy/wait-for-ci.sh`, at most 20 min: CI's own 15-minute longest job chain plus room for its queues): `ci.yml`'s push run of `check · unit · build` on the same commit must conclude `success`. Branch protection does not require PRs to be up to date with `main`, so the commit a merge creates can be a combination no PR run tested. This is the first CI verdict on it, and production waits for it. Any other conclusion, or no verdict in 20 min, fails the staging job and production is not deployed.

**Why steps of the staging job, not jobs of their own.** The staging job holds staging's queue from its deploy to its last step, so no other staging deploy (another merge, a re-run, a manual dispatch) can land between the deploy and the smoke: the smoke always checks this run's deploy. A separate smoke job would queue for staging again after the deploy job released it, and staging has no public answer to "which commit is this" to tell the two apart. Second, the drift heal reads the staging *job's* verdict (below), so a commit whose smoke or CI on main failed alarms instead of healing. The cost: staging's queue stays held until CI on main answers, usually a minute or two after the deploy.

**A push deploys exactly its own commit** (`sha: github.sha`), on both jobs, so production receives the very commit its staging job verified. Several quick merges deploy one after another, in order (`queue: max`), each environment in its own queue. CI runs on every pushed commit, and neither a later merge nor a manual CI run cancels an earlier push's CI run (`ci.yml` groups non-PR runs by event and commit, and cancels only PR runs), so each Deploy run gets its own CI verdict. A run that starts after a newer main commit is already **live** on the box (below) does nothing (`DEPLOY_RESULT=noop`); it never moves backwards. To stop a push from reaching production, cancel its Deploy run while the staging job is still running; once staging has succeeded, the production job's `always()` keeps it running through a cancellation.

**Manual / rollback** — Actions → *Deploy* → *Run workflow* → pick a target and a `ref`. A manual **production** run has no staging job in front of it, so it passes its own gate first (`scripts/deploy/dispatch-gate.js`): the `ref` is resolved to a commit, and that commit must have passed the `staging` job of a push-triggered Deploy run (the same lookup the drift heal uses). Every commit `main` deployed before passed one, so a rollback to any of them works. Anything else is refused, unless the run sets **override** (`-f override=true`), which deploys it anyway and records a warning on the run. The deploy then gets exactly the commit the gate checked: `main` as `ref=main` pinned to that SHA, any other ref as the SHA itself (a pin). A manual staging run deploys without the staging smoke or the CI wait, which follow push runs only. The `ref` must be a plain branch, tag or commit name: letters, digits and `._/-`, at most 100 characters, not starting with `-`. Anything else is refused before any ssh.

From a terminal: `gh workflow run deploy.yml -f target=production -f ref=main` deploys main's tip at the moment the gate reads it, once that commit has passed staging; `-f ref=<sha>` is the pin described next; add `-f override=true` only for a commit you have decided to deploy without a staging pass.

**Rollback** — same dialog, set **ref** to the SHA you want back:

```bash
git log --oneline -10 main    # pick the last good SHA
```

The box checks that SHA out detached, rebuilds and restarts. It also writes main's tip into the drift marker, because a pin is a human decision: `deploy-drift.yml` **raises an alarm about it and does not deploy `main` over it**. Deploying `main` afterwards returns to normal — a push, or this dialog with `ref` = `main`.

---

## Things the deploy does on purpose

**Every job runs on `ubuntu-24.04`, not `ubuntu-latest`.** GitHub moves `ubuntu-latest` to Ubuntu 26 from 2026-10-19; pinned, the deploy and CI runners change only when a PR changes them, and that upgrade is planned on its own.

**It holds a box-level lock, and a second deploy of the same app fails fast.** `remote-deploy.sh`, `remote-rollback.sh` and `remote-record-verified.sh` take `flock -n` on `/run/logisx-deploy-<uid>/logisx-deploy<dir>.lock`. The lock lives in a folder only the deploying account can write: one folder per account, named by its uid, outside the repo tree, on the `/run` tmpfs (cleared at boot). The four scripts that take the lock (these three and `remote-drift-check.sh`) share one `lock-folder` block, byte-identical and pinned by the tests. Each refuses, with exit 1 and nothing changed, a lock folder that is a link, that another account owns, or that its group or others can write, and never takes the lock in another folder. A missing folder is made 0700 where its parent allows it: root can make it under `/run`; an account that can't gets it from a systemd-tmpfiles entry. The lock holds one deploy per app directory, whatever started it: `deploy.yml`, the drift heal, an auto-rollback, the step that records a verified deploy, or a human over ssh. ⚠️ It is per account, so a deploy by hand runs as the account the workflows deploy that folder as (today root); run as another account, it takes a different lock and doesn't exclude theirs. A contender exits **75** and names the holder. `ssh-retry.sh` never retries 75, only ssh's own 255. Two bounded waits (`DEPLOY_LOCK_WAIT_S`, default 20 s) are the exceptions:
- a rollback and the record step wait for any holder, since they run inside a job that already holds the Actions production slot;
- a deploy waits only when the holder's note names `remote-drift-check.sh`.

`remote-drift-check.sh` takes the same lock (the same file in the same folder) only while it reads production's refs and the drift marker, a few milliseconds, never across its `ls-remote` or HTTP probe. It reports `deploy-in-progress` instead of reading when the lock is held, and `deploy-lock-stuck` (an alarm) when the holder's note is over 30 minutes old (Deploy drift, below). The lock is a backstop: production deploys and the drift heal already share one concurrency group (below). Staging and production deploys may run at the same time; they lock different directories. ⚠️ Every `pm2` call, and every `git fetch`, `pull` and `merge`, runs with the lock descriptor closed (`9>&-`). If pm2 has to start its daemon (or git a credential-cache daemon), that daemon would otherwise inherit the descriptor and hold the lock after the deploy ended. This was demonstrated on Linux for pm2, not assumed. If a deploy ever refuses with no deploy running, `fuser -v <lockfile>` names the holder.

**It checks every git step.** The script runs without `set -e`, so each step is checked explicitly. A failed fast-forward or checkout fails the deploy with nothing built or restarted, and so does a pinned `sha` that is missing or that `main` does not contain. (A failed fetch is only a warning. Whatever step needed the missing commit then fails.)

**It resets `client/package-lock.json` before pulling.** The VPS runs npm 10.8.2, which does not know the `"libc"` field a newer npm writes onto optional platform deps, so *every* install on the box strips it and leaves the file permanently modified. `git pull --ff-only` refuses to overwrite a modified tracked file, so without the reset the first PR touching that lockfile aborts the deploy. It is pure metadata churn — npm regenerates it two steps later. **It is already modified on production right now**, so this is live, not hypothetical.

**It aborts if anything *else* is modified.** A blanket `git checkout -- .` would clear the lockfile drift and silently destroy a hand-applied hotfix with it. The deploy stops and prints what it found instead.

**It restarts one process, never `pm2 restart all`.** This VPS runs ~23 pm2 processes for other clients (LendyPH, binhs-coop, dromic, and more). A broad restart is a multi-client outage. Production restarts through `ecosystem.config.js` (`pm2 restart ecosystem.config.js --update-env`, which touches only the process the file names), staging by name; nothing runs `pm2 save`, so a changed setting reaches the live process but not `/root/.pm2/dump.pm2`.

**It proves the restart took.** A `pm2 restart` can fail, or return without restarting anything, while the old process keeps serving, and every check after it would then read the old process. So `remote-deploy.sh` and `remote-rollback.sh` share one restart block (byte-identical, pinned by the tests). pm2 must exit 0, and the process's `pm_uptime` must change across the restart. `pm_uptime` is the time pm2 last started the process, read by name from `pm2 jlist` with node, never `pm2 describe` or jq. When either fails, nothing is marked started or recorded as verified, and the deploy ends with `DEPLOY_RESULT=unproven`. The action still runs the smoke and edge checks. It never records an unproven deploy, and on production it rolls back whatever those checks said, since with the restart unproven they may have been reading the old process. That is how production recovers by itself when pm2 misbehaves. The job ends red either way; staging, which has no rollback, just ends red. A rollback whose own restart is unproven fails without polling, since a poll would read the process of the commit that just failed. Both scripts read `jlist`'s JSON line only, so a notice pm2 prints ahead of it (a daemon older than the CLI) changes nothing. They read the interpreter they build with the same way. A deploy or rollback that cannot read it refuses to build rather than guess with PATH's `node`, which on the box is the system Node 20. Both read it before their checkout, so a refusal checks out, builds and restarts nothing (the rollback has already written the drift marker by then, on purpose; a deploy that refused after its checkout used to leave HEAD on a commit it never built, with no result for the action to roll back on).

**It probes `better-sqlite3` by opening a database.** The native binding loads lazily, so a bare `require()` passes under the wrong Node. The probe opens an in-memory database; on failure it runs `npm rebuild better-sqlite3` and probes again, and a module still broken fails the deploy before any restart (below).

**It builds the client beside the live build and swaps it in.** Vite empties its output folder before it writes. Built straight into `client/dist`, every deploy left the running app with no `client/dist/index.html` for the length of the build, so every page was the 503 "being updated" page, and a build that failed left it that way with nothing to recover it. So `remote-deploy.sh` and `remote-rollback.sh` share one `client-build` block (byte-identical, pinned by the tests). It runs `client/`'s own build script, the one the root's `build:client` runs, with only Vite's `--outDir` changed, to `client/dist.next`. Only a build that exited 0 and left a whole build replaces `client/dist`: an `index.html` that names at least one `/assets` bundle file, and every file it names, none of them empty (`client_whole`). It is stamped first with the commit it was built from (`client/dist/.build-commit`; `express.static` never serves a dotfile, which the tests confirm against this repo's express), by two renames (the box's coreutils predates `mv --exchange`), so `client/dist` is missing for the moment between them, not for a build. The build it replaces is **kept**, with its stamp, in `client/dist.prev` until the next swap; the next swap takes that stamp off before it deletes the kept build, so a delete cut short never leaves part of a build stamped whole (a rollback puts a kept build back on its stamp and the whole-build check). A failed build leaves both as they were. A run cut short between the two renames leaves no `client/dist` and the whole previous build in `client/dist.prev`; the next build puts it back before anything else. `refresh-local.sh` and `refresh-staging.sh` build the same way: each reads `client_build` from `remote-deploy.sh`'s `client-build` block at the commit it checked out. Everything else that builds (CI, `npm run ci`, the replica, the e2e servers, a developer) still runs `npm run build:client` into `client/dist`. Express serves `client/dist` whether or not it existed at boot, and answers a missing file under `/assets/` with a 404, never a page.

**A failed install or build rolls production back.** HEAD moves at the checkout, before the install and the build. When the install, the native-module probe or the client build then fails, the deploy restarts nothing (the old process keeps serving, and its build is still in place), prints an error, and reports `DEPLOY_RESULT=unbuilt` with its rollback target: the code that runs, which is the live commit even when that is a started commit the record never verified (a deploy that restarts would roll back past it to the record; this one restarted nothing), and the record only when that started commit does not answer. The action runs no smoke or edge check on it (nothing new runs), records nothing, and on production runs the same auto-rollback as a failed check, handing it the deploy's result: `remote-rollback.sh` checks the rollback target out again, installs, builds and restarts it, so HEAD, `node_modules` and the running code agree again, and writes the failed commit into the drift marker. When the rollback's own install or native-module probe fails too, it restarts nothing (the old process never stopped serving, and a restart onto that install could take the API down too) and ends `ROLLBACK FAILED … MANUAL INTERVENTION REQUIRED`. The job ends red either way.

**A rollback serves its target's own client, or fails.** A rollback whose own client build fails leaves `client/dist` as it was. After a deploy whose build was swapped in and then failed its checks (or its restart was unproven), that is the failed commit's client, and the target's server would serve it while the page check passed. So the rollback compares `client/dist`'s stamp with its target: when it differs and the kept build in `client/dist.prev` is the target's, that one goes back in place; when neither is, the rollback ends `ROLLBACK FAILED`, naming the commit whose client serves, and records nothing. A build kept from before builds were stamped has no stamp, so the first such rollback after this shipped fails loudly rather than guess. Staging, which never rolls back, keeps HEAD on the new commit with the old process and build serving, and ends red. Before this, the deploy exited 1 there, the action skipped every later step, and the next restart of any kind would have started a commit that was never built.

**It smoke-checks `/api/config/maintenance`.** Unauthenticated, returns module constants only — no DB, no Sheets, no billed API call. It proves the process booted and Express is serving, and costs nothing. It polls for up to 60 s because boot runs schema migrations first. Production's public edge check also asks the live-update (Socket.IO) handshake through nginx. It must answer the app's own `Origin` 200. It must also answer a foreign `Origin` 403, unless the deploy reported that the commit now serving predates that check (`DEPLOY_HANDSHAKE_GUARD=0`, e.g. a deploy by hand of an older ref); an unknown answer asks. Otherwise the edge check fails and production rolls back. Only a request with no answer or a 5xx is retried (3 tries, 10 s apart); any other wrong answer fails at once. Each production deploy or heal leaves one `LIVE-UPDATE: … refused … Origin=https://example.invalid` line in the app's log. That line is this check.

**It records which commit it VERIFIED, not which one it checked out.** HEAD moves at checkout, before install, build and restart, so a deploy that dies after its checkout leaves HEAD on a commit that never ran while the old process keeps serving.
- **Where the record lives.** The box keeps the ref `refs/logisx/verified-deploy` inside `.git`. It never shows in the working tree or `git status`, `git clean` never sweeps it, `git update-ref` writes it atomically, and it keeps its commit alive through `git gc`. `git reflog show refs/logisx/verified-deploy` lists every verified deploy.
- **Who writes it.**
  - `remote-record-verified.sh`, which the action runs only after the restart, the smoke check and (production) the edge check all passed, and never for a no-op. It runs under the box lock, and only if HEAD is still that commit. On staging a failure here does not fail the job; on production it does.
  - `remote-rollback.sh`, once a rollback serves again. It records only when its target is not the commit that just failed verification, the deploy reported a consistent record (`DEPLOY_RECORD_STATE=ok`), and the rollback's own install and build were clean, its build whole (`index.html` and every bundle it names); otherwise it warns and records nothing.
  - Nothing else: not the deploy, and not the smoke check.
- **The live commit.** The record lags a deploy whose checks passed but whose separate record step then failed (ssh gave up, the job timed out). That commit serves while the record still names the one before. So the box also marks every commit it starts: `refs/logisx/started-deploy`. `remote-deploy.sh` writes it once pm2 has proven the restart took (above) and reports the app online, and `remote-rollback.sh` writes it after its own proven restart. The deploy's **LIVE** commit is that mark, but only while it follows the record and HEAD contains it. Otherwise LIVE is the record. LIVE never depends on whether the app answers: a started commit ran, and a check that happens to miss must not let an older deploy move `main` back over it.
- **Who reads what.**
  - The no-op check: a run is a no-op only when a LIVE commit on `main` already contains it.
  - The rollback target (`DEPLOYED_FROM`): code that ran, never a HEAD that never ran. That is LIVE while it is the record, or while the app answers before the deploy changes anything (3 tries, 2 s apart; this is the only thing that answer decides). Otherwise it is the record. It is also never the commit that run's checks judge, unless that commit is the record: not the commit a deploy restarts, and for a no-op not the started commit that runs. A heal or re-run of a started commit whose checks failed, and whose rollback never ran, therefore rolls back to the record if it fails again.
  - How far `main` may move back: to LIVE at most, and never past a started commit that HEAD contains, however HEAD holds it (a merge included).
  - The drift check reads the record itself, so an unrecorded deploy still gets its one heal.
- **Redeploys after a half-finished deploy are full deploys.** Redeploying the same commit, or an ancestor of it, now runs the whole deploy. For an ancestor, `main` moves back only across commits past the last live deploy, and only when `origin/main` contains them all. Otherwise the deploy refuses, changes nothing, and says how to deploy main's tip or pin the commit instead. Every deploy warns which commits a rollback of it would drop.
- **No record yet** (the first deploy after this shipped, or a fresh clone) fails safe. There is never a no-op, `main` never moves back, and the drift check compares HEAD as before.
- **What the action reads back.** The deploy's stdout ends with `DEPLOY_RESULT=deployed`, `noop`, `unproven` or `unbuilt`, after `DEPLOYED_FROM`, `DEPLOYED_TO`, `DEPLOY_RECORD_STATE` and `DEPLOY_HANDSHAKE_GUARD`. The action takes each value from the last whole line of its kind that has the expected shape, so nothing printed earlier stands in for it. A deploy that exits 0 without one of those four results fails the deploy step: the record and the rollback key on the result, so without the failure the job would end green with nothing knowing what the box runs.

⚠️ Deploy by hand through the workflow, not over ssh. A checkout made by hand leaves the record naming a commit HEAD no longer contains, and the drift check alarms (`verified-record-inconsistent`) until a verified deploy rewrites it.

**On smoke failure it prints the pm2 error log, labelled as possibly stale.** `pm2 logs --nostream` tails the error log whether or not anything new was written, so a days-old error prints and reads exactly like a fresh regression. Check the dates before concluding. The log prints with workflow commands switched off (`::stop-commands::` with a random token), so no line of the app's log becomes an annotation that the drift gate would read.

---

## What CI deliberately does not run

**`test-suite.js`.** It needs a live server, it **writes** (test 46 logs an expense), it defaults to **port 3000 — production on the VPS** — and with no `SPREADSHEET_ID` override `server.js` falls through to the **live Dispatch Management sheet**. Running it from CI would write to the client's real books.

A step in `ci.yml` greps the workflows and fails the build if anything ever invokes it. It stays a manual, deliberate, local-only harness — see the Tests section of the root [`README.md`](../../README.md#tests) for the fixture and sheet-override procedure.

**And one runner is skipped on CI: `scripts/test-pdf-cold-start.js`.** It deliberately induces an event-loop stall and asserts that the PDF renderer's retry caught it — which is a race by construction. Measured on an 8-core Mac it passes **6/6 idle but only 3/6 at load average ~11**, and a GitHub-hosted runner is **two shared cores**. Left in, CI would be red a third of the time for reasons unrelated to the change under review, and a pipeline nobody trusts is worse than none.

The skip is never silent: it prints at the start and end of the run and appears in the job summary. It does mean **the PDF cold-start path is not covered by a green check** — run `npm run test:unit` locally (no `UNIT_TEST_SKIP_TIMING`) before touching `lib/pdf-browser.js` or anything in the render path.

---

## Production deploys — what carries the safety

Nobody approves a production deploy or watches one finish. So these carry the safety:

1. **staging is a hard prerequisite.** On a push, `production` has `needs: staging` and runs only on `success`. Same box, same pm2, same Node — a merge is always exercised somewhere first. That success includes the staging smoke through the public edge and CI on main for the same commit (Deploying, above).
2. **Every deploy smoke-checks**, and production additionally verifies the public edge through nginx.
3. **Production auto-rolls-back.** If its smoke or edge check fails, or its install or build fails after the checkout (`DEPLOY_RESULT=unbuilt`, above), the workflow checks the box back out at the rollback target from before the deploy (above: the last commit started there that still served, else its last verified deploy, never the commit that just failed unless it is the verified deploy, and HEAD only while no record exists). It rebuilds, restarts and re-verifies it. Then it records it as verified, if it is not the commit that failed, the deploy found a consistent record, and the rollback's own build was clean. The job still goes red — a successful rollback is not a successful deploy — but production does not sit broken waiting to be noticed. Tested for real: staging was rolled to an older SHA, served 200, and rolled forward again.

**Staging deliberately does NOT auto-roll-back** (`rollback_on_failure: "false"`). It is the canary; a failure should stay put so it can be inspected. A failed install or build there leaves HEAD on the new commit with the old process and its build still serving, and the job red.

A rollback also records the commit it rejected in the drift marker, even when its target is that same commit, so no automatic path deploys that commit again. A human decides what happens next. The one marker it never replaces is one that already names main's tip (a manual pin's, or a heal's) when the rejected commit is not main's tip. Drift only ever deploys main's tip, so the rejected commit is safe either way, and replacing the marker would let drift deploy `main` over the pin.

**Deploys of the same environment never overlap, and none is ever cancelled.** Each `deploy.yml` job has its own queue, and the workflow has none (since 2026-10-03):
- `staging` queues in `deploy-staging`.
- `production` queues in `deploy-refs/heads/main`, the **one literal concurrency group** that `deploy-drift.yml`'s **heal job** also uses, both with `queue: max` and `cancel-in-progress: false`.
- `deploy-drift.yml` as a whole has its own group, `deploy-drift`. Its read-only check never waits in the production queue and never holds a deploy there; two drift runs never overlap, and a pending tick is replaced by a newer one (each reads the box afresh).

A heal therefore waits for an in-flight production deploy, and a production deploy waits for a heal. The drift **check** may start while a deploy is mid-flight. It reads production's refs and the marker only under the deploy lock, and reports `deploy-in-progress` while a deploy holds it. It holds the lock for those few milliseconds only. A deploy that meets it waits (its note names the drift check), and so does a rollback or record step, so none of them fails on it. The HTTP probe runs after the lock is released; a box behind and not answering with main checked out is read as `deploy-in-progress` while main's Deploy run still runs (the app boots for 2–16 s after its restart). The gate reads any Deploy run that is not completed as `pending`. And the heal prep re-reads the box once the heal holds the production slot, refusing if production's record, HEAD or the marker moved since the check. A Deploy re-run that a drift run asks for queues its staging job in `deploy-staging` and its production job in the production queue; the drift run holds neither and never waits for it, so nothing can deadlock. The same holds for a re-run `deploy-rerun.yml` asks for. The two jobs that ask for re-runs (drift's rerun job and `deploy-rerun.yml`'s) share a queue of their own, `deploy-rerun`, which is no deploy queue, so they never ask at the same time. The default queue keeps only one pending job and **cancels** it when another arrives, which in a deploy queue could cancel a queued deploy; `queue: max` keeps up to 100 waiting, in order. The box lock (above) catches anything that does not come through Actions. ⚠️ actionlint 1.7.12 predates `queue` (GitHub, 2026-05) and reports it as an unexpected key. Lint with `-ignore 'unexpected key "queue" for "concurrency" section'`.

### No job waits on a person

Since the staging job became the gate, nothing in these workflows waits on an approval, and every wait is bounded:
- every job has `timeout-minutes` (staging 40, production 20, drift check 15, heal 30, rerun 5, `deploy-rerun.yml` 5, CI 15, backup check 10), and the CI wait inside staging gives up after 20 min;
- a queue only ever waits behind jobs that are bounded themselves, so a queued deploy waits at most for the jobs ahead of it to run out their timeouts;
- neither environment has a required reviewer or a wait timer.

`scripts/test-release-gate.js` pins a timeout on every job of every workflow. What used to hang: a production job that asked for approval took the production queue's slot before it paused, so every later production deploy and drift run waited behind it for as long as nobody answered (#428: 22 h). If a reviewer is ever re-added to `production`, that comes back, and a stale approval must be rejected rather than left pending.

**When the staging smoke or CI on main fails**, the staging job fails and production is not deployed. The drift gate reads that job's verdict, so drift alarms (`behind-staging-failed`) rather than healing. Fix forward: the next merge runs the whole gate again. If CI on main failed for a reason unrelated to the commit, re-run that CI run, then re-run the Deploy run's failed jobs (`gh run rerun <run-id> --failed`): staging redeploys, smoke-checks and finds CI green, and production follows.

### Where the deploy logic lives

`scripts/deploy/remote-deploy.sh`, `remote-smoke.sh`, `remote-record-verified.sh`, `remote-rollback.sh` — versioned in the repo, not inline in YAML, so both jobs share one reviewable copy and cannot drift. `.github/actions/vps-deploy` is the composite step that ships them over ssh and wires the rollback. deploy.yml's two jobs **and** the drift heal all use it. Runner-side, `ssh-setup.sh` writes the key and the pinned host key, and `ssh-retry.sh` is the one copy of the transport retry, used by every connection. `staging-smoke.sh` and `wait-for-ci.sh` are the staging job's two gate steps; neither uses ssh. `remote-drift-check.sh`, `remote-drift-heal.sh` and `drift-gate.js` are the drift path, described below.

Tests: three runners run the real scripts through `bash -s` against a throwaway git sandbox (`scripts/deploy-test-sandbox.js`, which each builds for itself). Many properties, not every one, also have a mutant: a copy of the code broken on purpose, which must turn its runner red.
- `scripts/test-deploy-scripts.js`:
  - the lock, exact-SHA deploys and the marker's three writers;
  - the lock folder (§19): the four scripts that take the lock share one `lock-folder` block, byte-identical. Each refuses a folder that is a link, that another account owns, or that its group or others can write, touching nothing; a missing one is made 0700 where its parent allows it; and the default is the account's own `/run/logisx-deploy-<uid>`;
  - retry and setup, including `ssh-retry.sh`'s exact give-up line, which the gate reads back;
  - the runner trace (§20): which attempts leave the note, a trace that hangs, fails or has no `mtr`, the box's address kept out, and the last step of the five jobs. On GitHub one case runs the real `mtr`;
  - the smoke check's log tail printing with workflow commands off;
  - a static pin that no remote script exits 255 itself;
  - which scripts may write each of the box's two refs;
  - the restart proof (§15): a restart pm2 does not answer 0 for, or whose `pm_uptime` never moved, marks and records nothing and fails the deploy or the rollback. The stub `pm2 jlist` lists another tenant's process first, so only a lookup by name passes;
  - the app's page (§17): the smoke check, the rollback and the drift check share one page check, byte-identical in all three; the drift check reads a box whose every page is the 503 "being updated" page as unhealthy;
  - the client build (§18): the stub npm empties its output folder first, as Vite does. A deploy builds into `client/dist.next` while `client/dist` still serves, and swaps it in. A failed install, native-module probe or build restarts nothing, leaves `client/dist` byte-for-byte as it was, and reports `unbuilt` with the code that runs as its rollback target. Every build swapped in is stamped, the build it replaced is kept, and one a cut-short swap left is put back. The `client-build` block is byte-identical in the deploy and the rollback, its build line, run with the real npm, hands Vite exactly `--outDir dist.next`, client/'s build script is exactly `vite build`, and the stamp is never served.
- `scripts/test-deploy-record.js`, the verified-deploy record:
  - a deploy that dies after its checkout, then a redeploy of the same or an ancestor commit, is a full deploy;
  - the drift check reads that half-finished state as behind;
  - a missing record fails safe, and an inconsistent one alarms;
  - a rollback records its target only from a consistent record and a clean build, and never when the target is the commit that failed, whose drift marker it still writes; a rollback whose own build fails serves its target's build (the one in place, or the kept one, put back), and with neither ends `ROLLBACK FAILED` naming the client that serves; after an `unbuilt` deploy, a rollback whose own install fails restarts nothing.
- `scripts/test-deploy-live.js`:
  - the started mark and the LIVE commit, including a deploy whose record step failed;
  - each clause of the no-op and of the move back, including a started commit that misses the check, and one HEAD holds through a merge;
  - the rollback target is never the commit a run's checks judge: a heal of a started commit that failed and whose rollback never ran, and a no-op after a half-finished deploy;
  - the deploy's output lines;
  - the action: only its record step, after smoke and edge, records a deploy. The deploy step's `ref` and `sha` checks and its last-line parsing, and the edge check's retries and live-update probe, run against stubs. The deploy step also runs end to end against the real `remote-deploy.sh`. So does the whole action for a restart pm2 did not prove, every `if:` evaluated: the smoke and edge checks run, the record step does not, production rolls back, and the job ends red. And for a failed install or build: no check runs, nothing is recorded, production rolls back with the old build serving throughout (and, when the rollback's own install fails too, restarts nothing and fails), staging stays where it is, and both jobs end red.

`scripts/test-drift-gate.js` covers the staging gate, pins the drift workflow's permissions, the queues (the heal in production's, the check in its own, the two re-run askers in theirs) and deploy.yml's staging-before-production `if:`, and checks that every box state the drift check prints has its own entry in the gate. It also runs the rerun job's own script against a stub `gh`. §10 pins `deploy-rerun.yml` and runs its script against a stub `gh` that answers in the API's shapes through real jq. §11 runs the drift check, the heal prep and the backup check, each with the real `ssh-retry.sh` and a stub ssh, and checks that a give-up's lines reach the log.

`scripts/test-release-gate.js` runs:
- `staging-smoke.sh` against a local stub of the app (each check failing on its own fault, the retries, the deadline);
- `wait-for-ci.sh` against a stub `gh` (only `success` passes; a rate-limited 403 is retried; its jq filter through real jq, newest check run by id);
- `dispatch-gate.js` against a fake GitHub API, as a module and end to end;
- the staging job's serves check, including a no-op that leaves a newer build serving;
- `.githooks/pre-push` against stub npm, fnm and node.

It also pins:
- the serves check, the smoke and the CI wait as push-only steps of the staging job after its deploy, with no `continue-on-error` and no override of the wait's check name or poll interval;
- the dispatch gate in front of a manual production deploy;
- a timeout on every job of every workflow;
- `ci.yml`'s unfiltered push trigger, and its concurrency: the group expression is evaluated, so a manual run can never cancel a push run.

All of these are picked up by `npm run test:unit`, so CI runs them.

---

## Deploy drift — what each state does

`deploy-drift.yml` has three jobs. **check** reads the box (`remote-drift-check.sh`). It reads main's tip with `git ls-remote` (exactly `refs/heads/main`; nothing is written into the clone; `remote-unreadable`, an alarm, when origin cannot be read), then production's refs and the marker under the box's deploy lock (`flock -n` on the same file as `remote-deploy.sh`, held for milliseconds), then probes HTTP with the lock released: `/api/config/maintenance`, and `/` with the same page check as the smoke check and the rollback. Each is asked again only while it gives no answer at all (a refused connection, or no reply in 8 s for the API, 5 s for the page), 3 tries, 2 s apart, so a briefly blocked event loop does not alarm; a stall or a boot longer than that (about 30 s for the API) still reads as unhealthy. The box is healthy only when the API answers 200 and `/` is the app's page; the 503 "being updated" page (no `client/dist/index.html`), or any page without the app's mount point, is unhealthy. If a deploy, rollback or record step holds the lock, the check reads nothing and reports `deploy-in-progress`, or `deploy-lock-stuck` once the holder's note is over 30 minutes old. Production is its last **verified** deploy (`refs/logisx/verified-deploy`, above), not its HEAD, and HEAD only while no record exists yet. The gate (`drift-gate.js`, with `actions: read`, plus `checks: read` for a failed staging job's annotations) calls GitHub for two box states only:
- for `behind-healable`, whether main's exact commit passed the **`staging` job of its push-triggered Deploy run**;
- for `behind-and-unhealthy` with main's commit checked out, whether a Deploy run of that commit, of any event, is still running. If one is, the state becomes `deploy-in-progress`.

Every other state is the box's own. **heal** runs only on a green gate, in the `production` environment. It first re-reads the box and writes the marker (`remote-drift-heal.sh`, which refuses if production's verified record, HEAD or the marker moved since the check read them). Then it runs the same `vps-deploy` action as production, pinned to that exact commit, with auto-rollback. **rerun** runs only when main's staging job never reached the VPS. It asks GitHub to re-run that Deploy run's failed jobs, and holds the workflow's only write permission (`actions: write`, set on the job, which replaces the workflow's read-only set for that job). It checks nothing out and runs no action. It waits in the `deploy-rerun` queue it shares with `deploy-rerun.yml` (below), which has usually re-run such a run already, the moment it failed. The check job shreds the deploy key as soon as it has read the box, so the gate runs with no key on disk.

⚠️ **A run that is not completed is `pending`, whatever its jobs say.** The gate reads the Deploy run's own status before any job. The drift check shares no queue with a Deploy job, so a Deploy run it sees may be queued or running any of its jobs (staging, with its smoke and CI wait, or production), and a queued re-run still lists its previous attempt's jobs. It never keys on the staging job's own `run_attempt`: after a re-run of production alone, staging keeps attempt 1 in a run on attempt 2, and that pass still counts toward a heal.

| State | Meaning | Action |
|---|---|---|
| `in-sync` | production's last verified deploy = `origin/main` (HEAD = `origin/main` while no record exists yet), and it serves the app | pass |
| `in-sync-unhealthy` | as `in-sync`, but **not serving the app**: the API does not answer 200, or `/` is not the app's page (the 503 "being updated" page) | **alarm**; an incident, and nothing is behind to heal. Check the app on the box, then redeploy main by hand, which rebuilds the client. A redeploy of that very commit, or pm2 restarting a crashed process, reads as this only when its boot outlasts the API's three tries (about 30 s) |
| `behind-healable` | behind, serving the app, no marker, **and main's commit passed staging**. Also a deploy that died after its checkout: HEAD moved to main, but the verified record did not | **heal once**: a full deploy of main's commit (deploy → smoke → edge → record, or rollback on failure) |
| `behind-staging-pending` | behind, but main's Deploy run, or a queued re-run of it, has not finished yet | notice only; the deploy is on its way |
| `behind-staging-unreached` | main's staging job **never reached the VPS** (every ssh attempt exited 255, so ssh-retry.sh gave up), and its Deploy run is on attempt 1, 2 or 3 | **re-run**: that run's failed jobs, on new runners, so staging deploys and smoke-checks again and production follows only if it passes |
| `behind-staging-unreached-retried` | staging never reached the VPS, but the Deploy run is past attempt 3 (re-run 3 times, automatically or by hand) or reports no attempt number | **alarm**. 255 is not only the network: a refused deploy key, a changed host key or a dropped session end the same way. Check those, then `gh run rerun <run-id> --failed` |
| `behind-staging-failed` | main's staging job **failed** (its deploy, the serves check, the staging smoke or the CI wait), or failed with annotations that could not be read | **alarm**; production must not get it. If CI on main failed for a reason unrelated to the commit, re-run that CI run, then `gh run rerun <run-id> --failed`; fix main only when CI or the smoke is genuinely red |
| `deploy-in-progress` | the box's deploy lock was held (a deploy, rollback or record step was running, so the check read nothing), or the box is behind and not answering with main's commit checked out while main's Deploy run still runs (the app restarting) | notice only; the next tick reads the box |
| `deploy-lock-stuck` | the box's deploy lock is held, and its holder's note is over 30 minutes old | **alarm**; every deploy now fails fast. Find the holder with `fuser -v <lockfile>` |
| `remote-unreadable` | the box could not read main's tip from origin (`git ls-remote` failed or ran past 30 s) | **alarm**; drift cannot compare, and the next deploy's fetch would fail the same way. Check the box's access to GitHub. Never compared against the clone's stale `origin/main`, which could read as in-sync while main moved on |
| `behind-staging-unverified` | no push-triggered Deploy run for the commit (e.g. `[skip ci]`), still none on a re-look 20 s later; or the API lookup failed | **alarm**; no heal without a verdict |
| `behind-already-attempted` | the marker names main's commit | **alarm** |
| `behind-and-unhealthy` | behind **and** not serving the app: the API does not answer 200, or `/` is not the app's page (the 503 "being updated" page). With main checked out, only once no Deploy run of main's commit, of any event, is still running | **alarm**; an incident, not a missed deploy |
| `verified-record-inconsistent` | the verified-deploy record names a commit HEAD does not contain, or no commit: the box was moved outside the deploy scripts, a manual deploy of an older ref died after its checkout, or a verified pin off main was followed by a deploy of main that died after its checkout | **alarm**, never a heal; a verified deploy of `main` rewrites the record |

A production job that failed on **transport** after staging passed stays healable. That is the case this workflow exists for. So does a production deploy that died after its checkout with no rollback after it (its connection dropped, or the job timed out, during the install or build). HEAD then already names main's commit, but the verified record does not, so the box reads `behind-healable` and the same staging gate decides. Before the record existed, that deploy read as `in-sync` while the old code served. A production job that failed **verification**, or whose install or build failed (`unbuilt`), is not healable, because its rollback wrote the marker: drift alarms `behind-already-attempted` instead, even for a build that failed for a passing reason (a registry outage), and a human redeploys main once it is fixed.

**A STAGING job that failed on transport is re-run, never healed.** It left no staging verdict to heal on. `ssh-retry.sh` prints `::error title=VPS unreachable::ssh failed to connect after N attempts — …` only after its last attempt, and `drift-gate.js` reads that line back from the failed staging job's check-run annotations. It matches the title, or the message prefix alone, which is all a Deploy run from before the title carries. The rerun job then re-runs that Deploy run's failed jobs. That replays the same run on the same commit: staging deploys and smoke-checks first, and production runs only if staging succeeds (`needs: staging`), so the staging gate still decides. Nothing in the drift workflow deploys production for this case. The limit is counted by GitHub's own `run_attempt`: only attempts 1, 2 and 3 are re-run (`MAX_RERUN_ATTEMPT` in `drift-gate.js`). A staging job that failed for real never carries the annotation, so it still alarms as `behind-staging-failed`, and so does one whose annotations cannot be read.

"Never reached the VPS" means every ssh attempt exited 255. That is usually the runner→VPS network, which is what `ssh-retry.sh`'s message says, but a refused deploy key, a changed host key and a dropped session end the same way. So when the re-runs fail too, check those before the network.

Right before asking, the rerun job reads the run back in one call. It must still be main's push-triggered Deploy run for the commit the check read on the box, and still on the attempt the gate read. It must also still be main's newest push-triggered Deploy run. A mismatch in the first is an error. A re-run made since the check, or a newer push to `main`, is a notice and no re-run: the newer push's own Deploy run goes first and decides for `main`.

Two side effects of the re-run:
- **A persistent staging ssh failure alarms only after the re-runs are spent.** `deploy-rerun.yml` usually spends them within minutes, and the next tick sees attempt 4 and alarms (`behind-staging-unreached-retried`). If only drift re-runs, that is one re-run a tick, so the alarm comes up to three ticks later.
- **A re-run deploys main's commit to staging again.** If someone deployed another branch to staging by hand in between, the re-run moves staging back to main over it.

**The marker (`.drift-heal-attempted`) names the one main commit drift must not auto-deploy.** It has three writers, and each means a human decides now:
- `remote-drift-heal.sh`: a heal of that commit was already attempted. It is written before the deploy, so a heal that dies halfway still counts.
- `remote-rollback.sh`: production verification rejected that commit.
- `remote-deploy.sh` with a non-`main` `ref`: a human pinned production elsewhere while `main` was at that commit.

It never needs clearing by hand. Once production reaches `main` (a push, or a manual Deploy of `main`), the state is `in-sync` and the marker no longer matches anything.

⚠️ **The gate finds deploy.yml's job by its `name: staging`.** Rename it and every heal fails closed as `behind-staging-unverified` until `STAGING_JOB_NAME` in `drift-gate.js` moves with it. `scripts/test-drift-gate.js` pins the two together.

---

## Deploy re-run — when the runner never reached the box

`deploy-rerun.yml` runs each time a Deploy run finishes. It acts only on a run that **failed**, on **attempt 1, 2 or 3**, from a **push to `main`**. It re-runs that run's failed jobs on new runners, so a run has **at most 4 attempts**, when every one of them failed only because its runner never reached the box over ssh. Production is included: a production job that never connected is re-run, and it still runs only after a passed staging job (`needs: staging`), with its own smoke check, edge check and rollback. A staging job that never connected is re-run with production after it, so staging deploys and checks the commit first.

Why: whether a runner can reach the box depends on the runner (on 2026-12-21, 0 of 8 runners on one network connected and 6 of 6 on another did), so waiting on the same one does not help. `ssh-retry.sh` therefore gives up after 2 attempts, 15 s apart (about 55 s at most), and a new runner tries. One re-run can land on another runner that cannot connect, hence up to 3. Before this, such a run waited for a person, or for a drift run that GitHub fires every few hours at best.

**What counts as "never reached the box".** `ssh-retry.sh` prints its give-up line (`::error title=VPS unreachable::ssh failed to connect after N attempts — …`) only after its last attempt, and exits 255. A job that failed that way carries two failure annotations and no other: that line, and its step's "Process completed with exit code 255." The job reads the jobs of the attempt that failed and the annotations of each failed one. It matches the give-up line by its title, or by its message prefix alone, the same two `drift-gate.js` matches.

**What never re-runs.** Each of these prints a notice and re-runs nothing:
- a deploy, smoke check, edge check, record step or rollback that ran and failed on its own terms (any failure other than the give-up). One case does re-run: a production deploy that went in, after which every later connection gave up (the smoke check and the rollback, or the record step alone), leaves only give-ups, so it is re-run under the same limit; each re-run deploys the same commit again from the box's verified record, as a drift heal would;
- a job that was cancelled or timed out;
- a run with any failed job that is not a give-up, even when another failed job is one;
- a run past attempt 3, a run no longer on the attempt that failed (re-run already, by a person or by drift), and a run that is not main's newest push-triggered Deploy run (the newer push's own run decides for `main`);
- a manual (`workflow_dispatch`) Deploy run, and a run on any other branch.

**At most 3 re-runs.** GitHub's `run_attempt` is the count, and a re-run by hand counts too. Only attempts 1, 2 and 3 are re-run, each once, and right before asking, the job reads the run back with the same call drift's rerun job makes: it must still be main's push-triggered Deploy run of that commit, still on the attempt that failed and completed, and still main's newest. Nothing re-runs attempt 4; drift then alarms (staging) or heals once (production), as before. The limit is written four times, because an `if:` cannot read a script's variable: `MAX_RERUN_ATTEMPT` in `drift-gate.js` and in both workflows' scripts, and the number in this job's `if:`. `scripts/test-drift-gate.js` §10 pins them equal.

**Never two re-runs, never beside a deploy.** Drift's rerun job and this job are the only two that ask for a re-run. They share one queue, `deploy-rerun` (`queue: max`, nothing cancelled), so they never ask at the same time, and each reads the attempt back right before asking: whichever comes second finds the next attempt and stops. That queue is no deploy queue, and the job never touches the box. The jobs it re-runs are deploy.yml's own, so they wait in deploy.yml's own queues: staging in `deploy-staging`, production in `deploy-refs/heads/main`, behind any production deploy or drift heal.

**Least privilege.** The workflow grants nothing (`permissions: {}`). The job holds `actions: write`, to ask for the re-run, and `checks: read`, for the annotations. It checks nothing out, runs no action, reads no secret and uses no environment, so nothing but its own script ever holds the token. It prints one line: the run, and why it was or was not re-run. It never prints a host or an address.

**Off switch.** Actions → Deploy re-run → Disable workflow stops it at once; drift's own rerun stays as the backstop.

Drift's own rule is unchanged: it re-runs a Deploy run whose staging job carries the give-up line, even one whose smoke check could not connect, and it is the backstop when this workflow did not act. `scripts/test-drift-gate.js` §10 pins this workflow and runs its script.

---

## Runner trace — what a runner that never connected records

About two jobs a day never reach the box, and their packets never arrive there, so they are lost on the way. The hosting company needs the runner's public IP and a route trace from such a failure, and only that runner can record them.

**When.** `ssh-retry.sh` leaves a note on the runner, `$RUNNER_TEMP/vps-unreached`, when its last attempt timed out (20 s or more). A later call in the same job clears the note first, whether it connects or not. Each of the five jobs that connect (staging, production, drift check, drift heal, backup check) ends with a step that starts only if the job has already failed, and runs `scripts/deploy/trace-path.sh` only if the note is there. A deploy that works, or connects on its second try, never runs it, and neither does a refused connection.

**What it records.** The time, the runner's public IP (from `https://checkip.amazonaws.com`, a plain request that carries nothing of ours) and the route to the box over TCP to port 22 (`mtr`, already on the runner image). `???` is a router that did not answer. To read it, open the failed attempt and its step "Record this runner's IP and route if ssh never connected".

**What the public log shows.** The runner's IP, which belongs to a temporary GitHub machine, and the addresses of the network companies' routers. The box's own address is written as `SERVER`; if it is still in the text after that, no route is printed.

**Never in the way.** It stops itself after 45 s, always ends ok and prints no error annotation, because `deploy-rerun.yml` re-runs a deploy only when "never connected" is its only error. The cost is a re-run that starts up to 45 s later. The step has its own 2-minute limit as a safety net only: reaching it would log an error, and the deploy would then not re-run.

---

## Backup freshness — why a fourth workflow exists

`backup.sh` can only ever report a failure into `backups/backup.log`, and **nothing reads that file.** That has now cost two silent outages of the only backup of a 411 MB database holding every SSN, EIN and bank routing number:

| When | Nights lost | Cause |
|---|---|---|
| 2026-08-26 .. 08-31 | six | cron's `PATH` resolved `node` to the system Node 20; `better-sqlite3` is built for 22 |
| 2026-09-15 .. 09-19 | five | `pm2 jlist` is one line of JSON, so a greedy `sed` captured **another tenant's** `exec_interpreter` |

Both root causes are fixed in `backup.sh` — it now selects the interpreter **by process name** via a real JSON parse, and its capability probe **opens a database** rather than merely `require()`-ing the module. That second point is the subtle one:

```
/usr/bin/node        v20.20.1   require("better-sqlite3") PASS   new Database() FAIL
/opt/node22/bin/node v22.23.2   require("better-sqlite3") PASS   new Database() PASS
```

The native binding loads **lazily**, so the old probe passed under a Node that could not actually run the backup.

But the failure mode that actually hurt was never "the backup broke" — it was "the backup broke and nobody found out for five days." No fix inside `backup.sh` can solve that, because the report has nowhere to go. So snapshot age is checked **from outside the box**.

**States** (anything but `fresh` fails the job):

| State | Meaning |
|---|---|
| `fresh` | newest nightly snapshot is < 25 h old, over the size floor, passes `gzip -t`, and the last scheduled run succeeded |
| `stale` | newest snapshot is ≥ 25 h old. Age is counted in whole hours, and at the 04:00 check a missed 02:00 run leaves a snapshot ~25h59m old — 25, which a 26 h limit let through for a day. At 25 the **first** missed night alarms |
| `degraded` | snapshot is fresh but the last **scheduled** run FAILED — i.e. someone ran it by hand while cron is still broken. This was the live state on 2026-09-19 and is exactly the case a naive age check would wave through. Both of `backup.sh`'s failure lines count: `[backup] backup FAILED with exit code N` and `[backup] FAILED: <why>` |
| `too-small` / `corrupt` | under the 1 MB floor, or `gzip -t` fails — catches a truncated write that age and size both pass |
| `missing` | no `app.db.<date>_<time>.gz` at all. The glob deliberately matches only the dated nightly shape, so a **pinned** pre-operation snapshot in `.retention-keep` can never masquerade as a fresh one |

**Deliberately not self-healing.** Unlike `deploy-drift.yml` there is nothing safe to retry: a backup that failed for an unknown reason should stop and get a human, not re-run on a schedule.

Logic lives in `scripts/deploy/remote-backup-check.sh`, versioned like the other remote halves and piped over ssh stdin. It connects through the same `scripts/deploy/ssh-setup.sh` (pinned host key, refuses an empty one) and `ssh-retry.sh` (transport-only retry) as every deploy, under **its own** concurrency group: it never queues behind a deploy, never holds one up, and never takes the box's deploy lock. `scripts/test-drift-gate.js` §7 pins all of that, plus a repo-wide rule that no workflow puts an expression inside a `run:` script.
