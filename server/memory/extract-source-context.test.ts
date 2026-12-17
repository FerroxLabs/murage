// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H31 (LEDGER-1026, Sean 10-28 memory-tiers S1): the extractor saw one bare line, {source}, and was asked for the "shortest" quote, so it
// wrote "The user liked the photo" with no who, when or where. Each row enters through the production consolidation entry
// (consolidateMemorySource over a captured source, the production Flux learning connection); only fetch is replaced, and it records what
// the extractor was sent and answers with a valid candidate array (the schema-valid bar of M04 still holds).
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { resetFluxKeyModelsForTests, setFluxKeyCatalog } from "../flux-key-models.ts";
import { captureSource } from "./capture.ts";
import { captureWork } from "./chunks.ts";
import { consolidateMemorySource } from "./consolidate.ts";
import { clearPinQuarantineForTests, resolveLearningConnection, setLearningClockForTests } from "./extractor-connections.ts";
import { extractionOutcomes } from "./extraction-outcomes.ts";
import { claimMemoryJob, publishMemoryWork, resetMemoryClaimCursor } from "./jobs.ts";
import { readMemoryLearning, updateMemoryLearning } from "./learning-policy.ts";
import { reconcileMemoryRoster, type MemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { storeAnchorMessage } from "./testing/anchor-message.ts";

const roster = { bots: [{ id: "bot", threadId: "thread" }], groups: [] } as unknown as MemoryRoster;
const TEXT = "I am flying to Lisbon tomorrow morning.", QUOTE = "flying to Lisbon tomorrow morning";
const start = Buffer.from(TEXT).indexOf(QUOTE);
const claim = { text: "The owner is flying to Lisbon on 2026-12-10.", quote: QUOTE, startByte: start, endByte: start + Buffer.byteLength(QUOTE), claimType: "owner-statement" };
const AT = Date.UTC(2026, 11, 9, 18, 30);

type Message = { role: string; content: string };
let extraction: Message[][] = [];
beforeEach(() => {
  extraction = []; extractionOutcomes.clear(); clearPinQuarantineForTests(); setLearningClockForTests(null); resetFluxKeyModelsForTests();
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster); setMemoryMode("capture"); resetMemoryClaimCursor();
  const db = database(); updateMemoryLearning(db, { callsPerMinute: 60 }, readMemoryLearning(db).revision);
  setFluxKeyCatalog(() => ["flux-auto", "flux-fast"]);
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: { body?: string }) => {
    if (!init?.body) return new Response('{"data":[]}', { headers: { "content-type": "application/json" } });
    const body = JSON.parse(init.body) as { max_tokens: number; messages: Message[] };
    if (body.max_tokens > 64) extraction.push(body.messages);
    const content = body.max_tokens <= 64 ? '{"supported":true}' : JSON.stringify([claim]);
    return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content } }], usage: { prompt_tokens: 50, completion_tokens: 8 } }));
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "info").mockImplementation(() => {});
});
const zone = process.env.TZ;
afterEach(() => { extractionOutcomes.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });

function captured(speaker: string, occurredAt?: number) {
  storeAnchorMessage(database(), "thread", "m-src", TEXT);
  captureSource(database(), { id: "src", threadId: "thread", messageId: "m-src", origin: { kind: "attended" }, kind: "text", speaker, outcome: "recorded", text: TEXT, ...occurredAt === undefined ? {} : { occurredAt } });
  const work = claimMemoryJob("w")!; publishMemoryWork(work, "w", captureWork(work));
  return work.id;
}
const flux = () => resolveLearningConnection({ selected: "@murage/flux-fast", instances: [], readKey: () => "rig-key", defaultOn: true }).extractor!;
const capturedAt = () => Number((database().prepare("SELECT created_at FROM memory_source_versions WHERE source_id='src'").get() as { created_at: number }).created_at);

// SITES.md: the one site that builds the extraction request from a source row (extract.ts extractCandidates -> memoryExtractionMessages),
// reached from consolidation for every transport (HTTP and CLI take the same dispatch.messages).
it.each([
// Only owner text is learned from (learnable.ts not-owner-speaker), so speaker is the owner on every row that reaches the extractor.
// The date is the owner's local time with its offset (the process zone is the owner's), so "tomorrow" lands on the owner's next day.
  { row: "owner in UTC-8, line with its message time", zone: "America/Los_Angeles", occurredAt: AT, date: () => "2026-12-09T10:30:00-08:00" },
  { row: "owner in UTC+5:30, where the UTC day is still the day before", zone: "Asia/Kolkata", occurredAt: AT, date: () => "2026-12-10T00:00:00+05:30" },
  { row: "owner in UTC, line captured with no message time (date = when it was captured)", zone: "UTC", occurredAt: undefined, date: () => `${new Date(capturedAt()).toISOString().slice(0, 19)}+00:00` },
])("$row: the extractor is told who said it, when and in which thread", async ({ zone, occurredAt, date }) => {
  process.env.TZ = zone;
  const result = await consolidateMemorySource(captured("owner", occurredAt), flux(), new AbortController().signal);
  expect(extraction.map(messages => JSON.parse(messages[1].content))).toEqual([{ speaker: "owner", date: date(), thread: "thread", source: TEXT }]);
  // source stays first: background-chat filters and span offsets count from '{"source":"' (flux-memory-read-1025.boot.test.ts, extraction-span-anchor.test.ts)
  expect(extraction[0][1].content.startsWith('{"source":')).toBe(true);
  expect(result.status).toBe("complete");
});

// Guard for the prompt's "name the owner (or the speaker)": a source written by the bot (automatic-learning.ts:72, bring-in.ts:185 carry
// its id as speaker) or an unlabelled assistant reply never reaches the extractor; the learnable gate defers it first (learnable.ts:20,
// consolidate.ts:617), so every extraction request names the owner. Green on base by design; mutant BOT-LEARNABLE (gate removed) turns it RED.
it.each(["bot", "assistant"])("a source spoken by %s is never sent to the extractor", async speaker => {
  const result = await consolidateMemorySource(captured(speaker, AT), flux(), new AbortController().signal);
  expect(extraction).toEqual([]);
  expect(result).toMatchObject({ status: "deferred", reason: "not-owner-speaker" });
});

it("the prompt asks for a quote that supports the assertion on its own, never the shortest one", async () => {
  await consolidateMemorySource(captured("owner", AT), flux(), new AbortController().signal);
  expect(extraction).toHaveLength(1);
  const prompt = extraction[0][0].content;
  expect(prompt).not.toMatch(/\bshortest\b/i);
  expect(prompt).toContain("an exact quote that supports each assertion on its own, keeping its negation and qualifiers");
  expect(prompt).toContain("date (when it was written, ISO 8601 in the owner's own time zone)");
  expect(prompt).toContain("resolve relative dates such as today or tomorrow against date");
});

it("an owner line still becomes a kept memory with the context added (the M04 schema-valid bar holds)", async () => {
  const result = await consolidateMemorySource(captured("owner", AT), flux(), new AbortController().signal);
  expect(result.status).toBe("complete");
  expect((database().prepare("SELECT r.state FROM memory_records r WHERE r.id LIKE 'candidate:%'").get() as { state: string } | undefined)?.state).toBe("active");
});
