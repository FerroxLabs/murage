// SPDX-License-Identifier: AGPL-3.0-or-later
// 7A-DF D4 (design-1023-7a-df-r3 W4-1..W4-8). Owners: the 1.0.23 7A-DF builder owns both sides (limit-refusal.ts classification
// and the index.ts reader/writer). Real functions from index.ts through the wiring fixture; real LimitStateStore and limitRefusal.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { source, wiring } from "./decision-wiring/fixture.ts";
import { GatewayBusyStreaks, gatewayBusyLogLine } from "./gateway-busy-repeat.ts";
import * as limitRefusalModule from "./limit-refusal.ts";
import { engineFamilyOf, limitRefusal } from "./limit-refusal.ts";
// read through the namespace so a tree without D4 fails at the assertions, not at import
const briefRateLimit: (family: string, refusal: Record<string, unknown>, now?: number) => boolean = (limitRefusalModule as any).briefRateLimit ?? (() => false);
const BRIEF_ESCALATE_MS: number = (limitRefusalModule as any).BRIEF_ESCALATE_MS ?? 0;
import { LimitStateStore, engineKey, limitUntil } from "./limit-state.ts";
import { OwnerLimitContinuations } from "./owner-limit-continuation.ts";
import { gatewayBusy, gatewayBusyFacts, gatewayBusyLine, isGatewayBusyRow, isGatewayEngine, limitCardAnswer, limitOfferCard, plainLimitLine, relayedRefusalText } from "./limit-continuation.ts";
import { LimitFailoverStore } from "./limit-failovers.ts";
import { failoverResetAt } from "./turn-selection.ts";

const T0 = 1_800_000_000_000;
const SOURCE = {};
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "brief7a-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function harness(over: Record<string, unknown> = {}, real: string[] = []) {
  const limitState = new LimitStateStore(() => dir);
  const rows: any[] = [];
  const lines: string[] = [];
  const turns = new Map<string, any>();
  const retired: unknown[] = [];
  const ownerStore = new OwnerLimitContinuations(() => true);
  const globals: Record<string, unknown> = {
    GatewayBusyStreaks, gatewayBusyLogLine, gatewayBusyFacts, gatewayBusyLine, isGatewayBusyRow, isGatewayEngine, relayedRefusalText, plainLimitLine,
    engineFamilyOf, limitRefusal, briefRateLimit, BRIEF_ESCALATE_MS, engineKey, limitUntil, limitState,
    turnSucceeded: (e: any) => e.ok === true, turnStopped: (e: any) => e.stopped === true,
    providerConnections: { resolve: () => undefined }, modelSignIns: { pausedUntil: () => undefined },
    gatewayBusy, gatewayBusyStreaks: new GatewayBusyStreaks(), setup: { firstJobPending: () => false },
    busyCandidates: new Map(), busyDeletionHolds: new Map(), scheduleBusyResend: () => false,
    limitTurns: { settle: (threadId: string) => turns.get(threadId), get: (threadId: string) => turns.get(threadId), observe: () => {} }, bus: { sourceForExecution: () => SOURCE },
    // the real ticket store and the live-generation facts observeOwnerLimitProvider reads
    ownerLimitContinuations: ownerStore, limitActiveDispatches: new Map(), limitDispatches: new Map(), limitSuccessors: new Map(),
    internalTurnOwners: new Map([["t1", { generation: "g1" }]]), internalCapabilities: { activeGeneration: () => "g1" }, directRuns: { get: () => ({ generation: "g1" }) },
    console: { warn() {}, error() {} },
    store: { scanNewest: (_t: string, fn: (m: any) => boolean) => { for (const m of [...rows].reverse()) if (fn(m)) return; },
      walkActiveBranch: (_t: string, fn: (m: any) => boolean) => [...rows].reverse().some(fn),
      taskByThread: () => ({}), branchMembershipKnown: () => () => true,
      patchMessage: (_t: string, id: string, patch: any) => { Object.assign(rows.find(r => r.id === id), patch); return true; },
      appendMessage: (_t: string, line: any) => { rows.push({ id: `r${rows.length}`, ...line }); },
      bot: () => ({ id: "bot", limitBackup: { selection: { instanceId: "backup", model: "m" } } }) },
    murageLine: (line: any) => line,
    backupVerdict: () => ({ ok: true }), savedBackupVerdict: (_backup: unknown, verdict: unknown) => verdict,
    // fenceg8 800d825af20 refuses a failover on a forgotten line (its own witness); this fixture's source line is not forgotten.
    failoverSourceForgotten: () => false,
    limitFailovers: { bySendId: () => undefined },
    limitOutcome: () => ({ kind: "failover", to: { instanceId: "backup", model: "m" } }),
    failOverThread: () => { lines.push("failover"); },
    continueSelectedOwnerLimitTurn: () => { lines.push("continue"); },
    putLimitLine: (_t: string, _turn: unknown, line: string) => { lines.push(line); },
    postLimitOffer: async () => { lines.push("offer"); },
    continueOwnerLimitTurn: async () => {}, randomUUID: () => "id", ...over,
  };
  const fn = wiring(["limitTurnPreset", "gatewayBusyOfTurn", "markGatewayBusy", "putGatewayBusyRow", "limitRefusalInput", "briefRefusalOfTurn", "markBriefRefusal", "limitRefusalOfTurn", "onDirectLimitTurnCompleted", "observeOwnerLimitProvider", "unsentSwitchOf", ...real].filter(n => source.includes(`function ${n}(`)), { ...globals, acpBriefStreaks: new GatewayBusyStreaks() });
  return { fn, limitState, rows, lines, turns, retired, ownerStore };
}
function turn(over: Record<string, unknown> = {}) {
  return { botId: "bot", threadId: "t1", selection: { instanceId: "hermes", model: "m" }, engineName: "Hermes", driverKind: "hermesAgent", viaGateway: false,
    sendIds: ["s"], routine: false, onFailover: false, activity: false, textActivity: false, text: "", providerTurnId: "turn-1",
    errorText: "Rate limit exceeded. Try again shortly.", ...over };
}
const done = (over: Record<string, unknown> = {}) => ({ type: "turn.completed", threadId: "t1", turnId: "turn-1", ok: false, stopReason: "failed", ...over });
let seq = 0;
/** One refused turn, its own provider turn id each time (every send is a new turn). */
function fire(h: ReturnType<typeof harness>, over: Record<string, unknown> = {}, ev: Record<string, unknown> = {}) {
  const t = turn({ providerTurnId: `turn-${++seq}`, ...over }); h.turns.set("t1", t);
  h.fn.onDirectLimitTurnCompleted(done({ turnId: t.providerTurnId, ...ev }));
  return t;
}
const busyRows = (h: ReturnType<typeof harness>) => h.rows.filter(r => r.tool?.busy);

describe("D4 briefRateLimit classification (pure)", () => {
  it("W4-1 prose and kind-only rate limits are brief; W4-2 quota words or a 402 are not", () => {
    expect(briefRateLimit("acp", { text: "Rate limit exceeded. Try again shortly." }, T0)).toBe(true);
    expect(briefRateLimit("acp", { text: "Request failed", kind: "rate_limited" }, T0)).toBe(true);
    expect(briefRateLimit("acp", { text: "Request failed", status: 429 }, T0)).toBe(true);
    expect(briefRateLimit("acp", { text: "You exceeded your current quota, please check your plan and billing details.", status: 429 }, T0)).toBe(false);
    expect(briefRateLimit("acp", { text: "Rate limit exceeded: quota exceeded for this month" }, T0)).toBe(false);
    expect(briefRateLimit("acp", { text: "x", kind: "quota_exceeded" }, T0)).toBe(false);
    expect(briefRateLimit("acp", { text: "payment required", status: 402 }, T0)).toBe(false);
  });
  it("W4-5 a reset further than five minutes is not brief, one inside is", () => {
    expect(briefRateLimit("acp", { text: "Rate limit exceeded. Try again in 30 minutes." }, T0)).toBe(false);
    expect(briefRateLimit("acp", { text: "Rate limit exceeded. Try again in 30 seconds." }, T0)).toBe(true);
  });
});

describe("D4 wiring through the real index.ts functions", () => {
  it("W4-1 prose rate limit: one busy row, no limit state, no backup, no offer; the kind row too", () => {
    for (const extra of [{}, { errorKind: "rate_limited" }]) {
      const h = harness(); h.turns.set("t1", turn(extra));
      h.fn.onDirectLimitTurnCompleted(done());
      expect(busyRows(h)).toHaveLength(1); // @T:W4-1-rows
      expect(busyRows(h)[0].tool.busy.reason).toBe("busy");
      expect(h.limitState.read()).toEqual({});
      expect(h.lines).toEqual([]);
    }
  });
  it("W4-2 prose quota (429 + quota words) and the mixed wording take today's limit path", () => {
    for (const [errorText, httpStatus] of [["You exceeded your current quota, please check your plan and billing details.", 429], ["Rate limit exceeded: quota exceeded for this month", undefined]] as const) {
      const h = harness({ limitOutcome: () => ({ kind: "line" }) }); h.turns.set("t1", turn({ errorText, ...(httpStatus ? { httpStatus } : {}) }));
      h.fn.onDirectLimitTurnCompleted(done());
      expect(busyRows(h)).toHaveLength(0); // @T:W4-2-rows
      const entry = h.limitState.get(engineKey({ instanceId: "hermes", model: "m" }));
      expect(entry).toBeTruthy();
      expect(h.lines.some(l => /at its limit/.test(l))).toBe(true);
    }
  });
  it("W4-3 the 1st and 2nd brief refusal show the busy row, the 3rd takes a 10-minute named limit", () => {
    const h = harness({ limitOutcome: () => ({ kind: "line" }) }); h.turns.set("t1", turn());
    const real = Date.now; let now = T0; Date.now = () => now;
    try {
      fire(h); now = T0 + 15_000;
      fire(h); now = T0 + 30_000;
      expect(busyRows(h)).toHaveLength(2); // @T:W4-3-two
      expect(h.limitState.read()).toEqual({});
      fire(h);
    } finally { Date.now = real; }
    expect(busyRows(h)).toHaveLength(2); // @T:W4-3-after
    const entry = h.limitState.get(engineKey({ instanceId: "hermes", model: "m" }))!;
    expect(entry?.resetsAt).toBe(T0 + 30_000 + 10 * 60_000); // @T:W4-3-reset
    expect(entry && limitUntil(entry)).toBe(T0 + 30_000 + 10 * 60_000);
    expect(h.lines).toEqual(["Hermes is at its limit."]); // @T:W4-3-line (the 10 minutes are ours: the line names no time the engine never sent)
  });
  it("W4-4 a bare 429 on an ACP engine is the busy row; the same bare 429 on Claude and a bare 402 on openai-chat classify as base", () => {
    const h = harness(); h.turns.set("t1", turn({ errorText: "Request failed", httpStatus: 429 }));
    h.fn.onDirectLimitTurnCompleted(done());
    expect(busyRows(h)).toHaveLength(1); // @T:W4-4-acp
    const c = harness(); c.turns.set("t1", turn({ driverKind: "claudeAgent", errorText: "Request failed", httpStatus: 429 }));
    expect(c.fn.limitRefusalOfTurn(c.turns.get("t1"), done(), T0)).toBeNull(); // @T:W4-4-claude
    const o = harness(); o.turns.set("t1", turn({ driverKind: "openaiChat", errorText: "Request failed", httpStatus: 402 }));
    expect(o.fn.limitRefusalOfTurn(o.turns.get("t1"), done(), T0)).toBeNull();
  });
  it("W4-5 'Try again in 30 minutes' keeps the limit path with that time", () => {
    const h = harness({ limitOutcome: () => ({ kind: "line" }) }); h.turns.set("t1", turn({ errorText: "Rate limit exceeded. Try again in 30 minutes." }));
    const real = Date.now; Date.now = () => T0;
    try { h.fn.onDirectLimitTurnCompleted(done()); } finally { Date.now = real; }
    expect(busyRows(h)).toHaveLength(0); // @T:W4-5-rows
    expect(h.limitState.get(engineKey({ instanceId: "hermes", model: "m" }))!.resetsAt).toBe(T0 + 30 * 60_000);
  });
  it("W4-7 owner continuation: the real observer retires the ticket, nothing transferred, one busy row, the count is one after both reads; a routine takes today's path", () => {
    const h = harness();
    const ownerTicket = () => {
      const ticket = h.ownerStore.capture({ botId: "bot", threadId: "t1", generation: "g1", sourceMessageId: "m1", sourceDigest: "d", principal: "p", policy: "unlimited", epoch: 1 },
        { admitted: true, live: true, ownerTyped: true, ownerAudience: true, unlimited: true, firstHop: true })!;
      h.ownerStore.bindProvider(ticket, "hermes", SOURCE);
      return ticket;
    };
    const ticket = ownerTicket();
    const t = turn({ ownerContinuation: ticket, generation: "g1", providerInstanceId: "hermes" }); h.turns.set("t1", t);
    const store = h.ownerStore;
    // the production observer: turn.started binds the ticket to the turn, turn.completed is the limit-shaped brief refusal
    h.fn.observeOwnerLimitProvider({ type: "turn.started", threadId: "t1", turnId: "turn-1", providerInstanceId: "hermes" });
    expect(store.snapshot(ticket)).toBeDefined();
    h.fn.observeOwnerLimitProvider(done({ providerInstanceId: "hermes" })); // @T:W4-7-observe
    expect(store.snapshot(ticket)).toBeUndefined(); // @T:W4-7-retired
    expect((t as { ownerContinuationTransferred?: boolean }).ownerContinuationTransferred).not.toBe(true); // @T:W4-7-null
    expect(store.select(ticket, { sourceKey: "k", rowId: "r", sendId: "s", snapshot: { botId: "bot", threadId: "t1", generation: "g1", sourceMessageId: "m1", sourceDigest: "d", principal: "p", policy: "unlimited", epoch: 1 }, to: { instanceId: "backup", model: "m" }, kind: "automatic" })).toBe(false);
    expect(h.fn.limitRefusalOfTurn(t, done(), T0)).toBeNull(); // @T:W4-7-double
    h.fn.onDirectLimitTurnCompleted(done());
    expect(busyRows(h)).toHaveLength(1); // @T:W4-7-rows
    expect(h.lines).toEqual([]);
    expect((h.fn.briefRefusalOfTurn ?? (() => "absent"))(t, done(), Date.now())).toBe("brief"); // the observer only peeked: the one write (the settle) made the count one
    const r = harness(); const routine = turn({ routine: true });
    expect((r.fn.briefRefusalOfTurn ?? (() => "absent"))(routine, done(), T0)).toBeNull();
    const hit = r.fn.limitRefusalOfTurn(routine, done(), T0);
    expect(hit).toMatchObject({ resetsAt: null, until: T0 + 60 * 60_000 });
  });
  it("W4-8 a success between refusals restarts the count: brief, success, brief, brief never escalates", () => {
    const h = harness(); const t = turn();
    const real = Date.now; let now = T0; Date.now = () => now;
    try {
      fire(h); now += 1000;
      fire(h, {}, { ok: true, stopReason: "end_turn" }); now += 1000;
      fire(h); now += 1000;
      fire(h); now += 1000;
      expect(busyRows(h).length).toBe(3); // @T:W4-8-rows
      expect(h.limitState.read()).toEqual({});
      expect((h.fn.briefRefusalOfTurn ?? (() => "absent"))(t, done(), now)).toBe("escalate");
    } finally { Date.now = real; }
  });
});

// OPUS n4:5944: the escalated brief limit shows no clock time, and the failover row was handed that same null, so the chat stayed on
// the backup for an hour while the limit state held 10 minutes. Owners: witness + failOverThread reset read = q1024-sweep2-fable; rulings = MAIN.
// Each row enters through the production caller of failOverThread and runs the REAL failOverThread into a real LimitFailoverStore.
describe("D4 escalated brief refusal: the chat is on the backup for the 10 minutes the limit state holds", () => {
  const ESC = T0 + 30_000 + BRIEF_ESCALATE_MS;
  const HERMES = { instanceId: "hermes", model: "m" };
  /** The real failOverThread over a real failover store; the limit state is the harness's own file. */
  function failover(extra: Record<string, unknown> = {}) {
    const moves = new LimitFailoverStore(() => dir);
    let task: any = {};
    const { failOverThread } = wiring(["failOverThread"], {
      backupVerdict: () => ({ ok: true }), limitFailovers: moves, limitState: new LimitStateStore(() => dir), engineKey, limitAccount: () => undefined, structuredClone,
      // fenceg8 800d825af20 refuses a failover on a forgotten line (its own witness); this fixture's source line is not forgotten.
      failoverSourceForgotten: () => false,
      settleCarriedRefusal: () => true, failoverRefusalSteps: () => ({}), murageLine: (row: unknown) => row, failoverLine: () => "Switched", engineLabelOf: () => "Fixture",
      rememberCarry: () => {}, failoverPhoneCarry: new Map(), resendFailover: () => {}, limitDispatches: new Map(),
      transaction: (write: () => unknown) => write(), randomUUID: () => "move",
      limitApplications: { current: () => true, allowsBackup: () => true },
      store: { messageById: () => ({}), taskByThread: () => task, patchTask: (_b: string, _t: string, patch: any) => { task = { ...task, ...patch }; return true; }, appendMessage: () => {} }, ...extra });
    return { moves, failOverThread };
  }
  const third = (h: ReturnType<typeof harness>, over: Record<string, unknown> = {}) => {
    const real = Date.now; let now = T0; Date.now = () => now;
    try { fire(h, over); now = T0 + 15_000; fire(h, over); now = T0 + 30_000; fire(h, over); } finally { Date.now = real; }
  };
  it("R7 Opus M2: an unrelated failOverThread writes no busy reservation and moves the chat as before", () => {
    const refused = (what: string) => () => { throw new Error(`unrelated failover touched ${what}`); };
    const f = failover({ transaction: refused("transaction"), randomUUID: refused("randomUUID"),
      limitApplications: { current: () => true, allowsBackup: () => true } });
    const h = harness({ failOverThread: f.failOverThread, limitFailovers: f.moves });
    third(h, { sourceMessageId: "m1" });
    expect(f.moves.list().map(row => [row.state, failoverResetAt(row)])).toEqual([["applied", ESC]]);
  });
  it("W4-9a saved backup: the 3rd brief refusal moves the chat for 10 minutes, not an hour", () => {
    const f = failover();
    const h = harness({ failOverThread: f.failOverThread, limitFailovers: f.moves });
    third(h, { sourceMessageId: "m1" });
    expect(h.limitState.get(engineKey(HERMES))!.resetsAt).toBe(ESC);
    expect(f.moves.list().map(row => [row.state, failoverResetAt(row)])).toEqual([["applied", ESC]]); // @T:W4-9a
  });
  it("W4-9b owner continuation: the real observer and continueSelectedOwnerLimitTurn move the chat for the same 10 minutes", () => {
    const snap = { botId: "bot", threadId: "t1", generation: "g1", sourceMessageId: "m1", sourceDigest: "d", principal: "p", policy: "unlimited", epoch: 1 };
    const ownerStore = new OwnerLimitContinuations(() => true);
    const ticket = ownerStore.capture(snap as any, { admitted: true, live: true, ownerTyped: true, ownerAudience: true, unlimited: true, firstHop: true } as any)!;
    ownerStore.bindProvider(ticket, "hermes", SOURCE);
    const f = failover({ ownerLimitContinuations: ownerStore });
    const h = harness({ ownerLimitContinuations: ownerStore, ownerLimitSnapshotCurrent: () => true, limitFailovers: f.moves, failOverThread: f.failOverThread,
      limitApplications: { prepare: (_s: unknown, to: unknown) => ({ sourceKey: "k", rowId: "r", sendId: "s", snapshot: snap, to, kind: "automatic" }) } }, ["continueSelectedOwnerLimitTurn"]);
    const real = Date.now; let now = T0; Date.now = () => now;
    try {
      fire(h, { sourceMessageId: "m0" }); now = T0 + 15_000; fire(h, { sourceMessageId: "m0" }); now = T0 + 30_000;
      // the 3rd refusal is the owner's turn: the production observer binds the ticket, then transfers it at the escalated limit
      h.turns.set("t1", turn({ providerTurnId: "turn-owner", ownerContinuation: ticket, generation: "g1", providerInstanceId: "hermes", sourceMessageId: "m1" }));
      h.fn.observeOwnerLimitProvider({ type: "turn.started", threadId: "t1", turnId: "turn-owner", providerInstanceId: "hermes" });
      h.fn.observeOwnerLimitProvider(done({ turnId: "turn-owner", providerInstanceId: "hermes" }));
      h.fn.onDirectLimitTurnCompleted(done({ turnId: "turn-owner", providerInstanceId: "hermes" }));
    } finally { Date.now = real; }
    expect(f.moves.list().map(row => [row.rowId, row.state, failoverResetAt(row)])).toEqual([["r", "applied", ESC]]); // @T:W4-9b
  });
  it("W4-9c limit card: the owner picks the backup a minute later on the card that names no time, and the chat is back at the same 10 minutes", async () => {
    const hits: any[] = [];
    const h = harness({ limitOutcome: () => ({ kind: "card" }), postLimitOffer: async (_t: unknown, _r: string, hit: unknown) => { hits.push(hit); } });
    third(h, { ownerDirect: true, sourceMessageId: "m1" });
    expect(hits).toEqual([{ resetsAt: null, until: ESC }]); // our own 10 minutes: the line and the card name no clock time
    const card = limitOfferCard({ requestId: "limit-card", engine: "Hermes", until: hits[0].until, sourceMessageId: "m1", from: HERMES, resetsAt: hits[0].resetsAt,
      choices: [{ engine: "Backup", selection: { instanceId: "backup", model: "m" }, billing: "own-key" as any }] });
    expect(card.title).toBe("Hermes is at its limit.");
    const principal = { personId: "workspace-owner", revision: 1 };
    const row: any = { id: "card", card };
    const registered: any = { ref: { approvalId: "approval" }, queue: { kind: "event-limit", ref: "q" }, delivery: "none" };
    const pending = { approvalId: "approval", call: { tool: "murage_limit_offer" }, proof: { kind: "background-job", id: "limit-offer:limit-card", botId: "bot", threadId: "t1" } };
    const f = failover();
    const answer = wiring(["answerLimitCard"], {
      limitAnswersInFlight: new Set(), limitCardPhoneCarry: new Map(), LIMIT_WAIT_OPTION: "Wait", structuredClone, limitCardAnswer, randomUUID: () => "move",
      prepareExplicitLimitApplication: (_b: string, _t: string, _s: string, to: unknown, rowId: string) => ({ rowId, to, sendId: "send" }),
      lookupApproval: () => registered, readApprovalExecution: () => registered, readContinuation: () => ({ principal: JSON.stringify(principal) }),
      producerQueue: () => ({ pendingApprovals: () => [pending] }), serviceQueue: () => ({ pendingApproval: () => pending }),
      threadHumanPrincipal: () => principal, turnAudienceIsOwner: () => true, backupVerdict: () => ({ ok: true }), backupRefusalOf: (r: string) => r, directThreadBusy: () => false,
      answerRegisteredApproval: async () => "answered", failOverThread: f.failOverThread,
      store: { cardForRequest: () => row, botByThread: () => ({ id: "bot" }), patchBot: () => {}, patchMessage: (_t: string, _id: string, patch: any) => { Object.assign(row, patch); } },
    });
    const real = Date.now; Date.now = () => T0 + 90_000;
    try { expect(await answer.answerLimitCard("t1", "limit-card", "answer", { message: card.limitOffer.choices[0].label })).toMatchObject({ status: 200 }); } finally { Date.now = real; }
    expect(f.moves.list().map(move => [move.state, failoverResetAt(move)])).toEqual([["applied", ESC]]); // @T:W4-9c
  });
  it("W4-9d controls: a reset the engine sent reaches the row unchanged, and a limit with no reset keeps the hour", () => {
    for (const [errorText, want] of [["Rate limit exceeded. Try again in 30 minutes.", T0 + 30 * 60_000], ["Rate limit exceeded: quota exceeded for this month", T0 + 60 * 60_000]] as const) {
      rmSync(dir, { recursive: true, force: true }); dir = mkdtempSync(join(tmpdir(), "brief7a-"));
      const f = failover();
      const h = harness({ failOverThread: f.failOverThread, limitFailovers: f.moves });
      h.turns.set("t1", turn({ errorText, sourceMessageId: "m1" }));
      const real = Date.now; Date.now = () => T0;
      try { h.fn.onDirectLimitTurnCompleted(done()); } finally { Date.now = real; }
      expect(f.moves.list().map(row => [row.state, failoverResetAt(row)]), errorText).toEqual([["applied", want]]); // @T:W4-9d
    }
  });
});
