// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1026-landforget (H207c, memory-revocation.ts scrubForgottenSpans quotedTails). Consumer: the owner's record Forget (forget.ts).
//
// H207c checkpoint quote after an earlier Forget (OPUS + ASTRA review of 62043d1b9c): a checkpoint quotes a message by its first 96 bytes
// (consolidate.ts rolledHandle, quoted as JSON at consolidate.ts:359). The payload's span became as many spaces as it had bytes while the
// checkpoint's copy of the same words became as many spaces as it had characters, so after a Forget of a word with a multibyte character
// the head no longer matched and a later Forget whose span the 96-byte cut runs through left its first words in the checkpoint.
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

const TEXT = "I love cafés. We walked along the canal past the boats on a bright day. My address is 12 Elm Street.";
const CHECKPOINT = "checkpoint:fixture-excerpt:1", CAFE = "fixture-excerpt-cafe", ADDRESS = "fixture-excerpt-address";
beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });

it("W-EXCERPT after a Forget of a word with a multibyte character, a Forget of words the 96-byte cut runs through leaves none of them in the checkpoint quoting the message", () => {
  reconcileMemoryRoster({ bots: [{ id: "a", threadId: "thread-a" }], groups: [] }); setMemoryMode("capture");
  const db = database(), message = "message:thread-a:m-excerpt", bytes = Buffer.from(TEXT);
  captureSource(db, { id: message, threadId: "thread-a", messageId: "m-excerpt", origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text: TEXT });
  const scope = String(db.prepare("SELECT scope_id FROM memory_sources WHERE id=?").get(message)!.scope_id), rev = Number(db.prepare("SELECT revision FROM memory_sources WHERE id=?").get(message)!.revision);
  const cafe = bytes.indexOf("cafés"), address = bytes.indexOf("My address");
  expect([cafe, address < 96, bytes.length > 96], "fixture: the address starts before the cut and ends after it").toEqual([7, true, true]);
  const head = bytes.subarray(0, 96).toString("utf8");
  for (const [id, kind, words, start, end] of [["fixture-excerpt-sibling", "fact", "The owner walked along the canal.", 15, address], [CAFE, "fact", "The owner loves cafés.", cafe, cafe + Buffer.byteLength("cafés")],
    [ADDRESS, "fact", "The owner's address is 12 Elm Street.", address, bytes.length],
    [CHECKPOINT, "checkpoint", `Working evidence; statements are not fulfilled commitments.\nOwner statement (recorded): ${JSON.stringify(head)}`, 0, 96]] as const) {
    db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at) VALUES(?,1,?,?,?,'owner-statement','active',0,0)").run(id, scope, kind, words);
    db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,?,?,?)").run(id, message, rev, start, end);
    db.prepare("INSERT OR REPLACE INTO memory_projection_receipts VALUES(?,1,0,'indexed','indexed',NULL)").run(id);
  }
  const checkpoint = () => String(db.prepare("SELECT text FROM memory_records WHERE id=?").get(CHECKPOINT)!.text);
  expect(checkpoint(), "fixture: the checkpoint quotes the address's first words").toContain("My address is 12 Elm St\"");

  forgetMemory(ownerMemoryTicket(), { kind: "record", id: CAFE });
  expect(checkpoint(), "fixture: the first Forget took its word out of the checkpoint").not.toContain("cafés");
  forgetMemory(ownerMemoryTicket(), { kind: "record", id: ADDRESS });

  // the behavioural assertion: the checkpoint keeps none of the forgotten address's words, and keeps the sibling's
  const quote = checkpoint();
  expect({ held: ["My address", "12 Elm", "Elm St"].filter(words => quote.includes(words)), sibling: quote.includes("We walked along the canal") }, "the checkpoint after both Forgets").toEqual({ held: [], sibling: true });
});
