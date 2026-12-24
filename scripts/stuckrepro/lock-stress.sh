#!/usr/bin/env bash
# Copyright 2026 Ferrox Labs
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Owners: this runner + grader = q1025-dbgate; probe.ts = q1025-lockrepro; kit row 05lock-stress.sh (calls this) = q1025-canaryprep.
# MAIN-RULING q1025-dbgate (b): the real-server lock harness as a gate (nightly CI and the publish kit). Each row boots the real server with
# the fake engine and holds the messages.db write lock from a second writer for each lockMs. Any crash = RED; any stuck bot or room (one that does
# not take a fresh message once the lock clears nor after a Stop, and so needs a restart) = RED; a dropped message (accepted, then no reply and no error) = RED.
# Usage: scripts/stuckrepro/lock-stress.sh <outdir> [rows] [lockMs,...] [tries]
set -u
out=${1:?usage: lock-stress.sh <outdir> [rows] [lockMs,...] [tries]}
rows=${2:-bootlock room stop stopall finish close dispatchfail}
locks=${3:-0,4000,8000}
tries=${4:-1}
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$out"
rc=0
for row in $rows; do
  # the row's own temp dir: every boot's server log (a crashed boot's log is only there) lands in $out/$row-tmp/murage-verification-evidence
  mkdir -p "$out/$row-tmp"
  TMPDIR="$out/$row-tmp" node --experimental-strip-types --no-warnings "$here/probe.ts" "$row" "$tries" "$locks" > "$out/$row.jsonl" 2> "$out/$row.err"
  echo "probe-exit=$?" >> "$out/$row.err"
  node "$here/lock-stress-grade.mjs" "$row" "$out/$row.jsonl" || rc=1
done
if [ "$rc" = 0 ]; then echo "LOCK-STRESS PASS rows=[$rows] locks=$locks tries=$tries"; else echo "LOCK-STRESS FAIL (logs in $out)"; fi
exit $rc
