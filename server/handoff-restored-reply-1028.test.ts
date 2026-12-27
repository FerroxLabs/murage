// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// KEPTREPLYRECOVER-1027: a helper answered a hand-off, the server died before the answer's copy was written into the asking chat, and the owner
// deleted a chat meanwhile. The copy the recovery writes from the receipt (replayOwedReply) is kept from every bot exactly when a copy written
// in time would be: when the helper's own chat was deleted, and when the helper's line rests on another chat that was.
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database, transaction } from "./database.ts";
import type { DelegationReceipt } from "./delegations.ts";
import { handoffReplyId, replayOwedReply } from "./handoff-reply.ts";
import { deletedChatRepliesKeptFrom } from "./memory/deleted-chat-reply.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { ownerWorld } from "./testing/handoff-worlds.ts";

const fresh = () => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); };
beforeEach(fresh); afterEach(() => closeDatabase());

for (const [gone, marked] of [["the helper's own chat", true], ["the chat the helper's words come from", true], ["a chat nobody repeated", false]] as const) it(`${gone} is deleted before the recovery writes the answer's copy: ${marked ? "no bot is handed the copy" : "the copy is an ordinary line"}`, () => {
  const w = ownerWorld(), chat = () => w.store.createTask(w.target.id)!.threadId;
  const helper = chat(), source = chat(), other = chat(), bot = { botId: w.target.id, name: w.target.name, color: w.target.color };
  const said = w.store.appendMessage(source, { role: "bot", kind: "text", text: "The stand is called PLOVER.", from: bot });
  const line = w.store.appendMessage(helper, { role: "bot", kind: "text", text: "It is PLOVER.", from: bot, copyOf: { threadId: source, messageIds: [said.id] } });
  w.store.appendMessage(other, { role: "bot", kind: "text", text: "Nothing to do with it.", from: bot });
  const dead = gone.startsWith("the helper") ? helper : marked ? source : other;
  w.store.deleteTask(w.target.id, dead);
  expect(w.store.messagesFor(dead)).toEqual([]);
  const receipt = { id: "h-fixture", sourceThreadId: w.from.threadId, toBotId: w.target.id, toBotName: w.target.name, reply: { text: "It is PLOVER." }, copyOf: { threadId: helper, messageIds: [line.id] } } as unknown as DelegationReceipt;
  const copy = transaction(() => replayOwedReply(w.store, receipt));
  expect(copy?.id).toBe(handoffReplyId("h-fixture"));
  expect(w.store.messagesFor(w.from.threadId).some(row => row.id === copy!.id), "the owner keeps it").toBe(true);
  expect(deletedChatRepliesKeptFrom(database(), w.from.id, w.from.threadId, [copy!.id]).has(copy!.id)).toBe(marked);
});
