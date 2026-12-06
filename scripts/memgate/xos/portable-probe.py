#!/usr/bin/env python3
"""q1024-memgate-xos: portable copy of memgate-stop-probe.mjs. usage: python3 -I portable-probe.py <probe.mjs in> <out>
win32: process table from one CIM query, liveness by process.kill(pid,0). Elsewhere: unchanged (the Linux gate runs this output).
On Windows proc.kill("SIGTERM") ends the process hard (no handler runs), so `code`/helper timings there are NOT the clean-shutdown receipt of the Linux gate."""
import sys
s = open(sys.argv[1]).read()
a = 'export const alive = (pid) => { const s = stat(pid);'
b = '  const parent = new Map();\n  for (const d of readdirSync("/proc"))'
assert s.count(a) == 1 and s.count(b) == 1, "probe anchor moved"
s = s.replace(a, 'import { execFileSync } from "node:child_process";\nconst WIN = process.platform === "win32";\nexport const alive = (pid) => { if (WIN) { try { process.kill(pid, 0); return true; } catch { return false; } } const s = stat(pid);')
s = s.replace(b, '''  const parent = new Map();
  if (WIN) {
    const rows = execFileSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \\"$($_.ProcessId) $($_.ParentProcessId)\\" }"], { encoding: "utf8" }).split(/\\r?\\n/);
    for (const row of rows) { const [pid, ppid] = row.trim().split(" ").map(Number); if (pid) parent.set(pid, ppid); }
  } else for (const d of readdirSync("/proc"))''')
# newer probes also list every live pid (stray detection) and read cmdlines from /proc: win32 = CIM pid list, no cmdline
c1 = 'export const livePids = () => new Set(readdirSync("/proc")'
if s.count(c1) == 1:
    s = s.replace(c1, 'export const livePids = () => WIN ? new Set(execFileSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { $_.ProcessId }"], { encoding: "utf8" }).split(/\\r?\\n/).map(Number).filter(Boolean)) : new Set(readdirSync("/proc")')
c2 = 'const cmdline = (pid) => { try {'
if s.count(c2) == 1: s = s.replace(c2, 'const cmdline = (pid) => { if (WIN) return ""; try {')
open(sys.argv[2], "w").write(s)
