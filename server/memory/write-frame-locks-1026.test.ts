// SPDX-License-Identifier: AGPL-3.0-or-later
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { captureSource } from "./capture.ts";
import { freshDataDir } from "./testing/recall-fixture.ts";
import { DRIVERS as recallRestore } from "./testing/site-drivers/g2.ts";
import { DRIVERS as recallPurge } from "./testing/site-drivers/g7.ts";
import { storeAnchorMessage } from "./testing/anchor-message.ts";

afterEach(() => {
  vi.restoreAllMocks();
  closeDatabase();
});

it.each([
  { name: "scope creation during capture", point: "memory_scope_insert" },
  { name: "restore of the pending table on reopen", point: "recall_pending_restore" },
  { name: "purge of an old recall view on reopen", point: "recall_purge" },
])("$name holds the write lock before its write", async ({ point }) => {
  freshDataDir("active");
  const db = database();
  const scope = "fixture-fresh-conversation";
  const message = "fixture-owner-line";
  if (point === "memory_scope_insert") {
    storeAnchorMessage(db, scope, message, "A new conversation.");
  } else if (point === "recall_pending_restore") {
    await recallRestore["memory/recall-view-schema.ts restoreDroppedPending#1"]!.setup!(db);
  } else {
    await recallPurge["memory/recall-view-schema.ts purgeChunk#1"]!.setup!(db);
  }

  const observed: number[] = [];
  const file = join(DATA_DIR, "messages.db");
  const checkLock = () => {
    const foreign = new DatabaseSync(file, { timeout: 0 });
    try {
      foreign.exec("BEGIN IMMEDIATE");
      foreign.exec("ROLLBACK");
      observed.push(0);
    } catch (error) {
      observed.push(Number((error as { errcode?: number }).errcode));
    } finally { foreign.close(); }
  };
  if (point === "memory_scope_insert") {
    const exec = db.exec.bind(db);
    vi.spyOn(db, "exec").mockImplementation(sql => {
      if (sql === `SAVEPOINT ${point}`) checkLock();
      exec(sql);
    });
    captureSource(db, { id: "fixture-capture", threadId: scope, messageId: message, kind: "text", speaker: "owner", outcome: "recorded", text: "A new conversation." });
  } else {
    closeDatabase();
    if (point === "recall_purge") {
      // D-A2 acquires the lock in each purge chunk before deleting the legacy terms.
      const prepare = DatabaseSync.prototype.prepare;
      vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql) {
        if (sql === "DELETE FROM memory_recall_view_terms" && !observed.length) checkLock();
        return prepare.call(this, sql);
      });
    } else {
      const exec = DatabaseSync.prototype.exec;
      vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
        if (sql === `SAVEPOINT ${point}`) checkLock();
        exec.call(this, sql);
      });
    }
    database();
  }

  const reader = new DatabaseSync(file, { readOnly: true });
  try {
    const effect = point === "memory_scope_insert"
      ? reader.prepare("SELECT 1 FROM memory_sources WHERE id='fixture-capture'").get()
      : point === "recall_pending_restore"
        ? reader.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_recall_view_pending'").get()
        : reader.prepare("SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM memory_recall_view_terms)").get();
    expect({ observed, committed: Boolean(effect) }).toEqual({ observed: [5], committed: true });
  } finally { reader.close(); }
});
