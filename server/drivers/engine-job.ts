// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// What a kept engine still has running, before it is given another message (owner: cl-1030-winwarm).
// Walking down from the engine is not enough on Windows: a program whose own parent has exited (a watcher a build left behind)
// has no proven parent and is missed, yet it can still write the next message's files. The engine's job has every process it ever
// started, so there each member must be accounted for. Anything unknown, or a job that cannot be read, means a fresh start.
import type { ChildProcess } from "node:child_process";
import { join } from "node:path";
import { cliJobExtraPids } from "../procs.ts";
import { untrackedDescendants } from "./process-tree.ts";
import { nativeProcessList, rowsFromNative } from "./win-process-table.ts";

/** Windows: the members of `child`'s job that `explained` does not name, read now; [] elsewhere, null when the job or the process
 * list cannot be read. Two kinds need no naming: the live job launcher's own children, and the console host Windows itself starts
 * for an explained process. Both count only while the kernel's creation order proves the parent. A member that has ended by the
 * time the list is read stays unexplained: it may have started another program first. */
export async function unexplainedJobMembers(child: ChildProcess, explained: ReadonlySet<number>): Promise<number[] | null> {
  if (process.platform !== "win32") return [];
  const members = cliJobExtraPids(child);
  if (!members) return null;
  const rest = members.filter(pid => !explained.has(pid));
  if (!rest.length) return [];
  const list = await new Promise<ReturnType<typeof nativeProcessList>>(resolve => setImmediate(() => resolve(nativeProcessList())));
  if (!list) return null;
  const native = new Map(list.map(entry => [entry.pid, entry]));
  const rows = new Map(rowsFromNative(list, null).map(row => [row.pid, row]));
  const consoleHost = join(process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows", "System32", "conhost.exe").toLowerCase();
  return rest.filter(pid => {
    const entry = native.get(pid), row = rows.get(pid);
    const parent = row && rows.get(row.ppid);
    if (!row || !parent || row.seq === null || parent.seq === null || parent.seq >= row.seq) return true;
    return parent.pid !== child.pid && !(explained.has(parent.pid) && entry?.exe?.toLowerCase() === consoleHost);
  });
}

/** Every process a kept engine still has running, wherever it hangs; null when that cannot be told. */
export async function engineStrays(child: ChildProcess, engine: number): Promise<Set<number> | null> {
  const below = await untrackedDescendants(engine, new Set());
  const outside = below && await unexplainedJobMembers(child, new Set());
  return below && outside && new Set([...below, ...outside]);
}
