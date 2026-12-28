// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: q1026-purgebytes (the start's purge of leftover recall views) and lane D (wal-maintenance.ts, the checkpointer).
// The words of a purged view leave messages.db and its log at the start that purges them, not at the checkpointer's next idle pass.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { stopWalMaintenance, walMaintenanceReady } from "../wal-maintenance.ts";

const until = async (done: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
  return done();
};
beforeEach(() => {
  closeDatabase();
  removeTempDirSync(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
});
afterEach(() => closeDatabase());

it.each([10, 1000])("a start that purges an old recall view of %i terms leaves none of its words in messages.db or its log, also while it runs", async size => {
  const word = "fixturepurgeterm";
  const file = join(DATA_DIR, "messages.db");
  const hasWord = () => [file, `${file}-wal`].some(path => existsSync(path) && readFileSync(path).includes(word));
  const db = database();
  db.exec("BEGIN");
  db.prepare("INSERT INTO memory_recall_views(view_id,generation,authority_epoch,roster_revision,state,scope_count,digest,room_reader,watermark) VALUES('fixture','g1',0,0,'ready',0,'fixture',0,0)").run();
  const insert = db.prepare("INSERT INTO memory_recall_view_terms(view_id,generation,term,sequence,record_id,version) VALUES('fixture','g1',?,?,'fixture-record',1)");
  for (let i = 0; i < size; i++) insert.run(`${word.repeat(8)}${i}`, i);
  db.exec("COMMIT");
  closeDatabase();
  // the first session's checkpointer is the last connection: its close copies the log into the file and removes it
  expect(await until(() => !existsSync(`${file}-wal`))).toBe(true);
  expect(hasWord()).toBe(true);

  const reopened = database();
  expect(reopened.prepare("SELECT count(*) AS n FROM memory_recall_view_terms").get()?.n).toBe(0);
  // the server keeps running: the checkpointer holds its own connection from here on
  expect(await until(() => walMaintenanceReady())).toBe(true);
  expect(hasWord()).toBe(false);
  closeDatabase();
  expect(await stopWalMaintenance()).toBe(true);
  expect(hasWord()).toBe(false);
});
