// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1026-landforget (H207c, capture.ts same-hash re-save). Consumers: the owner's record Forget (forget.ts scrubForgottenSpans) and
// every unchanged re-save of a kept line (message-db.ts updateMessage -> captureMessage -> captureSource).
//
// H207c scope drift (ASTRA + OPUS review of e30db35318): a record Forget blanks the record's bytes in the kept message's stored payload and
// writes the import deny key under the source's stored scope (memory-revocation.ts forgetRecordKeys). A project desk whose bot leaves the
// project is captured into another scope (capture-scope.ts threadMemoryRoom), so the deny key no longer matches the next unchanged re-save,
// and the same-hash merge wrote the incoming full text back over the blanked payload.
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { captureScopeId, captureSource } from "./capture.ts";
import { setMemoryCaptureRoster } from "./capture-scope.ts";
import { forgetMemory } from "./forget.ts";
import { type MemoryRoster, reconcileMemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";

const TEXT = "My dog is Max. My son is Maxwell.";
const DOG = "fixture-drift-dog", SON = "fixture-drift-son";
const roster = (inProject: boolean): MemoryRoster => ({
  bots: [{ id: "a", threadId: "thread-a", tasks: [{ threadId: "desk-a", channelProjectDesk: { groupId: "project-p" } }] }],
  groups: [{ id: "project-p", threadId: "room-p", memberIds: inProject ? ["a"] : [], channelProject: { goal: "Ship" } }],
} as unknown as MemoryRoster);
beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterEach(() => { setMemoryCaptureRoster(null); });

it("W-SCOPEDRIFT an unchanged re-save of the kept message after its desk left the project keeps the Forget's blanked bytes", () => {
  let current = roster(true);
  setMemoryCaptureRoster(() => current);
  reconcileMemoryRoster(current); setMemoryMode("capture");
  const db = database(), message = "message:desk-a:m-drift", bytes = Buffer.from(TEXT);
  const line = { id: message, threadId: "desk-a", messageId: "m-drift", origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text: TEXT };
  captureSource(db, line);
  const source = db.prepare("SELECT scope_id,revision FROM memory_sources WHERE id=?").get(message)!;
  const scope = String(source.scope_id), rev = Number(source.revision);
  const kind = (id: string) => String(db.prepare("SELECT kind FROM memory_scopes WHERE id=?").get(id)?.kind);
  expect(kind(scope), "setup: the desk's line is captured into the project's room scope").toBe("room");
  const dog = bytes.indexOf("Max"), son = bytes.indexOf("My son");
  for (const [id, words, start, end] of [[DOG, "The owner's dog is Max.", dog, dog + 3], [SON, "The owner's son is Maxwell.", son, bytes.length]] as const) {
    db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at) VALUES(?,1,?,'fact',?,'owner-statement','active',0,0)").run(id, scope, words);
    db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,?,?,?)").run(id, message, rev, start, end);
  }
  const stored = () => String(JSON.parse(String(db.prepare("SELECT payload FROM memory_source_versions WHERE source_id=? AND revision=?").get(message, rev)!.payload)).text);

  forgetMemory(ownerMemoryTicket(), { kind: "record", id: DOG });
  expect(stored(), "setup: the Forget blanked the dog's name in the kept message's stored text").toBe("My dog is    . My son is Maxwell.");

  // the bot leaves the project: its desk is captured into another scope from now on (capture-scope.ts threadMemoryRoom)
  current = roster(false);
  reconcileMemoryRoster(current);
  expect(captureScopeId(db, "desk-a"), "setup: the desk's capture scope moved off the project's").not.toBe(scope);

  // the same line saved again, unchanged (a reaction, a reparent, the deferred replay: message-db.ts updateMessage -> captureMessage)
  captureSource(db, line);
  expect(stored(), "after the unchanged re-save the stored text still lacks the forgotten words").toBe("My dog is    . My son is Maxwell.");
});
