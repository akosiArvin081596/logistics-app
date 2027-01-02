#!/bin/bash
# What needs a person on this server. Prints one line per problem and exits 1;
# prints one line and exits 0 when there is none. Changes nothing.
# It runs every day (logisx-server-check.timer) and at every sign-in.
set -u
PROBLEMS=0
problem() {
	PROBLEMS=$((PROBLEMS + 1))
	printf 'LogisX server check: %s\n' "$1"
}

# certbot renews with a third of a certificate's life left. Under a quarter,
# renewals have been failing for a while.
NOW=$(date +%s)
for cert in /etc/letsencrypt/live/*/fullchain.pem; do
	[ -e "$cert" ] || continue
	name=$(basename "$(dirname "$cert")")
	from=$(openssl x509 -noout -startdate -in "$cert" 2>/dev/null | cut -d= -f2)
	until=$(openssl x509 -noout -enddate -in "$cert" 2>/dev/null | cut -d= -f2)
	if ! from=$(date -d "$from" +%s 2>/dev/null) || ! until=$(date -d "$until" +%s 2>/dev/null) || [ "$until" -le "$from" ]; then
		problem "the certificate of $name can't be read"
	elif [ "$until" -le "$NOW" ]; then
		problem "the certificate of $name has run out"
	elif [ $(((until - NOW) * 4)) -lt $((until - from)) ]; then
		problem "the certificate of $name runs out in $(((until - NOW) / 86400)) days and was not renewed (see: journalctl -u certbot)"
	fi
done
if systemctl is-failed --quiet certbot.service; then
	problem "the last certificate renewal failed (see: journalctl -u certbot)"
fi

for unit in nginx.service fail2ban.service cron.service certbot.timer apt-daily.timer apt-daily-upgrade.timer pm2-@PRODUCTION_ACCOUNT@.service pm2-@STAGING_ACCOUNT@.service; do
	systemctl is-active --quiet "$unit" || problem "$unit is not running"
done
ufw status 2>/dev/null | grep -q '^Status: active' || problem "the firewall is off"
grep -qx 'logisx-chromium (unconfined)' /sys/kernel/security/apparmor/profiles 2>/dev/null \
	|| problem "the PDF browser's safety profile is not loaded"
for uid in @PRODUCTION_UID@ @STAGING_UID@; do
	[ -d "/run/logisx-deploy-$uid" ] || problem "the deploy lock folder /run/logisx-deploy-$uid is missing"
done

# Each app's data is for its own account only.
closed() {
	[ "$(stat -c '%F %a %U:%G' "$1" 2>/dev/null)" = "directory $2 $3:$3" ] || problem "$1 must be a folder of $3 that nobody else can enter (rights $2)"
}
closed /home/@PRODUCTION_ACCOUNT@ 750 @PRODUCTION_ACCOUNT@
closed @PRODUCTION_DIR@ 750 @PRODUCTION_ACCOUNT@
[ ! -e @PRODUCTION_DIR@/backups ] || closed @PRODUCTION_DIR@/backups 700 @PRODUCTION_ACCOUNT@
closed /home/@STAGING_ACCOUNT@ 750 @STAGING_ACCOUNT@
closed @STAGING_DIR@ 750 @STAGING_ACCOUNT@
[ ! -e @STAGING_DIR@/backups ] || closed @STAGING_DIR@/backups 700 @STAGING_ACCOUNT@
for name in @PRODUCTION_ACCOUNT@ @STAGING_ACCOUNT@; do
	[ "$(id -Gn "$name" 2>/dev/null)" = "$name" ] || problem "$name must be in its own group only"
	[ "$(getent group "$name" | cut -d: -f4)" = "" ] || problem "another account is in the group of $name"
done

[ ! -e /run/reboot-required ] || problem "a restart is needed to finish updates; it never happens by itself"
USED=$(df --output=pcent / | tail -n 1 | tr -dc '0-9')
[ "${USED:-100}" -lt 85 ] || problem "the disk is ${USED:-?}% full"

[ "$PROBLEMS" -eq 0 ] || exit 1
echo "LogisX server check: no problems"
