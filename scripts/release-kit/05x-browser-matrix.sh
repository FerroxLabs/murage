#!/usr/bin/env bash
# 05x-browser-matrix.sh <rc-sha> <evidence-dir> [waiver.json]   Release kit step: BROWSER CANARY MATRIX (DESIGN-JOURNEY-1024.md s16, s20).
# Owners: step + runner + grading = lane q1024-journey; the evidence dir (one cell.json per cell, written by the per-machine driver
# on MAIN's machines) and any waiver (by MAIN, for owner machines only) = MAIN.
# Prints the RC verdict JSON and writes it to <evidence-dir>/verdict.json. Exit 0 PASS, 1 FAIL or HOLD, 2 usage.
set -uo pipefail
[ $# -ge 2 ] && [ $# -le 3 ] || { echo "usage: 05x-browser-matrix.sh <rc-sha> <evidence-dir> [waiver.json]" >&2; exit 2; }
RC=$1 DIR=$2 WAIVER=${3:-}
[[ $RC =~ ^[a-f0-9]{40}$ ]] || { echo "05x-browser-matrix: rc must be a 40-char sha" >&2; exit 2; }
[ -d "$DIR" ] || { echo "05x-browser-matrix: no evidence dir $DIR" >&2; exit 2; }
H=$(cd "$(dirname "$0")/../release-canary" && pwd)
out=$(node "$H/browser-matrix.mjs" fold "$RC" "$DIR" ${WAIVER:+"$WAIVER"}); code=$?
printf '%s\n' "$out" > "$DIR/verdict.json" || exit 1
# The exit code alone is never the verdict (OPUS :8619): PASS needs the printed JSON to parse, name this RC, say PASS and
# account for every planned cell exactly once (result ids == the plan ids, each once; no unknown cell). Each row is PASS, or
# NOT-RUN waived on an owner machine and named by MAIN's waiver for this RC (the waiver file is re-read here); every count
# matches the rows. Only the verifier's exit status decides; its summary goes out flattened to one line.
printf '%s\n' "$out" | RC="$RC" MOD="$H/browser-matrix.mjs" WAIVER="$WAIVER" node --input-type=module -e '
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const { plan, WAIVABLE_MACHINES } = await import(pathToFileURL(process.env.MOD).href);
let s = ""; for await (const d of process.stdin) s += d;
let v; try { v = JSON.parse(s); } catch { console.log("BROWSER-MATRIX no verdict (runner printed no JSON)"); process.exit(3); }
const f = (x) => String(x).replace(/[^\x21-\x7e]+/g, "_");
console.log(`BROWSER-MATRIX ${f(v?.rc).slice(0, 10)} ${f(v?.verdict)} required=${f(v?.required)} pass=${f(v?.pass)} fail=${f(v?.fail)} notProven=${f(v?.notProven)} notRun=${f(v?.notRun)} waived=${f(v?.waived)} unknown=${f(v?.unknown)}`);
const ids = plan().map((c) => c.id), n = ids.length;
const got = Array.isArray(v?.results) ? v.results.map((r) => r?.id) : [];
const exact = got.length === n && new Set(got).size === n && ids.every((id) => got.includes(id));
let w = null; try { w = process.env.WAIVER ? JSON.parse(readFileSync(process.env.WAIVER, "utf8")) : null; } catch { w = null; }
const machine = new Map(plan().map((c) => [c.id, c.machine]));
// The same whole-file rule as fold: every cell the waiver names is a planned owner-machine cell.
const waiverOk = w !== null && w.rc === process.env.RC && w.by === "MAIN" && typeof w.reason === "string" && w.reason.trim() !== "" && Array.isArray(w.cells) &&
  w.cells.every((id) => WAIVABLE_MACHINES.includes(machine.get(id)));
const rowOk = (r) => (r.verdict === "PASS" && r.waived !== true) ||
  (r.verdict === "NOT-RUN" && r.waived === true && waiverOk && w.cells.includes(r.id));
const rows = Array.isArray(v?.results) ? v.results : [];
const passRows = rows.filter((r) => r.verdict === "PASS").length, waivedRows = rows.filter((r) => r.waived === true).length;
const full = v.rc === process.env.RC && v.verdict === "PASS" && v.required === n && v.unknown === 0 && exact && rows.every(rowOk) &&
  v.pass === passRows && v.waived === waivedRows && v.notRun === waivedRows && v.fail === 0 && v.notProven === 0;
process.exit(full ? 0 : 3);
'; vcode=$?
[ "$code" -eq 0 ] && [ "$vcode" -eq 0 ] && exit 0
exit 1
