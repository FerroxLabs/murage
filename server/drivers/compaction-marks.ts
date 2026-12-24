// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1024-memtruth row 4: which threads' engines compacted their context since a turn last carried the recovery line
// (turn-context.ts ENGINE_COMPACTED_RECOVERY). Owner: q1024-memtruth (this store and every driver that reads it: codex, pi, claude,
// acp). Kept on disk, so a Murage restart that resumes the compacted native session still tells the engine; each compaction gets its
// own id, so a turn that carried an older mark never clears a newer one. Only what is stored is capped: a turn never waits on this.
import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DATA_DIR } from "../config.ts";
import { writeFileAtomic } from "../atomic.ts";

const FILE = () => join(DATA_DIR, "engine-compaction-marks.json");
/** the newest marks kept; an older thread beyond this simply gets no recovery line */
const MAX_MARKS = 2_000;

function read(): Record<string, string> {
  try {
    if (!existsSync(FILE())) return {};
    const parsed = JSON.parse(readFileSync(FILE(), "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {};
  } catch { return {}; }
}
function write(marks: Record<string, string>): void {
  const entries = Object.entries(marks);
  try { writeFileAtomic(FILE(), JSON.stringify(Object.fromEntries(entries.slice(Math.max(0, entries.length - MAX_MARKS))))); }
  catch (error) { console.warn(`[memory] compaction mark not saved: ${error instanceof Error ? error.message : String(error)}`); }
}

/** The engine compacted this thread's context: the next written prompt carries the recovery line. */
export function markCompacted(threadId: string): string {
  const marks = read(), id = randomUUID();
  delete marks[threadId];
  marks[threadId] = id;
  write(marks);
  return id;
}
/** The pending mark of this thread, if any. */
export function pendingCompaction(threadId: string): string | undefined {
  return read()[threadId];
}
/** A turn whose written prompt carried `mark` ended ok: the mark is spent, unless a newer compaction replaced it. */
export function clearCompaction(threadId: string, mark: string): void {
  const marks = read();
  if (marks[threadId] !== mark) return;
  delete marks[threadId];
  write(marks);
}
