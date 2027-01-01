import { describe, expect, it } from "vitest";

import { CALL_BUDGET_STOP, isBudgetFailure, plainFailure } from "./voice-host";

describe("an engine failure, said on a call", () => {
  it.each([
    [
      "API error (status 429 Too Many Requests): subscription:free-usage-exhausted: You've used all the included free usage for model grok-4.7 for now. Usage resets…\nA",
      "You've used all the included free usage for model grok-4.7 for now.",
    ],
    ["error: Grok CLI is not signed in: run `grok login` in a terminal", "Grok CLI is not signed in: run grok login in a terminal"],
    ["This bot's model needs an AI provider connected first. Open Settings → Models to connect one.", "This bot's model needs an AI provider connected first."],
    ["", "The engine reported an error."],
  ])("%s", (details, said) => {
    expect(plainFailure(details)).toBe(said);
  });
});

describe("server-owned brief selection", () => {
  it("submits the reply identity without a client-selected raw paragraph", async () => {
    const { vi } = await import("vitest");
    const { hostTurn } = await import("./voice-host");
    const fetchMock = vi.fn(async () => new Response('data: {"type":"audio","callSessionId":"call","threadId":"thread","replyId":"selected"}\n\n'));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const events: unknown[] = [];
      await hostTurn("bot", { text: "", brief: true, replyId: "engine", threadId: "thread", history: [] }, event => events.push(event));
      const body = JSON.parse((fetchMock.mock.calls as unknown as Array<[string, { body: string }]>)[0][1].body);
      expect(body).toEqual({ text: "", brief: true, replyId: "engine", threadId: "thread", history: [] });
      expect(events).toEqual([{ type: "audio", callSessionId: "call", threadId: "thread", replyId: "selected" }]);
    } finally { vi.unstubAllGlobals(); }
  });
});

describe("the host request body", () => {
  it("a 1:1 turn sends no groupId key at all, and a room turn sends it", async () => {
    const { vi } = await import("vitest");
    const { hostTurn } = await import("./voice-host");
    const fetchMock = vi.fn(async () => new Response(null, { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await hostTurn("moss", { text: "hi", history: [] }, () => undefined);
      await hostTurn("moss", { text: "hi", history: [], groupId: "g1", roomHeard: [] }, () => undefined);
      const calls = fetchMock.mock.calls as unknown as Array<[string, { body: string }]>;
      const one = JSON.parse(calls[0][1].body);
      expect("groupId" in one).toBe(false);
      expect("roomHeard" in one).toBe(false);
      expect(JSON.parse(calls[1][1].body).groupId).toBe("g1");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("a turn that failed for the key's budget ends the call (VOICE-402-STOP)", () => {
  it.each([
    "error: API error (status 402 Payment Required): Key budget exceeded",
    "Flux returned 402: insufficient_balance",
    "You exceeded your current quota, please check your plan and billing details.",
    "This key has reached its budget.",
  ])("does not infer from prose: %s", (details) => expect(isBudgetFailure(details)).toBe(false));

  it.each([
    "API error (status 429 Too Many Requests): slow down",
    "Grok CLI is not signed in: run `grok login` in a terminal",
    "error: The model took too long.",
  ])("not %s", (details) => expect(isBudgetFailure(details)).toBe(false));

  it("accepts only the typed Flux signal", () => {
    expect(isBudgetFailure({ provider: "flux-router", fluxBudget: true })).toBe(true);
    expect(isBudgetFailure({ kind: "payment", httpStatus: 402 })).toBe(false);
  });

  it("says one plain line", () => {
    expect(CALL_BUDGET_STOP).not.toMatch(/—|\bsafe\b|\bfree\b/i);
  });
});

it.each([false, true])("Flux credit call ends without hand-down, stream=%s", async stream => {
  const { vi } = await import("vitest");
  const { hostTurn } = await import("./voice-host");
  const refusal = { type: "error", reason: "unresolved", message: "Flux couldn't check your credit just now." };
  vi.stubGlobal("fetch", async () => stream
    ? new Response(`data: ${JSON.stringify(refusal)}\n\ndata: {"type":"hand_down","request":"work"}\n\n`)
    : Response.json({ error: { code: "credit_unresolved", message: "Top up at billing" } }, { status: 402 }));
  try {
    const events: unknown[] = [];
    await hostTurn("bot", { text: "hi", history: [] }, e => events.push(e));
    expect(events).toEqual([refusal]);
  } finally { vi.unstubAllGlobals(); }
});

it("delivers complete host events and cancels on a terminal budget event before any hand-down", async () => {
  const { vi } = await import("vitest");
  const { hostTurn } = await import("./voice-host");
  const cancel = vi.fn();
  const release = vi.fn();
  const sentence = { type: "sentence", text: "Hello." };
  const budget = { type: "error", reason: "budget", message: "spent" };
  try {
    for (const early of [false, true]) {
      const frames = early ? [budget, { type: "hand_down", request: "work" }] : [sentence];
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(frames.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")));
          if (!early) controller.close();
        },
        cancel,
      });
      const getReader = body.getReader.bind(body);
      vi.spyOn(body, "getReader").mockImplementation(() => {
        const reader = getReader();
        vi.spyOn(reader, "releaseLock").mockImplementation(release);
        return reader;
      });
      vi.stubGlobal("fetch", async () => new Response(body));
      const events: unknown[] = [];
      await hostTurn("bot", { text: "hi", history: [] }, e => events.push(e));
      expect(events).toEqual([early ? budget : sentence]);
    }
    expect(cancel).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});

it.each([
  [{ error: { code: "budget_exceeded", message: "spent" } }, "budget"],
  [{ error: "budget_exceeded", message: "spent" }, "budget"],
  [{ error: { code: "premium_locked", message: "plan" } }, "premium"],
  [{ error: "premium_locked", message: "plan" }, "premium"],
])("classifies an HTTP 402 before opening a host stream: %j", async (body, reason) => {
  const { vi } = await import("vitest");
  const { hostTurn } = await import("./voice-host");
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body), { status: 402 }));
  try {
    const events: unknown[] = [];
    await hostTurn("bot", { text: "hi", history: [] }, e => events.push(e));
    expect(events).toEqual([expect.objectContaining({ type: "error", reason, message: expect.any(String) })]);
  } finally { vi.unstubAllGlobals(); }
});

it("retires a terminal stream even when its budget callback throws", async () => {
  const { vi } = await import("vitest");
  const { hostTurn } = await import("./voice-host");
  const cancel = vi.fn();
  vi.stubGlobal("fetch", async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('data: {"type":"error","reason":"budget","message":"spent"}\n\ndata: {"type":"hand_down","request":"work"}\n\n')); }, cancel,
  })));
  const callback = vi.fn(() => { throw new Error("UI failed"); });
  try {
    await hostTurn("bot", { text: "hi", history: [] }, callback);
    expect(callback).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
  } finally { vi.unstubAllGlobals(); }
});
