// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { leaveLearningPaused, learningPausedRow } from "../inbox-learning-paused.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { appendMessage } from "../message-db.ts";
import { ownerFirst } from "../owner-first.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { openLearningGate } from "../testing/open-learning-gate.ts";
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { fixtureMemoryAccess } from "../testing/recall-access-fixture.ts";
import { learningSpendLedgerId, learningSpendMonth } from "../../shared/memory-learning-contract.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { captureSource } from "./capture.ts";
import { setMemoryCaptureRoster } from "./capture-scope.ts";
import { captureWork } from "./chunks.ts";
import { consolidateMemorySource } from "./consolidate.ts";
import { extractCandidates, memoryExtractionMessages, reportMemoryUsage, requestMemoryExtraction, requestMemoryGrounding, withMemoryInferenceLease, type TextOnlyExtractor } from "./extract.ts";
import { writeBotIdentity, readBotIdentity } from "./identity.ts";
import { claimMemoryJob, publishMemoryWork } from "./jobs.ts";
import { learningInputReserve, readMemoryLearning, updateMemoryLearning } from "./learning-policy.ts";
import { maintainPip, type ReflectDeps } from "./pip-reflect.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { captureBotReveals } from "./reveal-capture.ts";
import { memoryAgentRoute } from "./routes.ts";
import { learningCeilingStatus, memoryOwnerRoute } from "./settings.ts";
import { MemoryWorkerController } from "./worker-controller.ts";

const roster = { bots: [{ id: "bot", threadId: "thread" }], groups: [] as never[] };
const config = { url: "https://fixture.invalid/v1", apiKey: "fixture", model: "fixture" };
const signal = () => new AbortController().signal;
const extractor: TextOnlyExtractor = (text, max, s, d) => requestMemoryExtraction(config, text, max, s, d?.messages, d?.fence);
extractor.ground = (input, max, s, gate) => requestMemoryGrounding(config, input, max, s, gate);
const extract = (s = signal()) => extractCandidates("tea", extractor, s, undefined, undefined, { fence: openLearningGate() });
const input = learningInputReserve(memoryExtractionMessages("tea"));
const month = () => learningSpendLedgerId(learningSpendMonth());
const row = (id = month()) => JSON.parse(String(database().prepare("SELECT intent FROM memory_scope_bindings WHERE id=?").get(id)!.intent));
const answer = (content = "[]") => ({ choices: [{ finish_reason: "stop", message: { content } }] });
const paid = () => Response.json({ ...answer(), usage: { prompt_tokens: 11, completion_tokens: 7 } });
const configure = (output: number) => updateMemoryLearning(database(), { callsPerMinute: 60, ceiling: { input: 1_000_000, output } }, readMemoryLearning(database()).revision);
beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster); setMemoryMode("active"); setMemoryCaptureRoster(() => roster);
  configure(6000);
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); setMemoryCaptureRoster(null); closeDatabase(); });
useOutsideStoreFixture();

// The first chunk has arrived. The second pull happens while the transport owns the reader.
function partial(onRead: (c: ReadableStreamDefaultController<Uint8Array>) => void) {
  return new Response(new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(Buffer.from('{"choices":')); }, pull: onRead,
  }));
}
const lost = () => partial(c => c.error(new Error("connection lost")));
async function interruptedPair() {
  vi.stubGlobal("fetch", async () => lost());
  for (let i = 0; i < 2; i++) expect(await extract()).toMatchObject({ reason: "extraction-incomplete" });
  expect(row()).toMatchObject({ input: 2 * input, output: 4000 });
}

it.each(["chat", "sleep", "quit", "network", "before headers", "no usage"])("learning interruption: %s", async kind => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 8, 8, 12));
  for (let n = 0; n < 2; n++) {
    let finish!: (value: Awaited<ReturnType<typeof extract>>) => void;
    const done = new Promise<Awaited<ReturnType<typeof extract>>>(resolve => { finish = resolve; });
    const worker = new MemoryWorkerController({ onCompletedSource: async (_, s) => { finish(await extract(s)); } });
    let stopping: Promise<void> | undefined;
    vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
      if (kind === "before headers") throw new Error("offline");
      if (kind === "no usage") return Response.json(answer());
      if (kind === "network") return lost();
      return partial(c => {
        if (kind === "quit") {
          init.signal!.addEventListener("abort", () => c.error(init.signal!.reason), { once: true });
          stopping = worker.stop(); return;
        }
        const release = kind === "chat" ? [worker.holdForTurn(), ownerFirst.beginOwnerTurn()] : [];
        if (kind === "sleep") vi.setSystemTime(Date.now() + 3_600_000);
        if (init.signal!.aborted) c.error(init.signal!.reason);
        else { c.enqueue(Buffer.from(JSON.stringify(answer().choices) + ',"usage":{"prompt_tokens":11,"completion_tokens":7}}')); c.close(); }
        release.forEach(end => end());
      });
    });
    worker.completedSource("fixture");
    const result = await done;
    await (stopping ?? worker.stop());
    expect(result.status).toBe(["chat", "sleep", "no usage"].includes(kind) ? "complete" : "deferred");
  }
  const metered = kind === "chat" || kind === "sleep";
  expect(row()).toMatchObject({ input: metered ? 22 : 2 * input, output: metered ? 14 : 4000 });
  closeDatabase(); vi.setSystemTime(Date.now() + 86_400_000);
  vi.stubGlobal("fetch", async () => paid());
  if (kind === "no usage") {
    expect(await extract()).toMatchObject({ reason: "spend-ceiling" });
    const { ceiling, revision } = readMemoryLearning(database());
    await memoryOwnerRoute("/api/memory/action", { action: "configure", learningRevision: revision,
      ceiling: { input: ceiling.input + 1, output: ceiling.output + 1 } }, ownerMemoryTicket(), roster);
  }
  expect(await extract()).toMatchObject({ status: "complete" });
  expect(row()).toMatchObject({ input: metered ? 33 : 2 * input + 11, output: metered ? 21 : 4007 });
  if (!metered) expect(await extract()).toMatchObject({ reason: "spend-ceiling" });
});

function capture(text: string) {
  captureSource(database(), { id: "source", threadId: "thread", kind: "text", origin: { kind: "attended" }, speaker: "owner", outcome: "recorded", text });
  const work = claimMemoryJob("fixture")!;
  publishMemoryWork(work, "fixture", captureWork(work));
  return work.id;
}

it("learning interruption: the reworded save is checked and activated", async () => {
  const quote = "I prefer short answers.";
  capture(quote);
  const registry = new InternalCapabilities();
  registry.begin("bot", "thread", "generation");
  const token = registry.mint({ botId: "bot", threadId: "thread", generation: "generation", depth: 99, kind: "memory", skillAuthoring: false });
  const access = fixtureMemoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => roster);
  await interruptedPair();
  vi.stubGlobal("fetch", async () => Response.json(answer('{"supported":true}')));
  const text = "The owner prefers concise replies.";
  await memoryAgentRoute("/api/internal/memory/save", { text, evidence: [{ sourceId: "source", revision: 1, startByte: 0, endByte: quote.length }],
    claimType: "owner-statement", idempotencyKey: "save" }, access, { search: async () => ({ hits: [], vectorRows: 0 }) }, undefined, extractor);
  expect(database().prepare("SELECT state FROM memory_records WHERE text=?").get(text)?.state).toBe("active");
  expect(row().output).toBe(4064);
});

it("learning interruption: reveal evidence is checked", async () => {
  const ticket = ownerMemoryTicket();
  writeBotIdentity(ticket, { action: "identity-write", botId: "bot", kind: "character-canon", key: "beacon", expectedVersion: 0,
    text: "I tended a fictional lighthouse.", basis: "fiction", audience: "owner-private" }, roster);
  appendMessage("thread", { id: "reply", at: 1, role: "bot", kind: "text", text: "I looked after a beacon by the sea.", turnId: "turn", turnTerminal: true });
  let work;
  while ((work = claimMemoryJob("fixture"))) publishMemoryWork(work, "fixture", captureWork(work));
  const job = database().prepare("SELECT id FROM memory_jobs WHERE source_id='message:thread:reply'").get()!;
  await interruptedPair();
  vi.stubGlobal("fetch", async () => Response.json(answer('{"supported":true}')));
  await captureBotReveals(String(job.id), () => roster, extractor, signal());
  expect(readBotIdentity(ticket, "bot", roster).records.filter(r => r.kind === "reveal-state")).toHaveLength(1);
  expect(row().output).toBe(4064);
});

it.each(["evaluation", "reflection"] as const)("learning interruption: %s still fits exactly once", async purpose => {
  await interruptedPair();
  const request = () => withMemoryInferenceLease(lease => lease.request(extractor, "tea", 2000, signal(), memoryExtractionMessages("tea"), purpose, undefined, openLearningGate(purpose)));
  vi.stubGlobal("fetch", async () => Response.json(answer()));
  expect(await request()).toMatchObject({ value: { status: "complete" } });
  expect(row()).toMatchObject({ input: 3 * input, output: 6000 });
  expect(await request()).toMatchObject({ value: { reason: "spend-ceiling" } });
});

it("learning interruption: late usage replaces one reservation on the original day and month", async () => {
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(2026, 8, 30, 12));
  const id = month(), day = "extract-budget:" + new Date().toISOString().slice(0, 10);
  let deliver!: () => void;
  const late = new Promise<void>(resolve => { deliver = resolve; });
  await extractCandidates("tea", async () => {
    void late.then(() => {
      reportMemoryUsage({ prompt_tokens: 11, completion_tokens: 7 });
      reportMemoryUsage({ prompt_tokens: 2, completion_tokens: 2 });
    });
    throw new Error("interrupted");
  }, signal());
  expect(row()).toMatchObject({ input, output: 2000 });
  vi.setSystemTime(new Date(2026, 9, 1, 12)); vi.stubGlobal("fetch", async () => paid());
  await extract(); deliver(); await late;
  expect(row(id)).toMatchObject({ input: 11, output: 7 });
  expect(row(day)).toMatchObject({ input: 11, output: 7, calls: 1 });
  expect(row()).toMatchObject({ input: 11, output: 7 });
});

it("learning interruption: Leave paused survives startup until the owner raises the limits", async () => {
  const job = capture("I like tea.");
  vi.stubGlobal("fetch", async () => paid());
  await extract();
  // Old rows carry only totals and counts. Include a second hold left open by a dead process.
  const held = { input: 11 + 3 * input, output: 6007, unmetered: 2, open: { prior: 1 } };
  database().prepare("UPDATE memory_scope_bindings SET intent=? WHERE id=?").run(JSON.stringify(held), month());
  const { ceiling, revision } = configure(8007);
  expect(leaveLearningPaused(database())).toBe(learningSpendMonth());
  expect(await consolidateMemorySource(job, extractor, signal())).toMatchObject({ reason: "spend-ceiling" });
  closeDatabase();
  const deps: ReflectDeps = { bots: () => [], resolveRoute: async () => { throw new Error("no bot"); }, memoryMode: () => "active", tmpBase: join(DATA_DIR, "tmp"), bootEpoch: { pid: 1, startedAt: 1 } };
  await maintainPip(deps, { startup: true });
  expect(readMemoryLearning(database()).ceiling).toEqual(ceiling);
  expect(learningPausedRow(database())).toBeNull();
  expect(learningCeilingStatus(database(), ceiling)).toMatchObject({ paused: true, pausedBy: "unseen", inputUsed: held.input, outputUsed: held.output });
  expect(row()).toEqual(held);
  const retryAfter = () => row(String(database().prepare("SELECT id FROM memory_scope_bindings WHERE subject_id='consolidation-pending'").get()!.id)).retryAfter;
  expect(retryAfter()).toBeGreaterThan(Date.now());
  expect(await extract()).toMatchObject({ reason: "spend-ceiling" });
  const raised = { input: ceiling.input + 1, output: 8008 };
  await memoryOwnerRoute("/api/memory/action", { action: "configure", ceiling: raised, learningRevision: revision }, ownerMemoryTicket(), roster);
  expect(learningCeilingStatus(database(), raised)).toMatchObject({ paused: false, inputUsed: held.input, outputUsed: held.output });
  expect(retryAfter()).toBeLessThanOrEqual(Date.now());
  vi.stubGlobal("fetch", async () => Response.json(answer()));
  expect(await consolidateMemorySource(job, extractor, signal())).toMatchObject({ status: "complete" });
  expect(row().output).toBe(8007);
  expect(await extract()).toMatchObject({ reason: "spend-ceiling" });
});

it("learning interruption: a late report after a broken body cannot settle the next call", async () => {
  let deliver!: () => void;
  const late = new Promise<void>(resolve => { deliver = resolve; });
  vi.stubGlobal("fetch", async () => {
    void late.then(() => {
      reportMemoryUsage({ prompt_tokens: 11, completion_tokens: 7 });
      reportMemoryUsage({ prompt_tokens: 0, completion_tokens: 0, unsent: true });
    });
    return lost();
  });
  await extract();
  expect(row()).toMatchObject({ input, output: 2000, unmetered: 1 });
  vi.stubGlobal("fetch", async () => {
    deliver(); await late;
    expect(Object.values(row().open)).toEqual([1]);
    return paid();
  });
  expect(await extract()).toMatchObject({ status: "complete" });
  expect(row()).toMatchObject({ input: 22, output: 14, unmetered: 0 });
  expect(row().open).toBeUndefined();
});
