// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Windows process table without PowerShell (murage-releases #1: an
// antivirus notice, and a visible PowerShell start, every time the app looked
// at its engines). Two sources, neither a script host:
//   - the app's own native addon (engine-exclusion.node `processes()`): pid,
//     parent pid, creation FILETIME and command line, from the Toolhelp32
//     snapshot and GetProcessTimes (Windows never reports a parent's start, so
//     the dead-parent rule stays in process-tree.ts);
//   - System32\tasklist.exe /FO CSV /NH for the working set ("Mem Usage"), only
//     when the caller needs resident sizes. The number's separators and the
//     "K" depend on the display language, so only its digits are read.
// Either source failing, or answering something this module does not
// recognise, is "no table" (null): callers fail closed, as they did when the
// PowerShell probe failed. Without the addon (a source checkout that never built
// it) there is no table either: warm engines are recycled, never reused.
import { execFile } from "node:child_process";
import { join } from "node:path";
import { loadExclusionAddon, type NativeProcess } from "../engine-exclusion.ts";

const FILETIME_EPOCH_OFFSET_MS = 11_644_473_600_000;
const TASKLIST_TIMEOUT_MS = 3_500;

/** One row of the Windows process table: pid, parent pid, creation time
 * (`start`: FILETIME ticks as text, the identity; `startMs`: epoch ms), the
 * kernel's creation order (`seq`, see NativeProcess.seq) and working set in
 * bytes. A value Windows does not report is null / "". */
export interface WindowsProcessRow { pid: number; ppid: number; startMs: number | null; start: string; seq: number | null; rssBytes: number | null }

/** The native process list; null when the addon is missing, too old or the list could not be completed. */
export function nativeProcessList(): NativeProcess[] | null {
  try {
    const addon = loadExclusionAddon();
    if (!addon) return null;
    const list = addon.processes();
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

/** The system clock in epoch ms as the native addon reads it from the kernel (exclusion.c systemClock), the clock every creation
 * time in the table is a reading of. Null when the addon is missing, has no such export (an older build) or answers something that
 * is not a time: the caller then proves no parent link (cold).
 * Why not Date.now() (review of 50a627e02e, High): on Windows the JavaScript engine serves Date.now() from a base time plus a
 * tick counter and looks at the system clock again only once a minute, or when the system clock is below that base. A clock set
 * back by less than the time since that last look is invisible to Date.now() for up to a minute, while processes created
 * meanwhile already carry the stepped time: every check against "now" would pass a link it must refuse. */
export function windowsSystemClockMs(): number | null {
  try {
    const seconds = loadExclusionAddon()?.systemClock?.();
    if (typeof seconds !== "number" || !Number.isFinite(seconds)) return null;
    const ms = seconds * 1_000 - FILETIME_EPOCH_OFFSET_MS;
    return ms > 0 ? ms : null;
  } catch {
    return null;
  }
}

/** Exported for tests: parse `tasklist /FO CSV /NH`. pid -> working set bytes. Null unless every line is a well-formed five-field row
 * (a cut-off or damaged answer proves nothing); a row whose "Mem Usage" has no digits (N/A) is simply not in the map. */
export function parseTasklistMemory(stdout: string): Map<number, number> | null {
  const lines = String(stdout).split(/\r?\n/).filter((line) => line.trim() !== "");
  if (lines.length === 0) return null;
  const out = new Map<number, number>();
  for (const line of lines) {
    const fields = /^"((?:[^"]|"")*)","(\d{1,10})","((?:[^"]|"")*)","((?:[^"]|"")*)","((?:[^"]|"")*)"$/.exec(line.trim());
    if (!fields) return null;
    const digits = fields[5]!.replace(/\D/g, "");
    if (digits) out.set(Number(fields[2]), Number(digits) * 1024);
  }
  return out;
}

function tasklistMemory(): Promise<Map<number, number> | null> {
  const root = process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows";
  return new Promise((resolve) => {
    try {
      execFile(join(root, "System32", "tasklist.exe"), ["/FO", "CSV", "/NH"], { timeout: TASKLIST_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024, windowsHide: true, encoding: "utf8" }, (error, stdout) => {
        if (error) return resolve(null);
        resolve(parseTasklistMemory(String(stdout ?? "")));
      });
    } catch {
      resolve(null);
    }
  });
}

/** Exported for tests: rows from the native list (and the working sets, when asked for). A process that has ended but is still
 * held open by a handle (exe "") is not a running process and is left out. A parent link whose parent started AFTER the child is dropped:
 * Windows keeps a dead parent's pid as the parent id, and that pid may since belong to another process. */
export function rowsFromNative(list: readonly NativeProcess[], memory: ReadonlyMap<number, number> | null): WindowsProcessRow[] {
  const rows: WindowsProcessRow[] = [];
  for (const entry of list) {
    if (!Number.isInteger(entry.pid) || entry.pid <= 0 || !Number.isInteger(entry.ppid) || entry.ppid < 0 || entry.exe === "") continue;
    const ticks = typeof entry.start === "number" && entry.start > 0 ? Math.round(entry.start * 1e7) : null;
    rows.push({
      pid: entry.pid,
      ppid: entry.ppid,
      startMs: ticks === null ? null : Math.floor(ticks / 10_000) - FILETIME_EPOCH_OFFSET_MS,
      start: ticks === null ? "" : String(ticks),
      seq: typeof entry.seq === "number" && Number.isSafeInteger(entry.seq) && entry.seq > 0 ? entry.seq : null,
      rssBytes: memory?.get(entry.pid) ?? null,
    });
  }
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  return rows.map((row) => {
    const parent = byPid.get(row.ppid);
    // the kernel's creation order, when both ends have one, says which is older whatever the clock did (D55/D64)
    const later = parent?.seq != null && row.seq !== null ? parent.seq > row.seq : parent?.startMs != null && row.startMs !== null && parent.startMs > row.startMs;
    const stale = row.pid === row.ppid || later;
    return stale ? { ...row, ppid: 0 } : row;
  });
}

/** The system clock and a process's creation time are read at different moments and with different grain (the clock's tick is up
 * to 16 ms on Windows): a process this close to the first read is treated as created during the reads. */
export const WINDOWS_CLOCK_SLACK_MS = 50;

/** The path of Murage's command wrapper (murage-exec.ts). */
const MURAGE_EXEC = /[\\/]murage-exec-[0-9a-f]{16}$/;

/** r3.5 R2 on Windows (S04; owner q1024-warmmcp-fable): pid -> parent pid of every running process in `rows`, where a link counts
 * only when it is PROVEN: the parent is in the same listing, both creation times are known, the parent was created strictly before
 * the child, and BOTH ends are the same process (same pid, same creation time) in `earlier`, a listing that was finished before
 * this one began. Windows keeps a dead parent's pid on its children and later gives that pid to another process; that process is
 * always created after the child, so it can never pass.
 * Why two listings (ASTRA n4:9432): one listing is not one instant. The native list takes pid and parent pid from a Toolhelp
 * snapshot and only then opens each pid for its creation time; a pid that ended and was given out again in between yields the OLD
 * process's parent with the NEW process's creation time, and the age rule alone accepts that pair. A pid with one creation time
 * is one process, so a process read in `earlier` and read again here was alive from one read to the other, and this listing's
 * snapshot lies between them: the snapshot's parent pid is that process's own.
 * A creation time is the system clock's reading, so "one creation time is one process" holds only while that clock does not
 * come back to the same reading (ASTRA r10 pass 1: the clock is set back between the reads and the pid's next holder is created
 * at the very same time). `createdBeforeMs` closes that: an end counts only when it was created before that instant, which the
 * caller sets to the clock at the start of the first read, less any backward step it measured across the two reads, less
 * WINDOWS_CLOCK_SLACK_MS. A process created during the reads cannot carry a creation time that old.
 * An unknown time, an unlisted parent or an end the earlier listing does not confirm proves nothing: the
 * process is in the map (it is alive) with parent 0, so a chain through it never reaches the kept CLI and the turn goes cold.
 * `createdAfterMs` (ASTRA r11): an end counts only when it was created after that instant, the floor of the caller's watch on the
 * system clock (process-tree.ts windowsClockWatch): creation times from before the clock was last not vouched for say nothing
 * about which process is older.
 * `olderByMs` (ASTRA r11 pass 3): outside a verified job the parent must read older than the child by MORE than this, the largest fall of the system
 * clock the caller's watch can miss (process-tree.ts WINDOWS_PARENT_MARGIN_MS). A process that took a dead parent's pid after
 * the child was created reads older than the child only by less than such a fall. Creation times are compared in ticks (100 ns).
 * D55/D64 (OPUS n4:10335, owner q1026-d55win): no rule over creation times survives a forward step and a back step of the clock
 * between two looks, or inside one call's two reads (a later process then reads older than the child by the whole step, or a new
 * holder of a pid reads the old holder's creation time). So both ends must also carry the kernel's creation order (`seq`) and the
 * same one in both listings: a pid's next holder never has its last holder's. Which end is older is the listing's own rule
 * (rowsFromNative drops a parent whose order is higher than the child's): a process that took a dead parent's pid after the child
 * was created always has a higher one. No order (an older Windows or addon): not proven. For members of one live job, both reads must name the same
 * parent and the kernel must put it strictly first. The clock may tie, never reverse. Both age cutoffs still apply.
 * `programs` (r2209 B): what the processes run, read only when a proven member of the job has lost its parent. Murage's command wrapper
 * (murage-exec) replaces itself with the command's shell, and Git Bash does that by starting the shell and letting the starting process
 * end: the wrapper lives on, and the shell's parent is gone. Such a shell hangs below the wrapper that was given exactly its command.
 * The wrapper must be proven itself, run the same Bash and have started first. Two wrappers or two shells with that command, or a
 * member of the job whose program cannot be read: not proven. */
export function provenParents(rows: readonly WindowsProcessRow[], earlier: readonly WindowsProcessRow[], createdBeforeMs: number, createdAfterMs: number, olderByMs: number, job?: ReadonlySet<number>, programs?: () => readonly NativeProcess[] | null): Map<number, number> {
  const before = new Map(earlier.map((row) => [row.pid, row]));
  const now = new Map(rows.map((row) => [row.pid, row]));
  /** `pid`'s row when both listings read the same process (same creation time AND same kernel creation order) and it is older than
   * the reads; null otherwise. */
  const sameLife = (pid: number): WindowsProcessRow | null => {
    const row = now.get(pid), then = before.get(pid);
    return row && then && row.start && then.start === row.start && row.seq !== null && then.seq === row.seq && row.startMs !== null && row.startMs < createdBeforeMs && row.startMs > createdAfterMs ? row : null;
  };
  const out = new Map<number, number>();
  for (const row of rows) {
    const own = sameLife(row.pid), parent = sameLife(row.ppid);
    // A shell can start its shim in the same tick. Inside one proven live job, require the same edge across
    // the job query and strictly increasing kernel creation order, even when the clock cannot separate them.
    const linked = own && parent && (job
      ? job.has(row.pid) && job.has(row.ppid) && before.get(row.pid)?.ppid === row.ppid
        && parent.seq! < own.seq! && Number(parent.start) <= Number(own.start)
      : Number(parent.start) + olderByMs * 10_000 < Number(own.start));
    out.set(row.pid, row.ppid > 0 && row.ppid !== row.pid && linked ? row.ppid : 0);
  }
  if (!job || !programs) return out;
  const orphans = rows.filter((row) => job.has(row.pid) && row.ppid > 0 && !now.has(row.ppid) && sameLife(row.pid));
  if (!orphans.length) return out;
  const runs = (programs() ?? []).filter((entry) => job.has(entry.pid) && entry.exe !== "");
  if (runs.some((entry) => !entry.exe || !entry.argv)) return out; // it may be a second such wrapper
  const joins = orphans.flatMap((row) => {
    const shell = runs.find((entry) => entry.pid === row.pid && entry.seq === row.seq);
    if (shell?.argv!.at(-2) !== "-c" || !/[\\/]bash\.exe$/i.test(shell.exe!)) return [];
    const wrappers = runs.filter((entry) => MURAGE_EXEC.test(entry.argv!.at(-2) ?? "") && entry.argv!.at(-1) === shell.argv!.at(-1));
    const own = wrappers[0];
    return own && wrappers.length === 1 && out.get(own.pid) && own.seq === now.get(own.pid)?.seq && own.seq! < row.seq!
      && own.exe!.toLowerCase() === shell.exe!.toLowerCase() ? [{ pid: row.pid, wrapper: own.pid }] : [];
  });
  for (const { pid, wrapper } of joins) if (joins.filter((join) => join.wrapper === wrapper).length === 1) out.set(pid, wrapper);
  return out;
}

/** The Windows process table; null when it could not be read in full (callers then fail closed: never reuse). `memory`: also read
 * every working set (the warm pool's budget); a failed memory read is a failed table. */
export async function windowsProcessTable(options: { memory?: boolean } = {}): Promise<WindowsProcessRow[] | null> {
  const list = await new Promise<NativeProcess[] | null>((resolve) => setImmediate(() => resolve(nativeProcessList())));
  if (!list) return null;
  let memory: Map<number, number> | null = null;
  if (options.memory) {
    memory = await tasklistMemory();
    if (!memory) return null;
  }
  return rowsFromNative(list, memory);
}
