// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Flux memory read-back (1.0.25): an owner turn on a Flux-routed openai-chat bot reads the SAME bot space the capture wrote, through
// one memory block. The capture is the real FluxMemoryCapture over a real spaces ledger; the wire is the real openai-chat runtime
// behind the memory adapter against a stub fetch standing in for Flux (no network, no real key).
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MEMORY_REFERENCE_CLOSE, MEMORY_REFERENCE_OPEN, MEMORY_REFERENCE_PREAMBLE, type MemoryBundle } from "../shared/memory.ts";
import { ensureDirs } from "./config.ts";
import type { ProviderInstance, SendTurnInput } from "./contracts.ts";
import { createOpenAIChatRuntime } from "./drivers/openai-chat.ts";
import { clearFluxMemoryReports, setFluxExternalMemory } from "./flux-memory-envelope.ts";
import { FluxMemoryCapture, setFluxMemoryCaptureVault, type FluxCaptureDeps } from "./flux-memory-capture.ts";
import { FluxMemoryBreaker, fluxMemoryDecision, fluxMemorySettings, fluxTurnDecision, setFluxMemoryConfig, setFluxMemorySettings } from "./flux-memory-headers.ts";
import {
  fluxBotSpace, fluxKeyFingerprint, fluxKeyOff, fluxRouteProven, initializeFluxSpaces, noteFluxCaptureAccepted, noteFluxSpaceUsed, setFluxKeyOff,
} from "./flux-memory-spaces.ts";
import { decorateMemoryInstance } from "./harness/memory-adapter.ts";
import { fixtureBotFolder } from "./testing/bot-folder-fixture.ts";
import { recordEvents } from "./testing/events.ts";
import { makeFakeDriver } from "./testing/fake-driver.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import { useOutsideStoreFixture } from "./testing/outside-store-fixture.ts";

const KEY = "sk-flux-read-stub-key";
const OWNER = { botId: "b1", audience: "owner" as const, decidedOwner: true };
const item = (n: number) => `- m${n} (you said; note) ${JSON.stringify(`fact number ${n}`)}`;
const recall = [MEMORY_REFERENCE_PREAMBLE, MEMORY_REFERENCE_OPEN, item(1), MEMORY_REFERENCE_CLOSE].join("\n");
const countBlocks = (text: string) => text.split(MEMORY_REFERENCE_OPEN).length - 1;

let db: DatabaseSync;
let capturedUrls: string[];

function captureOver(over: Partial<FluxCaptureDeps> = {}): FluxMemoryCapture {
  return new FluxMemoryCapture({
    key: () => KEY,
    threadCaptures: () => true,
    userText: () => "my sister is called Ana",
    asksFirst: () => false,
    readSpace: (botId, keyFp) => { const space = fluxBotSpace(db, botId); return fluxRouteProven(db, space, keyFp) ? space : null; },
    ledger: {
      noteUsed: (threadId, botId, keyFp) => noteFluxSpaceUsed(db, threadId, botId, keyFp),
      keyOff: (keyFp) => fluxKeyOff(db, keyFp),
      setKeyOff: (keyFp, code) => setFluxKeyOff(db, keyFp, code),
      accepted: (input) => noteFluxCaptureAccepted(db, input),
      routeProven: (space, keyFp) => fluxRouteProven(db, space, keyFp),
      threadForgotten: () => {}, spaceGone: () => {}, limit: () => {},
    },
    sleep: async () => {},
    log: () => {},
    fetch: (async (url: string) => { capturedUrls.push(String(url)); return new Response(JSON.stringify({ source_id: "src-1" }), { status: 202 }); }) as typeof fetch,
    ...over,
  });
}

/** One captured turn end to end (dispatch, reply, end), so the ledger holds the proof a real capture 2xx leaves. */
async function captureOneTurn(capture: FluxMemoryCapture, threadId: string): Promise<void> {
  capture.begin({ threadId, warmIdentity: OWNER, ownerMessageId: "owner-line" });
  capture.observe({ type: "turn.started", threadId, turnId: "u1", provider: "openai-compat" } as never);
  capture.observe({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Noted: your sister is Ana.", threadId, turnId: "u1", provider: "openai-compat" } as never);
  capture.observe({ type: "turn.completed", ok: true, threadId, turnId: "u1", provider: "openai-compat" } as never);
  await Promise.all([...capture.inflight]);
}

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  initializeFluxSpaces(db);
  capturedUrls = [];
  setFluxMemorySettings({ spaces: true }); setFluxMemoryConfig(undefined); setFluxExternalMemory(true); setFluxMemoryCaptureVault(undefined);
});
afterEach(() => { db.close(); setFluxMemorySettings({}); setFluxMemoryConfig(undefined); setFluxExternalMemory(undefined); setFluxMemoryCaptureVault(undefined); });

describe("the read space (dispatch stamp)", () => {
  it("is the bot space the capture wrote, once the route is proven by a capture 2xx", async () => {
    const capture = captureOver();
    expect(capture.readSpace({ threadId: "t1", warmIdentity: OWNER })).toBeUndefined(); // nothing captured yet: route not proven
    await captureOneTurn(capture, "t1");
    const space = capture.readSpace({ threadId: "t2", warmIdentity: OWNER });
    expect(space).toBe(fluxBotSpace(db, "b1"));
    expect(capturedUrls).toHaveLength(1);
    expect(capturedUrls[0]).toContain(encodeURIComponent(space!));
  });

  it("is nothing for a key Flux turned off after a 409 (a pasted key)", async () => {
    const capture = captureOver();
    await captureOneTurn(capture, "t1");
    setFluxKeyOff(db, fluxKeyFingerprint(KEY), "memory_account_not_enabled");
    expect(capture.readSpace({ threadId: "t2", warmIdentity: OWNER })).toBeUndefined();
  });

  // one row per gate that keeps a turn off Flux memory: each must yield no read space although the route is proven
  const gates: Array<[string, Partial<FluxCaptureDeps>, Partial<Parameters<FluxMemoryCapture["readSpace"]>[0]>, () => void]> = [
    ["guest audience", {}, { warmIdentity: { botId: "b1", audience: "non-owner", decidedOwner: false } }, () => {}],
    ["owner not proven", {}, { warmIdentity: { botId: "b1", audience: "owner", decidedOwner: false } }, () => {}],
    ["background", {}, { background: true }, () => {}],
    ["prewarm", {}, { prewarm: true }, () => {}],
    ["engine command", {}, { engineCommand: {} as never }, () => {}],
    ["asks first", { asksFirst: () => true }, {}, () => {}],
    ["learning paused", { botCaptures: () => false }, {}, () => {}],
    ["thread not captured", { threadCaptures: () => false }, {}, () => {}],
    ["no key", { key: () => null }, {}, () => {}],
    ["kill switch", {}, {}, () => setFluxMemorySettings({ killSwitch: true })],
    ["use Flux memory off", {}, {}, () => setFluxExternalMemory(false)],
    ["owner memory gated off", {}, {}, () => setFluxMemorySettings({ ownerMemory: "off" })],
  ];
  it.each(gates)("is nothing: %s", async (_name, deps, turn, arm) => {
    const capture = captureOver(deps);
    await captureOneTurn(captureOver(), "t1"); // proves the route with the ungated capture
    arm();
    expect(capture.readSpace({ threadId: "t2", warmIdentity: OWNER, ...turn })).toBeUndefined();
  });
});

describe("the wire: read header, envelope, one block", () => {
  const instances: ProviderInstance[] = [];
  let previousFetch: typeof globalThis.fetch;
  let sent: Array<{ body: Record<string, unknown>; headers: Headers }> = [];

  beforeEach(() => {
    ensureDirs();
    clearFluxMemoryReports();
    previousFetch = globalThis.fetch;
    sent = [];
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      sent.push({ body: JSON.parse(String(init?.body)) as Record<string, unknown>, headers: new Headers(init?.headers) });
      const frames = `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
      return new Response(frames, { status: 200, headers: { "content-type": "text/event-stream", "x-flux-memory": "flux" } });
    }) as typeof fetch;
  });
  afterEach(async () => {
    globalThis.fetch = previousFetch;
    for (const instance of instances.splice(0)) await instance.dispose();
  });

  const route = { connectionId: "c1", preset: "flux" as const, protocol: "openai" as const, baseUrl: "https://api.fluxrouter.ai/v1", apiKey: KEY, model: "flux-auto", revision: "r1" };

  const send = async (extra: Partial<SendTurnInput>, threadId: string) => {
    const raw = createOpenAIChatRuntime({
      input: { instanceId: "compat-test", displayName: "Compat", environment: {}, enabled: true, config: {} },
      driverKind: "openai-compat", apiKey: "unused", apiUrl: "https://chat.invalid/v1",
      models: () => ({ default: "flux-auto", options: [{ id: "flux-auto", label: "Flux auto" }] }),
      requestBody: (model, messages, stream) => ({ model, messages, stream }),
      httpErrorLabel: "Test", missingKeyError: "missing key", unavailableReason: "no key", timeoutMs: 10_000, includeUsageInCompleted: true,
      nativeLog: { source: "test.chat.completions", outgoing: (_t, messages, model) => ({ model, messages }), incoming: ({ text, usage }) => ({ text, usage }) },
    });
    const live = decorateMemoryInstance(raw);
    instances.push(live);
    const recorder = recordEvents(live.adapter);
    const memoryContext = { bundleId: "b1", text: recall, policyRevision: 1, deletionEpoch: 0, tokenCount: 1, recordVersions: [], sourceVersions: [] } as MemoryBundle;
    await live.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "question", providerRoute: route, warmIdentity: OWNER, memoryContext, ...extra });
    await recorder.until((event) => event.type === "turn.completed");
    recorder.stop();
    const request = sent.at(-1)!;
    return { request, prompt: JSON.stringify(request.body.messages), metadata: (request.body.metadata ?? {}) as { flux_memory?: { enabled: boolean; request_id: string; new_message_indices: number[]; required: boolean } } };
  };

  it("one switch recalls the saved sentence on a fresh runtime given the same bot space", async () => {
    setFluxMemorySettings({});
    const store = new Map<string, string>();
    const capture = captureOver({
      userText: () => "The paint was amaranth.",
      fetch: async (url, init) => {
        const space = decodeURIComponent(new URL(String(url)).pathname.split("/")[4]!);
        const headers = new Headers(init?.headers);
        const event = JSON.parse(String(init?.body));
        if (headers.get("idempotency-key") !== event.client_event_id) return new Response(null, { status: 400 });
        store.set(headers.get("authorization") + "/" + space, event.text);
        return Response.json({ source_id: "src-1" }, { status: 202 });
      },
    });
    await captureOneTurn(capture, "first");
    const space = capture.readSpace({ threadId: "first", warmIdentity: OWNER })!;
    expect(space).toMatch(/^bot:[0-9a-f]{64}$/);
    db.close();
    db = new DatabaseSync(":memory:");
    initializeFluxSpaces(db);
    expect(fluxBotSpace(db, "b1")).not.toBe(space);
    expect(captureOver().readSpace({ threadId: "second", warmIdentity: OWNER })).toBeUndefined();

    const model: string[] = [];
    const router = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body));
      const saved = store.get(headers.get("authorization") + "/" + headers.get("x-flux-memory-read"));
      if (saved && body.metadata?.flux_memory?.enabled && headers.get("x-flux-memory-inject") !== "off")
        body.messages.unshift({ role: "system", content: saved });
      model.push(JSON.stringify(body.messages));
      return router(url, init);
    };
    await send({ memoryContext: undefined, text: "Which colour?" }, "second");
    const { prompt } = await send({ memoryContext: undefined, text: "Which colour?", fluxReadSpaces: [space] }, "bound");
    expect(prompt).not.toContain("amaranth");
    expect(model).toEqual([expect.not.stringContaining("amaranth"), expect.stringContaining("The paint was amaranth.")]);
  });

  it("an owner turn with a stamped space sends x-flux-memory-read = the capture's bot space and the live envelope; with no receipt yet Murage's recall stays", async () => {
    const capture = captureOver();
    await captureOneTurn(capture, "t1");
    const space = fluxBotSpace(db, "b1");
    expect(fluxRouteProven(db, space, fluxKeyFingerprint(KEY))).toBe(true);
    const { request, metadata, prompt } = await send({ fluxReadSpaces: [space] }, "t2");
    expect(request.headers.get("x-flux-memory-read")).toBe(space);
    expect(request.headers.get("x-flux-memory-space")).toBeNull();
    expect(request.headers.get("x-flux-memory-inject")).toBeNull();
    expect(metadata.flux_memory?.enabled).toBe(true);
    expect(metadata.flux_memory?.required).toBe(false);
    expect(countBlocks(prompt)).toBe(1);
  });

  it("no stamp (route not proven, pasted key): no read header, no envelope, Murage's recall in the prompt once", async () => {
    const { request, metadata, prompt } = await send({}, "t3");
    expect(request.headers.get("x-flux-memory-read")).toBeNull();
    expect(metadata.flux_memory).toBeUndefined();
    expect(countBlocks(prompt)).toBe(1);
  });

  it("a guest turn with a stamped space still sends no read header and keeps the one local block", async () => {
    const { request, prompt } = await send({ fluxReadSpaces: [fluxBotSpace(db, "b1")], warmIdentity: { botId: "b1", audience: "non-owner" } }, "t4");
    expect(request.headers.get("x-flux-memory-read")).toBeNull();
    expect(countBlocks(prompt)).toBe(1);
  });
});

describe("CLI engines and the breaker", () => {
  const space = `bot:${"a".repeat(64)}`;
  it("a CLI engine turn (no stamp: index.ts stamps only a fluxEnvelope driver) sends no read header", () => {
    expect(fluxTurnDecision({ warmIdentity: OWNER }).headers["x-flux-memory-read"]).toBeUndefined();
  });
  it("the stamp is what puts the read header on a turn", () => {
    expect(fluxTurnDecision({ warmIdentity: OWNER, fluxReadSpaces: [space] }).headers["x-flux-memory-read"]).toBe(space);
  });
  it("an open breaker (inject off) drops the read header", () => {
    const breaker = new FluxMemoryBreaker();
    for (let i = 0; i < 20; i++) { breaker.record({ firstTokenMs: 3000, injectOn: true }); breaker.record({ firstTokenMs: 100, injectOn: false }); }
    expect(breaker.isOpen()).toBe(true);
    const decision = fluxMemoryDecision({ audience: "owner", spaces: { write: null, read: [space] } }, { breaker });
    expect(decision.headers["x-flux-memory-inject"]).toBe("off");
    expect(decision.headers["x-flux-memory-read"]).toBeUndefined();
  });
  it("read-back follows the owner switch and respects config and environment overrides", () => {
    setFluxMemorySettings({});
    expect(fluxMemorySettings({}).spaces).toBe(true);
    setFluxExternalMemory(false);
    expect(fluxMemorySettings({}).spaces).toBe(false);
    setFluxExternalMemory(true);
    setFluxMemoryConfig({ spaces: false });
    expect(fluxMemorySettings({}).spaces).toBe(false);
    expect(fluxMemorySettings({ MURAGE_FLUX_MEMORY_SPACES: "1" }).spaces).toBe(true);
    setFluxMemoryConfig({ spaces: true });
    expect(fluxMemorySettings({ MURAGE_FLUX_MEMORY_SPACES: "off" }).spaces).toBe(false);
    expect(fluxMemorySettings({}).spaces).toBe(true);
  });
});

// The production funnel: ProviderRegistry decorates every live instance with the memory adapter, which is where the stamp is kept or
// dropped per driver. A driver that does not send the envelope (every CLI engine) never sees the read space and keeps the local block.
describe("the registry's memory adapter decides who reads back", () => {
  const route = { connectionId: "c1", preset: "flux" as const, protocol: "openai" as const, baseUrl: "https://api.fluxrouter.ai/v1", apiKey: KEY, model: "flux-auto", revision: "r1" };
  const space = `bot:${"b".repeat(64)}`;
  const bundle = { bundleId: "b1", text: recall, policyRevision: 1, deletionEpoch: 0, tokenCount: 1, recordVersions: [], sourceVersions: [] } as MemoryBundle;

  async function driverTurn(envelopeDriver: boolean, extra: Partial<SendTurnInput>): Promise<SendTurnInput> {
    const fake = makeFakeDriver({ kind: "fake" });
    const captured: SendTurnInput[] = [];
    const create = fake.driver.create;
    fake.driver.create = async (input) => {
      const live = await create(input);
      if (envelopeDriver) Object.assign(live.adapter.capabilities, { fluxEnvelope: true });
      live.adapter.sendTurn = async (turn) => { captured.push(turn); return { turnId: "turn" }; };
      return live;
    };
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ instance: { driver: "fake" } });
    await registry.get("instance")!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-reg", text: "question", providerRoute: route, warmIdentity: OWNER, memoryContext: bundle, ...extra });
    return captured[0]!;
  }

  it("a driver without the envelope (a CLI engine): the stamp is dropped, no read header can be built, one local block", async () => {
    const turn = await driverTurn(false, { fluxReadSpaces: [space] });
    expect(turn.fluxReadSpaces).toBeUndefined();
    expect(turn.fluxMemory).toBeUndefined();
    expect(countBlocks(turn.text)).toBe(1);
    expect(fluxTurnDecision(turn).headers["x-flux-memory-read"]).toBeUndefined();
  });

  it("an envelope driver with a stamp: the stamp and the envelope reach the driver; with no receipt yet Murage's recall stays", async () => {
    const turn = await driverTurn(true, { fluxReadSpaces: [space] });
    expect(turn.fluxReadSpaces).toEqual([space]);
    expect(turn.fluxMemory?.enabled).toBe(true);
    expect(countBlocks(turn.text)).toBe(1);
    expect(fluxTurnDecision(turn).headers["x-flux-memory-read"]).toBe(space);
  });

  it("read-back switched off (spaces off, the operator's escape hatch): no stamp survives, no envelope, Murage's recall stays in the prompt", async () => {
    setFluxMemorySettings({ spaces: false });
    const turn = await driverTurn(true, { fluxReadSpaces: [space] });
    expect(turn.fluxMemory).toBeUndefined();
    expect(turn.fluxReadSpaces).toBeUndefined();
    expect(countBlocks(turn.text)).toBe(1);
  });

  it("an envelope driver with no stamp (route not proven, pasted key): no envelope, Murage's recall stays in the prompt as before", async () => {
    const turn = await driverTurn(true, {});
    expect(turn.fluxMemory).toBeUndefined();
    expect(turn.fluxReadSpaces).toBeUndefined();
    expect(countBlocks(turn.text)).toBe(1);
  });
});

useOutsideStoreFixture();

it.each(["codex", "pi", "antigravity"])("a recalled turn checks serialized bytes on %s", async kind => {
  const { bindEngineWireFence } = await import("./drivers/engine-wire.ts");
  const serialize = kind === "codex" ? (await import("./drivers/codex.ts")).serializeCodexInput :
    kind === "pi" ? (await import("./drivers/pi.ts")).serializePiInput : (await import("./drivers/antigravity.ts")).serializeAntigravityInput;
  db.exec("CREATE TABLE messages(thread_id,id,role,text); INSERT INTO messages VALUES('first','owner-line','user','my sister is called Ana')");
  await captureOneTurn(captureOver(), "first");
  const capture = captureOver({
    recalled: () => true, pairAnswer: (pair, request) => pair.botId === OWNER.botId && pair.threadId === "first" && pair.messageId === "owner-line" && pair.turnId === "u1" && request === "second" ? "allowed" : "refused",
    fetch: async () => Response.json({ results: [{ source_id: "src-1", text: "Archived shade 界" }] }),
  });
  let bytes = 0;
  const beforeSubmit = () => {};
  bindEngineWireFence(beforeSubmit, n => { bytes = n; }, (_wire, write) => write());
  const memoryContext = { bundleId: "b1", text: "", policyRevision: 1, deletionEpoch: 0, tokenCount: 0, recordVersions: [], sourceVersions: [] };
  const input = { threadId: "second", text: "Which shade?", warmIdentity: OWNER, memoryContext, beforeSubmit };
  expect(capture.begin(input)).toBe(true);
  const turn = { ...input, ...await capture.prepareRecall(input, 20480, db) };
  expect(turn.memoryContext.text).toContain("Archived shade");
  const message = turn.memoryContext.text + turn.text;
  const frame = kind === "codex" ? { method: "turn/start", params: { input: [{ type: "text", text: message }] } } :
    kind === "pi" ? { type: "prompt", message } : { event: "user", message: { content: message } };
  const wire = serialize(frame, turn.beforeSubmit);
  expect(bytes).toBe(Buffer.byteLength(wire));
});

it("what Flux remembers joins the chat's own history of the turn, in the one frame", async () => {
  db.exec("CREATE TABLE messages(thread_id,id,role,text); INSERT INTO messages VALUES('first','owner-line','user','my sister is called Ana')");
  await captureOneTurn(captureOver(), "first");
  const capture = captureOver({
    pairAnswer: () => "allowed", recalled: () => true,
    // the test runs before and after this chat's history was kept
    ...{ privateSource: () => true },
    fetch: async () => Response.json({ results: [{ source_id: "src-1", text: "Archived shade" }] }),
  });
  const evidence = [{ kind: "source", pinned: false, evidence: [{ sourceId: "message:second:early" }] }];
  const memoryContext = { bundleId: "b1", text: recall, policyRevision: 1, deletionEpoch: 0, tokenCount: 1, sourceVersions: [],
    recordVersions: [{ id: "r1", version: 1 }], evidence, pinned: [], identity: [] } as unknown as MemoryBundle;
  const input = { threadId: "second", text: "Which shade?", warmIdentity: OWNER, memoryContext };
  expect(capture.begin(input)).toBe(true);
  const { text } = { ...input, ...await capture.prepareRecall(input, 20480, db) }.memoryContext;
  expect({ history: text.includes(item(1)), flux: text.includes("Archived shade"), frames: countBlocks(text), closed: text.endsWith("\n" + MEMORY_REFERENCE_CLOSE) })
    .toEqual({ history: true, flux: true, frames: 1, closed: true });
});

it("only a line that fits the prompt becomes a source of the turn", async () => {
  db.exec("CREATE TABLE messages(thread_id,id,role,text)");
  await captureOneTurn(captureOver(), "first");
  const space = fluxBotSpace(db, OWNER.botId);
  noteFluxCaptureAccepted(db, { threadId: "first", botId: OWNER.botId, keyFp: fluxKeyFingerprint(KEY), space, tag: "", sourceId: "src-long", messageId: "long-line", turnId: "u2" });
  const sources: string[] = [];
  const capture = captureOver({
    pairAnswer: () => "allowed", recalled: (_thread, lines) => { sources.push(...lines.map(line => line.messageId)); return true; },
    fetch: async () => Response.json({ results: [{ source_id: "src-long", text: "Long shade " + "x".repeat(30_000) }, { source_id: "src-1", text: "Archived shade" }] }),
  });
  const memoryContext = { bundleId: "b1", text: "", policyRevision: 1, deletionEpoch: 0, tokenCount: 0, recordVersions: [], sourceVersions: [] };
  const input = { threadId: "second", text: "Which shade?", warmIdentity: OWNER, memoryContext };
  expect(capture.begin(input)).toBe(true);
  const { text } = { ...input, ...await capture.prepareRecall(input, 20480, db) }.memoryContext;
  expect({ short: text.includes("Archived shade"), long: text.includes("Long shade"), sources }).toEqual({ short: true, long: false, sources: ["owner-line"] });
});
