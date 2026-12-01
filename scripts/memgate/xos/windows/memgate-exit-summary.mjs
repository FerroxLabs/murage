// q1024-memgate: reads the childexit-preload.mjs log -> { children, helpers, forced, others } (counts only). helpers = memory workers; forced = workers that were sent
// SIGKILL or ended on a kill / crash signal (an orderly SIGTERM / SIGINT / SIGHUP end is not forced); others = per-class counts of every other child that ended
// on SIGKILL or a crash signal (recorded, not gated: a mount proxy torn down with the turn is product behaviour, not the worker stop of ruling L).
const FORCED = new Set(["SIGKILL", "SIGSEGV", "SIGABRT", "SIGBUS", "SIGILL", "SIGFPE"]);
const isForced = (r) => Boolean(r.killedWith) || FORCED.has(r.signal);
import { readFileSync } from "node:fs";
export function summarize(file) {
  let rows = [];
  try { rows = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { /* no log = no child ended */ }
  const helpers = rows.filter((r) => r.cls === "worker"), others = {};
  for (const r of rows) if (r.cls !== "worker" && isForced(r)) others[r.cls] = (others[r.cls] ?? 0) + 1;
  return { children: rows.length, helpers: helpers.length, forced: helpers.filter(isForced).length, others, pids: helpers.map((r) => r.pid) };
}
/** how many of the memory-worker pids the probe SAW have no exit row in the log (a worker started outside the hooked parent, or one whose exit event never fired):
 * an earlier clean exit of another worker must not cover for it (Astra 2b6f5d9886), so rows are matched by pid, never by count */
export const unlogged = (file, seenPids) => { const have = new Set(summarize(file).pids); return [...seenPids].filter((pid) => !have.has(pid)).length; };
