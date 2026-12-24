import { useOutsideStoreFixture } from "./testing/outside-store-fixture.ts";
import { fixtureBotFolder } from "./testing/bot-folder-fixture.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Flux memory envelope (lane 2.2): shape, 8 KB item-boundary cut, sha256, one memory block per turn
// in every case, response header read and recorded. The wire runs through the real openai-chat
// runtime behind the memory adapter against a stub fetch standing in for Flux (no real key).

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MEMORY_REFERENCE_CLOSE, MEMORY_REFERENCE_OPEN, MEMORY_REFERENCE_PREAMBLE, type MemoryBundle } from "../shared/memory.ts";
import { ensureDirs } from "./config.ts";
import type { ProviderInstance, SendTurnInput } from "./contracts.ts";
import { createOpenAIChatRuntime } from "./drivers/openai-chat.ts";
import {
  buildFluxMemoryEnvelope, clearFluxMemoryReports, fluxEnvelopeApplies, fluxEnvelopeForMessages,
  fluxExternalMemoryOn, fluxMemoryReportFor, fluxMemorySettingState, readFluxMemoryReceipt, setFluxExternalMemory,
} from "./flux-memory-envelope.ts";
import { assertNoForbiddenFluxHeaders, fluxMemoryDecision, setFluxMemorySettings } from "./flux-memory-headers.ts";
import { decorateMemoryInstance } from "./harness/memory-adapter.ts";
import { recordEvents } from "./testing/events.ts";

const item = (n: number, text = `fact number ${n}`) => `- m${n} (you said; note) ${JSON.stringify(text)}`;
const block = (items: string[]) => [MEMORY_REFERENCE_PREAMBLE, MEMORY_REFERENCE_OPEN, ...items, MEMORY_REFERENCE_CLOSE].join("\n");
const countBlocks = (text: string) => text.split(MEMORY_REFERENCE_OPEN).length - 1;

// The live Flux contract (board :12391): Flux answers 422 to mode / fallback_recall, so Murage no longer cuts its recall into the
// envelope (the old "recall cut" cases went with it); its recall stays in the prompt, and the receipt is recorded.
describe("live envelope", () => {
  it("is enabled, carries the turn's request_id and required:false, and nothing else", () => {
    expect(buildFluxMemoryEnvelope("req-1")).toEqual({ enabled: true, request_id: "req-1", new_message_indices: [], required: false });
  });
  it("names the newest user message of the request it rides on", () => {
    const envelope = buildFluxMemoryEnvelope("req-2");
    const messages = [{ role: "system" }, { role: "user" }, { role: "assistant" }, { role: "user" }, { role: "assistant" }, { role: "tool" }];
    expect(fluxEnvelopeForMessages(envelope, messages)).toEqual({ enabled: true, request_id: "req-2", new_message_indices: [3], required: false });
    expect(fluxEnvelopeForMessages(envelope, [{ role: "system" }]).new_message_indices).toEqual([]);
  });
});

describe("switch and response headers", () => {
  beforeEach(() => { setFluxMemorySettings({}); setFluxExternalMemory(true); });
  afterEach(() => setFluxExternalMemory(undefined));
  const route = { baseUrl: "https://api.fluxrouter.ai/v1", apiKey: "sk-flux-test" };
  it("is off until the owner saves it on (H06, Sean 12-01), on when saved on, off when saved off", () => {
    setFluxExternalMemory(undefined);
    expect(fluxExternalMemoryOn()).toBe(false);
    expect(fluxEnvelopeApplies({ providerRoute: route }, { driverCarries: true })).toBe(false);
    setFluxExternalMemory(true);
    expect(fluxExternalMemoryOn()).toBe(true);
    expect(fluxEnvelopeApplies({ providerRoute: route }, { driverCarries: true })).toBe(true);
    setFluxExternalMemory(false);
    expect(fluxEnvelopeApplies({ providerRoute: route }, { driverCarries: true })).toBe(false);
  });
  it("Settings shows it on only with a Flux key: off with no key, off again once the key is removed", () => {
    expect(fluxMemorySettingState(false)).toEqual({ external: false, keyPresent: false });
    expect(fluxMemorySettingState(true)).toEqual({ external: true, keyPresent: true });
    expect(fluxMemorySettingState(false)).toEqual({ external: false, keyPresent: false });
    setFluxExternalMemory(false);
    expect(fluxMemorySettingState(true)).toEqual({ external: false, keyPresent: true });
  });
  it("the switch drives the header decision: off means capture off and inject off on the owner's turn", () => {
    const owner = { audience: "owner" as const };
    expect(fluxMemoryDecision(owner)).toMatchObject({ capture: "on", inject: "on", reason: "owner" });
    setFluxExternalMemory(false);
    expect(fluxMemoryDecision(owner)).toMatchObject({ capture: "off", inject: "off", reason: "external-off" });
    expect(fluxMemoryDecision(owner).headers).toEqual({ "x-flux-memory-app": "murage", "x-flux-memory-capture": "off", "x-flux-memory-inject": "off" });
  });
  it("with no Flux key nothing is sent: no envelope on a keyless route", () => {
    expect(fluxEnvelopeApplies({ providerRoute: { ...route, apiKey: "" } }, { driverCarries: true })).toBe(false);
  });
  it("needs a key, a Flux host and a carrying driver", () => {
    expect(fluxEnvelopeApplies({ providerRoute: route }, { driverCarries: true, hasKey: false })).toBe(false);
    expect(fluxEnvelopeApplies({ providerRoute: { baseUrl: "https://api.openai.com/v1", apiKey: "k" } }, { driverCarries: true })).toBe(false);
    expect(fluxEnvelopeApplies({ providerRoute: route }, { driverCarries: false })).toBe(false);
    expect(fluxEnvelopeApplies({ providerRoute: route, engineCommand: {} }, { driverCarries: true })).toBe(false);
    expect(fluxEnvelopeApplies({}, { driverCarries: true })).toBe(false);
  });
  it("reads the x-flux-memory-receipt header: flux only on memory_injected", () => {
    const receipt = (rows: unknown[]) => new Headers({ "x-flux-memory-receipt": JSON.stringify({ status: "completed", receipts: rows }) });
    expect(readFluxMemoryReceipt(receipt([{ status: "memory_injected" }, { status: "captured", operation_id: "op" }]))).toEqual({ source: "flux" });
    expect(readFluxMemoryReceipt(receipt([{ status: "no_memory", code: "memory_account_not_enabled" }]))).toEqual({ source: "none", reason: "memory_account_not_enabled" });
    expect(readFluxMemoryReceipt(receipt([{ status: "no_memory" }]))).toEqual({ source: "none" });
    expect(readFluxMemoryReceipt(new Headers({ "x-flux-memory-receipt": "not json" }))).toBeUndefined();
    expect(readFluxMemoryReceipt(new Headers({ "x-flux-memory": "flux" }))).toBeUndefined();
    expect(readFluxMemoryReceipt(new Headers())).toBeUndefined();
  });
  it("the response header name is still never sent", () => {
    expect(() => assertNoForbiddenFluxHeaders({ "x-flux-memory": "flux" })).toThrow();
  });
});

describe("wire: openai-chat behind the memory adapter", () => {
  const instances: ProviderInstance[] = [];
  let previousFetch: typeof globalThis.fetch;
  let sent: Array<{ url: string; body: Record<string, unknown>; headers: Headers }> = [];
  let answerHeaders: Record<string, string> = {};

  beforeEach(() => {
    ensureDirs();
    clearFluxMemoryReports();
    setFluxExternalMemory(true);
    setFluxMemorySettings({ spaces: true }); // read-back is opt-in until Flux confirms the envelope
    previousFetch = globalThis.fetch;
    sent = [];
    answerHeaders = {};
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown>, headers: new Headers(init?.headers) });
      const frames = `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
      return new Response(frames, { status: 200, headers: { "content-type": "text/event-stream", ...answerHeaders } });
    }) as typeof fetch;
  });
  afterEach(async () => {
    globalThis.fetch = previousFetch;
    setFluxExternalMemory(undefined);
    for (const instance of instances.splice(0)) await instance.dispose();
  });

  const fluxRoute = { connectionId: "c1", preset: "flux" as const, protocol: "openai" as const, baseUrl: "https://api.fluxrouter.ai/v1", apiKey: "sk-flux-stub", model: "flux-auto", revision: "r1" };
  const otherRoute = { ...fluxRoute, preset: "openai" as const, baseUrl: "https://api.openai.com/v1", apiKey: "sk-other-stub", model: "gpt-stub" };

  const owner = { botId: "b1", audience: "owner" as const, decidedOwner: true };
  const turn = async (recall: string, providerRoute: typeof fluxRoute | typeof otherRoute, threadId = "t-flux-env", warmIdentity: NonNullable<SendTurnInput["warmIdentity"]> = owner) => {
    const raw = createOpenAIChatRuntime({
      input: { instanceId: "compat-test", displayName: "Compat", environment: {}, enabled: true, config: {} },
      driverKind: "openai-compat",
      apiKey: "unused",
      apiUrl: "https://chat.invalid/v1",
      models: () => ({ default: "flux-auto", options: [{ id: "flux-auto", label: "Flux auto" }] }),
      requestBody: (model, messages, stream) => ({ model, messages, stream }),
      httpErrorLabel: "Test",
      missingKeyError: "missing key",
      unavailableReason: "no key",
      timeoutMs: 10_000,
      includeUsageInCompleted: true,
      nativeLog: { source: "test.chat.completions", outgoing: (_t, messages, model) => ({ model, messages }), incoming: ({ text, usage }) => ({ text, usage }) },
    });
    const live = decorateMemoryInstance(raw);
    instances.push(live);
    const recorder = recordEvents(live.adapter);
    const memoryContext = recall
      ? ({ bundleId: "b1", text: recall, policyRevision: 1, deletionEpoch: 0, tokenCount: 1, recordVersions: [], sourceVersions: [] } as MemoryBundle)
      : undefined;
    await live.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "question", providerRoute, warmIdentity, fluxReadSpaces: [`bot:${"c".repeat(64)}`], ...(memoryContext ? { memoryContext } : {}) });
    await recorder.until((event) => event.type === "turn.completed");
    recorder.stop();
    const request = sent.at(-1)!;
    const prompt = JSON.stringify(request.body.messages);
    return { request, prompt, metadata: (request.body.metadata ?? {}) as { flux_memory?: { enabled: boolean; request_id: string; new_message_indices: number[]; required: boolean } } };
  };

  // 1.0.25 read-back on the live contract: openai-chat sends the envelope with the read header. Murage's own recall stays in the prompt
  // on every turn (fail-closed: the receipt comes only with the answer); Murage never adds a copy of Flux's injected block.
  const receiptOf = (rows: unknown[]) => ({ "x-flux-memory-receipt": JSON.stringify({ status: "completed", receipts: rows }) });
  it("default-on with a key and no receipt yet: the live envelope, and Murage's recall stays as the one block", async () => {
    const { metadata, prompt, request } = await turn(block([item(1), item(2)]), fluxRoute);
    const messages = request.body.messages as Array<{ role: string }>;
    expect(metadata.flux_memory).toEqual({ enabled: true, request_id: expect.any(String), new_message_indices: [messages.map(m => m.role).lastIndexOf("user")], required: false });
    expect(countBlocks(prompt)).toBe(1);
  });

  it("the receipt is recorded for the turn, and a memory_injected receipt never takes Murage's block off a later turn", async () => {
    answerHeaders = receiptOf([{ status: "memory_injected" }]);
    const first = await turn(block([item(1)]), fluxRoute, "t-flux-src");
    expect(countBlocks(first.prompt)).toBe(1);
    expect(fluxMemoryReportFor("t-flux-src")?.source).toBe("flux");
    answerHeaders = receiptOf([{ status: "no_memory" }]);
    const second = await turn(block([item(2)]), fluxRoute, "t-flux-src");
    expect(countBlocks(second.prompt)).toBe(1);
    expect(fluxMemoryReportFor("t-flux-src")?.source).toBe("none");
  });

  it("empty recall: the live envelope, nothing injected", async () => {
    const { metadata, prompt } = await turn("", fluxRoute, "t-empty");
    expect(metadata.flux_memory?.enabled).toBe(true);
    expect(countBlocks(prompt)).toBe(0);
  });

  it("external off: no envelope, no Flux capture or inject, local injection, exactly one block", async () => {
    setFluxExternalMemory(false);
    const { request, metadata, prompt } = await turn(block([item(1)]), fluxRoute, "t-off");
    expect(metadata.flux_memory).toBeUndefined();
    expect(request.headers.get("x-flux-memory-capture")).toBe("off");
    expect(request.headers.get("x-flux-memory-inject")).toBe("off");
    expect(countBlocks(prompt)).toBe(1);
  });

  it("external on (the default with a key): the owner's turn says capture off (explicit-only) and sends no inject off", async () => {
    const { request } = await turn(block([item(1)]), fluxRoute, "t-on-headers");
    expect(request.headers.get("x-flux-memory-capture")).toBe("off");
    expect(request.headers.get("x-flux-memory-inject")).toBeNull();
  });

  it("a non-owner audience (the 1.0.2 headers say inject off): no envelope, local injection, exactly one block", async () => {
    const { metadata, prompt } = await turn(block([item(1)]), fluxRoute, "t-guest", { botId: "b1", audience: "non-owner" });
    expect(metadata.flux_memory).toBeUndefined();
    expect(countBlocks(prompt)).toBe(1);
  });

  it("non-Flux route: no envelope, local injection, exactly one block", async () => {
    const { request, metadata, prompt } = await turn(block([item(1)]), otherRoute, "t-other");
    expect(request.url).toContain("api.openai.com");
    expect(metadata.flux_memory).toBeUndefined();
    expect(countBlocks(prompt)).toBe(1);
  });
});

// Adapter turns in this suite use an isolated durable store.
useOutsideStoreFixture();
