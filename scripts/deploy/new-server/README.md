# Setting up a new server

`setup.sh` turns an empty Ubuntu 26.04 server into one that can run LogisX production and
staging. It is run by hand, as root, on the new server. Nothing in this repo runs it there.

- Without `--apply` it changes nothing and prints each change it would make.
- A second run with `--apply` reports `Changed: 0`.
- It starts no app, so production can't run on two servers at once because of it.
- It never opens a settings or key file. It only says whether each one is there, whose it is
  and whether others may read it.

## Before the first run

1. The server is a plain Ubuntu 26.04, with your public key for `root` given when it was made.
2. Sign in as `root` **with that key**, and keep this window open until the end.
3. Bring the system up to date, and restart it:

   ```bash
   apt-get update && apt-get -y full-upgrade && reboot
   ```

4. If the hosting company has its own firewall in its panel, it must allow 22, 80 and 443 too.
5. Sign in again and get the reviewed version of this folder (`<commit>` is the merged one):

   ```bash
   git clone https://github.com/akosiArvin081596/logistics-app.git /root/logisx-setup
   ```

   ```bash
   git -C /root/logisx-setup checkout <commit>
   ```

## The run

Read every line of the dry run first. `<new>` is this server's address. `<old>` is the one
address from which the other server will pass visitors on.

```bash
bash /root/logisx-setup/scripts/deploy/new-server/setup.sh --production-account logisx-prd --staging-account logisx-stg --this-server <new> --old-server <old>
```

Then the same command with `--apply` at the end, and then once more: the second run must say
`Changed: 0`.

**Before you close the first window,** sign in from a second one. If that fails, the first
window is still signed in and can repair it. The hosting company's web console is the spare door.

| It ends with | Meaning |
|---|---|
| `REFUSED` (exit 2) | Nothing was changed. The line says why |
| `FAILED` (exit 1) | One step failed. Its output is at the end of `/var/log/logisx-setup.log`. Fix the cause and run the same command again |
| `Still missing` | What people have to bring: see the next parts |

Never run `pm2` as root on this server. Each app's pm2 belongs to its own account. Both run after
the setup, with an empty list.

A server where another program holds port 80 or 443 is refused, because nginx needs both.

## The code, then the data

The code goes first, because git needs an empty folder. The data comes after it, with the move
scripts. Both app folders are closed to every other account by then (rights `750`, backups `700`),
and the move scripts copy nothing into a folder that is open. So the setup comes before the data,
always.

Do this per app, as its own account. Staging:

```bash
runuser -l logisx-stg -c 'git clone https://github.com/akosiArvin081596/logistics-app.git /var/www/logisx-staging'
```

```bash
runuser -l logisx-stg -c 'cd /var/www/logisx-staging && npm ci && npm run build:client'
```

Production is the same with `logisx-prd` and `/var/www/logistics-app`.

Run `setup.sh --apply` again once production's code is there. It then makes the backup folder and
switches on the nightly copy of the upload folders, with 30 nights kept.

Then, for each app:

1. Put its settings file and its Google key file in place. They belong to the app's account, with
   rights `600`. How they get there is decided separately; this script has no part in it.
2. Put the deploy's public key in `/home/<account>/.ssh/authorized_keys`, owned by that account,
   with rights `600`.
3. Run `setup.sh` without `--apply` and read "Still missing".

**Don't start the apps here.** Only the move's start script does that, the first time too: see
`scripts/deploy/move-server/SWITCH.md`. It also saves pm2's list. Until then "Still missing" names
both apps in pm2's list, and no deploy to this server can work.

## Bring the code here to a named commit, before the first start

Main moves on between the day the code was cloned and the day of the move. Before the first start,
this server must have exactly the commit that runs on the other one: older code would open a newer
database. `<commit>` is that commit in full. Staging:

```bash
runuser -l logisx-stg -c 'set -e
cd /var/www/logisx-staging
if [ -e ~/.pm2/dump.pm2 ]; then echo "STOPPED: LogisX has been started here; use the normal deploy"; exit 1; fi
git fetch --prune origin
if ! git merge-base --is-ancestor <commit> origin/main; then echo "STOPPED: that commit is not on main"; exit 1; fi
git checkout -B main <commit>
rm -rf client/dist
npm ci
npm run build:client
git status --short --untracked-files=no
ls client/dist/index.html
git log -1 --format="ready at %H"'
```

Production is the same with `logisx-prd` and `/var/www/logistics-app`.

- **What you should see:** `client/dist/index.html`, then `ready at` with the commit you named as the
  last line. A line with ` M` above them is a changed file: a deploy would refuse it, so find out why.
- **If a step fails,** the last line isn't there. Fix the cause and run the same block again. It
  starts nothing, and nothing is running yet.
- **Only before the first start.** After it, code comes to this server only through the normal deploy.
  It is the branch `main` that moves to the commit, because the deploy moves that branch forward.

## Certificates

Each site serves only the certificate check until its certificate is there. The next run of
`setup.sh` then adds HTTPS.

Let's Encrypt asks the public name for the answer. **While that name still leads to the other
server, that server must first pass `/.well-known/acme-challenge/` on to this one,** or the
request fails. This server answers from `/var/www/letsencrypt`. Then, one site at a time:

```bash
bash /root/logisx-setup/scripts/deploy/new-server/setup.sh --production-account logisx-prd --staging-account logisx-stg --this-server <new> --old-server <old> --request-certificate staging-app.logisx.com --certificate-email <address> --apply
```

This accepts Let's Encrypt's terms, and the address gets its notices. Renewals run by themselves.

## What to check afterwards

CI proves the script on a real Ubuntu 26.04 (`.github/workflows/new-server-setup.yml`). It can't
prove these, so check them on the server:

- **A real restart.** Afterwards `logisx-server-check` says `no problems`, and both folders
  `/run/logisx-deploy-880` and `/run/logisx-deploy-881` are there.
- **The ports from the internet.** 22, 80 and 443 answer; 3000 and 3003 don't.
- **The first real certificate,** and `certbot renew --dry-run`.
- **The first real deploy** with `scripts/deploy/remote-deploy.sh`, as `logisx-stg`.
- **A PDF from this server beside one from the other server.** The fonts come from Ubuntu's own
  packages.
- **The live nginx file of the other server,** read beside `files/nginx/site.conf`:
  1. any location or redirect that isn't here, including other names;
  2. body size and timeouts on `location /`;
  3. HTTP/2, TLS versions and security headers;
  4. compression and caching;
  5. what staging's two names do: the same site, or one sending people to the other;
  6. the redirect from port 80, and what an unknown name gets.
- **fail2ban's jails and pm2's version,** compared the same way.

## The daily check

`logisx-server-check` runs every morning and at each sign-in. It names a certificate that wasn't
renewed, a failed renewal, a restart that updates need, a stopped service, a full disk, a home, app
or backup folder that others can enter, and a missing safety profile or lock folder. It changes nothing, and it sends nothing: the result is on
the server only, in `systemctl --failed` and at sign-in.

Security updates install by themselves. The server never restarts by itself, and an update never
restarts LogisX; the check says when a restart is needed.

## When the move is over

The other server no longer passes visitors on, and its address may one day be someone else's. Run
the script once with `--old-server none`, so that nobody is believed about a visitor's address:

```bash
bash /root/logisx-setup/scripts/deploy/new-server/setup.sh --production-account logisx-prd --staging-account logisx-stg --this-server <new> --old-server none --apply
```

## Changing a number

Staging's memory limit is in `files/systemd/staging-memory.conf`, and log sizes are in
`files/logrotate.conf`. Change them in the repo, not on the server: the next run puts back what
the repo says.

Node's version is `NODE_VERSION` and `NODE_SHA256` in `setup.sh`, and `.nvmrc` must name the same one.

pm2's version is `PM2_VERSION` in `setup.sh` and the two files in `files/pm2`, which pin every part
of it. `overrides` in its `package.json` sets three of those parts by name; with a new pm2, check
whether they are still needed.

The next run installs the new version in a folder of its own, beside the older one. What is running
keeps the older one until its next start, so plan that start: it restarts the app. The script never
does it by itself, and it never removes the older folder (`/opt/node-v…-linux-x64` or `/opt/pm2-…`).
Remove that folder by hand once both apps, and the pm2 of each, were restarted on the new version.

## Starting over

While there is no data on the server, reinstall it from the hosting company's panel and begin at
the top. The script has no undo of its own. Once data is on it, repair it by running the script
again, and never reinstall without a tested copy of the data elsewhere.
