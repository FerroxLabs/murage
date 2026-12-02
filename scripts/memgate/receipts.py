import subprocess, sys, re
J = sys.argv[1]; V = "memgate-verdict.py"; S = "memgate-selfcheck.py"
src = open(V).read(); sc = open(S).read().split("\n")
def target(fn):
    for i, l in enumerate(sc, 1):
        if l.startswith(f"need(run({fn})"): return i
    raise SystemExit("no target " + fn)
M = [
 ("M-refusal-ignored", 'if refused: f.append("save-refused', 'if False: f.append("save-refused', "refused"),
 ("M-notactive-ignored", 'f.append("save-not-active")', 'pass', "inactive"),
 ("M-slow-ignored", 'f.append("save-slow")', 'pass', "slow"),
 ("M-card-ignored", 'if t1.get("cards", 0) or t2.get("cards", 0): f.append', 'if False: f.append', "card"),
 ("M-stop-ignored", 'if not t1.get("ended") or t1.get("stopped"): f.append("turn1-not-completed")', 'pass', "stopped"),
 ("M-holdline-ignored", 'f.append("own-write-hold-lines=%d"', 'pass; _x=("%d"', "holdline"),
 ("M-keyword-counts-as-full", 'found[k] = sum(1 for x in rr if x.get("fullAfterMs") is not None and not (x.get("paged") or x.get("fallback") or x.get("incomplete")))', 'found[k] = sum(1 for x in rr if x.get("hit"))', "keyword1"),
 ("M-deadline-ignored", 'if any((x.get("fullAfterMs") or 0) > b.get("recallMs", 30000) for x in rr): f.append', 'if False: f.append', "late"),
 ("M-budget-ignored", 'if any(x.get("maxMs", 0) > sb for x in rr): f.append("%s-call-over-budget" % k)', 'pass', "overbudget"),
 ("M-exit-ignored", 'if s1.get("exit") != 0 or s2.get("exit") != 0: f.append', 'if False: f.append', "exitcode"),
 ("M-answer-ignored", 'if t.get("answerFacts", 0) != 3: f.append', 'if False: f.append', "answer"),

 ("M-old-ignored", '("recall1", "recall2", "old1", "old2") if store == "real" else', '("recall1", "recall2") if store == "real" else', "old_keyword1"),
 ("M-old-revert-base", '("recall1", "recall2", "old1", "old2") if store == "real" else ("recall1", "recall2")', '("recall1", "recall2")', "old_keyword1"),
 ("M-old-noop-missing-ok", 'rr = r.get(k, [])\n', 'rr = r.get(k, [])\n        if k.startswith("old") and not rr: continue\n', "old_missing2"),
 ("M-old-keyword-counts-as-full", 'found[k] = sum(1 for x in rr if x.get("fullAfterMs") is not None and not', 'found[k] = sum(1 for x in rr if (x.get("fullAfterMs") is not None or (k.startswith("old") and x.get("hit"))) and not', "old_keyword1"),
 ("M-old-budget-ignored", 'if any(x.get("maxMs", 0) > sb for x in rr): f.append("%s-call-over-budget" % k)', 'if k.startswith("recall") and any(x.get("maxMs", 0) > sb for x in rr): f.append("%s-call-over-budget" % k)', "old_over"),
 ("M-old-drop-dropped", 'rr = r.get(k, [])', 'rr = r.get(k, []) or ([dict(fullAfterMs=1, maxMs=1)] * 3 if k.startswith("old") else [])', "old_missing2"),

 ("M-paged-counts-as-full", ' and not (x.get("paged") or x.get("fallback") or x.get("incomplete"))', '', "paged_old"),
 ("M-fallback-counts-as-full", 'x.get("paged") or x.get("fallback") or x.get("incomplete")', 'x.get("paged") or x.get("incomplete")', "fallback_old"),
 ("M-incomplete-counts-as-full", 'x.get("paged") or x.get("fallback") or x.get("incomplete")', 'x.get("paged") or x.get("fallback")', "incomplete_old"),
 ("M-helper-slow-ignored", ' or st.get("maxGoneMs", 0) >= 4500', '', "helper_slow"),
 ("M-helper-leftover-ignored", 'elif st.get("leftover", 0) or ', 'elif st.get("strays", 0) or ', "helper_left"),
 ("M-helper-stray-ignored", 'st.get("leftover", 0) or st.get("strays", 0) or ', 'st.get("leftover", 0) or ', "helper_stray"),
 ("M-stop-unmeasured-ignored", 'if not isinstance(st, dict): f.append("%s-stop-unmeasured" % n)', 'if not isinstance(st, dict): pass', "stop_unmeasured"),
 ("M-nothread-ignored", 'if not th.get("created"): f.append("newthread-not-created', 'if False: f.append("newthread-not-created', "nothread"),
 ("M-newfresh-ignored", 'if len(r.get("new1", [])) != 3 or n1 != 3: f.append', 'if False: f.append', "new_miss"),
 ("M-newfresh-noop", 'n1 = sum(1 for x in r.get("new1", []) if isfull(x))', 'n1 = 3', "new_miss"),
 ("M-newfresh-drop-dropped", 'n1 = sum(1 for x in r.get("new1", []) if isfull(x))', 'n1 = sum(1 for x in (r.get("new1", []) or [dict(fullAfterMs=1)] * 3) if isfull(x))', "new_dropped"),
 ("M-newfresh-paged-counts", 'isfull = lambda x: x.get("fullAfterMs") is not None and not (x.get("paged") or x.get("fallback") or x.get("incomplete"))', 'isfull = lambda x: x.get("fullAfterMs") is not None', "new_paged"),
 ("M-newold-ignored", 'if store == "real" and (len(r.get("newold", [])) != 3 or n_old != 3): f.append', 'if False: f.append', "newold_miss"),
 ("M-corr-want-ignored", 'isfull(x) and x.get("wantOk") and not x.get("avoidSeen")', 'isfull(x) and not x.get("avoidSeen")', "corr_old_form"),
 ("M-corr-avoid-ignored", 'isfull(x) and x.get("wantOk") and not x.get("avoidSeen")', 'isfull(x) and x.get("wantOk")', "corr_old_seen"),
 ("M-gone-found-ignored", 'if any(x.get("found") for x in gr): f.append("forgotten-fact-recalled")', 'if False: f.append("forgotten-fact-recalled")', "gone_recalled"),
 ("M-gone-notfull-ignored", 'ngone = sum(1 for x in gr if isfull(x) and not x.get("found"))', 'ngone = sum(1 for x in gr if not x.get("found"))', "gone_not_full"),
 ("M-turnb-include-ignored", 'if tb.get("included", -1) != need_n or tb.get("wanted") != need_n: f.append', 'if False: f.append', "turnb_missing_fact"),
 ("M-turnb-exclude-ignored", 'if tb.get("excluded", 1): f.append', 'if False: f.append', "turnb_forgotten"),
 ("M-turnb-card-ignored", 'if tb.get("cards", 0): f.append', 'if False: f.append', "turnb_card"),
 ("M-fixture-ignored", 'if mu.get(nm + "Save") != "ok" or mu.get(nm + "Action") != 200: f.append', 'if False: f.append', "fixture_refused"),
 ("M-forced-ignored", 'elif st.get("forced", 0) or st.get("unlogged", 0): f.append', 'elif False: f.append', "forced_fast"),
 ("M-forced-unlogged-ignored", ' or st.get("unlogged", 0): f.append("%s-helper-forced', ': f.append("%s-helper-forced', "forced_unlogged"),
 ("M-exitlog-missing-ignored", 'elif st.get("forced") is None or st.get("unlogged") is None: f.append', 'elif False: f.append', "exit_log_missing"),
 ("M-paused-leak-ignored", 'elif any(x.get("hit") for x in pz["during"]): f.append', 'elif False: f.append', "paused_leak"),
 ("M-paused-lost-ignored", 'if len(pz.get("after", [])) != 3 or back != 3: f.append', 'if False: f.append', "paused_lost"),
 ("M-paused-action-ignored", 'if pz.get("pause") != 200 or pz.get("resume") != 200: f.append', 'if False: f.append', "paused_action"),
 ("M-paused-noop", 'if len(pz.get("during", [])) != 3: f.append("paused-search-missing")', 'if False: f.append("paused-search-missing")', "paused_nosearch"),
 ("M-unlogged-key-ignored", 'elif st.get("forced", 0) or st.get("unlogged", 0): f.append', 'elif st.get("forced", 0) or st.get("workers", 0) > st.get("logged", 0): f.append', "workers_unlogged"),
 ("M-turnb-expectation-circular", 'if tb.get("included", -1) != need_n or tb.get("wanted") != need_n: f.append', 'if tb.get("included", -1) != tb.get("wanted", -2): f.append', "turnb_expect_shrunk"),
 ("M-paused-unknown-counts", 'x.get("error") not in (None, "PAUSED_REFUSAL") for x in pz["during"]): f.append("paused-search-infra-error=%d/3" % sum(1 for x in pz["during"] if x.get("error") not in (None, "PAUSED_REFUSAL"))', 'x.get("error") not in (None, "PAUSED_REFUSAL", "OTHER_REFUSAL") for x in pz["during"]): f.append("paused-search-infra-error=%d/3" % sum(1 for x in pz["during"] if x.get("error") not in (None, "PAUSED_REFUSAL", "OTHER_REFUSAL"))', "paused_unknown"),
 ("M-paused-invalid-counts", 'x.get("error") not in (None, "PAUSED_REFUSAL") for x in pz["during"]): f.append("paused-search-infra-error=%d/3" % sum(1 for x in pz["during"] if x.get("error") not in (None, "PAUSED_REFUSAL"))', 'x.get("error") not in (None, "PAUSED_REFUSAL", "INVALID_RESPONSE") for x in pz["during"]): f.append("paused-search-infra-error=%d/3" % sum(1 for x in pz["during"] if x.get("error") not in (None, "PAUSED_REFUSAL", "INVALID_RESPONSE"))', "paused_invalid"),
 ("M-paused-infra-ignored", 'elif any(x.get("error") not in (None, "PAUSED_REFUSAL") for x in pz["during"]): f.append', 'elif False: f.append', "paused_infra"),
]
rows = ["mutant\ttargeted_file:line\terror_class\tobserved_file:line\tlog"]
for name, old, new, fn in M:
    assert old in src, name
    open(f"{J}/v-{name}.py", "w").write(src.replace(old, new, 1))
    p = subprocess.run([sys.executable, "-I", S, f"{J}/v-{name}.py"], capture_output=True, text=True)
    log = f"{J}/{name}.log"; open(log, "w").write(p.stdout + p.stderr)
    cls = (re.findall(r"^(\w*Error)", p.stderr, re.M) or ["NONE"])[-1]
    fr = re.findall(r'File "[^"]*memgate-selfcheck.py", line (\d+)', p.stderr)
    obs = f"memgate-selfcheck.py:{fr[-2]}" if len(fr) >= 2 else "none"
    rows.append(f"{name}\tmemgate-selfcheck.py:{target(fn)}\t{cls}\t{obs}\t{log}")
open(f"{J}/receipts.tsv", "w").write("\n".join(rows) + "\n")
bad = 0
for l in rows[1:]:
    m, t, c, o, _ = l.split("\t"); ok = c == "AssertionError" and o == t; bad += not ok
    print(("OK  " if ok else "BAD ") + m, t, c, o)
print("RECEIPT-CHECK", "PASS %d/%d" % (len(rows)-1, len(rows)-1) if not bad else f"FAIL {bad}")
