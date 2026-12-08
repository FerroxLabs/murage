#!/usr/bin/env python3
"""q1024-memgate-xos mutant receipts (machine-checked). usage: xos-receipts.py <outdir>   Runs xos-selfcheck.py against mutated copies of this dir.
Writes <outdir>/receipts.tsv (mutant, targeted file:line, error class, observed file:line, log) from the REAL selfcheck output and checks every row:
class must be BAD (the selfcheck's assertion failure) and observed file:line == targeted file:line. Prints RECEIPT-CHECK rows=N ok=N bad=N."""
import os, re, shutil, subprocess, sys, tempfile
HERE = os.path.dirname(os.path.abspath(__file__)); OUT = sys.argv[1]; os.makedirs(OUT, exist_ok=True)
SC = "xos-selfcheck.py"
REALT = [71] if os.environ.get("XOS_REAL_DIR") else []  # the real-rig verdict case (selfcheck :71) only runs when a kept real run is given
MUT = [  # name, file, (old, new), targeted selfcheck lines
  ("REVERT-guard (guard removed: line passes through)", "xos-guard.py", ("print(line)", "print(sys.argv[1])"), [35, 36, 65] + REALT),
  ("NOOP-guard (guard prints nothing)", "xos-guard.py", ("print(line)", "pass"), [34, 37] + REALT),
  ("DROP-fail-mark (the FAIL is dropped from a rejected line)", "xos-guard.py", ('r"\\1 \\2 FAIL "', 'r"\\1 \\2 \\3 "'), [35, 36]),
  ("EMIT-CHECK-DROP (probe-import check removed)", "xos-memgate.sh", ("sys.exit(1 if miss else 0)", "sys.exit(0)"), [61, 62, 63, 75]),
  ("EXPORT-LOOP-DROP (an imported name is never checked against the helper's exports)", "xos-memgate.sh", ("if w not in have]", "if False]"), [61, 62, 75]),
  ("SPAWN-LOOP-DROP (a missing spawned helper file is not reported)", "xos-memgate.sh", ('miss.append("missing:" + f)', "pass"), [63]),
  ("KIT-STALE (a shipped kit helper differs from the live helper)", "windows/memgate-search-class.mjs", ("export function recallError", "function recallError"), [84]),
  ("KIT-RAW-HEAD (the kit helper records the raw refusal text again, not the code)", "windows/memgate-search-class.mjs", ("head: r.isError ? refusalCode(r.text) : null", 'head: r.isError ? r.text.replace(/\\s+/g, " ").slice(0, 100) : null'), [84, 91]),
  ("KIT-SAVE-RAW (the kit helper's save refusal keeps the raw reply text)", "windows/memgate-search-class.mjs", ("{ [`${name}Refusal`]: refusalId(r.text) }", "{ [`${name}Refusal`]: String(r.text) }"), [84, 99]),
  ("KIT-RIG-RAW (the kit rig's loop site retains the raw refusal text again, alongside the id)", "windows/memgate-xos-win.rig.ts", ("Object.assign(mut, mutRefusal(name, r));", "Object.assign(mut, mutRefusal(name, r), { [`${name}Refusal`]: String(r.text) });"), [84, 114]),
  ("KIT-RIG-GONE-RAW (the kit rig's (d) fixture retains the raw refusal text)", "windows/memgate-xos-win.rig.ts", ('mutRefusal("gone", r));', 'mutRefusal("gone", r), { goneRefusal: String(r.text) });'), [84, 114]),
  ("KIT-RIG-SIB-RAW (the kit rig's sibling fixture retains the raw refusal text)", "windows/memgate-xos-win.rig.ts", ('mutRefusal("sib", rs));', 'mutRefusal("sib", rs), { sibRefusal: String(rs.text) });'), [84, 114]),
  ("KIT-RIG-OTHER-RAW (the kit rig retains the raw unclassified-refusal text again)", "windows/memgate-xos-win.rig.ts", ("row.refusalId = refusalId(first.text);", "row.refusalId = String(first.text);"), [84, 126]),
  ("KIT-RIG-DATA-ROOT (the kit rig probes the sidecars under a hard-coded /data again)", "windows/memgate-xos-win.rig.ts", ("existsSync(`${MG_ROOT}/snap/memory-index.db${x}`)", "existsSync(`/data/snap/memory-index.db${x}`)"), [84, 131]),
  ("PORTABLE-TEMPLATE-DROP (the generator no longer rewrites template-literal /data paths, and its own left-over assert is dropped too, so only the kit-vs-emit byte check can see it)", "portable-rig.py", [('s = re.sub(r"`/data(/[^`]*)`", lambda m: "`${MG_ROOT}%s`" % m.group(1), s)', "pass"), ('"/data/" in l and not', 'False and not')], [84]),
  ("PORTABLE-ASSERT-DROP (the generator's left-over /data/ assert is dropped, so a mid-string /data/ in the rig is shipped)", "portable-rig.py", ('"/data/" in l and not', 'False and not'), [137]),
  ("KIT-RIG-DOT-RAW (the kit rig retains the raw refusal text under a dotted key assignment)", "windows/memgate-xos-win.rig.ts", ("Object.assign(mut, mutRefusal(name, r));", "Object.assign(mut, mutRefusal(name, r)); mut.xRefusal = String(r.text);"), [84, 114]),
  ("KIT-RIG-DATA-MID (the kit rig writes its snapshot under a /data/ path embedded mid-string in SQL text, not right after a quote)", "windows/memgate-xos-win.rig.ts", ("VACUUM INTO '${MG_ROOT}/snap/messages.db'", "VACUUM INTO file:/data/snap/messages.db"), [84, 131]),
  ("WIN-WORKER-NAME-DROP (the unmeasured worker-stop receipts are not named on Windows)", "xos-guard.py", (" worker-stop-receipts=not-measured-on-windows", ""), [40]),
  ("FAILS-TWO-TOKENS (the rig-error is appended as a second fails= token)", "xos-guard.py", ('line = re.sub(r"( fails=)(\\S*)", lambda k: k.group(1) + (k.group(2) + ";" if k.group(2) else "") + tok, line, count=1) if " fails=" in line else line + " fails=" + tok', 'line = line + " fails=" + tok'), [65] + REALT),
  ("SHARED-EVIDENCE-DIR (row count read from an arbitrary dir)", "xos-memgate.sh", ('EVD=$(ls -dt "$EVR"/* 2>/dev/null | head -1)', 'EVD=$(LC_ALL=C ls -d "$WORK"/ev-*/* 2>/dev/null | head -1)'), [38]),
]
rows = []
for name, f, rep, targets in MUT:
    d = tempfile.mkdtemp(prefix="xosmut-"); [shutil.copy(os.path.join(HERE, x), d) for x in os.listdir(HERE) if os.path.isfile(os.path.join(HERE, x))]; shutil.copytree(os.path.join(HERE, "windows"), os.path.join(d, "windows"))
    src = open(os.path.join(d, f)).read()
    for old, new in (rep if isinstance(rep, list) else [rep]):
        assert src.count(old) == 1, "mutant anchor moved: " + name
        src = src.replace(old, new)
    open(os.path.join(d, f), "w").write(src)
    log = os.path.join(OUT, re.sub(r"\W+", "-", name.split(" ")[0]) + ".log")
    r = subprocess.run([sys.executable, "-I", os.path.join(d, SC)], capture_output=True, text=True, env=dict(os.environ, XOS_DIR=d)); open(log, "w").write(r.stdout + r.stderr)
    seen = set(int(m.group(1)) for m in re.finditer(r"^BAD .* xos-selfcheck\.py:(\d+)$", r.stdout, re.M))
    extra = sorted(seen - set(targets)); 
    if extra: print("EXTRA-BAD (not a receipt row, informational): %s also BAD at selfcheck lines %s" % (name.split(" ")[0], extra))
    for t in targets: rows.append((name, "%s:%d" % (SC, t), "BAD" if t in seen else "none(" + ("rc=%d" % r.returncode) + ")", "%s:%d" % (SC, t) if t in seen else "-", log))
    shutil.rmtree(d)
open(os.path.join(OUT, "receipts.tsv"), "w").write("mutant\ttargeted\tclass\tobserved\tlog\n" + "\n".join("\t".join(x) for x in rows) + "\n")
bad = [x for x in rows if not (x[2] == "BAD" and x[3] == x[1])]
print("RECEIPT-CHECK rows=%d ok=%d bad=%d" % (len(rows), len(rows) - len(bad), len(bad))); sys.exit(1 if bad else 0)
