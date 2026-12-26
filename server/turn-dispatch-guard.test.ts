import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import {
  PendingTurnCancellations,
  RetiredTurnRegistry,
  guardTurnDispatch,
  TurnSubmissionBoundary,
  isTurnEventQuarantined,
} from "./turn-dispatch-guard.ts";

describe("turn dispatch cancellation boundary", () => {
  it("retries only before adapter invocation or after a trusted refusal", () => {
    const boundary = new TurnSubmissionBoundary();
    expect(boundary.canRetry).toBe(true);
    boundary.started(true);
    expect(boundary.canRetry).toBe(false);
    const error = new Error("MEMORY_CONTEXT_REVOKED");
    expect(() => boundary.beforeSubmit(() => { throw error; })).toThrow(error);
    expect(boundary.canRetry).toBe(true);
    expect(() => boundary.assertNotRefused()).toThrow(error);
  });

  it("keeps successful callback and ignored callback submissions unknown", () => {
    const boundary = new TurnSubmissionBoundary();
    boundary.started();
    boundary.beforeSubmit(() => {});
    expect(boundary.canRetry).toBe(false);
    expect(() => boundary.assertNotRefused()).not.toThrow();
    const ignored = new TurnSubmissionBoundary();
    ignored.started();
    expect(ignored.canRetry).toBe(false);
  });

  it("propagates cleanup failure instead of making a refused turn retryable", async () => {
    const boundary = new TurnSubmissionBoundary();
    boundary.started();
    const refusal = new Error("MEMORY_CONTEXT_REVOKED");
    expect(() => boundary.beforeSubmit(() => { throw refusal; })).toThrow(refusal);
    const cleanupFailure = new Error("provider termination is unconfirmed");
    await expect(guardTurnDispatch(Promise.resolve({turnId:"refused"}), () => false,
      async () => { throw cleanupFailure; }, () => boundary.assertNotRefused(),
    )).rejects.toBe(cleanupFailure);
  });
  it("interrupts again after a provider setup that was cancelled while pending", async () => {
    let finishSetup!: (value: { turnId: string }) => void;
    const started = new Promise<{ turnId: string }>((resolve) => {
      finishSetup = resolve;
    });
    let cancelled = false;
    const stopAfterSetup = vi.fn(async () => {});
    const guarded = guardTurnDispatch(started, () => cancelled, stopAfterSetup);

    cancelled = true;
    finishSetup({ turnId: "turn-1" });

    await expect(guarded).resolves.toEqual({ value: { turnId: "turn-1" }, cancelled: true });
    expect(stopAfterSetup).toHaveBeenCalledOnce();
  });

  it("does not interrupt a setup that still owns its dispatch", async () => {
    const stopAfterSetup = vi.fn(async () => {});
    await expect(guardTurnDispatch(
      Promise.resolve({ turnId: "turn-2" }),
      () => false,
      stopAfterSetup,
    )).resolves.toEqual({ value: { turnId: "turn-2" }, cancelled: false });
    expect(stopAfterSetup).not.toHaveBeenCalled();
  });

  it("keeps bounded tombstones so late events cannot settle a replacement turn", () => {
    const retired = new RetiredTurnRegistry(2);
    retired.retire("turn-a");
    retired.retire("turn-b");
    expect(retired.has("turn-a")).toBe(true);
    expect(retired.has("turn-b")).toBe(true);
    expect(retired.has(undefined)).toBe(false);

    retired.retire("turn-c");
    expect(retired.has("turn-a")).toBe(false);
    expect(retired.has("turn-b")).toBe(true);
    expect(retired.has("turn-c")).toBe(true);
  });

  it("gates handshake events until every cancelled owner is retired", () => {
    const pending = new PendingTurnCancellations();
    pending.mark("thread-1", "room-a");
    pending.mark("thread-1", "room-b");
    expect(pending.has("thread-1")).toBe(true);

    pending.clear("thread-1", "room-a");
    expect(pending.has("thread-1")).toBe(true);
    pending.clear("thread-1", "room-b");
    expect(pending.has("thread-1")).toBe(false);
  });

  it("expires a hung handshake without admitting turn ids captured while it was pending", () => {
    vi.useFakeTimers();
    try {
      const pending = new PendingTurnCancellations(100);
      const retired = new RetiredTurnRegistry();
      pending.mark("thread-1", "direct-a");

      expect(isTurnEventQuarantined(pending, retired, {
        threadId: "thread-1",
        turnId: "cancelled-turn",
      })).toBe(true);

      vi.advanceTimersByTime(100);
      expect(pending.has("thread-1")).toBe(false);
      expect(isTurnEventQuarantined(pending, retired, {
        threadId: "thread-1",
        turnId: "cancelled-turn",
      })).toBe(true);
      expect(isTurnEventQuarantined(pending, retired, {
        threadId: "thread-1",
        turnId: "replacement-turn",
      })).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not let an old expiry callback clear a renewed owner", () => {
    vi.useFakeTimers();
    try {
      const pending = new PendingTurnCancellations(100);
      pending.mark("thread-1", "direct-a");
      vi.advanceTimersByTime(60);
      pending.mark("thread-1", "direct-a");
      vi.advanceTimersByTime(60);
      expect(pending.has("thread-1")).toBe(true);

      vi.advanceTimersByTime(40);
      expect(pending.has("thread-1")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds a replacement until the cancelled handshake quarantine expires", async () => {
    vi.useFakeTimers();
    try {
      const pending = new PendingTurnCancellations(100);
      pending.mark("thread-1", "direct-a");
      let admitted = false;
      const waiting = pending.waitForClear("thread-1").then(() => {
        admitted = true;
      });

      await vi.advanceTimersByTimeAsync(99);
      expect(admitted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await waiting;
      expect(admitted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-checks the gate when a cancellation is renewed as waiters wake", async () => {
    const pending = new PendingTurnCancellations(30_000);
    pending.mark("thread-1", "direct-a");
    let admitted = false;
    const waiting = pending.waitForClear("thread-1").then(() => {
      admitted = true;
    });

    pending.clear("thread-1", "direct-a");
    pending.mark("thread-1", "direct-b");
    await Promise.resolve();
    expect(admitted).toBe(false);

    pending.clear("thread-1", "direct-b");
    await waiting;
    expect(admitted).toBe(true);
  });
});

it("waits for exact accepted-turn cleanup before propagating an acceptance failure",async()=>{
  const retired=new RetiredTurnRegistry();
  let finishStop!:()=>void;
  const stopped=new Promise<void>(resolve=>{finishStop=resolve;});
  let busy=true,queued=false;
  const error=new Error("MEMORY_CONTEXT_REVOKED");
  const guarded=guardTurnDispatch(Promise.resolve({turnId:"accepted-old"}),()=>false,async accepted=>{
    retired.retire(accepted.turnId);
    await stopped;
  },()=>{throw error;}).catch(cause=>{busy=false;queued=true;throw cause;});
  const rejected=expect(guarded).rejects.toBe(error);
  await Promise.resolve();await Promise.resolve();
  expect(retired.has("accepted-old")).toBe(true);
  expect(busy).toBe(true);expect(queued).toBe(false);
  finishStop();await rejected;
  expect(busy).toBe(false);expect(queued).toBe(true);
  expect(retired.has("accepted-old")).toBe(true);
});

it("validates acceptance once and does not stop an unchanged provider",async()=>{
  const stop=vi.fn(async()=>{}),accept=vi.fn();
  await expect(guardTurnDispatch(Promise.resolve({turnId:"valid"}),()=>false,stop,accept))
    .resolves.toEqual({value:{turnId:"valid"},cancelled:false});
  expect(accept).toHaveBeenCalledExactlyOnceWith({turnId:"valid"});expect(stop).not.toHaveBeenCalled();
});

// DELETE-REVOKE-SCOPE (a): a refusal at acceptance is proof that nothing was submitted only on an adapter that declares fencedWrites
// and released no write; the boundary is then sealed so the stopped adapter can never write later.
describe("sealUnwritten", () => {
  const revoked = () => new Error("MEMORY_CONTEXT_REVOKED");
  it("seals an invoked, fenced boundary with no released write: retryable, and every later write refuses before it validates", () => {
    const boundary = new TurnSubmissionBoundary();
    const notWritten = vi.fn(); boundary.onNotWritten(notWritten);
    boundary.started(true);
    const error = revoked();
    expect(boundary.sealUnwritten(error, true)).toBe(true);
    expect(boundary.canRetry).toBe(true);
    expect(() => boundary.assertNotRefused()).toThrow(error);
    const validate = vi.fn(), passed = vi.fn(); boundary.onPassed(passed);
    expect(() => boundary.beforeSubmit(validate)).toThrow(error);
    expect(validate).not.toHaveBeenCalled(); expect(passed).not.toHaveBeenCalled();
    expect(notWritten).toHaveBeenCalledTimes(1);
  });
  it("proves nothing without the flag, after a released write, before the adapter call, or once accepted", () => {
    for (const flag of [undefined, false]) {
      const boundary = new TurnSubmissionBoundary(); boundary.started();
      expect(boundary.sealUnwritten(revoked(), flag)).toBe(false);
      expect(boundary.canRetry).toBe(false);
      expect(() => boundary.beforeSubmit(() => {})).not.toThrow();
    }
    const released = new TurnSubmissionBoundary(); released.started();
    released.beforeSubmit(() => {});
    expect(released.sealUnwritten(revoked(), true)).toBe(false);
    expect(released.canRetry).toBe(false);
    // a released write whose adapter later said it did not happen still counts: it may have
    const unwritten = new TurnSubmissionBoundary(); unwritten.started();
    unwritten.beforeSubmit(() => {}); unwritten.notWritten();
    expect(unwritten.sealUnwritten(revoked(), true)).toBe(false);
    const fresh = new TurnSubmissionBoundary();
    expect(fresh.sealUnwritten(revoked(), true)).toBe(false);
    const accepted = new TurnSubmissionBoundary(); accepted.started(); accepted.acceptedBy(() => {});
    expect(accepted.sealUnwritten(revoked(), true)).toBe(false);
    expect(accepted.canRetry).toBe(false);
  });
  it("leaves an already refused boundary as it was", () => {
    const boundary = new TurnSubmissionBoundary(); boundary.started();
    const first = revoked();
    expect(() => boundary.beforeSubmit(() => { throw first; })).toThrow(first);
    expect(boundary.sealUnwritten(revoked(), true)).toBe(false);
    expect(() => boundary.assertNotRefused()).toThrow(first);
  });
});

it("pre-spawn validation does not release a prompt or spend an unwritten rebuild", () => {
  const boundary = new TurnSubmissionBoundary();
  const passed = vi.fn(), check = vi.fn();
  boundary.onPassed(passed);
  boundary.alsoCheck(check);
  boundary.started(true);
  boundary.prepare(() => boundary.beforeSubmit(() => {}));
  expect(check).toHaveBeenCalledTimes(1);
  expect(passed).not.toHaveBeenCalled();
  expect(boundary.hasReleasedSubmission).toBe(false);
  // A seal can move while the spawned process waits for MCP readiness.
  expect(() => boundary.beforeSubmit(() => { throw new Error("sealed"); })).toThrow("sealed");
  expect(boundary.canRetry).toBe(true);
  boundary.beforeSubmit(() => {});
  expect(boundary.hasReleasedSubmission).toBe(true);
  expect(passed).toHaveBeenCalledTimes(1);
});

it("preparation after a released prompt cannot authorize replay", () => {
  const boundary = new TurnSubmissionBoundary();
  boundary.started();
  boundary.beforeSubmit(() => {});
  expect(() => boundary.prepare(() => boundary.beforeSubmit(() => { throw new Error("sealed"); }))).toThrow("sealed");
  expect(boundary.hasReleasedSubmission).toBe(true);
  expect(boundary.canRetry).toBe(false);
});

it("C11 keeps prior released submissions through a later refused fence", () => {
  const boundary = new TurnSubmissionBoundary();
  const withdrawn = vi.fn(), refused = vi.fn();
  boundary.onNotWritten(withdrawn);
  boundary.started();
  boundary.acceptedBy(refused);
  boundary.beforeSubmit(() => {});
  expect(() => boundary.beforeSubmit(() => { throw new Error("revoked"); })).toThrow("revoked");
  expect(boundary.canRetry).toBe(false);
  expect(boundary.hasReleasedSubmission).toBe(true);
  expect(withdrawn).not.toHaveBeenCalled();
  expect(refused.mock.calls[0][1]).toEqual({ priorSubmissionReleased: true });
  expect(Object.isFrozen(refused.mock.calls[0][1])).toBe(true);
  boundary.notWritten();
  expect(withdrawn).toHaveBeenCalledTimes(1);
  expect(boundary.hasReleasedSubmission).toBe(true);
});


it.each(["route", "cursor", "delegation"])("c11-written-attribution survives %s refusal", async origin => {
  const { createTurnAttribution } = await import("./turn-attribution.ts");
  const row: { dispatchedIn?: string } = {};
  const unstamp = vi.fn(() => { delete row.dispatchedIn; });
  const attribution = createTurnAttribution({ stamp: (_thread, _row, turn) => { row.dispatchedIn = turn; }, unstamp });
  const boundary = new TurnSubmissionBoundary();
  attribution.begin("claim", "thread", ["owner"]);
  attribution.bind("claim", boundary);
  boundary.started(); attribution.accepted("claim", "provider-turn"); boundary.acceptedBy(() => {});
  boundary.beforeSubmit(() => {}); boundary.noteEngineWrite();
  expect(row.dispatchedIn).toBe("provider-turn");
  expect(() => boundary.beforeSubmit(() => { throw new Error(origin); })).toThrow(origin);
  expect(unstamp).not.toHaveBeenCalled();
  expect(row.dispatchedIn).toBe("provider-turn");
  expect(boundary.canRetry).toBe(false);
  expect(boundary.sealUnwritten(new Error("late"), true)).toBe(false);
  expect(boundary.hasConfirmedSubmission).toBe(true);
});

it("c11-written-attribution retains explicit unwritten withdrawal", async () => {
  const { createTurnAttribution } = await import("./turn-attribution.ts");
  const unstamp = vi.fn();
  const attribution = createTurnAttribution({ stamp: vi.fn(), unstamp });
  const boundary = new TurnSubmissionBoundary();
  attribution.begin("claim", "thread", ["owner"]); attribution.bind("claim", boundary);
  boundary.started(); attribution.accepted("claim", "provider-turn");
  boundary.beforeSubmit(() => {}); boundary.notWritten();
  expect(unstamp).toHaveBeenCalledWith("thread", "owner", "provider-turn");
  expect(boundary.canRetry).toBe(false);
  const sealed = new TurnSubmissionBoundary(); sealed.started(true);
  const listener = vi.fn(); sealed.onNotWritten(listener);
  expect(sealed.sealUnwritten(new Error("sealed"), true)).toBe(true);
  expect(() => sealed.beforeSubmit(() => {})).toThrow("sealed");
  expect(listener).toHaveBeenCalledTimes(1);
});

it("c11-review-10 boundary documentation limits rebuilding to verified unwritten dispatches", () => {
  const boundary = readFileSync(new URL("./turn-dispatch-guard.ts", import.meta.url), "utf8");
  const acp = readFileSync(new URL("./drivers/acp/core.ts", import.meta.url), "utf8");
  const acceptance = boundary.slice(boundary.indexOf("/** The server accepted"), boundary.indexOf("  acceptedBy("));
  const fence = acp.slice(acp.indexOf("// The submission fence (SendTurnInput.beforeSubmit)"), acp.indexOf("// The submission fence (SendTurnInput.beforeSubmit)") + 650);
  for (const comment of [acceptance, fence]) {
    expect(comment).toContain("prior release");
    expect(comment).toContain("verified unwritten");
  }
  expect(acceptance).not.toContain("nothing was written, so it may re-run");
  expect(fence).not.toContain("the harness re-runs it on a reset session");
});


it("setup validation releases no prompt; a refusal after readiness can rebuild, while a prior write cannot", () => {
  const boundary = new TurnSubmissionBoundary();
  const passed = vi.fn();
  boundary.onPassed(passed);
  boundary.started(true);
  boundary.beforePrepare(() => {});
  expect(passed).not.toHaveBeenCalled();
  expect(boundary.hasReleasedSubmission).toBe(false);
  expect(boundary.canRetry).toBe(false); // setup alone is not proof of refusal
  expect(() => boundary.beforeSubmit(() => { throw new Error("sealed during readiness"); })).toThrow();
  expect(boundary.canRetry).toBe(true);

  const released = new TurnSubmissionBoundary();
  released.started();
  released.beforeSubmit(() => {});
  expect(() => released.beforePrepare(() => { throw new Error("recovery revoked"); })).toThrow();
  expect(released.canRetry).toBe(false);
  expect(released.hasReleasedSubmission).toBe(true);
});

describe("T6a replay proof and seal", () => {
  it.each([false, true])("leaves an unknown boundary unproven (requireNoRelease=%s)", requireNoRelease => {
    const boundary = new TurnSubmissionBoundary();
    boundary.started();
    expect(boundary.sealForReplay(new Error("replay"), { requireNoRelease })).toBe("unproven");
    expect(boundary.canRetry).toBe(false);
    expect(boundary.refusedWith).toBeUndefined();
    boundary.beforeSubmit(() => {});
    expect(boundary.releasedWrites).toBe(1);
  });

  it("counts released writes forever and preserves the current prohibition on replay after release", () => {
    const boundary = new TurnSubmissionBoundary();
    boundary.started();
    boundary.beforeSubmit(() => {});
    boundary.notWritten();
    boundary.beforeSubmit(() => {});
    const refusal = new Error("refused");
    boundary.refuse(refusal);
    expect(boundary.releasedWrites).toBe(2);
    expect(boundary.sealForReplay(new Error("replay"), { requireNoRelease: true })).toBe("unproven");
    const validate = vi.fn();
    boundary.beforeSubmit(validate);
    expect(validate).toHaveBeenCalledOnce();
    expect(boundary.releasedWrites).toBe(3);
    expect(boundary.sealForReplay(new Error("replay"), { requireNoRelease: false })).toBe("unproven");
    expect(boundary.canRetry).toBe(false);
    boundary.beforeSubmit(validate);
    expect(validate).toHaveBeenCalledTimes(2);
    expect(boundary.releasedWrites).toBe(4);
  });

  it("seals an unstarted boundary once with the first replay refusal", () => {
    const boundary = new TurnSubmissionBoundary();
    const first = new Error("first replay");
    expect(boundary.sealForReplay(first, { requireNoRelease: true })).toBe("sealed");
    expect(boundary.sealForReplay(new Error("second replay"), { requireNoRelease: true })).toBe("sealed");
    const validate = vi.fn(), check = vi.fn(), passed = vi.fn(), notWritten = vi.fn();
    boundary.alsoCheck(check); boundary.onPassed(passed); boundary.onNotWritten(notWritten);
    expect(() => boundary.beforeSubmit(validate)).toThrow(first);
    expect(() => boundary.beforeSubmit(validate)).toThrow(first);
    expect(validate).not.toHaveBeenCalled(); expect(check).not.toHaveBeenCalled(); expect(passed).not.toHaveBeenCalled();
    expect(notWritten).toHaveBeenCalledTimes(2);
    expect(boundary.releasedWrites).toBe(0);
  });

  it("is idempotent with sealUnwritten and preserves its refusal", () => {
    const boundary = new TurnSubmissionBoundary();
    boundary.started(true);
    const refusal = new Error("acceptance refused");
    expect(boundary.sealUnwritten(refusal, true)).toBe(true);
    expect(boundary.sealForReplay(new Error("replay"), { requireNoRelease: true })).toBe("sealed");
    expect(boundary.sealForReplay(new Error("again"), { requireNoRelease: false })).toBe("sealed");
    expect(boundary.refusedWith).toBe(refusal);
    expect(() => boundary.beforeSubmit(() => {})).toThrow(refusal);
    expect(boundary.releasedWrites).toBe(0);
  });

  it.each([undefined, null, new Error("original")])("preserves a recorded refusal even when its value is %s", refusal => {
    const boundary = new TurnSubmissionBoundary();
    boundary.started(true);
    try { boundary.beforeSubmit(() => { throw refusal; }); } catch { /* trusted refusal */ }
    expect(boundary.sealForReplay(new Error("replacement"), { requireNoRelease: true })).toBe("sealed");
    let caught: unknown = Symbol("not thrown");
    try { boundary.beforeSubmit(() => {}); } catch (error) { caught = error; }
    expect(caught).toBe(refusal);
    expect(boundary.releasedWrites).toBe(0);
  });
});


describe("replay seals with current submission evidence", () => {
  it.each([false, true])("cannot prove replay after an engine-confirmed write (requireNoRelease=%s)", requireNoRelease => {
    const boundary = new TurnSubmissionBoundary();
    boundary.started();
    boundary.noteEngineWrite();
    const refusal = new Error("late refusal");
    boundary.refuse(refusal);
    expect(boundary.sealForReplay(new Error("replay"), { requireNoRelease })).toBe("unproven");
    expect(boundary.hasConfirmedSubmission).toBe(true);
    expect(boundary.refusedWith).toBe(refusal);
  });

  it("allows a refused preparation to seal, and checks the seal before later setup or writes", () => {
    const boundary = new TurnSubmissionBoundary();
    boundary.started(true);
    boundary.prepare(() => boundary.beforeSubmit(() => {}));
    expect(boundary.releasedWrites).toBe(0);
    const refusal = new Error("readiness refused");
    expect(() => boundary.beforePrepare(() => { throw refusal; })).toThrow(refusal);
    expect(boundary.sealForReplay(new Error("replay"), { requireNoRelease: true })).toBe("sealed");
    const validate = vi.fn();
    expect(() => boundary.beforePrepare(validate)).toThrow(refusal);
    expect(() => boundary.beforeSubmit(validate)).toThrow(refusal);
    expect(validate).not.toHaveBeenCalled();
    expect(boundary.releasedWrites).toBe(0);
  });
});

describe("submission attempts (1.0.19 D1-D4)", () => {
  const refuse = () => { throw new Error("MEMORY_CONTEXT_REVOKED"); };
  const ok = () => {};
  function wired() {
    const b = new TurnSubmissionBoundary();
    const withdraws = vi.fn();
    b.onNotWritten(withdraws);
    b.started(true);
    return { b, withdraws };
  }
  it("D1 must-reject: a written first attempt then an unwritten retry never rebuilds or withdraws", () => {
    const { b, withdraws } = wired();
    const first = b.beforeSubmit(ok);
    b.attemptWritten(first);
    expect(() => b.beforeSubmit(refuse)).toThrow();
    expect(b.canRetry).toBe(false);
    expect(b.hasReleasedSubmission).toBe(true);
    expect(withdraws).not.toHaveBeenCalled();
  });
  it("D2 must-reject: Codex first write released, a refused RETRY keeps the stamp and the turn", () => {
    const { b, withdraws } = wired();
    b.beforeSubmit(ok);
    expect(() => b.beforeSubmit(refuse)).toThrow();
    expect(b.canRetry).toBe(false);
    expect(withdraws).not.toHaveBeenCalled();
  });
  it("D2 must-accept: refused before the first write withdraws and may rebuild", () => {
    const { b, withdraws } = wired();
    expect(() => b.beforeSubmit(refuse)).toThrow();
    expect(b.canRetry).toBe(true);
    expect(withdraws).toHaveBeenCalledTimes(1);
  });
  it("D3: launch attempt proven unwritten by id, then the second fence refused: every attempt is unwritten, rebuild allowed", () => {
    const { b, withdraws } = wired();
    const launch = b.beforeSubmit(ok);
    b.attemptNotWritten(launch);
    expect(b.canRetry).toBe(false); // state is still "unknown" until a refusal
    expect(() => b.beforeSubmit(refuse)).toThrow();
    expect(b.canRetry).toBe(true);
    expect(b.hasReleasedSubmission).toBe(false);
    expect(withdraws).toHaveBeenCalled();
  });
  it("D4: a partial write is uncertain: no rebuild, no withdraw, and a later explicit notWritten cannot undo it", () => {
    const { b, withdraws } = wired();
    const launch = b.beforeSubmit(ok);
    b.attemptNotWritten(launch);
    withdraws.mockClear();
    const write = b.beforeSubmit(ok);
    b.attemptUncertain(write);
    b.attemptNotWritten(write);
    b.refuse(new Error("x"));
    expect(b.canRetry).toBe(false);
    expect(withdraws).not.toHaveBeenCalled();
  });
  it("A5: antigravity launch settled, then the OUTER fence refuses: the stamp is withdrawn exactly once, the driver's later attemptNotWritten adds none", () => {
    const { b, withdraws } = wired();
    b.acceptedBy(() => {});
    const launch = b.beforeSubmit(ok);
    b.attemptSettled(launch);
    expect(withdraws).not.toHaveBeenCalled();
    b.refuse(new Error("MEMORY_CONTEXT_REVOKED")); // assertEngineInput -> onRefused -> boundary.refuse
    expect(withdraws).toHaveBeenCalledTimes(1);
    b.attemptNotWritten(launch);
    b.refuse(new Error("again"));
    expect(withdraws).toHaveBeenCalledTimes(1);
    expect(b.canRetry).toBe(true);
  });
  it("A5: a Claude relaunch settled, then the outer fence refuses with the rebuilds exhausted: one withdrawal for the refusal", () => {
    const { b, withdraws } = wired();
    b.acceptedBy(() => {});
    b.attemptNotWritten(b.beforeSubmit(ok)); // first process: proven unwritten
    withdraws.mockClear();
    const relaunch = b.beforeSubmit(ok);
    b.attemptSettled(relaunch);
    b.refuse(new Error("MEMORY_CONTEXT_REVOKED"));
    expect(withdraws).toHaveBeenCalledTimes(1);
    b.attemptNotWritten(relaunch);
    expect(withdraws).toHaveBeenCalledTimes(1);
  });
  it("A5: an outer refusal never withdraws when an earlier attempt was written, uncertain, or still fenced", () => {
    for (const settle of [(b: TurnSubmissionBoundary, id: number | void) => b.attemptWritten(id), (b: TurnSubmissionBoundary, id: number | void) => b.attemptUncertain(id)]) {
      const { b, withdraws } = wired();
      b.acceptedBy(() => {});
      settle(b, b.beforeSubmit(ok));
      b.attemptSettled(b.beforeSubmit(ok));
      b.refuse(new Error("x"));
      expect(withdraws).not.toHaveBeenCalled();
    }
    const { b, withdraws } = wired();
    b.beforeSubmit(ok); // launch attempt still fenced: the driver has not settled it
    b.refuse(new Error("x"));
    expect(withdraws).not.toHaveBeenCalled();
  });
  it("D2: an unreported released attempt stays released (the legacy arg-less call proves nothing)", () => {
    const { b } = wired();
    b.beforeSubmit(ok);
    b.notWritten();
    b.refuse(new Error("x"));
    expect(b.canRetry).toBe(false);
  });
});

it("F7-DB-GATE: invocation failure never evaluates the adapter and seals later writes", () => {
  const boundary = new TurnSubmissionBoundary(); let invoked = false;
  boundary.setPersistenceGate({ invocation: () => { throw new Error("disk full"); }, write: () => {}, process: () => {} });
  expect(() => boundary.invoke(() => { invoked = true; }, false)).toThrow("disk full");
  expect(invoked).toBe(false); expect(boundary.canRetry).toBe(false);
  expect(() => boundary.beforeSubmit(() => {})).toThrow("disk full");
});

it("F7-MULTIWRITE: a late refusal after any released write cannot schedule a rebuild", () => {
  const boundary = new TurnSubmissionBoundary(); let rebuilds = 0;
  boundary.started(); boundary.beforeSubmit(() => {}); boundary.acceptedBy((_error, context) => { if (!context.priorSubmissionReleased) rebuilds++; });
  expect(() => boundary.beforeSubmit(() => { throw new Error("late refusal"); })).toThrow("late refusal");
  expect(boundary.canRetry).toBe(false); expect(rebuilds).toBe(0);
});

it("only a real released attempt can confirm an engine write receipt", () => {
  const boundary = new TurnSubmissionBoundary();
  expect(boundary.attemptWritten(undefined)).toBe(false);
  const first = boundary.beforeSubmit(() => {});
  expect(boundary.attemptWritten(Number(first) + 1)).toBe(false);
  boundary.attemptNotWritten(first);
  expect(boundary.attemptWritten(first)).toBe(false);
  const second = boundary.beforeSubmit(() => {});
  expect(boundary.attemptWritten(second)).toBe(true);
  expect(boundary.attemptWritten(second)).toBe(true);
  expect(boundary.canRetry).toBe(false);
});


it("an accepted fenced unwritten ledger seal notifies its late-refusal owner after sealing", () => {
  const boundary = new TurnSubmissionBoundary();
  boundary.started(true);
  const error = new Error("MEMORY_CONTEXT_REVOKED");
  const calls: unknown[] = [];
  const validate = vi.fn();
  const writes: unknown[] = [];
  boundary.acceptedBy((refusal, context) => {
    calls.push({ refusal, context });
    try { boundary.beforeSubmit(validate); } catch (error) { writes.push(error); }
  });
  expect(boundary.sealFencedUnwritten(error, true)).toBe(true);
  expect(calls).toEqual([{ refusal: error, context: { priorSubmissionReleased: false } }]);
  expect(writes).toEqual([error]);
  expect(validate).not.toHaveBeenCalled();
  boundary.refuse(error);
  expect(calls).toHaveLength(1);
  expect(boundary.canRetry).toBe(true);
  expect(boundary.releasedWrites).toBe(0);
});


it.each([
  ["missing fence", undefined, (b: TurnSubmissionBoundary) => b.started(true)],
  ["false fence", false, (b: TurnSubmissionBoundary) => b.started(true)],
  ["preparation", true, (_b: TurnSubmissionBoundary) => {}],
  ["terminal", true, (b: TurnSubmissionBoundary) => { b.started(true); b.seal(); }],
  ["consumed replay", true, (b: TurnSubmissionBoundary) => { b.started(true); b.disallowReplay(); }],
  ["released write", true, (b: TurnSubmissionBoundary) => { b.started(true); b.beforeSubmit(() => {}); }],
  ["withdrawn write", true, (b: TurnSubmissionBoundary) => { b.started(true); b.attemptNotWritten(b.beforeSubmit(() => {})); }],
  ["confirmed write", true, (b: TurnSubmissionBoundary) => { b.started(true); b.noteEngineWrite(); }],
  ["unfenced invocation", true, (b: TurnSubmissionBoundary) => { b.setPersistenceGate({ invocation: () => {}, write: () => {}, process: () => {} }); b.started(false); }],
] as const)("ledger seal refuses unproven retry: %s", (_name, fenced, prepare) => {
  const boundary = new TurnSubmissionBoundary();
  prepare(boundary);
  const retryable = boundary.canRetry;
  let notifications = 0;
  boundary.acceptedBy(() => { notifications++; });
  expect(boundary.sealFencedUnwritten(new Error("MEMORY_CONTEXT_REVOKED"), fenced)).toBe(false);
  expect(boundary.canRetry).toBe(retryable);
  expect(notifications).toBe(0);
});

it.each([
  ["missing fence", undefined, (b: TurnSubmissionBoundary) => b.started(false)],
  ["false fence", false, (b: TurnSubmissionBoundary) => b.started(false)],
  ["released write", true, (b: TurnSubmissionBoundary) => { b.started(true); b.beforeSubmit(() => {}); }],
  ["confirmed write", true, (b: TurnSubmissionBoundary) => { b.started(true); b.noteEngineWrite(); }],
  ["unfenced invocation", true, (b: TurnSubmissionBoundary) => { b.setPersistenceGate({ invocation: () => {}, write: () => {}, process: () => {} }); b.started(false); }],
] as const)("REVIEW H1: an invoked turn refused before hand-back is not proven not launched: %s", (_name, fenced, prepare) => {
  const boundary = new TurnSubmissionBoundary();
  prepare(boundary);
  expect(() => boundary.beforePrepare(() => { throw new Error("MEMORY_CONTEXT_REVOKED"); })).toThrow();
  expect(boundary.provenNotLaunched(fenced)).toBe(false);
});
it("REVIEW H1: a fenced adapter refused at its first write before hand-back is proven not launched", () => {
  const boundary = new TurnSubmissionBoundary();
  boundary.setPersistenceGate({ invocation: () => {}, write: () => {}, process: () => {} });
  boundary.started(true);
  expect(() => boundary.beforeSubmit(() => { throw new Error("MEMORY_CONTEXT_REVOKED"); })).toThrow();
  expect(boundary.provenNotLaunched(true)).toBe(true);
});
