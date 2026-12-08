#!/usr/bin/env python3
"""q1024-memgate-xos: make the memgate rig portable (Windows native run). usage: python3 -I portable-rig.py <rig.test.ts in> <out>
Changes only what is OS-specific: the /data root (env MG_DATA, default /data), the /proc process walk (win32: one CIM query), the
engine executable (win32: a .cmd wrapper around the same fake engine). On Linux with MG_DATA unset the behaviour is unchanged
(the Linux gate runs this output). Fails loudly when an anchor moved."""
import re, sys
s = open(sys.argv[1]).read()
def sub1(old, new, optional=False):
    global s
    if optional and s.count(old) == 0: print("portable-rig: absent (optional): " + old[:50], file=sys.stderr); return
    assert s.count(old) == 1, "anchor moved: " + old[:60]
    s = s.replace(old, new)
# 1. data root
s = re.sub(r'"/data(/[^"]*)?"', lambda m: '(MG_ROOT + "%s")' % (m.group(1) or ""), s)
s = re.sub(r"`/data(/[^`]*)`", lambda m: "`${MG_ROOT}%s`" % m.group(1), s)  # template-literal paths (the -walok/-walattempt sidecar probe and moves) too
s = s.replace("VACUUM INTO '/data/snap/messages.db'", "VACUUM INTO '${MG_ROOT}/snap/messages.db'")
sub1('"VACUUM INTO \'${MG_ROOT}/snap/messages.db\'"', '`VACUUM INTO \'${MG_ROOT}/snap/messages.db\'`')
sub1("const SERVER_DIR = ", 'const MG_ROOT = (process.env.MG_DATA ?? "/data").replace(/\\\\/g, "/");\nconst SERVER_DIR = ')
# 2. process walk
sub1('''    const parent = new Map<number, number>();
    for (const d of readdirSync("/proc")) {''', '''    const parent = new Map<number, number>();
    if (process.platform === "win32") {
      const rows = execFileSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \\"$($_.ProcessId) $($_.ParentProcessId)\\" }"], { encoding: "utf8" }).split(/\\r?\\n/);
      for (const row of rows) { const [pid, ppid] = row.trim().split(" ").map(Number); if (pid && ppid !== undefined) parent.set(pid, ppid); }
    } else for (const d of readdirSync("/proc")) {''', optional=True)
sub1("const alive = (pid: number): boolean => { try {", "const alive = (pid: number): boolean => { if (process.platform === \"win32\") { try { process.kill(pid, 0); return true; } catch { return false; } } try {", optional=True)
s = s.replace('import { spawn, type ChildProcess } from "node:child_process";', 'import { execFileSync, spawn, type ChildProcess } from "node:child_process";')
# 2b. win32: SIGTERM is a hard kill, so the roster stop (setup, not a gate receipt) must not demand exit code 0
sub1('expect(await stop(), "roster stop").toBe(0);', 'const rosterExit = await stop(); if (process.platform !== "win32") expect(rosterExit, "roster stop").toBe(0);')
# 3. liveness diag reads /proc: skip on win32
sub1('const procs = readdirSync("/proc")', 'const procs = process.platform === "win32" ? [] : readdirSync("/proc")')
left = [l.strip()[:80] for l in s.splitlines() if "/data/" in l and not l.lstrip().startswith("//")]  # any /data/ in code, mid-string (a command or SQL text) included
assert not left, "portable-rig: an absolute /data path literal is left in code: " + left[0]
open(sys.argv[2], "w").write(s)
