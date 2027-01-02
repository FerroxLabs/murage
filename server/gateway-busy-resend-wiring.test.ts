// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Sean 12-12 (a new Cloud home's first message met a short Flux outage and showed "Fuigo is busy right now. Your message is
// kept."): ONE calm automatic resend, only when every condition of MAIN's ruling 2026-12-13 holds; anything uncertain shows the
// card as before. Owner: the cl-busyresend lane owns both sides (gateway-busy-resend.ts and its index.ts host). The real index.ts
// functions run through the wiring fixture; the store, the clock and what admission submits are the test's. `sent` counts what
// passed the real post-admission check (startTurnAdmitting's own statement), so it is what would reach Fuigo.
//   (a) money  (b) 503 only  (c) snapshot  (d) one token, also mid-admission  (e) Flux's explicit wait  (g) deleted conversation
//   (f) is pinned in gateway-busy-resend.test.ts (limitOutcome); the resent turn's marking is pinned here (limitTurns.begin).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { source, wiring, wiringBlock } from "./decision-wiring/fixture.ts";
import { storeUnstoredLine } from "./unstored-lines.ts";
import { GatewayBusyStreaks, gatewayBusyLogLine, gatewayBusyShortReason } from "./gateway-busy-repeat.ts";
import { BusyResends, BusyResendToken, busyResendAllowed, busyResendWaitMs, BUSY_RESEND_RUN } from "./gateway-busy-resend.ts";
import { BUSY_RESEND_GRACE_MS } from "../shared/busy-resend.ts";
import { createHash } from "node:crypto";
import { fuigoBusyFailure } from "./drivers/flux-busyloop-readers.ts";
import { FLUX_RETRY_AFTER_MAX_MS } from "./flux-memory-capture.ts";
import { engineFamilyOf, limitRefusal } from "./limit-refusal.ts";
import * as limitRefusalModule from "./limit-refusal.ts";
import { gatewayBusy, gatewayBusyFacts, gatewayBusyLine, isGatewayBusyRow, isGatewayEngine, relayedRefusalText } from "./limit-continuation.ts";

const briefRateLimit = (limitRefusalModule as any).briefRateLimit ?? (() => false);
/** what the classifier says for a bare 503: RETRY_ONCE with its synthetic 2 s (not a wait Flux sent) */
const BUSY = { reason: "busy", action: "RETRY_ONCE", wait: 2 };
const CAP = FLUX_RETRY_AFTER_MAX_MS;
const ZERO = { usage: { input: 0, output: 0 }, charge: 0 };

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] }); });
afterEach(() => { vi.useRealTimers(); });

/** A held wait the test releases (an engine restart, a spend approval). */
function gate() { let open!: () => void; const wait = new Promise<void>(resolve => { open = resolve; }); return { wait, open }; }

function harness() {
  const rows: any[] = [{ id: "u1", role: "user", kind: "text", text: "hello Fuigo", origin: "desktop", sendId: "fixture-send" }];
  const turns = new Map<string, any>();
  const state = { task: true as boolean, leaf: "u1", selection: { instanceId: "fuigo", model: "m" } as any, autoApprove: false, cwd: "/work/a" as string | undefined,
    restarting: false, restart: undefined as undefined | Promise<void>, spend: undefined as undefined | Promise<void>, noAsker: false };
  const sent: Array<{ botId: string; text: string; opts: any }> = [];
  const admitted: any[] = [];
  const events: string[] = [];
  const store = {
    groupByThread: () => undefined, // a direct chat
    scanNewest: (_t: string, fn: (m: any) => boolean) => { for (const m of [...rows].reverse()) if (fn(m)) return true; return false; },
    walkActiveBranch: (_t: string, fn: (m: any) => boolean) => [...rows].reverse().some(fn),
    branchMembershipKnown: () => (id: string) => rows.some(row => row.id === id),
    newestMatching: (_t: string, fn: (m: any) => boolean) => [...rows].reverse().find(fn),
    messageById: (_t: string, id: string) => rows.find(r => r.id === id),
    patchMessage: (_t: string, id: string, patch: any) => { const row = rows.find(r => r.id === id); if (!row) return null; Object.assign(row, patch); return row; },
    appendMessage: (_t: string, line: any) => { const row = { id: `r${rows.length}`, ...line }; rows.push(row); state.leaf = row.id; return row; },
    bot: () => ({ id: "bot", threadId: "t1", modelSelection: state.selection, autoApprove: state.autoApprove }),
    activeBot: () => true,
    taskByThread: () => state.task ? { threadId: "t1", cwd: state.cwd } : undefined,
    projectBotForTask: () => state.task ? { id: "bot", threadId: "t1", modelSelection: structuredClone(state.selection), autoApprove: state.autoApprove, fullAccess: false,
      noLimits: false, alwaysAllow: [], permissionRev: 1, cwd: "/bot-default" } : null,
    activeLeaf: () => state.leaf,
    prepareThread: async () => {},
    // b6core1 (8a1c9e3466f): a start without a new owner line first settles a pre-boot interrupted input; this fixture has none
    reconcileInterruptedDirectTurn: () => {},
  };
  let fn: Record<string, (...args: any[]) => any>;
  // the real statement startTurnAdmitting runs after its last wait (spend approval, forget gate), before the turn's first write
  const check = wiringBlock("startTurn", "if (opts?.busyResend) assertBusyResend", { assertBusyResend: (item: any) => fn.assertBusyResend(item) });
  const globals: Record<string, unknown> = {
    storeUnstoredLine, Date: globalThis.Date, performance: globalThis.performance, BUSY_RESEND_GRACE_MS,
    GatewayBusyStreaks, gatewayBusyLogLine, gatewayBusyShortReason, gatewayBusyFacts, gatewayBusyLine, isGatewayBusyRow, isGatewayEngine, relayedRefusalText, gatewayBusy,
    engineFamilyOf, limitRefusal, briefRateLimit, BRIEF_ESCALATE_MS: 0, busyResendAllowed, busyResendWaitMs, BusyResendToken, busyResends: new BusyResends(), structuredClone,
    turnSucceeded: (e: any) => e.ok === true, turnStopped: (e: any) => e.stopped === true,
    providerConnections: { resolve: () => undefined }, modelSignIns: { pausedUntil: () => undefined },
    gatewayBusyStreaks: new GatewayBusyStreaks(), acpBriefStreaks: new GatewayBusyStreaks(), setup: { firstJobPending: () => false },
    limitTurns: { settle: (threadId: string) => { const t = turns.get(threadId); turns.delete(threadId); return t; } }, bus: { sourceForExecution: () => ({}) },
    limitFailovers: { bySendId: () => undefined, list: () => [], unreadable: () => false }, limitOutcome: () => ({ kind: "none" }),
    limitApplications: { claimBusy: () => true, busySpent: () => true }, busyCandidates: new Map(), busyDeletionHolds: new Map(), appClosing: false,
    // round 7 (Astra 2 / Opus M3): the owner Stop count; Astra 4: the reach read (its own witness is the API test)
    BUSY_RESEND_RUN, busyInputs: new Map(), busyInputRevision: (threadId: string) => (globals.busyInputs as Map<string, number>).get(threadId) ?? 0, busyReach: () => "reach",
    busyDigest: (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex"),
    connectorThread: () => true, isWorkspaceOwner: () => true, threadHumanPrincipal: () => ({}), turnAudienceIsOwner: () => true,
    currentRestoreGeneration: () => 0, isOwnerOrigin: (origin: string) => origin === "desktop",
    resolveTurnFor: () => ({ selection: state.selection }), busyRoute: () => "route", selectedProviderRoute: () => undefined,
    ownerGlobalNoLimits: () => false, conversationCeilings: new Map(), admittedRoutineCeilings: new Map(), taskAllowances: { keys: () => [] },
    connectedAppsListScope: () => ({ revision: 1 }), composio: { connectedAppsEpoch: () => 0, rememberedInventory: () => [] },
    hasNoLimits: () => false, cfg: {}, hiddenToolNames: () => new Set(), computerControlRevision: new Map(),
    mcpGrants: { list: () => [] }, turnWorkspacesSnapshot: () => ({}), folderTrust: { snapshot: () => ({ revision: 0 }) },
    directThreadBusy: () => false, queuedStartPending: () => false, sendStore: { pending: () => [], queuedCount: () => 0, outcome: () => ({ seq: 1, messageId: "u1" }) },
    console: { warn: (line: string) => events.push(String(line)), error: () => {}, info: () => {} },
    store, murageLine: (line: any) => line,
    botForDirectThread: () => ({ id: "bot", threadId: "t1", busy: false, modelSelection: state.selection }),
    admittedInstance: () => ({ instanceId: state.selection.instanceId, enabled: true, driverKind: state.selection.instanceId === "fuigo" ? "fuigoAgent" : "codex" }), resolveReplyTarget: () => undefined, forgottenMessageSources: () => new Set(),
    // 891d5bd5f9f: the resend also checks the recorded Forget of its line (witness busyresend-wordforget-1026-api); nothing is forgotten here.
    forgottenForEngine: () => ({ message: () => false }),
    // q1026-askphone (MAIN-RULING :43721 (ii)): whether the kept line names no asker (index.ts sourceNamesNoAsker; its own witnesses are in
    // phone-asking-device-e2e.test.ts); this fixture's line names the desktop unless a row says otherwise
    sourceNamesNoAsker: (_threadId: string, sendId: string | undefined) => state.noAsker && sendId === "fixture-send",
    // startTurn's own wrapper is real: the engine-restart wait sits in it
    decisionServiceContext: { getStore: () => undefined }, writersHeldForIndexBuild: () => false,
    TURN_INTERRUPTED_NOTE: "fixture interrupted", bootAt: 0, directTurnLiveAtRecovery: () => false,
    engineFleetInTransition: () => state.restarting, ownerTurnWaitsForEngines: () => true, engineFleetSettled: async () => { await state.restart; state.restarting = false; },
    LineageAllowance: { turn: () => ({}) }, forgoContinuationSettle: () => {},
    // M15 live word Forget (87841b653a, on base): startTurn hands startTurnAdmitting the waiting words it read before its waits, and the
    // Forget mark they were read under (forget-one.ts forgetMark); no Forget begins in this fixture
    forgetMark: () => 0,
    startTurnAdmitting: async (_allowance: unknown, _waitingWords: unknown, botId: string, text: string, opts: any) => {
      admitted.push(opts);
      if (state.spend) await state.spend; // spendGate.admitStart: the owner's spend approval
      await check(opts);
      if (opts.busyResend) {
        expect(opts.busyResend.token.commit()).toBe(true);
        (globals.busyResends as BusyResends<any>).release("t1", opts.busyResend);
        fn.showBusyCard(opts.busyResend, false);
      }
      sent.push({ botId, text, opts });
      return { id: `v${sent.length}` };
    },
    // the Stop button's steps around the cancel; nothing waits in this chat
    handOvers: { stop: (_threads: unknown, steps: () => Promise<void>) => steps() },
    internalTurnOwners: new Map(), refusedTurnOf: () => undefined,
    pendingRoomHolds: new Map(), waitingPresses: new Set(), closeStoppedReceipts: () => {}, stopStillOpen: () => false, setImmediate, drainQueuedSends: () => {},
    callSpeech: { invalidate: () => {} }, replyState: { invalidate: () => {} }, dropAskerWakes: () => {}, noteStopPressed: () => {}, directRuns: { get: () => undefined },
    recordStopForThread: () => {}, database: () => ({}), markSendsStopped: () => {}, botCalls: { cancel: () => {} }, stopHeldVenuePosts: () => [],
    settleVenuePostCard: () => {}, routines: { activeBotRunForThread: () => undefined }, interruptDirectThread: async () => { events.push("interrupt"); },
    holdFollowUps: () => {}, followUpStopFailed: () => {}, // no second message in this fixture
  };
  fn = wiring(["limitTurnPreset", "gatewayBusyOfTurn", "markGatewayBusy", "putGatewayBusyRow", "busyResendSnapshot", "busyResendSource", "scheduleBusyResend",
    "busyResendReceipt", "showBusyCard", "cancelBusyResend", "busyResendStillDue", "assertBusyResend", "resendBusyTurn", "startDirectEdit", "limitRefusalInput", "briefRefusalOfTurn", "markBriefRefusal", "limitRefusalOfTurn",
    "onDirectLimitTurnCompleted", "unsentSwitchOf", "startTurn", "stopDirectThreadForOwner", "stopDirectThread", "stopThenRelease", "holdPresses", "waitingSends"], globals);
  let seq = 0;
  /** One Fuigo turn that ended refused (or well), with its error row as the driver writes it and its turn.completed money. */
  const complete = (over: Record<string, unknown> = {}, ok = false, money: Record<string, unknown> = ZERO) => {
    const providerTurnId = `turn-${++seq}`;
    const t: any = { botId: "bot", threadId: "t1", selection: { instanceId: "fuigo", model: "m" }, engineName: "Fuigo", driverKind: "fuigoAgent", viaGateway: false,
      sendIds: ["s"], sourceMessageId: "u1", sourceText: "hello Fuigo", ownerDirect: true, routine: false, onFailover: false, activity: false, textActivity: false,
      providerTurnId, providerSource: {}, errorEventId: providerTurnId, errorText: "API error (status 503): upstream unavailable", httpStatus: 503, fluxDecision: BUSY, ...over };
    if (!ok) rows.push({ id: `e${seq}`, role: "bot", kind: "activity", turnId: providerTurnId, tool: { name: `error: ${t.errorText}`, ok: false } });
    if (!ok) state.leaf = `e${seq}`;
    t.busyOrigin = { authority: fn.busyResendSnapshot("bot", "t1"), source: fn.busyResendSource("t1", "u1")?.digest, epoch: 0, inputRevision: 0, sendSeq: 1, driver: "driver", mounts: "mounts" };
    turns.set("t1", t);
    const proof = fuigoBusyFailure({ stopReason: "failed", http_status: t.httpStatus, usage: { inputTokens: 0, outputTokens: 0, costUsdTicks: 0 },
      ...(t.explicitTiming ?? (t.fluxWaitSeconds === undefined && t.errorResetsAt === undefined ? { retry_after_s: CAP / 1000 } : {})),
      ...(t.fluxWaitSeconds !== undefined ? { retry_after_s: t.fluxWaitSeconds } : {}),
      ...(t.errorResetsAt !== undefined ? { resets_in_seconds: (t.errorResetsAt - Date.now()) / 1000 } : {}) });
    fn.onDirectLimitTurnCompleted({ type: "turn.completed", threadId: "t1", turnId: providerTurnId, ok, ...(ok ? {} : { stopReason: "failed" }), ...money,
      fuigoBusy: proof && { ...proof, errorEventId: providerTurnId, status: 503 } });
    return t;
  };
  /** The resent turn: the begin record of what admission sent (the marking is pinned below). */
  const resent = (over: Record<string, unknown> = {}, ok = false) => complete({ busyResent: Boolean(sent.at(-1)?.opts?.busyResend), ...over }, ok);
  const cards = () => rows.filter(r => r.tool?.busy && r.tool.busy.retryAt === undefined);
  const calm = () => rows.filter(r => r.tool?.busy && typeof r.tool.busy.retryAt === "number");
  return { fn, rows, state, sent, admitted, events, complete, resent, cards, calm };
}

describe("the one automatic resend: when every condition holds", () => {
  it("W1 a 503 with zero usage and charge: the calm line, ONE resend after the wait, through the Send again path, no card", async () => {
    const h = harness();
    h.complete();
    expect(h.calm()).toHaveLength(1); // @T:W1-calm
    expect(h.cards()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(CAP - 1);
    expect(h.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.sent).toHaveLength(1); // @T:W1-resend
    expect(h.sent[0]).toMatchObject({ botId: "bot", text: "hello Fuigo", opts: { threadId: "t1", editedMessageId: "u1", origin: "desktop" } });
    expect(h.sent[0].opts.busyResend.token.state).toBe("sent");
    h.resent({}, true);
    await vi.advanceTimersByTimeAsync(CAP * 4);
    expect(h.sent).toHaveLength(1);
    expect(h.calm()).toHaveLength(0);
    expect(h.rows.filter(r => r.tool?.busy).map(r => r.id)).toEqual(["e1"]);
  });

  // MAIN-RULING :43721 (ii), q1026-askphone: the automatic retry of a desktop line that names no asker (a split typed answer) would run it
  // as the desktop, the registry's pick of phone: nothing is sent again and the owner gets the busy card, as for any refused retry
  it("R5sb a desktop line that names no asker: no automatic resend, the busy card", async () => {
    const h = harness();
    h.state.noAsker = true;
    h.complete();
    expect(h.calm()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(CAP * 2);
    // the behaviour: nothing sent again, the card shown
    expect(h.sent).toHaveLength(0);
    expect(h.cards()).toHaveLength(1);
  });

  it("once: two 503s show the card once, never a second resend; the admitted resend is marked (limitTurns.begin)", async () => {
    const h = harness();
    h.complete();
    await vi.advanceTimersByTimeAsync(CAP);
    expect(h.sent).toHaveLength(1);
    h.resent();
    expect(h.calm()).toHaveLength(0);
    expect(h.cards().filter(r => r.id === "e2")).toHaveLength(1); // @T:once-card
    await vi.advanceTimersByTimeAsync(CAP * 4);
    expect(h.sent).toHaveLength(1); // @T:once
    const begun: any[] = [];
    const begin = wiringBlock("startTurn", "limitTurns.begin(", {
      limitTurns: { begin: (turn: any) => begun.push(turn) }, bot: { id: "bot", modelSelection: { instanceId: "fuigo", model: "m" } }, threadId: "t1", structuredClone,
      engineNameOf: () => "Fuigo", instance: { driverKind: "fuigoAgent" }, providerRoute: undefined, modelSignIns: { has: () => false }, signInRevision: undefined, limitAccount: () => undefined, turnSendIds: [],
      userMessage: { id: "u1" }, text: "hello Fuigo", ownerDirect: true, ownerDirectTurn: true, engineCommand: false, routineOrigin: false, limitTask: undefined });
    await begin({ busyResend: { token: new BusyResendToken() } });
    await begin({});
    expect(begun.map(t => t.busyResent === true)).toEqual([true, false]); // @T:once-marked
  });
});

describe("(a) money gate: zero usage AND zero charge, both reported", () => {
  it("Wa a 503 that reported usage, a charge, a partial charge, or nothing at all: no resend, the card as before", async () => {
    for (const money of [{ usage: { input: 500, output: 0 }, charge: 0.001 }, { usage: { input: 500, output: 0 }, charge: 0 }, { usage: { input: 0, output: 0 }, charge: 0.001 },
      { usage: { input: 0, output: 0 } }, { charge: 0 }, {}, { usage: { input: 0, output: 0 }, charge: 0, chargePartial: true }, { usage: { input: 0, output: 0, cachedInput: 40 }, charge: 0 }]) {
      const h = harness();
      h.complete({}, false, money);
      expect(h.calm()).toHaveLength(0); // @T:Wa-no-calm
      expect(h.cards()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(CAP * 2);
      expect(h.sent).toHaveLength(0); // @T:Wa-no-resend
    }
  });
});

describe("(b) allow-list: HTTP 503 only, never words", () => {
  it("Wb a 400 'message limit exceeded', a 429, a 500, 401/402/403 and a 503 with a final decision: no resend", async () => {
    const cases = [
      { httpStatus: 400, fluxDecision: { reason: "other", action: "PASS", wait: "-" }, errorText: "API error (status 400): message limit exceeded" },
      { httpStatus: 429, fluxDecision: { reason: "busy", action: "BACKOFF", wait: 5 }, errorText: "API error (status 429): Rate limit" },
      { httpStatus: 500, errorText: "API error (status 500): upstream unavailable" },
      { httpStatus: 401, fluxDecision: { reason: "keyRefused", action: "STOP", wait: "-" } },
      { httpStatus: 402, fluxDecision: BUSY },
      { httpStatus: 403, fluxDecision: BUSY },
      { httpStatus: undefined, errorText: "Fuigo is busy: upstream unavailable (status 503)" },
      { httpStatus: 503, fluxDecision: { reason: "credit", action: "STOP", wait: "-" } },
    ];
    for (const over of cases) {
      const h = harness();
      h.complete(over);
      expect(h.calm()).toHaveLength(0); // @T:Wb-no-calm
      await vi.advanceTimersByTimeAsync(CAP * 2);
      expect(h.sent).toHaveLength(0); // @T:Wb-no-resend
    }
  });
});

describe("(c) the snapshot taken at the refusal must be unchanged", () => {
  const changes: Array<[string, (s: any) => void]> = [
    ["a provider switch", s => { s.selection = { instanceId: "codex", model: "gpt" }; }],
    ["a model switch", s => { s.selection = { instanceId: "fuigo", model: "other" }; }],
    ["a version switch", s => { s.leaf = "u0-version-a"; }],
    ["a permission change", s => { s.autoApprove = true; }],
    ["a folder change", s => { s.cwd = "/work/b"; }],
  ];
  for (const [what, change] of changes) {
    it(`Wc ${what} during the countdown: nothing sent, the card once`, async () => {
      const h = harness();
      h.complete();
      await vi.advanceTimersByTimeAsync(CAP / 2);
      change(h.state);
      await vi.advanceTimersByTimeAsync(CAP);
      expect(h.sent).toHaveLength(0); // @T:Wc-nothing-sent
      expect(h.cards()).toHaveLength(1);
      expect(h.calm()).toHaveLength(0);
    });
  }
  it("Wc a provider switch while the resend waits in admission (spend approval): nothing sent", async () => {
    const h = harness();
    h.complete();
    const spend = gate(); h.state.spend = spend.wait;
    await vi.advanceTimersByTimeAsync(CAP);
    expect(h.admitted).toHaveLength(1);
    h.state.selection = { instanceId: "codex", model: "gpt" };
    spend.open();
    await vi.advanceTimersByTimeAsync(10);
    expect(h.sent).toHaveLength(0); // @T:Wc-admission
    expect(h.cards()).toHaveLength(1);
  });
});

describe("(d) one token: Stop, a new message or an edit cancels, also mid-admission", () => {
  it("Wd Stop during the countdown: nothing sent, the card exactly as before", async () => {
    const h = harness();
    h.complete();
    await vi.advanceTimersByTimeAsync(CAP / 2);
    await h.fn.stopDirectThreadForOwner({ id: "bot" }, "t1");
    expect(h.calm()).toHaveLength(0);
    expect(h.cards()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(CAP * 2);
    expect(h.admitted).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
  });
  it("R7 Opus M3: a Stop after the run ended but before its refusal folds (no candidate, no pending item): nothing scheduled, the card", async () => {
    const h = harness();
    await h.fn.stopDirectThreadForOwner({ id: "bot" }, "t1");
    h.complete();
    expect(h.calm()).toHaveLength(0);
    expect(h.cards()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(CAP * 2);
    expect(h.sent).toHaveLength(0);
  });

  it("Wd Stop while the resend waits for a spend approval: nothing sent, the card once", async () => {
    const h = harness();
    h.complete();
    const spend = gate(); h.state.spend = spend.wait;
    await vi.advanceTimersByTimeAsync(CAP);
    expect(h.admitted).toHaveLength(1);
    await h.fn.stopDirectThreadForOwner({ id: "bot" }, "t1");
    spend.open();
    await vi.advanceTimersByTimeAsync(10);
    expect(h.sent).toHaveLength(0); // @T:Wd-stop-spend
    expect(h.cards()).toHaveLength(1);
  });
  it("Wd Stop while the resend waits for an engine restart: nothing sent", async () => {
    const h = harness();
    h.complete();
    const restart = gate(); h.state.restarting = true; h.state.restart = restart.wait;
    await vi.advanceTimersByTimeAsync(CAP);
    expect(h.admitted).toHaveLength(0);
    await h.fn.stopDirectThreadForOwner({ id: "bot" }, "t1");
    restart.open();
    await vi.advanceTimersByTimeAsync(10);
    expect(h.sent).toHaveLength(0); // @T:Wd-stop-restart
    expect(h.cards()).toHaveLength(1);
  });
  it("Wd a new message, or an edit, while the resend waits in admission: only that message is sent", async () => {
    for (const opts of [{ threadId: "t1" }, { threadId: "t1", editedMessageId: "u1" }]) {
      const h = harness();
      h.complete();
      const spend = gate(); h.state.spend = spend.wait;
      await vi.advanceTimersByTimeAsync(CAP);
      const other = h.fn.startTurn("bot", "something else", opts);
      spend.open();
      await other;
      await vi.advanceTimersByTimeAsync(10);
      expect(h.sent.map(s => s.text)).toEqual(["something else"]); // @T:Wd-new-message
      expect(h.cards()).toHaveLength(1);
    }
  });
  it("Wd a new message during the countdown: the card, then only that message runs", async () => {
    const h = harness();
    h.complete();
    await h.fn.startTurn("bot", "something else", { threadId: "t1" });
    expect(h.cards()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(CAP * 2);
    expect(h.sent.map(s => s.text)).toEqual(["something else"]);
  });
  it("Wd the check sits after every admission wait and before the turn's first write (startTurnAdmitting)", () => {
    const body = source.slice(source.indexOf("async function startTurnAdmitting("));
    const at = (needle: string) => { const i = body.indexOf(needle); expect(i, needle).toBeGreaterThan(-1); return i; };
    const check = body.indexOf("if (opts?.busyResend) assertBusyResend(opts.busyResend);", at("await forgetGateWait("));
    expect(check).toBeGreaterThan(at("await spendGate.admitStart(")); // @T:Wd-order
    expect(check).toBeGreaterThan(at("await forgetGateWait("));
    expect(check).toBeLessThan(at("store.branchMessage(threadId, opts.editedMessageId"));
    expect(body.slice(check, at("store.branchMessage(threadId, opts.editedMessageId"))).not.toMatch(/\bawait\b/);
  });
});

describe("(e) Flux's explicit wait, exactly; over the cap, the card", () => {
  it("F4 metadata-only 30 seconds uses the real admission timer at 29.999/30 seconds", async () => {
    const h = harness();
    h.complete({ explicitTiming: { _meta: { retry_after: 30 } } });
    expect(h.calm()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(h.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.sent).toHaveLength(1);
  });

  it("F4 metadata 90 seconds vetoes upstream 7 and keeps the original card at 100 seconds", async () => {
    const h = harness();
    h.complete({ explicitTiming: { upstream: { retry_after: 7 }, _meta: { retry_after: 90 } } });
    expect(h.calm()).toHaveLength(0);
    expect(h.cards()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100_000);
    expect(h.sent).toHaveLength(0);
  });

  it("We an explicit 7 s wait resends at 7 s, not before and not at the cap", async () => {
    const h = harness();
    h.complete({ fluxWaitSeconds: 7, fluxDecision: { reason: "busy", action: "RETRY_ONCE", wait: 7 } });
    await vi.advanceTimersByTimeAsync(6_999);
    expect(h.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.sent).toHaveLength(1); // @T:We-explicit
  });
  it("We resets_in_seconds (errorResetsAt) 30 s ahead resends at 30 s", async () => {
    const h = harness();
    h.complete({ errorResetsAt: Date.now() + 30_000 });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(h.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.sent).toHaveLength(1);
  });
  it("We the classifier's synthetic 2 s is not Flux's wait: nothing goes out at 2 s", async () => {
    const h = harness();
    h.complete({ explicitTiming: {} }); // fluxDecision.wait 2, no wait on the wire
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.sent).toHaveLength(0); // @T:We-synthetic
    await vi.advanceTimersByTimeAsync(CAP);
    expect(h.sent).toHaveLength(0);
    expect(h.cards()).toHaveLength(1);
  });
  it("We a wait over the cap (90 s, or resets_in_seconds 600): no automatic resend, the card at once", async () => {
    for (const over of [() => ({ fluxWaitSeconds: 90 }), () => ({ errorResetsAt: Date.now() + 600_000 })]) {
      const h = harness();
      h.complete(over());
      expect(h.calm()).toHaveLength(0);
      expect(h.cards()).toHaveLength(1); // @T:We-cap
      await vi.advanceTimersByTimeAsync(700_000);
      expect(h.sent).toHaveLength(0);
    }
  });
});

describe("(g) a deleted conversation", () => {
  it("Wg deleted during the countdown: nothing sent and nothing written (no orphan refusal row)", async () => {
    const h = harness();
    h.complete();
    await vi.advanceTimersByTimeAsync(CAP / 2);
    h.state.task = false;
    h.rows.length = 0; // the conversation's lines go with it
    await vi.advanceTimersByTimeAsync(CAP * 2);
    expect(h.sent).toHaveLength(0);
    expect(h.rows).toEqual([]); // @T:Wg-no-orphan
  });
  it("Wg deleted, then Stop everywhere: still nothing written", async () => {
    const h = harness();
    h.complete();
    h.state.task = false;
    h.rows.length = 0;
    await h.fn.stopDirectThreadForOwner({ id: "bot" }, "t1");
    await vi.advanceTimersByTimeAsync(CAP * 2);
    expect(h.rows).toEqual([]);
  });
});

describe("the rest stays as before", () => {
  it("model activity before the 503 (text or a tool): no resend", async () => {
    for (const over of [{ textActivity: true, text: "Here is the start of an ans" }, { activity: true }]) {
      const h = harness();
      h.complete(over);
      expect(h.calm()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(CAP * 2);
      expect(h.sent).toHaveLength(0);
    }
  });
  it("another engine than Fuigo: no resend", async () => {
    const h = harness();
    h.complete({ driverKind: "openaiChat", viaGateway: true });
    expect(h.calm()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(CAP * 2);
    expect(h.sent).toHaveLength(0);
  });
  it("a resend that cannot start (the conversation moved on) leaves the card, never the calm line", async () => {
    const h = harness();
    h.complete();
    h.rows.push({ id: "u9", role: "user", kind: "text", text: "a queued line" });
    h.state.leaf = "u9";
    await vi.advanceTimersByTimeAsync(CAP);
    expect(h.sent).toHaveLength(0);
    expect(h.calm()).toHaveLength(0);
    expect(h.cards()).toHaveLength(1);
  });
});
