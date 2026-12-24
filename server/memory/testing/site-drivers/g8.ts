// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// W-COMMIT per-site drivers (commit-site-harness.ts) for the M19 S2-REST kept-chat repair (s2rest-repair.ts, q1026-s2rest): its page
// commit and the split commit of its splitCommit mutant seam, both through the revocation runner's tick (memory-revocation.ts tickOnce:
// one repair page a tick while the cursor row stands), the entry production uses after the open.
import type { DatabaseSync } from "node:sqlite";
import { transaction } from "../../../database.ts";
import { appendMessage } from "../../../message-db.ts";
import { closeTurnLineage, openTurnLineage } from "../../lineage-write.ts";
import { stopMemoryRevocation, wakeMemoryRevocation } from "../../memory-revocation.ts";
import { writeLine } from "../../revoke-marker.ts";
import { REPAIR_CURSOR, repairTestHooks } from "../../s2rest-repair.ts";
import type { SiteDriver } from "../commit-site-harness.ts";

type Db = DatabaseSync;
const RUNNER = { busy: () => false, pauseMs: 60_000, retryMs: 60_000, busyPauseMs: 60_000 };
const cursorAt = (db: Db) => JSON.stringify(db.prepare("SELECT done,cursor,skipped FROM transcript_index_state WHERE name=?").get(REPAIR_CURSOR) ?? null);
/** The repair owed from the first chat (as the v15 -> v16 step leaves it, schema.ts), with the lineage ready. */
const owe = (db: Db) => {
  db.exec("UPDATE memory_lineage_cert SET ready=1,phase='done' WHERE id=1");
  db.prepare("INSERT OR REPLACE INTO transcript_index_state(name,done,cursor,skipped) VALUES(?,0,0,0)").run(REPAIR_CURSOR);
};
/** One runner tick: the runner runs one repair page, then pauses (60 s) and is stopped once the cursor moved, or after a second. */
async function onePage(db: Db): Promise<void> {
  const before = cursorAt(db);
  wakeMemoryRevocation(() => db, RUNNER);
  try { for (let i = 0; i < 200 && cursorAt(db) === before; i++) await new Promise<void>(resolve => setTimeout(resolve, 5)); }
  finally { stopMemoryRevocation(); }
}
/** A kept chat with lineage and 70 walk point rows on one line that no fact names: one page moves them all to -2 (more than 64 items). */
function walkChat(db: Db): void {
  transaction(() => {
    appendMessage("site-chat", { id: "site-chat", at: 1, role: "user", kind: "text", text: "fixture question" });
    for (let i = 0; i < 2; i++) {
      const turn = openTurnLineage(db, { threadId: "site-chat", turnId: `site-chat${i}` });
      try { appendMessage("site-chat", { id: `site-chat${i}`, at: 2 + i, role: "bot", kind: "text", text: `fixture reply ${i}`, parentId: i ? `site-chat${i - 1}` : "site-chat" }); }
      finally { closeTurnLineage(turn); }
    }
  });
  const line = db.prepare("SELECT l.lsn FROM memory_line_lineage l JOIN memory_thread_no t ON t.no=l.thread_no WHERE t.thread_id='site-chat' AND l.message_id='site-chat1'").get();
  if (!line) throw new Error("fixture chat has no lineage line");
  transaction(() => { for (let r = 0; r < 70; r++) writeLine(db, 100 + r, "site-chat", Number(line.lsn), "inherit"); });
  owe(db);
}

export const DRIVERS: Record<string, SiteDriver> = {
  "memory/s2rest-repair.ts repairPage#3": {
    conn: "main", realTimers: true,
    // a file with no chat left: the page sets the cursor to its end page (and writes the -2 audience row) in one transaction
    setup: owe,
    commit: async db => { await onePage(db); if (!cursorAt(db).includes('"done":1')) throw new Error("the repair page did not move the cursor to its end page"); },
    // the same tick with every write refused: the page rolls back (repairPage#4) and the runner logs it, never throws to the caller
    rollback: db => onePage(db),
  },
  "memory/s2rest-repair.ts walk#1": {
    conn: "main", realTimers: true,
    // the splitCommit mutant seam (S2REST_MUTANT=splitCommit, s2rest-pageunit-1026.test.ts) ends the page's transaction at its 64th
    // item and opens a new one; this site only runs under that seam, so the driver sets it for the one page and puts it back
    setup: walkChat,
    commit: async db => {
      repairTestHooks.splitCommit = true;
      try { await onePage(db); } finally { repairTestHooks.splitCommit = false; }
      if (db.prepare("SELECT count(*) AS n FROM memory_deny_point WHERE thread_id='site-chat' AND revoke_id BETWEEN 100 AND 169").get()?.n !== 0) throw new Error("the page did not move the walk rows");
    },
    // with every write refused the page's first write fails before any item, so the split never runs and the page rolls back
    rollback: async db => {
      repairTestHooks.splitCommit = true;
      try { await onePage(db); } finally { repairTestHooks.splitCommit = false; }
    },
  },
};
