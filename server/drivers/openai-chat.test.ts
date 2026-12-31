import { chatAnswers } from "../testing/flux-turn-answers.ts";
// control: legacy cases retain their original assertions unless individually labelled red-at-4df086541 below.
import { GrokDriver } from "./grok.ts";
import { MinimaxDriver } from "./minimax.ts";
import { OpenAICompatDriver } from "./openai-compat.ts";
import { creditAnswers } from "../testing/flux-credit-answers.ts";
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
// Shared OpenAI chat-completions stream runtime (A3). A streamed reply is a
// successful completion only when it meets the terminal contract: [DONE], or
// a finish frame followed by clean EOF. In-band errors, unreadable frames,
// truncation and empty replies fail the turn, and any output that did arrive
// is kept ahead of the failed terminal instead of being dropped.
import { ANY_ADDRESS, KEY_REJECTED_REASON, noteKeyAccepted, noteKeyRejected, resetKeyRejectionsForTests } from "../key-rejections.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureDirs } from "../config.ts";
import { installFluxStartGate } from "../flux-start-gate.ts";
import type { ProviderInstance, RuntimeEvent } from "../contracts.ts";
import { recordEvents } from "../testing/events.ts";
import { createOpenAIChatRuntime as unboundRuntime, appendBounded } from "./openai-chat.ts";
import { readFileSync } from "node:fs";
import type { Decision } from "../../shared/flux-busyloop.ts";
import { FLUX_SERVICE_HOLD_COPY } from "../../shared/provider-error.ts";
import { FLUX_REFUSAL_CODES, type FluxRefusalCode } from "../flux-refusal.ts";
import { gatewayBusy, gatewayBusyLine, type GatewayBusyReason } from "../limit-continuation.ts";
import { BLOCKED_LINE, EXPIRED_LINE, FLUX_KEY_ANSWERS } from "../testing/flux-key-refusals.ts";
const KEY_BUDGET_FIXTURE = JSON.parse(readFileSync(new URL("../__fixtures__/flux-refusals/prod-00000000/12-402-key_budget_reached.json", import.meta.url), "utf8")) as { body: unknown };
const boundFixture = await import("../testing/bound-openai-fixture.ts").catch(() => null);
const createOpenAIChatRuntime = (options: Parameters<typeof unboundRuntime>[0], ownerTurn = false) => {
  expect(boundFixture, "T-UPSTREAM-BUDGET: provider turns need generation-owned upstream accounting").not.toBeNull();
  return ownerTurn ? boundFixture!.bindOpenAIFixture(unboundRuntime(options), { ownerTurn }) : boundFixture!.createOpenAIChatRuntime(options);
};

const SECRET = "sk-openai-chat-test-secret";
/** A Flux host (the fetch stub never leaves the process): Flux's refusal codes are read only on a Flux route. */
const FLUX_URL = "https://api.fluxrouter.ai/v1";
const encoder = new TextEncoder();

const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const contentFrame = (content: string, finishReason?: string) =>
  frame({ choices: [{ delta: { content }, ...(finishReason ? { finish_reason: finishReason } : {}) }] });
const DONE = "data: [DONE]\n\n";
// The reply and line caps MAIN-RULING cause22-no-transport-caps (1.0.21) deleted: rows that asserted a turn ending on them now
// assert the reply is read whole and the turn completes.
const OLD_SSE_LINE_CAP = 1024 * 1024;
const OLD_RESPONSE_CAP = 32 * 1024 * 1024;

/** Count only bytes requested by the reader, without stream prefetch. */
const measuredBody = (chunks: Uint8Array[], status = 200) => {
  let index = 0;
  const observed = { pulled: 0, cancelled: false };
  const response = new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index++];
      if (!chunk) return controller.close();
      observed.pulled += chunk.byteLength;
      controller.enqueue(chunk);
    },
    cancel() { observed.cancelled = true; },
  }, { highWaterMark: 0 }), { status });
  return { response, observed };
};

type Responder = (signal: AbortSignal | undefined) => Response;

/** A 200 SSE body that hands out exactly these chunks, one per read, then
 * closes (or errors with `fail`). Pull-driven, so an error can never discard
 * a chunk the runtime has not read yet. */
const sse = (chunks: Array<string | Uint8Array>, fail?: Error): Response => {
  const queue = [...chunks];
  return new Response(
    new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const next = queue.shift();
          if (next !== undefined) controller.enqueue(typeof next === "string" ? encoder.encode(next) : next);
          else if (fail) controller.error(fail);
          else controller.close();
        },
      },
      { highWaterMark: 0 },
    ),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
};

const replies = (events: RuntimeEvent[]) =>
  events.flatMap((event) => (event.type === "item.completed" && event.itemType === "assistant_text" ? [event.text] : []));
const errors = (events: RuntimeEvent[]) =>
  events.flatMap((event) => (event.type === "runtime.error" ? [event.message] : []));
/** The engine-shaped line, which lives in the card's Technical details rather
 * than in the sentence the person reads. */
const errorDetails = (events: RuntimeEvent[]) =>
  events.flatMap((event) => (event.type === "runtime.error" ? [event.details ?? ""] : []));

describe("createOpenAIChatRuntime stream contract", () => {
  const instances: ProviderInstance[] = [];
  let previousFetch: typeof globalThis.fetch;
  let responders: Responder[] = [];
  let calls = 0;

  beforeEach(() => {
    ensureDirs();
    resetKeyRejectionsForTests();
    previousFetch = globalThis.fetch;
    responders = [];
    calls = 0;
    // The stub returns real Response objects, the only part of
    // fetch's contract this runtime consumes.
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      calls++;
      const next = responders.shift();
      if (!next) throw new Error("unexpected extra provider request");
      return next(init?.signal ?? undefined);
    }) as typeof fetch;
  });

  afterEach(async () => {
    globalThis.fetch = previousFetch;
    for (const instance of instances.splice(0)) await instance.dispose();
  });

  const create = ({ ownerTurn, ...overrides }: { retryScale?: number; reasoning?: boolean; timeoutMs?: number | undefined; apiKey?: string; apiUrl?: string; ownerTurn?: boolean } = {}) => {
    const instance = createOpenAIChatRuntime({
      input: { instanceId: "chat-test", displayName: "Chat test", environment: {}, enabled: true, config: {} },
      driverKind: "openai-chat-test",
      apiKey: SECRET,
      apiUrl: "https://chat.invalid/v1",
      models: () => ({ default: "test-model", options: [{ id: "test-model", label: "Test model" }] }),
      requestBody: (model, messages, stream) => ({ model, messages, stream }),
      httpErrorLabel: "TestProvider",
      missingKeyError: "missing key",
      unavailableReason: "no key",
      timeoutMs: 10_000,
      includeUsageInCompleted: true,
      nativeLog: {
        source: "test.chat.completions",
        outgoing: (_turn, messages, model) => ({ model, messages }),
        incoming: ({ text, usage }) => ({ text, usage }),
      },
      ...overrides,
    }, ownerTurn);
    instances.push(instance);
    return instance;
  };

  for (const driver of [GrokDriver, MinimaxDriver, OpenAICompatDriver]) {
    it.each(creditAnswers)(`Flux credit ${driver.driverKind} $name`, async ({ name, reason, chat }) => {
      const headers = name.startsWith("live") ? { "X-Flux-Hold-Reason": reason === "credit" ? "credit_exhausted" : "credit_unresolved" } : undefined;
      let sent = 0;
      globalThis.fetch = async (_url, init) => {
        if (init?.method !== "POST") return Response.json({ data: [] });
        sent++;
        return Response.json(chat, { status: 402, headers });
      };
      const config = { url: FLUX_URL, apiKeyEnv: "FIXTURE" };
      const instance = await driver.create({ instanceId: driver.driverKind, displayName: "Fixture", enabled: true,
        config, environment: { FIXTURE: SECRET, MINIMAX_API_KEY: SECRET } });
      instances.push(instance);
      const recorder = recordEvents(instance.adapter);
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "credit", text: "hi" });
      await recorder.until(e => e.type === "turn.completed");
      const errors = recorder.events.filter(e => e.type === "runtime.error");
      expect(errors).toMatchObject([{ fluxDecision: { reason, action: "STOP" } }]);
      if (reason !== "credit") {
        expect(errors[0]).not.toHaveProperty("providerError.fluxBudget");
        expect(errors[0]!.message).not.toMatch(/top up|add credit|billing/i);
      }
      expect(sent).toBe(1);
    });
  }

  it("P2 advertises the browser MCP capability", () => {
    expect(create().adapter.capabilities.browserMcp).toBe(true);
  });

  const runTurn = async (
    threadId: string,
    next: Responder[],
    overrides: { retryScale?: number; reasoning?: boolean; apiUrl?: string; ownerTurn?: boolean } = {},
  ) => {
    responders = next;
    const instance = create(overrides);
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "question" });
    const completed = await recorder.until((event) => event.type === "turn.completed");
    recorder.stop();
    return { completed, events: recorder.events, instance };
  };

  // The owner's own turn (the production owner path; a non-owner turn's upstream event mark is release-budget.ts, GROUP D).
  // The answer's tail sits after the 16 MiB padding in the same line, so it is shown only when the line is read whole.
  it("reads a 16 MiB stream line whole (no line cap) and the turn completes", async () => {
    const first = encoder.encode(contentFrame("partial answer"));
    const line = encoder.encode(frame({ padding: "y".repeat(16 * OLD_SSE_LINE_CAP), choices: [{ delta: { content: " and the tail" }, finish_reason: "stop" }] }));
    const chunks = [first];
    for (let at = 0; at < line.byteLength; at += OLD_SSE_LINE_CAP) chunks.push(line.subarray(at, at + OLD_SSE_LINE_CAP));
    const { response } = measuredBody([...chunks, encoder.encode(DONE)]);
    const { completed, events } = await runTurn("t-line-cap", [() => response], { ownerTurn: true });

    expect(completed, `a stream line over the old 1 MiB cap ends nothing: ${JSON.stringify(completed)} ${JSON.stringify(errorDetails(events))}`).toMatchObject({ ok: true });
    expect(errors(events)).toEqual([]);
    expect(replies(events)).toEqual(["partial answer and the tail"]);
    expect(calls).toBe(1);
  }, 60_000);

  // MAIN-RULING cause22-no-transport-caps (Sean 2026-11-22): no transport size or count cap refuses a turn; before, the budget was filled to the 64 MiB byte cap so the first
  // body chunk crossed it. Now the budget is sealed as the first chunk is pulled, so that chunk's charge is the (uncounted) refusal.
  // red-at-4df086541: concrete error and nonstream readers must propagate a
  // generation crossing as terminal, without unsupported-tools/retry fallback.
  it.each([200, 400, 500])("T-UPSTREAM-BUDGET OpenAI body status %i refuses the crossing chunk", async status => {
    const budgets = await import("../memory/release-budget.ts").catch(() => null);
    expect(budgets?.ReleaseBudget, "provider body bytes require shared generation accounting").toBeTypeOf("function");
    const { consumingFixture } = await import("../testing/consuming-fixture.ts");
    const f = consumingFixture(undefined, { empty: true }), cancel = vi.fn();
    const instance = create();
    const recorder = recordEvents(instance.adapter);
    let sealedAt = -1;
    responders = [() => {
      return new Response(new ReadableStream({ pull(c) {
        if (sealedAt < 0) { sealedAt = f.budget.counts.bytes; expect(() => f.budget.charge({ work: budgets!.RELEASE_LIMITS.work + 1 })).toThrow("MEMORY_CONTEXT_REVOKED"); }
        c.enqueue(Buffer.from('{"error":"unsupported tools 🙂"}'));
      }, cancel }, { highWaterMark: 0 }),
        { status, headers: { "content-type": "application/json" } });
    }];
    try {
      await instance.adapter.sendTurn({ threadId: "T", text: "fixture", cwd: fixtureBotFolder(), releaseBinding: f.binding });
      expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "memory-refused" });
      expect(replies(recorder.events)).toEqual([]); expect(errors(recorder.events)).toEqual([]);
      expect(calls).toBe(1); expect(cancel).toHaveBeenCalledTimes(1); expect(f.refusals).toBe(1);
      expect(sealedAt).toBeGreaterThanOrEqual(0); expect(f.budget.counts.bytes).toBe(sealedAt);
    } finally { recorder.stop(); await instance.dispose(); instances.splice(instances.indexOf(instance), 1); f.close(); }
  });

  // MAIN-RULING cause22-no-transport-caps (Sean 2026-11-22): no transport size or count cap refuses a turn; before, the body landed exactly on the 64 MiB byte cap.
  // Now the body goes past the former cap, is decoded whole and every byte is counted.
  // control: nonstream provider decoding preserves byte-split UTF-8 at the
  // exact remaining generation cap after the serialized request was charged.
  it("T-UPSTREAM-BUDGET OpenAI nonstream split UTF-8 exact cap", async () => {
    const budgets = await import("../memory/release-budget.ts").catch(() => null);
    expect(budgets?.ReleaseBudget, "provider body bytes require shared generation accounting").toBeTypeOf("function");
    const { consumingFixture } = await import("../testing/consuming-fixture.ts");
    const f = consumingFixture(undefined, { empty: true }), instance = create();
    const recorder = recordEvents(instance.adapter);
    const body = Buffer.from(JSON.stringify({ choices: [{ message: { content: "🙂" }, finish_reason: "stop" }] }));
    let owed = -1;
    responders = [() => {
      f.budget.charge({ bytes: 64 * 1024 * 1024 }); owed = f.budget.counts.bytes + body.length;
      return new Response(new ReadableStream({ start(c) { for (const byte of body) c.enqueue(Uint8Array.of(byte)); c.close(); } }),
        { headers: { "content-type": "application/json" } });
    }];
    try {
      await instance.adapter.sendTurn({ threadId: "T", text: "fixture", cwd: fixtureBotFolder(), releaseBinding: f.binding });
      expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: true });
      expect(replies(recorder.events)).toEqual(["🙂"]); expect(errors(recorder.events)).toEqual([]);
      expect(calls).toBe(1); expect(f.refusals).toBe(0); expect(f.budget.counts.bytes).toBe(owed);
    } finally { recorder.stop(); await instance.dispose(); instances.splice(instances.indexOf(instance), 1); f.close(); }
  });

  // MAIN-RULING cause22-no-transport-caps (Sean 2026-11-22): no transport size or count cap refuses a turn; before, the budget was filled to the 64 MiB byte cap so the first
  // body chunk crossed it. Now the budget is sealed as the first chunk is pulled; the refusal stays terminal (no retry, no new request).
  // red-at-4df086541: the actual nonstream helper uses readBoundedBody rather
  // than the whole-JSON fallback in the streaming turn path.
  it.each([200, 400, 500])("T-UPSTREAM-BUDGET OpenAI nonstream helper status %i preserves terminal refusal", async status => {
    const budgets = await import("../memory/release-budget.ts").catch(() => null);
    const readers = await import("../memory/upstream-reader.ts").catch(() => null);
    expect(budgets?.ReleaseBudget, "nonstream helpers need generation-owned body accounting").toBeTypeOf("function");
    expect(readers?.withUpstreamOwner, "nonstream helpers must capture the consuming owner").toBeTypeOf("function");
    const stop = vi.fn(), counter = new budgets!.ReleaseBudget(stop), other = new budgets!.ReleaseBudget(vi.fn()), cancel = vi.fn();
    const refuse = (): never => { throw Object.assign(new Error("MEMORY_CONTEXT_REVOKED"), { code: "MEMORY_CONTEXT_REVOKED" }); };
    let sealed = false;
    responders = [() => {
      return new Response(new ReadableStream({ pull(c) {
        if (!sealed) { sealed = true; expect(() => counter.charge({ work: budgets!.RELEASE_LIMITS.work + 1 })).toThrow("MEMORY_CONTEXT_REVOKED"); }
        c.enqueue(Buffer.from('{"error":"🙂"}'));
      }, cancel }, { highWaterMark: 0 }), { status });
    }];
    const instance = create();
    const pending = readers!.withUpstreamOwner({ budgets: [counter], refuse }, () => instance.generateText!("fixture"));
    await expect(readers!.withUpstreamOwner({ budgets: [other], refuse }, () => pending)).rejects.toThrow("MEMORY_CONTEXT_REVOKED");
    expect(stop).toHaveBeenCalledTimes(1); expect(cancel).toHaveBeenCalledTimes(1); expect(calls).toBe(1); expect(other.counts.bytes).toBe(0);
    await expect(readers!.withUpstreamOwner({ budgets: [counter], refuse }, () => instance.generateText!("fixture"))).rejects.toThrow("MEMORY_CONTEXT_REVOKED");
    expect(calls).toBe(1); expect(stop).toHaveBeenCalledTimes(1);
  });

  // MAIN-RULING cause22-no-transport-caps (Sean 2026-11-22): no transport size or count cap refuses a turn; before, the body landed exactly on the 64 MiB byte cap.
  // Now the body goes past the former cap, is decoded whole and every byte is counted.
  // control: readBoundedBody, independently of the streaming fallback, keeps
  // UTF-8 bytes split one at a time exactly at the generation cap.
  it("T-UPSTREAM-BUDGET OpenAI nonstream helper split UTF-8 exact cap", async () => {
    const budgets = await import("../memory/release-budget.ts").catch(() => null);
    const readers = await import("../memory/upstream-reader.ts").catch(() => null);
    expect(budgets?.ReleaseBudget, "nonstream helpers need generation-owned body accounting").toBeTypeOf("function");
    expect(readers?.withUpstreamOwner, "nonstream helpers must capture the consuming owner").toBeTypeOf("function");
    const stop = vi.fn(), counter = new budgets!.ReleaseBudget(stop);
    const body = Buffer.from(JSON.stringify({ choices: [{ message: { content: "🙂" }, finish_reason: "stop" }] }));
    let owed = -1;
    responders = [() => {
      counter.charge({ bytes: 64 * 1024 * 1024 }); owed = counter.counts.bytes + body.length;
      return new Response(new ReadableStream({ start(c) { for (const byte of body) c.enqueue(Uint8Array.of(byte)); c.close(); } }));
    }];
    const instance = create();
    await expect(readers!.withUpstreamOwner({ budgets: [counter], refuse: () => { throw new Error("MEMORY_CONTEXT_REVOKED"); } },
      () => instance.generateText!("fixture"))).resolves.toBe("🙂");
    expect(counter.counts.bytes).toBe(owed); expect(stop).not.toHaveBeenCalled(); expect(calls).toBe(1);
  });

  it("keeps the diagnostic prefix within its byte cap for one large chunk, and reads a whole completion past it", async () => {
    const chunk = "x".repeat(1024 * 1024);
    expect(appendBounded("", chunk, 64_000)).toHaveLength(64_000);
    expect(appendBounded("prefix", chunk, 64_000)).toHaveLength(64_000);
    expect(Buffer.byteLength(appendBounded("a", "🙂".repeat(64_000), 64_000))).toBeLessThanOrEqual(64_000);

    // A whole completion whose content extends beyond the diagnostic prefix is read whole (it was clipped and refused before).
    const whole = JSON.stringify({ choices: [{ message: { content: "x".repeat(64_000) }, finish_reason: "stop" }] });
    const { completed, events } = await runTurn("t-diagnostic-cap", [() => sse([whole.padEnd(1024 * 1024, " ")])]);
    expect(completed).toMatchObject({ ok: true });
    expect(replies(events)).toEqual(["x".repeat(64_000)]);
    expect(errors(events)).toEqual([]);
  });

  it("stops an HTTP error body at the diagnostic cap and retains its provider error", async () => {
    const chunk = encoder.encode("x".repeat(16 * 1024));
    const { response, observed } = measuredBody(Array<Uint8Array>(64).fill(chunk), 400);
    const { completed, events } = await runTurn("t-http-body-cap", [() => response]);
    expect(completed).toMatchObject({ ok: false, stopReason: "error" });
    expect(errors(events)).toEqual(["The model server would not accept this request."]);
    expect(errorDetails(events)[0]).toContain("TestProvider HTTP 400");
    expect(observed.cancelled).toBe(true);
    expect(observed.pulled).toBeLessThanOrEqual(64_000 + chunk.byteLength);
  });

  // MAIN-RULING cause22-openai-chat-test (2026-11-22T16:51Z): with the transport caps deleted (group B) and SSE scanning no longer
  // charged per byte (group D), no non-size generation-work bound is left on this path, so a long valid stream completes.
  it("reads a long valid stream past the old 32 MiB cap to its end and completes the reply", async () => {
    const first = encoder.encode(contentFrame("partial answer"));
    const chunk = encoder.encode(frame({ choices: [], padding: "x".repeat(1000) }).repeat(16));
    const count = Math.ceil(OLD_RESPONSE_CAP / chunk.byteLength) + 4;
    const done = encoder.encode(DONE);
    const { response, observed } = measuredBody([first, ...Array<Uint8Array>(count).fill(chunk), done]);
    const { completed, events } = await runTurn("t-response-cap", [() => response]);
    expect(completed, "a long valid stream is not refused or cut").toMatchObject({ ok: true, stopReason: null });
    expect(replies(events)).toEqual(["partial answer"]);
    expect(errors(events)).toEqual([]);
    expect(errorDetails(events)).toEqual([]);
    expect(observed.pulled, "every byte past the old cap is read").toBe(first.byteLength + count * chunk.byteLength + done.byteLength);
    expect(calls).toBe(1);
  });

  it("reads a non-streamed success body over the old 32 MiB cap whole", async () => {
    const chunk = encoder.encode(" ".repeat(1024 * 1024));
    const whole = encoder.encode(JSON.stringify({ choices: [{ message: { content: "answer" } }] }));
    const { response, observed } = measuredBody([...Array<Uint8Array>(33).fill(chunk), whole]);
    responders = [() => response];
    await expect(create().generateText!("hello"), "a body over the old 32 MiB cap is parsed, not refused").resolves.toBe("answer");
    expect(observed.pulled).toBe(33 * chunk.byteLength + whole.byteLength);
  }, 60_000);

  // 7C P2b control: the Stop-wins rule (D 9.6) must not turn a genuine fence refusal into cancelled; with no Stop it stays memory-refused.
  // The kill proof for Stop-wins itself is openai-chat-tools 10c/10e.
  // MAIN-RULING cause22-no-transport-caps (Sean 2026-11-22): no transport size or count cap refuses a turn; before, the budget was filled to the 64 MiB byte cap (now undefined:
  // the test passed only on an invalid NaN cost). Now the budget is sealed as the first chunk is pulled.
  it("STOP-WINS control: a fence refusal with no Stop settles memory-refused", async () => {
    const budgets = await import("../memory/release-budget.ts");
    const { consumingFixture } = await import("../testing/consuming-fixture.ts");
    const f = consumingFixture(undefined, { empty: true }), cancel = vi.fn();
    const instance = create();
    const recorder = recordEvents(instance.adapter);
    let sealed = false;
    responders = [() => {
      return new Response(new ReadableStream({ pull(c) {
        if (!sealed) { sealed = true; expect(() => f.budget.charge({ work: budgets.RELEASE_LIMITS.work + 1 })).toThrow("MEMORY_CONTEXT_REVOKED"); }
        c.enqueue(Buffer.from(contentFrame("partial")));
      }, cancel }, { highWaterMark: 0 }),
        { status: 200, headers: { "content-type": "text/event-stream" } });
    }];
    try {
      await instance.adapter.sendTurn({ threadId: "T", text: "fixture", cwd: fixtureBotFolder(), releaseBinding: f.binding });
      expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "memory-refused" });
      expect(recorder.events.filter(event => event.type === "turn.completed")).toHaveLength(1);
    } finally { recorder.stop(); await instance.dispose(); instances.splice(instances.indexOf(instance), 1); f.close(); }
  });

  it("accepts a large chunk made of short lines", async () => {
    const chunk = frame({ choices: [], padding: "x".repeat(1000) }).repeat(1100);
    expect(encoder.encode(chunk).byteLength).toBeGreaterThan(OLD_SSE_LINE_CAP);
    const { completed, events } = await runTurn("t-many-short-lines", [() => sse([chunk + contentFrame("answer", "stop") + DONE])]);
    expect(completed).toMatchObject({ ok: true });
    expect(replies(events)).toEqual(["answer"]);
  });

  it("reads a multibyte line over the old 1 MiB cap whole and the turn completes", async () => {
    const first = encoder.encode(contentFrame("partial answer"));
    const text = frame({ padding: "🙂".repeat(OLD_SSE_LINE_CAP / 4 + 1), choices: [{ delta: { content: " 🙂 tail" }, finish_reason: "stop" }] });
    const line = encoder.encode(text);
    // Split inside the last padding letter (4 bytes), past the old cap, so the line crosses it mid-character.
    const cut = encoder.encode(text.slice(0, text.lastIndexOf("🙂\""))).byteLength + 2;
    expect(cut).toBeGreaterThan(OLD_SSE_LINE_CAP);
    const { response } = measuredBody([first, line.subarray(0, cut), line.subarray(cut), encoder.encode(DONE)]);
    const { completed, events } = await runTurn("t-line-byte-cap", [() => response], { ownerTurn: true });
    expect(completed, `${JSON.stringify(completed)} ${JSON.stringify(errorDetails(events))}`).toMatchObject({ ok: true });
    expect(errors(events)).toEqual([]);
    expect(replies(events)).toEqual(["partial answer 🙂 tail"]);
  });

  it("cause22: reasoning details over the old 256,000-character cap are read whole and the turn completes", async () => {
    const details = [{ type: "reasoning.text", text: "r".repeat(300_000) }];
    const { completed, events } = await runTurn("t-reasoning-details", [() => sse([
      frame({ choices: [{ delta: { reasoning_details: details } }] }), contentFrame("answer", "stop"), DONE])]);
    expect(completed, `${JSON.stringify(completed)} ${JSON.stringify(errorDetails(events))}`).toMatchObject({ ok: true });
    expect(errors(events)).toEqual([]);
    expect(replies(events)).toEqual(["answer"]);
  });

  it("banks two per-turn totals and the provider reported cost once each", async () => {
    responders = [0.1, 0.2].map(cost => () => sse([contentFrame("ok", "stop"), frame({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, cost_usd: cost } }), DONE]));
    const instance = create(); const recorder = recordEvents(instance.adapter);
    for (let n = 0; n < 2; n++) {
      const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "bank", text: "go" });
      await recorder.until(e => e.type === "turn.completed" && e.turnId === sent.turnId);
    }
    expect(recorder.events.filter(e => e.type === "turn.completed")).toMatchObject([
      { usage: { input: 10, output: 5 }, charge: 0.1, cost: null },
      { usage: { input: 10, output: 5 }, charge: 0.2, cost: null },
    ]);
    recorder.stop();
  });

  it("completes a stream with a finish frame, usage and [DONE]", async () => {
    const { completed, events } = await runTurn("t-finish-done", [() => sse([
      contentFrame("hello "),
      contentFrame("world", "stop"),
      frame({ choices: [], usage: { prompt_tokens: 4, completion_tokens: 2 } }),
      DONE,
    ])]);

    expect(completed).toMatchObject({ ok: true, stopReason: null });
    expect(replies(events)).toEqual(["hello world"]);
    expect(events).toContainEqual(expect.objectContaining({ type: "thread.token-usage.updated", input: 4, output: 2 }));
    expect(errors(events)).toEqual([]);
  });

  it("accepts [DONE] without a finish_reason", async () => {
    const { completed, events } = await runTurn("t-done-only", [() => sse([contentFrame("answer"), DONE])]);
    expect(completed).toMatchObject({ ok: true });
    expect(replies(events)).toEqual(["answer"]);
  });

  it("accepts a finish frame followed by clean EOF without [DONE]", async () => {
    const { completed, events } = await runTurn("t-finish-eof", [() => sse([contentFrame("answer", "stop")])]);
    expect(completed).toMatchObject({ ok: true });
    expect(replies(events)).toEqual(["answer"]);
  });

  it("fails a clean truncation after text, keeps the partial reply and never replays it", async () => {
    const { completed, events } = await runTurn(
      "t-truncated",
      [() => sse([contentFrame("half an ans")]), () => sse([contentFrame("replayed", "stop"), DONE])],
      { retryScale: 0.001 },
    );

    expect(completed).toMatchObject({ ok: false, stopReason: "incomplete" });
    expect(replies(events)).toEqual(["half an ans"]);
    expect(errors(events)).toEqual(['The model server stopped before it finished this answer.']);
    expect(events.some((event) => event.type === "turn.retrying")).toBe(false);
    expect(calls).toBe(1);
    const types = events.map((event) => event.type);
    expect(types.indexOf("item.completed")).toBeLessThan(types.indexOf("runtime.error"));
    expect(types.at(-1)).toBe("turn.completed");
  });

  it("fails an empty stream that closes without any frame", async () => {
    const { completed, events, instance } = await runTurn("t-empty-eof", [() => sse([]), () => sse([])], { retryScale: 0.001 });
    expect(completed).toMatchObject({ ok: false, stopReason: "incomplete" });
    expect(replies(events)).toEqual([]);
    expect(errors(events)).toEqual(['The model server stopped before it finished this answer.']);
    expect(instance.adapter.hasSession("t-empty-eof")).toBe(false);
  });

  it("resends an unfinished empty stream once by default", async () => {
    const { completed, events } = await runTurn("t-empty-resend", [
      () => sse([frame({ choices: [{ delta: { role: "assistant" } }] })]),
      () => sse([contentFrame("recovered", "stop"), DONE]),
    ]);
    expect(completed).toMatchObject({ ok: true });
    expect(replies(events)).toEqual(["recovered"]);
    expect(calls).toBe(2);
    expect(events.filter(event => event.type === "turn.retrying")).toHaveLength(1);
  });

  it("stops after one resend when the empty stream keeps closing", async () => {
    const { completed, events } = await runTurn("t-empty-resend-cap", [
      () => sse([]), () => sse([]), () => sse([contentFrame("unexpected", "stop"), DONE]),
    ], { retryScale: 0.001 });
    expect(completed).toMatchObject({ ok: false, stopReason: "incomplete" });
    expect(calls).toBe(2);
    expect(events.filter(event => event.type === "turn.retrying")).toHaveLength(1);
  });

  it.each(["eof", "error"])("never resends after a tool delta before %s", async end => {
    const { completed, events } = await runTurn("t-call-no-resend", [
      () => sse([frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_fixture", type: "function", function: { name: "echo", arguments: "{}" } }] } }] })], end === "error" ? new Error("socket hang up") : undefined),
      () => sse([contentFrame("unexpected", "stop"), DONE]),
    ], { retryScale: 0.001 });
    expect(completed).toMatchObject({ ok: false, stopReason: "incomplete" });
    expect(calls).toBe(1);
    expect(events.some(event => event.type === "turn.retrying")).toBe(false);
  });

  it("surfaces an in-band error after output, keeps the partial and never replays it", async () => {
    const { completed, events } = await runTurn(
      "t-inband-after-output",
      [
        () => sse([contentFrame("partial "), frame({ error: { message: "upstream overloaded", code: 529 } })]),
        () => sse([contentFrame("replayed", "stop"), DONE]),
      ],
      { retryScale: 0.001 },
    );

    expect(completed).toMatchObject({ ok: false, stopReason: "provider_error" });
    expect(replies(events)).toEqual(["partial "]);
    expect(errors(events)).toEqual(["The model server reported an error part-way through the answer."]);
    expect(errorDetails(events)).toEqual(["TestProvider stream error: upstream overloaded, code 529"]);
    expect(events.some((event) => event.type === "turn.retrying")).toBe(false);
    expect(calls).toBe(1);
  });

  it("retries a transient in-band error that arrives before any output", async () => {
    const { completed, events } = await runTurn(
      "t-inband-before-output",
      [
        () => sse([frame({ error: { message: "The server is overloaded" } })]),
        () => sse([contentFrame("recovered", "stop"), DONE]),
      ],
      { retryScale: 0.001 },
    );

    expect(completed).toMatchObject({ ok: true });
    expect(replies(events)).toEqual(["recovered"]);
    expect(events.filter((event) => event.type === "turn.retrying")).toEqual([
      expect.objectContaining({ attempt: 1, reason: "overloaded" }),
    ]);
    expect(calls).toBe(2);
  });

  it.each([
    // (1.0.27: an attempt that reported used tokens or a charge is not sent again, so the first attempt here reports that nothing was used)
    { firstUsage: { prompt_tokens: 0, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 0 }, cost_usd: 0 }, expected: { input: 10, output: 5, cachedInput: 8, inputComplete: true, cacheComplete: true }, charge: 0.2 },
    { firstUsage: undefined, expected: { input: 10, output: 5, cachedInput: 8, inputComplete: false, cacheComplete: false }, charge: 0.2 },
  ])("accounts for both issued attempts when a stream retries before output ($expected.inputComplete)", async ({ firstUsage, expected, charge }) => {
    const { completed, events } = await runTurn("t-retry-usage", [
      () => sse([
        ...(firstUsage ? [frame({ choices: [], usage: firstUsage })] : []),
        frame({ error: { message: "The server is overloaded" } }),
      ]),
      () => sse([
        contentFrame("recovered", "stop"),
        frame({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 8 }, cost_usd: 0.2 } }),
        DONE,
      ]),
    ], { retryScale: 0.001 });

    const { inputComplete, cacheComplete, ...counts } = expected;
    const usage = { ...counts, usageAccounting: { version: 1, inputComplete, cacheComplete } };
    expect(calls).toBe(2);
    expect(replies(events)).toEqual(["recovered"]);
    expect(events.filter(event => event.type === "turn.retrying")).toHaveLength(1);
    expect(events.filter(event => event.type === "thread.token-usage.updated").at(-1)).toMatchObject(usage);
    expect(completed).toMatchObject({ ok: true, usage, charge });
    if (firstUsage) expect(completed).not.toHaveProperty("chargePartial");
    else expect(completed).toMatchObject({ chargePartial: true });
  });

  // 1.0.27: an attempt that already reported a charge is the turn's only automatic request, however it then ended.
  const chargedUsage = { prompt_tokens: 6, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 3 }, cost_usd: 0.1 };
  it.each([
    { name: "an error frame after the usage", first: () => sse([frame({ choices: [], usage: chargedUsage }), frame({ error: { message: "The server is overloaded" } })]), stopReason: "provider_error" },
    { name: "an error frame that carries the usage", first: () => sse([frame({ error: { message: "The server is overloaded" }, usage: chargedUsage })]), stopReason: "provider_error" },
    { name: "a stream that ends early", first: () => sse([frame({ choices: [], usage: chargedUsage })]), stopReason: "incomplete" },
    { name: "a dropped connection", first: () => sse([frame({ choices: [], usage: chargedUsage })], new Error("socket hang up")), stopReason: "incomplete" },
  ])("makes one request once an attempt reported its usage: $name", async ({ first, stopReason }) => {
    const { completed, events } = await runTurn("t-one-request", [first, () => sse([contentFrame("second", "stop"), DONE])], { retryScale: 0.001 });
    expect(calls).toBe(1);
    expect(events.some(event => event.type === "turn.retrying")).toBe(false);
    expect(replies(events)).toEqual([]);
    expect(errors(events)).toHaveLength(1);
    const usage = { input: 6, output: 2, cachedInput: 3 };
    expect(events.filter(event => event.type === "thread.token-usage.updated").at(-1)).toMatchObject(usage);
    expect(completed).toMatchObject({ ok: false, stopReason, usage, charge: 0.1 });
    expect(completed).not.toHaveProperty("chargePartial");
  });

  it.each([
    { name: "a charge, then tokens only on the error frame", frames: [{ choices: [], usage: chargedUsage }, { error: { message: "The server is overloaded" }, usage: { prompt_tokens: 7, completion_tokens: 3 } }], usage: { input: 7, output: 3 }, charge: 0.1 },
    { name: "a charge, then a smaller one", frames: [{ choices: [], usage: chargedUsage }, { choices: [], usage: { ...chargedUsage, cost_usd: 0 } }, { error: { message: "The server is overloaded" } }], usage: { input: 6, output: 2 }, charge: 0.1 },
    { name: "tokens, then a charge only", frames: [{ choices: [], usage: { prompt_tokens: 6, completion_tokens: 2 } }, { error: { message: "The server is overloaded" }, usage: { cost_usd: 0.1 } }], usage: { input: 6, output: 2 }, charge: 0.1 },
    { name: "tokens and no charge", frames: [{ choices: [], usage: { prompt_tokens: 6, completion_tokens: 2 } }, { error: { message: "The server is overloaded" } }], usage: { input: 6, output: 2 }, charge: undefined },
    { name: "a usage report it cannot read", frames: [{ choices: [], usage: {} }, { error: { message: "The server is overloaded" } }], usage: { input: 0, output: 0 }, charge: undefined },
  ])("makes one request and keeps the largest known usage: $name", async ({ frames, usage, charge }) => {
    const { completed } = await runTurn("t-largest-usage", [() => sse(frames.map(frame)), () => sse([contentFrame("second", "stop"), DONE])], { retryScale: 0.001 });
    expect(calls).toBe(1);
    expect(completed).toMatchObject({ ok: false, stopReason: "provider_error", usage });
    expect((completed as { charge?: number }).charge).toBe(charge);
  });

  it("makes one request when a refused request's own body reports usage", async () => {
    const refusal = () => new Response(JSON.stringify({ error: { message: "The server is overloaded" }, usage: chargedUsage }), { status: 503, headers: { "content-type": "application/json" } });
    const { completed } = await runTurn("t-refused-with-usage", [refusal, () => sse([contentFrame("second", "stop"), DONE])], { retryScale: 0.001 });
    expect(calls).toBe(1);
    expect(completed).toMatchObject({ ok: false, usage: { input: 6, output: 2 }, charge: 0.1 });
  });

  it.each(["budget_exceeded", "key_budget_reached"])("keeps the answer and the charge that came before Flux ends the stream with %s", async code => {
    const { completed, events } = await runTurn("t-budget-after-text", [
      () => sse([contentFrame("Half an answer"), frame({ choices: [], usage: chargedUsage }), frame({ error: { code, message: "Key budget exceeded" } })]),
      () => sse([contentFrame("second", "stop"), DONE]),
    ], { retryScale: 0.001, apiUrl: FLUX_URL });
    expect(calls).toBe(1);
    expect(replies(events)).toEqual(["Half an answer"]);
    expect(completed).toMatchObject({ ok: false, usage: { input: 6, output: 2 }, charge: 0.1 });
    expect(events.filter(event => event.type === "runtime.error")).toEqual([expect.objectContaining({ providerError: expect.objectContaining({ fluxBudget: true }) })]);
  });

  it("keeps the charge of an answer that ended with no text", async () => {
    const { completed } = await runTurn("t-charged-empty", [() => sse([frame({ choices: [{ delta: {}, finish_reason: "stop" }], usage: chargedUsage }), DONE])], { retryScale: 0.001 });
    expect(calls).toBe(1);
    expect(completed).toMatchObject({ ok: false, stopReason: "empty_response", usage: { input: 6, output: 2 }, charge: 0.1 });
  });

  it("keeps the charge of an answer the owner stops", async () => {
    responders = [(signal) => new Response(new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(encoder.encode(frame({ choices: [], usage: chargedUsage }) + contentFrame("working on it")));
      signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true });
    } }), { status: 200, headers: { "content-type": "text/event-stream" } })];
    const instance = create();
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-stop-charged", text: "question" });
    await recorder.until((event) => event.type === "content.delta");
    await instance.adapter.interruptTurn("t-stop-charged");
    const completed = await recorder.until((event) => event.type === "turn.completed");
    recorder.stop();
    expect(calls).toBe(1);
    expect(replies(recorder.events)).toEqual(["working on it"]);
    expect(completed).toMatchObject({ ok: true, stopReason: "cancelled", usage: { input: 6, output: 2 }, charge: 0.1 });
  });

  it("1.0.18 (f): a Flux free_cap_reached 429 is sent exactly once, and its code travels on the error", async () => {
    // Recorded shape: the Flux router's rate limiter raises HTTPException(429, detail={"error":{...,"state":"free_cap_reached"}}),
    // and LiteLLM flattens that dict into the OpenAI envelope's error.message as a Python repr.
    const repr = "{'error': {'type': 'rate_limit_exceeded', 'state': 'free_cap_reached', 'tier': 'free', 'message': \"Your account's monthly free-tier token allowance is exhausted.\"}}";
    const refusal = () => new Response(JSON.stringify({ error: { message: repr, type: "None", param: "None", code: "429" } }), { status: 429, headers: { "content-type": "application/json" } });
    const { completed, events } = await runTurn("t-flux-free-cap", [refusal, refusal, refusal], { retryScale: 0.001, apiUrl: FLUX_URL });
    expect(completed).toMatchObject({ ok: false });
    expect(events.some((event) => event.type === "turn.retrying")).toBe(false);
    expect(calls).toBe(1);
    expect(events.find((event) => event.type === "runtime.error")).toMatchObject({ gatewayCode: "free_cap_reached" });
  });

  it("FLUX-BURN-COPY-1018: a Flux hourly_burn_limit 429 is sent exactly once, and its code and reset time travel on the error", async () => {
    // Recorded shape: the Flux service's hourly burn gate raises HTTPException(429, detail={"error": "hourly_burn_limit", ..., "retry_after": s}).
    const refusal = () => new Response(JSON.stringify({ detail: { error: "hourly_burn_limit", subscription_tier: "pro", spent_usd_last_hour: 12.5, inflight_usd: 0.2, threshold_usd: 12, retry_after: 1800 } }), { status: 429, headers: { "content-type": "application/json" } });
    const before = Date.now();
    const { completed, events } = await runTurn("t-flux-hourly", [refusal, refusal, refusal], { retryScale: 0.001, apiUrl: FLUX_URL });
    expect(completed).toMatchObject({ ok: false });
    expect(events.some((event) => event.type === "turn.retrying")).toBe(false);
    expect(calls).toBe(1);
    const error = events.find((event) => event.type === "runtime.error") as { gatewayCode?: string; gatewayResetsAt?: number } | undefined;
    expect(error).toMatchObject({ gatewayCode: "hourly_burn_limit" });
    expect(error?.gatewayResetsAt).toBeGreaterThanOrEqual(before + 1_800_000);
    expect(error?.gatewayResetsAt).toBeLessThanOrEqual(Date.now() + 1_800_000);
  });

  it("1.0.18 (f): a Flux code that sits only in error.state (not the sentence) is still read, and the 429 is sent once", async () => {
    const refusal = () => new Response(JSON.stringify({ error: { type: "rate_limit_exceeded", state: "free_cap_reached", message: "Your account's monthly allowance is used up." } }), { status: 429, headers: { "content-type": "application/json" } });
    const { completed, events } = await runTurn("t-flux-state-only", [refusal, refusal, refusal], { retryScale: 0.001, apiUrl: FLUX_URL });
    expect(completed).toMatchObject({ ok: false });
    expect(events.some((event) => event.type === "turn.retrying")).toBe(false);
    expect(calls).toBe(1);
    expect(events.find((event) => event.type === "runtime.error")).toMatchObject({ gatewayCode: "free_cap_reached" });
  });

  it("1.0.18 (f): a metered Flux 402 names credit_exhausted only in the X-Flux-Hold-Reason header, and the code reaches the error", async () => {
    const refusal = () => new Response(JSON.stringify({ error: { message: "Your credit is used up. Top up at https://fluxrouter.ai/billing" } }), { status: 402, headers: { "content-type": "application/json", "x-flux-hold-reason": "credit_exhausted" } });
    const { completed, events } = await runTurn("t-flux-header-only", [refusal, refusal, refusal], { retryScale: 0.001, apiUrl: FLUX_URL });
    expect(completed).toMatchObject({ ok: false });
    expect(events.some((event) => event.type === "turn.retrying")).toBe(false);
    expect(calls).toBe(1);
    expect(events.find((event) => event.type === "runtime.error")).toMatchObject({ gatewayCode: "credit_exhausted" });
  });

  it("UX-L2C-PAUSE r6: a Flux chat 402 key_budget_reached is reported to the spend gate with the key it was sent with", async () => {
    const reported: Array<{ body: unknown; key: unknown }> = [];
    installFluxStartGate({ onBudgetReached: (body: unknown, key?: string | null) => { reported.push({ body, key }); return { armed: true }; }, authorizeFluxDispatch: async () => {} } as never);
    try {
      const refusal = () => new Response(JSON.stringify({ error: "key_budget_reached", limit: "monthly_spend", key_id: "k1", as_of: "2026-11-10T10:00:00Z" }), { status: 402, headers: { "content-type": "application/json" } });
      await runTurn("t-hook-402", [refusal, refusal, refusal], { retryScale: 0.001, apiUrl: FLUX_URL });
    } finally { installFluxStartGate(null); }
    expect(reported.length).toBeGreaterThanOrEqual(1);
    expect(reported[0]).toMatchObject({ key: SECRET, body: { error: "key_budget_reached", limit: "monthly_spend" } });
  });

  // q1026-fluxbudget (MAIN-RULING r183): Flux's key_budget_reached 402 also carries X-Flux-Hold-Reason. The body's code wins over the
  // header: the person reads their own key's limit and where to raise it, never the Flux on-hold line. The real recorded chat body.
  const KEY_BUDGET_WORDS = "This key has reached its spending limit. Raise it in your Flux dashboard, or switch keys in Settings.";
  const budgetWithHold = () => new Response(JSON.stringify(KEY_BUDGET_FIXTURE.body), { status: 402, headers: { "content-type": "application/json", "x-flux-hold-reason": "key_budget_reached" } });
  const shownLine = (event: RuntimeEvent | undefined) => {
    const error = event as { message: string; gatewayCode?: string; fluxDecision?: Decision } | undefined;
    const gatewayCode = typeof error?.gatewayCode === "string" && FLUX_REFUSAL_CODES.has(error.gatewayCode) ? error.gatewayCode as FluxRefusalCode : undefined;
    const reason = gatewayBusy({ driverKind: "openai-chat-test", viaGateway: true, errorText: error?.message, gatewayCode, fluxDecision: error?.fluxDecision }, { resetsAt: null });
    return reason ? gatewayBusyLine("Flux", reason) : error?.message;
  };
  it("q1026-fluxbudget r183: a Flux 402 key_budget_reached with the hold header shows the key's spending limit, not the on-hold line", async () => {
    const { completed, events } = await runTurn("t-flux-budget-hold", [budgetWithHold, budgetWithHold, budgetWithHold], { retryScale: 0.001, apiUrl: FLUX_URL });
    expect(completed).toMatchObject({ ok: false });
    expect(calls).toBe(1);
    const error = events.find((event) => event.type === "runtime.error");
    expect(shownLine(error)).toBe(KEY_BUDGET_WORDS);
    expect(error).not.toMatchObject({ gatewayCode: "hold" });
  });
  it("q1026-fluxbudget r183: on a Cloud home the same 402 is this home's used credits, never the service-hold line", async () => {
    vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
    try {
      const { completed, events } = await runTurn("t-flux-budget-hold-cloud", [budgetWithHold, budgetWithHold, budgetWithHold], { retryScale: 0.001, apiUrl: FLUX_URL });
      expect(completed).toMatchObject({ ok: false });
      const error = events.find((event) => event.type === "runtime.error");
      expect(error?.message).toMatch(/^You've used this month's credits\. They come back on December 1\./);
      expect(error?.message).not.toBe(FLUX_SERVICE_HOLD_COPY);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(chatAnswers)("Flux turn answer: $name", async ({ status, headers, body, reason }) => {
    const { keyRejected, resetKeyRejectionsForTests } = await import("../key-rejections.ts");
    resetKeyRejectionsForTests();
    const refusal = () => Response.json(body, { status, headers });
    const { events } = await runTurn("t-flux-answer", [refusal, refusal], { retryScale: 0.001, apiUrl: FLUX_URL });
    const errors = events.filter(event => event.type === "runtime.error");
    expect(errors.map(e => e.fluxDecision?.reason)).toEqual([reason]);
    expect(errors[0].message).toBe(gatewayBusyLine("Flux", reason as GatewayBusyReason));
    if (["creditReview", "unresolved", "accountDisputed", "creditHold"].includes(reason)) expect(errors[0].providerError?.fluxBudget).toBeUndefined();
    expect(calls).toBe(1);
    expect(keyRejected(FLUX_URL, SECRET)).toBe(reason === "keyRevoked");
    resetKeyRejectionsForTests();
  });

  it.each([["credit_exhausted", "credit"], ["credit_unresolved", "unresolved"], ["credit_hold", "creditHold"]])("Flux hold header: %s", async (code, reason) => {
    const refusal = () => Response.json({ error: { message: "Top up at the billing page.", code: "402" } }, { status: 402, headers: { "X-Flux-Hold-Reason": code } });
    const { events } = await runTurn("t-flux-hold", [refusal], { apiUrl: FLUX_URL });
    const failure = events.find(e => e.type === "runtime.error");
    expect(failure?.fluxDecision).toEqual({ reason, action: "STOP", wait: "-" });
    if (reason !== "credit") expect(failure?.message).not.toMatch(/top up|billing/i);
  });

  // FLUXKEYWORDS: an expired or blocked Flux key, today's answers and January's, is sent once and says what is wrong.
  it.each([
    ["expired", FLUX_KEY_ANSWERS.expired, "keyExpired", EXPIRED_LINE],
    ["blocked", FLUX_KEY_ANSWERS.blocked, "keyBlocked", BLOCKED_LINE],
    ["expired in January", FLUX_KEY_ANSWERS.januaryExpired, "keyExpired", EXPIRED_LINE],
    ["blocked in January", FLUX_KEY_ANSWERS.januaryBlocked, "keyBlocked", BLOCKED_LINE],
    ["blocked in January, header only", { ...FLUX_KEY_ANSWERS.januaryBlocked, body: { error: { message: "Refused" } } }, "keyBlocked", BLOCKED_LINE],
  ] as const)("a key Flux refuses (%s) is one send and its own line", async (_name, answer, reason, line) => {
    const { keyRejected, resetKeyRejectionsForTests } = await import("../key-rejections.ts");
    resetKeyRejectionsForTests(); // each row starts with a key nobody refused
    const refusal = () => new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json", ...answer.headers } });
    const { completed, events } = await runTurn(`t-flux-key-${reason}`, [refusal, refusal, refusal], { retryScale: 0.001, apiUrl: FLUX_URL });
    expect(completed).toMatchObject({ ok: false });
    const error = events.find((event) => event.type === "runtime.error") as { message?: string } | undefined;
    expect(error).toMatchObject({ message: line, fluxDecision: { reason, action: "STOP", wait: "-" } });
    expect(shownLine(error as RuntimeEvent)).toBe(line);
    expect(events.some((event) => event.type === "turn.retrying")).toBe(false);
    expect(calls).toBe(1);
    // it speaks of the Flux connection: the engine is not shown signed out for it
    expect(keyRejected(FLUX_URL, SECRET)).toBe(false);
    resetKeyRejectionsForTests();
  });
  it.each(["key_expired", "key_blocked", "key_revoked"])("a 503 that carries %s is sent again, and the key is not marked", async (code) => {
    const { keyRejected, resetKeyRejectionsForTests } = await import("../key-rejections.ts");
    resetKeyRejectionsForTests();
    const away = () => new Response(JSON.stringify({ error: { message: "Flux is restarting.", type: "auth_error", code } }), { status: 503, headers: { "content-type": "application/json", "X-Flux-Error": code } });
    const { completed, events } = await runTurn(`t-flux-503-${code}`, [away, () => sse([contentFrame("recovered", "stop"), DONE])], { retryScale: 0.001, apiUrl: FLUX_URL });
    expect(completed).toMatchObject({ ok: true });
    expect(calls).toBe(2);
    expect(events.some((event) => event.type === "runtime.error")).toBe(false);
    expect(keyRejected(FLUX_URL, SECRET)).toBe(false);
  });
  it("the same words from another provider keep its retry and its card", async () => {
    const refusal = () => new Response(JSON.stringify(FLUX_KEY_ANSWERS.blocked.body), { status: 500, headers: { "content-type": "application/json" } });
    const { events } = await runTurn("t-not-flux-key", [refusal, () => sse([contentFrame("recovered", "stop"), DONE])], { retryScale: 0.001 });
    expect(calls).toBe(2);
    expect(events.some((event) => event.type === "runtime.error")).toBe(false);
  });

  it("1.0.18 (f, Astra r5): a header-only Flux hold retries exactly once and reaches the error as the hold", async () => {
    const hold = () => new Response(JSON.stringify({ error: { message: "Too many requests" } }), { status: 429, headers: { "content-type": "application/json", "x-flux-hold-reason": "concurrency" } });
    const { completed, events } = await runTurn("t-flux-hold-header", [hold, hold, hold], { retryScale: 0.001, apiUrl: FLUX_URL });
    expect(completed).toMatchObject({ ok: false });
    expect(calls).toBe(2);
    expect(events.find((event) => event.type === "runtime.error")).toMatchObject({ gatewayCode: "hold" });
  });

  it("1.0.18 (f, Astra r4): Flux's code words in another provider's 429 leave its retry and its card as they were", async () => {
    const refusal = () => new Response(JSON.stringify({ error: { type: "rate_limit_exceeded", state: "free_cap_reached", message: "slow down" } }), { status: 429, headers: { "content-type": "application/json", "x-flux-hold-reason": "credit_exhausted" } });
    const { completed, events } = await runTurn("t-not-flux-words", [refusal, () => sse([contentFrame("recovered", "stop"), DONE])], { retryScale: 0.001 });
    expect(completed).toMatchObject({ ok: true });
    expect(calls).toBe(2);
    expect(events.some((event) => event.type === "runtime.error" && "gatewayCode" in event)).toBe(false);
  });

  it("1.0.18 (f): a plain 429 with no Flux code keeps its quiet retry", async () => {
    const busy = () => new Response(JSON.stringify({ error: { message: "Too many requests" } }), { status: 429, headers: { "content-type": "application/json" } });
    const { completed, events } = await runTurn("t-plain-429", [busy, () => sse([contentFrame("recovered", "stop"), DONE])], { retryScale: 0.001 });
    expect(completed).toMatchObject({ ok: true });
    expect(events.filter((event) => event.type === "turn.retrying")).toHaveLength(1);
    expect(calls).toBe(2);
  });

  it("fences every send: a retry refused after the backoff is never resent and the turn stops retrying", async () => {
    responders = [
      () => sse([frame({ error: { message: "The server is overloaded" } })]),
      () => sse([contentFrame("stale resend", "stop"), DONE]),
    ];
    const instance = create({ retryScale: 0.001 });
    const recorder = recordEvents(instance.adapter);
    let checks = 0;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-fenced-retry",
      text: "question",
      // the first send passes; the turn is retired during the backoff
      beforeSubmit: () => { if (++checks > 1) throw new Error("retired during backoff"); },
    });
    const completed = await recorder.until((event) => event.type === "turn.completed");
    recorder.stop();
    expect(checks).toBe(2);
    expect(calls).toBe(1);
    expect(responders).toHaveLength(1);
    expect(completed).toMatchObject({ ok: false, stopReason: "submission_refused" });
    expect(recorder.events.filter((event) => event.type === "turn.retrying")).toHaveLength(1);
    expect(replies(recorder.events)).toEqual([]);
    expect(instance.adapter.hasSession("t-fenced-retry")).toBe(false);
  });

  it("fences the first send: a refused turn makes no request", async () => {
    responders = [() => sse([contentFrame("never", "stop"), DONE])];
    const instance = create();
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fenced-first", text: "question", beforeSubmit: () => { throw new Error("refused"); } });
    const completed = await recorder.until((event) => event.type === "turn.completed");
    recorder.stop();
    expect(calls).toBe(0);
    expect(completed).toMatchObject({ ok: false, stopReason: "submission_refused" });
    expect(recorder.events.some((event) => event.type === "runtime.error")).toBe(false);
  });

  it("never replays after reasoning streamed, even without assistant text", async () => {
    const { completed, events } = await runTurn(
      "t-reasoning-then-reset",
      [
        () => sse([frame({ choices: [{ delta: { reasoning_content: "thinking" } }] })], new Error("socket hang up")),
        () => sse([contentFrame("replayed", "stop"), DONE]),
      ],
      { retryScale: 0.001, reasoning: true },
    );

    expect(completed).toMatchObject({ ok: false, stopReason: "incomplete" });
    expect(replies(events)).toEqual(["thinking"]);
    expect(events.some((event) => event.type === "turn.retrying")).toBe(false);
    expect(calls).toBe(1);
  });

  it("treats finish_reason error as a failed turn", async () => {
    const { completed, events } = await runTurn("t-finish-error", [() => sse([
      contentFrame("so far"),
      frame({ choices: [{ delta: {}, finish_reason: "error" }] }),
      DONE,
    ])]);

    expect(completed).toMatchObject({ ok: false, stopReason: "provider_error" });
    expect(replies(events)).toEqual(["so far"]);
    expect(errors(events)).toEqual(["The model server ended this answer with an error."]);
    expect(errorDetails(events)).toEqual(['TestProvider stream ended with finish_reason "error"']);
  });

  it("fails a stream with an unreadable frame even when [DONE] follows", async () => {
    const { completed, events } = await runTurn("t-unreadable", [() => sse([
      contentFrame("before "),
      "data: {not json\n\n",
      contentFrame("after"),
      DONE,
    ])]);

    expect(completed).toMatchObject({ ok: false, stopReason: "incomplete" });
    expect(replies(events)).toEqual(["before after"]);
    expect(errors(events)).toEqual(["Part of this answer arrived damaged, so some of it may be missing."]);
    expect(errorDetails(events)).toEqual(["TestProvider stream contained 1 unreadable frame"]);
  });

  it("reads an event whose JSON is spread over several data lines", async () => {
    const spread = (value: unknown) => `${JSON.stringify(value, null, 1).split("\n").map((line) => `data: ${line}`).join("\n")}\n\n`;
    const { completed, events } = await runTurn("t-multi-line-event", [() => sse([
      spread({ choices: [{ delta: { content: "one " } }] }),
      contentFrame("two "),
      spread({ choices: [{ delta: { content: "three" }, finish_reason: "stop" }] }),
      DONE,
    ])]);
    expect(completed, JSON.stringify(errorDetails(events))).toMatchObject({ ok: true });
    expect(replies(events)).toEqual(["one two three"]);
    expect(errors(events)).toEqual([]);
  });

  it("reads twice as many data lines of one event with twice the work, not four times", async () => {
    const work = async (rows: number) => {
      const event = JSON.stringify({ choices: [{ delta: { content: "large" }, finish_reason: "stop" }], rows: Array.from({ length: rows }, (_, n) => ({ cells: [n] })) }, null, 1);
      const body = `${event.split("\n").map((line) => `data: ${line}`).join("\n")}\n\n`;
      const parse = vi.spyOn(JSON, "parse");
      try {
        const { completed, events } = await runTurn(`t-large-event-${rows}`, [() => sse([body, DONE])]);
        expect(completed, JSON.stringify(errorDetails(events))).toMatchObject({ ok: true });
        expect(replies(events)).toEqual(["large"]);
        return parse.mock.calls.reduce((sum, [text]) => sum + String(text).length, 0);
      } finally { parse.mockRestore(); }
    };
    const small = await work(500), large = await work(1000);
    expect(large / small).toBeLessThan(2.5);
  }, 20_000);

  it("an event cut off by the end of the stream is reported, and the words before it stay", async () => {
    const { completed, events } = await runTurn("t-cut-spread-event", [() => sse([contentFrame("before"), "data: {\ndata: \"choices\": [\ndata: {\"delta\""])]);
    expect(completed).toMatchObject({ ok: false });
    expect(replies(events)).toEqual(["before"]);
  });

  it("a damaged event does not swallow the ones after it when the server sends no blank lines", async () => {
    const line = (text: string) => contentFrame(text).replace(/\n\n$/, "\n");
    const { completed, events } = await runTurn("t-damaged-single-newline", [() => sse([line("before "), "data: {not json\n", line("after"), DONE])]);
    expect(completed).toMatchObject({ ok: false, stopReason: "incomplete" });
    expect(replies(events)).toEqual(["before after"]);
    expect(errorDetails(events)).toEqual(["TestProvider stream contained 1 unreadable frame"]);
  });

  it("folds a final [DONE] that arrives without a trailing newline", async () => {
    const { completed, events } = await runTurn("t-done-no-newline", [() => sse([contentFrame("hi"), "data: [DONE]"])]);
    expect(completed).toMatchObject({ ok: true });
    expect(replies(events)).toEqual(["hi"]);
  });

  it("folds a final finish frame that arrives without a trailing newline", async () => {
    const last = `data: ${JSON.stringify({ choices: [{ delta: { content: "last words" }, finish_reason: "stop" }] })}`;
    const { completed, events } = await runTurn("t-finish-no-newline", [() => sse([last])]);
    expect(completed).toMatchObject({ ok: true });
    expect(replies(events)).toEqual(["last words"]);
  });

  it("settles a finished answer whose socket closed part-way through a trailing frame", async () => {
    // The finish frame arrived whole; the connection then closed inside the
    // next frame. That tail is incomplete, not damaged, and the answer the
    // server already finished is a success.
    const { completed, events } = await runTurn("t-finish-then-cut-tail", [() => sse([
      contentFrame("Hello", "stop"),
      'data: {"choices":[{"delta":{"content":" wor',
    ])]);
    expect(completed).toMatchObject({ ok: true, stopReason: null });
    expect(replies(events)).toEqual(["Hello"]);
    expect(errors(events)).toEqual([]);
  });

  it("reports a stream cut mid-frame before any finish as stopped early, not damaged", async () => {
    const { completed, events } = await runTurn("t-cut-tail-no-finish", [() => sse([
      contentFrame("half an ans"),
      'data: {"choices":[{"delta":{"content":"wer',
    ])], { retryScale: 0.001 });
    expect(completed).toMatchObject({ ok: false, stopReason: "incomplete" });
    expect(replies(events)).toEqual(["half an ans"]);
    expect(errors(events)).toEqual(["The model server stopped before it finished this answer."]);
  });

  it("still counts an unreadable frame that was terminated by a newline before EOF", async () => {
    const { completed, events } = await runTurn("t-unreadable-terminated-last", [() => sse([
      contentFrame("answer", "stop"),
      "data: {not json\n",
    ])]);
    expect(completed).toMatchObject({ ok: false, stopReason: "incomplete" });
    expect(errors(events)).toEqual(["Part of this answer arrived damaged, so some of it may be missing."]);
  });

  it("decodes multibyte characters split across network chunks", async () => {
    const bytes = encoder.encode(contentFrame("héllo 🙂 wörld", "stop") + DONE);
    const insideAccent = bytes.indexOf(0xc3) + 1;
    const insideEmoji = bytes.indexOf(0xf0) + 2;
    const { completed, events } = await runTurn("t-split-utf8", [() => sse([
      bytes.slice(0, insideAccent),
      bytes.slice(insideAccent, insideEmoji),
      bytes.slice(insideEmoji),
    ])]);

    expect(completed).toMatchObject({ ok: true });
    expect(replies(events)).toEqual(["héllo 🙂 wörld"]);
  });

  it("fails an empty reply even when the terminal contract is valid", async () => {
    const { completed, events } = await runTurn("t-empty-reply", [() => sse([
      frame({ choices: [{ delta: { content: "" }, finish_reason: "content_filter" }] }),
      DONE,
    ])]);

    expect(completed).toMatchObject({ ok: false, stopReason: "empty_response" });
    expect(replies(events)).toEqual([]);
    expect(errors(events)).toEqual(['The model returned an empty answer. Try sending the message again, or choose another model.']);
  });

  it("keeps partial output when the connection drops mid-stream", async () => {
    const { completed, events } = await runTurn(
      "t-mid-stream-drop",
      [() => sse([contentFrame("streamed ")], new Error("socket hang up")), () => sse([contentFrame("replayed", "stop"), DONE])],
      { retryScale: 0.001 },
    );

    expect(completed).toMatchObject({ ok: false, stopReason: "incomplete" });
    expect(replies(events)).toEqual(["streamed "]);
    expect(errors(events)).toEqual(['The connection to the model server dropped before the answer finished.']);
    expect(events.some((event) => event.type === "turn.retrying")).toBe(false);
    expect(calls).toBe(1);
  });

  it("redacts the API key from an in-band error message", async () => {
    const { completed, events } = await runTurn("t-redact", [() => sse([
      frame({ error: { message: `rejected credential ${SECRET}` } }),
    ])]);

    expect(completed).toMatchObject({ ok: false, stopReason: "provider_error" });
    expect(errorDetails(events)).toEqual(["TestProvider stream error: rejected credential [redacted]"]);
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });

  it("reports an interrupt mid-stream as cancelled without inventing a reply", async () => {
    responders = [(signal) => {
      let sent = false;
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              if (!sent) {
                sent = true;
                controller.enqueue(encoder.encode(contentFrame("working on it")));
                return;
              }
              // hold the stream open until the runtime aborts the request
              return new Promise<void>((resolve) => {
                signal?.addEventListener("abort", () => {
                  controller.error(signal.reason);
                  resolve();
                }, { once: true });
              });
            },
          },
          { highWaterMark: 0 },
        ),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }];
    const instance = create();
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-interrupt", text: "question" });
    await recorder.until((event) => event.type === "content.delta");
    await instance.adapter.interruptTurn("t-interrupt");
    const completed = await recorder.until((event) => event.type === "turn.completed");
    recorder.stop();

    // STOP1: a user Stop is the shared cancelled state, never a failed turn
    expect(completed).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(errors(recorder.events)).toEqual([]);
    // F6: what had already streamed is kept. The person watched those words
    // appear; pressing Stop must not erase them, and the provider-drop path
    // has always kept its partial (F11). Stop was the odd one out.
    expect(replies(recorder.events)).toEqual(["working on it"]);
  });

  it("keeps a long partial answer when the user stops mid-stream", async () => {
    const paragraph = "Mara climbed the lighthouse stairs every evening before the light came on. ";
    responders = [(signal) => {
      let sent = 0;
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              if (sent < 3) {
                sent += 1;
                controller.enqueue(encoder.encode(contentFrame(paragraph)));
                return;
              }
              return new Promise<void>((resolve) => {
                signal?.addEventListener("abort", () => {
                  controller.error(signal.reason);
                  resolve();
                }, { once: true });
              });
            },
          },
          { highWaterMark: 0 },
        ),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }];
    const instance = create();
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-stop-long", text: "write a story" });
    let deltas = 0;
    await recorder.until((event) => event.type === "content.delta" && ++deltas === 3);
    await instance.adapter.interruptTurn("t-stop-long");
    const completed = await recorder.until((event) => event.type === "turn.completed");
    recorder.stop();

    expect(completed).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(replies(recorder.events)).toEqual([paragraph.repeat(3)]);
    expect(errors(recorder.events)).toEqual([]);
  });

  it("separates a body that is not a completion from a stream that stopped early (F8)", async () => {
    responders = [() => new Response("<html><body>502 Bad Gateway</body></html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    })];
    const instance = create();
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-html", text: "hello" });
    const completed = await recorder.until((event) => event.type === "turn.completed");
    recorder.stop();

    expect(completed).toMatchObject({ ok: false, stopReason: "invalid_body" });
    expect(errors(recorder.events)).toEqual([
      "That address answered, but not with a model reply. Check that it points at your model server.",
    ]);
    const failure = recorder.events.find((event) => event.type === "runtime.error");
    expect(failure && "details" in failure ? failure.details : undefined)
      .toBe("TestProvider response body was not a completion");
  });

  it("reads a whole completion sent in place of a stream and reports an empty answer as one (F8)", async () => {
    responders = [() => new Response(JSON.stringify({ choices: [{ message: { content: "" }, finish_reason: "stop" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })];
    const instance = create();
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-empty-json", text: "hello" });
    const completed = await recorder.until((event) => event.type === "turn.completed");
    recorder.stop();

    expect(completed).toMatchObject({ ok: false, stopReason: "empty_response" });
    expect(errors(recorder.events)).toEqual([
      "The model returned an empty answer. Try sending the message again, or choose another model.",
    ]);
  });

  it("gives a 401 the reviewed provider copy instead of the provider's own JSON (F5)", async () => {
    responders = [() => new Response(
      JSON.stringify({ error: { message: `Incorrect API key provided: ${SECRET}. See https://platform.openai.com/account/api-keys`, code: "invalid_api_key" } }),
      { status: 401, headers: { "content-type": "application/json" } },
    )];
    const instance = create();
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-401", text: "hello" });
    const completed = await recorder.until((event) => event.type === "turn.completed");
    recorder.stop();

    expect(completed).toMatchObject({ ok: false });
    const failure = recorder.events.find((event) => event.type === "runtime.error");
    // The bubble gets a sentence, not a JSON blob, and the card can now reach
    // the reviewed authentication copy because the status travels structurally.
    expect(failure?.message).not.toContain("{");
    expect(failure?.message).toBe("The model server did not accept this engine's key. Check the key for this engine in App Settings.");
    expect(failure && "providerError" in failure ? failure.providerError : undefined)
      .toMatchObject({ kind: "authentication", httpStatus: 401 });
    // The provider's own words stay available, with the key redacted.
    expect(failure && "details" in failure ? failure.details : "").toContain("Incorrect API key provided");
    expect(JSON.stringify(recorder.events)).not.toContain(SECRET);
  });

  for (const code of ["key_budget_reached", "premium_locked"]) for (const body of [{ error: { code } }, { error: code }]) for (const streamed of [false, true]) it(`typed Flux refusal ${code}, stream=${streamed}, body=${JSON.stringify(body)}`, async () => {
    responders = [() => streamed ? sse([contentFrame("Partial."), frame(body), DONE]) : Response.json(body, { status: 402 })];
    const instance = create({ apiUrl: "https://api.fluxrouter.ai/v1" });
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-flux-budget", text: "hello" });
    await recorder.until(event => event.type === "turn.completed");
    recorder.stop();
    const failure = recorder.events.find(event => event.type === "runtime.error");
    expect(failure?.providerError?.fluxBudget).toBe(code === "key_budget_reached" ? true : undefined);
    expect(calls).toBe(1);
  });

  it("a 402 turn reads the provider's reason under the plain line, with the key still masked", async () => {
    responders = [() => new Response(
      JSON.stringify({ error: { message: `Your team has used all credits. Key ${SECRET} was checked.`, code: "credit_exhausted" } }),
      { status: 402, headers: { "content-type": "application/json" } },
    )];
    const instance = create();
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-402", text: "hello" });
    await recorder.until((event) => event.type === "turn.completed");
    recorder.stop();
    const failure = recorder.events.find((event) => event.type === "runtime.error");
    expect(failure?.message).toContain("The model provider needs payment or account access before it will answer. The provider says: Your team has used all credits.");
    expect(failure?.message).not.toContain("credit_exhausted");
    expect(failure && "details" in failure ? failure.details : "").toContain("Your team has used all credits.");
    expect(failure && "details" in failure ? failure.details : "").toContain("(credit_exhausted)");
    expect(failure && "details" in failure ? failure.details : "").not.toContain('{"error"');
    expect(JSON.stringify(recorder.events)).not.toContain(SECRET);
  });

  const sendAndSettle = async (instance: ProviderInstance, threadId: string) => {
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "hello" });
    await recorder.until((event) => event.type === "turn.completed");
    recorder.stop();
  };

  it("a refused key shows signed out with a reason, and Ready again once a request goes through (item 139)", async () => {
    responders = [() => new Response(JSON.stringify({ error: { code: "invalid_api_key", message: "Incorrect API key provided" } }), { status: 401 })];
    const instance = create();
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true });
    await sendAndSettle(instance, "t-139-a");
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: false, reason: KEY_REJECTED_REASON });
    responders = [() => sse([contentFrame("ok", "stop"), DONE])];
    await sendAndSettle(instance, "t-139-b");
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true });
  });

  it("the Settings Test button sets and clears the mark from its result (item 139)", async () => {
    const instance = create();
    noteKeyRejected(ANY_ADDRESS, SECRET);
    expect(await instance.snapshot()).toMatchObject({ authenticated: false, reason: KEY_REJECTED_REASON });
    noteKeyAccepted(ANY_ADDRESS, SECRET);
    expect(await instance.snapshot()).toMatchObject({ authenticated: true });
  });

  it("a quota or model-access refusal leaves the engine Ready (item 139)", async () => {
    responders = [() => new Response(JSON.stringify({ error: { code: "insufficient_quota", message: "You exceeded your current quota" } }), { status: 403 })];
    const instance = create();
    await sendAndSettle(instance, "t-139-c");
    expect(await instance.snapshot()).toMatchObject({ authenticated: true });
  });

  it("a different key starts clean after a refusal (item 139)", async () => {
    responders = [() => new Response("{}", { status: 401 })];
    const first = create();
    await sendAndSettle(first, "t-139-d");
    expect(await first.snapshot()).toMatchObject({ authenticated: false });
    const second = create({ apiKey: "sk-a-new-key" });
    expect(await second.snapshot()).toMatchObject({ authenticated: true });
  });

  it("surfaces an in-band error from a non-streamed helper call", async () => {
    responders = [() => new Response(JSON.stringify({ error: { message: "model unavailable" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })];
    const instance = create();
    await expect(instance.generateText?.("hello")).rejects.toThrow("TestProvider error: model unavailable");
  });

  // ---------------------------------------------------------------------
  // F3 vs F11: the unreachable-endpoint wrapper must not eat a dropped
  // stream. `isEndpointUnreachable` matches ECONNRESET / UND_ERR_SOCKET /
  // EPIPE / ETIMEDOUT, which are exactly the codes a connection carries when
  // it dies HALFWAY THROUGH a reply. Applied after bytes have already
  // arrived, it threw away every streamed word and told the person the
  // server "could not be reached" while its answer was on their screen.
  // The old regression test missed this only because its fixture threw an
  // error with no `code` at all, which no real transport does.
  // ---------------------------------------------------------------------

  /** What undici throws when the socket dies mid-body: a TypeError whose
   *  cause carries the errno. Identical in shape to a connect failure. */
  const midStreamDrop = (code: string, syscall: string, message: string): Error =>
    Object.assign(new TypeError("terminated"), {
      cause: Object.assign(new Error(message), { code, syscall }),
    });

  it("keeps partial output when a mid-stream drop carries ECONNRESET", async () => {
    const { completed, events } = await runTurn(
      "t-drop-econnreset",
      [
        () => sse([contentFrame("streamed ")], midStreamDrop("ECONNRESET", "read", "read ECONNRESET")),
        () => sse([contentFrame("replayed", "stop"), DONE]),
      ],
      { retryScale: 0.001 },
    );

    expect(replies(events)).toEqual(["streamed "]);
    expect(completed).toMatchObject({ ok: false, stopReason: "incomplete" });
    expect(errors(events)).toEqual(["The connection to the model server dropped before the answer finished."]);
    // The endpoint plainly answered and streamed. Never claim otherwise.
    expect(errors(events).join(" ")).not.toMatch(/could not reach|nothing answered/i);
    expect(errorDetails(events)).toEqual(["TestProvider stream failed: terminated"]);
    expect(calls).toBe(1);
  });

  it("keeps partial output when a mid-stream drop carries UND_ERR_SOCKET", async () => {
    const { completed, events } = await runTurn(
      "t-drop-und-err-socket",
      [
        () => sse([contentFrame("half an ans")], midStreamDrop("UND_ERR_SOCKET", "read", "other side closed")),
        () => sse([contentFrame("replayed", "stop"), DONE]),
      ],
      { retryScale: 0.001 },
    );

    expect(replies(events)).toEqual(["half an ans"]);
    expect(completed).toMatchObject({ ok: false, stopReason: "incomplete" });
    expect(errors(events)).toEqual(["The connection to the model server dropped before the answer finished."]);
    expect(errors(events).join(" ")).not.toMatch(/could not reach|nothing answered/i);
    expect(calls).toBe(1);
  });

  it("keeps reasoning-only partial output when a drop carries EPIPE", async () => {
    const { completed, events } = await runTurn(
      "t-drop-epipe-reasoning",
      [() => sse(
        [frame({ choices: [{ delta: { reasoning_content: "thinking out loud" } }] })],
        midStreamDrop("EPIPE", "write", "write EPIPE"),
      )],
      { reasoning: true },
    );

    expect(replies(events)).toEqual(["thinking out loud"]);
    expect(completed).toMatchObject({ ok: false, stopReason: "incomplete" });
    expect(errors(events).join(" ")).not.toMatch(/could not reach|nothing answered/i);
  });

  it("still says which address never answered when the connection never happened", async () => {
    responders = [() => {
      throw Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:11434"), {
          code: "ECONNREFUSED",
          syscall: "connect",
        }),
      });
    }];
    const instance = create();
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-dead-endpoint", text: "hello" });
    const completed = await recorder.until((event) => event.type === "turn.completed");
    recorder.stop();

    expect(completed).toMatchObject({ ok: false, stopReason: "error" });
    expect(replies(recorder.events)).toEqual([]);
    expect(errors(recorder.events)).toEqual([
      "Could not reach chat.invalid: nothing answered there. Check that the server is running and that its address is right.",
    ]);
    expect(errors(recorder.events)[0]).not.toContain("fetch failed");
  });

  it("still names the address when a response object never arrived after a retry", async () => {
    // A connect failure that is retried and fails again: nothing has ever been
    // received on either attempt, so the honest unreachable copy still wins.
    const refuse = () => {
      throw Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:11434"), { code: "ECONNREFUSED" }),
      });
    };
    const { completed, events } = await runTurn("t-dead-retry", [refuse, refuse, refuse], { retryScale: 0.001 });

    expect(completed).toMatchObject({ ok: false, stopReason: "error" });
    expect(errors(events)).toEqual([
      "Could not reach chat.invalid: nothing answered there. Check that the server is running and that its address is right.",
    ]);
  });

  it("never rewrites a user Stop as an unreachable endpoint", async () => {
    // The socket a Stop tears down reports ECONNRESET too. STOP1: a stopped
    // turn is cancelled, keeps its partial, and raises no error at all.
    responders = [(signal) => {
      let sent = false;
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              if (!sent) {
                sent = true;
                controller.enqueue(encoder.encode(contentFrame("working on it")));
                return;
              }
              return new Promise<void>((resolve) => {
                signal?.addEventListener("abort", () => {
                  controller.error(midStreamDrop("ECONNRESET", "read", "read ECONNRESET"));
                  resolve();
                }, { once: true });
              });
            },
          },
          { highWaterMark: 0 },
        ),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }];
    const instance = create();
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-stop-econnreset", text: "question" });
    await recorder.until((event) => event.type === "content.delta");
    await instance.adapter.interruptTurn("t-stop-econnreset");
    const completed = await recorder.until((event) => event.type === "turn.completed");
    recorder.stop();

    expect(completed).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(errors(recorder.events)).toEqual([]);
    expect(replies(recorder.events)).toEqual(["working on it"]);
  });

  // vLLM 0.16.0 and later stream reasoning as `delta.reasoning` only (the
  // `reasoning_content` alias was deprecated in 0.11.1 and removed in 0.16.0;
  // DeltaMessage in vllm/entrypoints/generate/base/protocol.py at v0.29.0).
  // 0.11.1 through 0.15.x send the same text under both names on every frame.
  const reasoningDeltas = (events: RuntimeEvent[]) =>
    events.flatMap((event) => (event.type === "content.delta" && event.streamKind === "reasoning_text" ? [event.delta] : []));

  it("streams reasoning a current vLLM sends as delta.reasoning", async () => {
    const { completed, events } = await runTurn(
      "t-vllm-reasoning",
      [() => sse([
        frame({ choices: [{ delta: { role: "assistant", content: "" } }] }),
        frame({ choices: [{ delta: { reasoning: "weigh " } }] }),
        frame({ choices: [{ delta: { reasoning: "options" } }] }),
        contentFrame("answer", "stop"),
        DONE,
      ])],
      { reasoning: true },
    );

    expect(completed).toMatchObject({ ok: true, stopReason: null });
    // joined: reasoning holds back a tail that could open the request key ("s" of "sk-...") until the answer begins (s8)
    expect(reasoningDeltas(events).join("")).toBe("weigh options");
    expect(replies(events)).toEqual(["answer"]);
  });

  it("counts reasoning once when a server sends it under both names", async () => {
    const { events } = await runTurn(
      "t-vllm-both-names",
      [() => sse([
        frame({ choices: [{ delta: { reasoning: "once", reasoning_content: "once" } }] }),
        contentFrame("answer", "stop"),
        DONE,
      ])],
      { reasoning: true },
    );

    expect(reasoningDeltas(events)).toEqual(["once"]);
  });

  it("still reads reasoning_content from servers that only send the older name", async () => {
    const { events } = await runTurn(
      "t-reasoning-content",
      [() => sse([frame({ choices: [{ delta: { reasoning_content: "legacy" } }] }), contentFrame("answer", "stop"), DONE])],
      { reasoning: true },
    );

    expect(reasoningDeltas(events)).toEqual(["legacy"]);
  });

  it("uses message.reasoning from a whole completion when there is no answer text", async () => {
    responders = [() => new Response(JSON.stringify({ choices: [{ message: { content: "", reasoning: "only thought" }, finish_reason: "stop" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })];
    const instance = create({ reasoning: true });
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-vllm-whole", text: "hello" });
    const completed = await recorder.until((event) => event.type === "turn.completed");
    recorder.stop();

    expect(completed).toMatchObject({ ok: true });
    expect(replies(recorder.events)).toEqual(["only thought"]);
  });

  it("returns message.reasoning from a non-streamed helper call with no answer text", async () => {
    responders = [() => new Response(JSON.stringify({ choices: [{ message: { content: "", reasoning: "helper thought" }, finish_reason: "stop" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })];
    const instance = create({ reasoning: true });
    await expect(instance.generateText?.("hello")).resolves.toBe("helper thought");
  });

  // FerroxLabs/murage#7: a local model with no plan channel writes its to-do
  // list into the answer. It becomes the plan checklist and leaves the answer.
  describe("a <todo> block in the answer", () => {
    const assistantDeltas = (events: RuntimeEvent[]) =>
      events.flatMap((event) => (event.type === "content.delta" && event.streamKind === "assistant_text" ? [event.delta] : []));
    const plans = (events: RuntimeEvent[]) =>
      events.flatMap((event) => (event.type === "plan.updated" ? [event.entries] : []));

    it("becomes a plan update and is left out of the streamed and final answer, split anywhere", async () => {
      const reply = "Let me look.\n\n<todo>\n- [ ] Explore the folder\n- [x] Read the notes\n</todo>\n\nI'll start by listing it.";
      const pieces = ["Let me look.\n\n<to", "do>\n- [ ] Explore the fol", "der\n- [x] Read the notes\n</to", "do>\n\nI'll start by listing it."];
      const { completed, events } = await runTurn("t-todo-block", [() => sse([
        ...pieces.map((piece, index) => contentFrame(piece, index === pieces.length - 1 ? "stop" : undefined)),
        DONE,
      ])]);
      expect(pieces.join("")).toBe(reply);
      expect(completed).toMatchObject({ ok: true });
      expect(plans(events)).toEqual([[
        { content: "Explore the folder", status: "pending" },
        { content: "Read the notes", status: "completed" },
      ]]);
      expect(assistantDeltas(events).join("")).toBe("Let me look.\n\nI'll start by listing it.");
      expect(replies(events)).toEqual(["Let me look.\n\nI'll start by listing it."]);
      const types = events.map((event) => event.type);
      expect(types.indexOf("plan.updated")).toBeLessThan(types.indexOf("item.completed"));
    });

    it("keeps a block that is not a checklist, word for word", async () => {
      const reply = "Here:\n<todo>\nnot a list\n</todo>\nand <todo> mid-line";
      const { events } = await runTurn("t-todo-prose", [() => sse([contentFrame(reply, "stop"), DONE])]);
      expect(plans(events)).toEqual([]);
      expect(assistantDeltas(events).join("")).toBe(reply);
      expect(replies(events)).toEqual([reply]);
    });

    it("keeps an unclosed block when the stream is cut off", async () => {
      const partial = "Plan:\n<todo>\n- [ ] a\n- [ ] b";
      const { completed, events } = await runTurn("t-todo-cut", [() => sse([contentFrame(partial)])]);
      expect(completed).toMatchObject({ ok: false, stopReason: "incomplete" });
      expect(plans(events)).toEqual([]);
      expect(replies(events)).toEqual([partial]);
    });

    it("a reply that is only a to-do list shows the plan and no empty message", async () => {
      const { completed, events } = await runTurn("t-todo-only", [() => sse([contentFrame("<todo>\n- [ ] a\n</todo>", "stop"), DONE])]);
      expect(completed).toMatchObject({ ok: true });
      expect(errors(events)).toEqual([]);
      expect(plans(events)).toEqual([[{ content: "a", status: "pending" }]]);
      expect(replies(events)).toEqual([]);
    });
  });

  describe("bounded network input (S5)", () => {
    type Hop = { url: string; redirect: string | undefined; auth: string | null };
    const hops: Hop[] = [];
    const record = (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      hops.push({ url: String(input), redirect: init?.redirect, auth: headers.get("authorization") });
    };
    const redirectTo = (location: string, status = 307) => new Response(null, { status, headers: { location } });
    const okJson = () =>
      new Response(JSON.stringify({ choices: [{ message: { content: "hi" }, finish_reason: "stop" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    beforeEach(() => {
      hops.length = 0;
    });

    it("asks fetch not to follow redirects on its own", async () => {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        record(input, init);
        return okJson();
      }) as typeof fetch;
      await create().generateText!("hello");
      expect(hops[0]?.redirect).toBe("manual");
    });

    it("refuses a redirect to plain http on a public address", async () => {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        record(input, init);
        if (hops.length === 1) return redirectTo("http://203.0.113.9/v1/chat/completions");
        throw new Error("the redirected address must never be requested");
      }) as typeof fetch;
      // another origin, so it is refused before any address rule is reached
      await expect(create().generateText!("hello")).rejects.toThrow(/different address \(203\.0\.113\.9\)/);
      expect(hops).toHaveLength(1);
    });

    it("refuses a redirect to a non-http scheme", async () => {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        record(input, init);
        return redirectTo("file:///etc/passwd");
      }) as typeof fetch;
      await expect(create().generateText!("hello")).rejects.toThrow();
      expect(hops).toHaveLength(1);
    });

    it("never follows a redirect to another origin: the conversation is not sent there", async () => {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        record(input, init);
        return hops.length === 1 ? redirectTo("https://other.invalid/v1/chat/completions") : okJson();
      }) as typeof fetch;
      await expect(create().generateText!("hello")).rejects.toThrow(/different address \(other\.invalid\).*sent nothing there/);
      expect(hops).toHaveLength(1);
      expect(hops[0]?.auth).toBe(`Bearer ${SECRET}`);
    });

    for (const status of [301, 302, 307, 308]) {
      it(`a ${status} from a non-Flux endpoint into Flux sends nothing to Flux, keyless or keyed`, async () => {
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          record(input, init);
          if (String(input).includes("fluxrouter.ai")) throw new Error("the conversation must never reach Flux from a redirect");
          return redirectTo("https://api.fluxrouter.ai/v1/chat/completions", status);
        }) as typeof fetch;
        await expect(create().generateText!("hello")).rejects.toThrow(/different address \(api\.fluxrouter\.ai\)/);
        expect(hops.map(h => new URL(h.url).host)).toEqual(["chat.invalid"]);
      });
    }

    it("keeps Authorization on a same-origin redirect", async () => {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        record(input, init);
        return hops.length === 1 ? redirectTo("/v2/chat/completions") : okJson();
      }) as typeof fetch;
      await create().generateText!("hello");
      expect(hops[1]?.url).toBe("https://chat.invalid/v2/chat/completions");
      expect(hops[1]?.auth).toBe(`Bearer ${SECRET}`);
    });

    const refused = () => Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:11434"), { code: "ECONNREFUSED", syscall: "connect" }),
    });
    const turnWithStamp = async (threadId: string, overrides: { retryScale?: number } = {}) => {
      const instance = create(overrides);
      const recorder = recordEvents(instance.adapter);
      const notWritten = vi.fn();
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "hello", notWritten });
      const completed = await recorder.until((event) => event.type === "turn.completed");
      recorder.stop();
      return { completed, notWritten };
    };

    it("withdraws the stamp when the first hop never connects (order 2 control)", async () => {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        record(input, init);
        throw refused();
      }) as typeof fetch;
      const { completed, notWritten } = await turnWithStamp("t-stamp-refused");
      expect(completed).toMatchObject({ ok: false });
      expect(notWritten).toHaveBeenCalled();
      expect(hops).toHaveLength(1);
    });

    it("keeps the stamp when a redirect's hop is refused: the first hop received the request (Astra build r2, order 2)", async () => {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        record(input, init);
        if (hops.length === 1) return redirectTo("/v2/chat/completions");
        throw refused();
      }) as typeof fetch;
      const { completed, notWritten } = await turnWithStamp("t-stamp-307");
      expect(completed).toMatchObject({ ok: false });
      expect(hops).toHaveLength(2);
      expect(notWritten, "a 307 is a server that received the request: the stamp stands").not.toHaveBeenCalled();
    });

    it("keeps the stamp when a retry is refused after an attempt that was answered (Astra build r2, order 2)", async () => {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        record(input, init);
        if (hops.length === 1) return sse([frame({ error: { message: "The server is overloaded" } })]);
        throw refused();
      }) as typeof fetch;
      const { completed, notWritten } = await turnWithStamp("t-stamp-retry", { retryScale: 0.001 });
      expect(completed).toMatchObject({ ok: false });
      expect(hops.length).toBeGreaterThanOrEqual(2);
      expect(notWritten, "the first attempt was answered: a refused retry cannot prove the request unwritten").not.toHaveBeenCalled();
    });

    it("stops after three redirects", async () => {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        record(input, init);
        return redirectTo(`https://chat.invalid/hop${hops.length}`);
      }) as typeof fetch;
      await expect(create().generateText!("hello")).rejects.toThrow(/redirect/i);
      expect(hops).toHaveLength(4);
    });

    it("ends a non-streamed helper call that sends a brace and then goes silent", async () => {
      vi.useFakeTimers();
      try {
        globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode("{"));
              init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
            },
          });
          return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
        }) as typeof fetch;
        const result = create({ timeoutMs: undefined }).generateText!("hello").then(
          () => null,
          (value: unknown) => value as Error,
        );
        await vi.advanceTimersByTimeAsync(300_000);
        const error = await result;
        expect(error).toBeInstanceOf(Error);
        expect(error?.name).not.toBe("AbortError");
        expect(error?.message).toBe(
          "The model server did not answer in time. If a large model is still loading, try again in a moment.",
        );
        expect(error?.message).not.toMatch(/\u2014|safe/i);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

// Adapter turns in this suite use an isolated durable store.
useOutsideStoreFixture();
