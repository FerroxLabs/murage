// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-ownerholdfix (MAIN-RULING 2026-12-16T19:34:28Z :33425 (4)): the 1.0.24 bring-over (legacy-v14.ts bringOverLegacyV14, door.ts
// openMemcore on the first start with the core switched on) gives no note for a record resting on an owner-masked reply: a note carries no
// evidence row, so the reader rule (memory/disclosures.ts readerWithheldMessage) could not hold its words back from a not-owner audience.
// Owners: this witness and the bring-over guard = q1026-ownerholdfix; the bring-over itself = q1025-memraw-migrate.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { MemoryIndex } from "./index.ts";
import { migrateMemorySchema } from "../memory/schema.ts";
import { initializeMessageTables } from "../message-tables.ts";
import { bringOverLegacyV14 } from "./legacy-v14.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const T = Date.parse("2026-11-01T00:00:00Z");
const SAID = "The door word for the fixture shed is marmalade.";
const PLAIN = "The fixture room keeps teal compasses.";

/** A 1.0.24 folder: a room thread with an owner-masked reply and a plain one, a checkpoint quoting the masked reply and a fact from the plain
 * one, each with its evidence row on its own line. */
function legacyFolder() {
  const dir = mkdtempSync(join(tmpdir(), "ohf-legacy-")); dirs.push(dir);
  const db = new DatabaseSync(join(dir, "messages.db"));
  try {
    initializeMessageTables(db); migrateMemorySchema(db, "active");
    const message = db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES('ohf-room',?,?,'bot','text',?,?)");
    message.run("m-masked", T, SAID, JSON.stringify({ id: "m-masked", role: "bot", kind: "text", text: SAID, at: T, ownerMasked: true }));
    message.run("m-plain", T + 1, PLAIN, JSON.stringify({ id: "m-plain", role: "bot", kind: "text", text: PLAIN, at: T + 1 }));
    db.prepare("INSERT INTO memory_scopes VALUES('ohf-scope','bot','bot-a','[]',0)").run();
    db.prepare("INSERT INTO memory_scope_bindings VALUES('ohf-bind','ohf-scope','bot','bot-a',0,'granted','{}')").run();
    const source = db.prepare("INSERT INTO memory_sources VALUES(?,'ohf-scope','ohf-room',?,NULL,1,'h','message','bot-a','recorded',NULL,'active')");
    source.run("message:ohf-room:m-masked", "m-masked"); source.run("message:ohf-room:m-plain", "m-plain");
    const version = db.prepare("INSERT INTO memory_source_versions VALUES(?,1,'h',?,?)");
    version.run("message:ohf-room:m-masked", JSON.stringify({ text: SAID }), T); version.run("message:ohf-room:m-plain", JSON.stringify({ text: PLAIN }), T + 1);
    const record = db.prepare("INSERT INTO memory_records VALUES(?,1,'ohf-scope',?,?,'assistant-inference','active',0,?,NULL,NULL,?)");
    record.run("ohf-checkpoint", "checkpoint", `Working evidence; statements are not fulfilled commitments.\nAssistant hypothesis (recorded): ${JSON.stringify(SAID)}`, T, T);
    record.run("ohf-fact", "fact", PLAIN, T + 1, T + 1);
    // ASTRA precheck High on 85f0aadac7: the owner's Copy to (memory/settings.ts promote) of the checkpoint into another bot's scope, an
    // owner statement with a derivation edge and no evidence of its own
    db.prepare("INSERT INTO memory_scopes VALUES('ohf-scope-b','bot','bot-b','[]',0)").run();
    db.prepare("INSERT INTO memory_records VALUES('ohf-copy',1,'ohf-scope-b','checkpoint',?,'owner-statement','active',0,?,NULL,NULL,?)")
      .run(`Working evidence; statements are not fulfilled commitments.\nAssistant hypothesis (recorded): ${JSON.stringify(SAID)}`, T + 2, T + 2);
    db.prepare("INSERT INTO memory_derivations VALUES('ohf-checkpoint',1,'ohf-copy',1)").run();
    const evidence = db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,1,0,?)");
    evidence.run("ohf-checkpoint", "message:ohf-room:m-masked", Buffer.byteLength(SAID)); evidence.run("ohf-fact", "message:ohf-room:m-plain", Buffer.byteLength(PLAIN));
  } finally { db.close(); }
  return dir;
}

it("W-LEGACY-MASK the 1.0.24 bring-over gives no note for a checkpoint resting on an owner-masked reply, nor for an owner's copy of it; a plain record still becomes a note", () => {
  const dir = legacyFolder();
  const index = new MemoryIndex(join(dir, "memcore.db")), legacy = new DatabaseSync(join(dir, "messages.db"));
  let notes: string[];
  try {
    bringOverLegacyV14(index.database, legacy);
    notes = (index.database.prepare("SELECT text FROM notes ORDER BY at").all() as Array<{ text: string }>).map(row => row.text);
  } finally { legacy.close(); index.close(); }
  // setup: the bring-over ran (the plain fact is a note), so the assertion below judges the masked checkpoint
  expect(notes.filter(text => text.includes(PLAIN)), JSON.stringify(notes)).toHaveLength(1);
  expect(notes.filter(text => text.includes("marmalade")), JSON.stringify(notes)).toEqual([]);
});
