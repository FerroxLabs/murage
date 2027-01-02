// One rule for every engine (Sean, 2027-01-01; r2190, r2191), on the real warm pool: the engine that answered a chat waits for that
// chat's next message until 15 minutes after its last answer ended. No limit per bot or per kind; memory pressure takes the longest
// unused chat's engine first. Memory figures and the clock are injected.
import { describe, expect, it } from "vitest";
import { createWarmPool, type WarmEngine } from "./warm-pool.ts";

const MB = 1024 * 1024;
const WINDOW = 15 * 60_000;

function rig(opts: { budgetMB?: number; sizeMB?: number; free?: { mb: number } } = {}) {
  const clock = { t: 10_000_000 };
  const closed: string[] = [];
  const env: NodeJS.ProcessEnv = { MURAGE_WARM_POOL_MIN_FREE_MB: opts.free ? "1000" : "0", MURAGE_WARM_POOL_BUDGET_MB: String(opts.budgetMB ?? 64_000) };
  const pool = createWarmPool({
    now: () => clock.t, totalmem: () => 64 * 1024 * MB, freemem: () => (opts.free?.mb ?? 64_000) * MB, env, timer: false, sampleFree: async () => {},
    log: () => {},
    measure: async (pids) => new Map(pids.map((p) => [p, (opts.sizeMB ?? 100) * MB])),
  });
  const keys = new Map<string, object>();
  /** An owner turn on bot/thread (what each driver calls at send) followed by that engine settling idle. */
  const ownerTurn = async (bot: string, thread: string, engine: WarmEngine = "claude", pid = Number(thread.replace(/\D/g, "")) || 1) => {
    pool.noteUserActivity(bot, thread);
    const key = keys.get(thread) ?? {};
    keys.set(thread, key);
    pool.release(key);
    await pool.markIdle(key, { engine, threadId: thread, bot, pid: () => pid, close: (reason) => closed.push(`${thread}:${reason}`) });
  };
  /** An engine left idle on a bot that had no owner turn (a prewarm, a background-borrowed engine, a stale spare). */
  const settleWithoutTurn = async (bot: string, thread: string, engine: WarmEngine = "claude", pid = Number(thread.replace(/\D/g, "")) || 1) => {
    const key = {};
    keys.set(thread, key);
    await pool.markIdle(key, { engine, threadId: thread, bot, pid: () => pid, close: (reason) => closed.push(`${thread}:${reason}`) });
  };
  const kept = () => [...keys].filter(([t]) => !closed.some((c) => c.startsWith(`${t}:`))).map(([t]) => t).sort();
  /** An engine of this chat goes idle, nothing noted before it. */
  const idle = (thread: string, info: { key?: object; background?: boolean; hold?: boolean } = {}) => {
    const { key = {}, ...rest } = info;
    keys.set(thread, key);
    return pool.markIdle(key, { engine: "claude", threadId: thread, pid: () => 1, close: (reason) => closed.push(`${thread}:${reason}`), ...rest });
  };
  return { pool, clock, closed, keys, ownerTurn, settleWithoutTurn, idle, kept };
}

describe("an engine waits for its own chat", () => {
  it("W-ACT1: 5 bots, 1 active -> exactly 1 kept engine, the active bot's", async () => {
    const r = rig();
    await r.ownerTurn("bot-a", "t1", "claude");
    await r.settleWithoutTurn("bot-b", "t2", "codex");
    await r.settleWithoutTurn("bot-c", "t3", "acp");
    await r.settleWithoutTurn("bot-d", "t4", "claude");
    await r.settleWithoutTurn("bot-e", "t5", "claude");
    await r.pool.tick();
    expect(r.pool.idleCount()).toBe(1); // W-ACT1:count
    expect(r.kept()).toEqual(["t1"]); // W-ACT1:which
  });

  it("W-ACT1b: chats of one bot, of any engine kind, keep their engines side by side; each ends with its own chat", async () => {
    const r = rig();
    for (const [i, engine] of (["claude", "claude", "claude", "claude", "codex", "acp", "muse"] as const).entries()) { await r.ownerTurn("bot-a", `t${i + 1}`, engine); r.clock.t += 60_000; }
    expect(r.closed).toEqual([]); // W-ACT1b:all-kept
    r.clock.t += WINDOW - 7 * 60_000; await r.pool.tick(); // 15 min after t1's answer, 9 after t7's
    expect(r.closed).toEqual(["t1:activity window"]); // W-ACT1b:own-chat
  });

  it("W-ACT2: the active bot idle 15 min -> its engine retired, although another bot is still active", async () => {
    const r = rig();
    await r.ownerTurn("bot-a", "t1", "claude");
    r.clock.t += 10 * 60_000;
    await r.ownerTurn("bot-b", "t2", "claude");
    r.clock.t += WINDOW - 10 * 60_000 + 1_000; // bot-a: 15 min + 1 s since its owner turn; bot-b: 5 min
    await r.pool.tick();
    expect(r.closed).toEqual(["t1:activity window"]); // W-ACT2:retired
    r.clock.t += 10 * 60_000; // bot-b now idle 15 min too
    await r.pool.tick();
    expect(r.pool.idleCount()).toBe(0); // W-ACT2:zero
  });

  it("W-ACT3: low memory closes the engine of the longest unused chat first, and only as many as the floor needs", async () => {
    const free = { mb: 64_000 };
    const r = rig({ free });
    await r.ownerTurn("bot-a", "t1"); r.clock.t += 1_000;
    await r.ownerTurn("bot-b", "t2"); r.clock.t += 1_000;
    await r.ownerTurn("bot-c", "t3"); r.clock.t += 1_000;
    const t1 = r.keys.get("t1")!; // t1's engine goes idle again last, after a routine: its chat is still the longest unused
    r.pool.release(t1); await r.idle("t1", { key: t1, background: true });
    free.mb = 950; // an engine is 100 MB, the floor 1000
    await r.pool.tick();
    expect(r.closed).toEqual(["t1:low memory"]); // W-ACT3:longest-unused
    await r.pool.tick(); // that engine's memory is on its way back
    expect(r.closed).toEqual(["t1:low memory"]); // W-ACT3:no-more-than-needed
  });

  it("W-ACT3c: far under the floor, one check closes as many engines as it takes", async () => {
    const free = { mb: 64_000 };
    const r = rig({ free });
    for (const t of ["t1", "t2", "t3", "t4"]) { await r.ownerTurn("bot-a", t); r.clock.t += 1_000; }
    free.mb = 750;
    await r.pool.tick();
    expect(r.closed).toEqual(["t1:low memory", "t2:low memory", "t3:low memory"]); // W-ACT3c:several
  });

  it("W-P2: two bots alternating owner turns keep both engines", async () => {
    const r = rig();
    for (let i = 0; i < 4; i++) { await r.ownerTurn("bot-a", "t1"); await r.ownerTurn("bot-b", "t2"); }
    expect(r.closed).toEqual([]); // W-P2:both-kept
  });


  // The drivers never name the bot in markIdle: the pool resolves it from the thread's last owner turn
  // (noteUserActivity(botId, threadId), claude.ts/codex.ts/acp/core.ts) or the owner's intent (warmIntent(threadId, botId), index.ts).
  const driverIdle = (r: ReturnType<typeof rig>, thread: string, engine: WarmEngine = "claude", hold = false) => {
    const pid = Number(thread.replace(/\D/g, "")) || 1;
    return r.pool.markIdle({}, { engine, threadId: thread, hold, pid: () => pid, close: (reason) => r.closed.push(`${thread}:${reason}`) });
  };

  it("W-ACT4: driver path (no bot on the member): two active bots keep one engine each, a thread with no owner turn keeps none", async () => {
    const r = rig();
    r.pool.noteUserActivity("bot-a", "t1"); await driverIdle(r, "t1");
    r.pool.noteUserActivity("bot-b", "t2"); await driverIdle(r, "t2", "codex");
    await driverIdle(r, "t3", "acp"); // no owner turn on t3's bot
    expect(r.closed).toEqual(["t3:activity window"]); // W-ACT4:per-thread-bot
  });

  it("W-ACT5: the owner's intent warm on another chat leaves the engine that answered, and ends only an earlier prewarm", async () => {
    const r = rig();
    r.pool.noteUserActivity("bot-a", "t1"); await driverIdle(r, "t1");
    r.pool.warmIntent("t2", "bot-a"); await driverIdle(r, "t2", "claude", true);
    expect(r.closed).toEqual([]); // W-ACT5:answered-kept
    r.pool.warmIntent("t3", "bot-a"); await driverIdle(r, "t3", "claude", true);
    expect(r.closed).toEqual(["t2:intent-moved"]); // W-ACT5:one-prewarm
  });

  it("an intent hold on an asleep bot keeps only that thread's engine, for the 120 s prewarm hold; then it is retired", async () => {
    // MAIN-RULING warm1022-driver-D2 (presence slice): the asleep bot's hold is the designed 120 s, no longer the 15-min window
    const r = rig();
    r.pool.warmIntent("t9", "bot-z"); await driverIdle(r, "t9", "claude", true);
    expect(r.closed).toEqual([]);
    r.clock.t += 119_000; await r.pool.tick();
    expect(r.closed).toEqual([]);
    r.clock.t += 2_000; await r.pool.tick();
    expect(r.closed).toEqual(["t9:prewarm unused"]);
  });

  it("a turn that names no bot never moves a known thread off its bot", async () => {
    const r = rig();
    r.pool.noteUserActivity("bot-a", "t1");
    r.pool.noteUserActivity(undefined, "t1");
    r.pool.noteUserActivity(undefined, "t6");
    expect([r.pool.activityFor("t1").bot, r.pool.activityFor("t6").bot]).toEqual(["bot-a", ""]);
  });

  it("W-NO1: a non-owner turn's engine closes at once, also in a chat the owner just used; the owner's other chat keeps its engine", async () => {
    const r = rig();
    const owner = { botId: "bot-a", audience: "owner" as const }, guest = { botId: "bot-a", audience: "non-owner" as const };
    r.pool.noteTurn(owner, "t1"); await r.idle("t1");
    r.pool.noteTurn(owner, "t2"); const own = {}; await r.idle("t2", { key: own }); r.pool.release(own);
    r.pool.noteTurn(guest, "t2"); await r.idle("t2");
    expect(r.closed).toEqual(["t2:activity window"]); // W-NO1:guest-closed
    r.pool.noteTurn(guest, "t4"); // a guest's reply longer than the window
    r.clock.t += WINDOW + 60_000; await r.pool.tick();
    await r.idle("t4");
    expect(r.closed.at(-1)).toBe("t4:activity window"); // W-NO1:guest-long-reply
  });

  it("W-NO2: the pool's own guard: a non-owner turn wakes no bot and maps no thread", async () => {
    const r = rig();
    r.pool.noteTurn({ botId: "bot-g", audience: "non-owner" }, "t7");
    expect(r.pool.activityFor("t7")).toEqual({ bot: undefined, active: false, nonOwner: true }); // W-NO2:no-wake
    r.pool.noteTurn({ botId: "bot-g", audience: "owner" }, "t7");
    expect(r.pool.activityFor("t7")).toEqual({ bot: "bot-g", active: true, nonOwner: false });
  });

  // FABLE 38cebb4cde M4 (second half): under budget pressure the owner's newer intent hold counts as recent use of its thread.
  // MAIN 2026-11-23 (binding, warm1022-presence-r6): "speculative parks must never evict owner engines via the same-bot path or memory-pressure checks" (answers QUESTION warm1022-presence-samebot with option A): an UNCLAIMED prewarm goes first under budget pressure; among engines that settled an owner turn, the intent stays recent use.
  it("W-ACT3b: budget pressure retires an unclaimed prewarm before an older owner-turn engine", async () => {
    const r = rig({ budgetMB: 1000, sizeMB: 600 });
    r.pool.noteUserActivity("bot-a", "t1"); await driverIdle(r, "t1");
    r.clock.t += 10 * 60_000;
    r.pool.warmIntent("t9", "bot-z"); await driverIdle(r, "t9", "claude", true); // second 600 MB engine: over 1000 MB
    expect(r.closed).toEqual(["t9:pool budget"]); // W-ACT3b:intent-recent
  });

  it("W-USE1: a reply of 16 minutes keeps its engine, and the 15 minutes count from its end", async () => {
    const r = rig();
    r.pool.noteTurn({ botId: "bot-a", audience: "owner" }, "t1");
    for (let i = 0; i < 16; i++) { r.clock.t += 60_000; await r.pool.tick(); } // other chats' checks run meanwhile
    await r.idle("t1");
    r.clock.t += WINDOW - 1; await r.pool.tick();
    expect(r.closed).toEqual([]); // W-USE1:kept
    expect(r.pool.activityFor("t1")).toEqual({ bot: "bot-a", active: true, nonOwner: false }); // W-USE1:Fuigo may take it
    r.clock.t += 1; await r.pool.tick();
    expect(r.closed).toEqual(["t1:activity window"]); // W-USE1:really-closes
  });

  it("W-USE2: a routine that ends in a chat in use leaves its engine for the next message, buys no time, and keeps nothing in a chat not in use", async () => {
    const r = rig();
    await r.ownerTurn("bot-a", "t1");
    r.pool.release(r.keys.get("t1")!);
    r.clock.t += 10 * 60_000;
    await r.idle("t1", { background: true }); // the routine had to start its own engine
    await r.idle("t2", { background: true }); // the same bot, a chat he did not use
    expect(r.closed).toEqual(["t2:background turn"]); // W-USE2:kept
    r.clock.t += 5 * 60_000; await r.pool.tick();
    expect(r.closed).toEqual(["t2:background turn", "t1:activity window"]); // W-USE2:no-extra-time
  });

  it("W-USE3: a machine that slept past an engine's time: the first message after it does not get that engine", async () => {
    const r = rig();
    await r.ownerTurn("bot-a", "t1");
    r.clock.t += WINDOW + 1;
    r.pool.noteTurn({ botId: "bot-a", audience: "owner" }, "t1"); // no pool check ran in between
    expect(r.closed).toEqual(["t1:activity window"]); // W-USE3:closed-first
  });
});
