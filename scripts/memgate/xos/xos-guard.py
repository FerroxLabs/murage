#!/usr/bin/env python3
"""q1024-memgate-xos: a generated-store verdict only counts when the store has the reported shape. usage: xos-guard.py "<MEMGATE-LINUX-1024 line>" "<synth store {json}>"
Prints the line unchanged when rows>=200000 and pendingCaptureAtSave>=20000 (the line's pendingCaptureAtSave is the backlog measure; the seeded count is reported by the wrapper); otherwise a FAIL rig-error line (a PASS on a
store without the backlog is exactly the false green the first xos run produced: pendingCaptureAtSave=3)."""
import json, re, sys
import os
line, meta = sys.argv[1], sys.argv[2]
# Windows: SIGTERM is a hard kill, the clean-shutdown receipt (verdict server-exit=) is not measurable there: dropped and named, never a PASS reason
if os.environ.get("XOS_PLATFORM") == "win":
    line = re.sub(r"server-exit=[^;\s]*;?", "", line).replace("fails=;", "fails=").replace(" fails= ", " ").rstrip(";") + " shutdown-receipt=not-measured-on-windows worker-stop-receipts=not-measured-on-windows"
m = re.search(r"pendingCaptureAtSave=(\d+)", line); seeded = re.search(r"synth store (\{.*\})", meta)
info = json.loads(seeded.group(1)) if seeded else {}
bad = []
if not m or int(m.group(1)) < 20000: bad.append("backlog-at-save=%s<20000" % (m.group(1) if m else "none"))
if info.get("rows", 0) < 200000: bad.append("rows=%s<200000" % info.get("rows", 0))
if bad:
    line = re.sub(r"^(\S+) (\S+) (PASS|FAIL) ", r"\1 \2 FAIL ", line); tok = "rig-error(" + ",".join(bad) + ")"
    # one fails= token: join an existing one (the product's own failures stay) instead of adding a second
    line = re.sub(r"( fails=)(\S*)", lambda k: k.group(1) + (k.group(2) + ";" if k.group(2) else "") + tok, line, count=1) if " fails=" in line else line + " fails=" + tok
print(line)
