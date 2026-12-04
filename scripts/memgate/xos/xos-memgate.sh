#!/bin/bash
# q1024-memgate-xos: the memory gate on a synthetic store shaped like the reported one (200k rows, 20k+ capture backlog), inside the same
# Debian container the real-store gate uses (node:24-bookworm = the customer's distro family). Owner: q1024-memgate-xos; rig it wraps = _small/memgate.sh
# (q1024-memgate). usage: xos-memgate.sh <sha|ref>   env: POST=1 appends MEMGATE-LINUX-1024 to the board; MG_SYNTH_ROWS (200000).
# The store is generated inside the container (synth-fill.ts); nothing of any owner's data is read or copied.
set -u
SM=${XOS_SM:-/root/fuigo-builds/swarm-b/_small}; HERE=$(cd "$(dirname "$0")" && pwd); WORK=${XOS_WORK:?set XOS_WORK to a scratch dir}
BOARD=/root/fuigo-builds/swarm-b/int-1021-n4/QUESTIONS-FOR-MAIN.md
REF=${1:?usage: xos-memgate.sh <sha>}
mkdir -p "$WORK"
RIGT=$WORK/memgate-xos.test.ts; RIGP=$WORK/rig-portable.ts; PROBE=$WORK/memgate-stop-probe.mjs; EVR=$WORK/ev-$$
python3 -I "$HERE/portable-probe.py" "$SM/bannergate-rig/memgate-stop-probe.mjs" "$PROBE" || { echo "MEMGATE-ERR portable probe patch failed"; exit 5; }
python3 -I "$HERE/portable-rig.py" "$SM/bannergate-rig/memgate-1024.test.ts" "$RIGP" || { echo "MEMGATE-ERR portable patch failed"; exit 5; }
python3 -I - "$RIGP" "$RIGT" "$HERE/synth-fill.ts" <<'PY'
import sys
src = open(sys.argv[1]).read()
anchor = "try { fresh.exec(`VACUUM INTO '${MG_ROOT}/snap/messages.db'`); } finally { fresh.close(); }\n"
assert src.count(anchor) == 1, "rig anchor moved: update xos-memgate.sh"
hook = anchor + "      { const { fillSynthStore } = await import(\"./synth-fill.ts\"); const f = fillSynthStore(MG_ROOT + \"/snap/messages.db\", made.threadId); note(`synth store ${JSON.stringify(f)}`); }\n"
open(sys.argv[2], "w").write(src.replace(anchor, hook))
PY
[ $? = 0 ] || { echo "MEMGATE-ERR xos rig patch failed"; exit 5; }
# memgate.sh copies one test file into server/; the filler must sit beside it: ship both through a one-file wrapper dir is not possible, so
# the filler is appended to the rig as a module-level function instead
python3 -I - "$RIGT" "$HERE/synth-fill.ts" <<'PY'
import sys
t = open(sys.argv[1]).read(); f = open(sys.argv[2]).read()
f = "\n".join(l for l in f.splitlines() if not l.startswith("import ")) + "\n"
imports = 'import { createHash as __xosHash } from "node:crypto";\n'
t = t.replace('await import("./synth-fill.ts")', 'await Promise.resolve({ fillSynthStore: __xosFill })')
f = f.replace("export function fillSynthStore", "function __xosFill").replace("createHash(", "__xosHash(")
marker = 'const SERVER_DIR = '
assert t.count(marker) == 1
t = t.replace(marker, imports + f + marker)
open(sys.argv[1], "w").write(t)
PY
python3 -I - "$RIGT" "$PROBE" "$SM/bannergate-rig" <<'PY' || { echo "MEMGATE-ERR rig imports a name its shipped helper module does not export, or a spawned helper is missing"; exit 5; }
import os, re, sys
rig = open(sys.argv[1]).read(); miss = []
# every helper module the rig imports from ./ (stop probe = the patched copy in the work dir, the rest from the rig dir) must export each imported name
for m in re.finditer(r'import \{([^}]*)\} from "\./(memgate-[\w-]+\.mjs)"', rig):
    path = sys.argv[2] if m.group(2) == "memgate-stop-probe.mjs" else os.path.join(sys.argv[3], m.group(2))
    have = set(re.findall(r"export (?:async )?(?:function|const|let) (\w+)", open(path).read())) if os.path.exists(path) else set()
    miss += [m.group(2) + ":" + w for w in (x.strip().split(" as ")[0] for x in m.group(1).split(",")) if w not in have]
# helper modules the rig spawns by file name must exist in the rig dir (the Windows kit ships them next to the rig)
for f in set(re.findall(r'join\(SERVER_DIR, "(memgate-[\w-]+\.mjs)"\)', rig)):
    if not os.path.exists(os.path.join(sys.argv[3], f)): miss.append("missing:" + f)
sys.exit(1 if miss else 0)
PY
[ "${XOS_EMIT_ONLY:-0}" = 1 ] && { echo "emitted $RIGT"; exit 0; }
OUTL=$(BG_SYNTH=1 MG_INDEX=0 MG_TEST=$RIGT MG_PROBE=$PROBE MG_EVDIR=$EVR bash "$SM/memgate.sh" "$REF" 2>&1); RC=$?
echo "$OUTL" | tail -5
LINE=$(echo "$OUTL" | grep '^MEMGATE-1024 ' | tail -1)
[ -n "$LINE" ] || { echo "MEMGATE-LINUX-1024 ${REF:0:10} FAIL rig-error (no verdict line)"; exit 1; }
EVD=$(ls -dt "$EVR"/* 2>/dev/null | head -1)
ROWS=$(grep -o 'synth store {[^}]*}' "$EVD/out.txt" 2>/dev/null | head -1)
OUT="${LINE/MEMGATE-1024/MEMGATE-LINUX-1024}"; OUT="${OUT/SYNTH-PASS/PASS}"; OUT="${OUT/store=synth/store=synth-200k-debian}"
OUT=$(python3 -I "${XOS_GUARD:-$HERE/xos-guard.py}" "$OUT" "$ROWS")
echo "$OUT ${ROWS:+($ROWS)}"
[ "${POST:-0}" = 1 ] && echo "$OUT $(date -u +%FT%TZ) (owner: q1024-memgate-xos; rig scripts/memgate/xos; no owner data used)" >> "$BOARD"
case "$OUT" in *" PASS "*) exit 0;; *) exit 1;; esac
