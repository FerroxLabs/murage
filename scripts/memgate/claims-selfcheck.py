#!/usr/bin/env python3
"""q1024-memgate: self-check of claims-1024.py. Each case edits a PASSing gate result in one way and the runner must report that row's own status.
python3 -I claims-selfcheck.py [claims-1024.py path]"""
import copy, importlib.util, io, os, re, sys, tempfile, contextlib
d = os.path.dirname(os.path.abspath(__file__))
path = sys.argv[1] if len(sys.argv) > 1 else os.path.join(d, "claims-1024.py")
sp = importlib.util.spec_from_file_location("sc", os.path.join(d, "memgate-selfcheck.py")); S = importlib.util.module_from_spec(sp)
argv, sys.argv = sys.argv, sys.argv[:1]  # memgate-selfcheck.py reads argv[1] as ITS verdict path
with contextlib.redirect_stdout(io.StringIO()): sp.loader.exec_module(S)
sys.argv = argv
GOOD = S.GOOD
# the claims runner loads memgate-verdict.py from its own directory: a mutant copy needs it next to it
sp = importlib.util.spec_from_file_location("c", path); C = importlib.util.module_from_spec(sp); sp.loader.exec_module(C)
T = tempfile.mkdtemp(prefix="claims-sc-")
GAP = os.path.join(T, "GAPCHECK.md")
IDS = [("1", "Critical"), ("2", "Critical"), ("3", "High"), ("4", "High"), ("5", "High"), ("6", "High"), ("7", "High"), ("8a", "Critical"), ("8b", "High"), ("9", "Critical"), ("10", "High"), ("11", "Medium"), ("12", "High"), ("13", "High"), ("14", "High"), ("15", "Critical"), ("16", "Medium"), ("99", "High")]
open(GAP, "w").write("| # | Promise | Real | Severity | Fix | Owner |\n|---|---|---|---|---|---|\n" + "".join("| %s | p | w | **%s** | f | o |\n" % x for x in IDS))
def run(edit, board="", store="real", rc="0"):
    r = copy.deepcopy(GOOD); edit(r); b = os.path.join(T, "board.md"); open(b, "w").write(board)
    return {re.search(r"row=(\S+) (\S+)", l).group(1): re.search(r"row=\S+ (\S+)", l).group(1) for l in C.report(GAP, r, "abcdef0123", b, store, rc) if " row=" in l}, C.report(GAP, r, "abcdef0123", b, store, rc)[-1]
def need(res, row, status): assert res[0][row] == status, f"row {row}: expected {status}, got {res[0][row]}"
base = run(lambda r: None)
for row in ("1", "2", "3", "4", "8a", "9", "10", "15"): need(base, row, "PASS")
for row in ("5", "6", "7", "8b", "12", "13", "14", "99"): need(base, row, "NO-TEST")
need(base, "5", "NO-TEST")
assert "blocking-critical-high=5,6,7,8b,12,13,14,99" in base[1], base[1]
def new_miss(r): r["new1"][1].update(fullAfterMs=None, hit=False)
need(run(new_miss), "1", "FAIL")
def newold_miss(r): r["newold"][2].update(fullAfterMs=None, hit=False)
need(run(newold_miss), "2", "FAIL")
def turnb(r): r["turnB"]["included"] = 1
need(run(turnb), "3", "FAIL")
def corr(r): r["newcorr"][0].update(wantOk=False)
need(run(corr), "4", "FAIL")
def gone(r): r["newgone"][0].update(found=True, hit=True)
need(run(gone), "5", "FAIL")
def paused(r): r["paused"]["during"][0]["hit"] = True
need(run(paused), "10", "FAIL")
def nobacklog(r): r["save"]["pendingCaptureAtSave"] = 0
need(run(nobacklog), "9", "FAIL")
def forced(r): r["start1"]["stop"]["forced"] = 1
need(run(forced), "9", "FAIL")
def slow(r): r["recall1"][0]["maxMs"] = 9000
need(run(slow), "8a", "FAIL")
def nothread(r): r["thread2"] = {"status": 500, "created": False}
for row in ("1", "2", "3", "4", "10"): need(run(nothread), row, "FAIL")
def anyfail(r): r["turn1"]["cards"] = 1
need(run(anyfail), "15", "FAIL")
def synth_store(r): r["turnB"].update(wanted=4, included=4); r["newold"] = []  # a clean synthetic result: SYNTH-PASS, no failure token
need(run(synth_store, store="synth"), "15", "FAIL")
import json, subprocess
ONLY = os.environ.get("CS_ONLY", "all")  # base receipts run one new row-15 case alone: freetext, later, noboard
def on(n): return ONLY in ("all", n)
def cli(board="", rc="0"):  # the production entry point: the runner as memgate.sh invokes it, with the gate result file and the vitest exit code
    rj = os.path.join(T, "result.json"); b = os.path.join(T, "board-cli.md"); open(rj, "w").write(json.dumps(GOOD))
    if board is not None: open(b, "w").write(board)
    else: b = os.path.join(T, "no-such-board.md")  # an unreadable board
    out = subprocess.run([sys.executable, "-I", path, GAP, rj, "abcdef0123", b, "real"] + ([rc] if rc is not None else []), capture_output=True, text=True).stdout
    return re.search(r"row=15 (\S+)", out).group(1)
assert cli() == "PASS", cli()
assert cli(rc=None) == "FAIL", "row 15: an omitted vitest rc passed the end-to-end claim"
assert cli(rc="1") == "FAIL", "row 15: a failing vitest exit code passed the end-to-end claim"  # Astra d122ebfebe claims-1024.py:29: a failing vitest exit code on an otherwise clean result is never end-to-end PASS
for tag in ("MEMGATE-LINUX-1024", "MEMGATE-1024"): assert cli(tag + " abcdef0123 FAIL store=real x\n") == "FAIL", "row 15: a real-store FAIL line (%s) on the board did not block" % tag
assert cli("MEMGATE-LINUX-1024 abcdef0123 PASS store=real x\nMEMGATE-LINUX-1024 abcdef0123 FAIL store=real y\n") == "FAIL", "row 15: a FAIL beside a PASS on the board did not block"
assert cli("MEMGATE-1024 abcdef0123 FAIL rig-error vitest-rc=1 (see ev)\n") == "FAIL", "row 15: the wrapper's rig-error FAIL line (no store field) did not block"
assert cli("MEMGATE-1024 abcdef0123 FAIL store=synth x\n") == "PASS", "row 15: a synthetic-store FAIL blocked the real claim"
assert not on("freetext") or cli("MEMGATE-1024 abcdef0123 FAIL rig-error note store=synth-x\n") == "FAIL", "row 15: a store=synth inside free text of a rig-error FAIL line was taken as the synthetic store field"  # Fable 8eab1e3dd8 Medium 3
assert not on("later") or cli("MEMGATE-1024 abcdef0123 FAIL store=real x store=synth\n") == "FAIL", "row 15: a later store=synth token overrode the real store field"
assert not on("noboard") or cli(board=None) == "FAIL", "row 15: an omitted board passed the end-to-end claim"
assert cli("MEMGATE-1024 0000000000 FAIL store=real x\n") == "PASS", "row 15: a FAIL line of another sha blocked"  # a real-store FAIL line on the board for this sha blocks the row
need(run(lambda r: None, "MEMGATE-LINUX-1024 abcdef0123 PASS store=real x\nMEMGATE-WIN-1024 abcdef0123 PASS store=real y\n"), "6", "PASS")
need(run(lambda r: None, "MEMGATE-LINUX-1024 abcdef0123 PASS store=real x\n"), "6", "NO-TEST")
need(run(lambda r: None, "MEMGATE-LINUX-1024 abcdef0123 PASS store=synth-200k x\nMEMGATE-WIN-1024 abcdef0123 PASS store=synth y\n"), "6", "NO-TEST")
need(run(lambda r: None, "MEMGATE-LINUX-1024 0000000000 PASS store=real x\nMEMGATE-WIN-1024 0000000000 PASS store=real y\n"), "6", "NO-TEST")
assert len(C.rows_of(GAP)) == len(IDS)
print("CLAIMS-SELFCHECK PASS")
