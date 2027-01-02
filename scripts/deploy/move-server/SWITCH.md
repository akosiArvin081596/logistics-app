# Moving LogisX to a new server, and back

The written order for the switch. Staging goes first, then production, each with the same steps.
The new server is already set up (`scripts/deploy/new-server/README.md`), the code is installed there, and LogisX has never been started on it.

**Rules**
- Only one server ever runs LogisX. It sends emails, invoices and tracking by itself, so two copies would send them twice.
- On the new server only `start.js` starts LogisX, the first time too. Never `pm2 start` by hand, except where this page says so.
- Every script only says what it would do. `--apply` makes it do it. Each can be run again.
- `STOP:` in the output means stop. Don't go on to the next step; the "If not" line says what to do.
- No script changes the database it copies from, deletes anything except its own unfinished copy, or reads the settings and key files. Closed months are only copied.
- The old server stays on. Other projects run there.
- pm2 is only ever given LogisX's exact name. Never `pm2 logs`.

## The values
OLD is the server LogisX runs on today, NEW is the new one. Each app is moved on its own, with its own account, key and folder.

| | staging | production |
|---|---|---|
| `APP` | `staging` | `production` |
| `APP_DIR` | `/var/www/logisx-staging` | `/var/www/logistics-app` |
| `NAME` (pm2) | `logisx-staging` | `logistics-app` |
| `PORT` | `3003` | `3000` |
| `SITES` | `staging-app.logisx.com staging-logisx.abedubas.dev` | `app.logisx.com` |
| account on NEW | `logisx-stg` | `logisx-prd` |

**App window**: one on each server, signed in as the account that runs LogisX there. On NEW: `sudo -i -u <account on NEW>`. Fill in and paste:

```bash
APP=            # from the table
APP_DIR=
NAME=
ACCOUNT=        # the account that runs LogisX on THIS server; typed, never looked up
OTHER=          # <account>@<address> of the OTHER server
cd "$APP_DIR"
move() { local s=$1; shift; /opt/node22/bin/node "scripts/deploy/move-server/$s.js" --app="$APP" --account="$ACCOUNT" "$@"; }
from_other() { move "$@" --other="$OTHER" --key="$HOME/.ssh/logisx-move"; }
```

**Root window**: one on each server, for nginx. Fill in and paste:

```bash
APP_DIR=        # from the table
PORT=
SITES=
NEW_SERVER=     # the new server's IPv4 address
mkdir -p /root/logisx-move
site_files() { for s in $SITES; do grep -lE "server_name[^;]*[[:space:]]$s[[:space:];]" /etc/nginx/sites-enabled/* | xargs -r readlink -f; done | sort -u; }
# edit_sites <name of the kept copy> <file to include> [address to replace]
edit_sites() {
	local f kept
	for f in $(site_files); do
		kept="/root/logisx-move/$(basename "$f").$1"
		[ ! -e "$kept" ] || { echo "STOP: done already. First: put_back $1"; return 1; }
		cp "$f" "$kept"
		awk -v line="include /etc/nginx/logisx-move/$2.conf;" -v from="${3:-}" -v to="https://$NEW_SERVER" '
			from != "" && /proxy_pass/ { i = index($0, from); if (i) $0 = substr($0, 1, i - 1) to substr($0, i + length(from)) }
			{ print }
			/^[ \t]*server_name[ \t]/ { print "    " line }' "$kept" > "$f"
		diff "$kept" "$f"
	done
	[ -z "${3:-}" ] || { echo "proxy_pass lines that lead elsewhere:"; grep -Hn "proxy_pass" $(site_files) /dev/null | grep -vF "https://$NEW_SERVER"; }
	nginx -t
}
# put_back <name of the kept copy>: shows what goes away (<) and what comes back (>)
put_back() {
	local f kept
	for f in $(site_files); do
		kept="/root/logisx-move/$(basename "$f").$1"
		[ -e "$kept" ] || continue
		diff "$f" "$kept"
		cp "$kept" "$f" && rm "$kept"
	done
	nginx -t
}
# Every location that passes visitors on without setting X-Real-IP to their address
no_real_ip() {
	awk '
		{ line = $0; sub(/(^|[ \t])#.*/, "", line) }
		line ~ /^[ \t]*location[ \t]/ { n++; at[n] = FNR ":" line; from[n] = depth; open[n] = pass[n] = set[n] = 0 }
		n && line ~ /\{/ { open[n] = 1 }
		n && line ~ /proxy_pass[ \t]/ { pass[n] = 1 }
		n && line ~ /proxy_set_header[ \t]+X-Real-IP[ \t]+\$remote_addr;/ { set[n] = 1 }
		{
			depth += gsub(/\{/, "", line) - gsub(/\}/, "", line)
			while (n && open[n] && depth <= from[n]) { if (pass[n] && !set[n]) print FILENAME ":" at[n]; n-- }
		}' $(site_files) /dev/null
}
```

---

## 1. Days before

### 1.1 The same code on both servers
Both app windows:
```bash
git rev-parse HEAD && ls client/dist/index.html scripts/deploy/move-server/start.js
```
**See:** the same commit on both, and both files. **If not:** OLD through the normal deploy, NEW as its README says ("The code, then the data"; for a named commit "Bring the code here to a named commit"). The code comes first and the data later, because git needs an empty folder. Every merge after this still goes to OLD only, so step 3.0b compares them again.

### 1.2 The temporary keys
A key is an access right, so **Arvin's yes first**. Each server gets one key to the other, and that key can do three things only: say whether LogisX is stopped, give the list of an export, and give the files on that list. It opens no shell and changes no data.

App window on NEW, then the same on OLD:
```bash
install -d -m 700 ~/.ssh && ssh-keygen -q -t ed25519 -N "" -C logisx-move -f ~/.ssh/logisx-move && cat ~/.ssh/logisx-move.pub
```
On each server, add one line to `~/.ssh/authorized_keys` of the account that runs LogisX there. `<address>` is the server the key comes from, and the last part is the public key printed there:
```text
restrict,from="<address>",command="/opt/node22/bin/node <APP_DIR>/scripts/deploy/move-server/door.js --app=<APP>" ssh-ed25519 <public key> logisx-move
```
Each server must also know the other's identity. Read it on the other server itself (`cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub`), never over the new connection, and add to `~/.ssh/known_hosts`:
```text
<address of the other server> <what it printed>
```

### 1.3 Is the guard able to see LogisX?
App window on OLD, while LogisX runs:
```bash
move state
```
**See:** `RUNNING`, and all four of these lines: pm2 runs it; something answers on its port; its program is running; pm2's saved list would start it. Then "pm2's saved list matches for every other program".
**If a line is missing:** stop. The guard can't see that sign on this server, so it could miss a running copy.
**If the saved list differs:** other projects' programs would come back differently after a restart. Settle that with the lead before the day, because step 3.1 saves this list.

App window on NEW:
```bash
move state
from_other start
```
**See:** `STOPPED`, then `STOP: the other server does not show that LogisX is stopped`, with the same four signs. That is the key, the connection and the guard working.
**If it says "no usable answer":** read the last lines of `backups/move/details.log` if it is there; check the line in `authorized_keys`, the address in `from=`, and `known_hosts`.

App window on OLD:
```bash
from_other start
```
**See:** "the other server shows that LogisX is stopped there", then "runs here already and is healthy" and "Nothing was changed."

On NEW as root. pm2 must be the one the server starts itself, so that a restart and the memory limit work:
```bash
systemctl is-active pm2-logisx-stg pm2-logisx-prd
```
**See:** `active` twice. **If not:** run the new server's own script again (its README) and look once more. Still not: no switch before it is solved.

### 1.4 The restore test
App window on OLD, then on NEW:
```bash
move export --mode=nightly --apply
```
```bash
from_other restore-test --apply
```
**See:** 0 missing, 0 changed, 0 extra, 0 mismatches, the seconds, and "the restore test passed. LogisX was not started." Write the seconds down: they show whether the planned window is long enough.
**If not:** files that changed during the test need a new export, then run both again. Any other mismatch stops the plan. Names are only in `backups/move/details.log` (`less` it on the server; don't copy it anywhere).
The staging server may have no nightly copy. Then "there is no nightly copy" is the answer, and production's test is the one that counts.

### 1.5 Certificates
Root window on OLD. This sends only Let's Encrypt's check to NEW:
```bash
mkdir -p /etc/nginx/logisx-move
for f in certificate-check to-new-server forms; do sed "s/@NEW_SERVER@/$NEW_SERVER/g" "$APP_DIR/scripts/deploy/move-server/nginx/$f.conf" > "/etc/nginx/logisx-move/$f.conf"; done
grep -nE "server_name|proxy_pass" $(site_files) /dev/null
```
**See:** one or more files, with only LogisX's own names in them, and every `proxy_pass` written as `http://127.0.0.1:<PORT>`. **If not:** stop; the sites are written another way here, and step 3.5 would miss a line.
```bash
no_real_ip
```
**See:** nothing. Each location named here passes on without setting the visitor's address itself, and then an address that the visitor made up could reach NEW. **If one is named:** look at it. It is fine only when it includes a file that has `proxy_set_header X-Real-IP $remote_addr;`. Otherwise stop: that line goes into the location first, which the lead plans.
```bash
edit_sites before-certificate certificate-check
```
**See:** only added `include` lines, then "test is successful". Then `systemctl reload nginx`.
**If not:** `put_back before-certificate`, and reload nothing.

Try it. On NEW as root:
```bash
install -d /var/www/letsencrypt/.well-known/acme-challenge && echo it-works > /var/www/letsencrypt/.well-known/acme-challenge/try
for s in $SITES; do curl -sSL "http://$s/.well-known/acme-challenge/try"; done
rm /var/www/letsencrypt/.well-known/acme-challenge/try
```
**See:** `it-works` once for each site. Then ask for the certificates with the new server's own script (`--request-certificate`, in its README), and check from OLD:
```bash
for s in $SITES; do curl -sS -o /dev/null -w "%{http_code}\n" --resolve "$s:443:$NEW_SERVER" "https://$s/"; done
```
**See:** `502` for each: the certificate is good, and no LogisX runs behind it yet. **If curl names a certificate problem:** stop. Visitors can't be passed on until it is solved.

### 1.6 Other people's lists
- **Google Maps:** the server key must also allow NEW's addresses, IPv4 and IPv6, because the server may use either to go out. Arvin or the lead adds them and keeps the old ones.
- **Triumph's file server:** it may allow only known addresses. Someone asks them, on Arvin's yes.
- **GitHub:** a stored setting can't be read back. Before the day, make sure the four old values of this environment can be entered again (step 4.3), or there is no quick way back.
- **DNS:** note the records of each site as they are now, and lower their waiting time to 5 minutes the day before. Arvin does this.

### 1.7 The day before: copy ahead
App window on OLD, then on NEW. LogisX keeps running:
```bash
move export --mode=ahead --apply
```
```bash
from_other copy --apply
```
**See:** "everything matches". **If "files did not arrive as listed":** they changed since the export. Run both again. Cut off? Run the second again; it goes on where it stopped.

---

## 2. Settings and key files
The scripts never copy, open or name them. They must be on NEW before step 3.4, owned by the account on NEW and readable by it alone. **Arvin decides how** they get there. The new server's own script lists what is still missing, without opening anything.
**If one is missing:** don't start the switch.

## 3. The switch
From 3.1 to 3.4 LogisX is down. Before 3.1: Arvin's yes for this day, and both app windows and both root windows open.

### 3.0 Pause the deploys
On the Mac. Nobody merges until step 4.3 is done: a merge during the pause is not deployed later by itself.
```bash
gh workflow disable deploy.yml -R akosiArvin081596/logistics-app
```
```bash
gh workflow disable deploy-drift.yml -R akosiArvin081596/logistics-app
```
```bash
gh workflow disable deploy-rerun.yml -R akosiArvin081596/logistics-app
```
For production also:
```bash
gh workflow disable backup-freshness.yml -R akosiArvin081596/logistics-app
```
```bash
gh run list -R akosiArvin081596/logistics-app --limit 20 --json workflowName,status --jq '.[] | select(.status != "completed")'
```
**See:** nothing from Deploy, Deploy drift or Deploy re-run in the last answer. **If something is there:** wait until it ends, and look again. A deploy restarts LogisX, also when it was stopped on purpose.

### 3.0b The same code, once more
Merges since step 1.1 went to OLD only, and from now on no deploy can come. Both app windows:
```bash
git rev-parse HEAD
```
**See:** the same commit on both. **If not:** bring NEW to OLD's commit, as the new server's README says ("Bring the code here to a named commit, before the first start"), and compare again. Those commands refuse when LogisX has run on NEW before, in an earlier try: then stop here, switch the workflows on again (4.3, without changing any value), and the lead plans how NEW gets the code. LogisX still runs on OLD, so this costs no downtime. Never go on with two different commits: NEW would be older than the data, `start.js` refuses that, and LogisX would be down until it is solved.

### 3.1 Stop LogisX on OLD
App window on OLD:
```bash
pm2 stop "$NAME"
move state
```
**See:** "stopped now, but not for good", with only the saved list as the reason, and "matches for every other program". Then:
```bash
pm2 save
move state
```
**See:** `STOPPED`. **If not:** don't save when other programs differ; `pm2 start "$NAME"` brings LogisX back.

### 3.2 The last export
App window on OLD:
```bash
move export --mode=final --apply
```
**See:** "final export … is ready", with the number of tables and rows.

### 3.3 Copy, compare, put in place
App window on NEW:
```bash
from_other copy --install --apply
```
**See:** 0 missing, 0 changed, 0 extra, 0 mismatches, "everything matches", "in place".
**If there is any mismatch:** nothing was put in place. Run 3.2 and 3.3 once more. Still one: go back (5.1).

### 3.4 Start LogisX on NEW
App window on NEW, first without and then with `--apply`:
```bash
from_other start
```
```bash
from_other start --apply
```
**See:** "the other server shows that LogisX is stopped there", "running here and healthy", "pm2's list is saved".

**If the guard refuses,** the reason is in the line. There is no option to skip it.
- *OLD doesn't answer:* Arvin or the lead opens OLD's web console at Hostinger, stops LogisX there by its exact name and saves the list (3.1). Then try the guard again. OLD itself is never switched off.
- *"does not contain the commit":* the code on NEW is older than the data. Bring it to OLD's commit (3.0b), then try the guard again. If that takes longer than the planned window, go back (5.1).
- *Only if Hostinger's panel shows OLD as off:* that is the proof. After Arvin's yes, with the data in place (3.3) and the commits compared (3.0b), in the app window on NEW: production `pm2 start ecosystem.config.js --only logistics-app`, staging `pm2 start server.js --name logisx-staging --interpreter /opt/node22/bin/node`, then `pm2 save`. When OLD is switched on again, its saved list must not start LogisX: check that first, through the web console. Then run `from_other start --apply` on NEW once: it records the start by hand, so OLD can't start its older data.

**When the new copy is not healthy:** `tail -n 50 ~/.pm2/logs/"$NAME"-error.log` on the server. A missing setting is the likely cause: fix it, `pm2 restart "$NAME"`, and run `from_other start --apply` again, which then saves pm2's list. Not solved in 15 minutes: go back (5.2).

### 3.5 Pass visitors on
Root window on OLD:
```bash
edit_sites before-switch to-new-server "http://127.0.0.1:$PORT"
grep -cE "proxy_pass\s+https://$NEW_SERVER" $(site_files) /dev/null
```
**See:** in each difference, only the address in the `proxy_pass` lines and the added `include` lines; nothing under "proxy_pass lines that lead elsewhere"; at least one `proxy_pass` in each file (`/dev/null` always shows 0); "test is successful". Then `systemctl reload nginx`.
**If not:** `put_back before-switch`, reload nothing, and go back (5.2).

From the Mac:
```bash
curl -sS -o /dev/null -w "%{http_code}\n" https://staging-app.logisx.com/api/config/maintenance
```
Production: the same with `app.logisx.com`; staging's older address: the same with `staging-logisx.abedubas.dev`. **See:** `200`.

### 3.6 The website's form
Each website has one line for its form. The listener comes first (root window on OLD):
```bash
ss -ltn | grep -E ':(13000|13003)\b'
grep -n "conf.d" /etc/nginx/nginx.conf
```
**See:** nothing from the first (the ports are free, or the listener is there already from staging's switch), and `include /etc/nginx/conf.d/*.conf;` from the second. Then:
```bash
ln -sfn /etc/nginx/logisx-move/forms.conf /etc/nginx/conf.d/logisx-move-forms.conf && nginx -t
```
Then change one line in the website's file, in `location = /api/investor-rfi`:

| Website | From | To |
|---|---|---|
| `staging-logisx.logisx.com` | `http://127.0.0.1:3003/api/public/investor-rfi` | `http://127.0.0.1:13003/api/public/investor-rfi` |
| `logisx.com` | `http://127.0.0.1:3000/api/public/investor-rfi` | `http://127.0.0.1:13000/api/public/investor-rfi` |

`nginx -t`, then `systemctl reload nginx`. The website's own repository needs the same line, or its next deploy puts the old one back.
**If the test fails:** undo that line, and `rm /etc/nginx/conf.d/logisx-move-forms.conf`.

---

## 4. After the switch

### 4.1 Checks
| Check | How | See |
|---|---|---|
| Health, sign-in page, live updates | staging: `bash scripts/deploy/staging-smoke.sh https://staging-app.logisx.com` on the Mac, in the repo | every check passes |
| Sign-in | staging: the test account. Production: Arvin or the lead, in their own browser | already signed in, or sign-in works |
| A PDF | open one invoice preview | the PDF shows |
| An upload | open one older document; on staging also upload a made-up one | it opens |
| Live updates | two windows; change something made-up in one (staging) | the other follows |
| Tracking | the trucks' map | positions newer than the switch |
| Maps | a distance or an address search | an answer; if refused, step 1.6 |
| Each form | staging: send one made-up test through the website's form. Production: only what Arvin approves that day | the thank-you page, and the entry in LogisX |
| The visitor's address | on NEW as root, right after that test: `tail -n 20 /var/log/nginx/access.log` | the line with `investor-rfi` starts with **your own** address, not OLD's and not 127.0.0.1 |
| The address on a normal page | the same file, after opening the app | the same |
| Nightly backup (production) | app window on NEW: `./backup.sh && ls -l backups/` | a new `app.db.…gz`, readable by the owner only |
| pm2 after a restart | app window on NEW: `move state` | `RUNNING`, with all four signs |

**If the address is OLD's:** everyone shares one sign-in limit and signatures get the wrong address. Solve it before DNS, or go back (5.2).

### 4.2 DNS
Arvin changes the records noted in step 1.6: each site's A record to NEW's IPv4. If a site has an AAAA record, to NEW's IPv6; if it has none, add none. Staging has two names, in two different zones.
```bash
dig +short A staging-app.logisx.com
```
**See:** NEW's address (production: `app.logisx.com`; older address: `staging-logisx.abedubas.dev`). OLD keeps passing on whoever still arrives there.

### 4.3 GitHub
Arvin or the lead sets the four values of this environment (`staging` or `production`): `VPS_HOST`, `VPS_USER` (the account on NEW), `VPS_SSH_KEY`, `VPS_SSH_KNOWN_HOSTS`. Then:
```bash
gh workflow enable deploy.yml -R akosiArvin081596/logistics-app
```
```bash
gh workflow run deploy.yml -R akosiArvin081596/logistics-app -f target=staging -f ref=main
```
For production `target=production`, with Arvin's yes. **See:** the run ends green, and `git log -1` in the app window on NEW shows main's commit. Then:
```bash
gh workflow enable deploy-drift.yml -R akosiArvin081596/logistics-app
```
```bash
gh workflow enable deploy-rerun.yml -R akosiArvin081596/logistics-app
```
```bash
gh workflow enable backup-freshness.yml -R akosiArvin081596/logistics-app
```
**If the deploy fails:** LogisX keeps running. Leave the others off until it is solved.

### 4.4 Later
Each of these needs its own yes from Arvin.
- **The keys:** remove the `logisx-move` line from `authorized_keys` and the two `~/.ssh/logisx-move*` files, on both servers. Without them, the way back in 5.2 needs step 1.2 again.
- **The kept copies:** `backups/move/` on both servers holds the restore test and what was there before. They are full copies of the records.
- **Passing on:** once DNS has shown NEW for some days and OLD's log has no more visitors for these names. The certificates on OLD can no longer renew by then, so look at their end date: `openssl x509 -enddate -noout -in <the certificate named in the site's file>`. The website's form keeps using the listener, so that one stays. At the end, the new server's script is run with `--old-server none` only when the form no longer comes through OLD either.

---

## 5. The way back

| When | Go to | Lost |
|---|---|---|
| NEW was never started | 5.1 | nothing |
| NEW has run, for a minute or for weeks | 5.2 | nothing; about the same downtime again, and a deploy's time if NEW has newer code |
| More than 30 days later | 5.3 | up to a day |

### 5.1 NEW was never started
App window on OLD:
```bash
from_other start --apply
```
**See:** "running here and healthy", "pm2's list is saved". Then switch the workflows on again (4.3, without changing any value).
**If NEW doesn't answer:** NEW holds only LogisX, so it may be switched off in Hostinger's panel. When the panel shows it as off, `pm2 start "$NAME" && pm2 save` on OLD. If NEW is used again later, first run `from_other start --apply` on OLD, which records that start.

Last, root window on OLD: `put_back before-certificate`, then `systemctl reload nginx`. After that OLD's own certificates can renew again. A later try starts again at step 1.5.

To give up the move altogether, Arvin can delete NEW. **Not while the other app lives there:** staging may have moved to NEW already, and then it goes back first (5.2).

### 5.2 NEW has run
The same road in the other direction. The guard on OLD refuses to start before this is done, because NEW holds newer records.

First, from the Mac: is OLD still ready for visitors?
```bash
curl -sS -o /dev/null -w "%{http_code}\n" --resolve "app.logisx.com:443:<OLD's address>" https://app.logisx.com/api/config/maintenance
```
Staging: the same with each of its names. **See:** `200`, or `502` when visitors were not passed on yet (3.5). Any number means that the certificate is good. **If curl names a certificate problem:** stop, and change nothing. OLD's certificate has run out and must be renewed there first, which the lead plans.

Then both app windows: `git rev-parse HEAD`. The same commit on both: A. NEW has newer code: B.

#### A. The same code on both
1. Pause the workflows (3.0).
2. App window on NEW: `pm2 stop "$NAME"`, `move state`, `pm2 save`, `move state`. **See:** `STOPPED`.
3. App window on NEW: `move export --mode=final --apply`.
4. App window on OLD: `from_other copy --install --apply`. **See:** "everything matches", "in place. What was here before is kept". Files OLD already knew keep the access they had there; new ones are readable by their owner only.
5. App window on OLD: `from_other start --apply`. **See:** healthy, and saved.
6. Root window on OLD: `put_back before-switch`, then `systemctl reload nginx`. Put the website's line back to the port in the "From" column, test, reload.
7. DNS back to the records noted in 1.6, GitHub's four old values back, workflows on (4.3).
8. The checks of 4.1, on OLD.
9. Last, when DNS shows OLD's address: root window on OLD, `put_back before-certificate`, then `systemctl reload nginx`. After that OLD's own certificates can renew again.

#### B. NEW has newer code
OLD needs that code too, or it would open a database that is newer than itself. The normal deploy brings it, but a deploy also starts LogisX and asks no other server. So the code can't come first: LogisX would start with the older data. The data comes first, then the guard, then the deploy.

1. Pause the workflows (3.0).
2. Visitors must reach OLD before the deploy, because production's deploy also opens the site from outside. OLD still passes them on to NEW, so LogisX keeps running during this step. Arvin puts DNS back to the records noted in 1.6. Look until it shows OLD's address, then wait the records' waiting time once more:
   ```bash
   curl -sS -o /dev/null -w "%{http_code} %{remote_ip}\n" https://app.logisx.com/api/config/maintenance
   ```
   Staging: the same with each of its names.
3. Steps A2, A3 and A4: stop NEW, the last export, the data in place on OLD.
4. Root window on OLD: `put_back before-switch`, then `systemctl reload nginx`. Visitors now get an error page until step 7.
5. The guard, right before the deploy. App window on OLD. It starts nothing, and it makes every check but one: the code here may still be older than the data.
   ```bash
   from_other start --before-deploy
   ```
   **See:** "the other server shows that LogisX is stopped there" and "the deploy brings the code and starts LogisX". **If not:** stop, no deploy.
6. Arvin or the lead puts GitHub's four old values back (4.3). Then only this workflow goes on:
   ```bash
   gh workflow enable deploy.yml -R akosiArvin081596/logistics-app
   ```
7. The deploy. For production `target=production`, on Arvin's yes:
   ```bash
   gh workflow run deploy.yml -R akosiArvin081596/logistics-app -f target=staging -f ref=main
   ```
   **See:** the run ends green. It brought the code and started LogisX.
8. Record that start. App window on OLD:
   ```bash
   from_other start --apply
   ```
   **See:** "runs here already and is healthy", "this start is recorded", "pm2's list is saved". Never skip this: without it NEW could later start its older data, and a restart of OLD would not bring LogisX back. **If it says "does not contain the commit":** main lacks code that NEW had. Treat it as a failed deploy, below.
9. Root window on OLD: the website's line back to the port in the "From" column, test, reload. Then the other workflows on (4.3), and the checks of 4.1, on OLD.
10. Last, root window on OLD: `put_back before-certificate`, then `systemctl reload nginx`. After that OLD's own certificates can renew again.

**If the deploy in step 7 fails:** look at OLD first, in the app window: `move state`.
- *`STOPPED`:* LogisX was not started. Tell the lead what the run says. After it is solved, go on from step 5.
- *Anything else:* LogisX was started. On production a failed deploy goes back by itself to the code OLD had before, and starts that **older code with the newest data**, also when only the build failed. Staging stays as the deploy left it. So at once: `pm2 stop "$NAME"`, then `move state`. **See:** `STOPPED`.

In both cases run `gh workflow disable deploy.yml -R akosiArvin081596/logistics-app` again, and leave NEW stopped too. Don't start NEW: the newest records may be on OLD by now, and the guard on NEW doesn't know about that start yet, so it would not refuse. The lead decides how to go on.

#### NEW can't be reached any more
Its newest records are on it. Don't start OLD with the older ones: Hostinger's backup of NEW comes first, and Arvin decides.

### 5.3 More than 30 days later
Fix it on NEW. If the data itself is damaged, restore a nightly copy on NEW, on Arvin's yes, in the app window. What was written since that copy is lost:
```bash
ls -1 backups/app.db.*.gz | tail -n 3
pm2 stop "$NAME"
```
Then name the copy to use, and paste the rest:
```bash
FROM=           # for example backups/app.db.20270102_020000.gz
restore_db() {
	local f aside="backups/move/damaged/$(date +%Y-%m-%dT%H-%M-%S)"
	move state | grep -qE "^$APP: (STOPPED|stopped now)" || { echo "STOP: LogisX is not stopped. Nothing was changed."; return 1; }
	gunzip -t "$FROM" || { echo "STOP: this copy can't be unpacked. Nothing was changed."; return 1; }
	(umask 077 && mkdir -p backups/move/damaged && mkdir "$aside") || { echo "STOP: the folder for the damaged files could not be made. Nothing was changed."; return 1; }
	for f in app.db app.db-wal app.db-shm; do
		[ ! -e "$f" ] || mv "$f" "$aside/" || { echo "STOP: $f could not be moved away. Nothing was restored."; return 1; }
	done
	for f in app.db app.db-wal app.db-shm; do
		[ ! -e "$f" ] || { echo "STOP: $f is still there. Nothing was restored."; return 1; }
	done
	(umask 077 && gunzip -c "$FROM" > app.db) || { rm -f app.db; echo "STOP: unpacking failed. There is no database here now."; return 1; }
	/opt/node22/bin/node -e 'console.log(require("better-sqlite3")("app.db",{readonly:true}).pragma("integrity_check",{simple:true}))'
}
restore_db
```
**See:** `ok` as the last line. **If not:** don't start LogisX. After a `STOP:` the line says what was changed; the files that were here are in `backups/move/damaged/`, in the folder with the time in its name. Solve what it names, or choose an older copy, and paste it again.

Only after `ok`:
```bash
pm2 start "$NAME"
```
Uploads have their own nightly copies in `backups/trees/`.
