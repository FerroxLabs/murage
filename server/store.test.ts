import { redactSecretsForCard } from './redact.ts';
import { appendFixtureMessage } from './testing/approval-card.ts';
import { fixtureLink } from "./testing/platform-fixtures.ts";
import { readChatsGen, readThreadSummary } from "./thread-summary.ts";
// Store persistence contract: bots.json + messages-<threadId>.json are
// the durable record — everything here must survive a process restart
// except `busy`, which never does (no turn survives one either).
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { BOT_OPENERS, openerAt } from "../shared/bot-openers.ts";
import { BOT_PROFILE_LIMITS } from "../shared/bot-profile.ts";
import { resolveToolLabel } from "../shared/tool-activity.ts";
import { DATA_DIR } from "./config.ts";
import { BotTurnState } from "./bot-turn-state.ts";
import { atomicWriteCount, flushCoalesced } from "./atomic.ts";
import { ROUTINE_USAGE_KEPT, ROUTINE_USAGE_MORE, usageMonthKey } from "../shared/usage-month.ts";
import { closeDatabase, database, finishBackgroundUpgradeWorkNow } from "./database.ts";
import type { ModelSelection } from "./contracts.ts";
import * as mdb from "./message-db.ts";
import { murageLine } from "./murage-line.ts";
import { peerAllowKey } from "./peer-approval-key.ts";
import { canReach, isIndividualAssistant, isWorkspaceChief, Store, type BotRecord, type Message } from "./store.ts";
import { BROWSER_CHECKING_REASON, BROWSER_CHECK_FAILED_REASON, browserUnavailableActivityName } from "../shared/browser-unavailable.ts";
import { TURN_INTERRUPTED_NOTE } from "./turn-outcome.ts";
import { roomTranscript } from "../src/lib/room-transcript.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });

describe("Store", () => {
  beforeEach(() => {
    removeTempDirSync(DATA_DIR);
  });

  // Assert the SHAPE of the seed, never the sentence. Three tests in this
  // repo have already gone stale by pinning greeting copy; the contract is
  // "one rendered opener, then one open intake question", and that is what
  // is checked here.
  it("createBot seeds a rotating opener and the open intake question", () => {
    const store = new Store(selection);
    const bot = store.createBot();

    const messages = store.messagesFor(bot.threadId);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ role: "bot", kind: "text" });
    // the greeting is one of the 30 openers, rendered for this bot's name
    expect(BOT_OPENERS.map((_, i) => openerAt(i, bot.name))).toContain(messages[0].text);
    expect(messages[0].text).toContain(bot.name);
    expect(messages[0].text).not.toContain("{name}");

    expect(messages[1]).toMatchObject({ role: "bot", kind: "options" });
    expect(messages[1].card?.intake).toEqual({ step: "open", asked: 1 });
    // no chips on the open question: the composer is the answer
    expect(messages[1].card?.options).toEqual([]);
    expect(messages[1].card?.title).toBeTruthy();
    expect(messages[1].card?.subtitle).toBeTruthy();
    // an intake turn is never a live provider ask (invariant I2)
    expect(messages[1].card?.requestId).toBeUndefined();
    expect(bot.modelSelection).toEqual(selection());
  });

  it("seeds no em dash or en dash anywhere in the opening turn", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const seeded = store
      .messagesFor(bot.threadId)
      .flatMap((m) => [m.text ?? "", m.card?.title ?? "", m.card?.subtitle ?? "", ...(m.card?.options ?? [])])
      .join("\n");
    expect(seeded).not.toContain(String.fromCodePoint(0x2014));
    expect(seeded).not.toContain(String.fromCodePoint(0x2013));
  });

  it("persists a pinned task across a restart and forgets the flag when unpinned", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const firstThreadId = bot.threadId;
    const second = store.createTask(bot.id, "Second")!;

    expect(store.patchTask(bot.id, second.threadId, { pinned: true })?.pinned).toBe(true);
    const reloaded = new Store(selection);
    expect(reloaded.tasks(bot.id).find((task) => task.threadId === second.threadId)?.pinned).toBe(true);
    expect(reloaded.tasks(bot.id).find((task) => task.threadId === firstThreadId)?.pinned).toBeUndefined();

    reloaded.patchTask(bot.id, second.threadId, { pinned: false });
    expect(Object.hasOwn(reloaded.tasks(bot.id).find((task) => task.threadId === second.threadId)!, "pinned")).toBe(false);
    const unpinned = new Store(selection).tasks(bot.id).find((task) => task.threadId === second.threadId)!;
    // Absent is the only way "not pinned" is written, so older builds read the same record.
    expect(Object.hasOwn(unpinned, "pinned")).toBe(false);
  });

  it("dismisses a legacy onboarding card when the user talks, and leaves live asks", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const quiz = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "options",
      card: { title: "What do you mostly want help with?", subtitle: "Pick one", options: ["a", "b"] },
    });
    expect(quiz.card?.dismissed).toBeUndefined();

    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
    expect(store.messagesFor(bot.threadId).find((m) => m.id === quiz.id)?.card?.dismissed).toBe(true);

    const reloaded = new Store(selection);
    expect(reloaded.messagesFor(bot.threadId).find((m) => m.id === quiz.id)?.card?.dismissed).toBe(true);

    const ask = appendFixtureMessage(store, bot.threadId, {
      role: "bot",
      kind: "options",
      card: {
        title: "Approval needed",
        subtitle: "run rm",
        options: ["Allow", "Deny"],
        requestId: "req-1",
        tool: "Bash",
      },
    });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "later" });
    expect(store.messagesFor(bot.threadId).find((m) => m.id === ask.id)?.card?.dismissed).toBeUndefined();
  });

  // Trap T2. The intake route appends the person's answer as a user text
  // message, so an unguarded dismiss would hide the question one message
  // before the reply to it arrives, on every single turn.
  it("leaves an intake card alone when the user talks", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const question = store.messagesFor(bot.threadId)[1]!;
    expect(question.card?.intake).toBeTruthy();

    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "chasing invoices" });
    expect(store.messagesFor(bot.threadId).find((m) => m.id === question.id)?.card?.dismissed).toBeUndefined();

    const reloaded = new Store(selection);
    expect(reloaded.messagesFor(bot.threadId).find((m) => m.id === question.id)?.card?.dismissed).toBeUndefined();
  });

  it("does not dismiss a legacy onboarding card for bot-authored messages", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const quiz = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "options",
      card: { title: "What do you mostly want help with?", subtitle: "Pick one", options: ["a", "b"] },
    });
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "still here" });
    expect(store.messagesFor(bot.threadId).find((m) => m.id === quiz.id)?.card?.dismissed).toBeUndefined();
  });

  it("marks only the last assistant message from a settled provider turn as terminal", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const progress = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "text",
      text: "Checking connected apps.",
      turnId: "turn-1",
    });
    const final = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "text",
      text: "Here are your tasks.",
      turnId: "turn-1",
    });

    expect(store.markTerminalAssistantMessage(bot.threadId, "turn-1")?.id).toBe(final.id);
    expect(store.messagesFor(bot.threadId).find((message) => message.id === progress.id)?.turnTerminal).toBeUndefined();
    expect(store.messagesFor(bot.threadId).find((message) => message.id === final.id)?.turnTerminal).toBe(true);
    expect(new Store(selection).messagesFor(bot.threadId).find((message) => message.id === final.id)?.turnTerminal).toBe(true);
  });

  it("keeps a settled turn's helper summary with its closing message across a restart, without tool content", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "Looking.", turnId: "t-h" });
    const final = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "Done.", turnId: "t-h" });
    const live = [
      { id: "a", label: "Read   the\nlogs", status: "done", startedAt: 1_000, endedAt: 4_500, toolCount: 3, tool: { name: "Bash", input: "cat /secret" }, output: "SECRET-OUTPUT" },
      { id: "b", label: "Check tests", status: "failed", startedAt: 1_000, endedAt: 2_000, toolCount: 0 },
      { id: "c", label: "", status: "running", startedAt: 1_000, toolCount: 2 },
    ];
    store.markTerminalAssistantMessage(bot.threadId, "t-h", "completed", live);
    const reopened = new Store(selection).messagesFor(bot.threadId).find((message) => message.id === final.id);
    expect(reopened?.turnHelpers).toEqual([
      { label: "Read the logs", status: "done", durationMs: 3_500, toolCount: 3 },
      { label: "Check tests", status: "failed", durationMs: 1_000, toolCount: 0 },
      { label: "Helper", status: "failed", durationMs: expect.any(Number), toolCount: 2 },
    ]);
    expect(JSON.stringify(reopened)).not.toMatch(/SECRET|cat \/secret|Bash/);
  });

  it("stores no helper summary when the turn had none", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const final = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "Hi.", turnId: "t-n" });
    store.markTerminalAssistantMessage(bot.threadId, "t-n", "completed", []);
    expect(store.messagesFor(bot.threadId).find((message) => message.id === final.id)).not.toHaveProperty("turnHelpers");
  });

  it("createBot with seedMessages:false starts with an empty transcript", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Imported" }, { seedMessages: false });
    expect(store.messagesFor(bot.threadId)).toHaveLength(0);
  });

  it("addTaskUsage banks a provider turn once: a redelivered terminal event adds no tokens, cost or turn, even after a restart", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const turn = { input: 100, output: 20, costUsd: 0.5 };
    store.addTaskUsage(bot.id, bot.threadId, turn, "turn-a");
    store.addTaskUsage(bot.id, bot.threadId, turn, "turn-a");
    expect(store.taskByThread(bot.id, bot.threadId)?.usage).toEqual({ input: 100, output: 20, costUsd: 0.5, turns: 1, usageAccounting: { version: 1, inputComplete: true, cacheComplete: false } });
    const reloaded = new Store(selection);
    reloaded.addTaskUsage(bot.id, bot.threadId, turn, "turn-a");
    expect(reloaded.taskByThread(bot.id, bot.threadId)?.usage).toEqual({ input: 100, output: 20, costUsd: 0.5, turns: 1, usageAccounting: { version: 1, inputComplete: true, cacheComplete: false } });
    reloaded.addTaskUsage(bot.id, bot.threadId, turn, "turn-b");
    expect(reloaded.taskByThread(bot.id, bot.threadId)?.usage).toEqual({ input: 200, output: 40, costUsd: 1, turns: 2, usageAccounting: { version: 1, inputComplete: true, cacheComplete: false } });
  });

  it("addTaskUsage keeps a per-bot bucket for the current month: two bots stay apart, a redelivery adds nothing, a restart keeps it, all-time totals still work", () => {
    const store = new Store(selection);
    const a = store.createBot();
    const b = store.createBot();
    const key = usageMonthKey();
    store.addTaskUsage(a.id, a.threadId, { input: 100, output: 20, cachedInput: 40, costUsd: null }, "t1");
    store.addTaskUsage(a.id, a.threadId, { input: 100, output: 20, cachedInput: 40, costUsd: null }, "t1");
    store.addTaskUsage(a.id, a.threadId, { input: 10, output: 5, costUsd: null }, "t2");
    store.addTaskUsage(b.id, b.threadId, { input: 7, output: 3, costUsd: null }, "t3");
    expect(store.bot(a.id)?.usageMonths?.[key]).toMatchObject({ replies: 2, input: 110, output: 25, cachedInput: 40 });
    expect(store.bot(b.id)?.usageMonths?.[key]).toMatchObject({ replies: 1, input: 7, output: 3 });
    expect(store.taskByThread(a.id, a.threadId)?.usage).toMatchObject({ input: 110, output: 25, turns: 2 });
    flushCoalesced();
    const reloaded = new Store(selection);
    expect(reloaded.bot(a.id)?.usageMonths?.[key]?.replies).toBe(2);
  });

  it("a room or project turn lands in the speaker's month Usage once: replies match the turns and tokens match what the project limit counted", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const key = usageMonthKey();
    store.addTaskUsage(bot.id, bot.threadId, { input: 100, output: 20, costUsd: null }, "chat-1");
    expect(store.addRoomTurnUsage(bot.id, { input: 3000, output: 500 }, "room:turn-1")).toBe(true);
    expect(store.addRoomTurnUsage(bot.id, { input: 3000, output: 500 }, "room:turn-1")).toBe(false);
    expect(store.addRoomTurnUsage(bot.id, { input: 2000, output: 100, cachedInput: 1500 }, "room:turn-2")).toBe(true);
    expect(store.bot(bot.id)?.usageMonths?.[key]).toMatchObject({ replies: 3, input: 5100, output: 620, cachedInput: 1500 });
  });

  it("B45 (#1864): a routine's turns also land in that routine's month share, once, in chats and rooms, and survive a restart", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const key = usageMonthKey();
    const daily = { id: "r-daily", name: "Daily brief" };
    store.addTaskUsage(bot.id, bot.threadId, { input: 100, output: 20, costUsd: null }, "chat-1");
    store.addTaskUsage(bot.id, bot.threadId, { input: 1000, output: 200, cachedInput: 400, costUsd: null }, "r-1", daily);
    store.addTaskUsage(bot.id, bot.threadId, { input: 1000, output: 200, cachedInput: 400, costUsd: null }, "r-1", daily);
    expect(store.addRoomTurnUsage(bot.id, { input: 50, output: 5 }, "room:r-2", { id: "r-goal", name: "Weekly goal" })).toBe(true);
    expect(store.addRoomTurnUsage(bot.id, { input: 50, output: 5 }, "room:r-2", { id: "r-goal", name: "Weekly goal" })).toBe(false);
    expect(store.bot(bot.id)?.usageMonths?.[key]).toMatchObject({ replies: 3, input: 1150, output: 225 });
    const routines = store.bot(bot.id)?.usageRoutineMonths?.[key];
    expect(routines?.["r-daily"]).toMatchObject({ name: "Daily brief", replies: 1, input: 1000, output: 200, cachedInput: 400 });
    expect(routines?.["r-goal"]).toMatchObject({ name: "Weekly goal", replies: 1, input: 50, output: 5 });
    expect(Object.keys(routines ?? {})).toHaveLength(2);
    flushCoalesced();
    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.usageRoutineMonths?.[key]?.["r-daily"]?.replies).toBe(1);
  });

  it("B45: a turn with no routine writes no routine share, and a month keeps at most ROUTINE_USAGE_KEPT routines apart", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const key = usageMonthKey();
    store.addTaskUsage(bot.id, bot.threadId, { input: 1, output: 1, costUsd: null }, "plain");
    expect(store.bot(bot.id)?.usageRoutineMonths).toBeUndefined();
    for (let i = 0; i < ROUTINE_USAGE_KEPT + 3; i += 1) store.addTaskUsage(bot.id, bot.threadId, { input: 10, output: 1, costUsd: null }, `t-${i}`, { id: `r-${i}`, name: `Routine ${i}` });
    const routines = store.bot(bot.id)?.usageRoutineMonths?.[key] ?? {};
    expect(Object.keys(routines)).toHaveLength(ROUTINE_USAGE_KEPT + 1);
    expect(routines[ROUTINE_USAGE_MORE]).toMatchObject({ replies: 3, input: 30, output: 3 });
    // a routine already kept apart keeps its own line after the cap is reached
    store.addTaskUsage(bot.id, bot.threadId, { input: 10, output: 1, costUsd: null }, "t-again", { id: "r-0", name: "Routine 0 renamed" });
    expect(store.bot(bot.id)?.usageRoutineMonths?.[key]?.["r-0"]).toMatchObject({ replies: 2, name: "Routine 0 renamed" });
  });

  it("turn path cost: one usage write adds one bounded bucket update, never a scan of history", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    flushCoalesced();
    const roster = join(DATA_DIR, "bots.json"), rosterWrites = atomicWriteCount(roster);
    const save = vi.spyOn(BotTurnState.prototype, "writeTask");
    try {
      for (let i = 0; i < 50; i += 1) store.addTaskUsage(bot.id, bot.threadId, { input: 1, output: 1, costUsd: null }, `turn-${i}`);
      // MAIN RULING 1115-DIGEST-ADOPTED S1; server/bot-turn-state.ts:105: one bounded sidecar commit per usage write.
      expect(save).toHaveBeenCalledTimes(50);
      // MAIN RULING 1115-DIGEST-ADOPTED S1; keep the exact bot and task on every sidecar commit.
      for (const call of save.mock.calls) expect(call).toEqual([bot, store.taskByThread(bot.id, bot.threadId)]);
      expect(Object.keys(store.bot(bot.id)?.usageMonths ?? {})).toHaveLength(1);
      // MAIN RULING 1115-DIGEST-ADOPTED S1; exact totals survive the bounded write.
      expect(store.taskByThread(bot.id, bot.threadId)?.usage).toMatchObject({ input: 50, output: 50, turns: 50 });
      store.addTaskUsage(bot.id, bot.threadId, { input: 1, output: 1, costUsd: null }, 'turn-49');
      // MAIN RULING 1115-DIGEST-ADOPTED S1; retrying an already counted turn adds no commit.
      expect(save).toHaveBeenCalledTimes(50);
      flushCoalesced();
      // MAIN RULING 1115-DIGEST-ADOPTED S1; usage writes never write the roster.
      expect(atomicWriteCount(roster)).toBe(rosterWrites);
      const restarted = new Store(selection);
      // MAIN RULING 1115-DIGEST-ADOPTED S1; exact totals recover after restart.
      expect(restarted.taskByThread(bot.id, bot.threadId)?.usage).toMatchObject({ input: 50, output: 50, turns: 50 });
      // MAIN RULING 1115-DIGEST-ADOPTED S1; restart keeps the one bounded month bucket.
      expect(Object.keys(restarted.bot(bot.id)?.usageMonths ?? {})).toHaveLength(1);
    } finally { save.mockRestore(); }
  });

  it("PC-F3: unreported turns remain incomplete in task, month and routine totals after reload and duplicate settlement", () => {
    const known = { input: 100, output: 0, cachedInput: 80, usageAccounting: { version: 1 as const, inputComplete: true, cacheComplete: true }, costUsd: 0.01 };
    const unknown = { input: 0, output: 0, usageAccounting: { version: 1 as const, inputComplete: false, cacheComplete: false }, costUsd: 0.01 };
    for (const turns of [[known, unknown], [unknown, known]]) {
      const store = new Store(selection), bot = store.createBot();
      turns.forEach((turn, n) => {
        store.addTaskUsage(bot.id, bot.threadId, turn, `coverage-${n}`, { id: "routine", name: "Routine" });
        store.addTaskUsage(bot.id, bot.threadId, turn, `coverage-${n}`, { id: "routine", name: "Routine" });
      });
      flushCoalesced();
      const loaded = new Store(selection), key = usageMonthKey();
      const expected = { input: 100, output: 0, cachedInput: 80, usageAccounting: { version: 1, inputComplete: false, cacheComplete: false } };
      expect(loaded.taskByThread(bot.id, bot.threadId)!.usage).toEqual({ ...expected, turns: 2, costUsd: 0.02 });
      expect(loaded.bot(bot.id)!.usageMonths![key]).toMatchObject({ ...expected, replies: 2 });
      expect(loaded.bot(bot.id)!.usageRoutineMonths![key].routine).toMatchObject({ ...expected, replies: 2 });
    }
  });

  it("addTaskUsage accumulates settled-turn totals per task and survives a restart", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(store.addTaskUsage(bot.id, bot.threadId, { input: 1200, output: 300, cachedInput: 1000, costUsd: null })).toEqual({
      input: 1200,
      output: 300,
      cachedInput: 1000, usageAccounting: { version: 1, inputComplete: true, cacheComplete: true },
      costUsd: null,
      turns: 1,
    });
    // a driver that never reports the cached share leaves it unchanged
    store.addTaskUsage(bot.id, bot.threadId, { input: 800, output: 100, costUsd: null });
    store.addTaskUsage(bot.id, bot.threadId, { input: Number.NaN, output: -20, cachedInput: -5, costUsd: null });
    // A cache count larger than input is rejected, never made into a cached lower bound.
    store.addTaskUsage(bot.id, bot.threadId, { input: 10, output: 0, cachedInput: 20, costUsd: null });
    // a different thread never inherits another task's tally
    expect(store.addTaskUsage(bot.id, "no-such-thread", { input: 5, output: 5, costUsd: null })).toBeNull();

    const reloaded = new Store(selection);
    expect(reloaded.taskByThread(bot.id, bot.threadId)?.usage).toEqual({
      input: 2010,
      output: 400,
      cachedInput: 1000, usageAccounting: { version: 1, inputComplete: false, cacheComplete: false },
      costUsd: null,
      turns: 4,
    });
  });

  it("chain-inserts a late turn artifact after its anchor without stealing the leaf", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const turnEnd = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "done with the task" });
    // the world moves on while the settle-time capture is still in flight
    const followUp = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "next question" });
    const patches: string[] = [];
    store.onChange((change) => {
      if (change.type === "message.patch") patches.push(change.message.id);
    });

    const artifact = store.insertMessageAfter(bot.threadId, turnEnd.id, { role: "bot", kind: "screen", png: "abc" });

    const path = store.activePath(bot.threadId).map((m) => m.id);
    // turn → artifact → follow-up: the user's message stays the last message
    expect(path.slice(-3)).toEqual([turnEnd.id, artifact.id, followUp.id]);
    expect(store.activePath(bot.threadId).at(-1)?.id).toBe(followUp.id);
    expect(artifact.parentId).toBe(turnEnd.id);
    // the re-parented child was announced so live clients converge
    expect(patches).toContain(followUp.id);
    // the stored leaf did not move either: a restart still ends on the follow-up
    expect(new Store(selection).activePath(bot.threadId).map((m) => m.id).slice(-3)).toEqual([turnEnd.id, artifact.id, followUp.id]);
  });

  it("insertMessageAfter is a plain append when the anchor is still the leaf, or unknown", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const turnEnd = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "done" });
    const artifact = store.insertMessageAfter(bot.threadId, turnEnd.id, { role: "bot", kind: "screen", png: "abc" });
    expect(store.activePath(bot.threadId).at(-1)?.id).toBe(artifact.id); // became the leaf

    const orphan = store.insertMessageAfter(bot.threadId, "no-such-message", { role: "bot", kind: "text", text: "x" });
    expect(store.activePath(bot.threadId).at(-1)?.id).toBe(orphan.id);
  });

  it("insertMessageBefore puts a message ahead of one row only: siblings on other branches and the leaf stay put", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const ask = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "find it" });
    const oldReply = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "an earlier answer" });
    // a regenerate: a second branch under the same ask
    const row = store.appendMessage(bot.threadId, { role: "bot", kind: "activity", tool: { name: "web_search" }, parentId: ask.id });
    const after = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "Here is what I found." });
    const patches: string[] = [];
    store.onChange((change) => { if (change.type === "message.patch") patches.push(change.message.id); });
    const text = store.insertMessageBefore(bot.threadId, row.id, { role: "bot", kind: "text", text: "Let me search." });
    const order = (s: Store) => s.activePath(bot.threadId).slice(-4).map((m) => m.id);
    expect(order(store)).toEqual([ask.id, text.id, row.id, after.id]);
    expect(store.activeLeaf(bot.threadId)).toBe(after.id);
    expect(store.messagesFor(bot.threadId).find((m) => m.id === oldReply.id)?.parentId).toBe(ask.id);
    expect(patches).toEqual([row.id]);
    // a reload reads the same order and the same leaf
    expect(order(new Store(selection))).toEqual([ask.id, text.id, row.id, after.id]);
  });

  it("a room shows inserted hosted-tool text where export reads it, live and after a reload", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const room = store.createGroup("Research", [bot.id]);
    const ask = store.appendMessage(room.threadId, { role: "user", kind: "text", text: "find it" });
    const row = store.appendMessage(room.threadId, { role: "bot", kind: "activity", tool: { name: "web_search" } });
    const after = store.appendMessage(room.threadId, { role: "bot", kind: "text", text: "Here is what I found." });
    const lead = store.insertMessageBefore(room.threadId, row.id, { role: "bot", kind: "text", text: "Let me search." });
    const exportOrder = (s: Store) => s.activePath(room.threadId).map((m) => m.id).slice(-4);
    const roomOrder = (messages: Message[]) => roomTranscript(messages).map((m) => m.id).slice(-4);
    expect(exportOrder(store)).toEqual([ask.id, lead.id, row.id, after.id]);
    // live: the held transcript, as the client folds the frames
    expect(roomOrder(store.messagesFor(room.threadId))).toEqual(exportOrder(store));
    // reload: a cold store's newest page, as /api/groups hydrates a room
    const reloaded = new Store(selection);
    expect(roomOrder(reloaded.messagePage(room.threadId, 100)!.messages)).toEqual(exportOrder(reloaded));
    expect(roomOrder(reloaded.messagesFor(room.threadId))).toEqual([ask.id, lead.id, row.id, after.id]);
  });

  it("a room page cut off from an inserted row's anchor still reads in export order", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const room = store.createGroup("Research", [bot.id]);
    store.appendMessage(room.threadId, { role: "user", kind: "text", text: "find it" });
    // one response: lead-in L, then 101 hosted rows, no trailing text
    const rows = Array.from({ length: 101 }, () => store.appendMessage(room.threadId, { role: "bot", kind: "activity", tool: { name: "web_search" } }));
    const lead = store.insertMessageBefore(room.threadId, rows[0]!.id, { role: "bot", kind: "text", text: "Let me search." });
    expect(lead.insertedBefore).toBe(rows[0]!.id);
    const pageOrder = (s: Store) => {
      const page = s.messagePage(room.threadId, 100)!.messages;
      const held = new Set(page.map((m) => m.id));
      return {
        room: roomTranscript(page).map((m) => m.id),
        exported: s.activePath(room.threadId).filter((m) => held.has(m.id)).map((m) => m.id),
      };
    };
    // storage order is [ask, T1 … T101, L]: the newest page is [T3 … T101, L]
    const cold = pageOrder(new Store(selection));
    expect(cold.room[0]).toBe(lead.id);
    expect(cold.room).toEqual(cold.exported);
    const warm = pageOrder(store);
    expect(warm.room).toEqual(warm.exported);
  });

  it("insertMessageAfter is atomic: a failure between insert and reparent leaves the DB, the thread and the emits untouched", async () => {
    const { database } = await import("./database.ts");
    const store = new Store(selection);
    const bot = store.createBot();
    const turnEnd = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "done with the task" });
    const followUp = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "next question" });
    const internal = store as unknown as { thread(id: string): { messages: unknown[]; activeLeafId?: string | null } };
    const snapshot = () => ({
      rows: database().prepare("SELECT id, json FROM messages WHERE thread_id=? ORDER BY id").all(bot.threadId),
      leaf: database().prepare("SELECT active_leaf_id FROM thread_state WHERE thread_id=?").get(bot.threadId),
      memory: JSON.stringify(internal.thread(bot.threadId).messages),
      leafId: internal.thread(bot.threadId).activeLeafId,
    });
    const before = snapshot();
    const emitted: string[] = [];
    store.onChange((change) => emitted.push(change.type));
    // the reparent of the follow-up is the failing step, after the insert succeeded
    database().exec(`CREATE TRIGGER fail_reparent BEFORE UPDATE ON messages WHEN NEW.id='${followUp.id}' BEGIN SELECT RAISE(ABORT, 'injected reparent failure'); END`);
    expect(() => store.insertMessageAfter(bot.threadId, turnEnd.id, { role: "bot", kind: "screen", png: "abc" })).toThrow(/injected reparent failure/);
    expect(snapshot()).toEqual(before);
    expect(emitted).toEqual([]);
    expect(database().isTransaction).toBe(false);
    // and with the fault removed the same call commits and publishes
    database().exec("DROP TRIGGER fail_reparent");
    const artifact = store.insertMessageAfter(bot.threadId, turnEnd.id, { role: "bot", kind: "screen", png: "abc" });
    expect(store.activePath(bot.threadId).map((m) => m.id).slice(-3)).toEqual([turnEnd.id, artifact.id, followUp.id]);
    expect(emitted).toContain("message");
  });

  it("persists the per-bot composio gate", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, { composio: false });
    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.composio).toBe(false);
  });

  it("rotates colors across created bots", () => {
    const store = new Store(selection);
    const first = store.createBot();
    const second = store.createBot();
    expect(first.color).not.toBe(second.color);
  });

  it("defaults a room to its first member and repairs the lead when membership changes", () => {
    const store = new Store(selection);
    const first = store.createBot();
    const second = store.createBot();
    const group = store.createGroup("Team", [first.id, second.id]);

    expect(group.defaultResponder).toEqual({ kind: "member", botId: first.id });
    store.patchGroup(group.id, { memberIds: [second.id] });
    expect(group.defaultResponder).toEqual({ kind: "member", botId: second.id });

    const reloaded = new Store(selection);
    expect(reloaded.group(group.id)?.defaultResponder).toEqual({ kind: "member", botId: second.id });
  });

  it("persists a channel's context when it is created", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const channel = store.createGroup("Website launch", [bot.id], false, "Work");

    expect(channel.section).toBe("Work");
    expect(new Store(selection).group(channel.id)?.section).toBe("Work");
  });

  it("persists a channel's completed setup in the same create write", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const channel = store.createGroup("Launch", [bot.id], false, "Work", {
      bulletin: "Ship carefully.",
      defaultResponder: { kind: "mentions" },
      completed: true,
    });

    expect(channel).toMatchObject({
      bulletin: "Ship carefully.",
      defaultResponder: { kind: "mentions" },
      setupSkippedAt: null,
    });
    expect(channel.setupCompletedAt).toEqual(expect.any(Number));
    expect(new Store(selection).group(channel.id)).toMatchObject({
      bulletin: "Ship carefully.",
      defaultResponder: { kind: "mentions" },
      setupCompletedAt: channel.setupCompletedAt,
    });
  });

  it("migrates old rooms without routing to their first member", () => {
    const store = new Store(selection);
    const first = store.createBot();
    const second = store.createBot();
    const group = store.createGroup("Legacy team", [first.id, second.id]);
    const groupsFile = join(DATA_DIR, "groups.json");
    const saved = JSON.parse(readFileSync(groupsFile, "utf8"));
    delete saved[0].defaultResponder;
    writeFileSync(groupsFile, JSON.stringify(saved));

    const reloaded = new Store(selection);
    expect(reloaded.group(group.id)?.defaultResponder).toEqual({ kind: "member", botId: first.id });
  });

  it("persists bots and messages across a restart, resetting busy", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, { name: "Testy", busy: true });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi there" });

    const reloaded = new Store(selection);
    const back = reloaded.bot(bot.id)!;
    expect(back.name).toBe("Testy");
    expect(back.busy).toBe(false);
    const messages = reloaded.messagesFor(bot.threadId);
    expect(messages.at(-1)).toMatchObject({ role: "user", text: "hi there" });
  });

  it("normalizes persisted cloud backends without changing valid or absent values", () => {
    const store = new Store(selection);
    const box = store.createBot();
    const vps = store.createBot();
    const invalid = store.createBot();
    const absent = store.createBot();
    const raw: BotRecord[] = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"));
    raw.find((bot) => bot.id === box.id)!.cloudBackend = "box";
    raw.find((bot) => bot.id === vps.id)!.cloudBackend = "vps";
    (raw.find((bot) => bot.id === invalid.id) as unknown as { cloudBackend: string }).cloudBackend = "daytona";
    delete raw.find((bot) => bot.id === absent.id)!.cloudBackend;
    writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify(raw));

    const reloaded = new Store(selection);
    expect(reloaded.bot(box.id)?.cloudBackend).toBe("box");
    expect(reloaded.bot(vps.id)?.cloudBackend).toBe("vps");
    expect(reloaded.bot(invalid.id)?.cloudBackend).toBeUndefined();
    expect(reloaded.bot(absent.id)?.cloudBackend).toBeUndefined();

    const saved: BotRecord[] = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"));
    expect(saved.find((bot) => bot.id === box.id)?.cloudBackend).toBe("box");
    expect(saved.find((bot) => bot.id === vps.id)?.cloudBackend).toBe("vps");
    expect(saved.find((bot) => bot.id === invalid.id)).not.toHaveProperty("cloudBackend");
    expect(saved.find((bot) => bot.id === absent.id)).not.toHaveProperty("cloudBackend");
  });

  it("keeps the use-my-Chrome opt-in only as an exact true on one bot after a hand edit", () => {
    const store = new Store(selection);
    const first = store.createBot();
    const second = store.createBot();
    const truthy = store.createBot();
    const raw: BotRecord[] = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"));
    raw.find((bot) => bot.id === first.id)!.useMyChrome = true;
    raw.find((bot) => bot.id === second.id)!.useMyChrome = true;
    (raw.find((bot) => bot.id === truthy.id) as unknown as { useMyChrome: string }).useMyChrome = "yes";
    writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify(raw));

    // The first holder in file order keeps it; every later claim is dropped.
    const [kept, dropped] = raw.filter((bot) => bot.id === first.id || bot.id === second.id).map((bot) => bot.id);
    const reloaded = new Store(selection);
    expect(reloaded.bot(kept!)?.useMyChrome).toBe(true);
    expect(reloaded.bot(dropped!)).not.toHaveProperty("useMyChrome");
    expect(reloaded.bot(truthy.id)).not.toHaveProperty("useMyChrome");
    const saved: BotRecord[] = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"));
    expect(saved.filter((bot) => bot.useMyChrome).map((bot) => bot.id)).toEqual([kept]);
  });

  it("profile cleanup clears authoritative, queued and Switch back references across restart", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.commitBrowserChoice(bot.id, {browserMode:'builtin',browserProfile:'client',selectionRevision:3,
      pendingBrowserChoice:{mode:'builtin',profile:'client',baseRevision:3,disclosureKey:'review'},
      previousBrowserChoice:{mode:'builtin',profile:'client'}}, undefined);
    store.clearBrowserProfile(bot.id, 'client');
    const reloaded = new Store(selection).bot(bot.id)!;
    expect(reloaded.browserProfile).toBeUndefined();
    expect(reloaded.pendingBrowserChoice).toBeUndefined();
    expect(reloaded.previousBrowserChoice).toBeUndefined();
    expect(reloaded.selectionRevision).toBe(4);
    const queued = store.createBot();
    store.commitBrowserChoice(queued.id, {browserMode:'builtin',selectionRevision:0,
      pendingBrowserChoice:{mode:'builtin',profile:'client',baseRevision:0,disclosureKey:'review'}}, undefined);
    store.clearBrowserProfile(queued.id,'client');
    expect(new Store(selection).bot(queued.id)?.pendingBrowserChoice).toBeUndefined();
  });

  // The voice note round-trips like any other optional field, and has exactly
  // one shape for "none": absent. A blank one would otherwise put an empty
  // `Personality:` line in front of the model, and a hand-edited bots.json
  // must not smuggle a second brief past the 280-character cap.
  it("round-trips persona and normalizes it to absent, trimmed, and capped", () => {
    const store = new Store(selection);
    const kept = store.createBot();
    const blank = store.createBot();
    const padded = store.createBot();
    const oversized = store.createBot();
    const wrongType = store.createBot();

    store.patchBot(kept.id, { persona: "Direct, a little snarky, dry wit." });
    const raw: BotRecord[] = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"));
    raw.find((bot) => bot.id === blank.id)!.persona = "   \n ";
    raw.find((bot) => bot.id === padded.id)!.persona = "  dry wit  ";
    raw.find((bot) => bot.id === oversized.id)!.persona = "x".repeat(400);
    (raw.find((bot) => bot.id === wrongType.id) as unknown as { persona: unknown }).persona = 7;
    writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify(raw));

    const reloaded = new Store(selection);
    expect(reloaded.bot(kept.id)?.persona).toBe("Direct, a little snarky, dry wit.");
    expect(reloaded.bot(blank.id)?.persona).toBeUndefined();
    expect(reloaded.bot(padded.id)?.persona).toBe("dry wit");
    expect(reloaded.bot(oversized.id)?.persona).toHaveLength(BOT_PROFILE_LIMITS.persona);
    expect(reloaded.bot(wrongType.id)?.persona).toBeUndefined();

    const saved: BotRecord[] = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"));
    expect(saved.find((bot) => bot.id === kept.id)?.persona).toBe("Direct, a little snarky, dry wit.");
    expect(saved.find((bot) => bot.id === blank.id)).not.toHaveProperty("persona");
    expect(saved.find((bot) => bot.id === wrongType.id)).not.toHaveProperty("persona");
  });

  it("migrates legacy browser profile references without collapsing case-distinct accounts", () => {
    const store = new Store(selection);
    const first = store.createBot();
    const duplicate = store.createBot();
    const caseVariant = store.createBot();
    const configFile = join(DATA_DIR, "config.json");
    const botsFile = join(DATA_DIR, "bots.json");
    writeFileSync(configFile, JSON.stringify({
      browserProfiles: [
        { id: "Work", name: "Primary" },
        { id: "Work", name: "Duplicate" },
        { id: "work", name: "Lowercase variant" },
      ],
    }));
    const bots: BotRecord[] = JSON.parse(readFileSync(botsFile, "utf8"));
    bots.find((bot) => bot.id === first.id)!.browserProfile = "Work";
    bots.find((bot) => bot.id === duplicate.id)!.browserProfile = "Work";
    bots.find((bot) => bot.id === caseVariant.id)!.browserProfile = "work";
    writeFileSync(botsFile, JSON.stringify(bots));

    const reloaded = new Store(selection);
    expect(reloaded.bot(first.id)?.browserProfile).toBe("work-2");
    expect(reloaded.bot(duplicate.id)?.browserProfile).toBe("work-2");
    expect(reloaded.bot(caseVariant.id)?.browserProfile).toBe("work");

    const persisted: BotRecord[] = JSON.parse(readFileSync(botsFile, "utf8"));
    expect(persisted.find((bot) => bot.id === first.id)?.browserProfile).toBe("work-2");
    expect(persisted.find((bot) => bot.id === duplicate.id)?.browserProfile).toBe("work-2");
    expect(persisted.find((bot) => bot.id === caseVariant.id)?.browserProfile).toBe("work");

    // config.json may remain legacy until the next settings save. Repeated
    // hydration must not reinterpret the already-canonical first id.
    const reloadedAgain = new Store(selection);
    expect(reloadedAgain.bot(first.id)?.browserProfile).toBe("work-2");
    expect(reloadedAgain.bot(duplicate.id)?.browserProfile).toBe("work-2");
    expect(reloadedAgain.bot(caseVariant.id)?.browserProfile).toBe("work");
  });

  it("keeps explicit suffix browser references stable across legacy migration", () => {
    const store = new Store(selection);
    const upper = store.createBot();
    const canonical = store.createBot();
    const suffixed = store.createBot();
    const configFile = join(DATA_DIR, "config.json");
    const botsFile = join(DATA_DIR, "bots.json");
    writeFileSync(configFile, JSON.stringify({
      browserProfiles: [
        { id: "Work", name: "Uppercase" },
        { id: "work", name: "Canonical" },
        { id: "work-2", name: "Explicit suffix" },
      ],
    }));
    const bots: BotRecord[] = JSON.parse(readFileSync(botsFile, "utf8"));
    bots.find((bot) => bot.id === upper.id)!.browserProfile = "Work";
    bots.find((bot) => bot.id === canonical.id)!.browserProfile = "work";
    bots.find((bot) => bot.id === suffixed.id)!.browserProfile = "work-2";
    writeFileSync(botsFile, JSON.stringify(bots));

    const reloaded = new Store(selection);
    expect(reloaded.bot(upper.id)?.browserProfile).toBe("work-3");
    expect(reloaded.bot(canonical.id)?.browserProfile).toBe("work");
    expect(reloaded.bot(suffixed.id)?.browserProfile).toBe("work-2");

    const persisted: BotRecord[] = JSON.parse(readFileSync(botsFile, "utf8"));
    expect(persisted.find((bot) => bot.id === upper.id)?.browserProfile).toBe("work-3");
    expect(persisted.find((bot) => bot.id === canonical.id)?.browserProfile).toBe("work");
    expect(persisted.find((bot) => bot.id === suffixed.id)?.browserProfile).toBe("work-2");

    const reloadedAgain = new Store(selection);
    expect(reloadedAgain.bot(upper.id)?.browserProfile).toBe("work-3");
    expect(reloadedAgain.bot(canonical.id)?.browserProfile).toBe("work");
    expect(reloadedAgain.bot(suffixed.id)?.browserProfile).toBe("work-2");
  });

  it("migrates unambiguous legacy peer grants without guessing duplicate names", () => {
    const store = new Store(selection);
    const requester = store.createBot();
    const helper = store.patchBot(store.createBot().id, { name: "Helper" })!;
    store.patchBot(store.createBot().id, { name: "Twin" });
    store.patchBot(store.createBot().id, { name: "Twin" });
    store.patchBot(requester.id, {
      alwaysAllow: ["ask_bot:@Helper", "delegate_bot:@Twin", "Bash:git status"],
    });

    const reloaded = new Store(selection);
    expect(reloaded.bot(requester.id)?.alwaysAllow).toEqual([
      peerAllowKey("ask_bot", helper.id),
      "delegate_bot:@Twin",
      "Bash:git status",
    ]);

    const persisted: BotRecord[] = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"));
    expect(persisted.find((bot) => bot.id === requester.id)?.alwaysAllow).toEqual(
      reloaded.bot(requester.id)?.alwaysAllow,
    );
  });

  it("strips remembered question-tool grants from bots and their tasks on load (ASK1)", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    // what an older build could have written after "Always allow" on a question
    const botsFile = join(DATA_DIR, "bots.json");
    const legacy: BotRecord[] = JSON.parse(readFileSync(botsFile, "utf8"));
    const record = legacy.find((candidate) => candidate.id === bot.id)!;
    expect(record.tasks?.length).toBeGreaterThan(0);
    record.alwaysAllow = ["AskUserQuestion", "Bash:git", "local-computer:mcp__muragebox__ask_user", "Read"];
    record.tasks![0]!.alwaysAllow = ["mcp__srv__AskUserQuestion", "Bash:npm", "clarify"];
    writeFileSync(botsFile, JSON.stringify(legacy));

    const reloaded = new Store(selection);
    const persisted: BotRecord[] = JSON.parse(readFileSync(botsFile, "utf8"));
    const saved = persisted.find((candidate) => candidate.id === bot.id)!;
    expect(saved.alwaysAllow).toEqual(["Bash:git", "Read"]);
    expect(saved.tasks![0]!.alwaysAllow).toEqual(["Bash:npm"]);
    expect(reloaded.taskByThread(bot.id, saved.tasks![0]!.threadId)?.alwaysAllow).toEqual(["Bash:npm"]);
    expect(reloaded.bot(bot.id)?.alwaysAllow ?? []).not.toContain("AskUserQuestion");

    // idempotent: a clean list survives the next load unchanged
    new Store(selection);
    const again: BotRecord[] = JSON.parse(readFileSync(botsFile, "utf8"));
    expect(again.find((candidate) => candidate.id === bot.id)?.alwaysAllow).toEqual(["Bash:git", "Read"]);
  });

  it("drops a remembered bare PowerShell grant on load, so its next command asks again (1.0.4 G09-3)", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const botsFile = join(DATA_DIR, "bots.json");
    const legacy: BotRecord[] = JSON.parse(readFileSync(botsFile, "utf8"));
    const record = legacy.find((candidate) => candidate.id === bot.id)!;
    record.alwaysAllow = ["PowerShell", "Bash:git", "local-computer:PowerShell", "PowerShell:Get-ChildItem"];
    record.tasks![0]!.alwaysAllow = ["PowerShell", "pwsh", "Read"];
    writeFileSync(botsFile, JSON.stringify(legacy));

    const reloaded = new Store(selection);
    const saved = (JSON.parse(readFileSync(botsFile, "utf8")) as BotRecord[]).find((candidate) => candidate.id === bot.id)!;
    expect(saved.alwaysAllow).toEqual(["Bash:git", "PowerShell:Get-ChildItem"]);
    expect(saved.tasks![0]!.alwaysAllow).toEqual(["Read"]);
    expect(reloaded.taskByThread(bot.id, saved.tasks![0]!.threadId)?.alwaysAllow).toEqual(["Read"]);
  });

  it("drops remembered grants that cover more than one action on load (1.0.3 app grant)", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const botsFile = join(DATA_DIR, "bots.json");
    const legacy: BotRecord[] = JSON.parse(readFileSync(botsFile, "utf8"));
    const record = legacy.find((candidate) => candidate.id === bot.id)!;
    // what "Always allow" on a Fuigo or Claude connected-app card saved before
    record.alwaysAllow = [
      "other", "Bash:git", "mcp__murage_connectors__APPS_MULTI_EXECUTE_TOOL", "app-action:GMAIL_FETCH_EMAILS",
      "mcp__composio__COMPOSIO_REMOTE_BASH_TOOL", "mcp__murage_connectors__APPS_SEARCH_TOOLS", "use_tool",
    ];
    record.tasks![0]!.alwaysAllow = ["local-computer:other", "COMPOSIO_MULTI_EXECUTE_TOOL", "Read", "mcp__github__create_issue"];
    // written by this lane's key builder, which marks the record (Rule 57b)
    record.grantSchema = 2;
    writeFileSync(botsFile, JSON.stringify(legacy));

    const reloaded = new Store(selection);
    const saved = (JSON.parse(readFileSync(botsFile, "utf8")) as BotRecord[]).find((candidate) => candidate.id === bot.id)!;
    expect(saved.alwaysAllow).toEqual(["Bash:git", "app-action:GMAIL_FETCH_EMAILS", "mcp__murage_connectors__APPS_SEARCH_TOOLS"]);
    expect(saved.tasks![0]!.alwaysAllow).toEqual(["Read", "mcp__github__create_issue"]);
    expect(reloaded.taskByThread(bot.id, saved.tasks![0]!.threadId)?.alwaysAllow).toEqual(["Read", "mcp__github__create_issue"]);
    new Store(selection);
    const again = (JSON.parse(readFileSync(botsFile, "utf8")) as BotRecord[]).find((candidate) => candidate.id === bot.id)!;
    expect(again.alwaysAllow).toEqual(saved.alwaysAllow);
  });

  it("drops every pre-schema-2 key of the three app shapes on load, and keeps schema-2 keys (T68, Rule 57b)", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const other = store.createBot();
    const botsFile = join(DATA_DIR, "bots.json");
    const legacy: BotRecord[] = JSON.parse(readFileSync(botsFile, "utf8"));
    const appKeys = ["app-action:GMAIL_SEND_EMAIL", "acp-tool:mcp:github__create_issue", "acp-tool:v2:custom%3Agh/create%5Fissue", "mcp__murage_connectors__APPS_SEARCH_TOOLS", "local-computer:app-action:SLACK_SEND_MESSAGE"];
    const unmarked = legacy.find((candidate) => candidate.id === bot.id)!;
    unmarked.alwaysAllow = ["Bash:git", ...appKeys];
    unmarked.tasks![0]!.alwaysAllow = ["Read", "app-action:GMAIL_FETCH_EMAILS"];
    const marked = legacy.find((candidate) => candidate.id === other.id)!;
    marked.alwaysAllow = ["Bash:git", "app-action:GMAIL_SEND_EMAIL", "mcp__murage_connectors__APPS_SEARCH_TOOLS"];
    marked.grantSchema = 2;
    writeFileSync(botsFile, JSON.stringify(legacy));

    new Store(selection);
    const saved = JSON.parse(readFileSync(botsFile, "utf8")) as BotRecord[];
    expect(saved.find((candidate) => candidate.id === bot.id)!.alwaysAllow).toEqual(["Bash:git"]);
    expect(saved.find((candidate) => candidate.id === bot.id)!.tasks![0]!.alwaysAllow).toEqual(["Read"]);
    expect(saved.find((candidate) => candidate.id === other.id)!.alwaysAllow).toEqual(["Bash:git", "app-action:GMAIL_SEND_EMAIL", "mcp__murage_connectors__APPS_SEARCH_TOOLS"]);
  });

  it("persists a bot's effort level across a restart, defaulting to unset", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(bot.modelSelection.effort).toBeUndefined();

    store.patchBot(bot.id, { modelSelection: { ...bot.modelSelection, effort: "high" } });

    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.modelSelection.effort).toBe("high");
  });

  it("keeps one persisted Chief of Staff per section and supports handoff", () => {
    const store = new Store(selection);
    const first = store.createBot({ section: "Work" });
    const second = store.createBot({ section: "Work" });
    const personal = store.createBot({ section: "Personal" });

    expect(store.setChiefOfStaff(first.id)?.map((bot) => bot.id)).toEqual([first.id]);
    expect(store.bot(first.id)?.chiefOfStaff).toBe(true);
    expect(store.setChiefOfStaff(personal.id)?.map((bot) => bot.id)).toEqual([personal.id]);

    const changed = store.setChiefOfStaff(second.id)!;
    expect(changed.map((bot) => bot.id).sort()).toEqual([first.id, second.id].sort());
    expect(store.bot(first.id)?.chiefOfStaff).toBe(false);
    expect(store.bot(second.id)?.chiefOfStaff).toBe(true);
    expect(store.bot(personal.id)?.chiefOfStaff).toBe(true);

    const reloaded = new Store(selection);
    expect(reloaded.bots.filter((bot) => bot.chiefOfStaff).map((bot) => bot.id).sort()).toEqual(
      [second.id, personal.id].sort(),
    );
    expect(reloaded.setChiefOfStaff(null, "Work")?.map((bot) => bot.id)).toEqual([second.id]);
    expect(reloaded.bot(personal.id)?.chiefOfStaff).toBe(true);
    expect(reloaded.bot(second.id)?.chiefOfStaff).toBe(false);
  });

  it("files visible bots atomically without changing Chief roles", () => {
    const store = new Store(selection);
    const incumbent = store.createBot({ section: "Launch" });
    const incoming = store.createBot({ section: "Research" });
    const teammate = store.createBot({ section: "Personal" });
    store.setChiefOfStaff(incumbent.id);

    const result = store.setBotsSection([incoming.id, teammate.id, incoming.id], "Launch");
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`unexpected section assignment failure: ${result.reason}`);
    expect(result.bots.map((bot) => bot.id)).toEqual([incoming.id, teammate.id]);
    expect(store.bot(incumbent.id)).toMatchObject({ section: "Launch", chiefOfStaff: true });
    expect(store.bot(incoming.id)?.section).toBe("Launch");
    expect(Boolean(store.bot(incoming.id)?.chiefOfStaff)).toBe(false);
    expect(store.bot(teammate.id)?.section).toBe("Launch");
    expect(store.bots.filter((bot) => bot.section === "Launch" && bot.chiefOfStaff)).toHaveLength(1);

    const reloaded = new Store(selection);
    expect(reloaded.bot(incumbent.id)).toMatchObject({ section: "Launch", chiefOfStaff: true });
    expect(reloaded.bot(incoming.id)?.section).toBe("Launch");
    expect(Boolean(reloaded.bot(incoming.id)?.chiefOfStaff)).toBe(false);
    expect(reloaded.bot(teammate.id)?.section).toBe("Launch");
    expect(reloaded.bots.filter((bot) => bot.section === "Launch" && bot.chiefOfStaff).map((bot) => bot.id))
      .toEqual([incumbent.id]);
  });

  it("rejects unavailable or Chief-conflicting section assignments without changing bots", () => {
    const store = new Store(selection);
    const incumbent = store.createBot({ section: "Launch" });
    const incoming = store.createBot({ section: "Research" });
    const teammate = store.createBot({ section: "Personal" });
    const hidden = store.createBot({ section: "Private" });
    store.setChiefOfStaff(incumbent.id);
    store.setChiefOfStaff(incoming.id);
    store.patchBot(hidden.id, { hidden: true });

    const snapshot = () => store.bots.map((bot) => ({
      id: bot.id,
      section: bot.section,
      chief: bot.chiefOfStaff,
    }));
    const before = snapshot();

    expect(store.setBotsSection([teammate.id, "missing"], "Launch"))
      .toEqual({ ok: false, reason: "unavailable" });
    expect(store.setBotsSection([teammate.id, hidden.id], "Launch"))
      .toEqual({ ok: false, reason: "unavailable" });
    expect(store.setBotsSection([incoming.id, teammate.id], "Launch"))
      .toEqual({ ok: false, reason: "chief-conflict" });
    expect(snapshot()).toEqual(before);

    const reloaded = new Store(selection);
    expect(reloaded.bot(incumbent.id)).toMatchObject({ section: "Launch", chiefOfStaff: true });
    expect(reloaded.bot(incoming.id)).toMatchObject({ section: "Research", chiefOfStaff: true });
    expect(reloaded.bot(teammate.id)?.section).toBe("Personal");
    expect(Boolean(reloaded.bot(teammate.id)?.chiefOfStaff)).toBe(false);
  });

  it("does not change memory or emit section updates when the atomic write fails", () => {
    const store = new Store(selection);
    const bot = store.createBot({ section: "Original" });
    const changes: string[] = [];
    store.onChange((change) => {
      if (change.type === "bot") changes.push(change.botId);
    });
    (store as unknown as { saveBots: (bots?: BotRecord[]) => void }).saveBots = () => {
      throw new Error("disk unavailable");
    };

    expect(() => store.setBotsSection([bot.id], "Research")).toThrow("disk unavailable");
    expect(store.bot(bot.id)?.section).toBe("Original");
    expect(changes).toEqual([]);
  });

  it("patchMessage merges card patches and returns null for unknown ids", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const card = store.messagesFor(bot.threadId)[1];

    const patched = store.patchMessage(bot.threadId, card.id, {
      card: { ...card.card!, answered: "chasing invoices" },
    });
    expect(patched?.card?.answered).toBe("chasing invoices");
    // answering an intake card must not lose the payload the next turn reads
    expect(patched?.card?.intake).toEqual({ step: "open", asked: 1 });
    expect(store.patchMessage(bot.threadId, "nope", {})).toBeNull();
  });

  it("keeps the Mac folder prompt line across a reload, and its cleared state", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const row = store.appendMessage(bot.threadId, murageLine({ role: "bot", kind: "activity", folderPrompt: { folder: "Documents" }, tool: { name: "line", ok: true } }));
    const stored = () => new Store(selection).messagesFor(bot.threadId).find((m) => m.id === row.id);
    expect(stored()?.folderPrompt).toEqual({ folder: "Documents" });
    store.patchMessage(bot.threadId, row.id, { folderPrompt: { folder: "Documents", done: true } });
    expect(stored()?.folderPrompt).toEqual({ folder: "Documents", done: true });
    expect(stored()?.tool?.name).toBe("line");
  });

  it("keeps memory and SQLite pending when a card patch cannot persist", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const card = store.messagesFor(bot.threadId)[1]!;
    const update = vi.spyOn(mdb, "updateMessage").mockImplementationOnce(() => {
      throw new Error("simulated SQLite failure");
    });
    expect(() => store.patchMessage(bot.threadId, card.id, {
      card: { ...card.card!, answered: "allow" },
    })).toThrow("simulated SQLite failure");
    update.mockRestore();

    expect(store.messagesFor(bot.threadId).find((message) => message.id === card.id)?.card?.answered).toBeUndefined();
    expect(new Store(selection).messagesFor(bot.threadId).find((message) => message.id === card.id)?.card?.answered).toBeUndefined();
  });


  it("setResumeCursor persists per-instance continuations", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.setResumeCursor(bot.id, "claude", "sess-abc");
    store.setResumeCursor(bot.id, "codex", "thread-xyz");

    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.resumeCursors).toEqual({ claude: "sess-abc", codex: "thread-xyz" });
  });

  it("records the session contract a cursor was made under, and forgets it for a cursor with none", () => {
    let store = new Store(selection);
    const bot = store.createBot();
    store.setResumeCursor(bot.id, "claude", "sess-1", bot.threadId, undefined, 1);
    // Continue through the restarted owner: the old Store holds the prior sidecar generation.
    store = new Store(selection);
    expect(store.taskByThread(bot.id, bot.threadId)?.resumeContracts).toEqual({ claude: 1 });
    store.setResumeCursor(bot.id, "claude", "sess-2", bot.threadId);
    expect(new Store(selection).taskByThread(bot.id, bot.threadId)?.resumeContracts).toEqual({});
  });

  it("marks a cursor made by a session shown the plain connected-app names, and leaves a 1.0.1 session's unmarked", () => {
    let store = new Store(selection);
    const bot = store.createBot();
    // A 1.0.1 cursor: no mark, so its session is resumed with the older names.
    store.setResumeCursor(bot.id, "claude", "sess-101", bot.threadId);
    store = new Store(selection);
    expect(store.taskByThread(bot.id, bot.threadId)?.resumePlainToolNames).toBeUndefined();
    // A legacy session resumed again keeps no mark.
    store.setResumeCursor(bot.id, "claude", "sess-101", bot.threadId, undefined, undefined, false);
    store = new Store(selection);
    expect(store.taskByThread(bot.id, bot.threadId)?.resumePlainToolNames?.claude).toBeUndefined();
    // A session started now is marked; dropping its cursor drops the mark.
    store.setResumeCursor(bot.id, "claude", "sess-102", bot.threadId, undefined, undefined, true);
    store = new Store(selection);
    expect(store.taskByThread(bot.id, bot.threadId)?.resumePlainToolNames).toEqual({ claude: true });
    store.setResumeCursor(bot.id, "claude", undefined, bot.threadId, undefined, undefined, true);
    expect(new Store(selection).taskByThread(bot.id, bot.threadId)?.resumePlainToolNames).toEqual({});
  });

  it("seedIfEmpty creates exactly one starter bot, once", () => {
    const store = new Store(selection);
    store.seedIfEmpty();
    expect(store.bots).toHaveLength(1);
    store.seedIfEmpty();
    expect(store.bots).toHaveLength(1);

    const reloaded = new Store(selection);
    reloaded.seedIfEmpty();
    expect(reloaded.bots).toHaveLength(1);
  });

  it("chains appended messages and keeps the newest as active leaf", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const user = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });

    const messages = store.messagesFor(bot.threadId);
    expect(user.parentId).toBe(messages[1].id); // follows the seeded intake question
    expect(store.activeLeaf(bot.threadId)).toBe(user.id);
    expect(store.activePath(bot.threadId).map((m) => m.id)).toEqual(messages.map((m) => m.id));
  });

  it("branchMessage forks at the edited message and hides the old tail", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const original = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "v1" });
    const reply = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "answer to v1" });

    const events: unknown[] = [];
    const publishedLeaves: Array<string | null> = [];
    store.onChange((event) => {
      events.push(event);
      // Publication must observe the already committed branch head.
      if (event.type === "thread") publishedLeaves.push(new Store(selection).activeLeaf(bot.threadId));
    });
    const edited = store.branchMessage(bot.threadId, original.id, "v2")!;
    expect(events).toEqual([
      { type: "message", threadId: bot.threadId, message: edited },
      { type: "thread", threadId: bot.threadId, activeLeafId: edited.id },
    ]);
    expect(publishedLeaves).toEqual([edited.id]);
    expect(edited.parentId).toBe(original.parentId); // sibling, not child
    expect(store.activeLeaf(bot.threadId)).toBe(edited.id);

    const path = store.activePath(bot.threadId);
    expect(path.map((m) => m.text)).toContain("v2");
    expect(path.map((m) => m.text)).not.toContain("v1");
    expect(path.map((m) => m.id)).not.toContain(reply.id);
    // the abandoned branch still exists in the tree
    expect(store.messagesFor(bot.threadId).map((m) => m.id)).toContain(original.id);

    expect(store.branchMessage(bot.threadId, "nope", "x")).toBeNull();
  });

  it("branchMessage copies via onto the fork, loaded or not, and a plain line forks without one", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const phone = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "from the phone", origin: "unproven", via: "share" });
    const plain = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "typed" });
    const loaded = store.branchMessage(bot.threadId, phone.id, "words v2", "desktop")!;
    expect(loaded.via).toBe("share");
    expect(store.branchMessage(bot.threadId, plain.id, "typed v2", "desktop")!.via).toBeUndefined();
    const cold = new Store(selection);
    const unloaded = cold.branchMessage(bot.threadId, phone.id, "words v3", "desktop")!;
    expect(unloaded.via).toBe("share");
    expect(new Store(selection).messageById(bot.threadId, unloaded.id)?.via).toBe("share");
  });

  it("setActiveLeaf switches branches and descends to the newest leaf", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const original = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "v1" });
    const reply = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "answer to v1" });
    store.branchMessage(bot.threadId, original.id, "v2");
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "answer to v2" });

    // back to the original branch: the leaf is v1's reply, not v1 itself
    expect(store.setActiveLeaf(bot.threadId, original.id)).toBe(reply.id);
    const path = store.activePath(bot.threadId);
    expect(path.map((m) => m.text)).toContain("v1");
    expect(path.map((m) => m.text)).not.toContain("v2");

    expect(store.setActiveLeaf(bot.threadId, "nope")).toBeNull();
  });

  it("persists the branch tree and active leaf across a restart", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const original = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "v1" });
    const edited = store.branchMessage(bot.threadId, original.id, "v2")!;

    const reloaded = new Store(selection);
    expect(reloaded.activeLeaf(bot.threadId)).toBe(edited.id);
    expect(reloaded.messagesFor(bot.threadId).map((m) => m.text)).toContain("v1");
    expect(reloaded.activePath(bot.threadId).map((m) => m.text)).not.toContain("v1");
  });


  describe("persisted-state recovery boundary", () => {
    it.each(["bots.json", "groups.json"])("preserves corrupt %s and prevents creating over it", (file) => {
      const original = '{"privateData":"must survive",';
      mkdirSync(DATA_DIR, { recursive: true });
      writeFileSync(join(DATA_DIR, file), original);
      expect(() => {
        const reloaded = new Store(selection);
        if (file === "bots.json") reloaded.createBot();
        else reloaded.createGroup("Replacement", []);
      }).toThrowError(expect.objectContaining({
        name: "PersistedStateRecoveryError",
        code: "PERSISTED_STATE_RECOVERY_REQUIRED",
        filePath: join(DATA_DIR, file),
        reason: "invalid-json",
      }));
      expect(readFileSync(join(DATA_DIR, file), "utf8")).toBe(original);
    });

    it.each(["bots.json", "groups.json"])("refuses invalid shapes in %s without modifying bytes", (file) => {
      mkdirSync(DATA_DIR, { recursive: true });
      for (const original of ["null", "{}", "42", '"text"', "[null]", "[[]]", '[{"id":"missing-thread"}]']) {
        writeFileSync(join(DATA_DIR, file), original);
        expect(() => new Store(selection)).toThrowError(expect.objectContaining({
          name: "PersistedStateRecoveryError", reason: "invalid-shape", filePath: join(DATA_DIR, file),
        }));
        expect(readFileSync(join(DATA_DIR, file), "utf8")).toBe(original);
      }
    });

    it.each(["bots.json", "groups.json"])("refuses an unreadable %s instead of treating it as absent", (file) => {
      // A directory fails readFileSync deterministically, including when the
      // test user can bypass chmod restrictions. Do not touch real user data.
      const target = join(DATA_DIR, file);
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, "preserve-me"), "original");
      expect(() => new Store(selection)).toThrowError(expect.objectContaining({
        name: "PersistedStateRecoveryError", reason: "unreadable", filePath: target,
      }));
      expect(readFileSync(join(target, "preserve-me"), "utf8")).toBe("original");
    });

    it("validates both files before a migration can rewrite either one", () => {
      const store = new Store(selection);
      const bot = store.createBot({}, { seedMessages: false });
      store.patchBot(bot.id, { busy: true });
      const botsFile = join(DATA_DIR, "bots.json");
      const originalBots = readFileSync(botsFile, "utf8");
      writeFileSync(join(DATA_DIR, "groups.json"), "broken");
      expect(() => new Store(selection)).toThrowError(expect.objectContaining({ reason: "invalid-json" }));
      expect(readFileSync(botsFile, "utf8")).toBe(originalBots);
      expect(readFileSync(join(DATA_DIR, "groups.json"), "utf8")).toBe("broken");
    });

    it("still allows missing files on a fresh install", () => {
      const store = new Store(selection);
      expect(store.bots).toEqual([]);
      expect(store.groups).toEqual([]);
      const bot = store.createBot({}, { seedMessages: false });
      const group = store.createGroup("First room", [bot.id]);
      const reloaded = new Store(selection);
      expect(reloaded.bot(bot.id)?.threadId).toBe(bot.threadId);
      expect(reloaded.group(group.id)?.threadId).toBe(group.threadId);
    });

    it("keeps pre-task bot and room migrations compatible", () => {
      const store = new Store(selection);
      const bot = store.createBot({}, { seedMessages: false });
      const group = store.createGroup("Legacy room", [bot.id]);
      store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Legacy conversation" });
      const botsFile = join(DATA_DIR, "bots.json");
      const groupsFile = join(DATA_DIR, "groups.json");
      const bots = JSON.parse(readFileSync(botsFile, "utf8"));
      const groups = JSON.parse(readFileSync(groupsFile, "utf8"));
      delete bots[0].tasks;
      bots[0].resumeCursors = { claude: "legacy-session" };
      delete groups[0].tasks;
      delete groups[0].defaultResponder;
      writeFileSync(botsFile, JSON.stringify(bots));
      writeFileSync(groupsFile, JSON.stringify(groups));
      const reloaded = new Store(selection);
      expect(reloaded.bot(bot.id)?.tasks).toMatchObject([
        { threadId: bot.threadId, resumeCursors: { claude: "legacy-session" } },
      ]);
      expect(reloaded.group(group.id)?.tasks).toMatchObject([{ threadId: group.threadId }]);
      expect(reloaded.group(group.id)?.defaultResponder).toEqual({ kind: "member", botId: bot.id });
      expect(reloaded.messagesFor(bot.threadId)[0].text).toBe("Legacy conversation");
    });

    it("does not treat dangling state symlinks as fresh installation", () => {
      mkdirSync(DATA_DIR, { recursive: true });
      const target = join(DATA_DIR, "bots.json");
      fixtureLink("missing-saved-state.json", target, "file");
      expect(() => new Store(selection)).toThrowError(expect.objectContaining({
        reason: "unreadable", readErrorCode: "ENOENT", filePath: target,
      }));
      expect(readlinkSync(target)).toBe("missing-saved-state.json");
    });
  });

  it("busy is wiped even when bots.json says otherwise", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const raw: BotRecord[] = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"));
    raw.find((b) => b.id === bot.id)!.busy = true;
    writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify(raw));

    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.busy).toBe(false);
  });
  it("createBot with seedMessages:false starts with an empty transcript", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Imported" }, { seedMessages: false });
    expect(store.messagesFor(bot.threadId)).toHaveLength(0);
  });

  it("persists the per-bot composio gate", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, { composio: false });
    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.composio).toBe(false);
  });

  it("deleteBot removes the bot and its durable transcript", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const skillState = join(DATA_DIR, "skill-state", bot.id);
    mkdirSync(skillState, { recursive: true });
    writeFileSync(join(skillState, "staged.json"), '{"writes":{}}');
    // the transcript is durable — a fresh Store sees the seeded messages
    expect(new Store(selection).messagesFor(bot.threadId).length).toBeGreaterThan(0);

    expect(store.deleteBot(bot.id)).toBe(true);
    expect(store.bot(bot.id)).toBeNull();
    expect(new Store(selection).messagesFor(bot.threadId)).toHaveLength(0);
    expect(existsSync(skillState)).toBe(false);
    expect(store.deleteBot(bot.id)).toBe(false);
  });

  describe("deleteBot blast radius", () => {
    const record = (store: Store) => {
      const events: Array<Record<string, unknown>> = [];
      store.onChange((e) => events.push(e as unknown as Record<string, unknown>));
      return events;
    };
    // The whole point of these: a delete must take exactly the bot's own
    // record, transcripts and workspace, and nothing that belongs to anyone
    // else. A mutation that widens the cascade (deleting a channel the bot
    // sat in, or another bot's thread) must turn one of these red.
    it("keeps a shared channel and its whole history, dropping only the seat", () => {
      const store = new Store(selection);
      const doomed = store.createBot({ name: "Doomed" }, { seedMessages: false });
      const keeper = store.createBot({ name: "Keeper" }, { seedMessages: false });
      const channel = store.createGroup("Launch", [doomed.id, keeper.id]);
      // the doomed bot is the channel's lead responder — the case that
      // otherwise strands every later plain message with no reply
      store.patchGroup(channel.id, { defaultResponder: { kind: "member", botId: doomed.id } });
      store.appendMessage(channel.threadId, { role: "user", kind: "text", text: "hello both" });
      store.appendMessage(channel.threadId, {
        role: "bot", kind: "text", text: "doomed here",
        from: { botId: doomed.id, name: "Doomed", color: "red" },
      });
      store.appendMessage(channel.threadId, {
        role: "bot", kind: "text", text: "keeper here",
        from: { botId: keeper.id, name: "Keeper", color: "blue" },
      });
      const events = record(store);

      expect(store.deleteBot(doomed.id)).toBe(true);

      const after = new Store(selection);
      const survivor = after.group(channel.id)!;
      expect(survivor).toBeTruthy();
      expect(survivor.memberIds).toEqual([keeper.id]);
      expect(survivor.defaultResponder).toEqual({ kind: "member", botId: keeper.id });
      // and in the LIVE store, not only after a reload: load re-normalises
      // the lead, so a check on the reloaded copy alone would let the
      // running process keep pointing the channel at a bot that is gone
      expect(store.group(channel.id)!.memberIds).toEqual([keeper.id]);
      expect(store.group(channel.id)!.defaultResponder).toEqual({ kind: "member", botId: keeper.id });
      // every message survives, the deleted bot's lines included, still
      // wearing the name and colour they were said with (a tombstone the
      // renderer already knows how to draw)
      const history = after.messagesFor(channel.threadId);
      expect(history.map((m) => m.text)).toEqual(["hello both", "doomed here", "keeper here"]);
      expect(history[1]!.from).toEqual({ botId: doomed.id, name: "Doomed", color: "red" });
      // the other member is untouched: record, transcript, workspace
      expect(after.bot(keeper.id)).toBeTruthy();
      expect(after.messagesFor(keeper.threadId)).toEqual(store.messagesFor(keeper.threadId));
      // the channel change is announced so open clients drop the seat too
      expect(events).toContainEqual({ type: "group", groupId: channel.id });
      expect(events).not.toContainEqual({ type: "group.deleted", groupId: channel.id });
      expect(events).not.toContainEqual({ type: "thread.deleted", threadId: channel.threadId });
      expect(events.at(-1)).toEqual({ type: "bot.deleted", botId: doomed.id });
    });

    it("leaves a channel it was the only member of standing, empty, for the user to decide", () => {
      const store = new Store(selection);
      const only = store.createBot({ name: "Only" }, { seedMessages: false });
      const channel = store.createGroup("Solo", [only.id]);
      store.appendMessage(channel.threadId, { role: "user", kind: "text", text: "kept" });
      store.deleteBot(only.id);
      const after = new Store(selection);
      expect(after.group(channel.id)?.memberIds).toEqual([]);
      expect(after.group(channel.id)?.defaultResponder).toEqual({ kind: "mentions" });
      expect(store.group(channel.id)?.defaultResponder).toEqual({ kind: "mentions" });
      expect(after.messagesFor(channel.threadId).map((m) => m.text)).toEqual(["kept"]);
    });

    it("takes every task transcript of the deleted bot and none of a neighbour's", () => {
      const store = new Store(selection);
      const doomed = store.createBot({ name: "Doomed" }, { seedMessages: false });
      const second = store.createTask(doomed.id, "second")!;
      store.appendMessage(second.threadId, { role: "user", kind: "text", text: "task two" });
      const neighbour = store.createBot({ name: "Neighbour" }, { seedMessages: false });
      store.appendMessage(neighbour.threadId, { role: "user", kind: "text", text: "mine" });
      for (const dir of ["workspaces", "checkpoints", "skill-state"]) {
        mkdirSync(join(DATA_DIR, dir, doomed.id, "inner"), { recursive: true });
        mkdirSync(join(DATA_DIR, dir, neighbour.id, "inner"), { recursive: true });
      }

      store.deleteBot(doomed.id);

      const after = new Store(selection);
      expect(after.messagesFor(doomed.threadId)).toHaveLength(0);
      expect(after.messagesFor(second.threadId)).toHaveLength(0);
      expect(after.messagesFor(neighbour.threadId).map((m) => m.text)).toEqual(["mine"]);
      // workspace, checkpoint shadow repos and approval state go with the
      // bot; the neighbour's copies of all three stay exactly where they were
      for (const dir of ["workspaces", "checkpoints", "skill-state"]) {
        expect(existsSync(join(DATA_DIR, dir, doomed.id)), dir).toBe(false);
        expect(existsSync(join(DATA_DIR, dir, neighbour.id, "inner")), dir).toBe(true);
      }
      expect(after.bots.map((b) => b.id)).toEqual([neighbour.id]);
    });

    it("commits the roster before it removes anything, so a failed write leaves the bot whole", () => {
      const store = new Store(selection);
      const doomed = store.createBot({ name: "Doomed" }, { seedMessages: false });
      store.appendMessage(doomed.threadId, { role: "user", kind: "text", text: "still here" });
      const workspace = join(DATA_DIR, "workspaces", doomed.id);
      mkdirSync(workspace, { recursive: true });
      // bots.json cannot be replaced while a directory squats on its name;
      // the atomic rename fails exactly where a full disk or a permissions
      // change would
      const botsFile = join(DATA_DIR, "bots.json");
      const original = readFileSync(botsFile, "utf8");
      rmSync(botsFile);
      mkdirSync(botsFile);
      try {
        expect(() => store.deleteBot(doomed.id)).toThrow();
      } finally {
        removeTempDirSync(botsFile);
        writeFileSync(botsFile, original);
      }
      // nothing was dismembered: record still listed, transcript and
      // workspace intact, and the delete can be retried
      expect(store.bot(doomed.id)).toBeTruthy();
      expect(store.messagesFor(doomed.threadId).map((m) => m.text)).toEqual(["still here"]);
      expect(new Store(selection).messagesFor(doomed.threadId).map((m) => m.text)).toEqual(["still here"]);
      expect(existsSync(workspace)).toBe(true);
      expect(store.deleteBot(doomed.id)).toBe(true);
      expect(new Store(selection).bot(doomed.id)).toBeNull();
    });

    it("a releaseBotState that throws leaves the bot, its transcript and its workspace untouched", () => {
      const store = new Store(selection);
      const doomed = store.createBot({ name: "Doomed" }, { seedMessages: false });
      store.appendMessage(doomed.threadId, { role: "user", kind: "text", text: "still here" });
      const workspace = join(DATA_DIR, "workspaces", doomed.id);
      mkdirSync(workspace, { recursive: true });
      const release = vi.fn(() => { throw new Error("Cloud bot state is in use"); });
      store.releaseBotState = release;
      expect(() => store.deleteBot(doomed.id)).toThrow("Cloud bot state is in use");
      expect(release).toHaveBeenCalledTimes(1);
      expect(store.bot(doomed.id)).toBeTruthy();
      expect(new Store(selection).bot(doomed.id)).toBeTruthy();
      expect(store.messagesFor(doomed.threadId).map((m) => m.text)).toEqual(["still here"]);
      expect(existsSync(workspace)).toBe(true);
    });

    // Restore park T14 (r3.1 section 6 condition 3): a delete whose save fails never reaches the email commit, the park/gate is left as it was.
    it("a saveBots that throws withdraws the email intent, never commits it, and surfaces the error", () => {
      const store = new Store(selection);
      const doomed = store.createBot({ name: "Doomed" }, { seedMessages: false });
      const channel = store.createGroup("Seats", [doomed.id]);
      const calls: string[] = [];
      store.emailDeletion = { record: (id) => calls.push(`record:${id}`), withdraw: (id) => calls.push(`withdraw:${id}`), commit: (id) => calls.push(`commit:${id}`) };
      vi.spyOn(store as unknown as { saveBots: () => void }, "saveBots").mockImplementation(() => { throw new Error("disk full"); });
      expect(() => store.deleteBot(doomed.id, { emailConfirm: "tok" })).toThrow("disk full");
      expect(calls).toEqual([`record:${doomed.id}`, `withdraw:${doomed.id}`]);
      expect(store.bot(doomed.id)).toBeTruthy();
      expect(store.group(channel.id)!.memberIds).toEqual([doomed.id]);
    });

    it("calls releaseBotState exactly once with the id, before the bot disappears", () => {
      const store = new Store(selection);
      const doomed = store.createBot({ name: "Doomed" }, { seedMessages: false });
      const seen: Array<{ id: string; stillListed: boolean }> = [];
      store.releaseBotState = (id) => { seen.push({ id, stillListed: store.bot(id) !== null }); };
      expect(store.deleteBot(doomed.id)).toBe(true);
      expect(seen).toEqual([{ id: doomed.id, stillListed: true }]);
      expect(store.bot(doomed.id)).toBeNull();
      // an unknown id never reaches the hook
      expect(store.deleteBot(doomed.id)).toBe(false);
      expect(seen).toHaveLength(1);
    });

    it("createBot asks botIdGuard about the fresh id and creates nothing when it throws", () => {
      const store = new Store(selection);
      const before = store.bots.length;
      const guard = vi.fn((_id: string) => { throw new Error("tombstoned"); });
      store.botIdGuard = guard;
      expect(() => store.createBot({ name: "Nope" }, { seedMessages: false })).toThrow("tombstoned");
      expect(guard).toHaveBeenCalledTimes(1);
      expect(store.bots).toHaveLength(before);
    });

    it("is idempotent: a second delete finds nothing and changes nothing", () => {
      const store = new Store(selection);
      const doomed = store.createBot({ name: "Doomed" }, { seedMessages: false });
      const keeper = store.createBot({ name: "Keeper" }, { seedMessages: false });
      const channel = store.createGroup("Launch", [doomed.id, keeper.id]);
      expect(store.deleteBot(doomed.id)).toBe(true);
      const groupsBefore = readFileSync(join(DATA_DIR, "groups.json"), "utf8");
      const botsBefore = readFileSync(join(DATA_DIR, "bots.json"), "utf8");
      const events = record(store);
      expect(store.deleteBot(doomed.id)).toBe(false);
      expect(events).toEqual([]);
      expect(readFileSync(join(DATA_DIR, "groups.json"), "utf8")).toBe(groupsBefore);
      expect(readFileSync(join(DATA_DIR, "bots.json"), "utf8")).toBe(botsBefore);
      expect(store.group(channel.id)?.memberIds).toEqual([keeper.id]);
    });
  });
  it("migrates a pre-branching flat transcript file", () => {
    const store = new Store(selection);
    // seedMessages:false — a legacy-era thread has its history ONLY in the
    // JSON file; any DB rows would (correctly) take precedence over it
    const bot = store.createBot({}, { seedMessages: false });
    const legacy = [
      { id: "m1", role: "bot", kind: "text", text: "hello", at: 1 },
      { id: "m2", role: "user", kind: "text", text: "hi", at: 2 },
    ];
    writeFileSync(join(DATA_DIR, `messages-${bot.threadId}.json`), JSON.stringify(legacy));

    const reloaded = new Store(selection);
    const messages = reloaded.messagesFor(bot.threadId);
    expect(messages.map((m) => m.parentId)).toEqual([null, "m1"]);
    expect(reloaded.activeLeaf(bot.threadId)).toBe("m2");
    expect(reloaded.activePath(bot.threadId).map((m) => m.id)).toEqual(["m1", "m2"]);
  });
});

// Upstream #1620: the registries carry souls, project paths and per-bot
// settings, and went through the atomic writer with no mode (0644).
describe.skipIf(process.platform === "win32")("Store registry file modes", () => {
  beforeEach(() => {
    removeTempDirSync(DATA_DIR);
  });

  it("writes bots.json and groups.json owner only", () => {
    const store = new Store(selection);
    const a = store.createBot(), b = store.createBot();
    store.createGroup("Crew", [a.id, b.id]);
    for (const name of ["bots.json", "groups.json"]) expect(statSync(join(DATA_DIR, name)).mode & 0o777).toBe(0o600);
  });

  it("tightens loose registries left by an older release when it loads them", () => {
    mkdirSync(DATA_DIR, { recursive: true });
    for (const name of ["bots.json", "groups.json"]) { writeFileSync(join(DATA_DIR, name), "[]"); chmodSync(join(DATA_DIR, name), 0o644); }
    new Store(selection);
    for (const name of ["bots.json", "groups.json"]) expect(statSync(join(DATA_DIR, name)).mode & 0o777).toBe(0o600);
  });
});

describe("Store change stream", () => {
  beforeEach(() => {
    removeTempDirSync(DATA_DIR);
  });

  const record = (store: Store) => {
    const events: Array<Record<string, unknown>> = [];
    store.onChange((e) => events.push(e as unknown as Record<string, unknown>));
    return events;
  };

  it("emits once per write, after the write, with the record it wrote", () => {
    const store = new Store(selection);
    // no first-run quiz: a user append is exactly one write
    const bot = store.createBot({ name: "Quiet" }, { seedMessages: false });
    const events = record(store);
    const m = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
    expect(events).toEqual([{ type: "message", threadId: bot.threadId, message: m }]);
    // the emitted record is the stored one (redacted, id'd) — not the input
    expect(store.messagesFor(bot.threadId).at(-1)).toBe(m);
  });

  it("emits a card patch after a user message hides a legacy onboarding card", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const quiz = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "options",
      card: { title: "What do you mostly want help with?", subtitle: "Pick one", options: ["a", "b"] },
    });
    const events = record(store);
    const m = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
    expect(events.map((event) => event.type)).toEqual(["message", "message.patch"]);
    expect(events[0]).toEqual({ type: "message", threadId: bot.threadId, message: m });
    expect(events[1]).toMatchObject({
      type: "message.patch",
      threadId: bot.threadId,
      message: { id: quiz.id, card: { dismissed: true } },
    });
  });

  it("emits no card patch when the user answers an intake card", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const events = record(store);
    const m = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "chasing invoices" });
    expect(events).toEqual([{ type: "message", threadId: bot.threadId, message: m }]);
  });

  it("announces a new bot before its opening messages", () => {
    const store = new Store(selection);
    const events = record(store);
    const bot = store.createBot();
    // MAIN RULING INT-CONFLICT-DEFAULT c83707eb9b 7467f16bc6: root registration precedes the unchanged bot-before-messages contract.
    expect(events.slice(0, 2)).toEqual([
      { type: "workroot", owner: `bot:${bot.id}:cwd`, botId: bot.id, paths: null },
      { type: "workroot", owner: `task:${bot.id}:${bot.threadId}:cwd`, botId: bot.id, paths: null },
    ]);
    expect(events.slice(2).map((event) => event.type)).toEqual(["bot", "message", "message"]);
    expect(events[2]).toEqual({ type: "bot", botId: bot.id });
    expect(events.slice(3).every((event) => event.threadId === bot.threadId)).toBe(true);
  });

  it("every message-tree write emits a message or thread event", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const first = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "a" });
    const events = record(store);
    store.patchMessage(bot.threadId, first.id, { text: "a2" });
    store.branchMessage(bot.threadId, first.id, "b");
    store.setActiveLeaf(bot.threadId, first.id);
    store.toggleReaction(bot.threadId, first.id, "👍", "user");
    expect(events.map((e) => e.type)).toEqual(["message.patch", "message", "thread", "thread", "message.patch"]);
    expect(events[2]).toMatchObject({ type: "thread", threadId: bot.threadId, activeLeafId: expect.any(String) });
  });

  it("announces screen frames whose pixels are pruned", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const first = store.appendMessage(bot.threadId, { role: "bot", kind: "screen", png: "frame-1" });
    for (let i = 2; i <= 4; i += 1) {
      store.appendMessage(bot.threadId, { role: "bot", kind: "screen", png: `frame-${i}` });
    }
    const events = record(store);
    const newest = store.appendMessage(bot.threadId, { role: "bot", kind: "screen", png: "frame-5" });
    expect(events).toEqual([
      { type: "message.patch", threadId: bot.threadId, message: { ...first, png: undefined } },
      { type: "message", threadId: bot.threadId, message: newest },
    ]);
  });

  it("every bot write emits a bot event carrying only the id (the wire shape is the caller's)", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const events = record(store);
    store.patchBot(bot.id, { name: "Zed" });
    const task = store.createTask(bot.id, "t2")!;
    store.switchTask(bot.id, bot.threadId);
    store.renameTask(bot.id, bot.threadId, "renamed");
    store.setResumeCursor(bot.id, "claude", "s1", bot.threadId);
    store.pinTaskCwd(bot.id, bot.threadId, "/private/workspace");
    store.addTaskUsage(bot.id, bot.threadId, { input: 10, output: 5, costUsd: null });
    // MAIN RULING INT-CONFLICT-DEFAULT c83707eb9b 7467f16bc6: pin both root deltas in addition to all seven bot writes.
    expect(events.filter(e => e.type === "workroot")).toEqual([
      { type: "workroot", owner: `task:${bot.id}:${task.threadId}:cwd`, botId: bot.id, paths: null },
      { type: "workroot", owner: `task:${bot.id}:${bot.threadId}:cwd`, botId: bot.id, paths: null },
    ]);
    // MAIN RULING INT-CONFLICT-DEFAULT f0fcf15cff: the usage write carries only its bounded numeric delta alongside the bot id.
    expect(events.filter(e => e.type !== "workroot")).toEqual([
      ...Array.from({ length: 6 }, () => ({ type: "bot", botId: bot.id })),
      { type: "bot", botId: bot.id, usageDelta: { before: undefined, after: { input: 10, output: 5, costUsd: null, turns: 1, usageAccounting: { version: 1, inputComplete: true, cacheComplete: false } } } },
    ]);
    expect(events).toHaveLength(9);
    store.deleteBot(bot.id);
    expect(events).toContainEqual({ type: "thread.deleted", threadId: bot.threadId });
    expect(events.at(-1)).toEqual({ type: "bot.deleted", botId: bot.id });
  });

  it("group writes emit group events; a listener that throws never breaks the write", () => {
    const store = new Store(selection);
    const a = store.createBot();
    const b = store.createBot();
    const events = record(store);
    store.onChange(() => {
      throw new Error("bad listener");
    });
    const g = store.createGroup("ops", [a.id, b.id]);
    store.patchGroup(g.id, { unread: true });
    expect(events.map((e) => e.type)).toEqual(["group", "group"]);
    expect(store.group(g.id)?.unread).toBe(true);
    store.deleteGroup(g.id);
    expect(events).toContainEqual({ type: "thread.deleted", threadId: g.threadId });
    expect(events.at(-1)).toEqual({ type: "group.deleted", groupId: g.id, group: expect.objectContaining({ id: g.id, name: "ops" }) });
  });

  it("delivers each change to the listener snapshot captured before emission", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const seen: string[] = [];
    let removeSecond = () => {};
    store.onChange(() => {
      seen.push("first");
      removeSecond();
      store.onChange(() => seen.push("late"));
    });
    removeSecond = store.onChange(() => seen.push("second"));

    store.patchBot(bot.id, { name: "Snapshot" });

    expect(seen).toEqual(["first", "second"]);
  });

  it("unsubscribe stops delivery", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const seen: unknown[] = [];
    const off = store.onChange((e) => seen.push(e));
    off();
    store.patchBot(bot.id, { name: "x" });
    expect(seen).toEqual([]);
  });
});

describe("Store bot activity state", () => {
  beforeEach(() => {
    removeTempDirSync(DATA_DIR);
  });

  it("derives busy from activity, so every existing busy reader keeps working", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(bot.activity ?? "idle").toBe("idle");
    expect(Boolean(bot.busy)).toBe(false);
    for (const [state, busy] of [
      ["working", true],
      ["waiting-on-you", true],
      ["no-signal", true],
      ["idle", false],
      ["dead", false],
    ] as const) {
      store.setActivity(bot.id, state);
      expect(store.bot(bot.id)?.activity).toBe(state);
      expect(Boolean(store.bot(bot.id)?.busy)).toBe(busy);
    }
  });

  it("emits a bot change per transition and skips a no-op", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const seen: string[] = [];
    store.onChange((c) => seen.push(c.type));
    store.setActivity(bot.id, "working");
    store.setActivity(bot.id, "working");
    store.setActivity(bot.id, "idle");
    expect(seen).toEqual(["bot", "bot"]);
  });

  it("neither activity nor busy survives a restart", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.setActivity(bot.id, "waiting-on-you");
    const again = new Store(selection);
    expect(again.bot(bot.id)?.activity).toBe("idle");
    expect(Boolean(again.bot(bot.id)?.busy)).toBe(false);
  });
});

describe("Store redacts bot-authored secrets on write", () => {
  beforeEach(() => {
    removeTempDirSync(DATA_DIR);
  });

  it("preserves bounded runtime details across reload and redacts credentials", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const key = `sk-ant-api03-${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
    const detail = "Internal error\n" + "Diagnostic context. ".repeat(20) + `HTTP 500 token=${key} END-OF-DETAIL`;
    const message = store.appendMessage(bot.threadId, { role: "bot", kind: "activity", tool: { name: "error: Internal error", ok: false, errorDetails: detail } });
    expect(message.tool?.errorDetails).toContain("END-OF-DETAIL");
    expect(message.tool?.errorDetails).not.toContain(key);
    expect(new Store(selection).messagesFor(bot.threadId).find(item => item.id === message.id)?.tool?.errorDetails).toBe(message.tool?.errorDetails);
    const long = store.appendMessage(bot.threadId, { role: "bot", kind: "activity", tool: { name: "error: failure", errorDetails: "x".repeat(9000) } });
    expect(long.tool?.errorDetails?.length).toBe(4096);
  });

  it("redacts a permission card's pushBody so a secret in a command never reaches the lock screen", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const key = `sk-ant-api03-${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
    const msg = store.appendMessage(bot.threadId, { role: "bot", kind: "options", card: { title: "Approval needed", subtitle: "x", summary: `curl -H "Authorization: Bearer ${key}" https://x.test`, pushBody: `curl -H "x-api-key: ${key}" https://x.test`, options: ["Allow", "Deny"] } as any });
    const card = msg.card as { pushBody?: string };
    expect(card.pushBody).toBeTruthy();
    expect(card.pushBody).not.toContain(key);
  });

  it("redacts and bounds a removal row's removed text on append and on a later merge", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const key = `sk-ant-api03-${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
    const row = store.appendMessage(bot.threadId, { role: "bot", kind: "activity", removedSpeaker: "User", removedText: `User: here is my key ${key}`, tool: { name: "Removed a line written as User.", ok: false } });
    expect(row.removedText).toContain("User: here is my key");
    expect(row.removedText).not.toContain(key);
    const merged = store.patchMessage(bot.threadId, row.id, { removedText: `${row.removedText}\n\nUser: again ${key}\n${"x".repeat(9000)}` });
    expect(merged?.removedText).not.toContain(key);
    expect(merged?.removedText?.length).toBe(4096);
    expect(new Store(selection).messagesFor(bot.threadId).find(item => item.id === row.id)?.removedText).toBe(merged?.removedText);
  });

  it.each(["append", "loaded patch", "point patch"])("masks original Basic credentials once before bounding a display unit: %s", mode => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const credential = Buffer.from("fixture:credential").toString("base64");
    const detail = `Before\nAuthorization: Basic ${credential}\nAfter`;
    const input = { role: "bot" as const, kind: "activity" as const, removedText: detail, tool: { name: "private sibling", errorDetails: detail } };
    const original = structuredClone(input);
    const initial = store.appendMessage(bot.threadId, mode === "append" ? input : { role: "bot", kind: "activity", tool: { name: "pending" } });
    const writer = mode === "point patch" ? new Store(selection) : store;
    const row = mode === "append" ? initial : mode === "point patch"
      ? writer.patchMessagePoint(bot.threadId, initial.id, input)!
      : writer.patchMessage(bot.threadId, initial.id, input)!;
    for (const text of [row.removedText, row.tool?.errorDetails]) {
      expect(text).toContain("Before\nAuthorization: «redacted");
      expect(text).toContain("\nAfter");
      expect(text).not.toContain(credential);
    }
    expect(row.tool?.name).toBe("«redacted»");
    expect(input).toEqual(original);
    expect(new Store(selection).messageById(bot.threadId, row.id)).toMatchObject({ removedText: row.removedText, tool: row.tool });
  });

  it("masks a key that a tool argument carried into the chip's stored summary", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const key = `sk-ant-api03-${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
    const wrapped = resolveToolLabel("use_tool", { tool_name: "mcp__web__search", tool_input: { query: `status for ${key}` } });
    const searched = resolveToolLabel("search_tools", { query: `token ${key}` });
    expect(wrapped.summary).toContain(key);
    expect(searched.summary).toContain(key);
    for (const label of [wrapped, searched]) {
      const chip = store.appendMessage(bot.threadId, { role: "bot", kind: "activity", tool: { ...label, ok: true } });
      expect(chip.tool?.summary).not.toContain(key);
      expect(chip.tool?.summary).toContain("«redacted");
      const reloaded = new Store(selection).messagesFor(bot.threadId).find(item => item.id === chip.id);
      expect(reloaded?.tool?.summary).toBe(chip.tool?.summary);
    }
    const unnamed = store.appendMessage(bot.threadId, { role: "bot", kind: "activity", tool: { name: "", summary: `query: ${key}` } });
    expect(unnamed.tool?.summary).not.toContain(key);
  });

  it("masks a key in the chip's spoken narration, which is derived from the raw tool title", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const token = "abcdefghijklmnopqrstuvwxyz0123";
    const chip = store.appendMessage(bot.threadId, { role: "bot", kind: "activity", tool: { name: `Bearer ${token}`, spoken: `running Bearer ${token}` } });
    expect(chip.tool?.name).not.toContain(token);
    expect(chip.tool?.spoken).not.toContain(token);
    expect(chip.tool?.spoken).toMatch(/^running Bearer «redacted/);
  });

  it("masks a key in bot text, tools and cards — but never in what the user typed", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const key = `sk-ant-api03-${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
    const reply = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: `Your key is ${key}` });
    expect(reply.text).not.toContain(key);
    expect(reply.text).toContain("«redacted");
    const chip = store.appendMessage(bot.threadId, { role: "bot", kind: "activity", tool: { name: `Bash: export TOKEN=${key}`, ok: true } });
    expect(chip.tool?.name).not.toContain(key);
    const card = appendFixtureMessage(store, bot.threadId, {
      role: "bot",
      kind: "options",
      card: { title: "Run this?", summary: `curl -H "Authorization: Bearer ${key}"`, held: `Blocked ${key}`, options: [], requestId: "r1", tool: "Bash" } as never,
    }, undefined, card => redactSecretsForCard(card) as typeof card);
    expect((card.card as { summary?: string }).summary).not.toContain(key);
    expect(card.card?.held).not.toContain(key);
    const routineCard = appendFixtureMessage(store, bot.threadId, {
      role: "bot",
      kind: "options",
      card: {
        title: "Confirm routine",
        subtitle: "Every morning",
        options: ["Confirm", "Cancel"],
        requestId: "routine-request",
        tool: "schedule_routine",
        routineRequest: {
          version: 1,
          requestId: "routine-request",
          botId: bot.id,
          threadId: bot.threadId,
          createdAt: 1,
          operation: {
            action: "create",
            routine: {
              name: `Use ${key}`,
              instructions: `Send a request with ${key}`,
              schedule: { type: "daily", time: "09:00", weekdays: [1] },
              runOn: "ember",
              durationMinutes: 30,
            },
          },
        },
      },
    }, undefined, card => redactSecretsForCard(card) as typeof card);
    expect(routineCard.card?.routineRequest?.operation.action).toBe("create");
    if (routineCard.card?.routineRequest?.operation.action !== "create" || !("routine" in routineCard.card.routineRequest.operation)) throw new Error("missing routine payload");
    expect(routineCard.card.routineRequest.operation.routine.name).not.toContain(key);
    expect(routineCard.card.routineRequest.operation.routine.instructions).not.toContain(key);
    const skillCard = appendFixtureMessage(store, bot.threadId, {
      role: "bot",
      kind: "options",
      card: {
        title: "Enable learned skill?",
        subtitle: "Review it first",
        options: ["Enable", "Dismiss"],
        requestId: "skill-request",
        tool: "stage_skill",
        skillRequest: {
          version: 1,
          requestId: "skill-request",
          botId: bot.id,
          threadId: bot.threadId,
          stagedId: "staged-1",
          action: "create",
          name: "safe-skill",
          gist: `Uses ${key}`,
          source: `learn:${key}`,
          preview: `---\nname: safe-skill\ndescription: Uses ${key}.\n---\n`,
          sha256: "0".repeat(64),
          warnings: [`Found ${key}`],
          createdAt: 1,
        },
      },
    }, undefined, card => { const scrubbed=redactSecretsForCard(card) as typeof card; return {...scrubbed,skillRequest:{...scrubbed.skillRequest!,sha256:undefined}}; });
    expect(skillCard.card?.skillRequest?.gist).not.toContain(key);
    expect(skillCard.card?.skillRequest?.source).not.toContain(key);
    expect(skillCard.card?.skillRequest?.preview).not.toContain(key);
    expect(skillCard.card?.skillRequest?.sha256).toBeUndefined();
    expect(skillCard.card?.skillRequest?.warnings!.join(" ")).not.toContain(key);

    const reviewedPreview = "---\nname: reviewed-skill\ndescription: Already scrubbed.\n---\n";
    const reviewedSha256 = createHash("sha256").update(reviewedPreview).digest("hex");
    const reviewedSkillCard = appendFixtureMessage(store, bot.threadId, {
      role: "bot",
      kind: "options",
      card: {
        title: "Enable reviewed skill?",
        subtitle: "Review it first",
        options: ["Enable", "Deny"],
        requestId: "reviewed-skill-request",
        tool: "stage_skill",
        skillRequest: {
          version: 1,
          requestId: "reviewed-skill-request",
          botId: bot.id,
          threadId: bot.threadId,
          stagedId: "staged-2",
          action: "create",
          name: "reviewed-skill",
          gist: "Already scrubbed.",
          source: "learn:reviewed-skill",
          preview: reviewedPreview,
          sha256: reviewedSha256,
          warnings: [],
          createdAt: 2,
        },
      },
    });
    expect(reviewedSkillCard.card?.skillRequest?.preview).toBe(reviewedPreview);
    expect(reviewedSkillCard.card?.skillRequest?.sha256).toBe(reviewedSha256);
    const runCard = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "routine.run",
      text: `Routine ${key} completed`,
      routineRun: {
        runId: "run-1",
        routineId: "routine-1",
        routineName: `Report ${key}`,
        status: "completed",
        executionThreadId: "execution-1",
        summary: `Finished with ${key}`,
        error: `Ignored ${key}`,
      },
    });
    expect(runCard.routineRun?.routineName).not.toContain(key);
    expect(runCard.routineRun?.summary).not.toContain(key);
    expect(runCard.routineRun?.error).not.toContain(key);
    const secretCard = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "secret",
      secret: {
        target: "xaiApiKey",
        label: "xAI API key",
        description: `The agent accidentally included ${key}`,
        placeholder: "xai-…",
        helpUrl: "https://console.x.ai/",
        requestKey: "credential-request",
      },
    });
    expect(secretCard.secret?.description).not.toContain(key);
    // the user's own words are theirs
    const mine = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: `use ${key} for the api` });
    expect(mine.text).toContain(key);
    // and the stored copy is what was masked, not just the returned one
    const again = new Store(selection);
    expect(again.messagesFor(bot.threadId).find((m) => m.id === reply.id)?.text).not.toContain(key);
  });
});

describe("Store task usage", () => {
  beforeEach(() => {
    removeTempDirSync(DATA_DIR);
  });

  it("banks each turn's tokens and cost on the task, counting turns", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(store.addTaskUsage(bot.id, bot.threadId, { input: 100, output: 20, costUsd: 0.01 })).toEqual({
      input: 100,
      output: 20,
      costUsd: 0.01, usageAccounting: { version: 1, inputComplete: true, cacheComplete: false },
      turns: 1,
    });
    expect(store.addTaskUsage(bot.id, bot.threadId, { input: 50, output: 5, costUsd: 0.005 })).toEqual({
      input: 150,
      output: 25,
      costUsd: 0.015, usageAccounting: { version: 1, inputComplete: true, cacheComplete: false },
      turns: 2,
    });
    expect(store.taskByThread(bot.id, bot.threadId)?.usage).toEqual({ input: 150, output: 25, costUsd: 0.015, turns: 2, usageAccounting: { version: 1, inputComplete: true, cacheComplete: false } });
  });

  it("keeps cost null until some turn reports one, then sums only reported costs", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(store.addTaskUsage(bot.id, bot.threadId, { input: 10, output: 1, costUsd: null })?.costUsd).toBeNull();
    expect(store.addTaskUsage(bot.id, bot.threadId, { input: 10, output: 1, costUsd: 0.02 })?.costUsd).toBe(0.02);
    expect(store.addTaskUsage(bot.id, bot.threadId, { input: 10, output: 1, costUsd: null })?.costUsd).toBe(0.02);
  });

  it("counts a turn that reported no tokens at all", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(store.addTaskUsage(bot.id, bot.threadId, { costUsd: null })).toEqual({ input: 0, output: 0, costUsd: null, turns: 1, usageAccounting: { version: 1, inputComplete: false, cacheComplete: false } });
  });

  it("ignores an unknown task", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(store.addTaskUsage(bot.id, "nope", { input: 1, output: 1, costUsd: null })).toBeNull();
  });
});

describe("Store task working folder", () => {
  beforeEach(() => {
    removeTempDirSync(DATA_DIR);
  });

  it("pins the bot's folder onto a task on its first turn, and never again", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, { cwd: "/tmp/project-a" });

    // first turn: nothing pinned yet → takes the bot's folder
    expect(store.pinTaskCwd(bot.id, bot.threadId)).toBe("/tmp/project-a");
    expect(store.taskByThread(bot.id, bot.threadId)?.cwd).toBe("/tmp/project-a");

    // the bot's folder moves on; this task stays where its session started
    store.patchBot(bot.id, { cwd: "/tmp/project-b" });
    expect(store.pinTaskCwd(bot.id, bot.threadId)).toBe("/tmp/project-a");

    // a new task starts in the bot's current folder
    const next = store.createTask(bot.id, "second")!;
    expect(store.pinTaskCwd(bot.id, next.threadId)).toBe("/tmp/project-b");
  });

  it("(desk rule) the owner stamp follows the bot's folder, never Murage's desk, and a cleared folder drops it", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    // no bot folder: the fallback desk is Murage's, not the owner's
    expect(store.pinTaskCwd(bot.id, bot.threadId, "/data/workspaces/b/threads/t")).toBe("/data/workspaces/b/threads/t");
    expect(store.taskByThread(bot.id, bot.threadId)?.cwdOwnerSet).toBeUndefined();
    // a folder picked for the conversation is the owner's; clearing it drops the stamp
    store.patchTask(bot.id, bot.threadId, { cwd: "/tmp/picked", cwdOwnerSet: true });
    expect(store.taskByThread(bot.id, bot.threadId)?.cwdOwnerSet).toBe(true);
    store.patchTask(bot.id, bot.threadId, { cwd: "/data/workspaces/b/threads/t", cwdOwnerSet: undefined });
    expect(store.taskByThread(bot.id, bot.threadId)).not.toHaveProperty("cwdOwnerSet");
    // the bot's own folder copied at pin time is the owner's
    store.patchBot(bot.id, { cwd: "/tmp/project-a" });
    const next = store.createTask(bot.id, "second")!;
    expect(store.pinTaskCwd(bot.id, next.threadId, "/data/workspaces/b/threads/n")).toBe("/tmp/project-a");
    expect(store.taskByThread(bot.id, next.threadId)?.cwdOwnerSet).toBe(true);
  });

  it("pins the default (null) when the bot has no folder, so a later folder can't move a live session", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(store.pinTaskCwd(bot.id, bot.threadId)).toBeNull();
    store.patchBot(bot.id, { cwd: "/tmp/project-a" });
    expect(store.pinTaskCwd(bot.id, bot.threadId)).toBeNull();
    expect(store.taskByThread(bot.id, bot.threadId)?.cwd).toBeNull();
  });

  it("pins a supplied private workspace when the bot has no custom folder", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(store.pinTaskCwd(bot.id, bot.threadId, "/private/bot-workspace")).toBe("/private/bot-workspace");
    expect(store.taskByThread(bot.id, bot.threadId)?.cwd).toBe("/private/bot-workspace");
  });

  it("a legacy task that already has a session pins to the default, not the bot's new folder", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    // an older build ran turns here before folders existed
    store.setResumeCursor(bot.id, "claude", "sess-1", bot.threadId);
    store.patchBot(bot.id, { cwd: "/tmp/project-a" });
    expect(store.pinTaskCwd(bot.id, bot.threadId)).toBeNull();
  });
});

describe("Store room working folder", () => {
  beforeEach(() => {
    removeTempDirSync(DATA_DIR);
  });

  it("pins the room's folder on its first turn, and never again", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const group = store.createGroup("Team", [bot.id]);
    store.patchGroup(group.id, { cwd: "/tmp/project-a" });

    // first turn: nothing pinned yet → takes the room's folder
    expect(store.pinGroupCwd(group.id)).toBe("/tmp/project-a");
    expect(store.group(group.id)?.pinnedCwd).toBe("/tmp/project-a");

    // the room's folder moves on; the thread stays where it started working
    store.patchGroup(group.id, { cwd: "/tmp/project-b" });
    expect(store.pinGroupCwd(group.id)).toBe("/tmp/project-a");

    // the pin is durable — a restart must not re-pin from the new folder
    const reloaded = new Store(selection);
    expect(reloaded.pinGroupCwd(group.id)).toBe("/tmp/project-a");
  });

  it("pins the default (null) when the room has no folder, so a later folder can't move a running room", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const group = store.createGroup("Team", [bot.id]);
    expect(store.pinGroupCwd(group.id)).toBeNull();
    store.patchGroup(group.id, { cwd: "/tmp/project-a" });
    expect(store.pinGroupCwd(group.id)).toBeNull();
    expect(store.group(group.id)?.pinnedCwd).toBeNull();
  });
});

describe("Store task working folder — cloud runs", () => {
  beforeEach(() => {
    removeTempDirSync(DATA_DIR);
  });
  it("a cloud run pins the default so the bot's host folder never shows for that task", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, { cwd: "/tmp/project-a" });
    expect(store.pinTaskCwd(bot.id, bot.threadId)).toBe("/tmp/project-a");
    expect(store.pinTaskCwd(bot.id, bot.threadId, undefined, { none: true })).toBeNull();
    expect(store.taskByThread(bot.id, bot.threadId)?.cwd).toBeNull();
    // and it stays pinned even if a host run follows
    expect(store.pinTaskCwd(bot.id, bot.threadId)).toBeNull();
  });
});

// ── the two-tier Chief of Staff ───────────────────────────────────────
// One workspace Chief above the per-section leads. `canReach` is the single
// roster predicate every gate calls; the whole design rests on it being a
// STRICT SUPERSET of the section rule, so a workspace with no workspace
// Chief behaves exactly as it did before this existed.

describe("canReach", () => {
  // Deliberately looser than `Partial<BotRecord>`: `section` is typed
  // `string | undefined`, but a record loaded from disk can carry an explicit
  // null, and normalising that is half of what the predicate is for.
  const bot = (over: Record<string, unknown> = {}) =>
    ({ section: undefined, ...over }) as unknown as BotRecord;
  const ember = bot({ section: null, chiefOfStaff: true, chiefScope: "workspace" });
  const salesLead = bot({ section: "Sales", chiefOfStaff: true });
  const contentLead = bot({ section: "Content", chiefOfStaff: true });
  const salesGrunt = bot({ section: "Sales" });
  const contentGrunt = bot({ section: "Content" });

  it("keeps same-section contact, including the unsectioned bucket", () => {
    expect(canReach(salesLead, salesGrunt)).toBe(true);
    expect(canReach(salesGrunt, salesLead)).toBe(true);
    expect(canReach(bot({ section: null }), bot({ section: "   " }))).toBe(true);
  });

  it("opens exactly two new edges: workspace chief ⇄ section lead", () => {
    expect(canReach(ember, salesLead)).toBe(true);
    expect(canReach(salesLead, ember)).toBe(true);
    expect(canReach(ember, contentLead)).toBe(true);
  });

  it("never lets the workspace chief and a specialist reach each other", () => {
    // Sean's sentence — "she never talks to grunts" — as a predicate.
    expect(canReach(ember, salesGrunt)).toBe(false);
    expect(canReach(salesGrunt, ember)).toBe(false);
  });

  it("does not connect two section leads to each other", () => {
    expect(canReach(salesLead, contentLead)).toBe(false);
  });

  it("refuses cross-section contact between ordinary bots", () => {
    expect(canReach(salesGrunt, contentGrunt)).toBe(false);
    expect(canReach(salesGrunt, contentLead)).toBe(false);
  });

  it("is inert without a workspace chief — a plain chiefOfStaff opens nothing", () => {
    expect(canReach(salesLead, contentLead)).toBe(false);
    expect(canReach(bot({ section: "Sales", chiefOfStaff: true }), bot({ section: "Ops" }))).toBe(false);
  });

  it("filters neither hidden bots nor self — each gate still owns that", () => {
    // Four of the gates it replaces have no hidden check and two report a
    // different error for self; folding either in here would change what an
    // ordinary bot may do in the change whose point is that it changes nothing.
    const hidden = bot({ section: "Sales", hidden: true });
    expect(canReach(salesLead, hidden)).toBe(true);
    expect(canReach(salesGrunt, salesGrunt)).toBe(true);
  });

  it("requires the flag before the tier means anything", () => {
    expect(isWorkspaceChief(bot({ chiefScope: "workspace" }))).toBe(false);
    expect(canReach(bot({ section: "X", chiefScope: "workspace" }), salesLead)).toBe(false);
  });

  // The third tier, and the one this describe had no example of. Sean's case
  // is Bruce: an assistant who sits in his own group with nobody else and
  // reports straight to the Chief. Two clauses of the predicate exist only
  // for him and neither was covered — the chart's whole point is that he is
  // reachable by the Chief and by nobody else.
  describe("the individual assistant", () => {
    const bruce = bot({ section: "Market Fixture", individual: true });

    it("reaches the workspace chief, and is reached by her", () => {
      expect(canReach(ember, bruce)).toBe(true);
      expect(canReach(bruce, ember)).toBe(true);
    });

    it("is invisible to team leads and to specialists", () => {
      expect(canReach(bruce, salesLead)).toBe(false);
      expect(canReach(salesLead, bruce)).toBe(false);
      expect(canReach(bruce, salesGrunt)).toBe(false);
      expect(canReach(salesGrunt, bruce)).toBe(false);
    });

    it("does not reach another individual — alone means alone", () => {
      expect(canReach(bruce, bot({ section: "Research", individual: true }))).toBe(false);
    });

    // `individual` is a claim about having no team, so sharing a section with
    // somebody has to keep working — otherwise a lone bot in the unsectioned
    // bucket would silently lose contact with every other unsectioned bot.
    it("still reaches a bot that shares its section, because that rule is first", () => {
      expect(canReach(bruce, bot({ section: "Market Fixture" }))).toBe(true);
    });

    it("means nothing on a bot that also leads — the chart wins over the flag", () => {
      const both = bot({ section: "Sales", chiefOfStaff: true, individual: true });
      expect(isIndividualAssistant(both)).toBe(false);
      // ...so it is reachable as the LEAD it is, not as an individual.
      expect(canReach(ember, both)).toBe(true);
      expect(canReach(both, salesGrunt)).toBe(true);
    });

    it("is inert while nobody has been elected workspace chief", () => {
      // The same superset promise the rest of this describe rests on: adding
      // `individual` to a bot in a workspace with no Chief changes nothing.
      expect(canReach(bruce, salesLead)).toBe(false);
      expect(canReach(bot({ section: "Sales", chiefOfStaff: true }), bruce)).toBe(false);
    });
  });
});

// ── the Chief's second branch: individual assistants ──────────────────
// Bruce, a trading assistant, sits alone in "Market Fixture" with no leader
// above him and reports straight to the Chief. Before this he matched no
// clause of canReach at all: the Chief could not reach him and he could not
// reach the Chief. An orphan in the org chart.

describe("canReach — individual assistants", () => {
  const bot = (over: Record<string, unknown> = {}) =>
    ({ section: undefined, ...over }) as unknown as BotRecord;
  const ember = bot({ section: null, chiefOfStaff: true, chiefScope: "workspace" });
  const bruce = bot({ section: "Market Fixture", individual: true });
  const salesLead = bot({ section: "Sales", chiefOfStaff: true });
  const salesGrunt = bot({ section: "Sales" });

  it("connects the workspace Chief and an individual assistant, both ways", () => {
    expect(canReach(ember, bruce)).toBe(true);
    expect(canReach(bruce, ember)).toBe(true);
  });

  it("gives an individual assistant no leader and no other team", () => {
    expect(canReach(salesLead, bruce)).toBe(false);
    expect(canReach(bruce, salesLead)).toBe(false);
    expect(canReach(salesGrunt, bruce)).toBe(false);
    expect(canReach(bruce, salesGrunt)).toBe(false);
  });

  it("leaves a bot merely ALONE in a section unreachable — the flag is the role", () => {
    // The whole reason the role is explicit. Without the flag, adding a
    // second bot to Bruce's group would silently flip him between
    // "reports to the Chief" and "unreachable", with no visible cause.
    const alone = bot({ section: "Market Fixture" });
    expect(canReach(ember, alone)).toBe(false);
    expect(canReach(alone, ember)).toBe(false);
    expect(canReach(salesLead, alone)).toBe(false);
  });

  it("keeps an individual assistant unreachable from outside its own group", () => {
    const roommate = bot({ section: "Market Fixture" });
    expect(canReach(bruce, roommate)).toBe(true); // same section, unchanged
    expect(canReach(salesGrunt, roommate)).toBe(false);
    expect(canReach(salesLead, roommate)).toBe(false);
  });

  it("needs a SECTION chief to be an individual-assistant edge, not any chief", () => {
    // A team leader is not the Chief; the branch hangs off the workspace tier.
    expect(canReach(bot({ section: "Sales", chiefOfStaff: true }), bruce)).toBe(false);
  });

  it("resolves a record claiming both roles in favour of the team it leads", () => {
    const janus = bot({ section: "Ops", chiefOfStaff: true, individual: true });
    expect(isIndividualAssistant(janus)).toBe(false);
    // reached as a lead (clause 2), not as an individual — same answer here,
    // but the roster and the prompts render the two completely differently.
    expect(canReach(ember, janus)).toBe(true);
    expect(canReach(bot({ section: "Ops" }), janus)).toBe(true);
  });

  it("changes nothing at all while no workspace Chief exists", () => {
    // The claim the doc comment makes, as a test: with clauses 2-5 all
    // gated on isWorkspaceChief, an unelected workspace is the section rule.
    const chiefless = [
      bot({ section: "Sales", chiefOfStaff: true }),
      bot({ section: "Sales" }),
      bot({ section: "Market Fixture", individual: true }),
      bot({ section: "Content" }),
      bot({ section: null }),
    ];
    for (const from of chiefless) {
      for (const to of chiefless) {
        expect(canReach(from, to)).toBe(
          (from.section?.trim() || "") === (to.section?.trim() || ""),
        );
      }
    }
  });
});

describe("Store.setIndividual", () => {
  beforeEach(() => {
    removeTempDirSync(DATA_DIR);
  });

  it("marks a bot as working alone under the Chief, and persists it", () => {
    const store = new Store(selection);
    const bruce = store.createBot({ name: "Bruce", section: "Market Fixture" });
    const result = store.setIndividual(bruce.id, true);

    expect(result).toMatchObject({ ok: true });
    expect(store.bot(bruce.id)?.individual).toBe(true);
    expect(new Store(selection).bot(bruce.id)?.individual).toBe(true);
  });

  it("spells 'no' as an absent field, never as false", () => {
    const store = new Store(selection);
    const bruce = store.createBot({ name: "Bruce", section: "Market Fixture" });
    store.setIndividual(bruce.id, true);
    store.setIndividual(bruce.id, false);
    expect(store.bot(bruce.id)?.individual).toBeUndefined();
    expect(readFileSync(join(DATA_DIR, "bots.json"), "utf8")).not.toContain('"individual"');
  });

  it("refuses the role to a Chief instead of quietly stripping the team", () => {
    const store = new Store(selection);
    const rex = store.createBot({ name: "Rex", section: "Sales" });
    store.setChiefOfStaff(rex.id);

    expect(store.setIndividual(rex.id, false)).toMatchObject({ ok: true });
    expect(store.setIndividual(rex.id, true)).toEqual({ ok: false, reason: "chief-conflict" });
    expect(store.bot(rex.id)?.chiefOfStaff).toBe(true);
    expect(store.bot(rex.id)?.individual).toBeUndefined();
  });

  it("refuses the role to the workspace Chief too", () => {
    const store = new Store(selection);
    const ember = store.createBot({ name: "Ember" });
    store.setChiefOfStaff(ember.id, undefined, "workspace");
    expect(store.setIndividual(ember.id, true)).toEqual({ ok: false, reason: "chief-conflict" });
  });

  it("reports an unknown bot rather than throwing", () => {
    const store = new Store(selection);
    expect(store.setIndividual("nope", true)).toEqual({ ok: false, reason: "unavailable" });
  });

  it("clears the mark the other way round — electing a Chief resolves it", () => {
    // Opposite direction from the refusal above, and deliberately so: the
    // human just asked for the larger role, and the result is visible.
    const store = new Store(selection);
    const bruce = store.createBot({ name: "Bruce", section: "Market Fixture" });
    store.setIndividual(bruce.id, true);
    store.setChiefOfStaff(bruce.id);
    expect(store.bot(bruce.id)).toMatchObject({ chiefOfStaff: true });
    expect(store.bot(bruce.id)?.individual).toBeUndefined();
  });

  it("drops a both-roles record and an explicit false at load", () => {
    const store = new Store(selection);
    const rex = store.createBot({ name: "Rex", section: "Sales" });
    const bruce = store.createBot({ name: "Bruce", section: "Market Fixture" });
    store.setChiefOfStaff(rex.id);
    store.setIndividual(bruce.id, true);

    const raw = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"));
    for (const bot of raw.bots ?? raw) {
      if (bot.id === rex.id) bot.individual = true; // a leader that also works alone
      if (bot.id === bruce.id) bot.individual = true;
    }
    (raw.bots ?? raw).push(undefined);
    (raw.bots ?? raw).pop();
    writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify(raw));
    expect(readFileSync(join(DATA_DIR, "bots.json"), "utf8")).toContain('"individual":true');

    const reloaded = new Store(selection);
    expect(reloaded.bot(rex.id)?.individual).toBeUndefined();
    expect(reloaded.bot(rex.id)?.chiefOfStaff).toBe(true);
    expect(reloaded.bot(bruce.id)?.individual).toBe(true);
  });
});

describe("Store.setChiefOfStaff scope", () => {
  beforeEach(() => {
    removeTempDirSync(DATA_DIR);
  });

  const team = (store: Store) => {
    const ember = store.createBot({ name: "Ember" });
    const rex = store.createBot({ name: "Rex", section: "Sales" });
    const nia = store.createBot({ name: "Nia", section: "Content" });
    store.setChiefOfStaff(rex.id);
    store.setChiefOfStaff(nia.id);
    return { ember, rex, nia };
  };

  // The case a real workspace hits first, because it is the DEFAULT one: a
  // workspace where nobody ever created a section. Every bot's sectionKey is
  // "", so the Chief of Staff and every teammate share one section, and
  // electing any teammate as that section's lead used to walk the same-section
  // loop straight over the Chief and clear both its flag and its tier. Sean
  // pressed "Team leader" on one bot and the workspace lost its Chief of
  // Staff — irrecoverably from that control, because the sidebar's "Make
  // Chief of Staff" re-elects with no scope, which restores the flag as a
  // SECTION lead and never the workspace tier.
  it("leaves the workspace Chief in place when a teammate leads the Chief's own section", () => {
    const store = new Store(selection);
    const sable = store.createBot({ name: "Sable" });
    const bruce = store.createBot({ name: "Bruce" });
    store.setChiefOfStaff(sable.id, undefined, "workspace");

    store.setChiefOfStaff(bruce.id, undefined, "section");

    expect(store.bot(sable.id)).toMatchObject({ chiefOfStaff: true, chiefScope: "workspace" });
    expect(store.bot(bruce.id)).toMatchObject({ chiefOfStaff: true });
    expect(store.bot(bruce.id)?.chiefScope).toBeUndefined();

    const reloaded = new Store(selection);
    expect(reloaded.bot(sable.id)).toMatchObject({ chiefOfStaff: true, chiefScope: "workspace" });
  });

  // Same section, but this time the workspace tier really is being handed
  // over. The old holder must land as lead of its own section — which is what
  // the control's own copy promises the user — not as a plain member.
  it("hands the workspace tier over inside one section without firing the old Chief", () => {
    const store = new Store(selection);
    const sable = store.createBot({ name: "Sable" });
    const bruce = store.createBot({ name: "Bruce" });
    store.setChiefOfStaff(sable.id, undefined, "workspace");

    store.setChiefOfStaff(bruce.id, undefined, "workspace");

    expect(store.bot(bruce.id)).toMatchObject({ chiefOfStaff: true, chiefScope: "workspace" });
    expect(store.bot(sable.id)).toMatchObject({ chiefOfStaff: true });
    expect(store.bot(sable.id)?.chiefScope).toBeUndefined();
  });

  it("promotes one workspace chief and leaves the section leads leading", () => {
    const store = new Store(selection);
    const { ember, rex, nia } = team(store);
    store.setChiefOfStaff(ember.id, undefined, "workspace");

    expect(store.bot(ember.id)).toMatchObject({ chiefOfStaff: true, chiefScope: "workspace" });
    expect(store.bot(rex.id)).toMatchObject({ chiefOfStaff: true });
    expect(store.bot(rex.id)?.chiefScope).toBeUndefined();
    expect(store.bot(nia.id)?.chiefScope).toBeUndefined();
  });

  it("hands the workspace tier over instead of stripping the old holder's role", () => {
    const store = new Store(selection);
    const { ember, rex } = team(store);
    store.setChiefOfStaff(ember.id, undefined, "workspace");
    store.setChiefOfStaff(rex.id, undefined, "workspace");

    expect(store.bot(rex.id)).toMatchObject({ chiefOfStaff: true, chiefScope: "workspace" });
    // demoted to lead of her own section, not fired
    expect(store.bot(ember.id)).toMatchObject({ chiefOfStaff: true });
    expect(store.bot(ember.id)?.chiefScope).toBeUndefined();
  });

  it("leaves the tier alone when scope is omitted, so a re-election cannot demote", () => {
    const store = new Store(selection);
    const { ember } = team(store);
    store.setChiefOfStaff(ember.id, undefined, "workspace");
    store.setChiefOfStaff(ember.id);
    expect(store.bot(ember.id)?.chiefScope).toBe("workspace");
  });

  it('demotes to section lead on an explicit "section" scope', () => {
    const store = new Store(selection);
    const { ember } = team(store);
    store.setChiefOfStaff(ember.id, undefined, "workspace");
    store.setChiefOfStaff(ember.id, undefined, "section");
    expect(store.bot(ember.id)).toMatchObject({ chiefOfStaff: true });
    expect(store.bot(ember.id)?.chiefScope).toBeUndefined();
  });

  it("drops the tier when the bot loses the role entirely", () => {
    const store = new Store(selection);
    const { ember } = team(store);
    store.setChiefOfStaff(ember.id, undefined, "workspace");
    store.setChiefOfStaff(null, ember.section ?? null);
    expect(store.bot(ember.id)?.chiefOfStaff).toBeFalsy();
    expect(store.bot(ember.id)?.chiefScope).toBeUndefined();
  });

  it("de-dupes a second workspace chief at load and drops a tier with no role", () => {
    const store = new Store(selection);
    const { ember, rex, nia } = team(store);
    store.setChiefOfStaff(ember.id, undefined, "workspace");
    // hand-edited / merged bots.json: two tiers, and one on a non-chief
    const raw = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"));
    for (const bot of raw.bots ?? raw) {
      if (bot.id === rex.id) bot.chiefScope = "workspace";
      if (bot.id === nia.id) { bot.chiefScope = "workspace"; bot.chiefOfStaff = false; }
    }
    writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify(raw));

    // the tamper really is on disk before the reload
    expect(JSON.stringify(JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"))))
      .toContain(`"id":"${rex.id}"`);
    expect((JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8")) as BotRecord[])
      .filter((bot) => bot.chiefScope === "workspace")).toHaveLength(3);

    const reloaded = new Store(selection);
    const kept = reloaded.bots.filter((bot) => bot.chiefScope === "workspace");
    expect(kept).toHaveLength(1);
    // "keep the first" — bots are persisted newest-first, so Rex leads the list
    expect(kept[0]!.id).toBe(rex.id);
    expect(reloaded.bot(ember.id)?.chiefScope).toBeUndefined();
    expect(reloaded.bot(nia.id)?.chiefScope).toBeUndefined(); // a tier with no role
    expect(reloaded.bot(nia.id)?.chiefOfStaff).toBeFalsy();
  });
});

describe("Store.setChiefOfStaff workspace handover", () => {
  beforeEach(() => {
    removeTempDirSync(DATA_DIR);
  });

  it("keeps the former Chief as its team's leader when its engine can lead", () => {
    const store = new Store(selection);
    const sable = store.createBot({ name: "Sable" });
    const rex = store.createBot({ name: "Rex", section: "Sales" });
    store.setChiefOfStaff(sable.id, undefined, "workspace");
    store.setChiefOfStaff(rex.id, undefined, "workspace", () => true);
    expect(store.workspaceChief()?.id).toBe(rex.id);
    expect(store.bot(sable.id)?.chiefOfStaff).toBe(true);
    expect(store.bot(sable.id)?.chiefScope).toBeUndefined();
  });

  it("makes the former Chief a member when its engine cannot lead", () => {
    const store = new Store(selection);
    const sable = store.createBot({ name: "Sable" });
    const rex = store.createBot({ name: "Rex", section: "Sales" });
    store.setChiefOfStaff(sable.id, undefined, "workspace");
    store.setChiefOfStaff(rex.id, undefined, "workspace", (bot) => bot.id !== sable.id);
    expect(store.workspaceChief()?.id).toBe(rex.id);
    expect(store.bot(sable.id)?.chiefOfStaff).toBeFalsy();
    expect(store.bot(sable.id)?.chiefScope).toBeUndefined();
  });
});

describe("Store.workspaceChief", () => {
  beforeEach(() => {
    removeTempDirSync(DATA_DIR);
  });

  it("is null in a workspace that has never elected one", () => {
    const store = new Store(selection);
    store.createBot({ name: "Ember" });
    store.createBot({ name: "Rex", section: "Sales" });
    expect(store.workspaceChief()).toBeNull();
  });

  it("finds the workspace Chief and ignores every team lead", () => {
    // The whole reason this query exists: `chiefOfStaff` alone is true for
    // both roles, so a caller filtering on the flag would find a team lead
    // and refuse a legitimate election.
    const store = new Store(selection);
    const sable = store.createBot({ name: "Sable" });
    const bruce = store.createBot({ name: "Bruce", section: "Markets" });
    store.setChiefOfStaff(bruce.id);
    expect(store.workspaceChief()).toBeNull();

    store.setChiefOfStaff(sable.id, undefined, "workspace");
    expect(store.workspaceChief()?.id).toBe(sable.id);
  });

  it("does not count an archived Chief as holding the chair", () => {
    // An archived bot is not in the sidebar and cannot be stood down from
    // there, so treating it as the incumbent would lock the role forever.
    const store = new Store(selection);
    const sable = store.createBot({ name: "Sable" });
    store.setChiefOfStaff(sable.id, undefined, "workspace");
    store.patchBot(sable.id, { hidden: true });
    expect(store.workspaceChief()).toBeNull();
  });

  it("survives a reload, because the refusal has to outlive the process", () => {
    const store = new Store(selection);
    const sable = store.createBot({ name: "Sable" });
    store.setChiefOfStaff(sable.id, undefined, "workspace");
    expect(new Store(selection).workspaceChief()?.id).toBe(sable.id);
  });
});

describe("a team's first lead", () => {
  beforeEach(() => {
    removeTempDirSync(DATA_DIR);
  });

  it("is elected at SECTION scope, never at the workspace tier", () => {
    // What `create_bot` now does for the workspace Chief. The scope argument
    // is the only thing keeping this from minting a second Chief of Staff —
    // which is single-holder and refused even to a human.
    const store = new Store(selection);
    const sable = store.createBot({ name: "Sable" });
    store.setChiefOfStaff(sable.id, undefined, "workspace");

    const kessler = store.createBot({ name: "Kessler", section: "Operations" });
    store.setChiefOfStaff(kessler.id, undefined, "section");

    const lead = store.bot(kessler.id)!;
    expect(lead.chiefOfStaff).toBe(true);
    expect(lead.chiefScope).toBeUndefined();
    // And the Chief is untouched by it.
    expect(store.workspaceChief()?.id).toBe(sable.id);
  });

  it("leaves other teams' leads alone", () => {
    const store = new Store(selection);
    const bruce = store.createBot({ name: "Bruce", section: "Markets" });
    store.setChiefOfStaff(bruce.id, undefined, "section");
    const kessler = store.createBot({ name: "Kessler", section: "Operations" });
    store.setChiefOfStaff(kessler.id, undefined, "section");

    expect(store.bot(bruce.id)!.chiefOfStaff).toBe(true);
    expect(store.bot(kessler.id)!.chiefOfStaff).toBe(true);
  });
});

// Crash recovery for room goals. The orchestrator that drives a goal lives
// only in memory, so a durable "working" card is a lie the moment the
// process dies. reconcileInterruptedGroupGoals is what makes the transcript
// honest again before any client reads it.
describe("Store.reconcileInterruptedGroupGoals", () => {
  beforeEach(() => {
    removeTempDirSync(DATA_DIR);
  });

  const seedWorkingGoal = (store: Store, threadId: string, runId: string) =>
    store.appendMessage(threadId, {
      role: "bot",
      kind: "goal.run",
      text: "Goal in progress: coordinating.",
      goalRun: {
        runId,
        goal: "Ship the release notes",
        status: "working",
        coordinatorBotId: "lead-1",
        coordinatorName: "Lead",
        turnCount: 2,
        maxTurns: 13,
        startedAt: 1,
      },
    });

  it("marks a 1:1 turn that a restart interrupted, and never twice", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "how do I export this?" });
    const before = store.messagesFor(bot.threadId).length;

    expect(store.reconcileInterruptedDirectTurns(TURN_INTERRUPTED_NOTE)).toBe(1);

    const messages = store.messagesFor(bot.threadId);
    expect(messages.at(-1)).toMatchObject({
      role: "bot",
      kind: "activity",
      tool: { name: TURN_INTERRUPTED_NOTE, ok: false },
    });
    // The marker is the new branch head, so a second boot finds nothing.
    expect(store.reconcileInterruptedDirectTurns(TURN_INTERRUPTED_NOTE)).toBe(0);
    expect(store.messagesFor(bot.threadId)).toHaveLength(before + 1);
  });

  it("leaves a thread alone when the bot did answer", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hello" });
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "hello back" });
    const before = store.messagesFor(bot.threadId).length;

    expect(store.reconcileInterruptedDirectTurns(TURN_INTERRUPTED_NOTE)).toBe(0);
    expect(store.messagesFor(bot.threadId)).toHaveLength(before);
  });

  it("fails an orphaned working goal card that no scheduler run explains", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const room = store.createGroup("Launch team", [bot.id]);
    const card = seedWorkingGoal(store, room.threadId, "orphan-run");

    expect(store.reconcileInterruptedGroupGoals(undefined, "Murage restarted before this goal finished.", 99)).toBe(1);

    const patched = store.messagesFor(room.threadId).find((message) => message.id === card.id);
    expect(patched).toMatchObject({
      text: "Goal failed: Murage restarted before this goal finished.",
      goalRun: {
        status: "failed",
        detail: "Murage restarted before this goal finished.",
        turnCount: 2,
        finishedAt: 99,
      },
    });
  });

  it("prefers the scheduler's terminal truth over the fallback failure", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const room = store.createGroup("Launch team", [bot.id]);
    const card = seedWorkingGoal(store, room.threadId, "scheduled-run");

    const recovered = store.reconcileInterruptedGroupGoals((runId, threadId) =>
      runId === "scheduled-run" && threadId === room.threadId
        ? { status: "completed", detail: "The scheduled report shipped.", finishedAt: 6 }
        : null,
    );

    expect(recovered).toBe(1);
    expect(store.messagesFor(room.threadId).find((message) => message.id === card.id)).toMatchObject({
      text: "Goal completed: The scheduled report shipped.",
      goalRun: { status: "completed", detail: "The scheduled report shipped.", finishedAt: 6 },
    });
  });

  it("leaves already-settled cards and threads no room owns alone", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const room = store.createGroup("Launch team", [bot.id]);
    const settled = store.appendMessage(room.threadId, {
      role: "bot",
      kind: "goal.run",
      text: "Goal completed: done already.",
      goalRun: {
        runId: "settled-run",
        goal: "Already done",
        status: "completed",
        coordinatorBotId: "lead-1",
        coordinatorName: "Lead",
        turnCount: 3,
        maxTurns: 13,
        startedAt: 1,
        finishedAt: 2,
      },
    });
    // a direct bot thread is not a room thread: its card must not be touched
    const stray = seedWorkingGoal(store, bot.threadId, "stray-run");

    expect(store.reconcileInterruptedGroupGoals()).toBe(0);
    expect(store.messagesFor(room.threadId).find((message) => message.id === settled.id)?.goalRun?.status)
      .toBe("completed");
    expect(store.messagesFor(bot.threadId).find((message) => message.id === stray.id)?.goalRun?.status)
      .toBe("working");
  });
});

// Bounded history pages (U09; adapted from OpenMausBot PRs #1100 and #1133).
// The oracle is the pre-existing whole-history slicing over a separately,
// fully loaded Store; every bounded result must be indistinguishable from it.
describe("Store bounded message pages", () => {
  type Page = { messages: Message[]; hasMore: boolean };
  const oraclePage = (all: Message[], limit: number, before?: string | null): Page => {
    const end = before ? all.findIndex((message) => message.id === before) : -1;
    const stop = end === -1 ? all.length : end;
    const start = Math.max(0, stop - limit);
    return { messages: all.slice(start, stop), hasMore: start > 0 };
  };
  const oracleWindow = (all: Message[], id: string, limit: number): Page | null => {
    const index = all.findIndex((message) => message.id === id);
    if (index < 0) return null;
    const before = Math.floor((limit - 1) / 2);
    const start = Math.max(0, Math.min(index - before, all.length - limit));
    const stop = Math.min(all.length, start + limit);
    return { messages: all.slice(start, stop), hasMore: start > 0 };
  };
  let rows = 0;
  const countRows = async <T>(run: () => T): Promise<T> => {
    const sqlite = await import("node:sqlite");
    const statement = sqlite.StatementSync.prototype as unknown as {
      all: (...args: unknown[]) => unknown[];
      get: (...args: unknown[]) => unknown;
    };
    const { all, get } = statement;
    statement.all = function (this: unknown, ...args: unknown[]) {
      const result = all.apply(this, args);
      rows += result.length;
      return result;
    };
    statement.get = function (this: unknown, ...args: unknown[]) {
      const result = get.apply(this, args);
      if (result !== undefined) rows += 1;
      return result;
    };
    rows = 0;
    try { return run(); } finally {
      statement.all = all;
      statement.get = get;
    }
  };
  const legacyRow = (threadId: string, index: number, extra: Partial<Message> = {}): Message => ({
    id: `${threadId}-legacy-${index}`,
    at: 1_000_000 - index * 7, // deliberately out of order: stored order wins
    role: index % 2 ? "bot" : "user",
    kind: "text",
    text: `legacy ${index}`,
    ...extra,
  });
  /** Mixed history: Store appends (with parentId), a fork, raw legacy rows
   * with no parentId, a screen with pixels, and a diagnostic to sanitize. */
  const seed = (threadId: string, size: number) => {
    const store = new Store(selection);
    for (let i = 0; i < size; i++) {
      if (i % 11 === 3) mdb.insertMessage(threadId, legacyRow(threadId, i));
      else if (i % 17 === 5) {
        // the stored-row check (U4 S3) drops this diagnostic on every write, so it is planted in the raw column, as an older build left it
        const planted = legacyRow(threadId, i, { role: "user", kind: "activity", text: undefined, tool: { name: "probe" } });
        mdb.insertMessage(threadId, planted);
        database().prepare("UPDATE messages SET json=json_set(json,'$.tool.diagnostic',json(?)) WHERE thread_id=? AND id=?")
          .run(JSON.stringify({ turnId: "foreign", summary: "must be sanitized" }), threadId, planted.id);
      } else if (i % 13 === 7) store.appendMessage(threadId, { role: "bot", kind: "screen", png: `png-${i}`, mime: "image/png" });
      else if (i % 19 === 9) {
        const source = store.messagesFor(threadId).findLast((message) => message.role === "user" && message.kind === "text");
        if (source) store.branchMessage(threadId, source.id, `fork ${i}`);
        else store.appendMessage(threadId, { role: "user", kind: "text", text: `message ${i}` });
      } else store.appendMessage(threadId, { role: i % 2 ? "bot" : "user", kind: "text", text: `message ${i}` });
      // Legacy rows inserted behind Store's back require a reload to be seen.
      if (i % 11 === 3 || i % 17 === 5) (store as unknown as { threads: Map<string, unknown> }).threads.delete(threadId);
    }
  };
  const full = (threadId: string) => {
    const oracle = new Store(selection);
    return { all: oracle.messagesFor(threadId), leaf: oracle.activeLeaf(threadId) };
  };

  beforeEach(() => {
    mdb.closeMessageDb();
    removeTempDirSync(DATA_DIR);
    mkdirSync(DATA_DIR, { recursive: true });
  });

  it("matches whole-history newest pages, cursors and windows for every size and limit, cached or not", () => {
    for (const size of [1, 49, 50, 51, 237]) {
      const threadId = `t-${size}`;
      seed(threadId, size);
      const { all, leaf } = full(threadId);
      expect(all.length).toBe(size);
      expect(all.some((message) => message.tool?.diagnostic)).toBe(false);
      // The raw rows really carry a diagnostic and legacy rows, so both transforms are exercised (read from the column itself: every
      // decoder now passes the stored-row check).
      const raw = (database().prepare("SELECT json FROM messages WHERE thread_id=?").all(threadId) as Array<{ json: string }>).map((row) => JSON.parse(row.json) as Message);
      expect(raw.some((message) => message.tool?.diagnostic)).toBe(size > 5);
      expect(raw.some((message) => message.parentId === undefined)).toBe(size > 3);
      for (const limit of [0, 1, 50, 200]) {
        for (const cached of [false, true]) {
          const fresh = () => {
            const store = new Store(selection);
            if (cached) store.messagesFor(threadId);
            return store;
          };
          const newest = fresh().messagePage(threadId, limit);
          expect(newest).toEqual({ ...oraclePage(all, limit), activeLeafId: leaf });
          // Walk older pages by cursor to the top: no duplicates or omissions.
          if (limit > 0) {
            let page = newest!;
            const walked = [...page.messages];
            while (page.hasMore) {
              const next = fresh().messagePage(threadId, limit, page.messages[0].id);
              expect(next).toEqual({ ...oraclePage(all, limit, page.messages[0].id), activeLeafId: leaf });
              walked.unshift(...next!.messages);
              page = next!;
            }
            expect(walked).toEqual(all);
          }
          for (const index of [0, Math.floor(size / 2), size - 1]) {
            expect(fresh().messagePage(threadId, limit, all[index].id)).toEqual({ ...oraclePage(all, limit, all[index].id), activeLeafId: leaf });
            expect(fresh().messageWindow(threadId, all[index].id, limit)).toEqual(oracleWindow(all, all[index].id, limit));
          }
        }
      }
    }
  });

  it("keeps ids thread-scoped and treats unknown cursors as absent data, not the newest page", () => {
    seed("t-a", 60);
    seed("t-b", 5);
    const foreign = full("t-b").all[2].id;
    const { all, leaf } = full("t-a");
    for (const cached of [false, true]) {
      const store = new Store(selection);
      if (cached) store.messagesFor("t-a");
      expect(store.messagePage("t-a", 10, foreign)).toBeNull();
      expect(store.messagePage("t-a", 10, "missing")).toBeNull();
      expect(store.messageWindow("t-a", foreign, 10)).toBeNull();
      expect(store.messageWindow("t-a", "missing", 10)).toBeNull();
      expect(store.messagePage("t-a", 10, "")).toEqual({ ...oraclePage(all, 10), activeLeafId: leaf });
      expect(store.messagePage("t-a", 10, null)).toEqual({ ...oraclePage(all, 10), activeLeafId: leaf });
    }
  });

  it("chains a bounded page's legacy first row to its predecessor outside the page", () => {
    for (let i = 0; i < 30; i++) mdb.insertMessage("legacy", legacyRow("legacy", i));
    const { all } = full("legacy");
    expect(all[20].parentId).toBe(all[19].id);
    const page = new Store(selection).messagePage("legacy", 10);
    expect(page!.messages[0].parentId).toBe(all[19].id);
    expect(page!.messages).toEqual(all.slice(20));
    const window = new Store(selection).messageWindow("legacy", all[15].id, 5);
    expect(window!.messages[0]).toEqual(all[13]);
    expect(new Store(selection).messagePage("legacy", 5, all[5].id)!.messages[0].parentId).toBeNull();
  });

  it("imports a legacy-only thread through the full path and pages it like a full load", () => {
    // (1.0.2 S6: a legacy file is imported in time order, so a line's position in the thread agrees with its lsn, DESIGN-WRITETIME 4 and
    // WRITETIME-API "Imports re-sequence": the rows here are in time order as a file the app appended to always is)
    const legacy = Array.from({ length: 8 }, (_, i) => legacyRow("file", i, { at: 1_000_000 + i * 7 }));
    writeFileSync(join(DATA_DIR, "messages-file.json"), JSON.stringify(legacy));
    const page = new Store(selection).messagePage("file", 3);
    expect(page!.messages.map((message) => message.text)).toEqual(["legacy 5", "legacy 6", "legacy 7"]);
    expect(page!.hasMore).toBe(true);
    expect(existsSync(join(DATA_DIR, "messages-file.json"))).toBe(false);
    expect(new Store(selection).messageWindow("file", "file-legacy-0", 3)).toEqual(oracleWindow(full("file").all, "file-legacy-0", 3));
    const empty = new Store(selection);
    expect(empty.messagePage("nothing", 5)).toEqual({ messages: [], hasMore: false, activeLeafId: null });
    expect(empty.messagePage("nothing", 5, "x")).toBeNull();
    expect(empty.messageWindow("nothing", "x", 5)).toBeNull();
  });

  // Upstream #1527: the desktop hydrates by page, and renders the approval
  // strip and the visible branch from what it holds.
  it("spans a newest page back to the oldest open request card and the branch head, cached or not", () => {
    const store = new Store(selection);
    const card = (requestId: string, extra: Record<string, unknown> = {}) =>
      ({ role: "bot", kind: "options", card: { title: "Allow?", subtitle: "", options: ["Allow", "Deny"], requestId, tool: "Bash", ...extra } }) as never;
    const ids: string[] = [];
    for (let i = 0; i < 50; i++) {
      const message = i === 10 ? card("answered", { answered: "Allow" })
        : i === 20 ? card("dismissed", { dismissed: true })
          : i === 30 ? card("open")
            : ({ role: "user", kind: "text", text: `m ${i}` } as never);
      ids.push(appendFixtureMessage(store, "span", message)!.id);
    }
    const fresh = (cached: boolean) => {
      const reader = new Store(selection);
      if (cached) reader.messagesFor("span");
      return reader;
    };
    for (const cached of [false, true]) {
      expect(fresh(cached).newestPageSpan("span"), `cached=${cached}`).toBe(20);
      expect(fresh(cached).newestPageSpan("nothing")).toBe(0);
    }
    // a rewound branch head older than the open card reaches further back
    mdb.setActiveLeaf("span", ids[5]!);
    for (const cached of [false, true]) expect(fresh(cached).newestPageSpan("span"), `cached=${cached}`).toBe(45);
  });

  it("reads only the page from SQLite and never caches a partial page as the thread", async () => {
    seed("big", 237);
    const { all } = full("big");
    const read = vi.spyOn(mdb, "readThread");
    try {
      const store = new Store(selection);
      read.mockClear();
      await countRows(() => store.messagePage("big", 50));
      expect(rows).toBeLessThanOrEqual(2 * 50 + 4);
      await countRows(() => store.messagePage("big", 50, all[120].id));
      expect(rows).toBeLessThanOrEqual(2 * 50 + 4);
      await countRows(() => store.messageWindow("big", all[120].id, 50));
      expect(rows).toBeLessThanOrEqual(2 * 50 + 4);
      await countRows(() => store.messagePage("big", 0));
      expect(rows).toBeLessThanOrEqual(4);
      expect(read).not.toHaveBeenCalled();
      // After partial reads the first full read still sees every message.
      expect(store.messagesFor("big")).toEqual(all);
      expect(read).toHaveBeenCalledTimes(1);

      // A zero-limit page is never cached as an empty thread (#1133).
      const zero = new Store(selection);
      expect(zero.messagePage("big", 0)).toMatchObject({ messages: [], hasMore: true });
      expect(zero.messagesFor("big")).toHaveLength(237);

      // A newest page that is the whole thread is cached as a full load.
      seed("short", 12);
      const shortOracle = full("short").all;
      const complete = new Store(selection);
      expect(complete.messagePage("short", 50)!.hasMore).toBe(false);
      read.mockClear();
      expect(complete.messagesFor("short")).toEqual(shortOracle);
      expect(read).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });

  it("keeps later mutations and restarts complete after bounded reads", () => {
    seed("live", 120);
    const store = new Store(selection);
    const before = full("live").all;
    store.messagePage("live", 10);
    store.messageWindow("live", before[40].id, 10);
    const appended = store.appendMessage("live", { role: "user", kind: "text", text: "after paging" });
    const patched = store.patchMessage("live", before[3].id, { text: "patched old" });
    const fork = store.branchMessage("live", appended.id, "forked after paging");
    const after = store.messagesFor("live");
    expect(after).toHaveLength(122);
    expect(after.slice(0, 3)).toEqual(before.slice(0, 3));
    expect(after[3]).toEqual(patched);
    expect(after.at(-1)).toEqual(fork);
    const restarted = new Store(selection);
    expect(restarted.messagePage("live", 2)).toEqual({ messages: after.slice(-2), hasMore: true, activeLeafId: fork!.id });
    expect(restarted.messagesFor("live")).toEqual(after);
    expect(new Store(selection).messagePage("live", 5, before[3].id)!.messages).toEqual(after.slice(0, 3));
    // Screen pixels survive bounded reads for later slimming and image hydration.
    const screen = after.find((message) => message.kind === "screen" && message.png);
    if (screen) expect(new Store(selection).messageWindow("live", screen.id, 1)!.messages[0].png).toBe(screen.png);
  });

  it("returns nothing for a deleted thread after bounded reads", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    for (let i = 0; i < 20; i++) store.appendMessage(bot.threadId, { role: "user", kind: "text", text: `m${i}` });
    const oldThread = bot.threadId;
    expect(new Store(selection).messagePage(oldThread, 5)!.messages).toHaveLength(5);
    store.deleteBot(bot.id);
    const after = new Store(selection);
    expect(after.messagePage(oldThread, 5)).toEqual({ messages: [], hasMore: false, activeLeafId: null });
    expect(after.messageWindow(oldThread, "anything", 5)).toBeNull();
  });
});

describe("boot reconcile of an abandoned browser check (1.0.2)", () => {
  it("settles a checking note that is the conversation leaf into the restart marker, once", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "open the site" });
    const note = store.appendMessage(bot.threadId, { role: "bot", kind: "activity", tool: { name: browserUnavailableActivityName(BROWSER_CHECKING_REASON), ok: true } });
    expect(store.reconcileAbandonedBrowserChecks(TURN_INTERRUPTED_NOTE)).toBe(1);
    const row = store.messagesFor(bot.threadId).find(m => m.id === note.id);
    expect(row?.tool).toMatchObject({ name: TURN_INTERRUPTED_NOTE, ok: false });
    expect(store.reconcileAbandonedBrowserChecks(TURN_INTERRUPTED_NOTE)).toBe(0);
    // the direct-turn pass finds the thread already explained
    expect(store.reconcileInterruptedDirectTurns(TURN_INTERRUPTED_NOTE)).toBe(0);
  });

  it("settles a checking note that is not the leaf to the try-again wording", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "open the site" });
    const note = store.appendMessage(bot.threadId, { role: "bot", kind: "activity", tool: { name: browserUnavailableActivityName(BROWSER_CHECKING_REASON), ok: true } });
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "done" });
    expect(store.reconcileAbandonedBrowserChecks(TURN_INTERRUPTED_NOTE)).toBe(1);
    expect(store.messagesFor(bot.threadId).find(m => m.id === note.id)?.tool?.name).toBe(browserUnavailableActivityName(BROWSER_CHECK_FAILED_REASON));
  });

  it("reads only the pending notes: 100k historical activity rows and none pending touch no history and load no transcript", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
    // bulk history written straight into the table, as an old installation would hold it
    const db = database();
    const insert = db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES (?,?,?,?,?,?,?)");
    db.exec("BEGIN");
    for (let i = 0; i < 100_000; i++) {
      const m = { id: `h${i}`, at: i, role: "bot", kind: "activity", tool: { name: `Read file ${i % 50}`, ok: true } };
      insert.run("history-thread", m.id, m.at, m.role, m.kind, null, JSON.stringify(m));
    }
    db.exec("COMMIT");
    const plan = mdb.pendingBrowserCheckPlan().join(" | ");
    // the only scan is of the table of pending notes itself, which holds pending notes only; each is then found by its primary key
    expect(plan).toMatch(/SCAN p/);
    expect(plan).toMatch(/SEARCH m USING (COVERING )?INDEX sqlite_autoindex_messages_1 \(thread_id=\? AND id=\?\)|SEARCH m USING PRIMARY KEY/);
    expect(plan).not.toMatch(/SCAN m|SCAN messages/);
    const fresh = new Store(selection);
    expect(mdb.pendingBrowserCheckRows()).toEqual([]);
    expect(fresh.reconcileAbandonedBrowserChecks(TURN_INTERRUPTED_NOTE)).toBe(0);
    expect((fresh as unknown as { threads: Map<string, unknown> }).threads.size).toBe(0);
  });

  it("patches a pending note from a cold store without loading its transcript, then leaves the index", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "go" });
    const note = store.appendMessage(bot.threadId, { role: "bot", kind: "activity", tool: { name: browserUnavailableActivityName(BROWSER_CHECKING_REASON), ok: true } });
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "done" });
    const cold = new Store(selection);
    expect(cold.reconcileAbandonedBrowserChecks(TURN_INTERRUPTED_NOTE)).toBe(1);
    expect((cold as unknown as { threads: Map<string, unknown> }).threads.size).toBe(0);
    expect(mdb.pendingBrowserCheckRows()).toEqual([]);
    expect(cold.messagesFor(bot.threadId).find(m => m.id === note.id)?.tool?.name).toBe(browserUnavailableActivityName(BROWSER_CHECK_FAILED_REASON));
  });

  it("fills the pending-note table in the background, once, and boot recovery without it scans no history", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "go" });
    store.appendMessage(bot.threadId, { role: "bot", kind: "activity", tool: { name: browserUnavailableActivityName(BROWSER_CHECKING_REASON), ok: true } });
    // an installation whose table was never filled (or whose fill did not finish)
    database().exec("DELETE FROM browser_check_pending; DELETE FROM transcript_index_state WHERE name='browser_check'");
    expect(mdb.pendingBrowserCheckRows()).toBeNull();
    const cold = new Store(selection);
    // not filled: recovery waits (no history scan, nothing settled) rather than falling back
    expect(cold.reconcileAbandonedBrowserChecks(TURN_INTERRUPTED_NOTE)).toBe(0);
    closeDatabase();
    database();
    // the open itself does not read the history for it: the background walker does, after the port is open
    expect(mdb.pendingBrowserCheckRows()).toBeNull();
    finishBackgroundUpgradeWorkNow();
    expect(mdb.pendingBrowserCheckRows()).toHaveLength(1);
    expect(existsSync(join(DATA_DIR, "memory-upgrade-status.json"))).toBe(false);
    expect(new Store(selection).reconcileAbandonedBrowserChecks(TURN_INTERRUPTED_NOTE)).toBe(1);
  });
});

it("C2 Stop commits the partial preview and generation together, and empty Stop does not bump", () => {
  const store = new Store(selection), bot = store.createBot({}, { seedMessages: false });
  store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "stored partial", turnId: "stop-preview" });
  const before = readChatsGen(database());
  store.markTerminalAssistantMessage(bot.threadId, "stop-preview", "cancelled");
  expect(readChatsGen(database())).toEqual({ ...before, rev: before.rev + 1 });
  expect(readThreadSummary(database(), bot.threadId)?.snippet).toBe("stored partial");
  store.markTerminalAssistantMessage(bot.threadId, "empty-stop", "cancelled");
  expect(readChatsGen(database()).rev).toBe(before.rev + 1);
});

import { transaction } from "./database.ts";
import { forgottenMessages } from "./memory/memory-revocation.ts";
it.each(["forget-first", "stop-first"])("T-CONCURRENT: %s commits each changed preview with its generation", order => {
  const store = new Store(selection), x = store.createBot({}, { seedMessages:false }), y = store.createBot({}, { seedMessages:false });
  store.appendMessage(x.threadId,{role:"bot",kind:"text",text:"stored partial",turnId:"partial"});
  store.appendMessage(y.threadId,{role:"user",kind:"text",text:"kept"});
  const forgotten=store.appendMessage(y.threadId,{role:"user",kind:"text",text:"forgotten line"});
  const initial=readChatsGen(database());
  const forget=()=>transaction(db=>{ mdb.updateMessage(y.threadId,{...forgotten,withheldFromBots:"forgotten"}); forgottenMessages(db,[`message:${y.threadId}:${forgotten.id}`]); });
  const stop=()=>store.markTerminalAssistantMessage(x.threadId,"partial","cancelled");
  if(order==='forget-first'){forget();stop();} else {stop();forget();}
  expect(readChatsGen(database())).toEqual({...initial,rev:initial.rev+2});
  expect(readThreadSummary(database(),x.threadId)?.snippet).toBe("stored partial");
  expect(readThreadSummary(database(),y.threadId)?.snippet).toBe("kept");
});
it("T-CONCURRENT: a failed Stop write rolls back both summary and generation", () => {
  const store = new Store(selection), bot = store.createBot({}, {seedMessages:false});
  const line=store.appendMessage(bot.threadId,{role:"bot",kind:"text",text:"partial",turnId:"partial"});
  const db=database(), gen=readChatsGen(db), summary=readThreadSummary(db,bot.threadId);
  db.exec("CREATE TRIGGER stop_failure BEFORE UPDATE ON messages WHEN json_extract(NEW.json,'$.turnTerminal')=1 BEGIN SELECT RAISE(ABORT,'stop failure'); END");
  try {
    expect(()=>store.markTerminalAssistantMessage(bot.threadId,"partial","cancelled")).toThrow("stop failure");
    expect(readChatsGen(db)).toEqual(gen); expect(readThreadSummary(db,bot.threadId)).toEqual(summary);
    expect(mdb.readMessage(bot.threadId,line.id)?.turnTerminal).not.toBe(true);
  } finally {db.exec("DROP TRIGGER stop_failure");}
});
