// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE row 15 (PLACE-3, Astra fencebuild7 item 3: "a payload that cannot be read or decoded counts as a copy left"). Owners: this
// witness = MC63 (cl-fenceg3); the check (memory/forget-one.ts capturedCopyHolds) = MC63 (cl-fencebuild8); the captured copy
// (memory_source_versions) = its module owner (memory/capture.ts). OPEN NO-OWNER: none.
//   PLACE-3-UNREAD   a captured copy whose payload cannot be read (no text and no bytes: a table whose shape lost its NOT NULL, as a damaged or
//                    hand-made copy does) counts as a copy left, so the Forget's answer never says the copies are gone while one may hold
//                    the words (mutant place3unread: an unreadable payload read as "no words")
//   PLACE-3-UNDECODED a payload that is text but not JSON counts as left too; control: a readable payload without the word is not left
// Made-up words only.
import { mkdirSync } from "node:fs";
import { afterAll, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { capturedCopyHolds } from "./memory/forget-one.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";

const WORD = "Morvelstane";
async function closeAll() { closeDatabase(); await stopWalMaintenance(); }
beforeEach(async () => {
  await closeAll(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  // the copy table in a damaged shape: the same columns, without NOT NULL or the json_valid check
  database().exec("DROP TABLE IF EXISTS memory_source_versions; CREATE TABLE memory_source_versions (source_id TEXT, revision INTEGER, content_hash TEXT, payload TEXT, created_at INTEGER)");
});
afterAll(async () => { await closeAll(); });

const copy = (revision: number, payload: string | null) =>
  database().prepare("INSERT INTO memory_source_versions (source_id, revision, content_hash, payload, created_at) VALUES ('src-1', ?, 'h', ?, 1)").run(revision, payload);

it("PLACE-3-UNREAD a captured copy whose payload cannot be read counts as a copy left", () => {
  copy(0, JSON.stringify({ text: "a clean line" }));
  expect(capturedCopyHolds([WORD], null), "control: a readable copy without the word").toBe(false);
  copy(1, null);
  expect(capturedCopyHolds([WORD], null)).toBe(true);
});

it("PLACE-3-UNDECODED a payload that is not JSON counts as a copy left", () => {
  copy(0, "{not json");
  expect(capturedCopyHolds([WORD], null)).toBe(true);
});
