// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-extractcutoff items 1 and 2. Measured on staging: 158 of 216 learning replies on flux-fast were paid for, cut off and thrown away,
// 0 of 428 on flux-pinned-gpt-5-nano. (2) A cut-off slice was asked again on the same model with the same cap: three attempts, then one more
// at +1 h, +6 h, +24 h, +7 d and every 30 days after, plus three per owner retry, each one paid and each cut off again. (1) The default
// learning path asks for the pin. Every row enters through production: consolidateMemorySource over a captured source with the production
// Flux learning connection, promoteDueSkippedSlices and retrySkippedSlice for the retries, runPipReflect for PIP. Only fetch is replaced:
// it records the model of every paid call and answers like the measured arm.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { OpenAICompatDriver } from "../drivers/openai-compat.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { resetFluxKeyModelsForTests, setFluxKeyCatalog } from "../flux-key-models.ts";
import { captureSource } from "./capture.ts";
import { setMemoryCaptureRoster } from "./capture-scope.ts";
import { captureWork } from "./chunks.ts";
import { consolidateMemorySource, promoteDueSkippedSlices, retrySkippedSlice, SLICE_SKIPPED_MESSAGE } from "./consolidate.ts";
import { extractCandidates, withMemoryInferenceLease } from "./extract.ts";
import { openLearningGate } from "../testing/open-learning-gate.ts";
import { clearPinQuarantineForTests, PIN_QUARANTINE_MS, resolveLearningConnection, setLearningClockForTests } from "./extractor-connections.ts";
import { extractionOutcomes, FLUX_PINNED_LEARNING_MODEL } from "./extraction-outcomes.ts";
import { claimMemoryJob, publishMemoryWork, resetMemoryClaimCursor } from "./jobs.ts";
import { readMemoryLearning, updateMemoryLearning } from "./learning-policy.ts";
import { reconcileMemoryRoster, type MemoryRoster } from "./policy.ts";
import { readReflectState, resetPipPendingScans, runPipReflect, type ReflectBot, type ReflectDeps } from "./pip-reflect.ts";
import { createResolveRoute } from "./pip-reflect-host.ts";
import { setMemoryMode } from "./repository.ts";
import { storeAnchorMessage } from "./testing/anchor-message.ts";
import { captureStoredMessage } from "./testing/captured-message.ts";

const PAID_CATALOG = ["flux-auto", "flux-fast", "flux-standard", "flux-pinned-gpt-5-nano"];
const FREE_CATALOG = ["flux-auto", "flux-fast"];
const PIN = FLUX_PINNED_LEARNING_MODEL;
const TEXT = "I prefer green tea in the morning.";
const HOUR = 3_600_000;

type Sent = { model: string; max_tokens: number; reasoning_effort?: unknown };
let sent: Sent[] = [];
let answer: (body: Sent) => Response = () => reply("[]");
const reply = (content: string | null, finish = "stop") => new Response(JSON.stringify({ choices: [{ finish_reason: finish, message: { role: "assistant", content } }], usage: { prompt_tokens: 50, completion_tokens: 8 } }));
let now = Date.now();
beforeEach(() => {
  sent = []; now = Date.now();
  extractionOutcomes.clear(); clearPinQuarantineForTests(); setLearningClockForTests(() => now); resetFluxKeyModelsForTests();
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: { body?: string }) => {
    if (!init?.body) return new Response('{"data":[]}', { headers: { "content-type": "application/json" } });
    const body = JSON.parse(init.body) as Sent;
    sent.push(body);
    return answer(body);
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => { extractionOutcomes.clear(); setLearningClockForTests(null); setMemoryCaptureRoster(null); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function learningSetup(catalog: readonly string[], text = TEXT) {
  setFluxKeyCatalog(() => catalog);
  reconcileMemoryRoster({ bots: [{ id: "bot", threadId: "thread" }], groups: [] } as unknown as MemoryRoster); setMemoryMode("capture"); resetMemoryClaimCursor();
  const db = database(); updateMemoryLearning(db, { callsPerMinute: 60 }, readMemoryLearning(db).revision);
  storeAnchorMessage(db, "thread", "m-src", text);
  captureSource(db, { id: "src", threadId: "thread", messageId: "m-src", origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text });
  const work = claimMemoryJob("w")!; publishMemoryWork(work, "w", captureWork(work));
  return work.id;
}
// The owner's default: nothing chosen for memory, a Flux key present (resolveLearningConnection picks @murage/flux-fast, source "default").
const defaultLearning = (selected: string | null = null) => resolveLearningConnection({ selected, instances: [], readKey: () => "rig-key", defaultOn: true }).extractor!;
const learned = () => sent.filter(body => body.max_tokens > 64).map(body => body.model);
// a refused pin never pauses the connection the owner uses (the fallback that is not sent is no refusal of it)
const connectionPaused = () => resolveLearningConnection({ selected: null, instances: [], readKey: () => "rig-key", defaultOn: true }).extractor === null;
const setDue = () => database().prepare("UPDATE memory_scope_bindings SET intent=json_patch(intent,?) WHERE subject_id='consolidation-skip-due'").run(JSON.stringify({ dueAt: Date.now() - 1 }));

/** A restart: the database is reopened from disk, and everything held in memory (the pin's six-hour rest, the outcome tallies, the claim
 *  cursor) is gone. */
function restart() { closeDatabase(); clearPinQuarantineForTests(); extractionOutcomes.clear(); resetMemoryClaimCursor(); }
/** The automatic retry steps (consolidate.ts SKIP_RETRY_MS), as offsets from the first attempt; each later 30-day step is the same as the last. */
const STEPS = [HOUR, 6 * HOUR, 24 * HOUR, 7 * 24 * HOUR, 30 * 24 * HOUR];
/** One slice over its whole life: up to three attempts now, the automatic retries with the clock moved to each step (and one restart, after
 *  `restartAfter` of them), then an owner's Retry press with its three attempts. Every attempt goes through the ordinary claim. */
async function lifetime(job: string, options: { selected?: string | null; restartAfter?: number; restartFirst?: boolean } = {}) {
  const t0 = now, run = () => consolidateMemorySource(job, defaultLearning(options.selected ?? null), new AbortController().signal);
  for (let n = 0; n < 3; n++) { await run(); if (n === 0 && options.restartFirst) restart(); }
  for (let step = 0; step < STEPS.length; step++) {
    if (step === (options.restartAfter ?? 2)) restart();
    now = t0 + STEPS[step]!;
    setDue(); promoteDueSkippedSlices();
    await run();
  }
  retrySkippedSlice(database(), "src", 0);
  for (let n = 0; n < 3; n++) await run();
}

// Before (f1b12c2ffd): the default paid connection asks the pin, flux-fast, then the pin again once its rest is over, at the same cap; after a
// restart that comes back the pin is asked again at once. After: at most one paid call per model and cap for the slice, whatever the clock,
// a restart or the owner's Retry: two on the default paid Flux connection (the pin, then flux-fast), one on a connection with one model.
it.each([
  { row: "a key without the pin (free plan): flux-fast only", catalog: FREE_CATALOG, cut: () => reply(null, "length"), calls: ["flux-fast"] },
  { row: "a paid key, the pin cut off with part of an answer (the pin stays open)", catalog: PAID_CATALOG, cut: () => reply('[{"text":"The owner', "length"), calls: [PIN] },
  { row: "a paid key, the pin cut off with nothing visible (it rests, flux-fast is asked once), never the pin again", catalog: PAID_CATALOG, cut: () => reply(null, "length"), calls: [PIN, "flux-fast"] },
  { row: "the same, restarted after the +1 h run (the pin still resting)", catalog: PAID_CATALOG, cut: () => reply(null, "length"), calls: [PIN, "flux-fast"], restartAfter: 1 },
  { row: "the same, restarted right after the pin's cut-off (its rest is forgotten, its mark is not)", catalog: PAID_CATALOG, cut: () => reply(null, "length"), calls: [PIN], restartFirst: true },
])("$row: a cut-off slice costs at most one paid call per model and cap over its whole life", async ({ catalog, cut, calls, restartAfter, restartFirst }) => {
  answer = body => body.max_tokens > 64 ? cut() : reply('{"supported":true}');
  const job = learningSetup(catalog);
  await lifetime(job, { restartAfter, restartFirst });
  expect(learned()).toEqual(calls);
  // the slice is still offered for retry and still remembered as skipped: nothing about it was lost, only the paid repeats
  const intent = JSON.parse(String(database().prepare("SELECT intent FROM memory_scope_bindings WHERE subject_id IN ('consolidation','consolidation-pending')").get()!.intent));
  expect(intent.skipped).toEqual([expect.objectContaining({ cursor: 0, cutOff: expect.arrayContaining([expect.objectContaining({ limit: 2000 })]) })]);
  expect(JSON.stringify(intent)).not.toContain(PIN); expect(JSON.stringify(intent)).not.toContain("flux-fast");
  // item 3: the owner still sees, in today's words, that this part was not learned, with the Try again press on it
  const events = database().prepare("SELECT detail FROM memory_learning_events WHERE kind='run-completed'").all().map(row => JSON.parse(String(row.detail)));
  expect(events).toContainEqual(expect.objectContaining({ outcome: "slice-skipped", message: SLICE_SKIPPED_MESSAGE, cursor: 0, retry: { action: "retry-skipped", sourceId: "src", cursor: 0 } }));
});

// A catalog that lists the pin for a key the gateway refuses it to (403): each call falls back to flux-fast inside the same call (extractor-connections.ts
// pinnedCall). The cut-off is flux-fast's, so the mark is too, and once flux-fast is marked a refused pin's fallback is not sent (ASTRA r24 High).
it("a refused pin whose flux-fast fallback is cut off: flux-fast is paid once over the slice's whole life (clock moved, restart, owner Retry)", async () => {
  answer = body => body.max_tokens <= 64 ? reply('{"supported":true}') : body.model === PIN
    ? new Response(JSON.stringify({ error: { message: "model not allowed", code: "key_model_access_denied" } }), { status: 403 }) : reply(null, "length");
  const job = learningSetup(PAID_CATALOG);
  await lifetime(job);
  // the refused pin requests are answered 403 and carry no reply; only the flux-fast ones are paid
  expect(learned().filter(model => model !== PIN)).toEqual(["flux-fast"]);
  expect(connectionPaused()).toBe(false);
});

// The owner's Retry runs the slice from the retry queue: a cut-off there waits with the queued entry the same way (consolidate.ts withCutOff).
it("a slice the owner retries is cut off on the pin, waits, and is not asked on the pin again (owner Retry, clock moved, restart)", async () => {
  let n = 0;
  answer = body => body.max_tokens > 64 ? (n++ < 3 ? reply("not json") : reply(null, "length")) : reply('{"supported":true}');
  const job = learningSetup(PAID_CATALOG);
  const t0 = now, run = () => consolidateMemorySource(job, defaultLearning(), new AbortController().signal);
  for (let i = 0; i < 3; i++) await run(); // three unusable replies: skipped, with no cut-off mark
  now = t0 + 7 * HOUR; // the pin's rest is over
  retrySkippedSlice(database(), "src", 0);
  for (let i = 0; i < 3; i++) await run();
  for (let step = 0; step < STEPS.length; step++) {
    if (step === 2) restart();
    now = t0 + 7 * HOUR + STEPS[step]!;
    setDue(); promoteDueSkippedSlices();
    await run();
  }
  retrySkippedSlice(database(), "src", 0);
  for (let i = 0; i < 3; i++) await run();
  expect(learned()).toEqual([PIN, "flux-fast", "flux-fast", PIN, "flux-fast"]);
});

// Guard: the main slice's marks leave with it when the cursor moves (consolidate.ts afterSlice), so the next slice of the same source is asked.
it("a source of two slices: the first is cut off on the pin, waits, and is skipped; the second is still asked on the pin and learned", async () => {
  let n = 0;
  answer = body => body.max_tokens > 64 ? (n++ < 2 ? reply(null, "length") : reply("[]")) : reply('{"supported":true}');
  const job = learningSetup(PAID_CATALOG, (TEXT + " ").repeat(600));
  await consolidateMemorySource(job, defaultLearning(), new AbortController().signal); // the pin, cut off: the slice waits with its mark
  await consolidateMemorySource(job, defaultLearning(), new AbortController().signal); // flux-fast, cut off: the slice is skipped
  now += 7 * HOUR; // the pin's rest is over
  expect(await consolidateMemorySource(job, defaultLearning(), new AbortController().signal)).toMatchObject({ status: "complete" });
  expect(learned()).toEqual([PIN, "flux-fast", PIN]);
});

it("a slice cut off on flux-fast is tried once more when the owner picks another memory model, and that call is answered", async () => {
  answer = body => body.max_tokens > 64 ? (body.model === "flux-fast" ? reply(null, "length") : reply("[]")) : reply('{"supported":true}');
  const job = learningSetup(FREE_CATALOG);
  for (let n = 0; n < 3; n++) await consolidateMemorySource(job, defaultLearning(), new AbortController().signal);
  retrySkippedSlice(database(), "src", 0);
  expect(await consolidateMemorySource(job, defaultLearning("@murage/flux-standard"), new AbortController().signal)).toMatchObject({ status: "complete" });
  expect(learned()).toEqual(["flux-fast", "flux-standard"]);
});

it("a reply that is not cut off keeps today's three attempts (only a cut-off is not asked again)", async () => {
  answer = body => body.max_tokens > 64 ? reply("not json") : reply('{"supported":true}');
  const job = learningSetup(FREE_CATALOG);
  for (let n = 0; n < 3; n++) await consolidateMemorySource(job, defaultLearning(), new AbortController().signal);
  expect(learned()).toEqual(["flux-fast", "flux-fast", "flux-fast"]);
});

// PIP Continuity on a Flux bot runs on the bot's own chat model (pip-reflect.ts attemptFamily -> pip-reflect-host.ts textOnlyTurn ->
// http-text-only.ts): a bot on another tier keeps it, and nothing sends reasoning_effort (item 4).
const EMPTY = JSON.stringify({ proposals: [], stance: [], episode: null });
const T0 = 1_760_000_000_000, MIN = 60_000;
it.each([
  // The bot's own text-only turn (http-text-only.ts) is not pinned by this lane: flux-fast bots are OPEN (lane last.txt). Guard row only.
  { row: "a bot on flux-standard keeps it", catalog: PAID_CATALOG, model: "flux-standard", expected: "flux-standard" },
  { row: "shared wait preserves the pending reflection", catalog: PAID_CATALOG, model: "flux-standard", expected: "flux-standard", outage: true },
])("PIP continuity on a Flux bot ($row)", async ({ catalog, model, expected, outage }) => {
  setFluxKeyCatalog(() => catalog);
  const roster = { bots: [{ id: "moss", threadId: "private" }], groups: [] as never[] };
  reconcileMemoryRoster(roster as never); setMemoryMode("active"); setMemoryCaptureRoster(() => roster as never); resetPipPendingScans();
  // the measured flux-fast arm: its reasoning spends the whole cap, so the reply is cut off with nothing visible; the pin answers
  answer = body => body.model === "flux-fast" ? reply("", "length") : reply(EMPTY);
  ["Alpha note.", "Bravo note.", "Charlie note."].forEach((text, i) => {
    captureStoredMessage(database(), "private", { id: `o${i}`, at: T0 + i * MIN, role: "user", kind: "text", text, origin: "desktop" } as never);
    captureStoredMessage(database(), "private", { id: `b${i}`, at: T0 + i * MIN + 1000, role: "bot", kind: "text", text: "Sure.", turnTerminal: true, from: { botId: "moss" } } as never);
    database().exec("UPDATE memory_jobs SET status='complete',cursor=100");
  });
  const instance = await OpenAICompatDriver.create({ instanceId: "c-flux", displayName: "compat", enabled: true, environment: {}, config: OpenAICompatDriver.decodeConfig({ url: "https://api.fluxrouter.ai/v1", key: "rig-key", model }) });
  try {
    const bot: ReflectBot = { id: "moss", name: "Moss", threadIds: ["private"], continuity: true, options: { reflect: true } };
    const resolveRoute = createResolveRoute({ modelSelectionOf: () => ({ instanceId: "c-flux", model }), turnRouting: () => ({ instance, providerRoute: undefined }), connectionRevision: () => null, binaryPath: () => undefined });
    const deps: ReflectDeps = { now: () => T0 + 60 * MIN, bootEpoch: { pid: 1, startedAt: 1 }, tmpBase: join(DATA_DIR, "pip-tmp"), bots: () => [bot], memoryMode: () => "active", resolveRoute };
    if (outage) {
      vi.spyOn(Date, "now").mockImplementation(() => now);
      answer = () => new Response("", { status: 502 });
      for (let i = 0; i < 3; i++) await extractCandidates(TEXT, defaultLearning(), new AbortController().signal, undefined, undefined, { fence: openLearningGate() });
      expect(sent).toHaveLength(3);
      sent = [];
      answer = () => reply(EMPTY);
      await runPipReflect(deps, undefined, new AbortController().signal);
      expect(sent).toEqual([]);
      now += 5 * MIN;
    }
    await runPipReflect(deps, undefined, new AbortController().signal);
    expect(sent.map(body => body.model)).toEqual([expected]);
    // item 4: the gateway ignores reasoning_effort, so it is never sent
    expect(sent.every(body => !("reasoning_effort" in body))).toBe(true);
    expect(readReflectState(database(), "moss").threads.private?.lastAppliedAt).toBe(T0 + 60 * MIN);
  } finally { await instance.dispose(); }
});

it("the default learning path (nothing chosen for memory, a Flux key) sends extraction and support checks to the pin, without reasoning_effort", async () => {
  answer = body => body.max_tokens > 64 ? reply(JSON.stringify([{ text: "The owner prefers green tea in the morning.", quote: "prefer green tea in the morning", claimType: "owner-statement" }])) : reply('{"supported":true}');
  const job = learningSetup(PAID_CATALOG);
  const connection = resolveLearningConnection({ selected: null, instances: [], readKey: () => "rig-key", defaultOn: true });
  expect(connection).toMatchObject({ source: "default", instanceId: "@murage/flux-fast" });
  expect(await consolidateMemorySource(job, connection.extractor!, new AbortController().signal)).toMatchObject({ status: "complete" });
  expect(sent.map(body => body.model)).toEqual([PIN, PIN]);
  expect(sent.every(body => !("reasoning_effort" in body))).toBe(true);
});

// Item 1 on the learning connection's own inference calls (procedure-evaluator.ts and evolution-runtime.ts enter through this lease):
// the default connection asks for the pin for evaluation and reflection too; a key without the pin stays on flux-fast, never a dearer tier.
it.each([
  { row: "a paid key", catalog: PAID_CATALOG, expected: [PIN, PIN] },
  { row: "a key without the pin", catalog: FREE_CATALOG, expected: ["flux-fast", "flux-fast"] },
])("the default learning connection's evaluation and reflection calls ($row)", async ({ catalog, expected }) => {
  answer = () => reply("[]");
  learningSetup(catalog);
  const extractor = defaultLearning();
  const leased = await withMemoryInferenceLease(async lease => {
    for (const purpose of ["evaluation", "reflection"] as const)
      expect(await lease.request(extractor, "text", 100, new AbortController().signal, [{ role: "user", content: "judge" }], purpose, undefined, openLearningGate(purpose))).toMatchObject({ status: "complete" });
  });
  expect(leased.status).toBe("complete");
  expect(sent.map(body => body.model)).toEqual(expected);
});

it("PIN_QUARANTINE_MS ends between the +1 h and +24 h steps (the lifetime rows ask the pin back after its rest)", () => {
  expect(PIN_QUARANTINE_MS).toBeGreaterThan(HOUR); expect(PIN_QUARANTINE_MS).toBeLessThanOrEqual(6 * HOUR);
});
