// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Memory learning when no good reply comes back: a network failure costs a slice nothing and waits its turn, a skipped slice comes back by itself
// on a schedule behind every gate an owner's source has, and the pinned model falls back so that a pin that is dead in the field is today's path.
import { existsSync, mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { captureSource } from "./capture.ts";
import { captureWork } from "./chunks.ts";
import { openLearningGate } from "../testing/open-learning-gate.ts";
import { consolidateMemorySource, pendingMemoryConsolidationJobs, promoteDueSkippedSlices, retrySkippedSlice } from "./consolidate.ts";
import { extractCandidates, groundMemoryClaim, isNetworkFailure, type TextOnlyExtractor } from "./extract.ts";
import { clearPinQuarantineForTests, PIN_QUARANTINE_MS, resolveLearningConnection, resolveMemoryExtractor, setLearningClockForTests } from "./extractor-connections.ts";
import { extractionOutcomes, FLUX_PINNED_LEARNING_MODEL } from "./extraction-outcomes.ts";
import { resetFluxKeyModelsForTests, setFluxKeyCatalog } from "../flux-key-models.ts";
import { claimMemoryJob, publishMemoryWork, resetMemoryClaimCursor } from "./jobs.ts";
import { readMemoryLearning, updateMemoryLearning } from "./learning-policy.ts";
import { reconcileMemoryRoster, type MemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { storeAnchorMessage } from "./testing/anchor-message.ts";

const roster = { bots: [{ id: "bot", threadId: "thread" }], groups: [] } as unknown as MemoryRoster;
// What a key's own Flux catalog lists. A paid key lists the pinned learning model; a never-paid key lists flux-fast and flux-auto only.
const PAID_CATALOG = ["flux-auto", "flux-fast", "flux-standard", "flux-reasoning", "flux-pinned-gpt-5-nano"];
const FREE_CATALOG = ["flux-auto", "flux-fast"];
beforeEach(() => {
  extractionOutcomes.clear(); clearPinQuarantineForTests(); setLearningClockForTests(null);
  resetFluxKeyModelsForTests(); setFluxKeyCatalog(() => PAID_CATALOG);
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster); setMemoryMode("capture"); resetMemoryClaimCursor();
  const db = database(); updateMemoryLearning(db, { callsPerMinute: 60 }, readMemoryLearning(db).revision);
});
afterEach(() => { extractionOutcomes.clear(); setLearningClockForTests(null); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const TEXT = "I prefer green tea in the morning.";
const LENGTH = Buffer.byteLength(TEXT);
function captured(id = "src", text = TEXT) {
  storeAnchorMessage(database(), "thread", `m-${id}`, text);
  captureSource(database(), { id, threadId: "thread", messageId: `m-${id}`, origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text });
  const work = claimMemoryJob("w")!; publishMemoryWork(work, "w", captureWork(work));
  return work.id;
}
const signal = () => new AbortController().signal;
const fenced = () => ({ fence: openLearningGate() }) as never;
const intent = () => JSON.parse(String(database().prepare("SELECT intent FROM memory_scope_bindings WHERE subject_id IN ('consolidation','consolidation-pending')").get()!.intent));
const dueRows = () => database().prepare("SELECT id,intent FROM memory_scope_bindings WHERE subject_id='consolidation-skip-due'").all().map(row => ({ id: String(row.id), ...JSON.parse(String(row.intent)) })) as Array<{ id: string; cursor: number; dueAt: number; run: number; auto: boolean; bindingId: string }>;
const setDue = (patch: Record<string, unknown>) => database().prepare("UPDATE memory_scope_bindings SET intent=json_patch(intent,?) WHERE subject_id='consolidation-skip-due'").run(JSON.stringify(patch));
const setIntent = (patch: Record<string, unknown>) => database().prepare("UPDATE memory_scope_bindings SET intent=json_patch(intent,?) WHERE subject_id IN ('consolidation','consolidation-pending')").run(JSON.stringify(patch));
const events = () => database().prepare("SELECT 1 FROM memory_learning_events WHERE json_extract(detail,'$.outcome')='slice-skipped'").all().length;
const failing = () => { const fn = vi.fn(async () => { throw new Error("provider down"); }); return fn as unknown as TextOnlyExtractor & typeof fn; };
const refused = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect"), { code }) });
const unreachable = () => { const fn = vi.fn(async () => { throw refused("ENOTFOUND"); }); return fn as unknown as TextOnlyExtractor & typeof fn; };
async function skip(job: string) { const extractor = failing(); for (let n = 0; n < 3; n++) await consolidateMemorySource(job, extractor, signal()); return extractor; }
const HOUR = 3_600_000;

it("reads a connect failure anywhere in the error, and never an HTTP status or a reset after sending", () => {
  expect(isNetworkFailure(refused("ETIMEDOUT"))).toBe(true);
  expect(isNetworkFailure(new TypeError("fetch failed", { cause: new AggregateError([Object.assign(new Error("a"), { code: "ECONNREFUSED" })]) }))).toBe(true);
  expect(isNetworkFailure(Object.assign(new Error("x"), { status: 503, cause: { code: "ENOTFOUND" } }))).toBe(false);
  expect(isNetworkFailure(refused("ECONNRESET"))).toBe(false);
  expect(isNetworkFailure(new Error("provider down"))).toBe(false);
});

it("a run of network failures waits behind a growing backoff that an owner's retry does not pass, and a good reply clears it", async () => {
  const net = unreachable();
  expect(await extractCandidates(TEXT, net, signal(), undefined, undefined, { ownerRetry: true })).toMatchObject({ reason: "extractor-unreachable", noReply: true });
  const held = await extractCandidates(TEXT, net, signal(), undefined, undefined, { ownerRetry: true });
  expect(held).toMatchObject({ reason: "extractor-unreachable" });
  expect(held).not.toHaveProperty("noReply");
  expect(net).toHaveBeenCalledTimes(1);
  const outcomes = extractionOutcomes.forExtractor(net), first = outcomes.networkRetryAt - Date.now();
  expect(first).toBeGreaterThan(50_000); expect(first).toBeLessThanOrEqual(60_000);
  for (let n = 0; n < 8; n++) extractionOutcomes.networkFailed(outcomes);
  expect(outcomes.networkRetryAt - Date.now()).toBeLessThanOrEqual(15 * 60_000);
  extractionOutcomes.completed(outcomes);
  expect(outcomes.networkRetryAt).toBe(0);
});

it("a network failure does not count as an unusable reply in health", async () => {
  const settled = vi.spyOn(extractionOutcomes, "settled"), net = unreachable();
  await extractCandidates(TEXT, net, signal());
  expect(settled).toHaveBeenCalledWith(expect.anything(), "cancelled", undefined);
});

it("a failed support call during an outage does not keep calling, and says why in the log", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const extractor = (async () => "[]") as unknown as TextOnlyExtractor;
  extractor.ground = vi.fn(async () => { throw refused("EAI_AGAIN"); });
  const input = { text: "claim", quote: "q", claimType: "owner-statement", speaker: "owner", outcome: "recorded" };
  expect(await groundMemoryClaim(input, extractor, signal())).toEqual({ supported: false, reason: "grounding-incomplete" });
  expect(await groundMemoryClaim(input, extractor, signal())).toEqual({ supported: false, reason: "grounding-busy-or-cancelled" });
  expect(extractor.ground).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls.flat().join("\n")).toContain("[memory] support check unfinished: reason=network");
});

it("the first skip schedules the slice, logs a line with no ids or text, and raises one event", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await skip(captured());
  const [due] = dueRows();
  expect(due).toMatchObject({ cursor: 0, run: 0, auto: false });
  expect(due!.dueAt - Date.now()).toBeGreaterThan(0.9 * HOUR);
  expect(JSON.stringify(due)).not.toContain("tea");
  const line = warn.mock.calls.flat().find(item => String(item).startsWith("[memory] slice skipped:"));
  expect(line).toMatch(new RegExp(`^\\[memory\\] slice skipped: reason=transport-error attempts=3 bytes=${LENGTH} run=0 next=\\d{4}-.*Z$`));
  expect(events()).toBe(1);
  expect(intent()).toMatchObject({ status: "complete", skipped: [{ cursor: 0 }] });
  expect(database().prepare("SELECT reason FROM (SELECT json_extract(intent,'$.skipped[0].reason') AS reason FROM memory_scope_bindings WHERE subject_id='consolidation')").get()!.reason).toBe("extraction-attempts");
});

it("a due slice comes back through the ordinary claim with one attempt, and a second skip stays quiet and moves on the schedule", async () => {
  const job = captured(); await skip(job);
  expect(promoteDueSkippedSlices()).toBe(0);
  setDue({ dueAt: Date.now() - 1 });
  expect(promoteDueSkippedSlices()).toBe(1);
  expect(intent()).toMatchObject({ status: "deferred", reason: "retry-skipped", extractionAttempts: 2, sliceCalls: 0, retries: [{ cursor: 0, length: LENGTH }] });
  expect(intent().skipped).toEqual([]);
  const [promoted] = dueRows();
  expect(promoted).toMatchObject({ run: 1, auto: true });
  expect(promoted!.dueAt - Date.now()).toBeGreaterThan(5.9 * HOUR);
  expect(pendingMemoryConsolidationJobs()).toContain(job);
  const extractor = failing();
  expect(await consolidateMemorySource(job, extractor, signal())).toMatchObject({ reason: "slice-skipped" });
  expect(extractor).toHaveBeenCalledTimes(1);
  expect(events()).toBe(1);
  expect(dueRows()[0]).toMatchObject({ run: 1, auto: false });
});

it("a due slice that succeeds is done: its row goes, and an owner press answers done", async () => {
  const job = captured(); await skip(job);
  setDue({ dueAt: Date.now() - 1 }); promoteDueSkippedSlices();
  const fine = vi.fn(async () => "[]") as unknown as TextOnlyExtractor;
  expect(await consolidateMemorySource(job, fine, signal())).toMatchObject({ status: "complete" });
  expect(dueRows()).toEqual([]);
  expect(intent()).toMatchObject({ retried: [0], skipped: [] });
});

it("an automatic run honours reply backoff, which an owner's first retry may pass", async () => {
  const job = captured(); await skip(job);
  setDue({ dueAt: Date.now() - 1 }); promoteDueSkippedSlices();
  const extractor = failing();
  extractionOutcomes.forExtractor(extractor).retryAt = Date.now() + 60_000;
  expect(await consolidateMemorySource(job, extractor, signal())).toMatchObject({ reason: "extractor-backoff" });
  expect(extractor).not.toHaveBeenCalled();
});

it("a network failure on an automatic run costs it nothing", async () => {
  const job = captured(); await skip(job);
  setDue({ dueAt: Date.now() - 1 }); promoteDueSkippedSlices();
  expect(await consolidateMemorySource(job, unreachable(), signal())).toMatchObject({ status: "deferred", reason: "extractor-unreachable" });
  expect(intent()).toMatchObject({ extractionAttempts: 2, sliceCalls: 0, retries: [{ cursor: 0 }] });
});

it.each([
  ["waiting for next month's ceiling", { status: "deferred", reason: "spend-ceiling", retryAfter: Date.now() + 86_400_000 }],
  ["withheld with no retry", { status: "deferred", reason: "reply-withheld", retryAfter: null }],
  ["claimed", { status: "running", generation: "g", expiresAt: Date.now() + 60_000 }],
])("a source %s holds the retry back, using no run", async (_name, patch) => {
  await skip(captured());
  setIntent(patch); setDue({ dueAt: Date.now() - 1 });
  expect(promoteDueSkippedSlices()).toBe(0);
  expect(intent().retries ?? []).toEqual([]);
  const [row] = dueRows();
  expect(row).toMatchObject({ run: 0, auto: false });
  expect(row!.dueAt - Date.now()).toBeGreaterThan(0.9 * HOUR);
});

it("a slice still queued keeps its row, and one an owner already finished, or a forgotten source, loses it", async () => {
  const job = captured(); await skip(job);
  retrySkippedSlice(database(), "src", 0);
  setDue({ dueAt: Date.now() - 1 });
  expect(promoteDueSkippedSlices()).toBe(0);
  expect(dueRows()).toHaveLength(1);
  await consolidateMemorySource(job, (async () => "[]") as unknown as TextOnlyExtractor, signal());
  expect(dueRows()).toEqual([]);
  await skip(captured("src2"));
  setDue({ dueAt: Date.now() - 1 });
  database().prepare("UPDATE memory_sources SET state='deleted' WHERE id='src2'").run();
  expect(promoteDueSkippedSlices()).toBe(0);
  expect(dueRows()).toEqual([]);
});

it("slices skipped before this build are found page by page past the bound, and each only once", async () => {
  await skip(captured());
  const db = database(), scope = String(db.prepare("SELECT scope_id FROM memory_sources WHERE id='src'").get()!.scope_id);
  for (const row of dueRows()) db.prepare("DELETE FROM memory_scope_bindings WHERE id=?").run(row.id);
  // more rows than one page, sorting on both sides of the real one
  for (let n = 0; n < 300; n++) db.prepare("INSERT INTO memory_scope_bindings VALUES(?,?,'system','observability',0,'granted','{}')").run(`${n % 2 ? "a" : "z"}-filler-${n}`, scope);
  const pages = () => JSON.parse(String(database().prepare("SELECT intent FROM memory_scope_bindings WHERE id='skip-due-backfill'").get()?.intent ?? "{}"));
  for (let pass = 0; pass < 6 && !pages().done; pass++) { promoteDueSkippedSlices(0, 0); closeDatabase(); }
  expect(pages()).toMatchObject({ done: true });
  expect(dueRows()).toHaveLength(1);
  expect(dueRows()[0]).toMatchObject({ cursor: 0, run: 0 });
  promoteDueSkippedSlices(0, 0);
  expect(dueRows()).toHaveLength(1);
});

// The pin, on the wire
const body = (content: unknown, finish = "stop") => new Response(JSON.stringify({ choices: [{ finish_reason: finish, message: { content } }], usage: { prompt_tokens: 5, completion_tokens: 5 } }));
const fluxWire = (reply: (model: string) => Response | Promise<Response>) => {
  const models: string[] = [], request = vi.fn(async (_url: unknown, init: { body: string }) => { const sent = JSON.parse(init.body); models.push(sent.model); expect(sent).not.toHaveProperty("stop"); expect(sent).not.toHaveProperty("reasoning"); expect(sent).not.toHaveProperty("reasoning_effort"); return reply(sent.model); });
  vi.stubGlobal("fetch", request);
  return { models, request };
};
const refusal = (status: number) => new Response(JSON.stringify({ error: { message: "model not allowed", code: "key_model_access_denied" } }), { status });
const connection = (key = "paid") => resolveLearningConnection({ selected: "@murage/flux-fast", instances: [], readKey: () => key, defaultOn: true });

it("extraction and support checks ask for the pinned alias, and each call logs its arm", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const wire = fluxWire(() => body("[]")), { extractor } = connection();
  expect(extractor!.learningModel!()).toBe(FLUX_PINNED_LEARNING_MODEL);
  await extractor!("text", 100, signal(), fenced());
  await extractor!.ground!({ text: "a", quote: "b", claimType: "fact", speaker: "owner", outcome: "x" }, 64, signal(), openLearningGate("grounding"));
  expect(wire.models).toEqual(["flux-pinned-gpt-5-nano", "flux-pinned-gpt-5-nano"]);
  const lines = info.mock.calls.flat().join("\n");
  expect(lines).toContain("[memory] learning call: purpose=extraction arm=pinned");
  expect(lines).toContain("[memory] learning call: purpose=grounding arm=pinned");
});

it.each([403, 400, 404])("a %i on the pin, refused before routing: flux-fast answers in the same call, the choice is remembered per key, and learning is not paused", async status => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {}), info = vi.spyOn(console, "info").mockImplementation(() => {});
  const wire = fluxWire(model => model === "flux-fast" ? body("[]") : refusal(status));
  const { extractor } = connection();
  expect(await extractor!("text", 100, signal(), fenced())).toBe("[]");
  expect(await extractor!("text", 100, signal(), fenced())).toBe("[]");
  expect(wire.models).toEqual(["flux-pinned-gpt-5-nano", "flux-fast", "flux-fast"]);
  expect(warn.mock.calls.flat().filter(line => String(line).includes("learning model refused"))).toEqual([`[memory] learning model refused: status=${status} fallback=flux-fast for=6h`]);
  expect(info.mock.calls.flat().join("\n")).toContain("arm=fast");
  expect(extractor!.learningModel!()).toBe("flux-fast");
  expect(connection().extractor).not.toBeNull();
  // another key still tries the pin
  wire.models.length = 0;
  await connection("other").extractor!("text", 100, signal(), fenced());
  expect(wire.models[0]).toBe("flux-pinned-gpt-5-nano");
});

// FLUX-FREE-MODEL 1.0.18. A Masterclass customer's never-paid key asked Flux for flux-pinned-gpt-5-nano on its first learning call and got
// this 403 (recorded from Flux, the Flux router's model access refusal handler). A free key may call flux-fast and flux-auto only.
const RECORDED_403 = () => new Response(JSON.stringify({ error: { message: "key not allowed to access model. This key can only access models=['flux-auto', 'flux-fast']. Tried to access flux-pinned-gpt-5-nano", type: "auth_error", param: "model", code: "403" } }), { status: 403 });
const RECORDED_403_SHAPED = () => new Response(JSON.stringify({ error: { message: "flux-pinned-gpt-5-nano is not on the Flux free plan. Upgrade at https://fluxrouter.ai/home/billing to unlock it. Your key can use: flux-auto, flux-fast.", type: "auth_error", param: "model", code: "403" } }), { status: 403 });

it.each([["a free-plan catalog", FREE_CATALOG], ["no catalog yet", null]] as const)("a key with %s never asks for a flux-pinned-* id: extraction and support checks run on flux-fast", async (_name, catalog) => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  setFluxKeyCatalog(() => catalog);
  const wire = fluxWire(model => model.startsWith("flux-pinned-") ? RECORDED_403() : body("[]")), { extractor } = connection("never-paid");
  expect(extractor!.learningModel!()).toBe("flux-fast");
  await extractor!("text", 100, signal(), fenced());
  await extractor!.ground!({ text: "a", quote: "b", claimType: "fact", speaker: "owner", outcome: "x" }, 64, signal(), openLearningGate("grounding"));
  expect(wire.models).toEqual(["flux-fast", "flux-fast"]);
  expect(wire.models.some(model => model.startsWith("flux-pinned-"))).toBe(false);
});

it("only the key's own catalog counts: a paid key keeps the pin while a free key beside it never sends it", async () => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  setFluxKeyCatalog(key => key === "paid" ? PAID_CATALOG : FREE_CATALOG);
  const wire = fluxWire(() => body("[]"));
  await connection("paid").extractor!("text", 100, signal(), fenced());
  await connection("never-paid").extractor!("text", 100, signal(), fenced());
  expect(wire.models).toEqual(["flux-pinned-gpt-5-nano", "flux-fast"]);
});

it.each([["LiteLLM's refusal", RECORDED_403], ["Flux's free-plan sentence", RECORDED_403_SHAPED]] as const)("after Flux's recorded 403 (%s) the same call is sent again exactly once, on a free-plan model, and the pin is not asked again", async (_name, refused) => {
  vi.spyOn(console, "info").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {});
  const wire = fluxWire(model => model.startsWith("flux-pinned-") ? refused() : body("[]")), { extractor } = connection();
  expect(await extractor!("text", 100, signal(), fenced())).toBe("[]");
  expect(wire.models).toEqual(["flux-pinned-gpt-5-nano", "flux-fast"]);
  expect(["flux-fast", "flux-auto"]).toContain(wire.models[1]);
  await extractor!("text", 100, signal(), fenced());
  expect(wire.models).toEqual(["flux-pinned-gpt-5-nano", "flux-fast", "flux-fast"]);
});

it.each([
  ["extraction", "not json at all", async (extractor: TextOnlyExtractor) => extractCandidates("text", extractor, signal(), undefined, undefined, { fence: openLearningGate() })],
  ["a support check", "not json at all", async (extractor: TextOnlyExtractor) => groundMemoryClaim({ text: "a", quote: "b", claimType: "fact", speaker: "owner", outcome: "x" }, extractor, signal(), undefined, openLearningGate("grounding"))],
])("a pin reply to %s that arrives and will not parse counts as today, and the next call goes to flux-fast", async (_name, reply, call) => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const wire = fluxWire(() => body(reply)), { extractor } = connection();
  await call(extractor!);
  expect(wire.models).toEqual(["flux-pinned-gpt-5-nano"]);
  expect(warn.mock.calls.flat().filter(line => String(line).includes("learning model refused"))).toEqual(["[memory] learning model refused: status=reply fallback=flux-fast for=6h"]);
  expect(extractor!.learningModel!()).toBe("flux-fast");
});

it("a caller's cancel says nothing about the pin", async () => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  fluxWire(() => body("[]"));
  const { extractor } = connection(), stop = new AbortController();
  await extractor!("text", 100, signal(), fenced());
  stop.abort();
  extractor!.pinReplyUnusable!(new Error("cancelled after the reply"), stop.signal);
  expect(extractor!.learningModel!()).toBe(FLUX_PINNED_LEARNING_MODEL);
});

it("the refusal is forgotten after a while, so a key that gains the pin gets it", async () => {
  let now = 1_000_000; setLearningClockForTests(() => now);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const wire = fluxWire(model => model === "flux-fast" ? body("[]") : refusal(403));
  const { extractor } = connection();
  await extractor!("text", 100, signal(), fenced());
  now += PIN_QUARANTINE_MS + 1;
  await extractor!("text", 100, signal(), fenced());
  expect(wire.models).toEqual(["flux-pinned-gpt-5-nano", "flux-fast", "flux-pinned-gpt-5-nano", "flux-fast"]);
});

it("a fallback that is refused too is what today does: the connection pauses", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  fluxWire(() => refusal(403));
  const { extractor } = connection("revoked");
  await expect(extractor!("text", 100, signal(), fenced())).rejects.toMatchObject({ status: 403 });
  expect(connection("revoked").extractor).toBeNull();
});

it("a refused pin uses no attempt on the slice", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  fluxWire(model => model === "flux-fast" ? body("[]") : refusal(403));
  const job = captured(), extractor = resolveMemoryExtractor("@murage/flux-fast", [], () => "free")!;
  expect(await consolidateMemorySource(job, extractor, signal())).toMatchObject({ status: "complete" });
  expect(intent().skipped ?? []).toEqual([]);
});

it.each([
  ["empty", () => body(""), "extraction-incomplete"],
  ["cut off with nothing visible", () => body(null, "length"), "extraction-incomplete"],
  ["a 502", () => new Response("bad", { status: 502 }), "extraction-incomplete"],
])("a pin that answers %s costs that one attempt, as today, and the next call is flux-fast", async (_name, answer, reason) => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const wire = fluxWire(model => model === "flux-fast" ? body("[]") : answer());
  const job = captured(), extractor = resolveMemoryExtractor("@murage/flux-fast", [], () => "paid")!;
  expect(await consolidateMemorySource(job, extractor, signal())).toMatchObject({ status: "deferred", reason });
  expect(intent()).toMatchObject({ extractionAttempts: 1 });
  expect(await consolidateMemorySource(job, extractor, signal())).toMatchObject({ status: "complete" });
  if (_name === "a 502") {
    expect(wire.models).toEqual(["flux-pinned-gpt-5-nano"]);
    expect(await consolidateMemorySource(captured("next"), extractor, signal())).toMatchObject({ status: "complete" });
  }
  expect(wire.models).toEqual(["flux-pinned-gpt-5-nano", "flux-fast"]);
});

it("the network, the pace, a refusal and a long answer say nothing about the pin", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const replies: Array<() => Response | never> = [() => { throw refused("ENOTFOUND"); }, () => new Response("slow", { status: 429 }), () => body("[1,", "length")];
  const wire = fluxWire(() => replies.shift()!());
  const { extractor } = connection();
  for (let n = 0; n < 3; n++) await extractor!("text", 100, signal(), fenced()).catch(() => {});
  expect(wire.models).toEqual(Array(3).fill("flux-pinned-gpt-5-nano"));
  expect(extractor!.learningModel!()).toBe(FLUX_PINNED_LEARNING_MODEL);
});

// MAIN-RULING :32122 (q1026-extractcutoff M04): learning and PIP go to the pin by default, so reflection on Flux Fast now asks for the pin too.
it("the chosen tiers and own connections stay as they are, and reflection on Flux Fast asks for the pin", async () => {
  const wire = fluxWire(() => body("[]"));
  await resolveMemoryExtractor("@murage/flux-standard", [], () => "k")!("text", 100, signal(), fenced());
  await resolveMemoryExtractor("@murage/flux-auto", [], () => "k")!("text", 100, signal(), fenced());
  await resolveMemoryExtractor("@murage/flux-fast", [], () => "k")!("text", 100, signal(), { policyRevision: "p", messages: [{ role: "user", content: "x" }], purpose: "reflection", fence: openLearningGate("reflection") });
  expect(wire.models).toEqual(["flux-standard", "flux-auto", FLUX_PINNED_LEARNING_MODEL]);
});

import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { requestMemoryExtraction, requestMemoryGrounding, withContinuityInferenceLease } from "./extract.ts";
import { memoryOwnerStatus } from "./settings.ts";
import { approveMemory, ownerMemoryTicket, rememberMemory } from "./authority.ts";
import { forgetMemory } from "./forget.ts";

const minute = 60_000;
const claim = { text: TEXT, quote: TEXT, claimType: "owner-statement", speaker: "owner", outcome: "recorded" };
const good = (res: ServerResponse, content = "[]", finish = "stop") => res.end(JSON.stringify({
  choices: [{ finish_reason: finish, message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 },
}));
async function service(answer: (res: ServerResponse, n: number) => void) {
  let sends = 0;
  const server = createServer((req, res) => {
    req.resume();
    if (req.url?.endsWith("/models")) return res.end(JSON.stringify({ data: [{ id: "tea" }] }));
    answer(res, ++sends);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("missing listener");
  const config = { url: `http://127.0.0.1:${address.port}`, apiKey: "fixture", model: "flux-fast" };
  const extractor: TextOnlyExtractor = (text, max, abort, dispatch) => requestMemoryExtraction(config, text, max, abort, dispatch?.messages, dispatch?.fence);
  extractor.ground = (input, max, abort, gate) => requestMemoryGrounding(config, input, max, abort, gate);
  extractor.learningConnection = "fixture";
  extractor.learningModel = () => config.model;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["Date"] });
  const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const run = (job: string, abort = signal()) => consolidateMemorySource(job, extractor, abort);
  const support = (reveal = false) => groundMemoryClaim(reveal ? { ...claim, purpose: "reveal" } : claim, extractor, signal(), undefined, openLearningGate("grounding"));
  const reflect = () => withContinuityInferenceLease(lease => lease.request(extractor, TEXT, 100, signal(), [{ role: "user", content: TEXT }], "continuity", { botId: "bot", family: "lived" }, openLearningGate("continuity")));
  return { run, support, reflect, extractor, config, advance, sends: () => sends, close: () => { server.close(); server.closeAllConnections(); } };
}

it.each(["502", "broken body"])("shared wait protects 100 queued slices after %s", async fault => {
  const s = await service((res, n) => {
    if (fault === "502" && n <= 3) { res.writeHead(502).end(); return; }
    res.writeHead(200, { "content-length": 200 });
    res.write('{"choices":');
    setImmediate(() => res.destroy());
  });
  try {
    const jobs = Array.from({ length: 100 }, (_, i) => captured("piece-" + i));
    for (const [i, job] of jobs.entries()) {
      if (i === 50) s.advance(minute);
      await s.run(job);
    }
    const rows = database().prepare("SELECT intent FROM memory_scope_bindings WHERE subject_id='consolidation-pending'").all().map(row => JSON.parse(String(row.intent)));
    expect(rows).toHaveLength(100);
    const initial = s.sends();
    for (const delay of [minute, minute, HOUR, 6 * HOUR]) {
      s.advance(delay);
      if (delay >= HOUR) { promoteDueSkippedSlices(100); promoteDueSkippedSlices(100); }
      for (const [i, job] of jobs.entries()) {
        if (i === 50) s.advance(minute);
        await s.run(job);
      }
    }
    expect([initial, s.sends()]).toEqual([3, 6]);
    expect(rows.filter(row => row.extractionAttempts === 0 && row.sliceCalls === 0 && row.cursor === 0)).toHaveLength(97);
  } finally { s.close(); }
});

it("shared wait advances once per failed probe across restarts and clears on success", async () => {
  const s = await service((res, n) => n <= 7 ? res.writeHead(503).end() : good(res));
  try {
    for (let i = 0; i < 3; i++) await s.run(captured("start-" + i));
    let calls = 3;
    for (const minutes of [5, 15, 30, 60, 60]) {
      const job = captured("next-" + minutes + "-" + calls);
      closeDatabase(); extractionOutcomes.clear();
      s.advance(minutes * minute - 1);
      await s.run(job);
      expect(s.sends()).toBe(calls);
      s.advance(1);
      await s.run(job);
      expect(s.sends()).toBe(++calls);
    }
    expect(await s.run(captured("after"))).toMatchObject({ status: "complete" });
    expect(s.sends()).toBe(9);
  } finally { s.close(); }
});

it.each(["support", "reveal", "continuity", "extraction"])("shared wait includes %s and allows owner writes", async kind => {
  const s = await service((res, n) => n === 1 ? good(res, "", "length") : res.writeHead(502).end());
  try {
    await s.support(true); await expect(s.reflect()).rejects.toMatchObject({ status: 502 }); await s.run(captured());
    if (kind === "continuity") await s.reflect().catch(error => expect(error).toMatchObject({ status: 502 }));
    else if (kind === "extraction") await s.run(captured("other"));
    else await s.support(kind === "reveal");
    expect(s.sends()).toBe(3);
    const ticket = ownerMemoryTicket();
    const kept = rememberMemory(ticket, { text: TEXT, actionId: "note" });
    expect(kept.fresh).toBe(true);
    expect(forgetMemory(ticket, { kind: "record", id: kept.id })).toMatchObject({ status: "excluded" });
    const status = memoryOwnerStatus(ticket, roster, { learningConnection: () => ({ instanceId: "fixture", label: "Fixture", source: "chosen", extractor: s.extractor }) });
    expect(status.learning).toMatchObject({ waiting: true });
    s.extractor.learningConnection = "other";
    await s.support();
    expect(s.sends()).toBe(4);
  } finally { s.close(); }
});

it("shared wait lets only one probe through both slots", async () => {
  let accept!: (res: ServerResponse) => void;
  const pending = new Promise<ServerResponse>(resolve => { accept = resolve; });
  const s = await service((res, n) => n === 4 ? accept(res) : res.writeHead(502).end());
  try {
    for (let i = 0; i < 3; i++) await s.run(captured("failed-" + i));
    s.advance(5 * minute);
    const first = s.reflect(), held = await pending;
    expect(database().isTransaction).toBe(false);
    await s.run(captured("overlap"));
    const seen = s.sends();
    good(held); await first;
    expect(seen).toBe(4);
    await s.run(captured("next"));
    expect(s.sends()).toBe(5);
  } finally { s.close(); }
});

it.each(["stop", "timeout", "claim", "flux-fast", FLUX_PINNED_LEARNING_MODEL, "forget"])("learning request lifetime respects %s", async kind => {
  let accept!: (res: ServerResponse) => void;
  const pending = new Promise<ServerResponse>(resolve => { accept = resolve; });
  const s = await service((res, n) => n === 1 ? accept(res) : res.writeHead(502).end());
  try {
    const job = captured(), owner = new AbortController(), limit = new AbortController();
    const timers = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => limit.signal);
    if (kind === FLUX_PINNED_LEARNING_MODEL) s.config.model = kind;
    if (kind === FLUX_PINNED_LEARNING_MODEL || kind === "flux-fast") {
      const local = s.config.url, send = fetch;
      s.config.url = "https://api.fluxrouter.ai/v1";
      vi.stubGlobal("fetch", (_url: unknown, init: RequestInit) => send(local, init));
    }
    const run = s.run(job, owner.signal).catch(error => { if (kind !== "forget") throw error; }), held = await pending;
    const deadlines = timers.mock.calls.map(([ms]) => ms);
    const reserved = intent().expiresAt - Date.now();
    const closed = once(held, "close");
    if (kind === "stop") owner.abort();
    else if (kind === "forget") {
      forgetMemory(ownerMemoryTicket(), { kind: "source", id: "src" });
      await expect.poll(() => held.destroyed).toBe(true);
    } else limit.abort(new DOMException("deadline", "TimeoutError"));
    await run; await closed; timers.mockRestore();
    if (kind === "claim") expect(reserved).toBeGreaterThan(130_000);
    else if (kind === "timeout") {
      closeDatabase(); extractionOutcomes.clear();
      s.advance(HOUR - 1);
      await s.run(job);
      expect(s.sends()).toBe(1);
      expect(intent().extractionAttempts).toBe(1);
      s.advance(1);
      expect(await s.run(job)).toMatchObject({ status: "complete", candidateCount: 0 });
      expect(s.sends()).toBe(1);
      await s.run(captured("next"));
      expect(s.sends()).toBe(2);
    } else if (kind === "stop") {
      for (let i = 0; i < 3; i++) await s.run(captured("more-" + i));
      expect(s.sends()).toBe(4);
    } else if (kind !== "forget") expect(Math.min(...deadlines)).toBe(130_000);
  } finally { s.close(); }
});

it("shared wait keeps a slice pending when grounding stops mid-list", async () => {
  const candidates = Array.from({ length: 4 }, (_, i) => ({ text: "The owner enjoys green tea " + i, quote: TEXT, claimType: "owner-statement" }));
  const s = await service((res, n) => {
    if (n === 1) good(res, JSON.stringify(candidates));
    else if (n < 5) res.writeHead(502).end();
    else good(res, '{"supported":true}');
  });
  try {
    setMemoryMode("active");
    const job = captured();
    await s.run(job);
    expect(intent()).toMatchObject({ status: "deferred", cursor: 0, extractionAttempts: 0, sliceCalls: 4 });
    s.advance(5 * minute);
    expect(await s.run(job)).toMatchObject({ status: "complete", candidateCount: 4 });
    expect(s.sends()).toBe(5);
    expect(database().prepare("SELECT text FROM memory_records JOIN memory_record_details ON record_id=id WHERE confidence_basis LIKE 'Source-entailed%'").all()).toEqual([{ text: candidates[3]!.text }]);
    expect(database().prepare("SELECT text FROM memory_records WHERE state='candidate' ORDER BY text").all()).toEqual(candidates.slice(0, 3).map(({ text }) => ({ text })));
  } finally { s.close(); }
});

it("learning request lifetime keeps a 524 off the wire for an hour", async () => {
  const s = await service((res, n) => n === 1 ? res.writeHead(524).end() : good(res));
  try {
    const job = captured();
    await s.run(job);
    closeDatabase(); extractionOutcomes.clear();
    s.advance(HOUR - 1);
    await s.run(job);
    expect(s.sends()).toBe(1);
    expect(intent().extractionAttempts).toBe(1);
    s.advance(1);
    expect(await s.run(job)).toMatchObject({ status: "complete", candidateCount: 0 });
    expect(s.sends()).toBe(1);
    expect(await s.run(captured("next"))).toMatchObject({ status: "complete" });
    expect(s.sends()).toBe(2);
  } finally { s.close(); }
});

it.each(["gateway", "broken body"])("an interrupted extraction is not sent again after restart (%s)", async fault => {
  const s = await service((res, n) => {
    if (n > 1) return good(res, JSON.stringify([claim]));
    if (fault === "gateway") return res.writeHead(502).end();
    res.writeHead(200, { "content-length": 200 });
    res.write('{"choices":');
    setImmediate(() => res.destroy());
  });
  try {
    const job = captured();
    await s.run(job);
    closeDatabase(); extractionOutcomes.clear(); s.advance(HOUR);
    const result = await s.run(job);
    expect([s.sends(), result.status, result.candidateCount]).toEqual([1, "complete", 0]);
    expect(await s.run(captured("next"))).toMatchObject({ status: "complete", candidateCount: 1 });
    expect(s.sends()).toBe(2);
  } finally { s.close(); }
});

it("shared wait checks a queued send again after the other slot fails", async () => {
  const s = await service(res => res.writeHead(502).end());
  let release!: () => void;
  const queued = new Promise<void>(resolve => { release = resolve; });
  try {
    await s.support(); await s.support();
    const delayed: TextOnlyExtractor = async (...args) => { await queued; return s.extractor(...args); };
    delayed.learningConnection = s.extractor.learningConnection;
    const job = captured();
    const pending = consolidateMemorySource(job, delayed, signal());
    expect(intent().extractionAttempts).toBe(1);
    await expect(s.reflect()).rejects.toMatchObject({ status: 502 });
    release(); await pending;
    expect(s.sends()).toBe(3);
    expect(intent()).toMatchObject({ cursor: 0, extractionAttempts: 0, sliceCalls: 0 });
  } finally { release(); s.close(); }
});

it("shared wait resets after valid grounding", async () => {
  const s = await service((res, n) => n === 3 ? good(res, '{"supported":false}') : res.writeHead(502).end());
  try {
    await s.run(captured("one")); await s.run(captured("two"));
    expect(await s.support()).toMatchObject({ reason: "unsupported-claim" });
    for (let i = 0; i < 4; i++) await s.run(captured("further-" + i));
    expect(s.sends()).toBe(6);
  } finally { s.close(); }
});

it("a broken Flux 200 pauses learning and extends the failed probe", async () => {
  const s = await service(res => {
    res.writeHead(200, { "content-length": 200 });
    res.write('{"choices":');
    setTimeout(() => res.destroy(), 10);
  });
  try {
    const local = s.config.url, send = fetch;
    s.config.url = "https://api.fluxrouter.ai/v1";
    vi.stubGlobal("fetch", (_url: unknown, init: RequestInit) => send(local, init));
    for (let i = 0; i < 4; i++) await s.run(captured("broken-" + i));
    const first = s.sends();
    s.advance(5 * minute);
    await s.support();
    s.advance(15 * minute - 1);
    await s.support();
    expect([first, s.sends()]).toEqual([3, 4]);
  } finally { s.close(); }
});

it("an in-flight success ends a pause opened by the other slot", async () => {
  let reply!: (res: ServerResponse) => void;
  const held = new Promise<ServerResponse>(resolve => { reply = resolve; });
  const s = await service((res, n) => n === 1 ? reply(res) : n <= 4 ? res.writeHead(502).end() : good(res));
  try {
    const pending = s.reflect(), first = await held;
    for (let i = 0; i < 4; i++) await s.run(captured("parallel-" + i));
    expect(s.sends()).toBe(4);
    good(first); await pending;
    await s.run(captured("recovered"));
    expect(s.sends()).toBe(5);
  } finally { s.close(); }
});

it.each([502, 504, 524])("a single support interruption %i preserves checked facts across restart", async status => {
  const candidates = [claim, ...["first", "second"].map(label => ({ ...claim, text: "The owner enjoys green tea " + label }))];
  const s = await service((res, n) => {
    if (n === 1) good(res, JSON.stringify(candidates));
    else if (n === 3) res.writeHead(status).end();
    else good(res, '{"supported":true}');
  });
  try {
    setMemoryMode("active");
    const job = captured();
    await s.run(job);
    const before = intent();
    closeDatabase(); extractionOutcomes.clear();
    if (status === 524) {
      s.advance(HOUR - 1);
      await s.run(job);
      expect(s.sends()).toBe(3);
      s.advance(1);
    } else s.advance(minute);
    const result = await s.run(job);
    expect([before.status, before.extractionAttempts, result.status, result.candidateCount, s.sends()]).toEqual(["deferred", 0, "complete", 3, 3]);
    expect(database().prepare("SELECT text,state FROM memory_records WHERE kind='fact' ORDER BY text").all()).toEqual(
      candidates.map(({ text }, i) => ({ text, state: i === 2 ? "candidate" : "active" })));
  } finally { s.close(); }
});

import { join } from "node:path";
import { OpenAICompatDriver } from "../drivers/openai-compat.ts";
import { setMemoryCaptureRoster } from "./capture-scope.ts";
import { createResolveRoute } from "./pip-reflect-host.ts";
import { readReflectState, resetPipPendingScans, runPipReflect, type ReflectBot } from "./pip-reflect.ts";
import { captureStoredMessage } from "./testing/captured-message.ts";

it.each(["bad output", "plan", "sign-in", "outage", "slow local", "slow LAN", "slow hosted"])("reflection connection status for %s", async kind => {
  const local = kind === "slow local" || kind === "slow LAN";
  const s = await service((res, n) => {
    if (n <= 2 || kind === "outage") return res.writeHead(502).end();
    if (kind === "plan") return res.writeHead(402).end('{"error":{"code":"premium_locked"}}');
    if (kind === "sign-in") return res.writeHead(401).end();
    if (kind === "bad output") return good(res, "invalid");
    setTimeout(() => good(res, JSON.stringify({ proposals: [], stance: [], episode: null })), 50);
  });
  const url = local ? kind === "slow LAN" ? "http://192.168.1.8/v1" : s.config.url : "https://api.fluxrouter.ai/v1";
  const send = fetch;
  vi.stubGlobal("fetch", (target: URL, init: RequestInit) => send(String(target).replace(url, s.config.url), init));
  const model = "tea";
  const instance = await OpenAICompatDriver.create({ instanceId: "tea", displayName: "Tea", enabled: true, environment: {}, config: OpenAICompatDriver.decodeConfig({ url, key: "fixture", model }) });
  try {
    setMemoryMode("active"); setMemoryCaptureRoster(() => roster); resetPipPendingScans();
    const start = Date.now() - 60 * minute;
    ["Alpha note.", "Bravo note.", "Charlie note."].forEach((text, i) => {
      captureStoredMessage(database(), "thread", { id: "o" + i, at: start + i * minute, role: "user", kind: "text", text, origin: "desktop" } as never);
      captureStoredMessage(database(), "thread", { id: "b" + i, at: start + i * minute + 1000, role: "bot", kind: "text", text: "Sure.", turnTerminal: true, from: { botId: "bot" } } as never);
    });
    database().exec("UPDATE memory_jobs SET status='complete',cursor=100");
    const bot: ReflectBot = { id: "bot", name: "Tea", threadIds: ["thread"], continuity: true, options: { reflect: true } };
    const resolveRoute = createResolveRoute({ modelSelectionOf: () => ({ instanceId: "tea", model }), turnRouting: () => ({ instance, providerRoute: undefined }), connectionRevision: () => null, binaryPath: () => undefined });
    const connection = resolveLearningConnection({ selected: "tea", instances: [instance], defaultOn: true });
    const support = () => groundMemoryClaim(claim, connection.extractor, signal(), undefined, openLearningGate("grounding"));
    await support(); await support();
    // A real socket returns between the hosted deadline and the local run bound.
    const timeout = AbortSignal.timeout;
    if (kind.startsWith("slow")) vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => timeout(ms >= 60_000 && ms < 260_000 ? 25 : ms));
    await runPipReflect({ now: Date.now, bootEpoch: { pid: 1, startedAt: 1 }, tmpBase: join(DATA_DIR, "pip-tmp"), bots: () => [bot], memoryMode: () => "active", resolveRoute }, undefined, signal());
    const status = memoryOwnerStatus(ownerMemoryTicket(), roster, { learningConnection: () => connection });
    const applied = readReflectState(database(), "bot").threads.thread?.lastAppliedAt === Date.now();
    const waiting = kind === "outage" || kind === "slow hosted";
    expect({ requests: s.sends(), waiting: "waiting" in status.learning, applied }).toEqual({ requests: kind === "bad output" ? 5 : 3, waiting, applied: local });
  } finally { setMemoryCaptureRoster(null); await instance.dispose(); s.close(); }
});

import { deleteThread } from "../message-db.ts";
import { revocationWorkPending, runRevocationJobsNow } from "./memory-revocation.ts";

it.each(["Forget", "delete"])("%s removes a pending paraphrase and prevents any later send", async action => {
  const paraphrase = "The owner enjoys a morning cup of green tea.";
  const s = await service((res, n) => n === 1 ? good(res, JSON.stringify([{ ...claim, text: paraphrase }])) : res.writeHead(502).end());
  try {
    const job = captured();
    await s.run(job);
    const copies = () => database().prepare(`SELECT text FROM memory_records WHERE text=?
      UNION ALL SELECT intent FROM memory_scope_bindings WHERE instr(intent,?)>0`).all(paraphrase, paraphrase);
    expect(copies()).toHaveLength(1);
    const pending = intent().status;
    if (action === "Forget") forgetMemory(ownerMemoryTicket(), { kind: "source", id: "src" });
    else deleteThread("thread");
    const db = database();
    for (let n = 0; n < 100 && revocationWorkPending(db); n++) runRevocationJobsNow(db);
    closeDatabase(); s.advance(HOUR);
    for (const due of pendingMemoryConsolidationJobs()) await s.run(due);
    expect([pending, copies(), s.sends()]).toEqual(["deferred", [], 2]);
  } finally { s.close(); }
});

it("a correction with a lost reply stays unverified after restart", async () => {
  const subject = "owner", predicate = "preferred tea";
  const prior = { ...claim, subject, predicate };
  const change = { ...prior, text: "The owner now likes green tea at breakfast.", update: true };
  const s = await service((res, n) => {
    if (n <= 2) good(res, JSON.stringify([n === 1 ? prior : change]));
    else if (n === 3) res.writeHead(502).end();
    else good(res, '{"supported":true,"updates":true}');
  });
  try {
    setMemoryMode("active");
    await s.run(captured("old"));
    const job = captured("new");
    await s.run(job);
    closeDatabase(); s.advance(minute);
    const result = await s.run(job);
    const facts = database().prepare("SELECT text,state FROM memory_records WHERE kind='fact' ORDER BY created_at,id").all();
    expect([s.sends(), result.status, facts]).toEqual([3, "complete", expect.arrayContaining([
      { text: TEXT, state: "active" }, { text: change.text, state: "candidate" },
    ])]);
  } finally { s.close(); }
});

const address = (city: string, update = false) => {
  const text = `I live in ${city}.`;
  return { ...claim, text, quote: text, subject: "owner", predicate: "home city", update };
};

it.each(["budget-exhausted", "spend-ceiling"])("retries a correction refused before sending by %s", async reason => {
  const first = address("Paris"), change = address("London", true);
  const s = await service((res, n) => good(res, n === 1 ? JSON.stringify([first]) : n === 2 ? JSON.stringify([change]) : '{"supported":true,"updates":true}'));
  try {
    setMemoryMode("active");
    const db = database(), settings = readMemoryLearning(db);
    updateMemoryLearning(db, reason === "budget-exhausted" ? { callsPerMinute: 2 } : {
      perCallOutputTokens: { ...settings.perCallOutputTokens, extraction: 32 }, ceiling: { input: 1000000, output: 64 },
    }, settings.revision);
    await s.run(captured("first", first.text));
    const job = captured("change", change.text);
    const active = () => database().prepare("SELECT text FROM memory_records WHERE kind='fact' AND state='active'").all();
    const waiting = await s.run(job);
    expect([waiting.status, "reason" in waiting ? waiting.reason : undefined, s.sends(), active()]).toEqual(["deferred", reason, 2, [{ text: first.text }]]);
    closeDatabase();
    s.advance(reason === "budget-exhausted" ? minute : 32 * 24 * HOUR);
    const resumed = await s.run(job);
    expect([resumed.status, s.sends(), active()]).toEqual(["complete", 3, [{ text: change.text }]]);
  } finally { s.close(); }
});

it.each(["524", "broken body"])("an interrupted exact correction stays unverified (%s)", async fault => {
  const prior = address("Paris"), update = address("London", true);
  const s = await service((res, n) => {
    if (n <= 2) return good(res, JSON.stringify([n === 1 ? prior : update]));
    if (fault === "524") return res.writeHead(524).end();
    res.writeHead(200, { "content-length": 200 });
    res.write('{"choices":');
    setImmediate(() => res.destroy());
  });
  try {
    setMemoryMode("active");
    await s.run(captured("first", prior.text));
    const job = captured("change", update.text);
    await s.run(job);
    closeDatabase(); s.advance(HOUR);
    await s.run(job);
    const facts = database().prepare("SELECT text,state FROM memory_records WHERE kind='fact' ORDER BY text").all();
    expect([s.sends(), facts]).toEqual([3, [{ text: update.text, state: "candidate" }, { text: prior.text, state: "active" }]]);
  } finally { s.close(); }
});

it.each([true, false])("a waiting correction cannot replace a newer owner fact (explicit update %s)", async update => {
  const first = address("Paris"), waiting = address("London", true), latest = address("Berlin", update);
  const s = await service((res, n) => {
    if (n === 3) return res.writeHead(502).end();
    const fact = n === 1 ? first : n === 2 ? waiting : n === 4 ? latest : null;
    good(res, fact ? JSON.stringify([fact]) : '{"supported":true,"updates":true}');
  });
  try {
    setMemoryMode("active");
    await s.run(captured("first", first.text));
    const job = captured("waiting", waiting.text);
    expect(await s.run(job)).toMatchObject({ status: "deferred" });
    await s.run(captured("latest", latest.text));
    const facts = () => database().prepare("SELECT text,state FROM memory_records WHERE kind='fact' ORDER BY text").all();
    const expected = [{ text: latest.text, state: "active" }, { text: waiting.text, state: "candidate" }, { text: first.text, state: update ? "superseded" : "active" }];
    expect(facts()).toEqual(expected);
    closeDatabase(); s.advance(minute);
    const result = await s.run(job);
    expect([facts(), result.status, s.sends()]).toEqual([expected, "complete", update ? 5 : 4]);
  } finally { s.close(); }
});

it.each(["unchanged", "before resume", "during check"])("an unsent correction needs one matching fact (%s)", async when => {
  const first = address("Paris"), change = address("London", true), other = address("Berlin");
  const checks = [1, 2, 3].map(n => ({ ...claim, text: "The owner enjoys green tea " + n }));
  let otherId: string;
  const s = await service((res, n) => {
    if (n === 1) return good(res, JSON.stringify([first]));
    if (n === 2) return good(res, JSON.stringify([other]));
    if (n === 3) return good(res, JSON.stringify([...checks, change]));
    if (n <= 6) return good(res, "", "length");
    if (when === "during check") approveMemory(ownerMemoryTicket(), otherId, 1);
    good(res, '{"supported":true,"updates":true}');
  });
  try {
    setMemoryMode("active");
    await s.run(captured("first", first.text));
    const pending = await consolidateMemorySource(captured("other", other.text), s.extractor, signal(), { reviewOnly: true });
    otherId = pending.candidateIds[0]!;
    const job = captured("change", TEXT + " " + change.text);
    expect(await s.run(job)).toMatchObject({ status: "deferred", candidateCount: 4 });
    expect(s.sends()).toBe(6);
    if (when === "before resume") approveMemory(ownerMemoryTicket(), otherId, 1);
    closeDatabase(); s.advance(5 * minute);
    const result = await s.run(job);
    const active = database().prepare("SELECT text FROM memory_records WHERE kind='fact' AND state='active' ORDER BY text").all();
    expect([result.status, s.sends(), active]).toEqual(["complete", when === "before resume" ? 6 : 7,
      when === "unchanged" ? [{ text: change.text }] : [{ text: other.text }, { text: first.text }]]);
  } finally { s.close(); }
});

it("two exact statements in one message need only extraction", async () => {
  const facts = [address("Paris"), address("London", true)];
  const s = await service((res, n) => good(res, n === 1 ? JSON.stringify(facts) : '{"supported":true,"updates":true}'));
  try {
    setMemoryMode("active");
    const result = await s.run(captured("both", facts.map(f => f.text).join(" ")));
    const active = database().prepare("SELECT text FROM memory_records WHERE kind='fact' AND state='active' ORDER BY text").all();
    expect([s.sends(), result.status, active]).toEqual([1, "complete", [{ text: facts[1]!.text }, { text: facts[0]!.text }]]);
  } finally { s.close(); }
});

import { learningWaiting } from "./learning-pause.ts";
import { claudeTextOnlyTurn } from "../drivers/headless-text-only.ts";
import { fixedPrompt } from "./fixed-prompt.ts";
import { fileURLToPath } from "node:url";

it("invalid grounding JSON clears only the connection warning", async () => {
  const s = await service((res, n) => n <= 3 ? res.writeHead(502).end() : good(res, "invalid"));
  try {
    for (let i = 0; i < 3; i++) await s.support();
    expect(learningWaiting(database(), "fixture")).toBe(true);
    s.advance(5 * minute);
    const result = await s.support();
    expect([result, s.sends(), learningWaiting(database(), "fixture")]).toEqual([{ supported: false, reason: "grounding-incomplete" }, 4, false]);
  } finally { s.close(); }
});

it("a CLI probe with no first byte extends the pause", async () => {
  const s = await service(res => res.writeHead(502).end());
  try {
    for (let i = 0; i < 3; i++) await s.support();
    s.advance(5 * minute);
    const gate = openLearningGate("continuity");
    const extractor: TextOnlyExtractor = async (text, maxOutputTokens, signal) => {
      let debugFile = "";
      const realTimeout = setTimeout;
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      try {
        const result = await claudeTextOnlyTurn({
          cwd: DATA_DIR, system: fixedPrompt("Reflect"), text, model: "tea", signal, maxOutputTokens, maxOutputBytes: 12000,
          outputSchema: { type: "object" }, context: { botId: "bot", runId: "probe", family: "lived", attempt: 1 }, transport: { gate, hooks: {
            onIntent: intent => { debugFile = join(intent.tempRoot, "debug.log"); },
            onChild: async () => {
              // Vitest polling advances fake timers, including the child's first-byte deadline.
              try {
                const startupDeadline = performance.now() + 10_000;
                while (!existsSync(debugFile) && performance.now() < startupDeadline) {
                  await new Promise<void>(resolve => realTimeout(resolve, 50));
                }
                expect(existsSync(debugFile), "the silent CLI wrote its startup marker").toBe(true);
              }
              finally { vi.advanceTimersByTime(250); vi.useFakeTimers({ toFake: ["Date"] }); }
            },
          } },
        }, {
          cli: process.execPath, cliPrefixArgs: [fileURLToPath(new URL("../testing/pip-stub-cli.mjs", import.meta.url)), "--stub=late-first-byte", "--stub-delay=30000", "--stub-out=" + join(DATA_DIR, "record")],
          tmpBase: join(DATA_DIR, "tmp"), env: { PATH: process.env.PATH }, firstByteMs: 250,
          preflight: { platform: "linux", home: DATA_DIR, etcRoot: DATA_DIR, mdmDir: null, claudeManagedPath: join(DATA_DIR, "absent") },
        });
        expect(result.verdict).toMatchObject({ state: "refused", detail: "no-first-byte" });
        return result.text;
      } finally { vi.useFakeTimers({ toFake: ["Date"] }); }
    };
    extractor.learningConnection = "fixture";
    const probe = await withContinuityInferenceLease(lease => lease.request(extractor, TEXT, 100, signal(), [{ role: "user", content: TEXT }], "continuity", { botId: "bot", family: "lived" }, gate));
    expect(probe).toMatchObject({ value: { status: "complete", text: "" } });
    s.advance(15 * minute - 1);
    await s.support();
    expect([s.sends(), learningWaiting(database(), "fixture")]).toEqual([3, true]);
  } finally { s.close(); }
});
