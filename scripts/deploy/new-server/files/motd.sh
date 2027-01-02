#!/bin/sh
# Shown at sign-in. It may never delay or stop one.
timeout 10 /usr/local/sbin/logisx-server-check 2>&1 || true
