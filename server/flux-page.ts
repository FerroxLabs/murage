// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { SendTurnInput } from "./contracts.ts";
import { database } from "./database.ts";
import { fluxPageScope } from "./flux-memory-headers.ts";

// Use the same backwards-compatible marker store as phones/shared-mark.ts.
const key = (thread: string) => "flux-page:" + createHash("sha256").update(thread).digest("hex");

export function markFluxPage(db: DatabaseSync, thread: string): void {
  db.prepare("INSERT OR IGNORE INTO transcript_index_state(name,done,cursor,skipped) VALUES(?,1,0,0)").run(key(thread));
}

export function hasFluxPage(db: DatabaseSync, thread: string): boolean {
  return !!db.prepare("SELECT 1 FROM transcript_index_state WHERE name=?").get(key(thread));
}

let notify: ((thread: string) => void) | undefined;
export function setFluxPageNotice(write: typeof notify): void { notify = write; }

function missing(thread: string, open = database, notice = notify) {
  return () => {
    if (!notice) return;
    const db = open();
    if (db.prepare("UPDATE transcript_index_state SET cursor=1 WHERE name=? AND cursor=0").run(key(thread)).changes) {
      try { notice(thread); }
      catch (error) {
        db.prepare("UPDATE transcript_index_state SET cursor=0 WHERE name=?").run(key(thread));
        throw error;
      }
    }
  };
}

export function prepareFluxPage(turn: Pick<SendTurnInput, "threadId" | "integrations" | "fluxSourceThreads" | "fluxReturnThread" | "fluxPage">, open: typeof database, notice?: typeof notify): boolean {
  const db = open(), id = turn.threadId;
  if (!hasFluxPage(db, id)) {
    if (turn.integrations?.browser?.env.MURAGE_BROWSER_TRANSPORT !== "extension"
      && !turn.fluxSourceThreads?.some(source => source && source !== id && hasFluxPage(db, source))) return false;
    markFluxPage(db, id);
  }
  if (turn.fluxReturnThread && turn.fluxReturnThread !== id) markFluxPage(db, turn.fluxReturnThread);
  turn.fluxPage = missing(id, open, notice);
  return true;
}

export function fluxPageOf(thread: string) {
  return hasFluxPage(database(), thread) ? missing(thread) : undefined;
}

export function withFluxThread<T>(thread: string | null | undefined, run: () => T): T {
  if (!thread) return run();
  return fluxPageScope.run(fluxPageOf(thread), run);
}
