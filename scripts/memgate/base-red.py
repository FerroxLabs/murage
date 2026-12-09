#!/usr/bin/env python3
"""q1024-memgate P4 base-RED table: python3 -I base-red.py <base memgate-verdict.py> <out dir>
Runs EACH new verdict case of memgate-selfcheck.py ALONE (SC_CASE) against the declared pre-fix verdict. A case is RED on the base when the base verdict does not
produce the case's token: the AssertionError must be raised at that case's own `need(...)` line (not at setup). Prints one row per case and BASE-RED PASS n/n."""
import os, re, subprocess, sys
base, out = sys.argv[1], sys.argv[2]
S = os.path.join(os.path.dirname(os.path.abspath(__file__)), "memgate-selfcheck.py")
lines = open(S).read().split("\n")
start = next(i for i, l in enumerate(lines) if l.startswith('print("OLD-CASES-OK")'))
cases = []  # (function, need line) of every case after the old ones, plus the old-case twins that were reworked (forced / stop)
for i in range(start, len(lines)):
    m = re.match(r"need\(run\((\w+)\), ", lines[i])
    if m: cases.append((m.group(1), i + 1))
rows = ["case\ttargeted_file:line\terror_class\tobserved_file:line\tlog"]; bad = 0
for fn, line in cases:
    p = subprocess.run([sys.executable, "-I", S, base], capture_output=True, text=True, env={**os.environ, "SC_CASE": fn})
    log = f"{out}/BASE-{fn}.log"; open(log, "w").write(p.stdout + p.stderr)
    cls = (re.findall(r"^(\w*Error)", p.stderr, re.M) or ["NONE"])[-1]
    fr = re.findall(r'File "[^"]*memgate-selfcheck.py", line (\d+)', p.stderr)
    obs = f"memgate-selfcheck.py:{fr[-2]}" if len(fr) >= 2 else "none"
    ok = cls == "AssertionError" and obs == f"memgate-selfcheck.py:{line}"; bad += not ok
    rows.append(f"{fn}\tmemgate-selfcheck.py:{line}\t{cls}\t{obs}\t{log}")
    print(("OK  " if ok else "BAD ") + fn, line, cls, obs)
open(f"{out}/base-red.tsv", "w").write("\n".join(rows) + "\n")
print("BASE-RED", "PASS %d/%d" % (len(cases), len(cases)) if not bad else "FAIL %d of %d" % (bad, len(cases)))
