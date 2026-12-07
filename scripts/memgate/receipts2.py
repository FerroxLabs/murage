import subprocess, sys, re, os
J = sys.argv[1]
def sh(path, script, only="all"): return subprocess.run(["bash", script, path], capture_output=True, text=True, cwd=J, env={**os.environ, "SC_ONLY": only})
def mjs(path):
    return subprocess.run(["node", path], capture_output=True, text=True, cwd=J)
rows = []
def mutate(src, old, new, out):
    t = open(src).read(); assert old in t, (src, old); open(out, "w").write(t.replace(old, new, 1))
# sweep: mutants of memgate.sh (checked through sweep-selfcheck.sh, which reports its own file:line)
# targeted lines are looked up in the witness itself (the assertion that carries the scenario's own message), never hard-coded
def wline(msg):
    n = [i + 1 for i, l in enumerate(open("sweep-selfcheck.sh").read().split("\n")) if "SWEEP-CHECK FAIL: " + msg in l]
    assert len(n) == 1, msg; return "sweep-selfcheck.sh:%d" % n[0]
L_FOREIGN, L_DOWN = wline("an unmarked foreign"), wline("a marked dir was removed while docker")
SW = [("M-sweep-marker-ignored", '[ -f "$old/.memgate-run" ] || continue', ':', L_FOREIGN, "1"),
      ("M-sweep-dockerfail-is-gone", ' 2>/dev/null) || continue', ' 2>/dev/null) || true', L_DOWN, "3")]
for name, old, new, tgt, only in SW:
    mutate("memgate.sh", old, new, f"m-{name}.sh"); p = sh(f"m-{name}.sh", "sweep-selfcheck.sh", only)
    log = f"{J}/{name}.log"; open(log, "w").write(p.stdout + p.stderr)
    m = re.search(r"FAIL: .*\((sweep-selfcheck\.sh:\d+)\)", p.stdout)
    rows.append((name, tgt, "AssertionError" if m else "NONE", m.group(1) if m else "none", log))
# base: the pre-fix sweep loop (git fc8d58263e memgate.sh) under the same witness
base = subprocess.run(["git", "--git-dir=/root/mb-105-git.git", "show", "fc8d58263e:scripts/memgate/memgate.sh"], capture_output=True, text=True).stdout
loop = base[base.index("for old in $(find"):]; loop = loop[:loop.index("\ndone\n") + 6].replace("-mmin +180", "-mmin +${MG_SWEEP_MIN:-180}")
open("base-sweep.sh", "w").write('PRIV=${1:?}\n' + loop + "exit 0\n")
for nm, only, tgt in (("BASE-sweep-fc8d58263e-foreign", "1", L_FOREIGN), ("BASE-sweep-fc8d58263e-dockerdown", "3", L_DOWN)):
    p = sh("base-sweep.sh", "sweep-selfcheck.sh", only); log = f"{J}/{nm}.log"; open(log, "w").write(p.stdout + p.stderr)
    m = re.search(r"FAIL: .*\((sweep-selfcheck\.sh:\d+)\)", p.stdout)
    rows.append((nm, tgt, "AssertionError" if m else "NONE", m.group(1) if m else "none", log))
# probe mutants through the real-process witness
def sline(msg):
    n = [i + 1 for i, l in enumerate(open("stop-selfcheck.mjs").read().split("\n")) if "fail(" in l and msg in l]
    assert len(n) == 1, msg; return "stop-selfcheck.mjs:%d" % n[0]
PR = [("M-probe-snapshot-once", "stop-probe.mjs", 'if (!parentDone) { for (const pid of descendants(proc.pid)) seen.add(pid); noteWorkers(); }', '', sline("started during shutdown was missed")),
      ("M-probe-one-timestamp", "stop-probe.mjs", 'if (!gone.has(pid) && !alive(pid))', 'if (!gone.has(pid) && parentDone && !alive(pid))', sline("stamped with the parent's later exit time")),
      ("M-probe-leftover-ignored", "stop-probe.mjs", 'leftover: seen.size - gone.size', 'leftover: 0', sline("still-running helper was not reported")),
      ("M-probe-strays-ignored", "stop-probe.mjs", 'strays = [...livePids()]', 'strays = 0 * [...livePids()]', sline("escaped the descendant polls")),
      # Astra 901fcaa203: a forced helper death must be reported (child-exit preload + summary), witnessed on real processes
      ("M-childexit-signal-ignored", "exit-summary.mjs", 'forced: helpers.filter(isForced).length', 'forced: 0', sline("killed with SIGKILL was not reported as forced")),
      ("M-childexit-preload-noop", "childexit-preload.mjs", 'if (log) {', 'if (false) {', sline("killed with SIGKILL was not reported as forced")),
      ("M-childexit-class-ignored", "exit-summary.mjs", 'r.cls === "worker"', 'true', sline("forced worker or lost")),
      ("M-probe-workers-ignored", "stop-probe.mjs", 'workers: workerPids.size', 'workers: 0', sline("did not see the memory worker by its command line")),
      ("M-childexit-unlogged-by-count", "exit-summary.mjs", '[...seenPids].filter((pid) => !have.has(pid)).length', 'Math.max(0, [...seenPids].length - have.size)', sline("covered by another worker's row")),
      ("M-childexit-clean-counted", "exit-summary.mjs", 'forced: helpers.filter(isForced).length', 'forced: helpers.length', sline("ended on its own SIGTERM was counted as forced"))]
for name, src, old, new, tgt in PR:
    mutate(src, old, new, f"m-{name}-probe.mjs")
    os.makedirs(f"{J}/pm-{name}", exist_ok=True)
    for f in ("stop-probe.mjs", "stop-selfcheck.mjs", "exit-summary.mjs", "childexit-preload.mjs"): open(f"{J}/pm-{name}/{f}", "w").write(open(f).read())
    open(f"{J}/pm-{name}/{src}", "w").write(open(f"m-{name}-probe.mjs").read())
    p = subprocess.run(["node", "stop-selfcheck.mjs"], capture_output=True, text=True, cwd=f"{J}/pm-{name}")
    log = f"{J}/{name}.log"; open(log, "w").write(p.stdout + p.stderr)
    m = re.search(r"^(\w*Error)", p.stderr, re.M); f = re.search(r"\((stop-selfcheck\.mjs:\d+)\)", p.stderr)
    rows.append((name, tgt, m.group(1) if m else "NONE", f.group(1) if f else "none", log))
bad = 0
out = open("receipts-b.tsv", "w"); out.write("mutant\ttargeted_file:line\terror_class\tobserved_file:line\tlog\n")
for r in rows:
    ok = r[2] == "AssertionError" and r[1] == r[3]; bad += not ok
    out.write("\t".join(r) + "\n"); print(("OK  " if ok else "BAD ") + " ".join(r[:4]))
print("RECEIPT-CHECK-B", "PASS %d/%d" % (len(rows), len(rows)) if not bad else "FAIL %d" % bad)
