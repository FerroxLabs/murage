#!/usr/bin/env python3
"""q1024-memgate-xos selfcheck (witnesses). usage: xos-selfcheck.py   env XOS_DIR = the dir holding xos-guard.py / xos-memgate.sh (mutants run a copy).
Cases go through the guard AND through the wrapper entry point (xos-memgate.sh with a stub memgate.sh that prints a PASS verdict for a store of chosen size).
Prints `ok|BAD <case> xos-selfcheck.py:<line>`; exit 0 = all ok."""
import os, re, shutil, subprocess, sys, tempfile, inspect
HERE = os.environ.get("XOS_DIR") or os.path.dirname(os.path.abspath(__file__))
REAL_SM = os.environ.get("XOS_REAL_SM", "/root/fuigo-builds/swarm-b/_small")
T = tempfile.mkdtemp(prefix="xosself-")
os.makedirs(T + "/_small")
os.symlink(REAL_SM + "/bannergate-rig", T + "/_small/bannergate-rig")
open(T + "/_small/memgate.sh", "w").write('''#!/bin/bash
d="$MG_EVDIR/stub-run"; mkdir -p "$d"
echo "synth store {\\"rows\\":$STUB_ROWS,\\"threads\\":700,\\"hot\\":12000,\\"backlog\\":$STUB_BACKLOG}" > "$d/out.txt"
echo "MEMGATE-1024 abcdef0123 SYNTH-PASS store=synth saved=3/3 refused=0 cards=0 recall1=3/3 recall2=3/3 pendingCaptureAtSave=$STUB_BACKLOG"
''')
BASE = os.environ.get("XOS_BASE") == "1"  # pre-fix tree: no guard, no wrapper; the verdict a user got was the raw memgate.sh line (the stub memgate.sh stands for it: it prints a PASS for any store)
def guard(line, meta):
    if BASE: return line
    return subprocess.run([sys.executable, "-I", HERE + "/xos-guard.py", line, meta], capture_output=True, text=True).stdout.strip()
def wrapper(rows, backlog, decoy=False):
    w = tempfile.mkdtemp(prefix="xosw-", dir=T)
    if decoy:  # an older/newer run's evidence in the same scratch dir that claims a full-size store
        os.makedirs(w + "/ev-0/zz"); open(w + "/ev-0/zz/out.txt", "w").write('synth store {"rows":200000,"threads":700,"hot":12000,"backlog":24507}\n')
    env = dict(os.environ, XOS_SM=T + "/_small", XOS_WORK=w, STUB_ROWS=str(rows), STUB_BACKLOG=str(backlog))
    env["MG_EVDIR"] = w + "/ev-" + str(os.getpid())
    entry = ["bash", T + "/_small/memgate.sh"] if BASE else ["bash", HERE + "/xos-memgate.sh", "abcdef0123"]
    out = subprocess.run(entry, capture_output=True, text=True, env=env).stdout
    return [l for l in out.splitlines() if l.startswith("MEMGATE-LINUX-1024") or (BASE and l.startswith("MEMGATE-1024"))][-1:] or ["<none>"]
ok = "MEMGATE-LINUX-1024 74cfd53f2f PASS store=synth-200k-debian saved=3/3 pendingCaptureAtSave=24510"
good = 'synth store {"rows":200000,"threads":700,"hot":12000,"backlog":24507}'
res = []
def case(name, cond, wrapper_only=False):  # wrapper_only: needs the lane's xos-memgate.sh, which the pre-fix tree does not have = n/a in XOS_BASE mode (not a RED claim)
    res.append((name, inspect.currentframe().f_back.f_lineno, None if (BASE and wrapper_only) else bool(cond)))
case("guard keeps the real shape", guard(ok, good) == ok)
case("guard: backlog 3 is a FAIL rig-error", " FAIL " in guard(ok.replace("24510", "3"), good) and "rig-error" in guard(ok.replace("24510", "3"), good))
case("guard: 1000 rows is a FAIL rig-error", " FAIL " in guard(ok, 'synth store {"rows":1000,"backlog":5}') and "rig-error" in guard(ok, 'synth store {"rows":1000,"backlog":5}'))
case("wrapper: full-shape store passes", " PASS " in wrapper(200000, 24000)[0], True)
case("wrapper: 1000-row store fails despite a full-size decoy in the scratch dir", " FAIL " in wrapper(1000, 24000, decoy=True)[0] and "rig-error" in wrapper(1000, 24000, decoy=True)[0])
def guard_win(line, meta): return line if BASE else subprocess.run([sys.executable, "-I", HERE + "/xos-guard.py", line, meta], capture_output=True, text=True, env=dict(os.environ, XOS_PLATFORM="win")).stdout.strip()
case("guard on Windows names the unmeasured shutdown receipt and drops server-exit", "server-exit" not in guard_win(ok + " fails=server-exit=-9/-9", good) and "shutdown-receipt=not-measured-on-windows" in guard_win(ok + " fails=server-exit=-9/-9", good) and "worker-stop-receipts=not-measured-on-windows" in guard_win(ok, good))
def emit(rig_dir):  # emit-only: the portable rig + probe are built and import-checked, nothing runs
    w = tempfile.mkdtemp(prefix="xose-", dir=T)
    r = subprocess.run(["bash", HERE + "/xos-memgate.sh", "abcdef0123"], capture_output=True, text=True, env=dict(os.environ, XOS_SM=rig_dir, XOS_WORK=w, XOS_EMIT_ONLY="1"))
    return r.returncode, r.stdout, w + "/memgate-xos.test.ts"
def rig_dir(tag, helper_edit=None, drop=()):  # a copy of the live rig dir (rig + probe + exit-summary + preload + search-class); helper_edit = (file, old, new) breaks one helper
    d = T + "/" + tag + "/bannergate-rig"; os.makedirs(d)
    for f in ("memgate-1024.test.ts", "memgate-stop-probe.mjs", "memgate-exit-summary.mjs", "memgate-childexit-preload.mjs", "memgate-search-class.mjs"):
        if f not in drop: shutil.copy(REAL_SM + "/bannergate-rig/" + f, d + "/" + f)
    if helper_edit:
        t = open(d + "/" + helper_edit[0]).read(); assert helper_edit[1] in t, "helper shape changed: update xos-selfcheck.py (setup, not a witness)"
        open(d + "/" + helper_edit[0], "w").write(t.replace(*helper_edit[1:]))
    return T + "/" + tag
_rig = open(REAL_SM + "/bannergate-rig/memgate-1024.test.ts").read()
_m = re.search(r'import \{([^}]*)\} from "\./memgate-stop-probe\.mjs"', _rig); assert _m, "rig import shape changed: update xos-selfcheck.py (setup, not a witness)"
_small2 = rig_dir("_small2")
open(_small2 + "/bannergate-rig/memgate-1024.test.ts", "w").write(_rig.replace(_m.group(0), _m.group(0).replace("{", "{ probeNameThatDoesNotExist,", 1)))
_e = re.search(r'import \{([^}]*)\} from "\./memgate-exit-summary\.mjs"', _rig); assert _e, "rig import shape changed: update xos-selfcheck.py (setup, not a witness)"
_small3 = rig_dir("_small3"); open(_small3 + "/bannergate-rig/memgate-1024.test.ts", "w").write(_rig.replace(_e.group(0), _e.group(0).replace("{", "{ summaryNameThatDoesNotExist,", 1)))
_small4 = rig_dir("_small4", drop=("memgate-childexit-preload.mjs",))
case("emit: the real rig + probe emit (every imported probe name is exported)", emit(T + "/_small")[0] == 0, True)
case("emit: a rig importing a name the probe lacks stops with MEMGATE-ERR exit 5", emit(_small2)[0] == 5 and "MEMGATE-ERR" in emit(_small2)[1], True)
case("emit: a rig importing a name the exit-summary module lacks stops with exit 5", emit(_small3)[0] == 5 and "MEMGATE-ERR" in emit(_small3)[1], True)
case("emit: a rig whose spawned childexit preload is missing from the rig dir stops with exit 5", emit(_small4)[0] == 5 and "MEMGATE-ERR" in emit(_small4)[1], True)
g1 = guard(ok.replace("24510", "3") + " fails=recall1-full-search=0/3", good)
case("guard: the product's own fails= token is kept and the rig-error joins the same single token", g1.count("fails=") == 1 and "recall1-full-search=0/3;rig-error(" in g1)
REAL = os.environ.get("XOS_REAL_DIR")  # a kept run of the REAL unwrapped rig (_small/memgate.sh, BG_SYNTH=1 MG_INDEX=0): verdict.txt + out.txt; unset = n/a
def real_line():
    v = [l for l in open(REAL + "/verdict.txt").read().splitlines() if l.startswith("MEMGATE-1024 ")][-1]; return v.replace("MEMGATE-1024", "MEMGATE-LINUX-1024", 1)
def real_meta():
    m = re.search(r"synth store \{[^}]*\}", open(REAL + "/out.txt").read()); return m.group(0) if m else ""
if REAL: case("REAL rig, unseeded store (backlog 3): the verdict carries the backlog rig-error cause, in one fails= token", "rig-error(backlog-at-save=3<20000" in guard(real_line(), real_meta()) and guard(real_line(), real_meta()).count("fails=") == 1)
_small5 = rig_dir("_small5")
_small6 = rig_dir("_small6", helper_edit=("memgate-search-class.mjs", "export function pausedRow", "function pausedRow"))
case("emit: an untouched copy of the live rig dir emits with exit 0 (positive control: the stops above fail on their cause, not on a missing helper)", emit(_small5)[0] == 0, True)
case("emit: a shipped helper that no longer exports a name the rig imports stops with exit 5", emit(_small6)[0] == 5 and "MEMGATE-ERR" in emit(_small6)[1], True)
def kit_diff():  # the committed Windows kit vs a fresh emit from the live rig dir: rig byte-identical, every ./memgate-*.mjs the rig imports or spawns shipped, shared helpers byte-identical to live
    rc, _, rig = emit(T + "/_small"); K = HERE + "/windows"; bad = []
    if rc != 0 or not os.path.exists(K + "/memgate-xos-win.rig.ts") or open(rig).read() != open(K + "/memgate-xos-win.rig.ts").read(): bad.append("rig")
    src = open(K + "/memgate-xos-win.rig.ts").read()
    for f in set(re.findall(r'from "\./(memgate-[\w-]+\.mjs)"', src)) | set(re.findall(r'join\(SERVER_DIR, "(memgate-[\w-]+\.mjs)"\)', src)):
        if not os.path.exists(K + "/" + f): bad.append("kit lacks " + f)
        elif f != "memgate-stop-probe.mjs" and open(K + "/" + f).read() != open(REAL_SM + "/bannergate-rig/" + f).read(): bad.append("stale " + f)
    return bad
case("kit: the committed Windows kit equals a fresh emit from the live rig and ships every helper the rig imports or spawns", kit_diff() == [], True)
def kit_paused_head():  # run the SHIPPED kit helper (node, not a text match) on paused-search refusals carrying a private marker: retained evidence must hold a code only
    js = ("import { pausedRow } from %s; const tok = 'zz-token', cls = () => 'OTHER'; const t = 'synthetic private marker';"
          "const o = [pausedRow({ isError: true, text: t }, tok, cls), pausedRow({ isError: true, text: JSON.stringify({ error: 'MEMORY_NOT_ACTIVE', detail: t }) }, tok, cls), pausedRow({ isError: false, text: JSON.stringify({ hits: [] }) }, tok, cls)];"
          "console.log(JSON.stringify(o.map(r => r.head)))") % repr("file://" + os.path.abspath(HERE + "/windows/memgate-search-class.mjs"))
    r = subprocess.run(["node", "--input-type=module", "-e", js], capture_output=True, text=True)
    return r.returncode == 0 and r.stdout.strip() == '["UNCODED_REFUSAL","MEMORY_NOT_ACTIVE",null]'
case("kit: the shipped search-class helper keeps only a refusal code in retained paused-search evidence (no raw reply text)", kit_paused_head(), True)
def kit_save_helper():  # the shipped helper (run in node): a save refusal is retained as a hash+length id, never reply text; a save that went through retains nothing
    js = ("import { mutRefusal, refusalId } from %s; const t = 'synthetic private marker';"
          "console.log(JSON.stringify([mutRefusal('corr', { isError: true, text: t }), mutRefusal('gone', { isError: false, text: t }), refusalId(t)]))") % repr("file://" + os.path.abspath(HERE + "/windows/memgate-search-class.mjs"))
    r = subprocess.run(["node", "--input-type=module", "-e", js], capture_output=True, text=True)
    try: a, b, c = __import__("json").loads(r.stdout)
    except Exception: return False
    return bool(re.fullmatch(r"[0-9a-f]{8}/24", a.get("corrRefusal", ""))) and list(a) == ["corrRefusal"] and b == {} and c == a["corrRefusal"]
case("kit: the shipped helper retains a save refusal as an id (hash/length) only, nothing for a save that went through", kit_save_helper(), True)
def kit_rig_retention():  # EXECUTE every save-refusal retention statement of the shipped rig (all mutRefusal call sites: gone, sib, and the loop's corr/gone), each cut by shape and run in node against the shipped helper
    rig = open(HERE + "/windows/memgate-xos-win.rig.ts").read()
    sites = ["Object.assign(mut, %s)" % x for x in re.findall(r"Object\.assign\(mut, ([^\n]*?)\);", rig) if "Refusal" in x]
    sites += re.findall(r"^[ \t]*((?:if \(r\.isError\) )?mut\[`\$\{name\}Refusal`\] = [^\n]*?);", rig, re.M)  # a direct (raw) assignment form is executed too
    for call in sites:
        js = ("import * as H from %s; const { mutRefusal } = H; const t = 'synthetic private marker  tail'; const name = 'corr';"
              "const h8 = (x) => String(x).slice(0, 8); const run = (r) => { const rs = r; const mut = {}; %s; return mut; };"
              "console.log(JSON.stringify([run({ isError: true, text: t }), run({ isError: false, text: t })]))") % (repr("file://" + os.path.abspath(HERE + "/windows/memgate-search-class.mjs")), call)
        r = subprocess.run(["node", "--input-type=module", "-e", js], capture_output=True, text=True)
        try: a, b = __import__("json").loads(r.stdout)
        except Exception: return False
        ks = list(a)
        if len(ks) != 1 or not ks[0].endswith("Refusal") or not re.fullmatch(r"[0-9a-f]{8}/30", a[ks[0]]) or "marker" in r.stdout or b != {}: return False
    return len(sites) == 3 and not re.search(r"(?:\[[^\]]*Refusal[^\]]*\]|\.\w*Refusal\w*)\s*=[^=]", rig)  # behaviour first; then a 4th site or a raw Refusal assignment (bracket or dotted form) fails closed (extend the table)
case("kit: every save-refusal retention statement of the shipped rig (gone, sib, corr/gone loop), executed, retains an id (hash/length) only and nothing for a save that went through", kit_rig_retention(), True)
def kit_rig_other_refusal():  # EXECUTE the shipped rig's per-fact unclassified-refusal statement (cut by shape, run in node against the shipped helper): retained as hash/length only
    rig = open(HERE + "/windows/memgate-xos-win.rig.ts").read()
    st = re.findall(r'^[ \t]*(if \(row\.code === "OTHER_REFUSAL"\) row\.refusalId = [^\n]*;)[^\n]*$', rig, re.M)
    if len(st) != 1: return False
    js = ("import * as H from %s; const { refusalId } = H; const t = 'synthetic private marker  tail';"
          "const run = (code) => { const row = { code }; const first = { text: t }; %s return row; };"
          "console.log(JSON.stringify([run('OTHER_REFUSAL'), run('ok')]))") % (repr("file://" + os.path.abspath(HERE + "/windows/memgate-search-class.mjs")), st[0])
    r = subprocess.run(["node", "--input-type=module", "-e", js], capture_output=True, text=True)
    try: a, b = __import__("json").loads(r.stdout)
    except Exception: return False
    return list(a) == ["code", "refusalId"] and bool(re.fullmatch(r"[0-9a-f]{8}/30", a["refusalId"])) and "marker" not in r.stdout and b == {"code": "ok"}
case("kit: the shipped rig's unclassified-refusal statement, executed, retains an id (hash/length) only and nothing for a save that went through", kit_rig_other_refusal(), True)
def kit_rig_data_root():  # the Windows rig must read every snapshot path (incl. the -walok/-walattempt sidecar probe, template literals) from MG_DATA, never a hard-coded /data
    rig = open(HERE + "/windows/memgate-xos-win.rig.ts").read()
    code = [l for l in rig.splitlines() if not l.lstrip().startswith("//")]
    return not any("/data/" in l for l in code) and "${MG_ROOT}/snap/memory-index.db${x}" in rig
case("kit: no snapshot or sidecar path in the Windows rig is a hard-coded /data (all follow MG_DATA)", kit_rig_data_root(), True)
def gen_midstring():  # the generator itself, run on the live rig with a /data/ path embedded mid-string (a command text, not right after a quote): it must refuse to emit
    d = T + "/_gen"; os.makedirs(d, exist_ok=True)
    open(d + "/rig.ts", "w").write(open(REAL_SM + "/bannergate-rig/memgate-1024.test.ts").read() + "\nconst __synthCmd = \"tar -cf out.tar /data/snap/messages.db\";\n")
    r = subprocess.run([sys.executable, "-I", HERE + "/portable-rig.py", d + "/rig.ts", d + "/out.ts"], capture_output=True, text=True)
    return r.returncode != 0 and "/data" in r.stderr and not os.path.exists(d + "/out.ts")
case("generator: a /data/ path embedded mid-string (not right after a quote) in the rig stops the emit instead of shipping a hard-coded root", gen_midstring(), True)
bad = 0
for name, line, fine in res:
    if fine is None: print("n/a  " + name + " xos-selfcheck.py:%d (needs the lane wrapper; absent on the pre-fix tree)" % line); continue
    print(("ok  " if fine else "BAD ") + name + " xos-selfcheck.py:%d" % line); bad += not fine
subprocess.run(["rm", "-rf", "--", T])
sys.exit(1 if bad else 0)
