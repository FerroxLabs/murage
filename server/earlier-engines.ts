// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The engines this Murage started and has not seen end, written down by pid and the system's start time, so that the start after a crash
// can end exactly those and nothing else. procs.ts spawnCli, the one place an engine is started, reports each; index.ts opens the record
// once and starts no bot turn until what an earlier run left is over. A process is known by both numbers on the same boot, never by its
// name or place. The record names the data folder it was written in and counts only there: a copy of the folder, opened while the first
// Murage still runs, ends none of its engines (a moved folder ends none either, as in 1.0.26). A record that can not be written is an engine the next start does not know, as in 1.0.26, never one that does not start.
import type { ChildProcess } from "node:child_process";
import { readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { bootSession } from "../electron/data-dir-lease.mjs";
import type { NativeProcess } from "./engine-exclusion.ts";
import { exclOps } from "./engine-fs.ts";

/** Start-up note (data-dir-inventory.ts: not restored, not backed up). */
export const RUNNING_ENGINES_FILE = "running-engines.json";
interface Engine { pid: number; start: number }

/** ms. An engine gets politeMs between the polite signal and the hard one; boundMs is the longest a start holds its messages for this. */
export const earlierEngineTimers = { lookMs: 250, politeMs: 5_000, boundMs: 30_000 };

let file: string | undefined;
let folder = "";
let left: Engine[] = [];
const running = new Map<ChildProcess, Engine>();
const unwritten = new Set<ChildProcess>();
let writing: ReturnType<typeof setImmediate> | undefined;

function save(): void {
  if (!file) return;
  try {
    writeFileSync(`${file}.tmp`, `${JSON.stringify({ v: 1, boot: bootSession(), folder, engines: [...left, ...running.values()] })}\n`, { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  } catch (error) { console.warn(`[earlier-engine] the list of running engines could not be written: ${(error as Error).message}`); }
}

/** Writes down an engine that was just started, and takes it out when its exit is seen. Several started at once are one look and one write. */
export function noteEngineStarted(child: ChildProcess): void {
  if (!file || child.pid === undefined) return;
  unwritten.add(child);
  child.once("exit", () => { unwritten.delete(child); if (running.delete(child)) save(); });
  writing ??= setImmediate(() => {
    writing = undefined;
    try {
      const processes = new Map(exclOps.processes().map(proc => [proc.pid, proc]));
      const before = running.size;
      // a child whose exit this process has not seen still owns its pid
      for (const started of unwritten) {
        const start = processes.get(started.pid!)?.start;
        if (start) { running.set(started, { pid: started.pid!, start }); unwritten.delete(started); }
      }
      if (running.size !== before) save();
    } catch (error) { console.warn(`[earlier-engine] a started engine could not be looked up: ${(error as Error).message}`); }
  });
}

type Look = "ours" | "over" | "unread";
function lookAt(processes: ReadonlyMap<number, NativeProcess> | undefined, engine: Engine): Look {
  if (!processes) return "unread";
  const proc = processes.get(engine.pid);
  if (!proc || proc.exe === "") return "over"; // no such process, or one that has ended and is not cleared away yet
  // Windows has no boot id, but there this user's programs can always be read and engines end with their server: this is another's, not waited for
  if (!proc.start) return exclOps.mode === "win32" ? "over" : "unread";
  return proc.start === engine.start && proc.mine !== false ? "ours" : "over";
}
function processList(): Map<number, NativeProcess> | undefined {
  try {
    const list = new Map(exclOps.processes().map(proc => [proc.pid, proc]));
    return list.has(exclOps.ownPid()) ? list : undefined; // a list without this process is not the whole list
  } catch { return undefined; }
}
function signal(engine: Engine, name: "SIGTERM" | "SIGKILL"): void {
  // macOS, Linux: spawnCli starts every engine as the leader of a session of its own, and such a process can never leave its group
  try { process.kill(process.platform === "win32" ? engine.pid : -engine.pid, name); } catch { /* it has just ended: the next look says so */ }
}

/** The program that was asked to end is gone, but something it started may live on in its group. The system gives no new process the number
 * of a group that still has members, so while no live process bears it the group is still that engine's. */
function groupLeft(processes: ReadonlyMap<number, NativeProcess> | undefined, engine: Engine): boolean {
  if (process.platform === "win32" || !processes || processes.get(engine.pid)?.exe) return false;
  try { process.kill(-engine.pid, 0); return true; } catch { return false; }
}

/** Opens the record. When engines of an earlier run may still be left it returns a promise that settles once each is over: ended here, gone,
 * or unknown for boundMs (then it counts as over). The caller owns the data folder, so the run that wrote
 * the record there has ended; a record from another folder, or one that names none, says nothing about its run and is dropped unread. */
export function openEngineRecord(dataDir: string): Promise<void> | undefined {
  file = join(dataDir, RUNNING_ENGINES_FILE);
  try { folder = realpathSync.native(dataDir); } catch { folder = resolvePath(dataDir); }
  left = [];
  try {
    const stored = JSON.parse(readFileSync(file, "utf8")) as { boot?: unknown; folder?: unknown; engines?: unknown };
    const boot = bootSession();
    // another boot: none of them lives. Linux counts a start from the boot, so without a boot id two boots can not be told apart.
    if (stored.folder === folder && stored.boot === boot && (boot !== null || process.platform === "win32") && Array.isArray(stored.engines)) {
      left = (stored.engines as Engine[]).filter(engine => Number.isInteger(engine?.pid) && engine.pid > 1 && engine.start > 0);
    }
  } catch { /* no record: the first start, or an earlier Murage without one */ }
  if (!left.length) return undefined;
  const asked = new Map<Engine, number>(), since = performance.now();
  const look = (): boolean => {
    const processes = processList(), now = performance.now(), before = left.length;
    left = left.filter(engine => {
      const found = lookAt(processes, engine), politeAt = asked.get(engine);
      if (found === "over") {
        if (politeAt === undefined || !groupLeft(processes, engine)) return false;
        if (now - politeAt < earlierEngineTimers.politeMs) return true;
        signal(engine, "SIGKILL"); // nothing outlives this one: no further look, which would only see what is not cleared away yet
        return false;
      }
      if (found === "ours" && politeAt === undefined) { asked.set(engine, now); signal(engine, "SIGTERM"); }
      else if (found === "ours" && now - politeAt! >= earlierEngineTimers.politeMs) signal(engine, "SIGKILL");
      return true;
    });
    if (left.length && now - since >= earlierEngineTimers.boundMs) {
      console.error(`[earlier-engine] ${left.length} engine(s) of an earlier run could not be ended or read in time; no longer waited for`);
      left = [];
    }
    if (left.length !== before) save();
    return !left.length;
  };
  if (look()) return undefined;
  console.log(`[earlier-engine] ending ${left.length} engine(s) an earlier run left`);
  return new Promise(resolve => {
    const timer = setInterval(() => { if (look()) { clearInterval(timer); resolve(); } }, earlierEngineTimers.lookMs);
  });
}
