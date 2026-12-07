# q1024-memgate r10 receipts: mutants of memgate-verdict.py through memgate-selfcheck.py (SC_CASE = the one case the mutant targets). python3 -I receipts5.py <outdir> (cwd = scripts/memgate)
import subprocess, sys, re, os
J = sys.argv[1]; os.makedirs(J, exist_ok=True); rows = []
S = "memgate-selfcheck.py"; src = open(S).read().split("\n")
def need_line(fn): return [i + 1 for i, l in enumerate(src) if l.startswith(f"need(run({fn}),")][0]
V = open("memgate-verdict.py").read()
def mut(name, fn, old, new):
    assert V.count(old) == 1, (name, old); out = f"{J}/m-{name}.py"; open(out, "w").write(V.replace(old, new))
    p = subprocess.run([sys.executable, "-I", S, out], capture_output=True, text=True, env={**os.environ, "SC_CASE": fn})
    log = f"{J}/{name}.log"; open(log, "w").write(p.stdout + p.stderr)
    m = re.search(r"^(\w*Error)", p.stderr, re.M); fr = re.findall(r'File "[^"]*memgate-selfcheck.py", line (\d+)', p.stderr)
    rows.append((name, f"{S}:{need_line(fn)}", m.group(1) if m else "NONE", f"{S}:{fr[-2]}" if len(fr) >= 2 else "none", log))
mut("M-sib-drop", "sibwiped", 'if len(sr) != 1 or nsib != 1: f.append("sibling-survives-forget=%d/1" % nsib)', 'pass')
mut("M-sib-noop", "sibmissing", 'sr = r.get("newsib", []); nsib = sum(1 for x in sr if isfull(x) and x.get("hit"))', 'sr = r.get("newsib", [{"hit": True, "fullAfterMs": 1}]); nsib = 1')
mut("M-sib-paged-ok", "sibpaged", 'nsib = sum(1 for x in sr if isfull(x) and x.get("hit"))', 'nsib = sum(1 for x in sr if x.get("hit"))')
mut("M-sibsave-drop", "sibunsaved", 'if mu.get("sibSave") != "ok": f.append', 'if False: f.append')
mut("M-walok-drop", "nowalok", 'if store == "real" and r.get("index") != "with+walok": f.append("index-not-with-walok=%s" % r.get("index"))', 'pass')
mut("M-walok-with-only", "noindex", 'r.get("index") != "with+walok"', 'r.get("index") == "with"')
mut("M-walok-source-drop", "walokrebuilt", 'if store == "real" and r.get("index") == "with+walok" and (wk.get("source") != "live" or wk.get("sidecars") != 2): f.append(', 'if False: f.append(')
mut("M-walok-pair-drop", "walokhalf", 'or wk.get("sidecars") != 2):', '):')
mut("M-walok-absent-ok", "walokmissing", 'wk = r.get("walok") or {}', 'wk = r.get("walok") or {"source": "live", "sidecars": 2}')
mut("M-ownmsg-drop", "sharedmsg", 'if not (r.get("fixtureMsgs") or {}).get("goneOwnThread"): f.append("gone-fixture-shares-message")', 'pass')
# search-class.mjs helpers (paging flag, live -walok record) through search-class-selfcheck.mjs, SC_ONLY=memroot
SC = open("search-class.mjs").read()
def wline(msg):
    n = [i + 1 for i, l in enumerate(open("search-class-selfcheck.mjs").read().split("\n")) if "fail(" in l and msg in l]
    assert len(n) == 1, msg; return "search-class-selfcheck.mjs:%d" % n[0]
def smut(name, old, new, msg):
    assert SC.count(old) == 1, (name, old); out = f"{J}/m-{name}.mjs"; open(out, "w").write(SC.replace(old, new))
    p = subprocess.run(["node", "search-class-selfcheck.mjs", out], capture_output=True, text=True, env={**os.environ, "SC_ONLY": "memroot"})
    log = f"{J}/{name}.log"; open(log, "w").write(p.stdout + p.stderr)
    m = re.search(r"^(\w*Error)", p.stderr, re.M); f = re.search(r"\((search-class-selfcheck\.mjs:\d+)\)", p.stderr)
    rows.append((name, wline(msg), m.group(1) if m else "NONE", f.group(1) if f else "none", log))
PG = 'typeof body?.nextCursor === "string" || (typeof body?.degradedReason === "string" && /paged/i.test(body.degradedReason))'
smut("M-paged-old-label-only", PG, 'typeof body?.nextCursor === "string" || body?.degradedReason === "semantic-capacity-paged"', "another paged reason was not paged")
smut("M-paged-noop", PG, "false", "a cursor answer was not paged")
smut("M-paged-always", PG, "true", "a non-paged degraded reason was paged")
smut("M-walok-whole-file", 'JSON.parse(buf.subarray(0, 248).toString("utf8").trimEnd())', 'JSON.parse(buf.toString("utf8").trimEnd())', "the live -walok record was not read")
smut("M-walok-noop", 'return typeof v?.fileId === "string" && Number.isInteger(v.seq) ? { fileId: v.fileId, seq: v.seq } : null;', "return null;", "the live -walok record was not read")
smut("M-walok-short-ok", 'buf.length < 256', "buf.length < 10", "a short -walok file was read")
bad = 0; out = open(f"{J}/receipts-r10.tsv", "w"); out.write("mutant\ttargeted_file:line\terror_class\tobserved_file:line\tlog\n")
for r in rows:
    ok = r[2] == "AssertionError" and r[1] == r[3]; bad += not ok
    out.write("\t".join(r) + "\n"); print(("OK  " if ok else "BAD ") + " ".join(r[:4]))
print("RECEIPT-CHECK-R10", "PASS %d/%d" % (len(rows), len(rows)) if not bad else "FAIL %d" % bad); sys.exit(1 if bad else 0)
