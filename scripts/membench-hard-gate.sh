#!/usr/bin/env bash
# MEMBENCH hard gate (1.0.26 memory core): deterministic, foreground, no network, no judge. Prints one PASS/FAIL line; exit 0 = PASS.
# Run in a worktree with node_modules (on the build host through testlane.sh --network none).
set -uo pipefail
cd "$(dirname "$0")/.."
exec node --experimental-strip-types --no-warnings server/memcore/membench/run.ts
