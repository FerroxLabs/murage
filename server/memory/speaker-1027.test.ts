// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// SPEAKER-1027: whose words a stored line is, as memory keeps it. The chat belongs to the owner in every row here; the words do not. Written
// through the message store's own append (message-db.ts), the path every chat line takes.
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { eligible } from "../memcore/chat-windows.ts";
import * as messages from "../message-db.ts";
import type { Message } from "../store.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { captureMessage } from "./capture.ts";
import { captureWork } from "./chunks.ts";
import { claimMemoryJob, publishMemoryWork } from "./jobs.ts";
import { isLearnableSource } from "./learnable.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { ensureScope, reconcileMemoryRoster, type MemoryRoster } from "./policy.ts";
import { reviewList, reviewSources } from "./review.ts";

const roster = { bots: [{ id: "bot", name: "Sable", threadId: "thread" }], groups: [] } as unknown as MemoryRoster;
const role = process.env.MURAGE_CLOUD_ROLE;
beforeEach(() => { delete process.env.MURAGE_CLOUD_ROLE; closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); reconcileMemoryRoster(roster); });
afterEach(() => { if (role === undefined) delete process.env.MURAGE_CLOUD_ROLE; else process.env.MURAGE_CLOUD_ROLE = role; });

const line = (marks: Partial<Message>): Message => ({ id: "u1", role: "user", kind: "text", text: "My sister lives in Lisbon.", parentId: null, at: 1, ...marks }) as Message;
function kept(marks: Partial<Message>) {
  messages.appendMessage("thread", line(marks));
  for (let work = claimMemoryJob("fixture"); work; work = claimMemoryJob("fixture")) publishMemoryWork(work, "fixture", captureWork(work));
  const source = database().prepare("SELECT speaker,revision FROM memory_sources WHERE id='message:thread:u1'").get()!;
  const record = database().prepare("SELECT assertion FROM memory_records WHERE kind='source'").get()!;
  return { owner: source.speaker === "owner", said: record.assertion, learned: isLearnableSource(database(), "message:thread:u1", Number(source.revision)).learnable, window: eligible(line(marks)) };
}
const someoneElse = { owner: false, said: "assistant-inference", learned: false, window: false };

it.each<[string, Partial<Message>]>([
  ["words shared in from a phone", { origin: "companion", via: "share" }],
  ["words shared in by a caller nobody proved", { origin: "unproven", via: "share" }],
  ["an ask from a phone's share sheet", { origin: "companion", via: "ask-intent" }],
  ["a caller nobody proved", { origin: "unproven" }],
  ["a webhook's message", { automation: { kind: "webhook", webhookId: "hook" } as Message["automation"] }],
])("%s: kept, never as the owner's words", (_name, marks) => { expect(kept(marks)).toEqual(someoneElse); });

it.each<[string, Partial<Message>]>([
  ["typed in the app", { origin: "desktop" }],
  ["typed on the owner's phone", { origin: "companion" }],
])("%s: the owner's words, as before", (_name, marks) => { expect(kept(marks)).toEqual({ owner: true, said: "owner-statement", learned: true, window: true }); });

it("an older line with no mark stays the owner's", () => { expect(kept({})).toMatchObject({ owner: true, said: "owner-statement", window: true }); });

it("a Cloud home: a line nobody proved can be the owner in a remembered browser and stays the owner's, a shared one does not", () => {
  process.env.MURAGE_CLOUD_ROLE = "home";
  expect(kept({ origin: "unproven" })).toMatchObject({ owner: true, said: "owner-statement", window: true });
  expect(eligible(line({ origin: "unproven", via: "share" }))).toBe(false);
});

it("a line first kept as the owner's and then marked as not proven: its evidence, revision and forgotten words stay, and nothing learns from it any more", () => {
  expect(kept({ origin: "desktop" })).toMatchObject({ owner: true, learned: true });
  const db = database(), stored = () => { const row = db.prepare("SELECT s.speaker,s.revision,v.payload FROM memory_sources s JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision WHERE s.id='message:thread:u1'").get()!;
    const { text, speaker, actorId, origin } = JSON.parse(String(row.payload)); return { row: row.speaker, revision: row.revision, text, speaker, actorId, origin: origin.kind }; };
  db.prepare("UPDATE memory_source_versions SET payload=json_set(payload,'$.text','My sister lives in [forgotten].') WHERE source_id='message:thread:u1'").run();
  const before = stored();
  captureMessage(db, "thread", line({ origin: "unproven" }));
  expect(stored()).toEqual({ ...before, origin: "unproven" });
  expect(isLearnableSource(db, "message:thread:u1", 1)).toEqual({ learnable: false, reason: "origin-unproven" });
});

it.each<[string, Partial<Message>, string, string]>([
  ["shared from a phone", { origin: "companion", via: "share" }, "other-said", "person"],
  ["typed in the app", { origin: "desktop" }, "owner-said", "you"],
])("Memory review names who said a line %s", (_name, marks, origin, who) => {
  kept(marks);
  const db = database(), scope = ensureScope("bot", "bot");
  db.prepare("INSERT INTO memory_records VALUES('note',1,?,'fact','A sister lives in Lisbon.','assistant-inference','candidate',0,2,NULL,NULL,2)").run(scope);
  db.prepare("INSERT INTO memory_evidence VALUES('note',1,'message:thread:u1',1,0,5)").run();
  expect(reviewList(ownerMemoryTicket(), roster, { subjectType: "bot", subjectId: "bot" }).items.map(item => item.origin)).toEqual([origin]);
  expect(reviewSources(ownerMemoryTicket(), roster, { id: "note", version: 1 }).sources.map(source => source.who)).toEqual([who]);
});
