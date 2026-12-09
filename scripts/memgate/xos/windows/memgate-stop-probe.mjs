// q1024-memgate: measures how a process tree ends after SIGTERM (owner: q1024-memgate). Plain node, imported by the rig and by stop-selfcheck.mjs.
// It polls from the moment of SIGTERM until the parent AND every descendant it has ever seen is gone (or maxMs), re-reading the descendant set on every
// poll (a helper started during shutdown is seen too), and stamps each pid with its OWN first-gone time. Zombies count as gone.
import { readdirSync, readFileSync } from "node:fs";
const stat = (pid) => { try { const s = readFileSync(`/proc/${pid}/stat`, "utf8"); const rest = s.slice(s.lastIndexOf(")") + 2).split(" "); return { state: rest[0], ppid: Number(rest[1]) }; } catch { return null; } };
import { execFileSync } from "node:child_process";
const WIN = process.platform === "win32";
export const alive = (pid) => { if (WIN) { try { process.kill(pid, 0); return true; } catch { return false; } } const s = stat(pid); return s !== null && s.state !== "Z" && s.state !== "X"; };
export function descendants(root) {
  const parent = new Map();
  if (WIN) {
    const rows = execFileSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId)\" }"], { encoding: "utf8" }).split(/\r?\n/);
    for (const row of rows) { const [pid, ppid] = row.trim().split(" ").map(Number); if (pid) parent.set(pid, ppid); }
  } else for (const d of readdirSync("/proc")) { if (!/^\d+$/.test(d)) continue; const s = stat(d); if (s) parent.set(Number(d), s.ppid); }
  const out = [], todo = [root];
  while (todo.length) { const cur = todo.pop(); for (const [pid, ppid] of parent) if (ppid === cur && !out.includes(pid)) { out.push(pid); todo.push(pid); } }
  return out;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** proc: a ChildProcess (already running). Sends SIGTERM itself. Returns { code, helpers, maxGoneMs, leftover } */
const cmdline = (pid) => { if (WIN) return ""; try { return readFileSync(`/proc/${pid}/cmdline`, "utf8"); } catch { return ""; } };
export const livePids = () => WIN ? new Set(execFileSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { $_.ProcessId }"], { encoding: "utf8" }).split(/\r?\n/).map(Number).filter(Boolean)) : new Set(readdirSync("/proc").filter((d) => /^\d+$/.test(d)).map(Number).filter(alive));
/** baseline: livePids() taken before the tree was started; every live pid at the end that is neither in it nor ours (and matches `match` when given: the witness runs on a shared host) is a stray (a helper that escaped the descendant polls) */
export async function measureStop(proc, { maxMs = 15000, hungMs = 60000, signal = "SIGTERM", baseline = null, match = null } = {}) {
  const seen = new Set(descendants(proc.pid)), gone = new Map(), workerPids = new Set();
  // memory workers by command line, read while the process is alive (the child-exit log must hold one row for each: Astra 77043e3311 helpers=2, logged=1)
  const noteWorkers = () => { for (const pid of seen) if (!workerPids.has(pid) && /[\\/]memory[\\/]worker\.\w+/.test(cmdline(pid))) workerPids.add(pid); };
  noteWorkers();
  const exited = new Promise((resolve) => proc.once("exit", (code) => resolve(code)));
  const t0 = Date.now();
  proc.kill(signal);
  let code = proc.exitCode;
  let parentDone = proc.exitCode !== null;
  exited.then((c) => { code = c; parentDone = true; });
  for (;;) {
    if (!parentDone) { for (const pid of descendants(proc.pid)) seen.add(pid); noteWorkers(); }
    for (const pid of seen) if (!gone.has(pid) && !alive(pid)) gone.set(pid, Date.now() - t0);
    if (parentDone && gone.size === seen.size) break;
    if (Date.now() - t0 > (parentDone ? maxMs : hungMs)) break;
    await sleep(20);
  }
  if (!parentDone) { proc.kill("SIGKILL"); code = -9; }
  let strays = 0;
  if (baseline) { await sleep(300); strays = [...livePids()].filter((pid) => !baseline.has(pid) && !seen.has(pid) && pid !== process.pid && (!match || match.test(cmdline(pid)))).length; }
  return { code, helpers: seen.size, workers: workerPids.size, workerPids: [...workerPids], maxGoneMs: Math.max(0, ...gone.values()), minGoneMs: gone.size ? Math.min(...gone.values()) : 0, leftover: seen.size - gone.size, strays };
}
