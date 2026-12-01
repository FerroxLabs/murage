# q1024-memgate r6 receipts: base + mutants of search-class.mjs through search-class-selfcheck.mjs. python3 -I receipts3.py <outdir>  (cwd = scripts/memgate)
import subprocess, sys, re, os
J = sys.argv[1]; os.makedirs(J, exist_ok=True); rows = []
def wline(msg):
    n = [i + 1 for i, l in enumerate(open("search-class-selfcheck.mjs").read().split("\n")) if "fail(" in l and msg in l]
    assert len(n) == 1, msg; return "search-class-selfcheck.mjs:%d" % n[0]
def run(name, mod, tgt, only="all"):
    p = subprocess.run(["node", "search-class-selfcheck.mjs", mod], capture_output=True, text=True, env={**os.environ, "SC_ONLY": only})
    log = f"{J}/{name}.log"; open(log, "w").write(p.stdout + p.stderr)
    m = re.search(r"^(\w*Error)", p.stderr, re.M); f = re.search(r"\((search-class-selfcheck\.mjs:\d+)\)", p.stderr)
    rows.append((name, tgt, m.group(1) if m else "NONE", f.group(1) if f else "none", log))
def mut(name, old, new, tgt):
    t = open("search-class.mjs").read(); assert t.count(old) == 1, (name, old)
    out = f"{J}/m-{name}.mjs"; open(out, "w").write(t.replace(old, new)); run(name, out, tgt)
INV = "an answer without a hits array was not INVALID_RESPONSE"
run("BASE-9c0d3f2e2f-recall-malformed", "base-search-class-9c0d3f2e2f.mjs", wline("a successful answer without a hits array was not INVALID_RESPONSE"), "recall")
run("BASE-9c0d3f2e2f-paused-anyrecord", "base-search-class-9c0d3f2e2f.mjs", wline("a paused answer holding any other record was not a leak"), "paused")
run("BASE-7538b6c74e-paused-invalid", "base-search-class-7538b6c74e.mjs", wline("a paused answer without a hits array was not INVALID_RESPONSE"), "paused")
mut("M-recall-invalid-ignored", 'r.isError ? classify(r) : (v.invalid ? "INVALID_RESPONSE" : null)', 'r.isError ? classify(r) : null', wline("a successful answer without a hits array was not INVALID_RESPONSE"))
mut("M-invalid-flag-false", 'invalid: !isError && !Array.isArray(body?.hits)', 'invalid: false', wline("a successful answer without a hits array was not INVALID_RESPONSE"))
mut("M-recall-nonarray-ok", 'invalid: !isError && !Array.isArray(body?.hits)', 'invalid: !isError && body?.hits === undefined', wline("a successful answer with a non-array hits was not INVALID_RESPONSE"))
mut("M-recall-error-dropped", 'return r.isError ? classify(r) : (v.invalid', 'return (v.invalid', wline("a refusal lost its class"))
mut("M-recall-noop-valid", 'return r.isError ? classify(r) : (v.invalid ? "INVALID_RESPONSE" : null);', 'return "INVALID_RESPONSE";', wline("a valid empty answer was not accepted"))
mut("M-paused-invalid-ignored", 'error = r.isError ? (asJson(r.text)?.error === "MEMORY_NOT_ACTIVE" ? "PAUSED_REFUSAL" : classify(r)) : (v.invalid ? "INVALID_RESPONSE" : null)', 'error = r.isError ? (asJson(r.text)?.error === "MEMORY_NOT_ACTIVE" ? "PAUSED_REFUSAL" : classify(r)) : null', wline("a paused answer without a hits array was not INVALID_RESPONSE"))
mut("M-paused-code-loose", '=== "MEMORY_NOT_ACTIVE"', '!== undefined', wline("another refusal counted as paused"))
mut("M-paused-code-text", 'asJson(r.text)?.error === "MEMORY_NOT_ACTIVE"', 'r.text.includes("MEMORY_NOT_ACTIVE")', wline("a refusal that is not the exact JSON code counted as paused"))
mut("M-paused-anyrecord-ok", 'hit: v.hits.length > 0 || JSON.stringify(v.hits).includes(token)', 'hit: JSON.stringify(v.hits).includes(token)', wline("a paused answer holding any other record was not a leak"))
mut("M-paused-hit-dropped", 'hit: v.hits.length > 0 || JSON.stringify(v.hits).includes(token)', 'hit: false', wline("a paused answer holding the fixture token was not a leak"))
mut("M-paused-hit-always", 'hit: v.hits.length > 0 || JSON.stringify(v.hits).includes(token)', 'hit: true', wline("an empty paused answer was a leak"))
mut("M-paused-head-dropped", 'head: r.isError ? r.text.replace(/\\s+/g, " ").slice(0, 100) : null', 'head: null', wline("a refusal lost its head text"))
mut("M-view-hits-leak", 'const hits = Array.isArray(body?.hits) ? body.hits : [];', 'const hits = Array.isArray(body?.hits) ? body.hits : [body];', wline("a malformed answer produced hits"))
bad = 0; out = open(f"{J}/receipts-c.tsv", "w"); out.write("mutant\ttargeted_file:line\terror_class\tobserved_file:line\tlog\n")
for r in rows:
    ok = r[2] == "AssertionError" and r[1] == r[3]; bad += not ok
    out.write("\t".join(r) + "\n"); print(("OK  " if ok else "BAD ") + " ".join(r[:4]))
print("RECEIPT-CHECK-C", "PASS %d/%d" % (len(rows), len(rows)) if not bad else "FAIL %d" % bad); sys.exit(1 if bad else 0)
