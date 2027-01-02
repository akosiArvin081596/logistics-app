#!/bin/bash
# ssh to the VPS, retrying on TRANSPORT failure only. Runs ON THE GITHUB RUNNER,
# not the VPS. The single copy used by .github/actions/vps-deploy (every deploy,
# smoke check and rollback) and deploy-drift.yml (the check and the heal prep),
# so every connection to the box gets the same transport retry.
#
# Usage: ssh-retry.sh <user@host> <remote command>
#   The payload (a script for the remote `bash -s`) arrives on stdin and is
#   replayed in full on every attempt. Needs ~/.ssh/deploy_key and
#   ~/.ssh/known_hosts, written by ssh-setup.sh.
#
# Retry ONLY on ssh transport failure. ssh reserves exit 255 for its own
# errors; any other status is the REMOTE script's and passes through. A deploy
# that genuinely fails must fail once and loudly, not twice. That includes
# 75, "another deploy holds the box lock": retrying it would queue this deploy
# behind one whose outcome it cannot see.
#
# ⚠️ THE BUDGET IS SHORT ON PURPOSE: 2 attempts, 15 s apart, about 55 s at most.
# Whether a runner can reach the VPS depends on the runner: on 2026-12-21, 0 of 8
# on one network connected and 6 of 6 on another did. Waiting on the same runner
# does not help, a new one does, so this gives up fast and deploy-rerun.yml
# re-runs the failed jobs on new runners. The second attempt covers a brief blip.
#
# When the LAST attempt timed out (it took ConnectTimeout or longer, which a
# refusal never does), it leaves the note $RUNNER_TEMP/vps-unreached. The job's
# last step then runs trace-path.sh. Never run that here: a production rollback
# after a smoke check that could not connect would wait for it.
# The note is about the job's latest call only: every call clears it first.
#
# SSH_RETRY_BACKOFF (space-separated seconds) overrides the waits. Tests only.
set -uo pipefail

DEST=${1:?usage: ssh-retry.sh <user@host> <remote command>}
REMOTE_CMD=${2:?usage: ssh-retry.sh <user@host> <remote command>}
PAYLOAD=$(cat)
BACKOFF=${SSH_RETRY_BACKOFF-15}
CONNECT_TIMEOUT_S=20

total=1
for _ in $BACKOFF; do total=$((total + 1)); done

[ -z "${RUNNER_TEMP:-}" ] || rm -f "$RUNNER_TEMP/vps-unreached" 2>/dev/null

attempt=0
for wait in $BACKOFF ""; do
	attempt=$((attempt + 1))
	started=$(date +%s)
	printf '%s' "$PAYLOAD" | ssh -i ~/.ssh/deploy_key -o BatchMode=yes \
		-o ConnectTimeout="$CONNECT_TIMEOUT_S" -o ServerAliveInterval=15 -o ServerAliveCountMax=4 \
		"$DEST" "$REMOTE_CMD"
	rc=$?
	[ "$rc" -ne 255 ] && exit "$rc"
	took=$(($(date +%s) - started))
	if [ -n "$wait" ]; then
		echo "::warning::ssh transport failure (255), attempt $attempt/$total — retrying in ${wait}s"
		sleep "$wait"
	fi
done
# ⚠️ This exact line is how deploy-drift.yml tells a staging job that never
# reached the VPS (re-run it) from one that failed (alarm):
# scripts/deploy/drift-gate.js reads it back as a check-run annotation, by the
# title, or by the message prefix alone for Deploy runs from before the title.
# deploy-rerun.yml reads it the same way (scripts/test-drift-gate.js §10).
# Keep both stable. Printed only here, after the LAST attempt, so a deploy that
# connected and failed never carries it. scripts/test-deploy-scripts.js pins it.
echo "::error title=VPS unreachable::ssh failed to connect after $total attempts — runner→VPS network, not the deploy"
if [ "$took" -ge "$CONNECT_TIMEOUT_S" ] && [ -n "${RUNNER_TEMP:-}" ]; then
	touch "$RUNNER_TEMP/vps-unreached" 2>/dev/null
fi
exit 255
