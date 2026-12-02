# q1024-memgate r8 receipts: base + mutants of search-class.mjs through search-class-selfcheck.mjs. python3 -I receipts4.py <outdir>  (cwd = scripts/memgate)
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
    out = f"{J}/m-{name}.mjs"; open(out, "w").write(t.replace(old, new)); run(name, out, tgt, "mut")
run("BASE-8eab1e3dd8-mut-raw", "base-search-class-8eab1e3dd8.mjs", wline("raw refusal text escaped into the mutate row"), "mut")
mut("M-mut-raw", 'r.isError ? { [`${name}Refusal`]: refusalId(r.text) } : {}', 'r.isError ? { [`${name}Refusal`]: r.text.slice(0, 120) } : {}', wline("raw refusal text escaped into the mutate row"))
mut("M-mut-noop", 'r.isError ? { [`${name}Refusal`]: refusalId(r.text) } : {}', '{}', wline("a refused fixture save lost its refusal id"))
mut("M-mut-drop", '{ [`${name}Refusal`]: refusalId(r.text) }', '{ [`${name}Refusal`]: null }', wline("a refused fixture save lost its refusal id"))
mut("M-mut-always", 'r.isError ? { [`${name}Refusal`]: refusalId(r.text) } : {}', '{ [`${name}Refusal`]: refusalId(r.text) }', wline("a successful fixture save carried a refusal field"))
mut("M-id-no-ws-norm", '.update(String(text).replace(/\\s+/g, " "))', '.update(String(text))', wline("refusal id is not whitespace-normalised on the hash"))
bad = 0; out = open(f"{J}/receipts-d.tsv", "w"); out.write("mutant\ttargeted_file:line\terror_class\tobserved_file:line\tlog\n")
for r in rows:
    ok = r[2] == "AssertionError" and r[1] == r[3]; bad += not ok
    out.write("\t".join(r) + "\n"); print(("OK  " if ok else "BAD ") + " ".join(r[:4]))
print("RECEIPT-CHECK-R8", "PASS %d/%d" % (len(rows), len(rows)) if not bad else "FAIL %d" % bad); sys.exit(1 if bad else 0)
