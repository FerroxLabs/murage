// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Sean 12-12, MAIN ruling 2026-12-13: which busy refusals get the one automatic resend, how long it waits, the one token, the
// wait Flux put on its wire, the failover a resent turn never gets (f), and when the calm line gives way to the card.
import { afterEach, describe, expect, it, vi } from "vitest";
import { BusyResends, BusyResendToken, busyResendAllowed, busyResendWaitMs, refusalCostNothing } from "./gateway-busy-resend.ts";
import { explicitFluxWait, fuigoBusyFailure } from "./drivers/flux-busyloop-readers.ts";
import { BUSY_RESEND_GRACE_MS, busyRetryShowing } from "../shared/busy-resend.ts";
import type { RuntimeEvent } from "./contracts.ts";
import { LimitTurns, limitOutcome, type LimitTurn } from "./limit-continuation.ts";

const ZERO = { usage: { input: 0, output: 0 }, charge: 0 };
const completion = { type: "turn.completed", ok: false, ...ZERO, fuigoBusy: { status: 503, errorEventId: "error", dueAtMs: 65_000, monotonicDueMs: 65_000 } } as Extract<RuntimeEvent, { type: "turn.completed" }>;
const turn = (over: Partial<LimitTurn> = {}) => ({ activity: false, ownerDirect: true, routine: false, driverKind: "fuigoAgent",
  fluxDecision: { reason: "busy", action: "RETRY_ONCE", wait: 2 }, httpStatus: 503, errorEventId: "error", ...over }) as LimitTurn;

describe("(a) refusalCostNothing: zero usage AND zero charge, both reported", () => {
  it("only an explicit zero on both passes", () => {
    expect(refusalCostNothing(ZERO)).toBe(true);
    expect(refusalCostNothing({ ...ZERO, usage: { input: 0, output: 0, cachedInput: 0 }, cost: null })).toBe(true);
    for (const money of [{}, { usage: { input: 0, output: 0 } }, { charge: 0 }, { usage: null, charge: 0 }, { usage: { input: 1, output: 0 }, charge: 0 },
      { usage: { input: 0, output: 3 }, charge: 0 }, { usage: { input: 0 }, charge: 0 }, { usage: { input: 0, output: 0, cachedInput: 9 }, charge: 0 },
      { ...ZERO, charge: 0.001 }, { ...ZERO, charge: null }, { ...ZERO, chargePartial: true }, { ...ZERO, cost: 0.2 }, { usage: { input: "0", output: 0 }, charge: 0 }]) {
      expect(refusalCostNothing(money as never), JSON.stringify(money)).toBe(false); // @T:a-unit
    }
  });
});

describe("(b) busyResendAllowed", () => {
  it("requires the same failed engine event and no later work or charge", () => {
    expect(busyResendAllowed(turn(), "busy", completion)).toBe(true);
    for (const over of [{ driverKind: "openaiChat" }, { activity: true }, { textActivity: true }, { busyResent: true },
      { routine: true }, { ownerDirect: false }, { multipleErrors: true }, { contraryUsage: true }, { errorEventId: "different" }]) {
      expect(busyResendAllowed(turn(over), "busy", completion), JSON.stringify(over)).toBe(false);
    }
    for (const reason of ["hold", "credit", "hourly", "unknownLimit", "repeated", "freeCap"] as const) {
      expect(busyResendAllowed(turn(), reason, completion)).toBe(false);
    }
    expect(busyResendAllowed(turn(), "busy", { ...completion, ok: true })).toBe(false);
    expect(busyResendAllowed(turn(), "busy", { ...completion, fuigoBusy: undefined })).toBe(false);
    expect(busyResendAllowed(turn(), "busy", { ...completion, usage: { input: 500, output: 0 }, charge: 0.001 })).toBe(false);
  });
});

describe("(e) the wait read from a failed result", () => {
  const clock = { wall: 1_798_000_000_000, monotonic: 2_000 };
  const report = { stopReason: "failed", http_status: 503, usage: { inputTokens: 0, outputTokens: 0, costUsdTicks: 0 } };
  const wait = (fields: object) => {
    const proof = fuigoBusyFailure({ ...report, ...fields }, clock);
    return proof && busyResendWaitMs(proof, clock.wall, clock.monotonic);
  };
  it("takes the longest explicit wait, including zero, and requires a Flux wait", () => {
    expect(wait({})).toBeUndefined();
    for (const seconds of [0, 7, 30, 65]) expect(wait({ retry_after_s: seconds })).toBe(seconds * 1000);
    expect(wait({ upstream: { retry_after_s: 7 }, resets_in_seconds: 30 })).toBe(30_000);
    expect(wait({ resets_at: (clock.wall + 30_000) / 1000, resets_in_seconds: 7 })).toBe(30_000);
    expect(wait({ error: { provider_specific_fields: { retry_after: 7 } }, headers: { "Retry-After": new Date(clock.wall + 30_000).toUTCString() } })).toBe(30_000);
    expect(wait({ headers: { "retry-after": "0.0011" } })).toBe(2);
    expect(busyResendWaitMs(fuigoBusyFailure({ ...report, retry_after_s: 7 }, clock)!, clock.wall + 7_000, clock.monotonic + 6_999)).toBe(1);
    expect(busyResendWaitMs(fuigoBusyFailure({ ...report, retry_after_s: 7 }, clock)!, clock.wall + 7_000, clock.monotonic + 7_000)).toBe(0);
  });
  it("vetoes every over-cap, nonnumeric or malformed explicit wait, even behind a short one", () => {
    for (const value of [90, 180, 9_000, "7", null, -1, Infinity]) expect(wait({ retry_after_s: 7, resets_in_seconds: value })).toBeUndefined();
    expect(wait({ retry_after_s: 7, resets_at: "tomorrow" })).toBeUndefined();
  });
  it("F4 folds metadata and structured bodies, and vetoes waits in unrecognized positions", () => {
    expect(wait({ upstream: { retry_after_s: 7 }, _meta: { retry_after: 90 } })).toBeUndefined();
    expect(wait({ _meta: { retry_after: 30 } })).toBe(30_000);
    expect(wait({ _meta: { upstream: { resets_in_seconds: 30 } } })).toBe(30_000);
    expect(wait({ _meta: { error: { provider_specific_fields: { retry_after_s: 30 } } } })).toBe(30_000);
    expect(wait({ error: { message: 'API error: {"error":{"retry_after":30}}' } })).toBe(30_000);
    expect(wait({ extra: [{ retry_after_ms: 90_000 }], retry_after: 7 })).toBeUndefined();
    expect(wait({ _meta: { headers: { "Retry-After": "invalid" } }, retry_after: 7 })).toBeUndefined();
  });
  it("accepts only numeric 503 and complete zero accounting from the failed result", () => {
    expect(wait({ upstream: { http_status: 503, retry_after_s: 7 } })).toBe(7_000);
    expect(wait({ http_status: 400, upstream: { http_status: 503 }, message: "message limit exceeded" })).toBeUndefined();
    for (const status of [undefined, "503", 400, 401, 402, 403, 429, 500]) {
      expect(wait({ http_status: status, message: "HTTP 503 unavailable" })).toBeUndefined();
    }
    for (const usage of [null, {}, { ...report.usage, cachedReadTokens: 40 }, { ...report.usage, cachedWriteTokens: 2 },
      { ...report.usage, inputTokens: 500, costUsdTicks: 1e7 }, { ...report.usage, usageIsIncomplete: true }]) {
      expect(wait({ usage })).toBeUndefined();
    }
    expect(wait({ _meta: { billedInputTokens: 3 } })).toBeUndefined();
    expect(wait({ _meta: { usage: { ...report.usage, costIsPartial: true } } })).toBeUndefined();
  });
  it("explicitFluxWait reads only the wire's number: never words, never the classifier's synthetic 2 s", () => {
    expect(explicitFluxWait({ upstream: { http_status: 503, retry_after_s: 7 } })).toBe(7);
    expect(explicitFluxWait({ retry_after: 12 })).toBe(12);
    expect(explicitFluxWait({ upstream: { http_status: 503 } })).toBeUndefined();
    expect(explicitFluxWait({ message: "Retry in 9s", upstream: { http_status: 503 } })).toBeUndefined();
    expect(explicitFluxWait({ upstream: { retry_after_s: "7" } })).toBeUndefined();
    expect(explicitFluxWait({ upstream: { retry_after_s: 9000 } })).toBeUndefined();
    expect(explicitFluxWait(undefined)).toBeUndefined();
  });
  it("the limit record keeps the wire wait from the runtime error, and nothing else", () => {
    const turns = new LimitTurns();
    for (const [sent, kept] of [[7, 7], [undefined, undefined], ["7", undefined], [-1, undefined], [1.5, undefined]] as const) {
      turns.begin({ botId: "b", threadId: "t", selection: { instanceId: "fuigo", model: "m" }, engineName: "Fuigo", driverKind: "fuigoAgent", viaGateway: false, sendIds: [],
        sourceMessageId: "u1", sourceText: "hi", ownerDirect: true, routine: false, onFailover: false, activity: false } as LimitTurn);
      turns.observe({ type: "runtime.error", threadId: "t", message: "busy", httpStatus: 503, fluxWaitSeconds: sent });
      expect(turns.get("t")?.fluxWaitSeconds, String(sent)).toBe(kept);
    }
  });
});

describe("(f) a resent turn never fails over by itself", () => {
  it("limitOutcome: the plain line, never the failover or the continuation, after the one busy resend", () => {
    const base = { ...turn(), fluxDecision: undefined, onFailover: false } as LimitTurn;
    const facts = { resentByFailover: false, backup: { instanceId: "codex", model: "gpt" }, backupUsable: true };
    expect(limitOutcome(base, facts)).toEqual({ kind: "failover", to: facts.backup });
    expect(limitOutcome({ ...base, busyResent: true }, facts)).toEqual({ kind: "plain" }); // @T:f
    expect(limitOutcome({ ...base, busyResent: true }, { ...facts, backup: undefined, backupUsable: false })).toEqual({ kind: "plain" });
  });
});

describe("(d) the one token and the pending resends", () => {
  afterEach(() => { vi.useRealTimers(); });
  it("a token is cancelled or sent, once; a cancel after it was sent is no cancel", () => {
    const token = new BusyResendToken();
    expect(token.commit()).toBe(true);
    expect(token.cancel("stop")).toBe(false);
    expect(token.state).toBe("sent");
    const other = new BusyResendToken();
    expect(other.cancel("stop")).toBe(true);
    expect(other.commit()).toBe(false);
  });
  it("fires once; the entry stays through the admission, so a cancel then still reaches the token", () => {
    vi.useFakeTimers();
    const pending = new BusyResends<{ token: BusyResendToken; name: string }>(), fired: string[] = [];
    const a = { token: new BusyResendToken(), name: "a" }, b = { token: new BusyResendToken(), name: "b" };
    pending.schedule("t1", 1000, a, item => fired.push(item.name));
    pending.schedule("t2", 1000, b, item => fired.push(item.name));
    expect(pending.cancel("t2", "stop")).toBe(b);
    expect(b.token.state).toBe("cancelled");
    expect(pending.cancel("t2", "stop")).toBeUndefined();
    vi.advanceTimersByTime(1000);
    expect(fired).toEqual(["a"]);
    expect(pending.threads()).toEqual(["t1"]); // admission under way
    expect(pending.cancel("t1", "stop")).toBe(a);
    expect(a.token.state).toBe("cancelled");
    pending.release("t1", a);
    expect(pending.threads()).toEqual([]);
  });
});

describe("busyRetryShowing", () => {
  it("the calm line until the resend time plus the grace, then the card", () => {
    expect(busyRetryShowing(1000, 1000)).toBe(true);
    expect(busyRetryShowing(1000, 1000 + BUSY_RESEND_GRACE_MS - 1)).toBe(true);
    expect(busyRetryShowing(1000, 1000 + BUSY_RESEND_GRACE_MS)).toBe(false);
    expect(busyRetryShowing(undefined, 0)).toBe(false);
    expect(busyRetryShowing(Number.NaN, 0)).toBe(false);
  });
});
