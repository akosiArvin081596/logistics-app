#!/bin/bash
# Prints this GitHub runner's public IP and its route to the VPS, which the
# hosting company asks for when a runner cannot connect. Runs ON THE GITHUB
# RUNNER, as the last step of a job that has already failed and whose
# ssh-retry.sh left its note. See .github/workflows/README.md, "Runner trace".
#
# Usage: HOST=<the VPS> trace-path.sh
#
# ⚠️ It always exits 0 and prints nothing GitHub turns into an error annotation:
# deploy-rerun.yml re-runs a deploy only when "never connected" is its only error.
# ⚠️ The log is public. SERVER stands in for the VPS's address, and no route is
# printed if the address is still in the text after that.
#
# TRACE_LIMIT_S overrides the seconds it may take in all. Tests only.
set -uo pipefail
trap 'exit 0' EXIT

LIMIT_S=${TRACE_LIMIT_S:-45}
HOST=${HOST:-}
IPV4='^[0-9]{1,3}(\.[0-9]{1,3}){3}$'

# Runs a command for at most $1 seconds, or what is left of the limit. The 2 s
# held back cover the KILL after an ignored TERM, and SECONDS being whole.
bounded() {
	local most=$1 left=$((LIMIT_S - SECONDS - 2))
	shift
	[ "$left" -lt "$most" ] && most=$left
	[ "$most" -ge 1 ] || return 124
	timeout -k 1 "$most" "$@" </dev/null
}

echo "trace started: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
ip=$(bounded 10 curl -fsS --max-time 10 https://checkip.amazonaws.com 2>/dev/null)
[[ "$ip" =~ $IPV4 ]] || ip="not available"
echo "runner public IP: $ip"

# What must not be printed: the address as the secret gives it and, when that
# is a name, every address the name has.
secrets=("$HOST")
target=""
if [[ "$HOST" =~ $IPV4 ]]; then
	target=$HOST
elif [[ "$HOST" =~ ^[A-Za-z0-9][A-Za-z0-9.-]*$ ]]; then
	while read -r address _; do
		[ -n "$address" ] || continue
		secrets+=("$address")
		if [ -z "$target" ] && [[ "$address" =~ $IPV4 ]]; then target=$address; fi
	done < <(bounded 5 getent ahosts "$HOST" 2>/dev/null)
fi
if [ -z "$target" ]; then
	echo "route not recorded: no IPv4 address for the server"
	exit
fi

# TCP to port 22, as ssh connects. --no-dns: a looked-up name could identify the
# server without holding its address. 10 rounds take about 16 s.
route=$(bounded 30 mtr -4 --no-dns --tcp --port 22 --report-wide --report-cycles 10 --max-unknown 12 "$target" 2>&1)
rc=$?
case "$rc" in
	0) ended="mtr finished" ;;
	124 | 137) ended="mtr was stopped: out of time" ;;
	127) ended="mtr is not on this runner" ;;
	*) ended="mtr failed (exit $rc)" ;;
esac

for secret in "${secrets[@]}"; do route=${route//"$secret"/SERVER}; done
shopt -s nocasematch
for secret in "${secrets[@]}"; do
	if [[ "$route" == *"$secret"* ]]; then
		echo "route not printed: the server's address could not be taken out of it"
		exit
	fi
done

# Workflow commands are off while the route prints, as in remote-smoke.sh.
tok=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
if [ "${#tok}" -ne 32 ]; then
	echo "route not printed: no token to switch workflow commands off with"
	exit
fi
echo "route to SERVER, TCP port 22 ($ended):"
echo "::stop-commands::$tok"
printf '%s\n' "$route" | tr -d '\r'
echo "::$tok::"
echo "trace took ${SECONDS} s"
