// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 q1026-memtestflakes (b): closeDatabase() asks the WAL checkpointer to close and does not wait for it. A checkpointer
// thread still starting up then opened messages.db by path after the data directory was emptied, and SQLite created a new
// empty file there. The next open saw an existing (empty) file, not a fresh installation, and set memory mode to "off"
// (database.ts freshInstallation). That was room-withheld-recall's MEMORY_EVIDENCE_UNAVAILABLE 4/152: its beforeEach is
// exactly closeDatabase(), remove the directory, make it again.
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";

const reset = () => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); };
beforeEach(async () => { reset(); await stopWalMaintenance(); });

it("a checkpointer still starting when the database closes never creates messages.db again", async () => {
  const created: number[] = [];
  for (let round = 0; round < 8; round++) {
    database(); // starts the checkpointer thread
    reset(); // close, then the data directory is emptied before that thread has opened the file
    await stopWalMaintenance(); // resolves on the thread's real exit
    if (existsSync(join(DATA_DIR, "messages.db"))) created.push(round);
  }
  expect(created).toEqual([]);
});
