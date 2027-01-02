// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE row 15 (PLACE-3, invalid JSON) on the SHIPPED table (_small/REVIEW-FENCEG3-ASTRA-1216 item 6; MAIN ruling 20:56Z). Owners: this
// witness = MC63 (cl-fenceg5); the check (memory/forget-one.ts capturedCopyHolds) = MC63 (cl-fencebuild8); the captured copy (memory_source_versions,
// memory/schema.ts) = its module owner (memory/capture.ts). OPEN NO-OWNER: none.
// fenceg3's PLACE-3 cases rebuild the copy table without NOT NULL and the json_valid check. Here the table is the one MEMORY_SCHEMA_V1 ships, and the
// bad copy is written the way a damaged or foreign-written database holds one (a valid copy whose payload is overwritten with the check not
// enforced: PRAGMA ignore_check_constraints); the schema is asserted unchanged. PIN: capturedCopyHolds is the same on 30b5e92f98 (GREEN there).
//   PLACE-3-JSON         a copy whose payload is not JSON counts as a copy left, for every chat and for one chat's reach (mutant place3json: a payload
//                        that does not decode read as "no words")
//   PLACE-3-JSON-CLEAN   control: a decodable copy without the word is not left
// Made-up words only.
import { mkdirSync } from "node:fs";
import { afterAll, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { capturedCopyHolds } from "./memory/forget-one.ts";
import { MEMORY_SCHEMA_V1 } from "./memory/schema.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";

const WORD = "Thistlegarth";
const THREAD = "thread-place3";
async function closeAll() { closeDatabase(); await stopWalMaintenance(); }
beforeEach(async () => {
  await closeAll(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  const db = database();
  db.exec(MEMORY_SCHEMA_V1);
  db.prepare("INSERT INTO memory_scopes(id, kind, owner_key, audience, revision) VALUES ('scope-1', 'conversation', 'owner', '{}', 0)").run();
  db.prepare(`INSERT INTO memory_sources(id, scope_id, thread_id, message_id, turn_id, revision, content_hash, kind, speaker, outcome, branch_id, state)
    VALUES ('src-1', 'scope-1', ?, 'm-1', 't-1', 0, 'h', 'message', 'owner', 'final', NULL, 'active')`).run(THREAD);
});
afterAll(async () => { await closeAll(); });

const shipped = () => String((database().prepare("SELECT sql FROM sqlite_schema WHERE name='memory_source_versions'").get() as { sql: string }).sql);
/** A copy as capture writes it; a damaged one is written valid, then its payload overwritten past the check (the shipped insert trigger
 *  memory_flow_brought parses the payload, so a damaged copy reaches the table only by a write like this one, or a damaged file). */
function copy(revision: number, payload: string, damaged = false) {
  const db = database();
  db.prepare("INSERT INTO memory_source_versions(source_id, revision, content_hash, payload, created_at) VALUES ('src-1', ?, 'h', ?, 1)").run(revision, damaged ? "{}" : payload);
  if (!damaged) return;
  db.exec("PRAGMA ignore_check_constraints=ON");
  try { db.prepare("UPDATE memory_source_versions SET payload=? WHERE source_id='src-1' AND revision=?").run(payload, revision); }
  finally { db.exec("PRAGMA ignore_check_constraints=OFF"); }
}

it("PLACE-3-JSON a copy on the shipped table whose payload is not JSON counts as a copy left, whole and scoped", () => {
  copy(0, JSON.stringify({ text: "a clean line" }));
  expect({ all: capturedCopyHolds([WORD], null), scoped: capturedCopyHolds([WORD], [THREAD]) }, "control: a readable copy without the word").toEqual({ all: false, scoped: false });
  copy(1, `{"text": "half a line about ${"the barn"}`, true);
  const valid = (database().prepare("SELECT json_valid(payload) AS v FROM memory_source_versions WHERE revision=1").get() as { v: number }).v;
  expect({ schema: /payload TEXT NOT NULL CHECK\(json_valid\(payload\)\)/.test(shipped()), valid }, "setup: shipped schema, an undecodable payload").toEqual({ schema: true, valid: 0 });
  expect({ all: capturedCopyHolds([WORD], null), scoped: capturedCopyHolds([WORD], [THREAD]), otherChat: capturedCopyHolds([WORD], ["thread-other"]) })
    .toEqual({ all: true, scoped: true, otherChat: false });
});

it("PLACE-3-JSON-CLEAN control: decodable copies without the word are not left; one with the word is", () => {
  copy(0, JSON.stringify({ text: "first line\nsecond line" }));
  expect(capturedCopyHolds([WORD], null)).toBe(false);
  copy(1, JSON.stringify({ text: `first line\n${WORD} came by` }));
  expect(capturedCopyHolds([WORD], null)).toBe(true);
});

it("PLACE-3-JSON pasted message in a retained field", () => {
  copy(0, JSON.stringify({ text: "kept", actionCheck: { title: `Notes\\n${WORD}` } }));
  expect(capturedCopyHolds([WORD], [THREAD])).toBe(true);
  expect(capturedCopyHolds([WORD], ["thread-other"])).toBe(false);
});
