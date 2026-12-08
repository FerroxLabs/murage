import subprocess, sys, re, shutil, os
J = sys.argv[1]; C = "claims-1024.py"; S = "claims-selfcheck.py"
src = open(C).read(); sc = open(S).read().split("\n")
def target(label):
    n = [i for i, l in enumerate(sc, 1) if label in l]
    assert len(n) == 1, label
    return n[0]
shutil.copy("memgate-verdict.py", J + "/memgate-verdict.py"); shutil.copy("memgate-selfcheck.py", J + "/memgate-selfcheck.py"); shutil.copy(S, J + "/" + S)
M = [
 ("BASE-8eab1e3dd8-freetext", None, None, 'free text of a rig-error FAIL line', "freetext"),
 ("BASE-8eab1e3dd8-later-token", None, None, 'a later store=synth token overrode', "later"),
 ("BASE-8eab1e3dd8-noboard", None, None, 'an omitted board passed', "noboard"),
 ("M-bf-substring", 'not synth(l)', '"store=synth" not in l', 'free text of a rig-error FAIL line'),
 ("M-bf-later-token", 'return f == "store=synth" or f.startswith("store=synth-")', 'return any(x == "store=synth" for x in l.split())', 'a later store=synth token overrode'),
 ("M-bf-unreadable-open", 'except OSError: return True', 'except OSError: return False', 'an omitted board passed'),
 ("M-bf-noop", 'return any(l.startswith("%s %s FAIL " % (t, sha)) and not synth(l)', 'return False and any(l.startswith("%s %s FAIL " % (t, sha)) and not synth(l)', 'a real-store FAIL line (%s)'),
 ("M-bf-drop-synth-true", 'return f == "store=synth" or f.startswith("store=synth-")', 'return True', 'a real-store FAIL line (%s)'),
]
rows = ["mutant\ttargeted_file:line\terror_class\tobserved_file:line\tlog"]
for name, old, new, label, *only in M:
    if old is None: open(f"{J}/{name}.py", "w").write(open("base-claims-8eab1e3dd8.py").read())
    else:
        assert src.count(old) == 1, name
        open(f"{J}/{name}.py", "w").write(src.replace(old, new, 1))
    p = subprocess.run([sys.executable, "-I", f"{J}/{S}", f"{J}/{name}.py"], capture_output=True, text=True, env={**os.environ, "CS_ONLY": only[0] if only else "all"})
    log = f"{J}/{name}.log"; open(log, "w").write(p.stdout + p.stderr)
    cls = (re.findall(r"^(\w*Error)", p.stderr, re.M) or ["NONE"])[-1]
    fr = re.findall(r'File "[^"]*claims-selfcheck.py", line (\d+)', p.stderr)
    obs = f"claims-selfcheck.py:{fr[-2] if len(fr) >= 2 else fr[-1]}" if fr else "none"
    rows.append(f"{name}\tclaims-selfcheck.py:{target(label)}\t{cls}\t{obs}\t{log}")
open(f"{J}/claims-receipts2.tsv", "w").write("\n".join(rows) + "\n")
bad = 0
for l in rows[1:]:
    m, t, c, o, _ = l.split("\t"); ok = c == "AssertionError" and o == t; bad += not ok
    print(("OK  " if ok else "BAD ") + m, t, c, o)
print("RECEIPT-CHECK-CLAIMS-R8", "PASS %d/%d" % (len(rows)-1, len(rows)-1) if not bad else f"FAIL {bad}")
