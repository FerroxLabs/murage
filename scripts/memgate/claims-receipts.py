import subprocess, sys, re, shutil
J = sys.argv[1]; C = "claims-1024.py"; S = "claims-selfcheck.py"
src = open(C).read(); sc = open(S).read().split("\n")
def target(label):
    n = [i for i, l in enumerate(sc, 1) if label in l]
    assert len(n) == 1, label
    return n[0]
shutil.copy("memgate-verdict.py", J + "/memgate-verdict.py"); shutil.copy("memgate-selfcheck.py", J + "/memgate-selfcheck.py"); shutil.copy(S, J + "/" + S)
M = [
 ("M-c1-newthread-ignored", 'th and have("new1") and ok("newthread-not-created", "newthread-fresh")', 'have("new1") and ok("newthread-fresh")', 'need(run(nothread), row, "FAIL")'),
 ("M-c1-fresh-ignored", 'ok("newthread-not-created", "newthread-fresh")', 'ok("newthread-not-created")', 'need(run(new_miss), "1", "FAIL")'),
 ("M-c2-old-ignored", 'th and have("newold") and ok("newthread-old")', 'th and have("newold")', 'need(run(newold_miss), "2", "FAIL")'),
 ("M-c3-answer-ignored", 'th and have("turnB") and ok("turnB-")', 'th and have("turnB")', 'need(run(turnb), "3", "FAIL")'),
 ("M-c4-corrected-ignored", 'ok("corrected-form", "corr-fixture")', 'ok("corr-fixture")', 'need(run(corr), "4", "FAIL")'),
 ("M-c5-forgotten-ignored", 'ok("forgotten", "gone-fixture")', 'ok("gone-fixture")', 'need(run(gone), "5", "FAIL")'),
 ("M-c5-flux-notest-counted-pass", '("flux-forget-by-id", None)', '("flux-forget-by-id", True)', 'need(base, row, "NO-TEST")'),
 ("M-c6-board-fail-is-notest", 'any(l.startswith("%s %s PASS " % (tag, sha)) for l in mine)', 'None', 'need(run(lambda r: None, "MEMGATE-LINUX-1024 abcdef0123 PASS store=real x\\nMEMGATE-WIN-1024 abcdef0123 PASS store=real y\\n"), "6", "PASS")'),
 ("M-c6-synth-counts", 'and "store=real" in l]', ']', 'need(run(lambda r: None, "MEMGATE-LINUX-1024 abcdef0123 PASS store=synth-200k x\\nMEMGATE-WIN-1024 abcdef0123 PASS store=synth y\\n"), "6", "NO-TEST")'),
 ("M-c8a-budget-ignored", 'ok("recall1-", "recall2-", "old1-", "old2-", "newthread-")', 'ok("newthread-")', 'need(run(slow), "8a", "FAIL")'),
 ("M-c9-backlog-ignored", 'bool(save.get("pendingCaptureAtSave")) and ok(', 'ok(', 'need(run(nobacklog), "9", "FAIL")'),
 ("M-c9-forced-ignored", 'ok("start1-", "start2-", "server-exit", "fatal")', 'ok("server-exit", "fatal")', 'need(run(forced), "9", "FAIL")'),
 ("M-c10-paused-ignored", 'th and have("paused") and ok("paused-")', 'th and have("paused")', 'need(run(paused), "10", "FAIL")'),
 ("M-c15-overall-ignored", 'not fails and store == "real" and str(rc) == "0" and not board_failed(board, sha))]', 'True)]', 'need(run(anyfail), "15", "FAIL")'),
 ("M-c15-synth-counts", 'not fails and store == "real" and', 'not fails and', 'need(run(synth_store, store="synth"), "15", "FAIL")'),
 ("M-cx-unknown-row-passes", 'table.get(rid) or [("no-claims-entry-for-this-row", None)]', 'table.get(rid) or [("no-claims-entry-for-this-row", True)]', 'for row in ("5", "6", "7", "8b", "12", "13", "14", "99"): need(base, row, "NO-TEST")'),
 ("M-cx-blocking-ignored", 'if status != "PASS" and sev in ("Critical", "High"): blocking.append(rid)', 'pass', 'assert "blocking-critical-high=5,6,7,8b,12,13,14,99" in base[1], base[1]'),
 ("M-cx-noop-all-pass", 'status = "PASS" if all(s == "ok" for s in st) else ("FAIL" if "FAIL" in st else "NO-TEST")', 'status = "PASS"', 'for row in ("5", "6", "7", "8b", "12", "13", "14", "99"): need(base, row, "NO-TEST")'),
]
rows = ["mutant\ttargeted_file:line\terror_class\tobserved_file:line\tlog"]
for name, old, new, label in M:
    assert old in src, name
    open(f"{J}/{name}.py", "w").write(src.replace(old, new, 1))
    p = subprocess.run([sys.executable, "-I", f"{J}/{S}", f"{J}/{name}.py"], capture_output=True, text=True)
    log = f"{J}/{name}.log"; open(log, "w").write(p.stdout + p.stderr)
    cls = (re.findall(r"^(\w*Error)", p.stderr, re.M) or ["NONE"])[-1]
    fr = re.findall(r'File "[^"]*claims-selfcheck.py", line (\d+)', p.stderr)
    obs = f"claims-selfcheck.py:{fr[-2] if len(fr) >= 2 else fr[-1]}" if fr else "none"
    rows.append(f"{name}\tclaims-selfcheck.py:{target(label)}\t{cls}\t{obs}\t{log}")
open(f"{J}/claims-receipts.tsv", "w").write("\n".join(rows) + "\n")
bad = 0
for l in rows[1:]:
    m, t, c, o, _ = l.split("\t"); ok = c == "AssertionError" and o == t; bad += not ok
    print(("OK  " if ok else "BAD ") + m, t, c, o)
print("RECEIPT-CHECK-CLAIMS", "PASS %d/%d" % (len(rows)-1, len(rows)-1) if not bad else f"FAIL {bad}")
