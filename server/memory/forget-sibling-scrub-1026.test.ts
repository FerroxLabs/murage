// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1026-landforget (H207c, memory-revocation.ts scrubForgottenSpans holders). Consumer: the owner's record Forget (forget.ts).
//
// H207c sibling (ASTRA review of 587c6fbb9a): the scrub rewrote every record resting on the message, so a sibling memory the owner kept
// lost any text matching the forgotten words ("Max" forgotten, the kept "My son is Maxwell" became "My son is    well"). Only the records
// that quote the message itself (its line record and the checkpoints) lose the words; a sibling stays exactly as saved
// (forget-siblings.ts).
import { mkdirSync } from "node:fs";
import { beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { captureSource } from "./capture.ts";
import { forgetMemory } from "./forget.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";

const TEXT = "My dog is Max. My son is Maxwell.";
const CHECKPOINT = "checkpoint:fixture-sibling:1", DOG = "fixture-sibling-dog", SON = "fixture-sibling-son", SON_TEXT = "The owner's son is Maxwell.";
beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });

it("W-SIBLING a record Forget leaves a kept sibling memory on other bytes of the same message exactly as saved", () => {
  reconcileMemoryRoster({ bots: [{ id: "a", threadId: "thread-a" }], groups: [] }); setMemoryMode("capture");
  const db = database(), message = "message:thread-a:m-sibling", bytes = Buffer.from(TEXT);
  captureSource(db, { id: message, threadId: "thread-a", messageId: "m-sibling", origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text: TEXT });
  const scope = String(db.prepare("SELECT scope_id FROM memory_sources WHERE id=?").get(message)!.scope_id), rev = Number(db.prepare("SELECT revision FROM memory_sources WHERE id=?").get(message)!.revision);
  const dog = bytes.indexOf("Max"), son = bytes.indexOf("My son");
  for (const [id, kind, words, start, end] of [[DOG, "fact", "The owner's dog is Max.", dog, dog + 3], [SON, "fact", SON_TEXT, son, bytes.length],
    [CHECKPOINT, "checkpoint", `Working evidence; statements are not fulfilled commitments.\nOwner statement (recorded): ${JSON.stringify(TEXT)}`, 0, bytes.length]] as const) {
    db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at) VALUES(?,1,?,?,?,'owner-statement','active',0,0)").run(id, scope, kind, words);
    db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,?,?,?)").run(id, message, rev, start, end);
    db.prepare("INSERT OR REPLACE INTO memory_projection_receipts VALUES(?,1,0,'indexed','indexed',NULL)").run(id);
  }
  const text = (id: string) => String(db.prepare("SELECT text FROM memory_records WHERE id=?").get(id)!.text);
  expect(text(CHECKPOINT), "fixture: the checkpoint quotes the dog's name").toContain("dog is Max.");

  forgetMemory(ownerMemoryTicket(), { kind: "record", id: DOG });

  // the behavioural assertion: the kept sibling is unchanged, and the checkpoint quoting the message lost the forgotten word
  expect({ sibling: text(SON), checkpointHoldsDog: text(CHECKPOINT).includes("dog is Max.") }, "after the Forget of the dog's name").toEqual({ sibling: SON_TEXT, checkpointHoldsDog: false });
});
