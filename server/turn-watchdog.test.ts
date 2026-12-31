// Stall-watchdog contract: activity keeps a turn alive indefinitely, human
// approvals pause the clock, silence past the ceiling stalls exactly once.
import { describe, expect, it } from "vitest";

import { TurnWatchdog, type WatchedTurn } from "./turn-watchdog.ts";

const STALL = 10_000;

function rig() {
  let now = 0;
  const stalls: WatchedTurn[] = [];
  const dog = new TurnWatchdog({
    stallMs: STALL,
    checkMs: 60_000,
    onStall: (turn) => stalls.push(turn),
    now: () => now,
  });
  return { dog, stalls, tick: (ms: number) => (now += ms) };
}

describe("TurnWatchdog", () => {
  it("says whether a watched turn is waiting on a person (SL-N: a loop note never lands on an open card)", () => {
    const { dog } = rig();
    expect(dog.waitingOnHuman("t1")).toBe(false);
    dog.watch("t1", "bot1");
    expect(dog.waitingOnHuman("t1")).toBe(false);
    dog.setWaitingOnHuman("t1", true, "r1");
    dog.setWaitingOnHuman("t1", true, "r2");
    expect(dog.waitingOnHuman("t1")).toBe(true);
    dog.setWaitingOnHuman("t1", false, "r1");
    expect(dog.waitingOnHuman("t1")).toBe(true);
    dog.setWaitingOnHuman("t1", false, "r2");
    expect(dog.waitingOnHuman("t1")).toBe(false);
    dog.setWaitingOnHuman("t1", true, "r3");
    dog.settle("t1");
    expect(dog.waitingOnHuman("t1")).toBe(false);
  });

  it("stalls a silent turn once, and only once", () => {
    const { dog, stalls, tick } = rig();
    dog.watch("t1", "bot1");
    tick(STALL - 1);
    dog.sweep();
    expect(stalls).toHaveLength(0);
    tick(2);
    dog.sweep();
    expect(stalls).toEqual([expect.objectContaining({ threadId: "t1", botId: "bot1" })]);
    dog.sweep();
    expect(stalls).toHaveLength(1);
    expect(dog.watching("t1")).toBe(false);
  });

  it("reports the silence limit a running turn is held to (a tool's own work checks against it)", () => {
    const { dog } = rig();
    expect(dog.silenceLimitMs("none")).toBe(STALL);
    dog.watch("t1", "bot1");
    expect(dog.silenceLimitMs("t1")).toBe(STALL);
    dog.dispatched("t1", "bot1", undefined, { stallMs: 45 * 60_000 });
    expect(dog.silenceLimitMs("t1")).toBe(45 * 60_000);
  });

  it("any event on the thread resets the clock", () => {
    const { dog, stalls, tick } = rig();
    dog.watch("t1", "bot1");
    for (let i = 0; i < 10; i++) {
      tick(STALL - 1);
      dog.touch("t1");
    }
    dog.sweep();
    expect(stalls).toHaveLength(0);
  });

  it("never stalls a turn waiting on a human, however long they take", () => {
    const { dog, stalls, tick } = rig();
    dog.watch("t1", "bot1");
    dog.setWaitingOnHuman("t1", true);
    tick(STALL * 100);
    dog.sweep();
    expect(stalls).toHaveLength(0);
    // the answer restarts the clock rather than inheriting the wait
    dog.setWaitingOnHuman("t1", false);
    tick(STALL - 1);
    dog.sweep();
    expect(stalls).toHaveLength(0);
    tick(2);
    dog.sweep();
    expect(stalls).toHaveLength(1);
  });

  it("keeps the clock held until every open card is answered", () => {
    const { dog, stalls, tick } = rig();
    dog.watch("t1", "bot1");
    dog.setWaitingOnHuman("t1", true, "card-a");
    dog.setWaitingOnHuman("t1", true, "card-b");
    // one answer, one card still open: a person is still deciding
    dog.setWaitingOnHuman("t1", false, "card-a");
    tick(STALL * 10);
    dog.sweep();
    expect(stalls).toHaveLength(0);
    // a resolve for a card this turn never opened (a routine-held card, a
    // previous turn's question) never releases the open one
    dog.setWaitingOnHuman("t1", false, "someone-elses-card");
    dog.setWaitingOnHuman("t1", false, "card-a");
    tick(STALL * 10);
    dog.sweep();
    expect(stalls).toHaveLength(0);
    // the same card reported open twice is still one card
    dog.setWaitingOnHuman("t1", true, "card-b");
    dog.setWaitingOnHuman("t1", false, "card-b");
    tick(STALL - 1);
    dog.sweep();
    expect(stalls).toHaveLength(0);
    tick(2);
    dog.sweep();
    expect(stalls).toHaveLength(1);
  });

  it("a turn with its own silence limit (a room reply) runs on that limit, never on duration", () => {
    const { dog, stalls, tick } = rig();
    const ROOM = STALL * 3;
    dog.watch("room", "bot1", { generation: "g1", setup: true });
    dog.dispatched("room", "bot1", "g1", { stallMs: ROOM });
    // streaming for a long time: an event just inside the limit, many times over
    for (let i = 0; i < 50; i++) {
      tick(ROOM - 1);
      dog.touch("room");
      dog.sweep();
    }
    expect(stalls).toHaveLength(0);
    // silent past the direct ceiling but inside its own limit
    tick(STALL * 2);
    dog.sweep();
    expect(stalls).toHaveLength(0);
    tick(STALL);
    dog.sweep();
    expect(stalls).toEqual([expect.objectContaining({ threadId: "room", stallMs: ROOM })]);
  });

  it("a re-armed dispatch keeps the turn's own silence limit", () => {
    const { dog, stalls, tick } = rig();
    dog.dispatched("room", "bot1", "g1", { stallMs: STALL * 3 });
    tick(STALL * 2);
    dog.sweep();
    expect(stalls).toHaveLength(0);
    tick(STALL);
    dog.sweep();
    expect(stalls).toHaveLength(1);
  });

  it("another turn's completion on the thread leaves a bound turn's watch, open card and waits in place", () => {
    const { dog, stalls, tick } = rig();
    const ROOM = STALL * 3;
    dog.watch("room", "bot1", { generation: "g1", setup: true });
    dog.dispatched("room", "bot1", "g1", { stallMs: ROOM });
    dog.bindProviderTurn("room", "g1", "p1");
    dog.setWaitingOnHuman("room", true, "card-a");
    dog.waitingOn("room", "working-folder", "g1");
    // a late completion from an abandoned handshake on the same thread
    dog.settleCompleted("room", "p0");
    expect(dog.watching("room")).toBe(true);
    expect(dog.waits("room")).toEqual(["working-folder"]);
    tick(ROOM * 10);
    dog.sweep();
    expect(stalls).toHaveLength(0);
    // the card is answered: the clock runs again on the room's own limit
    dog.setWaitingOnHuman("room", false, "card-a");
    expect(dog.watching("room")).toBe(true);
    // its own completion, or one that names no turn, still settles it
    dog.settleCompleted("room", "p1");
    expect(dog.watching("room")).toBe(false);
    dog.watch("room", "bot1", { generation: "g2" });
    dog.bindProviderTurn("room", "g2", "p2");
    dog.settleCompleted("room", undefined);
    expect(dog.watching("room")).toBe(false);
    // an unbound watch (a direct turn) settles on any completion, as before
    dog.watch("direct", "bot1");
    dog.settleCompleted("direct", "anything");
    expect(dog.watching("direct")).toBe(false);
    // a bind for another generation never labels the current watch
    dog.watch("room", "bot1", { generation: "g3" });
    dog.bindProviderTurn("room", "g-old", "p-old");
    dog.settleCompleted("room", "p3");
    expect(dog.watching("room")).toBe(false);
  });

  it("a direct turn's watch is its own: an earlier turn's late completion leaves it, its card and its waits in place", () => {
    const { dog, stalls, tick } = rig();
    // turn g2 is admitted while the stopped turn g1 (engine turn pA) is
    // still closing on the same thread
    dog.watch("direct", "bot1", { generation: "g2", setup: true });
    const release = dog.waitingOn("direct", "working-folder", "g2");
    // a setup watch has no engine turn yet, so no completion is its own
    dog.settleCompleted("direct", "pA", "g1");
    dog.settleCompleted("direct", undefined);
    expect(dog.watching("direct")).toBe(true);
    expect(dog.waits("direct")).toEqual(["working-folder"]);
    release();
    dog.dispatched("direct", "bot1", "g2");
    // dispatched, engine id not known yet: a completion from another
    // generation's engine turn is still not this turn's
    dog.settleCompleted("direct", "pA", "g1");
    expect(dog.watching("direct")).toBe(true);
    dog.bindProviderTurn("direct", "g2", "pB");
    dog.setWaitingOnHuman("direct", true, "card-b");
    dog.settleCompleted("direct", "pA", "g1");
    expect(dog.watching("direct")).toBe(true);
    // a person deciding for ten silence limits is not a stall
    tick(STALL * 10);
    dog.sweep();
    expect(stalls).toHaveLength(0);
    dog.setWaitingOnHuman("direct", false, "card-b");
    // its own completion settles it
    dog.settleCompleted("direct", "pB", "g2");
    expect(dog.watching("direct")).toBe(false);
    // a turn that completes before its dispatch returned (engine id unknown
    // to both sides) still settles its own running watch
    dog.watch("fast", "bot1", { generation: "g3", setup: true });
    dog.dispatched("fast", "bot1", "g3");
    dog.settleCompleted("fast", "pC", undefined);
    expect(dog.watching("fast")).toBe(false);
  });

  it("a settled turn is forgotten", () => {
    const { dog, stalls, tick } = rig();
    dog.watch("t1", "bot1");
    dog.settle("t1");
    tick(STALL * 2);
    dog.sweep();
    expect(stalls).toHaveLength(0);
  });

  it("re-watching a thread replaces the previous turn", () => {
    const { dog, stalls, tick } = rig();
    dog.watch("t1", "bot1");
    tick(STALL - 1);
    dog.watch("t1", "bot2");
    tick(2);
    dog.sweep();
    expect(stalls).toHaveLength(0);
    tick(STALL);
    dog.sweep();
    expect(stalls).toEqual([expect.objectContaining({ botId: "bot2" })]);
  });
});

// Upstream #1682 (index hunks e8a4418e, 0b2694a4), hand port: the watch is
// armed when the turn is ADMITTED, so a turn that wedges in setup, before any
// provider event exists, is caught too. A false stall kills real work, so
// every legitimate wait before dispatch is exempt, and setup as a whole has
// its own, longer ceiling.
describe("TurnWatchdog from admission", () => {
  const SETUP = STALL * 6;
  function admissionRig() {
    let now = 0;
    const stalls: WatchedTurn[] = [];
    const dog = new TurnWatchdog({
      stallMs: STALL,
      setupStallMs: SETUP,
      checkMs: 60_000,
      onStall: (turn) => stalls.push(turn),
      now: () => now,
    });
    return { dog, stalls, tick: (ms: number) => (now += ms) };
  }

  const reasons = [
    "thread-slot", // a routine queued for one of the bot's three thread slots
    "coordination-slot", // a handoff waiting for a running handoff to finish
    "capacity", // engine setup, a fenced provider bank or a restart gate
    "computer", // the bot's computer (VM, VPS, cloud box or this Mac)
    "browser", // the bot's browser profile and screen
    "working-folder", // another thread's writer lease on the project folder
    "room-turn", // queued behind a room turn of the same bot
  ] as const;

  for (const reason of reasons) {
    it(`never stalls a turn waiting on ${reason}, however long, and restarts the clock after`, () => {
      const { dog, stalls, tick } = admissionRig();
      dog.watch("t1", "bot1", { generation: "g1", setup: true });
      const release = dog.waitingOn("t1", reason, "g1");
      tick(SETUP * 50);
      dog.sweep();
      expect(stalls).toHaveLength(0);
      expect(dog.waits("t1")).toEqual([reason]);
      release();
      expect(dog.waits("t1")).toEqual([]);
      tick(SETUP - 1);
      dog.sweep();
      expect(stalls).toHaveLength(0);
      tick(2);
      dog.sweep();
      expect(stalls).toHaveLength(1);
    });
  }

  it("never stalls a turn behind a folder-trust question card (a person deciding)", () => {
    const { dog, stalls, tick } = admissionRig();
    dog.watch("t1", "bot1", { generation: "g1", setup: true });
    dog.dispatched("t1", "bot1", "g1");
    dog.setWaitingOnHuman("t1", true);
    tick(SETUP * 50);
    dog.sweep();
    expect(stalls).toHaveLength(0);
  });

  it("holds while ANY of several overlapping waits is open", () => {
    const { dog, stalls, tick } = admissionRig();
    dog.watch("t1", "bot1", { generation: "g1", setup: true });
    const folder = dog.waitingOn("t1", "working-folder", "g1");
    const computer = dog.waitingOn("t1", "computer", "g1");
    folder();
    folder(); // releasing twice is harmless
    tick(SETUP * 10);
    dog.sweep();
    expect(stalls).toHaveLength(0);
    computer();
    tick(SETUP + 1);
    dog.sweep();
    expect(stalls).toHaveLength(1);
  });

  it("latches setup: slow provider or integration setup gets the longer setup ceiling, not the running one", () => {
    const { dog, stalls, tick } = admissionRig();
    dog.watch("t1", "bot1", { generation: "g1", setup: true });
    tick(STALL * 3); // box provisioning, connected apps, memory: silent but alive
    dog.sweep();
    expect(stalls).toHaveLength(0);
    tick(SETUP - STALL * 3 + 1); // but a setup that never returns is still caught
    dog.sweep();
    expect(stalls).toEqual([expect.objectContaining({ threadId: "t1", phase: "setup" })]);
  });

  it("dispatch ends the setup latch and restarts the clock at the running ceiling", () => {
    const { dog, stalls, tick } = admissionRig();
    dog.watch("t1", "bot1", { generation: "g1", setup: true });
    tick(SETUP - 1);
    dog.dispatched("t1", "bot1", "g1");
    tick(STALL - 1);
    dog.sweep();
    expect(stalls).toHaveLength(0);
    tick(2);
    dog.sweep();
    expect(stalls).toEqual([expect.objectContaining({ phase: "running" })]);
  });

  it("dispatch re-arms a watch another event cleared, but never one that already stalled", () => {
    const { dog, stalls, tick } = admissionRig();
    dog.watch("t1", "bot1", { generation: "g1", setup: true });
    dog.settle("t1"); // e.g. a late terminal event from an earlier turn
    dog.dispatched("t1", "bot1", "g1");
    expect(dog.watching("t1")).toBe(true);
    dog.settle("t1", "g1");

    dog.watch("t2", "bot1", { generation: "g2", setup: true });
    tick(SETUP + 1);
    dog.sweep();
    expect(stalls).toHaveLength(1);
    dog.dispatched("t2", "bot1", "g2");
    expect(dog.watching("t2")).toBe(false);
  });

  it("a generation settles only its own watch, and a stale wait release never touches a newer turn", () => {
    const { dog, stalls, tick } = admissionRig();
    dog.watch("t1", "bot1", { generation: "old", setup: true });
    const staleRelease = dog.waitingOn("t1", "computer", "old");
    dog.watch("t1", "bot1", { generation: "new", setup: true });
    dog.settle("t1", "old");
    expect(dog.watching("t1")).toBe(true);
    const current = dog.waitingOn("t1", "working-folder", "new");
    staleRelease();
    expect(dog.waits("t1")).toEqual(["working-folder"]);
    expect(dog.waitingOn("t1", "computer", "old")).toBeTypeOf("function"); // wrong generation: no hold
    expect(dog.waits("t1")).toEqual(["working-folder"]);
    current();
    dog.settle("t1", "new");
    expect(dog.watching("t1")).toBe(false);
    tick(SETUP * 2);
    dog.sweep();
    expect(stalls).toHaveLength(0);
  });

  it("settleSetup clears only a watch still in setup", () => {
    const { dog } = admissionRig();
    dog.watch("t1", "bot1", { generation: "g1", setup: true });
    dog.settleSetup("t1", "g1");
    expect(dog.watching("t1")).toBe(false);
    dog.watch("t1", "bot1", { generation: "g2", setup: true });
    dog.dispatched("t1", "bot1", "g2");
    dog.settleSetup("t1", "g2");
    expect(dog.watching("t1")).toBe(true);
  });

  describe("heartbeat-only cap (#3328: a hung tool heartbeats forever)", () => {
    const CAP = 30_000;
    function heartbeatRig() {
      let now = 0;
      const stalls: WatchedTurn[] = [];
      const dog = new TurnWatchdog({
        stallMs: STALL,
        heartbeatOnlyMs: CAP,
        checkMs: 60_000,
        onStall: (turn) => stalls.push({ ...turn }),
        now: () => now,
      });
      // one heartbeat per `every` ms for `ms`, sweeping as the interval would
      const beat = (threadId: string, ms: number, every = 5_000) => {
        for (let t = 0; t < ms; t += every) {
          now += every;
          dog.touch(threadId, { heartbeat: true });
          dog.sweep();
        }
      };
      return { dog, stalls, beat, tick: (ms: number) => (now += ms) };
    }

    it("heartbeats keep a turn past its silence limit, but not past the cap", () => {
      const { dog, stalls, beat } = heartbeatRig();
      dog.watch("t1", "bot1");
      beat("t1", CAP - 5_000);
      expect(stalls).toHaveLength(0);
      beat("t1", 5_000);
      expect(stalls).toHaveLength(1);
      expect(stalls[0]).toMatchObject({ threadId: "t1", stalledBy: "heartbeat-only" });
      expect(dog.watching("t1")).toBe(false);
    });

    it("any real event restarts the heartbeat-only clock", () => {
      const { dog, stalls, beat } = heartbeatRig();
      dog.watch("t1", "bot1");
      beat("t1", CAP - 5_000);
      dog.touch("t1");
      beat("t1", CAP - 5_000);
      expect(stalls).toHaveLength(0);
      beat("t1", 5_000);
      expect(stalls).toHaveLength(1);
    });

    it("plain silence still stalls by the silence limit and says so", () => {
      const { dog, stalls, tick } = heartbeatRig();
      dog.watch("t1", "bot1");
      tick(STALL);
      dog.sweep();
      expect(stalls).toHaveLength(1);
      expect(stalls[0]?.stalledBy).toBe("silence");
    });

    it("a turn's own longer silence limit raises the cap with it", () => {
      const { dog, stalls, beat } = heartbeatRig();
      dog.watch("t1", "bot1", { stallMs: CAP * 2 });
      beat("t1", CAP * 2 - 5_000);
      expect(stalls).toHaveLength(0);
      beat("t1", 5_000);
      expect(stalls).toHaveLength(1);
      expect(stalls[0]?.stalledBy).toBe("heartbeat-only");
    });

    it("an open card or a wait still exempts the turn", () => {
      const { dog, stalls, beat } = heartbeatRig();
      dog.watch("t1", "bot1");
      dog.setWaitingOnHuman("t1", true, "r1");
      beat("t1", CAP * 3);
      expect(stalls).toHaveLength(0);
      dog.watch("t2", "bot1");
      const release = dog.waitingOn("t2", "computer");
      beat("t2", CAP * 3);
      expect(stalls).toHaveLength(0);
      release();
      beat("t2", CAP);
      expect(stalls.map((s) => s.threadId)).toEqual(["t2"]);
    });

    it("setup is not capped by heartbeats (no engine turn exists yet)", () => {
      let now = 0;
      const stalls: WatchedTurn[] = [];
      const dog = new TurnWatchdog({ stallMs: STALL, setupStallMs: CAP * 4, heartbeatOnlyMs: CAP, checkMs: 60_000, onStall: (t) => stalls.push(t), now: () => now });
      dog.watch("t1", "bot1", { setup: true, generation: "g1" });
      for (let t = 0; t < CAP * 2; t += 5_000) { now += 5_000; dog.touch("t1", { heartbeat: true }); dog.sweep(); }
      expect(stalls).toHaveLength(0);
    });

    it("without heartbeatOnlyMs, heartbeats count as activity with no cap", () => {
      const { dog, stalls, tick } = rig();
      dog.watch("t1", "bot1");
      for (let t = 0; t < STALL * 10; t += 1_000) { tick(1_000); dog.touch("t1", { heartbeat: true }); dog.sweep(); }
      expect(stalls).toHaveLength(0);
    });
  });
  // LONGWORK-STALL-60: the production limits after the default moved from 20 to 60 minutes.
  describe("production limits (one hour default; rooms keep their own shorter setting)", () => {
    const MIN = 60_000;
    function prod() {
      let now = 0;
      const stalls: WatchedTurn[] = [];
      const dog = new TurnWatchdog({ stallMs: 60 * MIN, setupStallMs: 60 * MIN, heartbeatOnlyMs: 60 * MIN, checkMs: MIN, onStall: (t) => stalls.push(t), now: () => now });
      return { dog, stalls, tick: (ms: number) => { now += ms; } };
    }

    it("a quiet direct turn lives past 20 minutes and is stopped at 60", () => {
      const { dog, stalls, tick } = prod();
      dog.watch("t1", "bot1", { generation: "g1", setup: true });
      dog.dispatched("t1", "bot1", "g1");
      tick(21 * MIN);
      dog.sweep();
      expect(stalls).toHaveLength(0);
      tick(38 * MIN);
      dog.sweep();
      expect(stalls).toHaveLength(0);
      tick(1 * MIN);
      dog.sweep();
      expect(stalls).toEqual([expect.objectContaining({ threadId: "t1", stalledBy: "silence" })]);
    });

    it("a room set to 20 minutes still stops at 20, not 60", () => {
      const { dog, stalls, tick } = prod();
      dog.watch("room", "bot1", { generation: "g1", setup: true });
      dog.dispatched("room", "bot1", "g1", { stallMs: 20 * MIN });
      tick(19 * MIN);
      dog.sweep();
      expect(stalls).toHaveLength(0);
      tick(1 * MIN);
      dog.sweep();
      expect(stalls).toEqual([expect.objectContaining({ threadId: "room", stallMs: 20 * MIN })]);
    });

    it("heartbeats alone keep a turn alive for the same hour as before (the cap did not move)", () => {
      const { dog, stalls, tick } = prod();
      dog.watch("t1", "bot1", { generation: "g1", setup: true });
      dog.dispatched("t1", "bot1", "g1");
      for (let t = 0; t < 59 * MIN; t += 30_000) { tick(30_000); dog.touch("t1", { heartbeat: true }); dog.sweep(); }
      expect(stalls).toHaveLength(0);
      tick(MIN);
      dog.touch("t1", { heartbeat: true });
      dog.sweep();
      expect(stalls).toEqual([expect.objectContaining({ threadId: "t1", stalledBy: "heartbeat-only" })]);
    });

    it("a room set to 30 minutes keeps its hour of heartbeat room, as before", () => {
      const { dog, stalls, tick } = prod();
      dog.watch("room", "bot1", { generation: "g1", setup: true });
      dog.dispatched("room", "bot1", "g1", { stallMs: 30 * MIN });
      for (let t = 0; t < 59 * MIN; t += 30_000) { tick(30_000); dog.touch("room", { heartbeat: true }); dog.sweep(); }
      expect(stalls).toHaveLength(0);
    });
  });
});

describe("TurnWatchdog.setRunningLimit (LONGWORK-STALL-60-ROOMS)", () => {
  it("moves the limit and no clock", () => {
    const { dog, stalls, tick } = rig();
    dog.dispatched("room", "bot1", "g1", { stallMs: 20 * 60_000 });
    tick(19 * 60_000);
    dog.setRunningLimit("room", "g1", 60 * 60_000);
    expect(dog.silenceLimitMs("room")).toBe(60 * 60_000);
    tick(40 * 60_000);
    dog.sweep();
    expect(stalls).toHaveLength(0);
    // 60 minutes from the last event, not from the change: the change bought no extra time
    tick(60_000);
    dog.sweep();
    expect(stalls).toHaveLength(1);
  });

  it("lowers the limit on a turn already past it, and the next sweep stops it", () => {
    const { dog, stalls, tick } = rig();
    dog.dispatched("room", "bot1", "g1", { stallMs: 60 * 60_000 });
    tick(30 * 60_000);
    dog.setRunningLimit("room", "g1", 20 * 60_000);
    dog.sweep();
    expect(stalls).toHaveLength(1);
  });

  it("leaves another generation's watch alone", () => {
    const { dog, tick } = rig();
    dog.dispatched("room", "bot1", "g2", { stallMs: 20 * 60_000 });
    tick(1);
    dog.setRunningLimit("room", "g1", 60 * 60_000);
    expect(dog.silenceLimitMs("room")).toBe(20 * 60_000);
  });
});

// up2-1225 #8907
describe("a clock set back while a reply is stuck", () => {
  it("still notices the silence after the usual time", () => {
    const { dog, stalls, tick } = rig();
    tick(3_600_000);
    dog.watch("t1", "bot1");
    tick(STALL / 2); dog.sweep();
    tick(-3_600_000); dog.sweep(); // the clock is corrected by an hour
    expect(stalls).toEqual([]);
    tick(STALL / 2 - 1); dog.sweep();
    expect(stalls).toEqual([]);
    tick(1); dog.sweep();
    expect(stalls.map((turn) => turn.threadId)).toEqual(["t1"]);
  });
});

it("a full disk in one stall handler does not interrupt the sweep or hide unrelated faults", () => {
  let now = 0;
  const seen: string[] = [];
  const dog = new TurnWatchdog({ stallMs: STALL, checkMs: STALL, now: () => now, onStall: turn => {
    seen.push(turn.threadId);
    if (turn.threadId === "full") throw Object.assign(new Error("storage"), { errcode: 13 });
    if (turn.threadId === "broken") throw new Error("unrelated");
  } });
  dog.watch("full", "a");
  dog.watch("next", "b");
  now += STALL;
  expect(() => dog.sweep()).not.toThrow();
  expect(seen).toEqual(["full", "next"]);
  dog.watch("broken", "c");
  now += STALL;
  expect(() => dog.sweep()).toThrow("unrelated");
});
