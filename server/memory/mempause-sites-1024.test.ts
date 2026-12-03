// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// GAPCHECK row 10, the class sweep (SITES.md): every writer that used to stop only on "off" now notes nothing while memory is Paused
// or Off. One row per site: the owner's chat feedback (feedback.ts feedbackGate) and the passive learning signals (outcomes.ts).
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { closeMessageDb } from "../message-db.ts";
import { detectFeedback, feedbackGate } from "./feedback.ts";
import { ensureRevokeLateObjects, MEMORY_SCHEMA, MEMORY_SCHEMA_VERSION } from "./schema.ts";
import { recordWeakSignal } from "./outcomes.ts";
import { setMemoryMode } from "./repository.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

const bot = { id: "b", learning: { enabled: true } };
const SITES = {
  // true = the gate lets the owner's line through to feedback (it may still stop later for another reason, never for the memory mode)
  "feedback.ts feedbackGate": () => { const gate = feedbackGate(database(), "thread-a", { id: "u1", role: "user", kind: "text", text: "no, my locker code is 5521", at: 1 } as never); return gate.ok || gate.reason !== "memory-off"; },
  "outcomes.ts passive signal": () => recordWeakSignal(database(), { botId: "b", threadId: "thread-a", action: "reask", now: 60_000 }, bot),
} as const;

beforeEach(() => { closeMessageDb(); closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });

it.each(Object.keys(SITES) as Array<keyof typeof SITES>)("control: %s notes the turn while memory is on", (site) => {
  setMemoryMode("active");
  expect(SITES[site]()).toBe(true);
});

it.each((Object.keys(SITES) as Array<keyof typeof SITES>).flatMap(site => (["paused", "off"] as const).map(mode => [site, mode] as const)))("W5 %s notes nothing in mode %s", (site, mode) => {
  setMemoryMode(mode);
  expect(SITES[site]()).toBe(false);
});

// Astra n4:9442 / Opus n4:9445 (feedback.ts detectFeedback): the gate ran before the classifier call and nothing after it. The owner
// presses Paused or Off while the model call is out: the correction it returns is not written (memory_feedback stays empty).
it.each(["active", "paused", "off"] as const)("W7 feedback in flight when the owner switches to %s", async (mode) => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(MEMORY_SCHEMA);
    db.exec("CREATE TABLE messages (thread_id TEXT, id TEXT, text TEXT)");
    // the schema text and its version move together (it was a literal 14; MEMORY_SCHEMA is at 15 and its CHECK refused the row)
    db.prepare("INSERT INTO memory_meta(id,schema_version,installation_id,mode) VALUES(1,?,?,'active')").run(MEMORY_SCHEMA_VERSION, randomUUID());
    ensureRevokeLateObjects(db);
    const now = 1_800_000_000_000;
    const answer = { id: "b1", at: now - 60_000, role: "bot", kind: "text", text: "Your locker code is 5512.", turnId: "t1", turnTerminal: true } as never;
    const msg = { id: "u1", at: now, role: "user", kind: "text", text: "no, my locker code is 5521", origin: "desktop" } as never;
    // the classifier answers after the owner's switch (what the Memory page's configure writes: memory_meta.mode)
    const classifier = { classify: async () => { db.prepare("UPDATE memory_meta SET mode=? WHERE id=1").run(mode); return JSON.stringify({ isFeedback: true, target: "turn", polarity: "-", strength: 2, correction: "the locker code is 5521", confidence: 0.95 }); } };
    await detectFeedback(db, "th", msg, { classifier, botLearning: () => ({ enabled: true, askFirst: false }), resolveBotId: () => "bot-a", readThread: () => [answer, msg], now: () => now + 1000, botName: () => "Sable", lessons: null });
    expect(Number((db.prepare("SELECT count(*) AS n FROM memory_feedback").get() as { n: number }).n)).toBe(mode === "active" ? 1 : 0);
  } finally { db.close(); }
});
