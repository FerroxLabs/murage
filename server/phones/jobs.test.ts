import { serviceQueueFixture, clearServiceQueueFixture } from '../testing/service-queue-fixture.ts';
import { database } from "../database.ts";
import { runsWithoutCard } from "./registry.ts";
import { PHONE_COPY } from "./copy.ts";
import { automaticSettlement } from "../skill-switch-settlement.ts";
import { answerApproval, onLevelChange, readApproval, readApprovalExecution, recover } from "../decision/index.ts";
import { sanitizeBotDisplayMessage } from "../transcript-page.ts";
import { Store } from '../store.ts';
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.9 phone tools S12: the job state machine (design 4.4). One `it` per row of the table, a fake clock, and the interruption cases (Astra AS8).
import { describe, expect, it, vi } from "vitest";
import { PhoneJobs, REQUEST_DEADLINE_MS, type BotOutcome } from "./jobs.ts";
import type { PhoneAuthority } from "./authority.ts";
import { PHONE_ACTIONS, RESULT_MAX_BYTES, offerSchema, targetedAnswerSchema } from "../../shared/phone-jobs-contract.ts";

type Timer = { at: number; fn: () => void };
function makeRig(unlimited = false) {
  let t = 1_000_000;
  let n = 0;
  const timers = new Map<number, Timer>();
  const parked: string[] = [];
  const withdrawn: string[] = [];
  const infos: any[] = [];
  let ids = 0;
  let tokens = 0;
  clearServiceQueueFixture('phone');
  const store = new Store(() => ({ instanceId: 'fixture', model: 'fixture' }));
  const fixture = serviceQueueFixture(store);
  const world = { marked: false, noLimits: unlimited, runs: true };
  const policy: { level: "unlimited" | "ask" } = { level: unlimited ? "unlimited" : "ask" };
  const start = () => new PhoneJobs({ marked: () => world.marked, noLimits: () => world.noLimits, runsWithoutCard: () => world.runs,
    authorityFor: (thread, bot) => fixture.authorityFor(thread, bot, policy), chatStore: () => store,
    now: () => t,
    setTimer: (ms, fn) => { const id = ++n; timers.set(id, { at: t + ms, fn }); return () => { timers.delete(id); }; },
    push: { park: (job) => { infos.push(job); parked.push(job.operationId); }, withdraw: (job) => withdrawn.push(job.operationId) },
    ids: () => {
      const hex = (++ids).toString(16).padStart(12, "0");
      return `00000000-0000-4000-8000-${hex}`;
    },
    leaseToken: () => `lease${String(++tokens).padStart(38, "0")}`.padEnd(43, "x"),
  });
  const boot = () => {
    const j = start();
    fixture.queue(j.approvalQueue());
    return j;
  };
  const j = boot();
  const advance = (ms: number) => {
    const end = t + ms;
    for (;;) {
      let next: [number, Timer] | undefined;
      for (const e of timers) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
      if (!next) break;
      timers.delete(next[0]);
      t = Math.max(t, next[1].at);
      next[1].fn();
    }
    t = end;
  };
  /** Moves the clock and fires nothing: a timer that runs late. */
  const clock = (ms: number) => { t += ms; };
  return { j, boot, store, world, policy, advance, clock, parked, withdrawn, infos, pendingTimers: () => timers.size };
}
let rig = makeRig();
const jobs = () => (rig = makeRig()).j;

const authority = (over: Partial<PhoneAuthority> = {}): PhoneAuthority => ({ threadId: "t1", turnId: "u1", generation: "g1", origin: "desktop", botId: "b1", issuedAt: 0, ...over });
const CAL_ARGS = { start: "2026-10-26T09:00:00Z", end: "2026-10-26T17:00:00Z" };
const req = (over: Record<string, unknown> = {}) => ({
  authority: authority(), deviceId: "d1", capability: "calendar" as const, action: "calendar.read", args: CAL_ARGS, say: "read your calendar for today",
  provider: { id: "claude", name: "Claude" }, phoneName: "Sean's iPhone", ...over,
}) as Parameters<PhoneJobs["request"]>[0];
const live = () => new AbortController().signal;
const OK_RESULT = { events: [], truncated: false };
const lease = (j: PhoneJobs, op: string, offerId: string, deviceId = "d1") => j.lease(deviceId, op, offerId, () => true);
const token = (a: ReturnType<PhoneJobs["lease"]>) => (a as { leaseToken: string }).leaseToken;
const first = async (j: PhoneJobs, deviceId = "d1") => (await j.poll(deviceId, live()))[0];
const settled = async (p: Promise<BotOutcome>): Promise<BotOutcome | "pending"> => Promise.race([p, new Promise<"pending">((r) => setTimeout(() => r("pending"), 5))]);

describe("revocation cutoff is the LEASED write (F6, F8)", () => {
  it("revoke one tick before the LEASED write reports did not run", async () => {
    const j = jobs(); const { operationId, outcome } = j.request(req());
    const [offer] = await j.poll("d1", new AbortController().signal);
    j.revokeFor({ deviceId: "d1" });
    expect(j.lease("d1", operationId, offer.offerId, () => true)).toEqual({ active: false });
    expect((await outcome).kind).toBe("did_not_run");
  });
  it("revoke one tick after the LEASED write reports may have run and withholds the result", async () => {
    const j = jobs(); const { operationId, outcome } = j.request(req());
    const [offer] = await j.poll("d1", new AbortController().signal);
    const lease = j.lease("d1", operationId, offer.offerId, () => true);
    expect(lease.active).toBe(true);
    j.revokeFor({ deviceId: "d1" });
    expect(j.result("d1", operationId, { leaseToken: (lease as any).leaseToken, ok: true, result: { events: [] } })).toBe(409);
    expect((await outcome).kind).toBe("may_have_run");
  });
});

describe("Not now in one phone turn", () => {
  it.each(["phone", "desktop"] as const)("a %s decline leaves the other offer live but blocks a new call immediately", async source => {
    const j = jobs(), input = req();
    const a = j.request(input), b = j.request(input);
    const one = await first(j), two = await first(j);
    expect([one.operationId, two.operationId]).toEqual([a.operationId, b.operationId]);
    if (source === "phone") expect(j.decline("d1", a.operationId, one.offerId)).toBe(true);
    else expect(j.approvalQueue().answerNow(j.pendingApprovals()[0]!.approvalId, { behavior: "deny" }).state).toBe("accepted");
    // No await between the tap and the next request.
    const retry = j.request(input);
    expect(await settled(a.outcome)).toMatchObject({ kind: "declined" });
    expect(await settled(retry.outcome)).toMatchObject({ kind: "declined" });
    expect(await settled(b.outcome)).toBe("pending");
    expect(j.pendingApprovals()).toHaveLength(1);
    const taken = lease(j, b.operationId, two.offerId);
    expect(taken.active).toBe(true);
    expect(j.result("d1", b.operationId, { leaseToken: token(taken), ok: true, result: OK_RESULT })).toBe(200);
    expect((await b.outcome).kind).toBe("done");
    expect(await settled(j.request(input).outcome)).toMatchObject({ kind: "declined" });
    rig.advance(3000);
    expect(rig.parked).toEqual([]);
    expect(j.pendingApprovals()).toEqual([]);
    j.turnEnded(input.authority.generation);
    expect(await settled(j.request(input).outcome)).toBe("pending");
  });

  it("a declined result stays with its phone after job pruning", async () => {
    const j = jobs(), input = req();
    const job = j.request(input);
    const taken = lease(j, job.operationId, (await first(j)).offerId);
    expect(j.result("d1", job.operationId, { leaseToken: token(taken), ok: false, code: "declined" })).toBe(200);
    rig.advance(11 * 60000);
    expect(await settled(j.request(input).outcome)).toMatchObject({ kind: "declined" });
    expect(j.detail("d1", job.operationId)).toBeNull();
    const other = j.request({ ...input, deviceId: "d2" });
    expect(await settled(other.outcome)).toBe("pending");
    expect((await first(j, "d2")).operationId).toBe(other.operationId);
    expect(await settled(j.request(input).outcome)).toMatchObject({ kind: "declined" });
  });
});

describe("table 4.4, one case per row", () => {
  it("QUEUED + long poll from the phone: OFFERED, a card-shaped offer that matches the contract", async () => {
    const j = jobs(); const { operationId } = j.request(req());
    const offers = await j.poll("d1", live());
    expect(offers).toHaveLength(1);
    expect(offerSchema.safeParse(offers[0]).success).toBe(true);
    expect(offers[0]).toMatchObject({ operationId, capability: "calendar", action: "calendar.read", say: "read your calendar for today", provider: { id: "claude", name: "Claude" }, leaseMs: 45000 });
    expect(rig.parked).toEqual([]);
  });
  it("an idle long poll waits 20 s, answers empty, and a request during the wait is answered at once", async () => {
    const j = jobs();
    const idle = j.poll("d1", live());
    rig.advance(20000);
    expect(await idle).toEqual([]);
    const waiting = j.poll("d1", live());
    const { operationId } = j.request(req());
    const got = await waiting;
    expect(got.map((o) => o.operationId)).toEqual([operationId]);
    expect(rig.parked).toEqual([]);
  });
  it("an aborted poll answers empty", async () => {
    const j = jobs(); const ac = new AbortController();
    const p = j.poll("d1", ac.signal);
    ac.abort();
    expect(await p).toEqual([]);
  });
  it("QUEUED + 3 s with no poll: PARKED, one push to that one phone", async () => {
    const j = jobs(); const { operationId } = j.request(req());
    rig.advance(2999); expect(rig.parked).toEqual([]);
    rig.advance(1); expect(rig.parked).toEqual([operationId]);
    rig.advance(30000); expect(rig.parked).toEqual([operationId]);
  });
  it("the push layer sees the thread and the job deadline, and a leased job is not withdrawn", async () => {
    const j = jobs(); const { operationId } = j.request(req());
    rig.advance(3000);
    expect(rig.infos[0]).toMatchObject({ operationId, threadId: "t1", expiresAt: 1_000_000 + REQUEST_DEADLINE_MS });
    const offers = await j.poll("d1", live());
    j.lease("d1", operationId, offers[0].offerId, () => true);
    j.turnEndedAll();
    expect(rig.withdrawn).toEqual([]);
  });
  it("PARKED + app opened (poll): OFFERED", async () => {
    const j = jobs(); const { operationId } = j.request(req());
    rig.advance(3000);
    const offers = await j.poll("d1", live());
    expect(offers[0].operationId).toBe(operationId);
  });
  it("PARKED + app opened (targeted read by operationId and by eventRef): OFFERED, answered with the job", async () => {
    const j = jobs(); const { operationId } = j.request(req());
    rig.advance(3000);
    const a = j.byOperation("d1", operationId);
    expect(targetedAnswerSchema.safeParse(a).success).toBe(true);
    expect((a as any).jobs[0].operationId).toBe(operationId);
    const eventRef = (j as any).eventRefFor(operationId) as string;
    expect(eventRef).toMatch(/^[0-9a-f]{64}$/);
    expect((j.byEventRef("d1", eventRef) as any).jobs[0].operationId).toBe(operationId);
    expect(j.byEventRef("d1", "0".repeat(64))).toEqual({ handled: true, reason: "unknown" });
  });
  it("QUEUED, PARKED and OFFERED: 120 s from request is FAILED timeout, did not run, push withdrawn", async () => {
    for (const stage of ["queued", "parked", "offered"]) {
      const j = jobs(); const { operationId, outcome } = j.request(req());
      let spent = 0;
      if (stage === "parked") { rig.advance(3000); spent = 3000; }
      if (stage === "offered") await first(j);
      rig.advance(119999 - spent);
      expect(await settled(outcome)).toBe("pending");
      rig.advance(1);
      const o = await outcome;
      expect(o.kind).toBe("did_not_run");
      expect((o as any).line).toBe("Asked on your phone; it did not run. Open Murage on the phone and ask again.");
      expect(j.byOperation("d1", operationId)).toEqual({ handled: true, reason: "ended" });
      if (stage === "parked") expect(rig.withdrawn).toEqual([operationId]);
    }
  });
  it("OFFERED + Not now: FAILED declined", async () => {
    const j = jobs(); const { operationId, outcome } = j.request(req());
    const offer = await first(j);
    const record = readApproval(j.pendingApprovals()[0]!.approvalId)!;
    expect(j.decline("d1", operationId, offer.offerId)).toBe(true);
    expect(lease(j, operationId, offer.offerId)).toEqual({ active: false });
    expect(j.pendingApprovals()).toHaveLength(0);
    expect(readApprovalExecution(record.ref).answer?.behavior).toBe("deny");
    expect(rig.store.messageById(record.threadId, record.chatMessageId)?.card?.answered).toBe("Denied");
    expect(rig.boot().chatExpired(readApproval(record.ref.approvalId)!)).toBe(true);
    expect(await outcome).toEqual({ kind: "declined", line: "Not allowed on the phone this time." });
    expect(j.decline("d1", operationId, offer.offerId)).toBe(false);
  });
  it("decline with a dead offerId or from another device changes nothing", async () => {
    const j = jobs(); const { operationId, outcome } = j.request(req());
    const offer = await first(j);
    expect(j.decline("d1", operationId, "00000000-0000-4000-8000-ffffffffffff")).toBe(false);
    expect(j.decline("d2", operationId, offer.offerId)).toBe(false);
    expect(await settled(outcome)).toBe("pending");
  });
  it("OFFERED + Allow, every check holds: LEASED with a lease token", async () => {
    const j = jobs(); const { operationId } = j.request(req());
    const offer = await first(j);
    const a = lease(j, operationId, offer.offerId);
    expect(a.active).toBe(true);
    expect(token(a)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const t = j.byOperation("d1", operationId);
    expect(t).toMatchObject({ leased: true });
    expect(targetedAnswerSchema.safeParse(t).success).toBe(true);
  });
  it("OFFERED + Allow, a check fails: { active: false }, nothing ran, 'The phone's access changed.'", async () => {
    const j = jobs(); const { operationId, outcome } = j.request(req());
    const offer = await first(j);
    expect(j.lease("d1", operationId, offer.offerId, () => false)).toEqual({ active: false });
    expect(await outcome).toEqual({ kind: "did_not_run", line: "The phone's access changed." });
    expect(j.byOperation("d1", operationId)).toEqual({ handled: true, reason: "revoked" });
  });
  it("a recheck that throws is a failed check", async () => {
    const j = jobs(); const { operationId, outcome } = j.request(req());
    const offer = await first(j);
    expect(j.lease("d1", operationId, offer.offerId, () => { throw new Error("x"); })).toEqual({ active: false });
    expect((await outcome).kind).toBe("did_not_run");
  });
  it("LEASED + revoke of any kind: REVOKED, a later result gets 409, the bot hears may have run", async () => {
    const j = jobs(); const { operationId, outcome } = j.request(req());
    const offer = await first(j); const a = lease(j, operationId, offer.offerId);
    expect(j.revokeFor({ botId: "b1", capabilities: ["calendar"] })).toBe(1);
    expect(await outcome).toEqual({ kind: "may_have_run", line: "May have run on the phone; read it back before repeating." });
    expect(j.result("d1", operationId, { leaseToken: token(a), ok: true, result: OK_RESULT })).toBe(409);
    expect(j.byOperation("d1", operationId)).toEqual({ handled: true, reason: "revoked" });
  });
  it("LEASED + result with the right token: DONE, the result and the phone name", async () => {
    const j = jobs(); const { operationId, outcome } = j.request(req());
    const offer = await first(j); const a = lease(j, operationId, offer.offerId);
    expect(j.result("d1", operationId, { leaseToken: token(a), ok: true, result: OK_RESULT })).toBe(200);
    expect(await outcome).toEqual({ kind: "done", result: OK_RESULT, phoneName: "Sean's iPhone" });
    expect(j.byOperation("d1", operationId)).toEqual({ handled: true, reason: "done" });
  });
  it("LEASED + wrong or missing token, unknown id, job not LEASED: 409 and discarded (F10)", async () => {
    const j = jobs(); const { operationId, outcome } = j.request(req());
    expect(j.result("d1", operationId, { leaseToken: "x".repeat(43), ok: true, result: OK_RESULT })).toBe(409); // not LEASED
    const offer = await first(j); const a = lease(j, operationId, offer.offerId);
    expect(j.result("d1", operationId, { leaseToken: "x".repeat(43), ok: true, result: OK_RESULT })).toBe(409);
    expect(j.result("d1", operationId, { ok: true, result: OK_RESULT })).toBe(409);
    expect(j.result("d1", operationId, null)).toBe(409);
    expect(j.result("d1", "00000000-0000-4000-8000-0000000000ff", { leaseToken: token(a), ok: true, result: OK_RESULT })).toBe(409);
    expect(j.result("d2", operationId, { leaseToken: token(a), ok: true, result: OK_RESULT })).toBe(409);
    expect(await settled(outcome)).toBe("pending");
    expect(j.result("d1", operationId, { leaseToken: token(a), ok: true, result: OK_RESULT })).toBe(200);
    expect(j.result("d1", operationId, { leaseToken: token(a), ok: true, result: OK_RESULT })).toBe(409); // a second result
  });
  it("LEASED + 45 s with no result: FAILED timeout, may have run (180 s for messages and calls)", async () => {
    const j = jobs(); const { operationId, outcome } = j.request(req());
    const offer = await first(j); lease(j, operationId, offer.offerId);
    rig.advance(44999); expect(await settled(outcome)).toBe("pending");
    rig.advance(1);
    expect((await outcome).kind).toBe("may_have_run");
    expect(j.byOperation("d1", operationId)).toEqual({ handled: true, reason: "ended" });
    for (const [tool, args] of [["phone_text_compose", { to: ["5550100"], body: "hi" }], ["phone_call_dial", { number: "5550100" }]] as const) {
      const k = jobs(); const spec = PHONE_ACTIONS[tool];
      const r = k.request(req({ capability: spec.capability, action: spec.action, args }));
      const o = await first(k);
      expect(o.leaseMs).toBe(180000);
      lease(k, r.operationId, o.offerId);
      rig.advance(179999); expect(await settled(r.outcome)).toBe("pending");
      rig.advance(1); expect((await r.outcome).kind).toBe("may_have_run");
    }
  });
  it("QUEUED, PARKED, OFFERED + turn ends: FAILED turn_ended, did not run, push withdrawn", async () => {
    for (const stage of ["queued", "parked", "offered"]) {
      const j = jobs(); const { operationId, outcome } = j.request(req());
      if (stage === "parked") rig.advance(3000);
      if (stage === "offered") await first(j);
      j.turnEnded("g1");
      expect((await outcome).kind).toBe("did_not_run");
      expect(j.byOperation("d1", operationId)).toEqual({ handled: true, reason: "ended" });
      if (stage === "parked") expect(rig.withdrawn).toEqual([operationId]);
    }
  });
  it("turnEnded touches only that generation", async () => {
    const j = jobs();
    const a = j.request(req()); const b = j.request(req({ authority: authority({ generation: "g2" }) }));
    j.turnEnded("g2");
    expect((await b.outcome).kind).toBe("did_not_run");
    expect(await settled(a.outcome)).toBe("pending");
  });
  it("LEASED + turn ends: FAILED turn_ended, may have run, a late result gets 409", async () => {
    const j = jobs(); const { operationId, outcome } = j.request(req());
    const offer = await first(j); const a = lease(j, operationId, offer.offerId);
    j.turnEnded("g1");
    expect((await outcome).kind).toBe("may_have_run");
    expect(j.result("d1", operationId, { leaseToken: token(a), ok: true, result: OK_RESULT })).toBe(409);
  });
  it("turnEndedForThread, turnEndedForBot and turnEndedAll end matching jobs", async () => {
    const j = jobs();
    const a = j.request(req({ deviceId: "d1" }));
    const b = j.request(req({ deviceId: "d2", authority: authority({ generation: "g2", threadId: "t2", botId: "b2" }) }));
    const c = j.request(req({ deviceId: "d3", authority: authority({ generation: "g3", threadId: "t3", botId: "b3" }) }));
    j.turnEndedForThread("t1"); expect((await a.outcome).kind).toBe("did_not_run");
    j.turnEndedForBot("b2"); expect((await b.outcome).kind).toBe("did_not_run");
    expect(await settled(c.outcome)).toBe("pending");
    j.turnEndedAll(); expect((await c.outcome).kind).toBe("did_not_run");
  });
  it("QUEUED, PARKED, OFFERED + revoke: REVOKED, the open poll answers empty, a lease in flight gets { active: false }, push withdrawn", async () => {
    for (const stage of ["queued", "parked", "offered"]) {
      const j = jobs(); const { operationId, outcome } = j.request(req());
      let offerId = "00000000-0000-4000-8000-0000000000aa";
      if (stage === "parked") rig.advance(3000);
      if (stage === "offered") offerId = (await first(j)).offerId;
      expect(j.revokeFor({ deviceId: "d1" })).toBe(1);
      expect(await outcome).toEqual({ kind: "did_not_run", line: "The phone's access changed." });
      expect(j.lease("d1", operationId, offerId, () => true)).toEqual({ active: false });
      expect(j.byOperation("d1", operationId)).toEqual({ handled: true, reason: "revoked" });
      if (stage === "parked") expect(rig.withdrawn).toEqual([operationId]);
    }
  });
  it("shutdown: every non-terminal job is FAILED offline, never re-sent; did not run if never leased, else may have run", async () => {
    const j = jobs();
    const a = j.request(req({ deviceId: "d1" })); const b = j.request(req({ deviceId: "d2" }));
    const ob = await first(j, "d2"); lease(j, b.operationId, ob.offerId, "d2");
    const waiting = j.poll("d3", live());
    j.shutdown();
    expect((await a.outcome).kind).toBe("did_not_run");
    expect((await b.outcome).kind).toBe("may_have_run");
    expect(await waiting).toEqual([]);
    const gone = new AbortController(); gone.abort();
    expect(await j.poll("d1", gone.signal)).toEqual([]);
  });
});

describe("result mapping (BotOutcome)", () => {
  const leased = async (over: Record<string, unknown> = {}) => {
    const j = jobs(); const r = j.request(req(over));
    const o = await first(j); const a = lease(j, r.operationId, o.offerId);
    return { j, ...r, tok: token(a) };
  };
  it("ok true with a result that fails actionResultSchema: 422, FAILED invalid_result, may have run", async () => {
    const { j, operationId, outcome, tok } = await leased();
    expect(j.result("d1", operationId, { leaseToken: tok, ok: true, result: { events: "nope" } })).toBe(422);
    expect((await outcome).kind).toBe("may_have_run");
  });
  it("a body that is not a result shape: 422, may have run", async () => {
    const { j, operationId, outcome, tok } = await leased();
    expect(j.result("d1", operationId, { leaseToken: tok, ok: "yes" })).toBe(422);
    expect((await outcome).kind).toBe("may_have_run");
  });
  it("ok false denied: 200, did not run", async () => {
    const { j, operationId, outcome, tok } = await leased();
    expect(j.result("d1", operationId, { leaseToken: tok, ok: false, code: "denied" })).toBe(200);
    expect((await outcome).kind).toBe("did_not_run");
  });
  it("ok false unsupported: 200, did not run", async () => {
    const { j, operationId, outcome, tok } = await leased();
    expect(j.result("d1", operationId, { leaseToken: tok, ok: false, code: "unsupported" })).toBe(200);
    expect((await outcome).kind).toBe("did_not_run");
  });
  it("ok false declined: 200, the declined outcome", async () => {
    const { j, operationId, outcome, tok } = await leased();
    expect(j.result("d1", operationId, { leaseToken: tok, ok: false, code: "declined" })).toBe(200);
    expect((await outcome).kind).toBe("declined");
  });
  it("ok false too_large and invalid_result: 200, may have run", async () => {
    for (const code of ["too_large", "invalid_result"] as const) {
      const { j, operationId, outcome, tok } = await leased();
      expect(j.result("d1", operationId, { leaseToken: tok, ok: false, code })).toBe(200);
      expect((await outcome).kind).toBe("may_have_run");
    }
  });
  it("a result over 256 KB: 413, FAILED too_large, may have run (F14)", async () => {
    const { j, operationId, outcome, tok } = await leased();
    const big = { events: [], truncated: false, pad: "x".repeat(RESULT_MAX_BYTES) };
    expect(j.result("d1", operationId, { leaseToken: tok, ok: true, result: big })).toBe(413);
    expect((await outcome).kind).toBe("may_have_run");
  });
});

describe("one job per device, device isolation, no re-offer of LEASED", () => {
  it("a job from device A is invisible to device B (F19)", async () => {
    const j = jobs(); const { operationId } = j.request(req());
    expect(await j.poll("d2", (() => { const ac = new AbortController(); setTimeout(() => ac.abort(), 1); return ac.signal; })())).toEqual([]);
    expect(j.byOperation("d2", operationId)).toEqual({ handled: true, reason: "unknown" });
    expect(j.byEventRef("d2", (j as any).eventRefFor(operationId))).toEqual({ handled: true, reason: "unknown" });
    expect(j.decline("d2", operationId, "00000000-0000-4000-8000-0000000000aa")).toBe(false);
    expect(j.lease("d2", operationId, "00000000-0000-4000-8000-0000000000aa", () => true)).toEqual({ active: false });
    expect(j.byOperation("d1", "00000000-0000-4000-8000-0000000000ee")).toEqual({ handled: true, reason: "unknown" });
  });
  it("LEASED is never re-offered, and a second job waits while one is in flight", async () => {
    const j = jobs(); const a = j.request(req()); const b = j.request(req({ action: "calendar.read" }));
    const oa = await first(j); expect(oa.operationId).toBe(a.operationId);
    lease(j, a.operationId, oa.offerId);
    const ac = new AbortController(); const p = j.poll("d1", ac.signal); ac.abort();
    expect(await p).toEqual([]);
    expect(j.byOperation("d1", b.operationId)).toEqual({ handled: true, reason: "unknown" });
    expect(j.lease("d1", a.operationId, oa.offerId, () => true)).toEqual({ active: false });
    const ta = j.byOperation("d1", a.operationId);
    expect(ta).toMatchObject({ leased: true });
  });
  it("after the first job ends the second is offered", async () => {
    const j = jobs(); const a = j.request(req()); const b = j.request(req());
    const oa = await first(j); const la = lease(j, a.operationId, oa.offerId);
    j.result("d1", a.operationId, { leaseToken: token(la), ok: true, result: OK_RESULT });
    expect((await first(j)).operationId).toBe(b.operationId);
  });
  it("requeue gives a new offerId (F23) and the old one is dead", async () => {
    const j = jobs(); const { operationId } = j.request(req());
    const a = await first(j);
    j.requeue("d1");
    const b = await first(j);
    expect(b.operationId).toBe(operationId);
    expect(b.offerId).not.toBe(a.offerId);
    expect(j.lease("d1", operationId, a.offerId, () => true)).toEqual({ active: false });
    expect(lease(j, operationId, b.offerId).active).toBe(true);
  });
  it("requeue restarts the 3 s park clock for the job it put back", async () => {
    const j = jobs(); const { operationId } = j.request(req());
    await first(j); j.requeue("d1");
    expect(rig.parked).toEqual([]);
    rig.advance(3000);
    expect(rig.parked).toEqual([operationId]);
  });
  it("revokeFor scopes by device, bot and capability", async () => {
    const j = jobs();
    j.request(req({ deviceId: "d1" }));
    j.request(req({ deviceId: "d2", capability: "reminders", action: "reminders.read", args: {} }));
    j.request(req({ deviceId: "d3", authority: authority({ generation: "g9", botId: "b9" }) }));
    expect(j.revokeFor({ botId: "b1", capabilities: ["contacts"] })).toBe(0);
    expect(j.revokeFor({ botId: "b1", capabilities: ["reminders"] })).toBe(1);
    expect(j.revokeFor({ deviceId: "d3" })).toBe(1);
    expect(j.revokeFor({ botId: "b1" })).toBe(1);
    expect(j.revokeFor({ botId: "b1" })).toBe(0);
  });
});

describe("interruptions (Astra AS8)", () => {
  it("late lease answer after backgrounding: still LEASED, a denied result gives 200 and did not run", async () => {
    const j = jobs(); const { operationId, outcome } = j.request(req());
    const o = await first(j); const a = lease(j, operationId, o.offerId);
    expect(a.active).toBe(true);
    j.requeue("d1");
    expect(j.byOperation("d1", operationId)).toMatchObject({ leased: true });
    expect(j.result("d1", operationId, { leaseToken: token(a), ok: false, code: "denied" })).toBe(200);
    expect((await outcome).kind).toBe("did_not_run");
  });
  it("late lease answer after backgrounding with no result: the 45 s timer gives may have run", async () => {
    const j = jobs(); const { operationId, outcome } = j.request(req());
    const o = await first(j); lease(j, operationId, o.offerId);
    j.requeue("d1");
    rig.advance(45000);
    expect((await outcome).kind).toBe("may_have_run");
  });
  it("lost foreground-off then reopen: a fresh poll and a targeted read offer the same number, and an earlier card's press on that phone counts once", async () => {
    const j = jobs(); const { operationId } = j.request(req());
    const A = await first(j);
    const B = await first(j);
    const C = (j.byOperation("d1", operationId) as any).jobs[0];
    expect([B.operationId, C.operationId]).toEqual([operationId, operationId]);
    expect([B.offerId, C.offerId]).toEqual([A.offerId, A.offerId]);
    expect(lease(j, operationId, A.offerId).active).toBe(true);
    expect(lease(j, operationId, A.offerId)).toEqual({ active: false });
  });
  it("a targeted read while OFFERED keeps the offerId of the open card", async () => {
    const j = jobs(); const { operationId } = j.request(req());
    const A = await first(j);
    const t = j.byOperation("d1", operationId) as any;
    expect(t.jobs[0].offerId).toBe(A.offerId);
  });
  it("requeue never touches a LEASED job", async () => {
    const j = jobs(); const { operationId } = j.request(req());
    const o = await first(j); lease(j, operationId, o.offerId);
    j.requeue("d1");
    expect(await j.poll("d1", (() => { const ac = new AbortController(); ac.abort(); return ac.signal; })())).toEqual([]);
    expect(j.byOperation("d1", operationId)).toMatchObject({ leased: true });
  });
  it("abrupt restart after LEASED: a new PhoneJobs has no job, the old one's shutdown said may have run", async () => {
    const j = jobs(); const { operationId, outcome } = j.request(req());
    const o = await first(j); const a = lease(j, operationId, o.offerId);
    j.shutdown();
    expect((await outcome).kind).toBe("may_have_run");
    const fresh = jobs();
    expect(fresh.result("d1", operationId, { leaseToken: token(a), ok: true, result: OK_RESULT })).toBe(409);
    expect(fresh.byOperation("d1", operationId)).toEqual({ handled: true, reason: "unknown" });
  });
});

describe("S14 additions", () => {
  it("revokeFor for a device answers its open long poll at once, and a revoke for another scope does not", async () => {
    const j = jobs();
    const waiting = j.poll("d1", live());
    const other = j.poll("d2", live());
    j.revokeFor({ botId: "nobody" });
    expect(await Promise.race([waiting, new Promise((r) => setTimeout(() => r("open"), 5))])).toBe("open");
    j.revokeFor({ deviceId: "d1" });
    expect(await waiting).toEqual([]);
    expect(await Promise.race([other, new Promise((r) => setTimeout(() => r("open"), 5))])).toBe("open");
  });
  it("detail names a job to its own device only", () => {
    const j = jobs(); const { operationId } = j.request(req());
    expect(j.detail("d1", operationId)).toMatchObject({ action: "calendar.read", capability: "calendar", phoneName: "Sean's iPhone", state: "QUEUED" });
    expect(j.detail("d2", operationId)).toBeNull();
    expect(j.detail("d1", "nope")).toBeNull();
  });
});

describe("a card stays open while the phone keeps polling", () => {
  /** The phone's own loop: it shows the first offer and ignores every later one of the same job. */
  const openCard = async (over: Record<string, unknown> = {}) => {
    const j = jobs(); const { operationId, outcome } = j.request(req(over));
    const card = await first(j);
    for (let i = 0; i < 3; i++) { rig.advance(1000); expect((await first(j)).operationId).toBe(operationId); }
    return { j, operationId, outcome, card };
  };
  const desktopAllow = (j: PhoneJobs) => {
    const [pending] = j.pendingApprovals();
    expect(j.approvalQueue().answerNow(pending!.approvalId, { behavior: "allow" }).state).not.toBe("failed");
  };
  const nothingOffered = async (j: PhoneJobs) => { const ac = new AbortController(); ac.abort(); expect(await j.poll("d1", ac.signal)).toEqual([]); };

  it("Allow with the first number after three polls runs, once", async () => {
    const { j, operationId, outcome, card } = await openCard();
    const a = lease(j, operationId, card.offerId);
    expect(a.active).toBe(true);
    expect(lease(j, operationId, card.offerId)).toEqual({ active: false });
    expect(j.result("d1", operationId, { leaseToken: token(a), ok: true, result: OK_RESULT })).toBe(200);
    expect((await outcome).kind).toBe("done");
  });
  it("Not now with the first number after three polls declines, and the request does not come back", async () => {
    const { j, operationId, outcome, card } = await openCard();
    expect(j.decline("d1", operationId, card.offerId)).toBe(true);
    expect((await outcome).kind).toBe("declined");
    await nothingOffered(j);
  });
  it("Allow just inside the 120 s runs; at 120 s the number is refused", async () => {
    const inside = await openCard();
    rig.advance(REQUEST_DEADLINE_MS - 3001);
    expect(lease(inside.j, inside.operationId, inside.card.offerId).active).toBe(true);
    const late = await openCard();
    rig.advance(REQUEST_DEADLINE_MS - 3000);
    expect(lease(late.j, late.operationId, late.card.offerId)).toEqual({ active: false });
    expect(late.j.decline("d1", late.operationId, late.card.offerId)).toBe(false);
    expect((await late.outcome).kind).toBe("did_not_run");
  });
  it("a desktop Allow while the card is open: Allow on the phone still runs, once", async () => {
    const { j, operationId, card } = await openCard();
    desktopAllow(j);
    expect((await first(j)).permission).toBe("run");
    expect(lease(j, operationId, card.offerId).active).toBe(true);
    expect(lease(j, operationId, card.offerId)).toEqual({ active: false });
  });
  it("a desktop Allow while the card is open: Not now on the phone still declines, and the request does not come back", async () => {
    const { j, operationId, outcome, card } = await openCard();
    desktopAllow(j);
    expect((await first(j)).permission).toBe("run");
    expect(j.decline("d1", operationId, card.offerId)).toBe(true);
    expect((await outcome).kind).toBe("declined");
    await nothingOffered(j);
  });
  it.each<[string, (j: PhoneJobs) => PhoneJobs, string]>([
    ["the phone left and came back", (j) => { j.requeue("d1"); return j; }, "d1"],
    ["the computer restarted", (j) => { j.shutdown(); return jobs(); }, "d1"],
    ["another phone answers", (j) => j, "d2"],
    ["the phone was removed", (j) => { j.revokeFor({ deviceId: "d1" }); return j; }, "d1"],
    ["the phone no longer reports the capability", (j) => { j.revokeFor({ deviceId: "d1", capabilities: ["calendar"] }); return j; }, "d1"],
    ["the turn ended", (j) => { j.turnEnded("g1"); return j; }, "d1"],
  ])("still refused with the first number: %s", async (_name, change, deviceId) => {
    const { j, operationId, card } = await openCard();
    const after = change(j);
    if (_name === "the phone left and came back") expect((await first(after)).offerId).not.toBe(card.offerId);
    expect(after.decline(deviceId, operationId, card.offerId)).toBe(false);
    expect(lease(after, operationId, card.offerId, deviceId)).toEqual({ active: false });
  });
});

describe("two requests waiting, and a timer that runs late (PHONESHARED rows 25, 26)", () => {
  it("the second request's notification opens it while the first card is open; both can be answered and each runs once", async () => {
    const j = jobs(); const a = j.request(req()); const b = j.request(req());
    const cardA = await first(j);
    expect(cardA.operationId).toBe(a.operationId);
    const opened = j.byEventRef("d1", j.eventRefFor(b.operationId)) as { jobs: Array<{ operationId: string; offerId: string }> };
    expect(opened.jobs?.map((o) => o.operationId)).toEqual([b.operationId]);
    const lb = lease(j, b.operationId, opened.jobs[0]!.offerId);
    expect(lb.active).toBe(true);
    // one in flight per phone: nothing is offered while the second runs
    expect(j.byOperation("d1", a.operationId)).toEqual({ handled: true, reason: "unknown" });
    expect(j.result("d1", b.operationId, { leaseToken: token(lb), ok: true, result: OK_RESULT })).toBe(200);
    expect((await first(j)).offerId).toBe(cardA.offerId);
    const la = lease(j, a.operationId, cardA.offerId);
    expect(la.active).toBe(true);
    expect(j.result("d1", a.operationId, { leaseToken: token(la), ok: true, result: OK_RESULT })).toBe(200);
    expect([(await a.outcome).kind, (await b.outcome).kind]).toEqual(["done", "done"]);
    expect(lease(j, a.operationId, cardA.offerId)).toEqual({ active: false });
    expect(lease(j, b.operationId, opened.jobs[0]!.offerId)).toEqual({ active: false });
  });
  it("both handed over at once: each runs once and answers its own bot, neither is offered again, and a third waits for both", async () => {
    const j = jobs(); const a = j.request(req()); const b = j.request(req({ authority: authority({ botId: "b2", threadId: "t2", generation: "g2" }) }));
    const cardA = await first(j);
    const cardB = (j.byEventRef("d1", j.eventRefFor(b.operationId)) as { jobs: Array<typeof cardA> }).jobs[0]!;
    // the notification shows the request it came from, not the one whose card is open
    expect([cardA.bot.id, cardB.bot.id]).toEqual(["b1", "b2"]);
    const la = lease(j, a.operationId, cardA.offerId), lb = lease(j, b.operationId, cardB.offerId);
    expect([la.active, lb.active]).toEqual([true, true]);
    const c = j.request(req());
    const nothing = async () => { const ac = new AbortController(); ac.abort(); return j.poll("d1", ac.signal); };
    for (const op of [a, b]) expect(j.byOperation("d1", op.operationId)).toMatchObject({ leased: true });
    expect([lease(j, a.operationId, cardA.offerId), lease(j, b.operationId, cardB.offerId)]).toEqual([{ active: false }, { active: false }]);
    expect(await nothing()).toEqual([]);
    // one request's token never answers the other
    expect(j.result("d1", a.operationId, { leaseToken: token(lb), ok: true, result: OK_RESULT })).toBe(409);
    expect(j.result("d1", b.operationId, { leaseToken: token(lb), ok: true, result: OK_RESULT })).toBe(200);
    expect(await nothing()).toEqual([]);
    expect(await settled(a.outcome)).toBe("pending");
    expect(j.result("d1", a.operationId, { leaseToken: token(la), ok: true, result: OK_RESULT })).toBe(200);
    expect([(await a.outcome).kind, (await b.outcome).kind]).toEqual(["done", "done"]);
    for (const [op, lt] of [[a, la], [b, lb]] as const) expect(j.result("d1", op.operationId, { leaseToken: token(lt), ok: true, result: OK_RESULT })).toBe(409);
    expect((await first(j)).operationId).toBe(c.operationId);
  });
  it.each<[string, (j: PhoneJobs, op: string, offerId: string) => Promise<unknown>, unknown]>([
    ["a poll", async (j) => { const ac = new AbortController(); ac.abort(); return j.poll("d1", ac.signal); }, []],
    ["a notification opened", async (j, op) => j.byEventRef("d1", j.eventRefFor(op)), { handled: true, reason: "ended" }],
    ["a targeted read", async (j, op) => j.byOperation("d1", op), { handled: true, reason: "ended" }],
    ["the hand-over", async (j, op, offerId) => lease(j, op, offerId), { active: false }],
    ["Not now", async (j, op, offerId) => j.decline("d1", op, offerId), false],
  ])("past 120 s with the timer not fired, %s shows and hands over nothing, and the late timer ends nothing twice", async (_name, act, want) => {
    const j = jobs(); const { operationId, outcome } = j.request(req());
    const card = await first(j);
    rig.clock(REQUEST_DEADLINE_MS);
    expect(await act(j, operationId, card.offerId)).toEqual(want);
    expect(await settled(outcome)).toMatchObject({ kind: "did_not_run", reason: "timeout" });
    rig.advance(0);
    expect(rig.pendingTimers()).toBe(0);
  });
  it("only running out of time carries the reason: not a refusal, a stop or a lost right", async () => {
    const outcomeOf = async (act: (j: PhoneJobs, op: string, offerId: string) => void) => {
      const j = jobs(); const { operationId, outcome } = j.request(req());
      act(j, operationId, (await first(j)).offerId);
      return outcome;
    };
    expect(await outcomeOf(() => rig.advance(REQUEST_DEADLINE_MS))).toMatchObject({ kind: "did_not_run", reason: "timeout" });
    expect(await outcomeOf((j, op, offer) => { lease(j, op, offer); rig.advance(45000); })).toMatchObject({ kind: "may_have_run", reason: "timeout" });
    for (const act of [
      (j: PhoneJobs, op: string, offer: string) => { j.decline("d1", op, offer); },
      (j: PhoneJobs) => { j.turnEnded("g1"); },
      (j: PhoneJobs, op: string, offer: string) => { j.lease("d1", op, offer, () => false); },
      (j: PhoneJobs, op: string, offer: string) => { lease(j, op, offer); j.revokeFor({ deviceId: "d1" }); },
    ]) expect(await outcomeOf(act)).not.toHaveProperty("reason");
  });
});

describe("may the phone skip its card? (PHONESHARED rows 2, 4, 5, 6, 7, 9)", () => {
  const pending = (j: PhoneJobs) => j.pendingApprovals()[0]!;
  const allow = (j: PhoneJobs) => { expect(j.approvalQueue().answerNow(pending(j).approvalId, { behavior: "allow" }).state).not.toBe("failed"); };
  /** A request approved while the bot is on No limits (a raise answers the open card by itself), or by the owner on the desktop. */
  const approved = async (by: "no-limits" | "desktop") => {
    const j = jobs(); const { operationId, outcome } = j.request(req());
    rig.world.noLimits = by === "no-limits";
    allow(j);
    return { j, operationId, outcome };
  };
  it.each(["no-limits", "desktop"] as const)("unmarked, approved by %s: silent, and it runs", async (by) => {
    const { j, operationId } = await approved(by);
    const offer = await first(j);
    expect(offer.permission).toBe("run");
    expect(lease(j, operationId, offer.offerId).active).toBe(true);
  });
  it.each(["no-limits", "desktop"] as const)("marked, approved by %s: always the card, and a notification", async (by) => {
    const { j, operationId } = await approved(by);
    rig.world.marked = true;
    rig.advance(3000);
    expect(rig.parked).toEqual([operationId]);
    const offer = await first(j);
    expect(offer).not.toHaveProperty("permission");
    expect(j.byOperation("d1", operationId)).not.toHaveProperty("jobs.0.permission");
    expect(lease(j, operationId, offer.offerId).active).toBe(true);
  });
  it.each<[string, () => void]>([
    ["the level is lowered", () => { rig.world.noLimits = false; }],
    ["the computer becomes marked", () => { rig.world.marked = true; }],
  ])("a silent offer, then %s before the hand-over: not handed over, and the card shows next", async (_name, change) => {
    const { j, operationId, outcome } = await approved("no-limits");
    const silent = await first(j);
    expect(silent.permission).toBe("run");
    change();
    expect(lease(j, operationId, silent.offerId)).toEqual({ active: false });
    expect(await settled(outcome)).toBe("pending");
    const card = await first(j);
    expect(card.operationId).toBe(operationId);
    expect(card).not.toHaveProperty("permission");
    expect(card.offerId).not.toBe(silent.offerId);
    expect(lease(j, operationId, silent.offerId)).toEqual({ active: false });
    expect(lease(j, operationId, card.offerId).active).toBe(true);
  });
  it("a desktop press stands when the bot was never on No limits, and a marked computer still sends it as a card", async () => {
    const { j, operationId } = await approved("desktop");
    const silent = await first(j);
    rig.world.marked = true;
    expect(lease(j, operationId, silent.offerId)).toEqual({ active: false });
    expect(await first(j)).not.toHaveProperty("permission");
  });
  it("a card open on the phone turns silent and back into a card: its number still counts, and the silent one does not", async () => {
    const j = jobs(); const { operationId } = j.request(req());
    const card = await first(j);
    rig.world.noLimits = true; allow(j);
    const silent = await first(j);
    expect(silent.permission).toBe("run");
    expect(silent.offerId).not.toBe(card.offerId);
    rig.world.noLimits = false;
    expect((await first(j)).offerId).toBe(card.offerId);
    expect(lease(j, operationId, silent.offerId)).toEqual({ active: false });
    expect(lease(j, operationId, card.offerId).active).toBe(true);
  });
  it.each<[string, () => void]>([
    ["the computer becomes marked", () => { rig.world.marked = true; }],
    ["the level is lowered", () => { rig.world.noLimits = false; }],
  ])("a silent request already waiting with the app closed, then %s: no second notification, and the card shows", async (_name, change) => {
    const { j, operationId } = await approved("no-limits");
    rig.advance(20000);
    expect(rig.parked).toEqual([operationId]);
    change();
    rig.advance(5000);
    expect(rig.parked).toEqual([operationId]);
    rig.advance(20000);
    expect(rig.parked).toEqual([operationId]);
    expect(await first(j)).not.toHaveProperty("permission");
  });
  it("a silent request with the app closed sends one notification, and nothing is left ticking when it ends", async () => {
    const { operationId, outcome } = await approved("no-limits");
    rig.advance(REQUEST_DEADLINE_MS);
    expect(await outcome).toMatchObject({ kind: "did_not_run", reason: "timeout" });
    expect([rig.parked, rig.pendingTimers()]).toEqual([[operationId], 0]);
  });
  it("when the mark cannot be read, the card shows", async () => {
    const { j } = await approved("no-limits");
    Object.defineProperty(rig.world, "marked", { get() { throw new Error("unreadable"); } });
    expect(await first(j)).not.toHaveProperty("permission");
  });
});

describe("PHONERUN-1028: a request nobody has to press for still reaches the phone", () => {
  const allow = (j: PhoneJobs) => { expect(j.approvalQueue().answerNow(j.pendingApprovals()[0]!.approvalId, { behavior: "allow" }).state).not.toBe("failed"); };
  it.each(["no-limits", "desktop"] as const)("an app that knows only cards, approved by %s: the card, and it runs after a press", async (by) => {
    const j = jobs(); rig.world.runs = false; rig.world.noLimits = by === "no-limits";
    const { operationId, outcome } = j.request(req());
    allow(j);
    const offer = await first(j);
    expect(offer).not.toHaveProperty("permission");
    const held = lease(j, operationId, offer.offerId);
    expect(held.active).toBe(true);
    expect(j.result("d1", operationId, { leaseToken: token(held), ok: true, result: OK_RESULT })).toBe(200);
    expect((await outcome).kind).toBe("done");
  });
  it("the app is updated while the request waits: it runs without the card", async () => {
    const j = jobs(); rig.world.runs = false; rig.world.noLimits = true;
    j.request(req()); allow(j);
    expect(await first(j)).not.toHaveProperty("permission");
    rig.world.runs = true;
    expect((await first(j)).permission).toBe("run");
  });
  it("an app version that cannot be read: the card", async () => {
    const j = jobs(); rig.world.noLimits = true;
    Object.defineProperty(rig.world, "runs", { get() { throw new Error("unreadable"); } });
    j.request(req()); allow(j);
    expect(await first(j)).not.toHaveProperty("permission");
  });
  it("Murage closed on the phone: one notification, then it runs without a card when opened", async () => {
    const j = jobs(); rig.world.noLimits = true;
    const { operationId } = j.request(req()); allow(j);
    rig.advance(30_000);
    expect(rig.parked).toEqual([operationId]);
    expect((await first(j)).permission).toBe("run");
  });
  it("Murage open on the phone: no notification", async () => {
    const j = jobs(); rig.world.noLimits = true;
    const polling = j.poll("d1", live());
    j.request(req()); allow(j);
    await polling;
    // The app in front asks again a second after every answer.
    for (let i = 0; i < 30; i++) { rig.advance(1000); await first(j); }
    expect(rig.parked).toEqual([]);
  });
  it.each([["a card", false], ["a request that needs no press", true]] as const)("%s given to the poll of an app that then went away without a word: one notification, and it still runs once", async (_name, silent) => {
    const j = jobs(); rig.world.noLimits = silent;
    const { operationId } = j.request(req()); if (silent) allow(j);
    const card = await first(j);
    expect(card.permission).toBe(silent ? "run" : undefined);
    rig.advance(1000); await first(j);
    expect(rig.parked).toEqual([]);
    rig.advance(30_000);
    expect(rig.parked).toEqual([operationId]);
    // Back for one poll, and away again: the owner was told already.
    expect((await first(j)).offerId).toBe(card.offerId);
    rig.advance(30_000);
    expect(rig.parked).toEqual([operationId]);
    expect(lease(j, operationId, card.offerId).active).toBe(true);
    expect(lease(j, operationId, card.offerId)).toEqual({ active: false });
    // Taken after all: nothing is left to open. (A pressed card's notification goes with its answer.)
    if (silent) expect(rig.withdrawn).toEqual([operationId]);
  });
  it.each([["cancelled", true], ["left waiting", false]] as const)("asked while the poll of an app that went away is given an earlier request, which is then %s: each gets its own notification", async (_name, cancelled) => {
    const j = jobs();
    const a = j.request(req()); const held = lease(j, a.operationId, (await first(j)).offerId);
    const open = j.poll("d1", live());
    const b = j.request(req({ authority: authority({ generation: "g2" }) }));
    expect(j.result("d1", a.operationId, { leaseToken: token(held), ok: true, result: OK_RESULT })).toBe(200);
    // The app is gone without a word: its poll is still open here, and is given B.
    const c = j.request(req());
    expect((await open).map((offer) => offer.operationId)).toEqual([b.operationId]);
    if (cancelled) j.turnEnded("g2");
    rig.advance(3000);
    expect([...rig.parked].sort()).toEqual(cancelled ? [c.operationId] : [b.operationId, c.operationId]);
    rig.advance(30_000);
    expect(rig.parked).toHaveLength(cancelled ? 1 : 2);
    // Opened from its own notification, it still runs once.
    const answer = j.byOperation("d1", c.operationId) as { jobs: Array<{ offerId: string }> };
    expect(lease(j, c.operationId, answer.jobs[0]!.offerId).active).toBe(true);
    expect(lease(j, c.operationId, answer.jobs[0]!.offerId)).toEqual({ active: false });
  });
  it("approved on the computer while an open poll is given an earlier request: its own notification still goes out", async () => {
    const j = jobs(); rig.world.noLimits = true;
    const a = j.request(req()); const held = lease(j, a.operationId, (await first(j)).offerId);
    const open = j.poll("d1", live());
    const b = j.request(req()); const c = j.request(req());
    expect(j.result("d1", a.operationId, { leaseToken: token(held), ok: true, result: OK_RESULT })).toBe(200);
    const item = j.pendingApprovals().find((pending) => pending.ref === c.operationId)!;
    expect(j.approvalQueue().answerNow(item.approvalId, { behavior: "allow" }).state).not.toBe("failed");
    expect((await open).map((offer) => offer.operationId)).toEqual([b.operationId]);
    rig.advance(3000);
    expect([...rig.parked].sort()).toEqual([b.operationId, c.operationId]);
  });
  it("an app that polls again while its given-up poll is still open: the request goes to the new one", async () => {
    const j = jobs();
    const givenUp = j.poll("d1", live()); const alive = j.poll("d1", live());
    const { operationId } = j.request(req());
    rig.advance(1000);
    const got = await Promise.race([alive, new Promise<"pending">((r) => setTimeout(() => r("pending"), 5))]);
    expect(got).toMatchObject([{ operationId }]);
    expect(await givenUp).toEqual([]);
  });
});

describe("one question per phone request", () => {
  function timer(j: PhoneJobs, a = authority()) {
    const job = j.request(req({ authority: a, capability: "alarms", action: "alarms.timer", args: { seconds: 60 }, say: "start a timer", phoneName: "Phone" }));
    const record = readApproval(j.pendingApprovals().find(i => i.ref === job.operationId)!.approvalId)!;
    const display = () => sanitizeBotDisplayMessage(rig.store.messageById(record.threadId, record.chatMessageId), { authorship: "bot" });
    return { ...job, display, ref: record.ref };
  }
  it.each([
    ["ios", "1.0.2", "companion", false], ["android", "1.0.13", "companion", false],
    ["ios", "1.0.1", "desktop", false], ["android", "1.0.12", "desktop", false],
    ["ios", "1.0.2", "desktop", true],
  ] as const)("%s %s, %s request, marked %s: only the phone can allow it once", async (platform, appVersion, origin, marked) => {
    const j = jobs();
    rig.world.runs = runsWithoutCard({ platform, appVersion });
    rig.world.marked = marked;
    const waiting = first(j), job = timer(j, authority({ origin })), card = await waiting;
    expect(card).not.toHaveProperty("permission");
    expect(job.display().card).toMatchObject({ options: ["Cancel"], held: PHONE_COPY.notOnScreen });
    expect((await first(j)).offerId).toBe(card.offerId);
    const op = job.operationId, held = lease(j, op, card.offerId);
    expect(held.active).toBe(true);
    expect(j.byOperation("d1", op)).toMatchObject({ leased: true });
    expect(lease(j, op, card.offerId)).toEqual({ active: false });
    expect(j.decline("d1", op, card.offerId)).toBe(false);
    expect(j.result("d1", op, { leaseToken: token(held), ok: true, result: { outcome: "set" } })).toBe(200);
    expect(await job.outcome).toMatchObject({ kind: "done", result: { outcome: "set" } });
    expect(job.display().card).toMatchObject({ answered: "Allowed" });
    await answerApproval(job.ref, { behavior: "deny" });
    expect(job.display().card).toMatchObject({ answered: "Allowed" });
  });
  const unknown = { id: "unknown", name: "another AI service" };
  it.each(["Allow", "Not now", "timeout"] as const)("No limits asks the phone alone for an unknown calendar read: %s", async end => {
    const { j, advance, store } = makeRig(true);
    const job = j.request(req({ provider: unknown, authority: authority({ origin: "no-limits" }) }));
    const offer = await first(j);
    expect(offer.permission).toBeUndefined();
    const { ref, threadId, chatMessageId } = readApproval(j.pendingApprovals()[0]!.approvalId)!;
    const card = () => store.messageById(threadId, chatMessageId)?.card;
    expect(card()).toMatchObject({ held: PHONE_COPY.notOnScreen, options: ["Cancel"] });
    await answerApproval(ref, { behavior: "allow" });
    expect(readApproval(ref.approvalId)?.state).toBe("open");
    expect(lease(j, job.operationId, offer.offerId, "d2")).toEqual({ active: false });
    expect((await first(j)).permission).toBeUndefined();
    if (end === "Allow") {
      const held = lease(j, job.operationId, offer.offerId);
      expect(held.active).toBe(true);
      expect(j.result("d1", job.operationId, { leaseToken: token(held), ok: true, result: OK_RESULT })).toBe(200);
      expect(card()?.answered).toBe("Allowed");
    } else if (end === "Not now") {
      expect(j.decline("d1", job.operationId, offer.offerId)).toBe(true);
      expect(card()?.answered).toBe("Denied");
    } else {
      advance(REQUEST_DEADLINE_MS);
      expect(card()).toMatchObject({ answered: "unavailable", held: PHONE_COPY.expired });
    }
    expect(lease(j, job.operationId, offer.offerId)).toEqual({ active: false });
    expect((await job.outcome).kind).toBe(end === "Allow" ? "done" : end === "Not now" ? "declined" : "did_not_run");
    expect(j.pendingApprovals()).toEqual([]);
  });
  it.each(["earlier Allow", "raise to No limits"])("keeps an unknown service on the phone after %s", async change => {
    const j = jobs(), job = j.request(req({ provider: unknown }));
    const offer = await first(j);
    expect(offer.permission).toBeUndefined();
    if (change === "earlier Allow") {
      expect(j.approvalQueue().answerNow(j.pendingApprovals()[0]!.approvalId, { behavior: "allow" }).state).toBe("accepted");
    } else {
      rig.world.noLimits = true;
      rig.policy.level = "unlimited";
      await onLevelChange("b1");
    }
    expect(await first(j)).toEqual(offer);
    expect(lease(j, job.operationId, offer.offerId).active).toBe(true);
  });
  it("ends the job without a token if SQLite rejects the handoff", async () => {
    const j = jobs(), job = timer(j), offer = await first(j);
    const take = () => lease(j, job.operationId, offer.offerId);
    database().exec(`CREATE TEMP TRIGGER fail_handoff BEFORE UPDATE ON messages
      WHEN json_extract(NEW.json,'$.card.answered')='Allowed' BEGIN SELECT RAISE(ABORT,'write failed'); END`);
    try { expect(take()).toEqual({ active: false }); }
    finally { database().exec("DROP TRIGGER fail_handoff"); }
    expect(take()).toEqual({ active: false });
    expect(j.byOperation("d1", job.operationId)).toEqual({ handled: true, reason: "ended" });
    expect(await job.outcome).toMatchObject({ kind: "did_not_run", line: expect.stringMatching(/did not run/) });
    closed(j, job);
    expect(job.display().card).toMatchObject({ held: expect.stringMatching(/did not run/) });
  });
  it("does not bypass the handoff if an approval lost its chat card", async () => {
    const j = jobs(), job = timer(j), offer = await first(j);
    const record = readApproval(job.ref.approvalId)!;
    database().prepare("DELETE FROM messages WHERE thread_id=? AND id=?").run(record.threadId, record.chatMessageId);
    expect(lease(j, job.operationId, offer.offerId)).toEqual({ active: false });
    expect(lease(j, job.operationId, offer.offerId)).toEqual({ active: false });
    expect(await job.outcome).toMatchObject({ kind: "did_not_run" });
    expect(rig.store.messagesFor(record.threadId).at(-1)?.text).toMatch(/did not run/);
  });
  it.each(["before lease", "after lease", "after result"])("recovers a crash %s without offering the job again", async when => {
    const j = jobs(), chat = rig.store.createBot({}, { seedMessages: false });
    const job = timer(j, authority({ threadId: chat.threadId, botId: chat.id })), offer = await first(j);
    if (when !== "before lease") {
      const held = lease(j, job.operationId, offer.offerId);
      expect(held.active).toBe(true);
      if (when === "after result") expect(j.result("d1", job.operationId, { leaseToken: token(held), ok: true, result: { outcome: "set" } })).toBe(200);
    }
    const next = rig.boot();
    await recover();
    expect(lease(next, job.operationId, offer.offerId)).toEqual({ active: false });
    expect(next.chatExpired(readApproval(job.ref.approvalId)!)).toBe(when === "before lease");
    expect(job.display().card).toMatchObject(when === "before lease"
      ? { answered: "unavailable", held: PHONE_COPY.restarted } : { answered: "Allowed", dismissed: true });
    const notices = rig.store.messagesFor(chat.threadId).filter(m => m.kind === "text" && m.text === PHONE_COPY.mayHaveRun);
    expect(notices).toHaveLength(when === "after lease" ? 1 : 0);
  });
  it("a start that cannot see the chat yet keeps the line for the next one", async () => {
    const j = jobs(), chat = rig.store.createBot({}, { seedMessages: false });
    const job = timer(j, authority({ threadId: chat.threadId, botId: chat.id })), offer = await first(j);
    expect(lease(j, job.operationId, offer.offerId).active).toBe(true);
    const notices = () => rig.store.messagesFor(chat.threadId).filter(m => m.text === PHONE_COPY.mayHaveRun).length;
    const missing = vi.spyOn(rig.store, "botByThread").mockReturnValue(undefined as never);
    rig.boot();
    await recover();
    missing.mockRestore();
    expect(notices()).toBe(0);
    await recover();
    expect(notices()).toBe(1);
  });
  it("keeps No limits silent without a card and reports an interrupted lease once", async () => {
    rig = makeRig(true);
    const { id: botId, threadId } = rig.store.createBot({}, { seedMessages: false });
    const j = rig.j, job = j.request(req({ authority: authority({ botId, threadId }) })), offer = await first(j);
    expect(j.pendingApprovals()).toEqual([]);
    expect(offer.permission).toBe("run");
    expect(lease(j, job.operationId, offer.offerId).active).toBe(true);
    const lines = () => rig.store.messagesFor(threadId).map(m => m.text);
    expect(lines()).toEqual([]);
    rig.boot();
    await recover();
    await recover();
    expect(lines()).toEqual([PHONE_COPY.mayHaveRun]);
  });
  it("offers a second phone request on the next poll while the computer request is unanswered", async () => {
    const j = jobs(), a = timer(j);
    const b = j.request(req({ authority: authority({ origin: "companion", generation: "g2" }) }));
    expect((await j.poll("d1", AbortSignal.abort()))[0]?.operationId).toBe(a.operationId);
    expect((await first(j)).operationId).toBe(b.operationId);
    await answerApproval(a.ref, { behavior: "allow" });
    expect(readApproval(a.ref.approvalId)?.state).toBe("open");
    expect(readApprovalExecution(a.ref).answer).toBeUndefined();
  });
  it("keeps a dismissed phone wait closed even without an answer", () => {
    const row = { id: "m", role: "bot", kind: "options", card: { deviceId: "d1", dismissed: true,
      held: "You'll get a request on your phone; open Murage there to allow it." } };
    expect(sanitizeBotDisplayMessage(row, { authorship: "bot" }).text).toBe("This phone request expired. Ask the bot again.");
  });
  function closed(j: PhoneJobs, job: ReturnType<typeof timer>) {
    const record = readApproval(job.ref.approvalId)!;
    expect(record.state).toBe("expired");
    expect(job.display().card).toMatchObject({ answered: "unavailable", dismissed: true });
    expect(j.chatExpired(record)).toBe(true);
    expect(j.approvalQueue().pendingApproval(job.operationId)).toBeUndefined();
  }
  it.each(["deadline", "access", "turn", "shutdown", "lease check"] as const)("closes the stored question at once on %s", async reason => {
    const j = jobs(), job = timer(j);
    rig.advance(3000);
    if (reason === "deadline") rig.advance(REQUEST_DEADLINE_MS);
    if (reason === "access") j.revokeFor({ deviceId: "d1" });
    if (reason === "turn") j.turnEnded("g1");
    if (reason === "shutdown") j.shutdown();
    if (reason === "lease check") expect(j.lease("d1", job.operationId, (await first(j)).offerId, () => false)).toEqual({ active: false });
    closed(j, job);
    expect(job.display().card).toMatchObject({ held: expect.stringMatching(reason === "deadline" ? /expired/ : reason === "turn" ? /turn ended/ : reason === "shutdown" ? /restarted/ : /access changed/) });
    expect(rig.withdrawn).toEqual([job.operationId]);
    expect(await job.outcome).toMatchObject({ kind: "did_not_run" });
  });
  it.each(["immediately", "after prune", "after restart", "after a crash", "during delivery", "late timer"])("stale presses %s cannot record an Allow", async when => {
    let j = jobs(); const job = timer(j);
    const press = () => answerApproval(job.ref, { behavior: "allow" });
    const sending = when === "during delivery" ? answerApproval(job.ref, { behavior: "allow" }, automaticSettlement("level-upgrade")) : undefined;
    if (when === "late timer") {
      rig.clock(REQUEST_DEADLINE_MS);
      expect(j.chatExpired(readApproval(job.ref.approvalId)!)).toBe(true);
    } else if (when !== "after a crash") rig.advance(REQUEST_DEADLINE_MS);
    if (when === "after prune") {
      rig.advance(600001);
      timer(j); j.turnEndedAll();
      expect(j.detail("d1", job.operationId)).toBeNull();
    }
    if (when === "after restart" || when === "after a crash") { j = rig.boot(); await recover(); }
    await Promise.all([sending, press(), press()]);
    expect(readApprovalExecution(job.ref)).toEqual({ outcome: "card", delivery: "none" });
    closed(j, job);
    if (when === "after a crash") expect(job.display().card).toMatchObject({ held: "Murage restarted before the phone ran it." });
    expect(await j.poll("d1", AbortSignal.abort())).toEqual([]);
  });
  it.each(["deadline", "restart", "lease"] as const)("a raise to No limits waits for the phone before showing approval: %s", async end => {
    let j = jobs(); const job = timer(j);
    rig.world.noLimits = true;
    const raise = () => answerApproval(job.ref, { behavior: "allow" }, automaticSettlement("level-upgrade"));
    await Promise.all([raise(), raise()]);
    expect.soft(job.display().card).toMatchObject({ answered: "Waiting for your phone.", dismissed: true });
    const offer = await first(j);
    expect(offer.permission).toBe("run");
    if (end === "lease") {
      expect(lease(j, job.operationId, offer.offerId).active).toBe(true);
      j.revokeFor({});
      expect(await job.outcome).toMatchObject({ kind: "may_have_run" });
      expect(job.display().card).toMatchObject({ answered: "Allowed" });
    } else {
      if (end === "restart") { j = rig.boot(); await recover(); }
      else rig.advance(REQUEST_DEADLINE_MS);
      closed(j, job);
    }
    expect(lease(j, job.operationId, offer.offerId)).toEqual({ active: false });
  });
});
