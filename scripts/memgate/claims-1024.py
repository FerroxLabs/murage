#!/usr/bin/env python3
"""q1024-memgate CLAIMS-1024 runner (MAIN-RULING claims: every memory promise of GAPCHECK rows becomes a gate row with a real test; nothing is toned down).
usage: python3 -I claims-1024.py <GAPCHECK.md> <gate result.json> <sha10> [board.md] [store] [vitest-rc]  (row 15 needs the real vitest rc "0": an omitted rc is not a pass)
Reads every table row of GAPCHECK.md (id, severity) and reports one CLAIMS-1024 line per row: PASS only when EVERY check of that row passed on a real run.
A check with no test yet is NO-TEST: it is not a pass, and a Critical or High row with one blocks (1.0.24 does not publish). A GAPCHECK row this runner has no
entry for is NO-TEST too, so a new row can never pass by being unknown. Counts, codes and ids only: no memory text."""
import importlib.util, json, os, re, sys
here = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("v", os.path.join(here, "memgate-verdict.py")); V = importlib.util.module_from_spec(spec); spec.loader.exec_module(V)

def rows_of(path):
    out = []
    for l in open(path):
        m = re.match(r"\| (\d+[ab]?) \|", l)
        if not m: continue
        c = [x.strip() for x in l.split("|")[1:-1]]
        sev = re.sub(r"[*_`]", "", c[3]).split()[0].capitalize() if len(c) > 3 and c[3] else "Unknown"
        out.append((m.group(1), sev if sev in ("Critical", "High", "Medium") else "High"))
    return out

def board_pass(board, tag, sha):
    """True = a MEMGATE-LINUX-1024 / MEMGATE-WIN-1024 line for this sha says PASS on a real store; False = a line for this sha says FAIL; None = no line (NO-TEST)"""
    try: lines = open(board, errors="replace").read().split("\n")
    except OSError: return None
    mine = [l for l in lines if l.startswith("%s %s " % (tag, sha)) and "store=real" in l]
    return None if not mine else any(l.startswith("%s %s PASS " % (tag, sha)) for l in mine)

def board_failed(board, sha):
    """True = ANY non-synthetic FAIL line for this sha under the rig's own tag (MEMGATE-1024) or a platform tag, even beside a PASS line; an omitted or unreadable board also blocks (fail closed, like board_pass for row 6)"""
    try: lines = open(board, errors="replace").read().split("\n")
    except OSError: return True
    # fail closed: memgate.sh posts a rig error as "MEMGATE-1024 <sha> FAIL rig-error ..." with no store field; only a line whose store FIELD is synthetic is ignored (a "store=synth" inside free text is not the field)
    def synth(l):  # the store field is the 4th token (MEMGATE-1024 <sha> FAIL store=<kind> ...); a store= later in the line is free text
        f = (l.split() + ["", "", "", ""])[3]
        return f == "store=synth" or f.startswith("store=synth-")
    return any(l.startswith("%s %s FAIL " % (t, sha)) and not synth(l) for l in lines for t in ("MEMGATE-1024", "MEMGATE-LINUX-1024", "MEMGATE-WIN-1024"))

def checks(r, sha, board, store, rc=None):
    fails = V.verdict(r, sha, rc, store).split(" fails=", 1)
    fails = fails[1].split(";") if len(fails) == 2 else []
    ok = lambda *pre: not any(x.startswith(p) for x in fails for p in pre)
    have = lambda *keys: all(r.get(k) for k in keys)
    th = bool((r.get("thread2") or {}).get("created"))
    save = r.get("save", {})
    return {
     "1": [("new-thread-fresh-after-restart", th and have("new1") and ok("newthread-not-created", "newthread-fresh")), ("restart-fresh", have("recall2") and ok("recall2-"))],
     "2": [("new-thread-old-facts", th and have("newold") and ok("newthread-old")), ("restart-old", have("old2") and ok("old2-"))],
     "3": [("answer-without-owner-repeating", th and have("turnB") and ok("turnB-"))],
     "4": [("corrected-form-recalled", th and have("newcorr") and ok("corrected-form", "corr-fixture"))],
     "5": [("forgotten-absent-by-full-search", th and have("newgone") and ok("forgotten", "gone-fixture")), ("flux-forget-by-id", None)],
     "6": [("linux-real-store-gate", board_pass(board, "MEMGATE-LINUX-1024", sha)), ("windows-real-store-gate", board_pass(board, "MEMGATE-WIN-1024", sha))],
     "7": [("every-engine", None)],
     "8a": [("big-store-full-search-in-budget", have("recall1", "recall2") and ok("recall1-", "recall2-", "old1-", "old2-", "newthread-"))],
     "8b": [("fresh-install", None)],
     "9": [("save-and-recall-under-capture-backlog", bool(save.get("pendingCaptureAtSave")) and ok("save-", "approval-card", "turn1-", "recall1-")), ("clean-stop-no-forced-helper", ok("start1-", "start2-", "server-exit", "fatal"))],
     "10": [("paused-means-paused-saved-stays-saved", th and have("paused") and ok("paused-"))],
     "11": [("shared-room-guest-isolation", None)],
     "12": [("survives-update-from-1.0.23", None)],
     "13": [("ui-shows-the-truth", None)],
     "14": [("bot-never-says-saved-when-not", None)],
     "15": [("hardened-gate-passes-end-to-end", not fails and store == "real" and str(rc) == "0" and not board_failed(board, sha))],  # a SYNTH-PASS is a rig smoke test, never the end-to-end claim
     "16": [("copy-consistent-with-code", None)],
    }

def report(gap, r, sha, board="", store="real", rc=None):
    table = checks(r, sha, board, store, rc); out = []; blocking = []; npass = nfail = nnot = 0
    for rid, sev in rows_of(gap):
        cs = table.get(rid) or [("no-claims-entry-for-this-row", None)]
        st = ["ok" if v else ("NO-TEST" if v is None else "FAIL") for _, v in cs]
        status = "PASS" if all(s == "ok" for s in st) else ("FAIL" if "FAIL" in st else "NO-TEST")
        npass += status == "PASS"; nfail += status == "FAIL"; nnot += status == "NO-TEST"
        if status != "PASS" and sev in ("Critical", "High"): blocking.append(rid)
        out.append("CLAIMS-1024 %s row=%s %s sev=%s checks=%s" % (sha, rid, status, sev, ",".join("%s:%s" % (n, s) for (n, _), s in zip(cs, st))))
    out.append("CLAIMS-1024 %s SUMMARY rows=%d pass=%d fail=%d no-test=%d blocking-critical-high=%s%s" % (sha, len(out), npass, nfail, nnot, ",".join(blocking) or "none", "" if blocking else " (publishable on claims)"))
    return out

if __name__ == "__main__":
    a = sys.argv
    print("\n".join(report(a[1], json.load(open(a[2])), a[3], a[4] if len(a) > 4 else "", a[5] if len(a) > 5 else "real", a[6] if len(a) > 6 else None)))
