// Queue-and-steer for busy 1:1 bots, at two levels:
//
// Unit: the steer-queue module against a fake store — queue bookkeeping,
// the drain-once property, and the joined single-prompt shape.
//
// e2e: the real harness server with an engine that cannot take a line mid-turn
// (customAcp; Grok and Fuigo steer instead) on the fake ACP
// CLI in echo-gated mode, whose turns stay open until a gate file exists —
// a deterministic busy window. The echo reply carries the FULL prompt
// (system + turn text), which pins both what a drained turn was sent (the
// queued texts joined with newlines, in ONE turn) and what it was not (the
// webhook untrusted-data paragraph an attended turn must never get).
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  cancelSteeredMessage,
  drainBatch,
  drainSteeredMessages,
  queuedSteeredMessage,
  queueSteeredMessage,
  _queuedCount,
  _resetQueuedStarts,
  queuedStartPending,
  START_REQUEUE,
  type SteerStore,
} from "./steer-queue.ts";
import { runQueuedStart } from "./ask-turn-device.ts";
import { sendStore, type SendRow } from "./send-store.ts";
import type { BotRecord, Message } from "./store.ts";
import { sendAgain, shownSends } from "./testing/held-send.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
// The fake engines announce their MCP servers ready under Grok Build's own name, as the real engine does
// (drivers/acp/grok.ts mcpReadyNotification); a silent build is held for the full MCP_REQUIRED_WAIT_MS before each first prompt.
const GROK_MCP_READY = { FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized" };
const PORT = 18800 + Math.floor(Math.random() * 10_000);
const BASE = `http://127.0.0.1:${PORT}`;

// ── unit: the queue module against a fake store ────────────────────────
function fakeBot(id: string, threadId: string, busy: boolean): BotRecord {
  return {
    id,
    threadId,
    name: id,
    title: "",
    description: "",
    notifications: false,
    color: "green",
    unread: false,
    modelSelection: { instanceId: "fake", model: "fake-model" },
    resumeCursors: {},
    busy,
    createdAt: 0,
  };
}

function fakeStore(bots: BotRecord[]): SteerStore & { messages: Message[] } {
  const messages: Message[] = [];
  let nextId = 0;
  return {
    messages,
    bot: (id) => bots.find((b) => b.id === id) ?? null,
    appendMessage: (threadId, message) => {
      const full: Message = { id: `m${(nextId += 1)}-${threadId}`, at: Date.now(), ...message };
      messages.push(full);
      return full;
    },
    patchMessage: (_threadId, messageId, patch) => {
      const at = messages.findIndex((m) => m.id === messageId);
      if (at === -1) return null;
      messages[at] = { ...messages[at], ...patch };
      return messages[at];
    },
  };
}

describe("steer-queue module", () => {
  it("does not append a queued user message until drain", () => {
    const bot = fakeBot("bot-a", "thread-a", true);
    const store = fakeStore([bot]);
    const queued = queueSteeredMessage(bot.id, bot.threadId, "hold that thought");
    expect(queued).toMatchObject({ id: expect.any(String) });
    expect(store.messages).toHaveLength(0);
    expect(_queuedCount("thread-a")).toBe(1);

    bot.busy = false;
    const run = vi.fn();
    drainSteeredMessages(store, run);
    expect(store.messages).toHaveLength(1);
    expect(store.messages[0]).toMatchObject({
      role: "user",
      kind: "text",
      text: "hold that thought",
      queueId: queued.id,
    });
    expect(store.messages[0]!.queued).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(1);
    expect(_queuedCount("thread-a")).toBe(0);
  });

  it("binds each queued line's own images when it lands, so the drained turn can show them", () => {
    // Before 0.1.61 a queued line was appended with no attachments: its
    // uploads were never bound to the conversation, so Fuigo refused the
    // drained turn ("Reattach the image") and other engines got bare paths.
    const bot = fakeBot("bot-img", "thread-img", true);
    const store = fakeStore([bot]);
    queueSteeredMessage(bot.id, bot.threadId, 'one\n\n<attached-image path="/d/attachments/a.png" />');
    queueSteeredMessage(bot.id, bot.threadId, "no picture");
    queueSteeredMessage(bot.id, bot.threadId, "throws");
    bot.busy = false;
    const bind = vi.fn((_threadId: string, text: string) => {
      if (text === "throws") throw new Error("audience changed");
      return text.includes("a.png") ? [{ kind: "image" as const, path: "/d/attachments/a.png", mime: "image/png" }] : [];
    });
    drainSteeredMessages(store, vi.fn(), undefined, bind);
    expect(bind).toHaveBeenCalledTimes(3);
    expect(store.messages.map((message) => message.attachments)).toEqual([[{ kind: "image", path: "/d/attachments/a.png", mime: "image/png" }], undefined, undefined]);
  });

  it("keeps a stable client receipt while a send waits to drain", () => {
    const bot = fakeBot("bot-receipt", "thread-receipt", true);
    const store = fakeStore([bot]);
    const queued = queueSteeredMessage(bot.id, bot.threadId, "retry safely", {
      replyToId: "reply-1",
      sendId: "send_1234567890123456",
    });

    expect(queuedSteeredMessage(bot.id, bot.threadId, "send_1234567890123456")).toEqual({
      id: queued.id,
      text: "retry safely",
      replyToId: "reply-1",
    });
    expect(queuedSteeredMessage("other-bot", bot.threadId, "send_1234567890123456")).toBeNull();

    bot.busy = false;
    drainSteeredMessages(store, vi.fn());
    expect(store.messages[0]).toMatchObject({
      text: "retry safely",
      sendId: "send_1234567890123456",
      queueId: queued.id,
    });
    expect(queuedSteeredMessage(bot.id, bot.threadId, "send_1234567890123456")).toBeNull();
  });

  it("holds the queue while the bot is busy and drains it once when idle", () => {
    const bot = fakeBot("bot-b", "thread-b", true);
    const store = fakeStore([bot]);
    const first = queueSteeredMessage(bot.id, bot.threadId, "first note");
    const second = queueSteeredMessage(bot.id, bot.threadId, "second note");
    const run = vi.fn();

    drainSteeredMessages(store, run);
    expect(run).not.toHaveBeenCalled();
    expect(store.messages).toHaveLength(0);
    expect(_queuedCount("thread-b")).toBe(2);

    bot.busy = false;
    drainSteeredMessages(store, run);
    expect(run).toHaveBeenCalledTimes(1);
    const [botId, threadId, prompt, userMessage] = run.mock.calls[0];
    expect(botId).toBe("bot-b");
    expect(threadId).toBe("thread-b");
    // ONE turn for the whole burst: the texts joined with newlines
    expect(prompt).toBe("first note\nsecond note");
    // appended at drain, last message so startTurn adds nothing new
    expect(store.messages.map((m) => m.text)).toEqual(["first note", "second note"]);
    expect(store.messages.map((m) => m.queueId)).toEqual([first.id, second.id]);
    expect(userMessage.text).toBe("second note");
    expect(run.mock.calls[0][4]).toEqual(store.messages.map((m) => m.id));
    expect(store.messages.every((m) => !m.queued)).toBe(true);
    expect(_queuedCount("thread-b")).toBe(0);

    // drain-once: a second settle finds nothing and fires nothing
    drainSteeredMessages(store, run);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("keeps a queued line through a reset that times out: it lands in the transcript, visible, and the failed start loses nothing", async () => {
    const bot = fakeBot("bot-r", "thread-r", true);
    const store = fakeStore([bot]);
    const queued = queueSteeredMessage(bot.id, bot.threadId, "typed during the reset loop");
    // the session reset closed the engine: the busy turn settles
    bot.busy = false;
    const run = vi.fn(async () => { throw new Error("CLAUDE_SESSION_RESET_TIMEOUT"); });
    expect(() => drainSteeredMessages(store, run)).not.toThrow();
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(1);
    // the words are in the thread with the chip's identity, so the pending chip resolves to a real line
    expect(store.messages.map((m) => [m.text, m.queueId])).toEqual([["typed during the reset loop", queued.id]]);
    expect(_queuedCount("thread-r")).toBe(0);
  });

  it("a queued line survives a refused steer while the bot stays busy through repeated resets", () => {
    const bot = fakeBot("bot-s", "thread-s", true);
    const store = fakeStore([bot]);
    queueSteeredMessage(bot.id, bot.threadId, "one");
    for (let reset = 0; reset < 3; reset += 1) drainSteeredMessages(store, vi.fn());
    queueSteeredMessage(bot.id, bot.threadId, "two");
    expect(_queuedCount("thread-s")).toBe(2);
    expect(store.messages).toHaveLength(0);
  });

  it("drops a cancelled message so drain does not send it", () => {
    const bot = fakeBot("bot-cancel", "thread-cancel", true);
    const store = fakeStore([bot]);
    const first = queueSteeredMessage(bot.id, bot.threadId, "keep me");
    const second = queueSteeredMessage(bot.id, bot.threadId, "drop me");
    expect(cancelSteeredMessage(bot.id, second.id)).toBe(true);
    expect(cancelSteeredMessage(bot.id, "missing")).toBe(false);
    expect(_queuedCount("thread-cancel")).toBe(1);

    bot.busy = false;
    const run = vi.fn();
    drainSteeredMessages(store, run);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][2]).toBe("keep me");
    expect(store.messages.map((m) => m.queueId)).toEqual([first.id]);
    expect(_queuedCount("thread-cancel")).toBe(0);
  });

  it("keeps reply metadata and the provider-facing reply prompt while queued", () => {
    const bot = fakeBot("bot-reply", "thread-reply", true);
    const store = fakeStore([bot]);
    queueSteeredMessage(bot.id, bot.threadId, "That part", {
      replyToId: "original-message",
      prompt: "Reply context\nThat part",
    });
    bot.busy = false;
    const run = vi.fn();
    drainSteeredMessages(store, run);
    expect(store.messages[0]).toMatchObject({ text: "That part", replyToId: "original-message" });
    expect(run.mock.calls[0][2]).toBe("Reply context\nThat part");
  });

  it("cancels a pinned-task queue after the bot switches without crossing bot ownership", () => {
    const bot = fakeBot("bot-switch-cancel", "thread-original-cancel", true);
    const queued = queueSteeredMessage(bot.id, bot.threadId, "cancel on the old task");

    bot.threadId = "thread-new-cancel";
    expect(cancelSteeredMessage("some-other-bot", queued.id)).toBe(false);
    expect(_queuedCount("thread-original-cancel")).toBe(1);
    expect(cancelSteeredMessage(bot.id, queued.id)).toBe(true);
    expect(_queuedCount("thread-original-cancel")).toBe(0);
  });

  it("keeps the queue while the bot is held by a room turn, then drains it once", () => {
    // Upstream OpenMausBot #1664: a 1:1 bot that is idle in its own thread
    // can still be mid room turn. The drain waits for that too.
    const bot = fakeBot("bot-room", "thread-room", false);
    const store = fakeStore([bot]);
    queueSteeredMessage(bot.id, bot.threadId, "while you were in the room");
    let inRoom = true;
    const run = vi.fn();
    drainSteeredMessages(store, run, (botId) => botId === bot.id && inRoom);
    expect(run).not.toHaveBeenCalled();
    expect(store.messages).toHaveLength(0);
    expect(_queuedCount("thread-room")).toBe(1);

    inRoom = false;
    drainSteeredMessages(store, run, (botId) => botId === bot.id && inRoom);
    expect(run).toHaveBeenCalledTimes(1);
    expect(_queuedCount("thread-room")).toBe(0);
  });

  it("fires nothing when nothing is queued", () => {
    const run = vi.fn();
    drainSteeredMessages(fakeStore([fakeBot("bot-c", "thread-c", false)]), run);
    expect(run).not.toHaveBeenCalled();
  });

  it("drops the queue of a deleted bot without running it", () => {
    const bot = fakeBot("bot-d", "thread-d", true);
    queueSteeredMessage(bot.id, bot.threadId, "orphaned");
    const run = vi.fn();
    drainSteeredMessages(fakeStore([]), run);
    expect(run).not.toHaveBeenCalled();
    expect(_queuedCount("thread-d")).toBe(0);
  });

});

// ── S30: a via row (share, ask-intent) drains alone ───────────────────
describe("via rows drain alone", () => {
  const IMG = { kind: "image" as const, path: "/d/attachments/s.png", mime: "image/png" };
  let n = 0;
  const accept = (text: string, extra: Record<string, unknown> = {}): SendRow => {
    n += 1;
    const r = sendStore.accept({ kind: "bot", ownerId: "bot-v", threadId: "thread-v", fingerprint: `f${n}`, text, status: "queued", ...extra } as never);
    if (r.kind !== "new") throw new Error("not new");
    return r.row;
  };
  const via = (text: string, v: "share" | "ask-intent", extra: Record<string, unknown> = {}) => accept(text, { origin: "unproven", via: v, queueOnly: true, viaDevice: "dev1", ...extra });
  const setup = () => { sendStore.reset(); return fakeStore([fakeBot("bot-v", "thread-v", false)]); };

  it("an owner line, a share, an owner line and an ask run as four turns in order, never joined", () => {
    const store = setup();
    const runs: Array<{ prompt: string; via: string | null }> = [];
    accept("o1"); via("s1", "share"); accept("o2"); via("a1", "ask-intent");
    for (let i = 0; i < 4; i++) drainSteeredMessages(store, (_b, _t, prompt, _m, _x, batch) => { runs.push({ prompt, via: batch.via }); });
    expect(runs).toEqual([{ prompt: "o1", via: null }, { prompt: "s1", via: "share" }, { prompt: "o2", via: null }, { prompt: "a1", via: "ask-intent" }]);
  });

  describe("a start in flight holds its own thread until it settles", () => {
    const hang = () => new Promise<void>(() => { /* startTurn still before admission */ });
    const setupBot = () => { sendStore.reset(); _resetQueuedStarts(); const bot = fakeBot("bot-v", "thread-v", false); return { bot, store: fakeStore([bot, fakeBot("bot-w", "thread-w", false)]) }; };

    it("the line behind an unsettled start waits however long (never admitted ahead of it), and another thread still drains", () => {
      vi.useFakeTimers();
      try {
        const { bot, store } = setupBot();
        const prompts: string[] = [];
        const run = (_b: string, _t: string, prompt: string) => { prompts.push(prompt); return prompt === "s1" ? hang() : undefined; };
        via("s1", "share"); accept("o2");
        drainSteeredMessages(store, run);
        bot.busy = true; // another turn takes the thread and ends: its end drains
        vi.advanceTimersByTime(1000);
        bot.busy = false;
        drainSteeredMessages(store, run);
        vi.advanceTimersByTime(600_000);
        drainSteeredMessages(store, run);
        expect(prompts).toEqual(["s1"]);
        expect(queuedStartPending("thread-v")).toBe(true);
        const other = sendStore.accept({ kind: "bot", ownerId: "bot-w", threadId: "thread-w", fingerprint: "w1", text: "w1", status: "queued" } as never);
        expect(other.kind).toBe("new");
        drainSteeredMessages(store, run);
        expect(prompts).toEqual(["s1", "w1"]);
        expect(vi.getTimerCount()).toBe(0);
      } finally { vi.useRealTimers(); _resetQueuedStarts(); }
    });

    it("a start that resolves START_REQUEUE puts its rows back in place, tries again, and leaves no timer once it starts", async () => {
      vi.useFakeTimers();
      try {
        const { store: base } = setupBot();
        // the server's store finds a line by id: a re-queued row runs from its line, never a copy
        const store = Object.assign(base, { messageById: (_t: string, id: string) => base.messages.find((m) => m.id === id) });
        const prompts: string[] = [];
        let refuse = 2;
        const run = (_b: string, _t: string, prompt: string) => { prompts.push(prompt); return Promise.resolve(prompt === "s1" && refuse-- > 0 ? START_REQUEUE : "started"); };
        const s1 = via("s1", "share"); accept("o2");
        drainSteeredMessages(store, run);
        await vi.advanceTimersByTimeAsync(0);
        expect(sendStore.bySeq(s1.seq)?.status).toBe("queued");
        expect(sendStore.bySeq(s1.seq)?.existingMessageId).toBe(store.messages[0]!.id);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(prompts).toEqual(["s1", "s1", "s1", "o2"]);
        expect(store.messages.filter((m) => m.role === "user").map((m) => m.text)).toEqual(["s1", "o2"]);
        expect(vi.getTimerCount()).toBe(0);
      } finally { vi.useRealTimers(); _resetQueuedStarts(); }
    });

    // MAIN-RULING q1025-int :14242 (DESIGN-Q13RESTART-1025 'queued start that fails'): the server's own start attempt (ask-turn-device.ts
    // runQueuedStart, as index.ts passes it) fails for a reason of its own and RESOLVES "failed". Its row is settled failed with its line, as
    // a rejected start is: never left started (on base it stayed started with its attempt open, and was later learned as stranded).
    it("a start that resolves failed settles its row failed with its line, leaves no started row, and the line behind it drains", async () => {
      const { store } = setupBot();
      const prompts: string[] = [];
      const run = (_b: string, _t: string, prompt: string) => {
        prompts.push(prompt);
        return prompt === "o1" ? runQueuedStart({ start: async () => { throw new Error("engine unavailable"); }, occupied: () => false, onFail: () => {} }) : undefined;
      };
      const o1 = accept("o1"); const o2 = accept("o2", { isolated: true });
      drainSteeredMessages(store, run);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sendStore.bySeq(o1.seq)?.status, "the failed start's row").toBe("failed");
      expect(sendStore.bySeq(o1.seq)?.messageId).toBe(store.messages.find((m) => m.text === "o1")?.id);
      expect(prompts).toEqual(["o1", "o2"]);
      expect(sendStore.bySeq(o2.seq)?.status).toBe("started");
    });

    // ...but a row the close put back to waiting while that start was in flight (index.ts keepQueuedOwnerStarts -> requeueStarted) is the
    // message the next start runs: the close's own refusal (app_closing) resolves "failed" and must not fail it (self-review High, r105).
    it("a start that resolves failed after the close put its row back to waiting leaves the row queued with its line", async () => {
      const { store } = setupBot();
      let refuse!: () => void;
      const run = () => runQueuedStart({ start: () => new Promise<void>((_resolve, reject) => { refuse = () => reject(Object.assign(new Error("closing"), { code: "app_closing" })); }), occupied: () => false, onFail: () => {} });
      const o1 = accept("o1");
      // as index.ts passes it: a closing server drains nothing (appClosing in the drain's busy check)
      let closing = false;
      drainSteeredMessages(store, run, () => closing);
      const line = store.messages.find((m) => m.text === "o1")!;
      expect(sendStore.bySeq(o1.seq)?.status).toBe("started");
      closing = true;
      sendStore.requeueStarted(o1.seq, line.id, "o1");
      refuse();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sendStore.bySeq(o1.seq)?.status, "the row the close kept").toBe("queued");
    });

    it("a start that settles in time still holds until then and drains right after, with no timer left behind", async () => {
      vi.useFakeTimers();
      try {
        const { store } = setupBot();
        const prompts: string[] = [];
        let finish!: () => void;
        const run = (_b: string, _t: string, prompt: string) => { prompts.push(prompt); return prompt === "s1" ? new Promise<void>((r) => { finish = r; }) : undefined; };
        via("s1", "share"); accept("o2");
        drainSteeredMessages(store, run);
        drainSteeredMessages(store, run);
        expect(prompts).toEqual(["s1"]);
        finish();
        await vi.advanceTimersByTimeAsync(0);
        expect(prompts).toEqual(["s1", "o2"]);
        expect(vi.getTimerCount()).toBe(0);
      } finally { vi.useRealTimers(); }
    });
  });

  it("two owner lines still join, as today", () => {
    const store = setup();
    const prompts: string[] = [];
    accept("o1"); accept("o2");
    drainSteeredMessages(store, (_b, _t, prompt) => { prompts.push(prompt); });
    expect(prompts).toEqual(["o1\no2"]);
  });

  it("drainBatch is the leading run of plain rows, or exactly the first via row", () => {
    const store = setup(); void store;
    const rows = [accept("o1"), accept("o2"), via("s1", "share"), accept("o3")];
    expect(drainBatch(rows).map((r) => r.text)).toEqual(["o1", "o2"]);
    expect(drainBatch(rows.slice(2)).map((r) => r.text)).toEqual(["s1"]);
    expect(drainBatch([])).toEqual([]);
  });

  it("the batch names the via and the device", () => {
    const store = setup();
    const seen: Array<{ via: string | null; viaDevice: string | null }> = [];
    via("s1", "share");
    drainSteeredMessages(store, (_b, _t, _p, _m, _x, batch) => { seen.push(batch); });
    expect(seen).toEqual([{ via: "share", viaDevice: "dev1", viaProof: null }]);
    expect(store.messages[0]).toMatchObject({ via: "share", origin: "unproven" });
  });

  it("a via row whose persisted queueOnly was cleared is refused, not run", () => {
    const store = setup();
    const row = via("s1", "share");
    (sendStore as unknown as { db(): { prepare(s: string): { run(...a: unknown[]): unknown } } }).db().prepare("UPDATE owner_sends SET queue_only=0 WHERE seq=?").run(row.seq);
    const run = vi.fn();
    drainSteeredMessages(store, run);
    expect(run).not.toHaveBeenCalled();
    expect(store.messages).toHaveLength(0);
    expect(sendStore.bySeq(row.seq)?.status).toBe("refused");
  });

  it("a via row whose origin is no longer unproven is refused, not run", () => {
    const store = setup();
    const row = via("s1", "share");
    (sendStore as unknown as { db(): { prepare(s: string): { run(...a: unknown[]): unknown } } }).db().prepare("UPDATE owner_sends SET origin='desktop' WHERE seq=?").run(row.seq);
    const run = vi.fn();
    drainSteeredMessages(store, run);
    expect(run).not.toHaveBeenCalled();
    expect(sendStore.bySeq(row.seq)?.status).toBe("refused");
  });

  it("a share row's stored image is bound with no pending registration (restart)", () => {
    const store = setup();
    via("look", "share", { attachments: [IMG] });
    const bind = vi.fn(() => [] as NonNullable<Message["attachments"]>);
    drainSteeredMessages(store, vi.fn(), undefined, bind);
    expect(bind).not.toHaveBeenCalled();
    expect(store.messages[0]!.attachments).toEqual([IMG]);
  });

  it("a via row whose attachments column is malformed is refused, not run without them", () => {
    const store = setup();
    const row = via("look", "share", { attachments: [IMG] });
    (sendStore as unknown as { db(): { prepare(s: string): { run(...a: unknown[]): unknown } } }).db().prepare("UPDATE owner_sends SET attachments=? WHERE seq=?").run("{not json", row.seq);
    const run = vi.fn();
    drainSteeredMessages(store, run);
    expect(run).not.toHaveBeenCalled();
    expect(store.messages).toHaveLength(0);
    expect(sendStore.bySeq(row.seq)?.status).toBe("refused");
  });

  it("a via row with a stored file attachment is refused, never run with the file dropped", () => {
    const store = setup();
    const row = via("see file", "share", { attachments: [IMG, { kind: "file", path: "/d/attachments/x.pdf", mime: "application/pdf" }] });
    const run = vi.fn();
    drainSteeredMessages(store, run);
    expect(run).not.toHaveBeenCalled();
    expect(store.messages).toHaveLength(0);
    expect(sendStore.bySeq(row.seq)?.status).toBe("refused");
  });

  it("a share line waits while the bot is busy, then runs alone as its own unattended batch", () => {
    sendStore.reset();
    const bot = fakeBot("bot-v", "thread-v", true);
    const store = fakeStore([bot]);
    via("s1", "share");
    const runs: Array<{ prompt: string; via: string | null }> = [];
    const run = (_b: string, _t: string, prompt: string, _m: Message, _x: string[], batch: { via: string | null }) => { runs.push({ prompt, via: batch.via }); };
    drainSteeredMessages(store, run);
    expect(runs).toEqual([]);
    expect(store.messages).toHaveLength(0);
    bot.busy = false;
    drainSteeredMessages(store, run);
    expect(runs).toEqual([{ prompt: "s1", via: "share" }]);
  });
});

// ── e2e: the real server on the gated fake ACP fleet ───────────────────
describe("steer-queue e2e (fake ACP fleet)", () => {
  let child: ChildProcess;
  let home: string;
  let stderr = "";
  let drainGate: string;
  let stopGate: string;
  let stopRpcDump: string;
  let roomGate: string;
  let desktopHeaders: Record<string, string> = {};

  /** the flat command payloads these tests POST/PATCH */
  type ApiBody = Record<
    string,
    | string
    | boolean
    | string[]
    | { instanceId: string; model: string }
    | { bulletin: string; defaultResponder: { kind: string; botId: string } }
  >;

  const api = async (method: string, path: string, body?: ApiBody): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { ...desktopHeaders, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };

  const botById = async (id: string) =>
    (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === id);

  const groupById = async (id: string) =>
    (await api("GET", "/api/bots?messages=0")).body.groups.find((g: any) => g.id === id);

  const echoes = (bot: any): any[] =>
    bot.messages.filter((m: any) => m.role === "bot" && m.kind === "text" && m.text?.startsWith("echo: "));

  const until = async (probe: () => Promise<boolean>, what: string, timeoutMs = 30_000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await probe()) return;
      if (Date.now() > deadline) throw new Error(`${what} never happened. stderr: ${stderr.slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  };

  const newBot = async (instanceId: string, name: string) => {
    // Select the fixture at creation. An uncredentialed administrative PATCH
    // is correctly refused; ignoring that response silently reused the first
    // engine and made the stop test wait for a gate that could never exist.
    const instance = (await api("GET", "/api/instances")).body.instances.find((entry: { instanceId: string }) => entry.instanceId === instanceId);
    expect(instance?.snapshot.state).toBe("available");
    const model = instance.models.default as string;
    const created = await api("POST", "/api/bots", {
      name,
      modelSelection: { instanceId, model },
      requireAvailableModel: true,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.bot.modelSelection).toEqual({ instanceId, model });
    return created.body.bot;
  };

  beforeAll(async () => {
    chmodSync(FAKE_CLI, 0o755);
    home = mkdtempSync(join(tmpdir(), "murage-steer-test-"));
    mkdirSync(join(home, ".murage"), { recursive: true });
    mkdirSync(join(home, "gates"), { recursive: true });
    drainGate = join(home, "gates", "drain.gate");
    stopGate = join(home, "gates", "stop.gate");
    stopRpcDump = join(home, "gates", "stop.rpc");
    roomGate = join(home, "gates", "room.gate");
    writeFileSync(
      join(home, ".murage", "config.json"),
      JSON.stringify({
        instances: {
          steer: {
            driver: "customAcp",
            environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "echo-gated", FAKE_ACP_GATE_FILE: drainGate },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          // the RPC dump lets the interrupt test wait for session/prompt to
          // be in flight — interrupting earlier would be a no-op on a turn
          // the driver has not registered yet
          steerStop: {
            driver: "customAcp",
            environment: { ...GROK_MCP_READY,
              FAKE_ACP_MODE: "echo-gated",
              FAKE_ACP_GATE_FILE: stopGate,
              FAKE_ACP_RPC_DUMP: stopRpcDump,
            },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          // a room turn held open by its own gate while a 1:1 message arrives
          steerRoom: {
            driver: "customAcp",
            environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "echo-gated", FAKE_ACP_GATE_FILE: roomGate },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
        },
      }),
    );

    const env: NodeJS.ProcessEnv = {
      HOME: home,
      USERPROFILE: home,
      MURAGE_PORT: String(PORT),
      MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
    };
    if (process.env.PATH) env.PATH = process.env.PATH;
    // Without SystemRoot, winsock fails to initialize in the child.
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    child = spawn(process.execPath, [...fakeEngineImportArgs(), "--import", "data:text/javascript," + encodeURIComponent(`const { customAcpSupport: localFixtureHost } = await import(${JSON.stringify(new URL("./drivers/acp/custom.ts", import.meta.url).href)}); localFixtureHost.fluxReach = () => "elsewhere";`), join(SERVER_DIR, "index.ts")], {
      windowsHide: true,
      cwd: join(SERVER_DIR, ".."),
      env: { ...env, ...powerBlockTestEnv() },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.resume(); // unread, a full pipe stops the server on Windows
    child.stderr!.on("data", (c) => (stderr += c));

    const deadline = Date.now() + 20_000;
    for (;;) {
      try {
        const res = await fetch(`${BASE}/api/health`);
        if (res.ok) break;
      } catch {
        /* not up yet */
      }
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
      await new Promise((r) => setTimeout(r, 150));
    }
    // These scenarios exercise the owner's attended sends and transcript.
    const proof = await (await fetch(`${BASE}/api/desktop-secret`)).json() as { secret: string };
    expect(proof.secret).toBeTypeOf("string");
    desktopHeaders = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 30_000);

  afterAll(async () => {
    child?.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      if (!child || child.exitCode !== null) return resolve();
      child.on("close", () => resolve());
      setTimeout(() => (child.kill("SIGKILL"), resolve()), 5_000).unref?.();
    });
    removeTempDirSync(home);
  });

  it(
    "queues sends while busy and drains them into exactly one attended turn",
    async () => {
      const bot = await newBot("steer", "Steerable");

      // the first send starts a turn that stays open until the gate exists
      const first = await api("POST", `/api/bots/${bot.id}/messages`, { text: "first task please" });
      expect(first.status).toBe(202);
      expect(first.body.queued).toBeUndefined();
      expect((await botById(bot.id)).busy).toBe(true);

      // sends while busy stay off the transcript so they cannot become the leaf
      const second = await api("POST", `/api/bots/${bot.id}/messages`, { text: "steer two" });
      expect(second.status).toBe(202);
      expect(second.body).toMatchObject({ ok: true, queued: true });
      const third = await api("POST", `/api/bots/${bot.id}/messages`, { text: "steer three" });
      expect(third.body.queued).toBe(true);

      let snapshot = await botById(bot.id);
      expect(snapshot.busy).toBe(true);
      expect(snapshot.messages.filter((m: any) => m.role === "user").map((m: any) => m.text)).toEqual([
        "first task please",
      ]);
      expect(echoes(snapshot)).toHaveLength(0); // nothing has answered yet

      // open the gate: turn 1 settles, and the queue drains into ONE turn
      writeFileSync(drainGate, "open");
      await until(async () => {
        snapshot = await botById(bot.id);
        return !snapshot.busy && echoes(snapshot).length >= 2;
      }, "the queued turn");

      const replies = echoes(snapshot);
      // exactly one drained turn for two queued messages — not one each
      expect(replies).toHaveLength(2);
      expect(replies[0].text).toContain("first task please");
      // the drained prompt is the queued texts joined with newlines
      expect(replies[1].text).toContain("steer two\nsteer three");
      // ...and it is an ordinary attended turn: no webhook untrusted-data
      // framing, no rewind replay wrapper
      expect(replies[1].text).not.toContain("authenticated external webhook");
      expect(replies[1].text).not.toContain("[The user rewound");
      // drain appends the queued lines after the first turn's reply
      const userTexts = snapshot.messages.filter((m: any) => m.role === "user").map((m: any) => m.text);
      expect(userTexts).toEqual(["first task please", "steer two", "steer three"]);
      expect(snapshot.messages.some((m: any) => m.queued)).toBe(false);

      // an idle send with an empty queue runs one normal turn — the drain
      // adds nothing behind it
      const followUp = await api("POST", `/api/bots/${bot.id}/messages`, { text: "plain follow-up" });
      expect(followUp.body.queued).toBeUndefined();
      await until(async () => {
        snapshot = await botById(bot.id);
        return !snapshot.busy && echoes(snapshot).length >= 3;
      }, "the follow-up turn");
      expect(echoes(snapshot)).toHaveLength(3);
    },
    60_000,
  );

  it(
    "keeps the queue after an interrupt until Send again",
    async () => {
      const bot = await newBot("steerStop", "Stoppable");

      const first = await api("POST", `/api/bots/${bot.id}/messages`, { text: "long job" });
      expect(first.status).toBe(202);
      expect((await botById(bot.id)).busy).toBe(true);

      const queued = await api("POST", `/api/bots/${bot.id}/messages`, { text: "after stop please", sendId: "waiting-after-stop-1", noSteer: true });
      expect(queued.body.queued).toBe(true);

      // wait for the prompt to be genuinely in flight before stopping it
      await until(async () => {
        try {
          return readFileSync(stopRpcDump, "utf8").includes("session/prompt");
        } catch {
          return false;
        }
      }, "the hung prompt");
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBe(200);

      // the interrupt settles the hung turn (ACP cancel grace); the message stays
      // in view and starts nothing by itself
      await until(async () => !(await botById(bot.id)).busy, "the stopped turn's end");
      await new Promise((r) => setTimeout(r, 2_000));
      expect(await shownSends(api, bot.threadId)).toEqual([["after stop please", "refused"]]);
      expect((await botById(bot.id)).messages.some((m: any) => m.text === "after stop please" && !m.queued)).toBe(false);

      // Send again runs it: its message loses the queued flag while the turn
      // waits on the still-missing gate
      const again = await sendAgain(api, bot, "waiting-after-stop-1");
      expect(again.status, JSON.stringify(again.body)).toBe(202);
      await until(async () => {
        const snapshot = await botById(bot.id);
        const message = snapshot.messages.find((m: any) => m.text === "after stop please");
        return Boolean(message) && !message.queued;
      }, "the message sent again");

      writeFileSync(stopGate, "open");
      let snapshot: any;
      await until(async () => {
        snapshot = await botById(bot.id);
        return !snapshot.busy && echoes(snapshot).length >= 1;
      }, "the steered turn");

      // the interrupted turn produced no reply; the steered one answers
      const replies = echoes(snapshot);
      expect(replies).toHaveLength(1);
      expect(replies[0].text).toContain("after stop please");
    },
    60_000,
  );

  it(
    "queues a person's 1:1 message behind the bot's room turn instead of bouncing it",
    async () => {
      // Upstream OpenMausBot #1664: this bounced with 409 while the room ran
      const bot = await newBot("steerRoom", "RoomBusy");
      const room = (await api("POST", "/api/groups", {
        name: "Ops Room",
        memberIds: [bot.id],
        setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } },
      })).body.group;
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "room work" })).status).toBe(202);
      await until(async () => (await groupById(room.id))?.working === true, "the room turn to start");

      const direct = await api("POST", `/api/bots/${bot.id}/messages`, { text: "meanwhile, direct words" });
      expect(direct.status, JSON.stringify(direct.body)).toBe(202);
      expect(direct.body).toMatchObject({ ok: true, queued: true });

      // the queued words stay off the 1:1 transcript while the room runs
      const during = await botById(bot.id);
      expect(during.messages.filter((m: any) => m.role === "user").map((m: any) => m.text)).toEqual([]);

      // the room turn ends: the words run as exactly one attended 1:1 turn
      writeFileSync(roomGate, "open");
      await until(async () => {
        const after = await botById(bot.id);
        return !after.busy && echoes(after).some((reply) => reply.text.includes("meanwhile, direct words"));
      }, "the drained 1:1 turn");
      const after = await botById(bot.id);
      expect(echoes(after).filter((reply) => reply.text.includes("meanwhile, direct words"))).toHaveLength(1);
      expect((await groupById(room.id))?.working).toBe(false);
    },
    60_000,
  );
});

describe("steer-queue: authoritative pending list and ordering", () => {
  it("reports each change to the observer and lists the waiting sends with their send ids", async () => {
    const { setSteerQueueObserver, pendingSteerItems, queuedSteerCount, steerQueueThreads } = await import("./steer-queue.ts");
    const seen: string[] = [];
    setSteerQueueObserver((threadId) => seen.push(threadId));
    try {
      const bot = fakeBot("bot-o", "thread-o", true);
      const queued = queueSteeredMessage(bot.id, bot.threadId, "wait", { sendId: "send-o1" });
      expect(pendingSteerItems("thread-o")).toEqual([{ queueId: queued.id, sendId: "send-o1", text: "wait", at: expect.any(Number) }]);   // r29: with the time it was typed
      expect(queuedSteerCount("thread-o")).toBe(1);
      expect(steerQueueThreads()).toContain("thread-o");
      expect(cancelSteeredMessage(bot.id, queued.id)).toBe(true);
      expect(pendingSteerItems("thread-o")).toEqual([]);
      expect(seen).toEqual(["thread-o", "thread-o"]);
    } finally {
      setSteerQueueObserver(null);
    }
  });

  it("tells the observer only AFTER the held lines are in the transcript, so a client never sees the chip gone before the words are on the page", async () => {
    const { setSteerQueueObserver } = await import("./steer-queue.ts");
    const bot = fakeBot("bot-p", "thread-p", false);
    const store = fakeStore([bot]);
    let linesWhenTold = -1;
    setSteerQueueObserver(() => { linesWhenTold = store.messages.length; });
    try {
      queueSteeredMessage(bot.id, bot.threadId, "one", { sendId: "p1" });
      linesWhenTold = -1;
      drainSteeredMessages(store, vi.fn());
      expect(linesWhenTold).toBe(1);
    } finally {
      setSteerQueueObserver(null);
    }
  });

  it("a send the engine refused late runs from the line already in the transcript, not as a second copy", () => {
    const bot = fakeBot("bot-q", "thread-q", false);
    const store = fakeStore([bot]);
    const already = store.appendMessage("thread-q", { role: "user", kind: "text", text: "do the thing", sendId: "q1" });
    (store as any).messagesFor = () => store.messages;
    queueSteeredMessage(bot.id, bot.threadId, "do the thing", { sendId: "q1", existingMessageId: already.id });
    const run = vi.fn();
    drainSteeredMessages(store, run);
    expect(store.messages).toHaveLength(1);
    expect(run).toHaveBeenCalledWith("bot-q", "thread-q", "do the thing", already, [already.id], { via: null, viaDevice: null, viaProof: null });
  });
});

it("ISO-14: isolated rows are singleton batches at the head and a boundary later", () => {
  const rows = [false, true, false].map((isolated, index) => sendStore.accept({ kind: "bot", ownerId: "iso-bot", threadId: "iso-thread", sendId: `iso-${index}`, text: "question", fingerprint: "question", status: "queued", isolated }).row);
  expect(drainBatch(rows)).toEqual([rows[0]]);
  expect(drainBatch(rows.slice(1))).toEqual([rows[1]]);
});
