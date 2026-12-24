// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// E11 (2)/M09 witness (MAIN-RULING :19822 (3); ASTRA :20137 High; owners: label + gates = q1026-testcleanup, M09 canary run = q1026-logsweep1209).
// The owner-edit watch (store.ts appendMessage -> observeOwnerSignals -> memory/outcomes.ts observeOwnerMessage -> captureOwnerEdit) kept a
// canary test line that is an edited copy of the bot's reply as memory_feedback.correction. A memory-off line is no edit and no re-ask.
// Entered where every row is written (Store.appendMessage, which marks the canary row in message-db.ts writeMessage), as the B1 watch's
// own suite does (store-learning-signals.test.ts). CE0 is the guard: the same edit said plainly after it is kept.
import { mkdirSync } from "node:fs";
import { beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { Store } from "./store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

// written out, not imported: the witness runs unchanged on the pre-fix sha
const PREFIX = "CANARY TEST (automated, not Sean): ";
beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); database().exec("UPDATE memory_meta SET mode='active'"); });
const feedback = () => database().prepare("SELECT target_action, correction FROM memory_feedback ORDER BY created_at, rowid").all() as { target_action: string; correction: string | null }[];
const draft = "Hi Dana, hope you are well. We would love to schedule a quick call this week to go over the proposal and next steps for your team.";

it("CE1 a canary line that edits the bot's draft keeps no feedback row; CE0 guard: the same edit said plainly is kept", () => {
  const store = new Store(() => ({ instanceId: "fixture", model: "model" }));
  const bot = store.createBot({ name: "Dax" });
  store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hello there" });
  store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: draft });
  store.appendMessage(bot.threadId, { role: "user", kind: "text", text: `${PREFIX}Hi Dana, hope you are well. Can we talk this week about the proposal and next steps for your team?` });
  expect(feedback(), "no feedback row for the canary test line").toEqual([]);
  store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Hi Dana, hope you are well. Could we meet this week about the proposal and next steps for your team?" });
  expect(feedback().map(row => row.target_action), "the plain edit is kept").toContain("edit:pasted-draft");
});
