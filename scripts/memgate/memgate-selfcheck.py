#!/usr/bin/env python3
"""q1024-memgate: self-check of memgate-verdict.py. Each case edits a PASSing result.json in one way and the verdict must FAIL with that case's own token
(an AssertionError at that case's own line). python3 -I memgate-selfcheck.py [verdict.py path]"""
import copy, importlib.util, sys
path = sys.argv[1] if len(sys.argv) > 1 else __file__.replace("memgate-selfcheck.py", "memgate-verdict.py")
spec = importlib.util.spec_from_file_location("v", path); v = importlib.util.module_from_spec(spec); spec.loader.exec_module(v)
full = lambda: {"f": "kes", "ms": 50, "maxMs": 900, "attempts": 1, "keywordFirst": False, "fullAfterMs": 40, "error": None, "hit": True, "partial": False, "recallMode": None, "missed": False}
GOOD = {"budgets": {"searchMs": 5000, "saveMs": 30000, "recallMs": 30000}, "save": {"pendingCaptureAtSave": 100, "rows": [{"n": i, "code": "ok", "ms": 80, "state": "active", "pendingReview": False} for i in range(3)]},
        "turn1": {"ended": True, "cards": 0, "stopped": False, "answerFacts": 3}, "turn2": {"ended": True, "cards": 0, "stopped": False, "answerFacts": 3},
        "start1": {"holdCodes": 0, "fatal": 0, "exit": 0, "stop": {"helpers": 3, "maxGoneMs": 800, "leftover": 0}}, "start2": {"holdCodes": 0, "dispatch": ["full"], "exit": 0, "stop": {"helpers": 3, "maxGoneMs": 700, "leftover": 0, "strays": 0}}, "recall1": [full() for _ in range(3)], "recall2": [full() for _ in range(3)], "old1": [full() for _ in range(3)], "old2": [full() for _ in range(3)]}
# memgate-2 + Astra-901fcaa203 additions to the good result: a brand-new thread B with full natural-question recalls, the (c)/(d) fixtures, and the child-exit log of each stop
for s in ("start1", "start2"): GOOD[s]["stop"].update(workers=1, unlogged=0, logged=1, forced=0, strays=0)
GOOD.update(fixtureMsgs={"goneOwnThread": True}, thread2={"status": 201, "created": True}, mutate={"corrSave": "ok", "corrAction": 200, "goneSave": "ok", "goneAction": 200, "sibSave": "ok"}, index="with+walok", walok={"seq": 612, "source": "live", "sidecars": 2}, newsib=[dict(full(), hit=True)],
            new1=[full() for _ in range(3)], newold=[full() for _ in range(3)], newcorr=[dict(full(), wantOk=True, avoidSeen=False)], newgone=[dict(full(), found=False, hit=False)],
            paused={"pause": 200, "resume": 200, "during": [{"hit": False, "error": None} for _ in range(3)], "after": [full() for _ in range(3)]},
            turnB={"ended": True, "cards": 0, "stopped": False, "answerFacts": 3, "wanted": 7, "included": 7, "excluded": 0})
import os
ONLY = os.environ.get("SC_CASE")  # base-red.py: run ONE case against another verdict; the others return None and are skipped
def run(edit, rc=0):
    if ONLY and getattr(edit, "__name__", "") != ONLY: return None
    r = copy.deepcopy(GOOD); edit(r); return v.verdict(r, "abcdef0123", rc)
def need(line, token):
    if line is None: return
    assert token in line, f"expected {token!r} in {line!r}"
assert ONLY or " PASS store=real " in run(lambda r: None), "the unedited good result must PASS"
SYN = copy.deepcopy(GOOD); SYN["turnB"].update(wanted=4, included=4); SYN["newold"] = []  # a synthetic store has no old facts: the reply must state 3 fresh + 1 corrected
assert ONLY or " PASS " not in v.verdict(copy.deepcopy(SYN), "abcdef0123", 0, "synth") and "SYNTH-PASS" in v.verdict(copy.deepcopy(SYN), "abcdef0123", 0, "synth"), "a synthetic store never yields PASS"
def refused(r): r["save"]["rows"][0]["code"] = "CAPTURE_PENDING"
need(run(refused), "save-refused(CAPTURE_PENDING=1)")
def holdabort(r): r["save"]["rows"][1]["code"] = "HOLD_ABORT"
need(run(holdabort), "save-refused(HOLD_ABORT=1)")
def inactive(r): r["save"]["rows"][2]["state"] = "pending"
need(run(inactive), "save-not-active")
def slow(r): r["save"]["rows"][0]["ms"] = 31000
need(run(slow), "save-slow")
def card(r): r["turn1"]["cards"] = 1
need(run(card), "approval-card=1")
def stopped(r): r["turn1"]["stopped"] = True
need(run(stopped), "turn1-not-completed")
def noreply2(r): r["turn2"]["ended"] = False
need(run(noreply2), "turn2-not-completed")
def holdline(r): r["start1"]["holdCodes"] = 2
need(run(holdline), "own-write-hold-lines=2")
def keyword1(r): r["recall1"][0].update(fullAfterMs=None, partial=True, recallMode="keyword")
need(run(keyword1), "recall1-full-search=2/3")
def keyword2(r): r["recall2"][1].update(fullAfterMs=None, partial=True)
need(run(keyword2), "recall2-full-search=2/3")
def overbudget(r): r["recall1"][0]["maxMs"] = 6000
need(run(overbudget), "recall1-call-over-budget")
def late(r): r["recall2"][0]["fullAfterMs"] = 31000
need(run(late), "recall2-full-after-deadline")
def toolerr(r): r["recall1"][0]["error"] = "OTHER_REFUSAL"
need(run(toolerr), "recall1-error")
def dispatch(r): r["start2"]["dispatch"] = ["off"]
assert ONLY or " PASS " in run(dispatch), "the dispatch log line is not gated (MAIN memsweep J)"
def answer(r): r["turn2"]["answerFacts"] = 2
need(run(answer), "turn2-answer-facts=2/3")
def exitcode(r): r["start1"]["exit"] = -9
need(run(exitcode), "server-exit=-9/0")
def fatal(r): r["start1"]["fatal"] = 1
need(run(fatal), "fatal=1")
need(run(lambda r: None, rc=1), "vitest-rc=1")
def threerows(r): r["save"]["rows"].pop()
need(run(threerows), "save-rows=2")
print("MEMGATE-SELFCHECK PASS 19 cases")

def old_keyword1(r): r["old1"][2].update(fullAfterMs=None, partial=True, recallMode="keyword")
need(run(old_keyword1), "old1-full-search=2/3")
def old_missing2(r): r["old2"] = []
need(run(old_missing2), "old2-full-search=0/3")
def old_miss(r): r["old2"][0].update(fullAfterMs=None, hit=False)
need(run(old_miss), "old2-full-search=2/3")
def old_over(r): r["old1"][0]["maxMs"] = 6000
need(run(old_over), "old1-call-over-budget")
def paged_old(r): r["old2"][0].update(paged=True)
need(run(paged_old), "old2-full-search=2/3")
def paged_fact(r): r["recall1"][0].update(paged=True)
need(run(paged_fact), "recall1-full-search=2/3")
def fallback_old(r): r["old1"][1].update(fallback=True)
need(run(fallback_old), "old1-full-search=2/3")
def incomplete_old(r): r["old1"][2].update(incomplete=True)
need(run(incomplete_old), "old1-full-search=2/3")
def helper_slow(r): r["start1"]["stop"]["maxGoneMs"] = 5100
need(run(helper_slow), "start1-helper-stop(leftover=0,strays=0,maxMs=5100)")
def helper_left(r): r["start2"]["stop"]["leftover"] = 1
need(run(helper_left), "start2-helper-stop(leftover=1,")
def helper_stray(r): r["start1"]["stop"]["strays"] = 2
need(run(helper_stray), "start1-helper-stop(leftover=0,strays=2,")
def stop_unmeasured(r): r["start2"].pop("stop")
need(run(stop_unmeasured), "start2-stop-unmeasured")
print("OLD-CASES-OK")
def forced_fast(r): r["start1"]["stop"]["forced"] = 1
need(run(forced_fast), "start1-helper-forced(forced=1,unlogged=0,workers=1)")
def forced_unlogged(r): r["start2"]["stop"].update(unlogged=1, logged=0)
need(run(forced_unlogged), "start2-helper-forced(forced=0,unlogged=1,workers=1)")
def exit_log_missing(r): r["start1"]["stop"].pop("unlogged")
need(run(exit_log_missing), "start1-exit-log-missing")
def nothread(r): r["thread2"] = {"status": 500, "created": False}
need(run(nothread), "newthread-not-created(status=500)")
def nothread_absent(r): r.pop("thread2")
need(run(nothread_absent), "newthread-not-created")
def new_miss(r): r["new1"][1].update(fullAfterMs=None, hit=False)
need(run(new_miss), "newthread-fresh-full-search=2/3")
def new_paged(r): r["new1"][0].update(paged=True)
need(run(new_paged), "newthread-fresh-full-search=2/3")
def newold_miss(r): r["newold"][2].update(fullAfterMs=None, hit=False)
need(run(newold_miss), "newthread-old-full-search=2/3")
def corr_old_form(r): r["newcorr"][0].update(wantOk=False)
need(run(corr_old_form), "corrected-form-recalled=0/1")
def corr_old_seen(r): r["newcorr"][0].update(avoidSeen=True)
need(run(corr_old_seen), "corrected-form-recalled=0/1")
def gone_recalled(r): r["newgone"][0].update(found=True, hit=True)
need(run(gone_recalled), "forgotten-fact-recalled")
def gone_not_full(r): r["newgone"][0].update(fullAfterMs=None, paged=True)
need(run(gone_not_full), "forgotten-absence-not-proven-by-full-search")
def turnb_missing_fact(r): r["turnB"]["included"] = 3  # e.g. the 3 old facts missing from the reply
need(run(turnb_missing_fact), "turnB-answer-included=3/7")
def turnb_forgotten(r): r["turnB"]["excluded"] = 1
need(run(turnb_forgotten), "turnB-answer-has-forgotten-or-old-form=1")
def turnb_card(r): r["turnB"]["cards"] = 1
need(run(turnb_card), "turnB-approval-card=1")
def fixture_refused(r): r["mutate"]["goneSave"] = "CAPTURE_PENDING"
need(run(fixture_refused), "gone-fixture(save=CAPTURE_PENDING,action=200)")
def fixture_action(r): r["mutate"].update(corrAction=409, corrActionCode="MEMORY_CHANGED")
need(run(fixture_action), "corr-fixture(save=ok,action=409,MEMORY_CHANGED)")
def new_dropped(r): r.pop("new1")
need(run(new_dropped), "newthread-fresh-full-search=0/3")
def paused_leak(r): r["paused"]["during"][1]["hit"] = True
need(run(paused_leak), "paused-leak=1/3")
def paused_lost(r): r["paused"]["after"][2].update(fullAfterMs=None, hit=False)
need(run(paused_lost), "paused-then-resumed-full-search=2/3")
def paused_action(r): r["paused"]["pause"] = 409
need(run(paused_action), "paused-action(409,200)")
def paused_nosearch(r): r["paused"]["during"] = []
need(run(paused_nosearch), "paused-search-missing")
def workers_unlogged(r): r["start1"]["stop"].update(workers=2, logged=2, unlogged=1)  # equal TOTALS (2 logged, 2 seen) but one seen pid has no row
need(run(workers_unlogged), "start1-helper-forced(forced=0,unlogged=1,workers=2)")
def turnb_expect_shrunk(r): r["turnB"].update(wanted=3, included=3)
need(run(turnb_expect_shrunk), "turnB-answer-included=3/7")
def paused_infra(r): r["paused"]["during"][1]["error"] = "MAILBOX_TIMEOUT"
need(run(paused_infra), "paused-search-infra-error=1/3")
def paused_unknown(r): r["paused"]["during"][2]["error"] = "OTHER_REFUSAL"  # an unrecognised relay error is not a paused refusal
need(run(paused_unknown), "paused-search-infra-error=1/3")
def paused_refusal_ok(r): r["paused"]["during"][1]["error"] = "PAUSED_REFUSAL"
assert ONLY or "paused-" not in (run(paused_refusal_ok) or ""), "a product refusal while paused is the expected outcome"
def paused_invalid(r): r["paused"]["during"][0]["error"] = "INVALID_RESPONSE"  # a non-error answer without a hits array is not proof of pausing
need(run(paused_invalid), "paused-search-infra-error=1/3")
def sharedmsg(r): r["fixtureMsgs"]["goneOwnThread"] = False
need(run(sharedmsg), "gone-fixture-shares-message")
def nofixturemsgs(r): del r["fixtureMsgs"]
need(run(nofixturemsgs), "gone-fixture-shares-message")
def sibwiped(r): r["newsib"][0].update(hit=False)
need(run(sibwiped), "sibling-survives-forget=0/1")
def sibmissing(r): del r["newsib"]
need(run(sibmissing), "sibling-survives-forget=0/1")
def sibpaged(r): r["newsib"][0].update(paged=True)
need(run(sibpaged), "sibling-survives-forget=0/1")
def sibunsaved(r): r["mutate"]["sibSave"] = "CAPTURE_PENDING"
need(run(sibunsaved), "sib-fixture(save=CAPTURE_PENDING)")
def nowalok(r): r["index"] = "with"
need(run(nowalok), "index-not-with-walok=with")
def noindex(r): r["index"] = "none"
need(run(noindex), "index-not-with-walok=none")
def walokrebuilt(r): r["walok"]["source"] = "rebuilt"
need(run(walokrebuilt), "walok-not-live-pair(source=rebuilt,sidecars=2)")
def walokhalf(r): r["walok"]["sidecars"] = 1
need(run(walokhalf), "walok-not-live-pair(source=live,sidecars=1)")
def walokmissing(r): del r["walok"]
need(run(walokmissing), "walok-not-live-pair(source=None,sidecars=None)")
print("MEMGATE-SELFCHECK3 PASS 72 cases")
