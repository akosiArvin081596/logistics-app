#!/usr/bin/env bash
# Turns an empty Ubuntu 26.04 server into one that can run LogisX production and
# staging. README.md in this folder says how to run it and what to check after.
#
# Without --apply it changes nothing and prints each change it would make. A
# second --apply reports 0 changes. It starts no app, asks for a certificate
# only when told to, and never opens a settings or key file of LogisX.
#
# It refuses (exit 2, nothing changed) any server that isn't the one named in
# --this-server, that is the one named in --old-server, or that holds sites,
# databases or programs it didn't set up itself. Exit 1: a step failed; fix the
# cause and run it again, every step can be repeated.
set -Eeuo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
FILES="$HERE/files"
PROFILE="$HERE/../apparmor/logisx-chromium"

UBUNTU=26.04
NODE_VERSION=v22.23.2
NODE_SHA256=d60acfe00a2932254bb0ad20e01b0d74397a0875595de719654b214f4b03f307
NODE_DIR=/opt/node-$NODE_VERSION-linux-x64
PM2_VERSION=7.1.4
PM2_DIR=/opt/pm2-$PM2_VERSION

# The same numbers on every server, so the deploy lock folders and staging's
# memory group have the same names everywhere.
PRODUCTION_UID=880
STAGING_UID=881
PRODUCTION_DIR=/var/www/logistics-app
STAGING_DIR=/var/www/logisx-staging
SITES=(app.logisx.com:3000 staging-app.logisx.com:3003 staging-logisx.abedubas.dev:3003)

STATE=/var/lib/logisx-setup
RECORD=$STATE/record
LOG=/var/log/logisx-setup.log
SWAP_FILE=/swapfile
SWAP_BYTES=$((4 * 1024 * 1024 * 1024))

PACKAGES=(
	ca-certificates curl xz-utils git rsync cron logrotate openssl python3
	ufw fail2ban unattended-upgrades needrestart apparmor nginx certbot
	# What Chrome needs to print a PDF, and the fonts it prints with.
	fonts-liberation fonts-dejavu-core fonts-noto-color-emoji
	libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64
	libcairo2 libcups2t64 libdbus-1-3 libexpat1 libgbm1 libglib2.0-0t64
	libgtk-3-0t64 libnspr4 libnss3 libpango-1.0-0 libudev1 libvulkan1 libx11-6
	libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0
	libxrandr2
)

usage() {
	cat <<-'TEXT'
		Usage: setup.sh --production-account logisx-prd --staging-account logisx-stg
		                --this-server <address> --old-server <address>
		                [--request-certificate <site> ... --certificate-email <address>]
		                [--apply]

		  --this-server          the address of the server to set up; it must be this one
		  --old-server           the one address that passes visitors on during the move;
		                         "none" once that is over (only on a server set up before)
		  --request-certificate  ask Let's Encrypt for this site's certificate
		  --apply                make the changes; without it they are only printed
	TEXT
}

refuse() {
	printf 'REFUSED: %s\nNothing was changed.\n' "$1" >&2
	exit 2
}
fail() {
	printf 'FAILED: %s\n' "$1" >&2
	exit 1
}

# ------------------------------------------------------------------- inputs
APPLY=0
PRODUCTION_ACCOUNT=""
STAGING_ACCOUNT=""
THIS_SERVER=""
OLD_SERVER=""
CERTIFICATE_EMAIL=""
CERTIFICATE_SITES=" "
while [ $# -gt 0 ]; do
	case "$1" in
		--apply) APPLY=1; shift; continue ;;
		--dry-run) APPLY=0; shift; continue ;;
		--help | -h) usage; exit 0 ;;
		--production-account | --staging-account | --this-server | --old-server | --request-certificate | --certificate-email) ;;
		*) usage >&2; refuse "unknown option: $1" ;;
	esac
	[ $# -ge 2 ] && [ -n "$2" ] && [[ "$2" != -* ]] || refuse "$1 needs a value"
	case "$1" in
		--production-account) PRODUCTION_ACCOUNT=$2 ;;
		--staging-account) STAGING_ACCOUNT=$2 ;;
		--this-server) THIS_SERVER=$2 ;;
		--old-server) OLD_SERVER=$2 ;;
		--certificate-email) CERTIFICATE_EMAIL=$2 ;;
		--request-certificate)
			case " ${SITES[*]%:*} " in
				*" $2 "*) CERTIFICATE_SITES="$CERTIFICATE_SITES$2 " ;;
				*) refuse "--request-certificate: $2 is not one of this server's sites" ;;
			esac ;;
	esac
	shift 2
done

[ -n "$PRODUCTION_ACCOUNT" ] || refuse "no account given: --production-account is required"
[ -n "$STAGING_ACCOUNT" ] || refuse "no account given: --staging-account is required"
# The PDF browser's safety profile and the move scripts know these two names.
# LogisX never runs as root here.
[ "$PRODUCTION_ACCOUNT" = logisx-prd ] || refuse "production runs as logisx-prd and no other account"
[ "$STAGING_ACCOUNT" = logisx-stg ] || refuse "staging runs as logisx-stg and no other account"
[ -n "$THIS_SERVER" ] || refuse "--this-server is required"
[ -n "$OLD_SERVER" ] || refuse "--old-server is required"
ADDRESS_RE='^[0-9A-Fa-f:.]+$'
[[ "$THIS_SERVER" =~ $ADDRESS_RE ]] || refuse "--this-server must be one IP address"
[ "$OLD_SERVER" = none ] || [[ "$OLD_SERVER" =~ $ADDRESS_RE ]] || refuse "--old-server must be one IP address, not a name or a range"
if [ "$CERTIFICATE_SITES" != " " ]; then
	[[ "$CERTIFICATE_EMAIL" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$ ]] || refuse "--request-certificate also needs --certificate-email"
fi

# ------------------------------------------------------- is this the server?
os_field() { [ ! -r /etc/os-release ] || sed -n "s/^$1=\"\{0,1\}\([^\"]*\)\"\{0,1\}\$/\1/p" /etc/os-release; }
[ "$(os_field ID)" = ubuntu ] && [ "$(os_field VERSION_ID)" = "$UBUNTU" ] \
	|| refuse "this needs Ubuntu $UBUNTU, and this is $(os_field PRETTY_NAME | grep . || uname -s)"
[ "$(uname -m)" = x86_64 ] || refuse "this needs an x86_64 server"
[ "$(id -u)" -eq 0 ] || refuse "run it as root"
[ -d /run/systemd/system ] || refuse "systemd isn't running here"
shopt -s inherit_errexit nullglob

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
trap 'echo "FAILED at line $LINENO. Fix the cause and run it again; finished steps stay finished." >&2' ERR
cd /

# One address in its short standard form, as the kernel prints it.
short_address() {
	python3 -I - "$1" <<-'PY'
		import ipaddress, sys
		try:
		    a = ipaddress.ip_address(sys.argv[1])
		except ValueError:
		    sys.exit(1)
		if a.is_loopback or a.is_unspecified or a.is_multicast or a.is_link_local or getattr(a, "ipv4_mapped", None):
		    sys.exit(1)
		print(a)
	PY
}
OWN_ADDRESSES=$(ip -o addr show | awk '{print $4}' | cut -d/ -f1)
THIS_SERVER=$(short_address "$THIS_SERVER") || refuse "--this-server is not an address a server can be reached on"
grep -qxF -- "$THIS_SERVER" <<<"$OWN_ADDRESSES" || refuse "this is not the server named in --this-server"
if [ "$OLD_SERVER" != none ]; then
	OLD_SERVER=$(short_address "$OLD_SERVER") || refuse "--old-server is not an address a server can be reached on"
	! grep -qxF -- "$OLD_SERVER" <<<"$OWN_ADDRESSES" || refuse "this is the server named in --old-server"
fi

# Our own record says an earlier run found this server empty. Without it, even
# LogisX's own names are someone else's work.
OURS=0
[ ! -f "$RECORD" ] || OURS=1
[ "$OLD_SERVER" != none ] || [ "$OURS" = 1 ] || refuse "--old-server none is only for a server this script has set up before"

FOREIGN=()
foreign() { FOREIGN+=("$1"); }
is_site() { case " ${SITES[*]%:*} " in *" $1 "*) return 0 ;; esac; return 1; }

find_foreign() {
	local path name user pid line

	for path in /etc/nginx/sites-enabled/* /etc/nginx/conf.d/*; do
		name=$(basename "$path")
		if [ "$name" = default ] && [ "$(readlink -f "$path")" = /etc/nginx/sites-available/default ]; then continue; fi
		if [ "$OURS" = 1 ] && { is_site "$name" || [[ "$name" == logisx-* ]]; }; then continue; fi
		foreign "a site or setting of nginx: $name"
	done
	for path in /var/www/* /var/www/html/*; do
		case "$path" in
			/var/www/html | /var/www/html/index.html | /var/www/html/index.nginx-debian.html) continue ;;
			"$PRODUCTION_DIR" | "$STAGING_DIR" | /var/www/letsencrypt) [ "$OURS" = 0 ] || continue ;;
		esac
		foreign "a folder or file of a site: $path"
	done
	for path in /etc/letsencrypt/live/*; do
		name=$(basename "$path")
		[ "$name" != README ] || continue
		if [ "$OURS" = 1 ] && is_site "$name"; then continue; fi
		foreign "a certificate: $name"
	done
	while read -r name; do
		foreign "a program: $name"
	done < <(dpkg-query -W -f '${db:Status-Status} ${Package}\n' \
		| sed -n 's/^installed //p' \
		| grep -E '^(apache2|caddy|lighttpd|haproxy|varnish|mysql-server.*|mariadb-server.*|percona-server.*|postgresql(-[0-9]+)?|mongodb.*|mongod|redis-server|valkey-server|memcached|docker-ce|docker\.io|moby-engine|containerd(\.io)?|podman|php.*-fpm|nodejs|iptables-persistent)$' || true)
	for path in /var/lib/mysql /var/lib/postgresql /var/lib/mongodb /var/lib/redis /var/lib/docker; do
		[ ! -d "$path" ] || [ -z "$(ls -A "$path")" ] || foreign "stored data: $path"
	done
	# An older Node or pm2 of ours stays after a change of version: a running app may still use it.
	for path in /opt/node* /opt/pm2* "$SWAP_FILE" /home/"$PRODUCTION_ACCOUNT" /home/"$STAGING_ACCOUNT"; do
		[ -e "$path" ] || continue
		case "$path" in
			/opt/node22 | /opt/node-v*-linux-x64 | /opt/pm2-*) ;;
			/opt/*) foreign "another Node or pm2: $path"; continue ;;
		esac
		[ "$OURS" = 1 ] || foreign "LogisX's own name, not made by this script: $path"
	done
	for name in node npm npx pm2; do
		path=/usr/local/bin/$name
		[ -e "$path" ] || [ -L "$path" ] || continue
		if [ "$OURS" = 1 ] && [[ "$(readlink "$path")" == /opt/* ]]; then continue; fi
		foreign "another Node or pm2: $path"
	done
	for name in "$PRODUCTION_ACCOUNT:$PRODUCTION_UID" "$STAGING_ACCOUNT:$STAGING_UID"; do
		user=$(id -nu "${name#*:}" 2>/dev/null || true)
		if [ -n "$user" ] && [ "$user" != "${name%:*}" ]; then foreign "account number ${name#*:} belongs to $user"; fi
		if id "${name%:*}" >/dev/null 2>&1; then
			[ "$OURS" = 1 ] || foreign "an account not made by this script: ${name%:*}"
			[ "$(id -u "${name%:*}")" = "${name#*:}" ] || foreign "${name%:*} has another account number than ${name#*:}"
		fi
		while IFS=: read -r user _ line _; do
			[ "$OURS" = 1 ] && [ "$user:$line" = "$name" ] || foreign "a group: $user, number $line"
		done < <(getent group "${name%:*}" "${name#*:}" || true)
	done

	[ ! -e /root/.pm2 ] || foreign "pm2 of root"
	while read -r user line; do
		case "$line" in PM2\ v*) ;; *) continue ;; esac
		if [ "$OURS" = 1 ] && { [ "$user" = "$PRODUCTION_ACCOUNT" ] || [ "$user" = "$STAGING_ACCOUNT" ]; }; then continue; fi
		foreign "pm2 of $user"
	done < <(ps -eo user:32=,args=)
	for path in /var/spool/cron/crontabs/*; do foreign "scheduled jobs of $(basename "$path")"; done
	for path in /etc/cron.d/*; do
		[ "$(basename "$path")" != logisx-backup ] || [ "$OURS" = 0 ] || continue
		dpkg-query -S "$path" >/dev/null 2>&1 || foreign "scheduled jobs: $path"
	done
	# Programs that answer the outside. What listens on the server itself only can't be reached,
	# but on 80 or 443 it would keep nginx from taking the port.
	while read -r _ _ _ name _ line; do
		case "$name" in
			*:80 | *:443) ;;
			127.* | \[::1\]:* | \[::ffff:127.*) continue ;;
		esac
		user=$(sed -n 's/^users:(("\([^"]*\)".*/\1/p' <<<"$line")
		pid=$(sed -n 's/^[^,]*,pid=\([0-9]*\).*/\1/p' <<<"$line")
		case "$user" in sshd* | systemd* | nginx) continue ;; esac
		if [ "$OURS" = 1 ] && [ -n "$pid" ]; then
			case "$(stat -c %U "/proc/$pid" 2>/dev/null || true)" in "$PRODUCTION_ACCOUNT" | "$STAGING_ACCOUNT") continue ;; esac
		fi
		foreign "a program that answers on ${name##*:}: ${user:-unknown}"
	done < <(ss -Hltnp)
	if command -v ufw >/dev/null; then
		while read -r line; do
			case "$line" in "ufw allow 22/tcp" | "ufw allow 80/tcp" | "ufw allow 443/tcp") ;; *) foreign "a firewall rule: $line" ;; esac
		done < <(ufw show added 2>/dev/null | grep '^ufw ' || true)
	fi
}
find_foreign
if [ ${#FOREIGN[@]} -gt 0 ]; then
	printf 'Found on this server, and not set up by this script:\n' >&2
	printf '  - %s\n' "${FOREIGN[@]}" | sort -u >&2
	refuse "this server is not empty"
fi

# Nobody may be locked out: root signs in with a key before passwords go off.
# A key that only runs a fixed command (cloud images do this) opens no shell.
sign_in_ready() {
	local path=/root/.ssh/authorized_keys part settings
	# Ubuntu starts ssh, and makes this folder, at the first sign-in.
	[ -d /run/sshd ] || refuse "ssh hasn't started yet: sign in by ssh once, then run this again"
	settings=$(sshd -T -C user=root,host=localhost,addr=127.0.0.1 2>/dev/null) || refuse "ssh isn't running, or its settings are not valid"
	grep -qx 'port 22' <<<"$settings" && [ "$(grep -c '^port ' <<<"$settings")" = 1 ] || refuse "ssh is not on port 22 alone"
	grep -q '^authorizedkeysfile .*\.ssh/authorized_keys' <<<"$settings" || refuse "ssh reads its keys from an unexpected place"
	[ -n "$(ss -Hltn 'sport = :22')" ] || refuse "nothing answers on port 22"
	[ -f "$path" ] || refuse "root has no sign-in key; passwords are about to be switched off"
	for part in /root /root/.ssh "$path"; do
		[ "$(stat -Lc %U "$part")" = root ] && [ -z "$(find -L "$part" -maxdepth 0 -perm /022)" ] \
			|| refuse "ssh would ignore root's sign-in key: $part belongs to, or can be changed by, another account"
	done
	grep -vE '^[[:space:]]*(#|$)|command=' "$path" | ssh-keygen -lf - >/dev/null 2>&1 \
		|| refuse "root has no valid sign-in key; passwords are about to be switched off"
}
sign_in_ready

# --------------------------------------------------------------- the tools
CHANGES=0
SAME=0
MISSING=()
PENDING=""
missing() { MISSING+=("$1"); }
same() {
	SAME=$((SAME + 1))
	printf '  unchanged     %s\n' "$1"
}
# Prints one change; true when it is to be made now.
change() {
	CHANGES=$((CHANGES + 1))
	if [ "$APPLY" = 1 ]; then printf '  change        %s\n' "$1"; else printf '  would change  %s\n' "$1"; fi
	[ "$APPLY" = 1 ]
}
step() { printf '\n%s\n' "$1"; }
# Other programs' output goes to a log that only root can read.
run() { "$@" >>"$LOG" 2>&1 || fail "$1 failed; see the end of $LOG"; }
as_account() { runuser -u "$1" -- "${@:2}"; }

# A service that still has to load its new files. Kept on disk, so a run that
# stops between writing and loading is finished by the next one.
pending() { [ -e "$STATE/pending-$1" ]; }
loaded() { rm -f "$STATE/pending-$1"; }

# put_file <template> <path> <mode> <label>: root's file, as in files/.
put_file() {
	local from=$1 path=$2 mode=$3 label=$4 want="$WORK/want" beside
	sed -e "s|@PRODUCTION_ACCOUNT@|$PRODUCTION_ACCOUNT|g" -e "s|@STAGING_ACCOUNT@|$STAGING_ACCOUNT|g" \
		-e "s|@PRODUCTION_UID@|$PRODUCTION_UID|g" -e "s|@STAGING_UID@|$STAGING_UID|g" \
		-e "s|@PRODUCTION_DIR@|$PRODUCTION_DIR|g" -e "s|@STAGING_DIR@|$STAGING_DIR|g" \
		-e "s|@OLD_SERVER@|$OLD_SERVER|g" \
		-e "s|@ACCOUNT@|${ACCOUNT:-}|g" -e "s|@SLICE@|${SLICE:-}|g" \
		-e "s|@SITE@|${SITE:-}|g" -e "s|@PORT@|${PORT:-}|g" "$from" >"$want"
	! grep -qE '@[A-Z_]+@' "$want" || fail "$label: a name in $from was not filled in"
	[ ! -L "$path" ] || fail "$path is a link; a plain file belongs there"
	if [ -f "$path" ] && cmp -s "$want" "$path" && [ "$(stat -c '%a %U:%G' "$path")" = "$mode root:root" ]; then
		same "$label"
	elif change "$label: $path"; then
		[ -z "$PENDING" ] || touch "$STATE/pending-$PENDING"
		mkdir -p "$(dirname "$path")"
		beside=$(mktemp "$(dirname "$path")/.logisx.XXXXXX")
		cat "$want" >"$beside"
		chmod "$mode" "$beside"
		mv -f "$beside" "$path"
	fi
}
remove_file() {
	if [ ! -e "$1" ] && [ ! -L "$1" ]; then return 0; fi
	if change "$2: remove $1"; then
		[ -z "$PENDING" ] || touch "$STATE/pending-$PENDING"
		rm "$1"
	fi
}
put_link() {
	if [ "$(readlink "$1" 2>/dev/null || true)" = "$2" ]; then
		same "$3"
	elif change "$3: $1 points to $2"; then
		[ -z "$PENDING" ] || touch "$STATE/pending-$PENDING"
		ln -sfn "$2" "$1"
	fi
}
# A folder whose parent only root can change.
put_folder() {
	local path=$1 mode=$2 owner=$3 label=$4
	if [ "$(stat -c '%F %a %U:%G' "$path" 2>/dev/null || true)" = "directory $mode $owner:$owner" ]; then
		same "$label"
	elif change "$label: $path"; then
		[ ! -L "$path" ] || fail "$path is a link; a folder belongs there"
		install -d -m "$mode" -o "$owner" -g "$owner" "$path"
	fi
}
# Inside an account's own folders everything is done as that account: root
# following a link placed there could be led anywhere.
put_own_folder() {
	local account=$1 path=$2 mode=$3 label=$4
	if id "$account" >/dev/null 2>&1 && [ "$(as_account "$account" stat -c '%F %a %U' "$path" 2>/dev/null || true)" = "directory $mode $account" ]; then
		same "$label"
	elif change "$label: $path"; then
		as_account "$account" install -d -m "$mode" "$path"
	fi
}
enable_unit() {
	if systemctl is-enabled --quiet "$1" 2>/dev/null && systemctl is-active --quiet "$1"; then
		same "$1 runs, and starts with the server"
	elif change "$1: start it, now and with the server"; then
		run systemctl enable --now "$1"
	fi
}

# --------------------------------------------------------------- the steps
# apt's own lock timeout covers installing, not the package lists: there it gives up at once.
update_lists() {
	local tries=0
	until LC_ALL=C apt-get update >"$WORK/update" 2>&1; do
		cat "$WORK/update" >>"$LOG"
		grep -qE '^E: (Could not get lock|Unable to lock directory)' "$WORK/update" || fail "apt-get update failed; see the end of $LOG"
		tries=$((tries + 1))
		[ "$tries" -lt 180 ] || fail "the package lists are still held after 15 minutes by another program; run this again once it has ended"
		[ "$tries" -gt 1 ] || echo "  waiting       another program is using the package lists"
		sleep 5
	done
	cat "$WORK/update" >>"$LOG"
}

base() {
	step "Packages, clock and updates"
	local package absent=()
	for package in "${PACKAGES[@]}"; do
		[ "$(dpkg-query -W -f '${db:Status-Status}' "$package" 2>/dev/null || true)" = installed ] || absent+=("$package")
	done
	if [ ${#absent[@]} -eq 0 ]; then
		same "${#PACKAGES[@]} packages"
	elif change "install ${#absent[@]} packages: ${absent[*]}"; then
		update_lists
		# --no-remove: a package that would push another one out is a stop. A new server is often
		# busy with its own updates, so this waits for them.
		run env DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1 apt-get install -y --no-install-recommends --no-remove \
			-o DPkg::Lock::Timeout=900 \
			-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold "${absent[@]}"
	fi
	case "$(timedatectl show -p Timezone --value)" in
		UTC | Etc/UTC) same "the clock is on UTC" ;;
		*) if change "the clock: to UTC"; then run timedatectl set-timezone Etc/UTC; fi ;;
	esac
	# 52 sorts after Ubuntu's own 20 and 50, and the last value wins.
	put_file "$FILES/apt-updates.conf" /etc/apt/apt.conf.d/52logisx-updates 644 "security updates by themselves, no restart by itself"
	put_file "$FILES/needrestart.conf" /etc/needrestart/conf.d/logisx.conf 644 "updates don't restart LogisX"
	enable_unit apt-daily.timer
	enable_unit apt-daily-upgrade.timer
}

firewall() {
	step "Firewall"
	local port rules="" status=""
	if command -v ufw >/dev/null; then
		rules=$(ufw show added 2>/dev/null || true)
		status=$(ufw status verbose)
	fi
	# Before the ports: without IPv6, ufw opens them for IPv4 only.
	if grep -qx 'IPV6=yes' /etc/default/ufw 2>/dev/null; then
		same "the firewall covers IPv6"
	else
		if change "the firewall covers IPv6"; then
			sed -i 's/^IPV6=.*/IPV6=yes/' /etc/default/ufw
			grep -qx 'IPV6=yes' /etc/default/ufw || echo 'IPV6=yes' >>/etc/default/ufw
			# Only a reload tells a firewall that is on. Until then it lets no IPv6 in, so this closes nothing.
			if grep -q '^Status: active' <<<"$status"; then run ufw reload; fi
		fi
		rules=""
	fi
	# 22 comes first: it is allowed before anything is closed or switched on.
	for port in 22 80 443; do
		if grep -qx "ufw allow $port/tcp" <<<"$rules"; then
			same "port $port is open"
		elif change "open port $port, IPv4 and IPv6"; then
			run ufw allow "$port/tcp"
		fi
	done
	if grep -q '^Status: active' <<<"$status" && grep -q '^Default: deny (incoming), allow (outgoing)' <<<"$status"; then
		same "every other port is closed"
	elif change "close every other port and switch the firewall on"; then
		ufw show added 2>/dev/null | grep -qx 'ufw allow 22/tcp' || fail "port 22 is not open in the new rules; the firewall stays as it is"
		run ufw default deny incoming
		run ufw default allow outgoing
		run ufw --force enable
	fi
	PENDING=fail2ban
	put_file "$FILES/fail2ban.conf" /etc/fail2ban/jail.d/logisx.conf 644 "fail2ban watches sign-ins"
	PENDING=""
	enable_unit fail2ban.service
	if pending fail2ban; then
		run systemctl restart fail2ban.service
		loaded fail2ban
	fi
}

# What sshd would do for this account, whatever file says so.
keys_only() {
	local settings wanted
	settings=$(sshd -T -C "user=$1,host=localhost,addr=127.0.0.1" 2>>"$LOG") || return 1
	for wanted in 'pubkeyauthentication yes' 'passwordauthentication no' 'kbdinteractiveauthentication no' 'permitemptypasswords no'; do
		grep -qx "$wanted" <<<"$settings" || return 1
	done
	grep -qxE 'permitrootlogin (prohibit-password|without-password)' <<<"$settings"
}
sign_in() {
	step "Sign-in with keys only"
	local path=/etc/ssh/sshd_config.d/00-logisx.conf before="$WORK/ssh-before"
	if [ "$APPLY" = 1 ] && [ -f "$path" ]; then cp -p "$path" "$before"; fi
	PENDING=ssh
	put_file "$FILES/ssh/logisx.conf" "$path" 644 "keys only"
	PENDING=""
	[ "$APPLY" = 1 ] || return 0
	if ! sshd -t >>"$LOG" 2>&1 || ! keys_only root || ! keys_only "$PRODUCTION_ACCOUNT" || ! keys_only "$STAGING_ACCOUNT"; then
		if [ -f "$before" ]; then cp -p "$before" "$path"; else rm -f "$path"; fi
		fail "ssh would not end up with keys only; its settings are back as they were, and nothing was loaded"
	fi
	if pending ssh; then
		run systemctl try-reload-or-restart ssh.service
		loaded ssh
	fi
}

account() {
	local name=$1 uid=$2 folder=$3
	if id "$name" >/dev/null 2>&1; then
		same "account $name"
	elif change "account $name, number $uid, without a password"; then
		getent group "$name" >/dev/null || run groupadd --system --gid "$uid" "$name"
		run useradd --system --uid "$uid" --gid "$name" --create-home --home-dir "/home/$name" --shell /bin/bash "$name"
	fi
	if [ "$(passwd -S "$name" 2>/dev/null | cut -d' ' -f2)" = L ]; then
		same "$name has no password"
	elif change "$name has no password"; then
		run passwd -l "$name"
	fi
	put_folder "/home/$name" 750 "$name" "$name's home, closed to others"
	put_folder "$folder" 750 "$name" "$name's app folder, closed to others"
	put_own_folder "$name" "/home/$name/.ssh" 700 "$name's folder for sign-in keys"
	put_own_folder "$name" "/home/$name/.cache" 700 "$name's cache folder"
	put_own_folder "$name" "/home/$name/.cache/puppeteer" 700 "$name's folder for the PDF browser"
}
accounts() {
	step "Accounts and folders"
	put_folder /var/www 755 root "the folder of the apps"
	account "$PRODUCTION_ACCOUNT" "$PRODUCTION_UID" "$PRODUCTION_DIR"
	account "$STAGING_ACCOUNT" "$STAGING_UID" "$STAGING_DIR"
	put_file "$FILES/tmpfiles.conf" /etc/tmpfiles.d/logisx-deploy.conf 644 "the deploy lock folders come back after a restart"
	local pair
	for pair in "$PRODUCTION_ACCOUNT:$PRODUCTION_UID" "$STAGING_ACCOUNT:$STAGING_UID"; do
		if [ "$(stat -c '%F %a %U' "/run/logisx-deploy-${pair#*:}" 2>/dev/null || true)" = "directory 700 ${pair%:*}" ]; then
			same "${pair%:*}'s deploy lock folder"
		elif change "${pair%:*}'s deploy lock folder: /run/logisx-deploy-${pair#*:}"; then
			run systemd-tmpfiles --create /etc/tmpfiles.d/logisx-deploy.conf
		fi
	done
}

memory() {
	step "Memory"
	if [ "$(stat -c '%F %s %a %U' "$SWAP_FILE" 2>/dev/null || true)" = "regular file $SWAP_BYTES 600 root" ] \
		&& [ "$(blkid -p -s TYPE -o value "$SWAP_FILE")" = swap ]; then
		same "4 GB swap file"
	elif change "4 GB swap file: $SWAP_FILE"; then
		[ "$(df --output=avail -B1 / | tail -n 1)" -gt $((SWAP_BYTES * 2)) ] || fail "too little free disk for the swap file"
		swapoff "$SWAP_FILE" 2>/dev/null || true
		rm -f "$SWAP_FILE"
		(umask 077 && run fallocate -l "$SWAP_BYTES" "$SWAP_FILE")
		run mkswap "$SWAP_FILE"
	fi
	if swapon --show=NAME --noheadings | grep -qx "$SWAP_FILE"; then
		same "the swap file is in use"
	elif change "use the swap file"; then
		run swapon "$SWAP_FILE"
	fi
	if grep -q "^$SWAP_FILE " /etc/fstab; then
		same "the swap file is used after a restart"
	elif change "use the swap file after a restart: /etc/fstab"; then
		printf '%s none swap sw 0 0\n' "$SWAP_FILE" >>/etc/fstab
	fi
	PENDING=systemd
	put_file "$FILES/systemd/staging-memory.conf" "/etc/systemd/system/user-$STAGING_UID.slice.d/50-logisx.conf" 644 "staging's memory limit"
	PENDING=""
	reload_systemd
}
reload_systemd() {
	if pending systemd; then
		run systemctl daemon-reload
		loaded systemd
	fi
}

node() {
	step "Node"
	if [ "$("$NODE_DIR/bin/node" --version 2>/dev/null || true)" = "$NODE_VERSION" ]; then
		same "Node $NODE_VERSION"
	elif change "Node $NODE_VERSION, official package, checksum verified: $NODE_DIR"; then
		local archive="node-$NODE_VERSION-linux-x64.tar.xz" unpack
		run curl -fsS --proto '=https' --tlsv1.2 --retry 3 -o "$WORK/$archive" "https://nodejs.org/dist/$NODE_VERSION/$archive"
		echo "$NODE_SHA256  $WORK/$archive" | sha256sum -c - >>"$LOG" 2>&1 || fail "the Node package does not have the expected checksum; it was not used"
		unpack=$(mktemp -d /opt/.logisx-node.XXXXXX)
		run tar -xJf "$WORK/$archive" -C "$unpack" --no-same-owner
		rm -rf "$NODE_DIR"
		mv "$unpack/node-$NODE_VERSION-linux-x64" "$NODE_DIR"
		rmdir "$unpack"
	fi
	put_link /opt/node22 "$NODE_DIR" "the folder both apps run Node from"
	# Deploys sign in without a login shell and call these by their bare name.
	local name
	for name in node npm npx; do put_link "/usr/local/bin/$name" "/opt/node22/bin/$name" "the command $name"; done
}

# Its own step, so another version is one number here and the two files in files/pm2.
process_manager() {
	step "pm2"
	local unpack pair
	if [ -f "$PM2_DIR/node_modules/pm2/bin/pm2" ] && cmp -s "$FILES/pm2/package-lock.json" "$PM2_DIR/package-lock.json"; then
		same "pm2 $PM2_VERSION"
	elif change "pm2 $PM2_VERSION, every part's checksum verified: $PM2_DIR"; then
		unpack=$(mktemp -d /opt/.logisx-pm2.XXXXXX)
		cp "$FILES/pm2/package.json" "$FILES/pm2/package-lock.json" "$unpack/"
		run env PATH="/opt/node22/bin:$PATH" HOME="$WORK" npm ci --prefix "$unpack" --ignore-scripts --omit=dev --no-audit --no-fund
		chmod -R u=rwX,go=rX "$unpack"
		rm -rf "$PM2_DIR"
		mv "$unpack" "$PM2_DIR"
	fi
	put_link /usr/local/bin/pm2 "$PM2_DIR/node_modules/pm2/bin/pm2" "the command pm2"
	# A changed unit is read, and used from the next start: restarting pm2 would restart LogisX.
	PENDING=systemd
	for pair in "$PRODUCTION_ACCOUNT:system.slice" "$STAGING_ACCOUNT:user-$STAGING_UID.slice"; do
		ACCOUNT=${pair%:*}
		SLICE=${pair#*:}
		put_file "$FILES/systemd/pm2.service" "/etc/systemd/system/pm2-$ACCOUNT.service" 644 "pm2 for $ACCOUNT"
	done
	ACCOUNT="" SLICE=""
	PENDING=""
	reload_systemd
	# Each starts with an empty list: no app runs until someone adds it.
	enable_unit "pm2-$PRODUCTION_ACCOUNT.service"
	enable_unit "pm2-$STAGING_ACCOUNT.service"
}

pdf_browser() {
	step "PDF browser"
	PENDING=apparmor
	put_file "$PROFILE" /etc/apparmor.d/logisx-chromium 644 "its safety profile"
	PENDING=""
	if grep -qx 'logisx-chromium (unconfined)' /sys/kernel/security/apparmor/profiles 2>/dev/null && ! pending apparmor; then
		same "the profile is loaded"
	elif change "load the profile"; then
		run apparmor_parser -r /etc/apparmor.d/logisx-chromium
		grep -qx 'logisx-chromium (unconfined)' /sys/kernel/security/apparmor/profiles || fail "the PDF browser's profile did not load"
		loaded apparmor
	fi
}

has_certificate() { [ -e "/etc/letsencrypt/live/$1/fullchain.pem" ] && [ -e "/etc/letsencrypt/live/$1/privkey.pem" ]; }
# `systemctl reload` ends well even when nginx keeps its old settings: only new workers prove
# the new ones are in use. nginx says why not in its own error log.
reload_nginx() {
	systemctl is-active --quiet nginx.service || return 0
	local errors=/var/log/nginx/error.log master before size=0 _
	master=$(systemctl show -p MainPID --value nginx.service)
	before=$(pgrep -P "$master" | sort)
	[ ! -f "$errors" ] || size=$(stat -c %s "$errors")
	systemctl reload nginx.service >>"$LOG" 2>&1 || return 1
	for _ in $(seq 1 50); do
		[ -z "$(comm -13 <(echo "$before") <(pgrep -P "$master" | sort))" ] || return 0
		sleep 0.2
	done
	tail -c "+$((size + 1))" "$errors" >>"$LOG" 2>/dev/null || true
	return 1
}

web_server() {
	step "nginx"
	local pair log
	if command -v nginx >/dev/null; then
		nginx -V 2>&1 | grep -q -- --with-http_realip_module || fail "this nginx can't take a visitor's address from another server"
	fi
	if [ "$APPLY" = 1 ]; then
		rm -rf "$WORK/nginx-before"
		cp -a /etc/nginx "$WORK/nginx-before"
	fi
	PENDING=nginx
	put_file "$FILES/nginx/timing-log.conf" /etc/nginx/conf.d/logisx-timing-log.conf 644 "the timing log's format"
	if [ "$OLD_SERVER" = none ]; then
		remove_file /etc/nginx/conf.d/logisx-visitor-address.conf "no other server is believed about a visitor's address"
	else
		put_file "$FILES/nginx/visitor-address.conf" /etc/nginx/conf.d/logisx-visitor-address.conf 644 "visitors' real address, from one server only"
	fi
	put_file "$FILES/nginx/unknown-names.conf" /etc/nginx/sites-available/logisx-unknown-names 644 "no answer for unknown names"
	put_link /etc/nginx/sites-enabled/logisx-unknown-names ../sites-available/logisx-unknown-names "unknown names: on"
	remove_file /etc/nginx/sites-enabled/default "nginx's example site"
	for pair in "${SITES[@]}"; do
		SITE=${pair%:*}
		PORT=${pair#*:}
		if has_certificate "$SITE"; then
			put_file "$FILES/nginx/site.conf" "/etc/nginx/sites-available/$SITE" 644 "$SITE, with HTTPS"
		else
			put_file "$FILES/nginx/site-before-certificate.conf" "/etc/nginx/sites-available/$SITE" 644 "$SITE, certificate check only"
		fi
		put_link "/etc/nginx/sites-enabled/$SITE" "../sites-available/$SITE" "$SITE: on"
		log="/var/log/nginx/$SITE.timing.log"
		if [ -f "$log" ]; then
			same "$SITE's timing log"
		elif change "$SITE's timing log: $log"; then
			install -m 640 -o www-data -g adm /dev/null "$log"
		fi
	done
	SITE="" PORT=""
	PENDING=""
	if pending nginx; then
		if ! nginx -t >>"$LOG" 2>&1 || ! reload_nginx; then
			rsync -a --delete "$WORK/nginx-before/" /etc/nginx/
			fail "nginx refused its new settings; they are back as they were. See the end of $LOG"
		fi
		loaded nginx
	fi
	enable_unit nginx.service
}

certificates() {
	step "Certificates"
	local site asked=0
	put_folder /var/www/letsencrypt 755 root "the folder of the certificate check"
	put_file "$FILES/certificate-renewed.sh" /etc/letsencrypt/renewal-hooks/deploy/logisx-nginx 755 "nginx loads a renewed certificate"
	enable_unit certbot.timer
	for site in $CERTIFICATE_SITES; do
		if has_certificate "$site"; then
			same "$site has its certificate"
		elif change "ask Let's Encrypt for $site's certificate"; then
			run certbot certonly --webroot -w /var/www/letsencrypt -d "$site" --cert-name "$site" \
				--non-interactive --agree-tos --email "$CERTIFICATE_EMAIL"
			asked=1
		fi
	done
	if [ "$asked" = 1 ]; then web_server; fi
}

backups_and_logs() {
	step "Backups and log files"
	put_file "$FILES/backup.cron" /etc/cron.d/logisx-backup 644 "production's nightly backup, 02:00 UTC"
	enable_unit cron.service
	local folder="$PRODUCTION_DIR/backups" switch="$PRODUCTION_DIR/backups/.trees-enabled"
	# git needs an empty app folder for the first copy of the code, so these two
	# wait for it.
	if [ -d "$PRODUCTION_DIR/.git" ]; then
		put_own_folder "$PRODUCTION_ACCOUNT" "$folder" 700 "production's backups, closed to others"
		if [ "$(as_account "$PRODUCTION_ACCOUNT" stat -c '%F %a' "$switch" 2>/dev/null || true)" = "regular file 600" ] \
			&& [ "$(as_account "$PRODUCTION_ACCOUNT" cat "$switch")" = "keep=30" ]; then
			same "the nightly copy of the upload folders is on, 30 nights"
		elif change "the nightly copy of the upload folders: on, 30 nights"; then
			# shellcheck disable=SC2016  # the account's own shell expands $1
			as_account "$PRODUCTION_ACCOUNT" bash -c 'umask 077 && rm -f "$1" && echo keep=30 >"$1"' - "$switch"
		fi
	else
		missing "the nightly copy of production's upload folders: run this again once the code is there"
	fi
	put_file "$FILES/logrotate.conf" /etc/logrotate.d/logisx 644 "size limits for log files"
	PENDING=systemd
	put_file "$FILES/systemd/logrotate-hourly.conf" /etc/systemd/system/logrotate.timer.d/50-logisx.conf 644 "log sizes are looked at every hour"
	PENDING=journald
	put_file "$FILES/systemd/journald.conf" /etc/systemd/journald.conf.d/50-logisx.conf 644 "a size limit for the system's log"
	PENDING=""
	if pending systemd; then
		reload_systemd
		run systemctl restart logrotate.timer
	fi
	enable_unit logrotate.timer
	if pending journald; then
		run systemctl restart systemd-journald.service
		loaded journald
	fi
}

daily_check() {
	step "Daily check"
	put_file "$FILES/server-check.sh" /usr/local/sbin/logisx-server-check 755 "the check"
	put_file "$FILES/motd.sh" /etc/update-motd.d/95-logisx 755 "its result at sign-in"
	PENDING=systemd
	put_file "$FILES/systemd/logisx-server-check.service" /etc/systemd/system/logisx-server-check.service 644 "the check as a service"
	put_file "$FILES/systemd/logisx-server-check.timer" /etc/systemd/system/logisx-server-check.timer 644 "the check, every day"
	PENDING=""
	reload_systemd
	enable_unit logisx-server-check.timer
}

# ------------------------------------------------------ what is still missing
# Looks at a file's type, owner and rights. It never opens one.
private_file() {
	local path=$1 owner=$2 modes=$3 label=$4 is
	is=$(stat -c '%F|%U|%a' "$path" 2>/dev/null || true)
	case "$is" in
		"") missing "$label: not there ($path)" ;;
		"regular file|$owner|"*)
			case " $modes " in
				*" ${is##*|} "*) printf '  in place      %s\n' "$label" ;;
				*) missing "$label: others may reach it, its rights are ${is##*|} ($path)" ;;
			esac ;;
		*) missing "$label: it must be a plain file that belongs to $owner ($path)" ;;
	esac
}
still_missing() {
	step "Code, settings and keys (never opened)"
	local app name folder label pair
	for app in "production|$PRODUCTION_ACCOUNT|$PRODUCTION_DIR" "staging|$STAGING_ACCOUNT|$STAGING_DIR"; do
		IFS='|' read -r label name folder <<<"$app"
		if [ -d "$folder/.git" ]; then printf '  in place      %s\n' "$label's code"; else missing "$label's code: not there ($folder)"; fi
		private_file "$folder/.env" "$name" "600 400" "$label's settings file"
		private_file "$folder/service-account-key.json" "$name" "600 400" "$label's Google key file"
		private_file "/home/$name/.ssh/authorized_keys" "$name" "600 400 644" "$name's sign-in keys, for deploys"
		if [ -e "/home/$name/.pm2/dump.pm2" ]; then
			printf '  in place      %s\n' "$label's saved pm2 list"
		else
			missing "$label in pm2's list: only the move's start script adds it (scripts/deploy/move-server/SWITCH.md), and deploys come after that"
		fi
	done
	for pair in "${SITES[@]}"; do
		has_certificate "${pair%:*}" || missing "${pair%:*}'s certificate"
	done
	if [ -e /run/reboot-required ]; then missing "a restart of the server, to finish updates; it never happens by itself"; fi
}

# ---------------------------------------------------------------------- run
if [ "$APPLY" = 1 ]; then
	exec 9>/run/logisx-setup.lock
	flock -n 9 || refuse "another run of this script is still working"
	(umask 077 && mkdir -p "$STATE" && touch "$LOG")
	chmod 700 "$STATE"
	chmod 600 "$LOG"
	[ "$OURS" = 1 ] || printf 'Set up by LogisX scripts/deploy/new-server/setup.sh. This server was empty before.\n' >"$RECORD"
	printf '\n==== %s\n' "$(date -u +%FT%TZ)" >>"$LOG"
	echo "Setting up this server."
else
	echo "Dry run: nothing is changed."
fi

base
firewall
accounts
sign_in
memory
node
process_manager
pdf_browser
web_server
certificates
backups_and_logs
daily_check
still_missing

printf '\n'
if [ "$APPLY" = 1 ]; then printf 'Changed: %d\n' "$CHANGES"; else printf 'Would change: %d\n' "$CHANGES"; fi
printf 'Unchanged: %d\n' "$SAME"
printf 'Still missing: %d\n' "${#MISSING[@]}"
if [ ${#MISSING[@]} -gt 0 ]; then printf '  - %s\n' "${MISSING[@]}"; fi
