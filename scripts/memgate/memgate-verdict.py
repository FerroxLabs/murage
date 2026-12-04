#!/usr/bin/env python3
"""q1024-memgate verdict: python3 -I memgate-verdict.py <result.json> <sha10> <vitest-rc> -> one MEMGATE-1024 line (counts and codes only)."""
import json, sys
def verdict(r, sha, rc, store="real"):
    f = []
    b = r.get("budgets", {}); sb = b.get("searchMs", 5000); vb = b.get("saveMs", 30000)
    rows = r.get("save", {}).get("rows", [])
    codes = {}
    for x in rows: codes[x["code"]] = codes.get(x["code"], 0) + 1
    refused = sum(n for c, n in codes.items() if c != "ok")
    if len(rows) != 3: f.append("save-rows=%d" % len(rows))
    if refused: f.append("save-refused(%s)" % ",".join("%s=%d" % kv for kv in sorted(codes.items()) if kv[0] != "ok"))
    if any(x["code"] == "ok" and (x.get("state") != "active" or x.get("pendingReview") is not False) for x in rows): f.append("save-not-active")
    if any(x["ms"] > vb for x in rows): f.append("save-slow")
    t1, t2 = r.get("turn1", {}), r.get("turn2", {})
    if t1.get("cards", 0) or t2.get("cards", 0): f.append("approval-card=%d" % (t1.get("cards", 0) + t2.get("cards", 0)))
    if not t1.get("ended") or t1.get("stopped"): f.append("turn1-not-completed")
    if not t2.get("ended") or t2.get("stopped"): f.append("turn2-not-completed")
    s1, s2 = r.get("start1", {}), r.get("start2", {})
    # MAIN rulings L: the server (and its capture worker) must stop cleanly on SIGTERM: any exit but 0 (a -9 = the rig had to SIGKILL it) fails
    if s1.get("exit") != 0 or s2.get("exit") != 0: f.append("server-exit=%s/%s" % (s1.get("exit"), s2.get("exit")))
    # MAIN ruling L (Astra: only the parent exit was gated): every helper under the server ends by itself, well before the controller's 5 s SIGKILL grace
    for n, s in (("start1", s1), ("start2", s2)):
        st = s.get("stop")
        if not isinstance(st, dict): f.append("%s-stop-unmeasured" % n)
        elif st.get("forced") is None or st.get("unlogged") is None: f.append("%s-exit-log-missing" % n)
        # Astra 901fcaa203: a helper that ended on a signal / was sent SIGKILL is a forced death however fast it vanished; helpers seen but none logged = unknown = fail
        elif st.get("forced", 0) or st.get("unlogged", 0): f.append("%s-helper-forced(forced=%s,unlogged=%s,workers=%s)" % (n, st.get("forced", 0), st.get("unlogged", 0), st.get("workers", 0)))
        elif st.get("leftover", 0) or st.get("strays", 0) or st.get("maxGoneMs", 0) >= 4500: f.append("%s-helper-stop(leftover=%s,strays=%s,maxMs=%s)" % (n, st.get("leftover", 0), st.get("strays", 0), st.get("maxGoneMs", 0)))
    if s1.get("holdCodes", 0) or s2.get("holdCodes", 0): f.append("own-write-hold-lines=%d" % (s1.get("holdCodes", 0) + s2.get("holdCodes", 0)))
    if s1.get("fatal", 0): f.append("fatal=%d" % s1["fatal"])
    mx = 0; found = {}; kw = 0; late = 0
    # MAIN-RULING memint-6 (3): 3 OLD records of the owner's own store (ids only) must ALSO come back by full search, before and after the restart;
    # a real store with fewer than 3 picks is a failure, never a skip (only a synthetic store has none)
    for k in (("recall1", "recall2", "old1", "old2") if store == "real" else ("recall1", "recall2")):
        rr = r.get(k, [])
        # FULL = answered in full AND not paged / recent fallback / incomplete (MAIN-RULING memint-6 (1)); the verdict re-checks the flags the rig recorded
        found[k] = sum(1 for x in rr if x.get("fullAfterMs") is not None and not (x.get("paged") or x.get("fallback") or x.get("incomplete")))
        kw += sum(1 for x in rr if x.get("keywordFirst"))
        if len(rr) != 3 or found[k] != 3: f.append("%s-full-search=%d/3" % (k, found[k]))
        if any(x.get("error") for x in rr): f.append("%s-error" % k)
        if any((x.get("fullAfterMs") or 0) > b.get("recallMs", 30000) for x in rr): f.append("%s-full-after-deadline" % k)
        if any(x.get("maxMs", 0) > sb for x in rr): f.append("%s-call-over-budget" % k)
        mx = max([mx] + [x.get("maxMs", 0) for x in rr])
    # MAIN-RULING memgate-2: a BRAND-NEW thread of the same bot, after the restart, natural questions, same reply. A real store must also have the old facts.
    isfull = lambda x: x.get("fullAfterMs") is not None and not (x.get("paged") or x.get("fallback") or x.get("incomplete"))
    th = r.get("thread2") or {}; tb = r.get("turnB") or {}; mu = r.get("mutate") or {}
    n1 = n_old = ncorr = ngone = None
    if not th.get("created"): f.append("newthread-not-created(status=%s)" % th.get("status"))
    else:
        n1 = sum(1 for x in r.get("new1", []) if isfull(x)); n_old = sum(1 for x in r.get("newold", []) if isfull(x))
        if len(r.get("new1", [])) != 3 or n1 != 3: f.append("newthread-fresh-full-search=%d/3" % n1)
        if store == "real" and (len(r.get("newold", [])) != 3 or n_old != 3): f.append("newthread-old-full-search=%d/3" % n_old)
        cr, gr = r.get("newcorr", []), r.get("newgone", [])
        ncorr = sum(1 for x in cr if isfull(x) and x.get("wantOk") and not x.get("avoidSeen"))
        if len(cr) != 1 or ncorr != 1: f.append("corrected-form-recalled=%d/1" % ncorr)
        ngone = sum(1 for x in gr if isfull(x) and not x.get("found"))
        if any(x.get("found") for x in gr): f.append("forgotten-fact-recalled")
        elif len(gr) != 1 or ngone != 1: f.append("forgotten-absence-not-proven-by-full-search")
        # MAIN-RULING memroot (2): the sibling saved from the SAME owner message as the forgotten (d) fixture is still found by FULL search
        sr = r.get("newsib", []); nsib = sum(1 for x in sr if isfull(x) and x.get("hit"))
        if len(sr) != 1 or nsib != 1: f.append("sibling-survives-forget=%d/1" % nsib)
        for k, rr in (("new1", r.get("new1", [])), ("newold", r.get("newold", [])), ("newcorr", cr), ("newgone", gr), ("newsib", sr)):
            if any(x.get("error") for x in rr): f.append("%s-error" % k)
            if any(x.get("maxMs", 0) > sb for x in rr): f.append("%s-call-over-budget" % k)
            if any((x.get("fullAfterMs") or 0) > b.get("recallMs", 30000) for x in rr): f.append("%s-full-after-deadline" % k)
        if not tb.get("ended") or tb.get("stopped"): f.append("turnB-not-completed")
        if tb.get("cards", 0): f.append("turnB-approval-card=%d" % tb["cards"])
        # the expectation is fixed by the rig (3 fresh + 1 corrected + 3 old on a real store), never derived from what came back
        need_n = 4 + (3 if store == "real" else 0)
        if tb.get("included", -1) != need_n or tb.get("wanted") != need_n: f.append("turnB-answer-included=%s/%s" % (tb.get("included"), need_n))
        if tb.get("excluded", 1): f.append("turnB-answer-has-forgotten-or-old-form=%s" % tb.get("excluded"))
    # CLAIMS row 10: paused = no saved fact surfaces; resumed = every saved fact is back by full search
    if th.get("created"):
        pz = r.get("paused") or {}
        if pz.get("pause") != 200 or pz.get("resume") != 200: f.append("paused-action(%s,%s)" % (pz.get("pause"), pz.get("resume")))
        if len(pz.get("during", [])) != 3: f.append("paused-search-missing")
        elif any(x.get("hit") for x in pz["during"]): f.append("paused-leak=%d/3" % sum(1 for x in pz["during"] if x.get("hit")))
        # a paused search ends in the product's own paused refusal (the rig classes the exact code MEMORY_NOT_ACTIVE) or an empty answer; a timeout / closed mount proves nothing about pausing
        elif any(x.get("error") not in (None, "PAUSED_REFUSAL") for x in pz["during"]): f.append("paused-search-infra-error=%d/3" % sum(1 for x in pz["during"] if x.get("error") not in (None, "PAUSED_REFUSAL")))
        back = sum(1 for x in pz.get("after", []) if isfull(x))
        if len(pz.get("after", [])) != 3 or back != 3: f.append("paused-then-resumed-full-search=%d/3" % back)
    # MAIN board :9608: the (d) fixture is forgotten by the owner, and a Forget ends its source message for every record saved from it, so (d) must be said in its OWN
    # owner message; a result that does not say so (older rig, shared message) cannot carry a PASS
    if not (r.get("fixtureMsgs") or {}).get("goneOwnThread"): f.append("gone-fixture-shares-message")
    # the (c)/(d) fixtures must have been made by the product's own actions: a refused save or action makes the rows above meaningless
    # MAIN-RULING memroot (1): index=with (no -walok) or index=none (MG_INDEX=0, report only) is never the gate: with no -walok the index writer stopped at open (no_walok): that run was a keyword run, never a with-index gate
    if store == "real" and r.get("index") != "with+walok": f.append("index-not-with-walok=%s" % r.get("index"))
    # only the owner's REAL sidecars (-walok AND -walattempt, both copied from the live app) make the gate; a rebuilt or half-copied sidecar is diagnosis only
    wk = r.get("walok") or {}
    if store == "real" and r.get("index") == "with+walok" and (wk.get("source") != "live" or wk.get("sidecars") != 2): f.append("walok-not-live-pair(source=%s,sidecars=%s)" % (wk.get("source"), wk.get("sidecars")))
    if mu.get("sibSave") != "ok": f.append("sib-fixture(save=%s)" % mu.get("sibSave"))
    for nm in ("corr", "gone"):
        if mu.get(nm + "Save") != "ok" or mu.get(nm + "Action") != 200: f.append("%s-fixture(save=%s,action=%s%s)" % (nm, mu.get(nm + "Save"), mu.get(nm + "Action"), ("," + str(mu.get(nm + "ActionCode"))) if mu.get(nm + "ActionCode") else ""))
    d = s2.get("dispatch", [])
    # MAIN memsweep J: the "turn dispatch recall=" log line is NOT gated (recorded only); the answer and the search outcomes are
    for k, t in (("turn1", t1), ("turn2", t2)):
        if t.get("answerFacts", 0) != 3: f.append("%s-answer-facts=%d/3" % (k, t.get("answerFacts", 0)))
    if str(rc) not in ("0", "None") and not f: f.append("vitest-rc=%s" % rc)
    # a synthetic store is a rig smoke test, never a gate result: its pass can never match the real PASS line (review pass 3)
    status = ("PASS" if store == "real" else "SYNTH-PASS") if not f else "FAIL"
    first = [x for x in rows if x["code"] != "ok"]
    return "MEMGATE-1024 %s %s store=%s saved=%d/3 refused=%d cards=%d recall1=%s/3 recall2=%s/3 old1=%s/3 old2=%s/3 new1=%s/3 newold=%s/3 corrected=%s/1 forgotten=%s/1 keywordFirst=%d maxSearchMs=%d pendingCaptureAtSave=%s%s" % (
        sha, status, store, len(rows) - refused, refused, t1.get("cards", 0) + t2.get("cards", 0), found.get("recall1", 0), found.get("recall2", 0), found.get("old1", "na"), found.get("old2", "na"), "na" if n1 is None else n1, "na" if n_old is None else n_old, "na" if ncorr is None else ncorr, "na" if ngone is None else ngone, kw, mx,
        r.get("save", {}).get("pendingCaptureAtSave"), (" fails=" + ";".join(f)) if f else "")
if __name__ == "__main__":
    print(verdict(json.load(open(sys.argv[1])), sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else None, sys.argv[4] if len(sys.argv) > 4 else "real"))
