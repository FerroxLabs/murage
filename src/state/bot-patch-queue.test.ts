import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createBotPatchQueue, type BotUpdatePatch } from "./bot-patch-queue";
import type { Bot, BotAnnouncement } from "./store";
import { fileDisplayOf } from "../../shared/file-display";

const bot = (overrides: Partial<Bot> = {}): Bot => ({
  id: "bot-1",
  threadId: "thread-1",
  name: "Ember",
  title: "Helper",
  description: "",
  notifications: true,
  color: "green",
  unread: false,
  modelSelection: { instanceId: "fixture", model: "default" },
  messages: [],
  ...overrides,
});

interface DeferredBot {
  promise: Promise<BotAnnouncement>;
  resolve: (value: BotAnnouncement) => void;
  reject: (error: Error) => void;
}

const deferredBot = (): DeferredBot => {
  let resolve!: DeferredBot["resolve"];
  let reject!: DeferredBot["reject"];
  const promise = new Promise<BotAnnouncement>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
};

describe("bot patch queue", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  describe("says whether an edit was written", () => {
    const lane = (send: () => Promise<BotAnnouncement>, failFast = false) => createBotPatchQueue({
      failFast, send, reconcile: async () => bot(), onAuthoritative: vi.fn(), onError: vi.fn(),
    });
    /** What the edit was told, or "nothing yet". */
    const told = (written: Promise<boolean>) => { const box: { answer: boolean | "nothing yet" } = { answer: "nothing yet" }; void written.then((answer) => { box.answer = answer; }); return box; };

    it("only after the server answered; the edits sent together all hear it", async () => {
      const answer = deferredBot();
      const queue = lane(() => answer.promise);
      const first = told(queue.enqueue("bot-1", { name: "A" }, bot())), second = told(queue.enqueue("bot-1", { name: "Ab" }, bot()));
      await vi.advanceTimersByTimeAsync(1_000);
      expect([first.answer, second.answer]).toEqual(["nothing yet", "nothing yet"]);
      answer.resolve(bot({ name: "Ab" }));
      await vi.advanceTimersByTimeAsync(0);
      expect([first.answer, second.answer]).toEqual([true, true]);
    });

    it("a refused edit hears false, and a later one its own answer", async () => {
      const answers = [deferredBot(), deferredBot()];
      let at = 0;
      const queue = lane(() => answers[at++]!.promise);
      const refused = told(queue.enqueue("bot-1", { name: "A" }, bot()));
      await vi.advanceTimersByTimeAsync(400);
      const later = told(queue.enqueue("bot-1", { title: "T" }, bot()));
      answers[0]!.reject(new Error("no"));
      await vi.advanceTimersByTimeAsync(0);
      expect([refused.answer, later.answer]).toEqual([false, "nothing yet"]);
      await vi.advanceTimersByTimeAsync(400);
      answers[1]!.resolve(bot({ title: "T" }));
      await vi.advanceTimersByTimeAsync(0);
      expect(later.answer).toBe(true);
    });

    it("an edit that is never sent hears false: the home is gone, the bot is deleted, the app closes", async () => {
      const gone = deferredBot();
      const cloud = lane(() => gone.promise, true);
      const sent = told(cloud.enqueue("bot-1", { name: "A" }, bot()));
      await vi.advanceTimersByTimeAsync(0);
      const waiting = told(cloud.enqueue("bot-1", { title: "T" }, bot()));
      gone.reject(new Error("offline"));
      await vi.advanceTimersByTimeAsync(0);
      expect([sent.answer, waiting.answer]).toEqual([false, false]);
      for (const end of ["cancel", "dispose"] as const) {
        const queue = lane(() => new Promise<BotAnnouncement>(() => undefined));
        const inFlight = told(queue.enqueue("bot-1", { name: "A" }, bot()));
        await vi.advanceTimersByTimeAsync(400);
        const pending = told(queue.enqueue("bot-1", { title: "T" }, bot()));
        if (end === "cancel") queue.cancel("bot-1"); else queue.dispose();
        await vi.advanceTimersByTimeAsync(0);
        expect([end, inFlight.answer, pending.answer]).toEqual([end, false, false]);
      }
      const nothing = told(lane(async () => bot()).enqueue("bot-1", {}, bot()));
      await vi.advanceTimersByTimeAsync(0);
      expect(nothing.answer).toBe(false);
    });
  });

  it("coalesces upload then remove so an older avatar can never resurrect", async () => {
    const sent: BotUpdatePatch[] = [];
    const authoritative = vi.fn();
    const queue = createBotPatchQueue({
      send: async (_botId, patch) => {
        sent.push(patch);
        return bot({ ...patch, computer: patch.computer ?? undefined, fileDisplay: fileDisplayOf(patch.fileDisplay) });
      },
      reconcile: async () => bot(),
      onAuthoritative: authoritative,
      onError: vi.fn(),
    });

    queue.enqueue(
      "bot-1",
      { avatarUrl: "/api/attachments/avatar.webp", avatarCrop: "circle" },
      bot(),
    );
    await vi.advanceTimersByTimeAsync(200);
    queue.enqueue("bot-1", { avatarUrl: null, avatarCrop: "mascot" }, bot());
    await vi.advanceTimersByTimeAsync(399);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);

    expect(sent).toEqual([{ avatarUrl: null, avatarCrop: "mascot" }]);
    expect(authoritative).toHaveBeenLastCalledWith(
      expect.objectContaining({ avatarUrl: null, avatarCrop: "mascot" }),
      {},
    );
  });

  it("serializes in-flight profile edits and overlays only the later values", async () => {
    const first = deferredBot();
    const second = deferredBot();
    const sent: BotUpdatePatch[] = [];
    const authoritative = vi.fn();
    const queue = createBotPatchQueue({
      send: (_botId, patch) => {
        sent.push(patch);
        return sent.length === 1 ? first.promise : second.promise;
      },
      reconcile: async () => bot(),
      onAuthoritative: authoritative,
      onError: vi.fn(),
    });

    queue.enqueue("bot-1", { name: "First" }, bot());
    await vi.advanceTimersByTimeAsync(400);
    queue.enqueue(
      "bot-1",
      {
        name: "Second",
        title: "Updated title",
        description: "Updated description",
        notifications: false,
        voice: "voice-2",
        speakReplies: true,
      },
      bot(),
    );
    await vi.advanceTimersByTimeAsync(400);
    expect(sent).toEqual([{ name: "First" }]);

    first.resolve(bot({ name: "First" }));
    await vi.runAllTicks();
    await Promise.resolve();
    expect(authoritative).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: "First" }),
      expect.objectContaining({ name: "Second", voice: "voice-2", speakReplies: true }),
    );
    expect(sent[1]).toMatchObject({
      name: "Second",
      title: "Updated title",
      description: "Updated description",
      notifications: false,
      voice: "voice-2",
      speakReplies: true,
    });

    second.resolve(bot({ name: "Second", voice: "voice-2", speakReplies: true }));
    await vi.runAllTicks();
    await queue.flush("bot-1");
    expect(authoritative).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: "Second", voice: "voice-2", speakReplies: true }),
      {},
    );
  });

  it("reconciles a rejected optimistic profile value to the server bot", async () => {
    const authoritative = vi.fn();
    const onError = vi.fn();
    const serverBot = bot({ name: "Server name" });
    const queue = createBotPatchQueue({
      send: async () => {
        throw new Error("name must be at most 100 characters");
      },
      reconcile: async () => serverBot,
      onAuthoritative: authoritative,
      onError,
    });

    queue.enqueue("bot-1", { name: "x".repeat(101) }, bot());
    await vi.advanceTimersByTimeAsync(400);

    // the re-read record settles the refused field under the version rules (CI-OVERLAY-DESIGN); nothing served rides as an overlay
    expect(authoritative).toHaveBeenCalledWith(serverBot, {}, ["name"]);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "name must be at most 100 characters" }),
      { name: "x".repeat(101) },
    );
  });

  it("a refusal settles every refused field, absent on the re-read included, and keeps a later edit as the overlay", async () => {
    const authoritative = vi.fn();
    const serverBot = bot();
    const reconciliation = deferredBot();
    let sends = 0;
    const queue = createBotPatchQueue({
      send: async () => {
        if (++sends === 1) throw new Error("not found");
        return serverBot;
      },
      reconcile: async () => reconciliation.promise,
      onAuthoritative: authoritative,
      onError: vi.fn(),
    });

    queue.enqueue("bot-1", { fullAccess: true, acknowledgeFullAccess: true }, bot());
    await vi.advanceTimersByTimeAsync(400);
    // typed while the re-read is still out: pending, so it rides as the overlay
    queue.enqueue("bot-1", { name: "Second" }, bot());
    reconciliation.resolve(serverBot);
    await vi.runAllTicks();
    await Promise.resolve();

    // the wire-only acknowledgement is not a record field; the server's record (no fullAccess at all) settles the refused one
    expect(authoritative).toHaveBeenCalledWith(serverBot, { name: "Second" }, ["fullAccess"]);
    await queue.flush("bot-1");
    expect(authoritative).toHaveBeenLastCalledWith(serverBot, {});
  });

  it("does not restore a bot whose queued mutation was cancelled for deletion", async () => {
    const request = deferredBot();
    const authoritative = vi.fn();
    const queue = createBotPatchQueue({
      send: async () => request.promise,
      reconcile: async () => null,
      onAuthoritative: authoritative,
      onError: vi.fn(),
    });

    queue.enqueue("bot-1", { name: "Pending" }, bot());
    await vi.advanceTimersByTimeAsync(400);
    queue.cancel("bot-1");
    request.resolve(bot({ name: "Pending" }));
    await vi.runAllTicks();
    await Promise.resolve();

    expect(authoritative).not.toHaveBeenCalled();
    expect(queue.overlayFor("bot-1")).toEqual({});
  });

  it("does not restore a bot cancelled while a failed mutation is reconciling", async () => {
    const reconciliation = deferredBot();
    const authoritative = vi.fn();
    const onError = vi.fn();
    const reconcile = vi.fn(async () => reconciliation.promise);
    const queue = createBotPatchQueue({
      send: async () => {
        throw new Error("patch failed");
      },
      reconcile,
      onAuthoritative: authoritative,
      onError,
    });

    queue.enqueue("bot-1", { name: "Pending" }, bot());
    await vi.advanceTimersByTimeAsync(400);
    expect(reconcile).toHaveBeenCalledOnce();

    queue.cancel("bot-1");
    reconciliation.resolve(bot({ name: "Server name" }));
    await vi.runAllTicks();
    await Promise.resolve();

    expect(authoritative).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(queue.overlayFor("bot-1")).toEqual({});
  });

  it("carries acknowledgeLocalAuto to the wire but never into a state overlay", async () => {
    // The consent flag is the server's proof the local-auto warning dialog was
    // shown (server/index.ts gate). Coalesced with other edits it must still
    // reach the HTTP body — and must never fold back into renderer bot state.
    const sent: BotUpdatePatch[] = [];
    const overlays: BotUpdatePatch[] = [];
    const queue = createBotPatchQueue({
      send: async (_botId, patch) => {
        sent.push(patch);
        return bot();
      },
      reconcile: async () => bot(),
      onAuthoritative: (_bot, overlay) => overlays.push(overlay),
      onError: vi.fn(),
    });

    queue.enqueue("bot-1", { computer: "local", acknowledgeLocalAuto: true }, bot());
    queue.enqueue("bot-1", { title: "Ops" }, bot());
    expect(queue.overlayFor("bot-1")).toEqual({ computer: "local", title: "Ops" });
    await vi.advanceTimersByTimeAsync(400);
    await queue.flush("bot-1");

    expect(sent).toEqual([{ computer: "local", acknowledgeLocalAuto: true, title: "Ops" }]);
    for (const overlay of overlays) expect(overlay).not.toHaveProperty("acknowledgeLocalAuto");
  });

  it("carries the Full access confirmation to the wire but never into a state overlay", async () => {
    const sent: BotUpdatePatch[] = [];
    const queue = createBotPatchQueue({
      send: async (_botId, patch) => {
        sent.push(patch);
        return bot();
      },
      reconcile: async () => bot(),
      onAuthoritative: vi.fn(),
      onError: vi.fn(),
    });

    queue.enqueue("bot-1", { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true, settingsScope: "defaults" }, bot());
    expect(queue.overlayFor("bot-1")).toEqual({ autoApprove: true, fullAccess: true });
    await vi.advanceTimersByTimeAsync(400);
    await queue.flush("bot-1");
    expect(sent).toEqual([{ autoApprove: true, fullAccess: true, acknowledgeFullAccess: true, settingsScope: "defaults" }]);
  });

  it("sends Auto as null but clears the persisted destination in optimistic state", async () => {
    const sent: BotUpdatePatch[] = [];
    const queue = createBotPatchQueue({
      send: async (_id, patch) => { sent.push(patch); return bot(); },
      reconcile: async () => bot(), onAuthoritative: vi.fn(), onError: vi.fn(),
    });
    queue.enqueue("bot-1", { computer: null, acknowledgeLocalAuto: true }, bot({ computer: "browser" }));
    expect(queue.overlayFor("bot-1")).toEqual({ computer: undefined });
    await vi.advanceTimersByTimeAsync(400);
    await queue.flush("bot-1");
    expect(sent).toEqual([{ computer: null, acknowledgeLocalAuto: true }]);
  });

  it("carries the Chief's tier to the wire but never into a state overlay", async () => {
    // Same rule, second wire-only field. "section" is not a value any bot
    // holds — it means "drop the workspace tier" — so folding it back would
    // put a word into bot state that no server bot will ever contain.
    const sent: BotUpdatePatch[] = [];
    const overlays: BotUpdatePatch[] = [];
    const queue = createBotPatchQueue({
      send: async (_botId, patch) => {
        sent.push(patch);
        return bot();
      },
      reconcile: async () => bot(),
      onAuthoritative: (_bot, overlay) => overlays.push(overlay),
      onError: vi.fn(),
    });

    queue.enqueue("bot-1", { chiefOfStaff: true, chiefTier: "section", individual: false }, bot());
    queue.enqueue("bot-1", { title: "Ops" }, bot());
    expect(queue.overlayFor("bot-1")).toEqual({ chiefOfStaff: true, individual: false, title: "Ops" });
    await vi.advanceTimersByTimeAsync(400);
    await queue.flush("bot-1");

    expect(sent).toEqual([{ chiefOfStaff: true, chiefTier: "section", individual: false, title: "Ops" }]);
    for (const overlay of overlays) expect(overlay).not.toHaveProperty("chiefTier");
  });

  it("a refused optimistic value the server bot omits is settled by the re-read, which names the refused fields", async () => {
    // A bot that never had Full access has no `fullAccess` field at all, so
    // the re-read record is handed over unchanged with the refused fields
    // named: the store settles them from it (absent = cleared) under the
    // version rules, instead of a spread that kept `fullAccess: true`.
    const authoritative = vi.fn();
    const onError = vi.fn();
    const queue = createBotPatchQueue({
      send: async () => { throw Object.assign(new Error("not found"), { status: 404 }); },
      reconcile: async () => bot({ autoApprove: false }),
      onAuthoritative: authoritative,
      onError,
    });

    queue.enqueue("bot-1", { fullAccess: true, acknowledgeFullAccess: true, settingsScope: "defaults" }, bot());
    await vi.advanceTimersByTimeAsync(400);
    await queue.flush("bot-1");

    const [record, overlay, settled] = authoritative.mock.lastCall!;
    expect(record).toEqual(bot({ autoApprove: false }));
    expect(overlay).toEqual({});
    // the wire-only acknowledgement and scope are not record fields
    expect(settled).toEqual(["fullAccess"]);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "not found" }), expect.objectContaining({ fullAccess: true }));
  });

  it("revive undoes a dispose, so StrictMode's dev probe cannot kill saving", async () => {
    // StrictMode mounts, runs the cleanup once against the same memoized
    // queue, and mounts again. dispose → revive must leave a working queue.
    const sent: BotUpdatePatch[] = [];
    const queue = createBotPatchQueue({
      send: async (_botId, patch) => {
        sent.push(patch);
        return bot();
      },
      reconcile: async () => bot(),
      onAuthoritative: vi.fn(),
      onError: vi.fn(),
    });

    queue.dispose();
    queue.revive();
    queue.enqueue("bot-1", { title: "still saves" }, bot());
    await vi.advanceTimersByTimeAsync(400);
    await queue.flush("bot-1");
    expect(sent).toEqual([{ title: "still saves" }]);
  });

  describe("failFast (the Cloud window: no queue, no replay)", () => {
    it("sends at once, and an edit made behind a failed send is dropped, never sent after the home returns", async () => {
      let homeUp = false;
      const sent: BotUpdatePatch[] = [];
      const errors: BotUpdatePatch[] = [];
      const gate = deferredBot();
      const queue = createBotPatchQueue({
        failFast: true,
        send: async (_botId, patch) => { sent.push(patch); if (!homeUp) return gate.promise; return bot({ ...patch, computer: patch.computer ?? undefined, fileDisplay: fileDisplayOf(patch.fileDisplay) }); },
        reconcile: async () => bot(),
        onAuthoritative: vi.fn(),
        onError: (_error, rejected) => errors.push(rejected),
      });
      queue.enqueue("bot-1", { name: "A" }, bot());
      await vi.advanceTimersByTimeAsync(0); // no debounce
      expect(sent).toEqual([{ name: "A" }]);
      queue.enqueue("bot-1", { title: "B" }, bot()); // made while the first is in flight and the home is down
      gate.reject(new Error("Your Cloud home isn't reachable"));
      await vi.advanceTimersByTimeAsync(0);
      expect(errors).toEqual([{ name: "A", title: "B" }]); // both rolled back and reported
      homeUp = true; // the home is back
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sent).toEqual([{ name: "A" }]); // nothing was replayed
      expect(queue.overlayFor("bot-1")).toEqual({});
    });

    it("off (the desktop default) keeps the debounce", async () => {
      const send = vi.fn(async (_id: string, patch: BotUpdatePatch) => bot({ ...patch, computer: patch.computer ?? undefined, fileDisplay: fileDisplayOf(patch.fileDisplay) }));
      const queue = createBotPatchQueue({ send, reconcile: async () => bot(), onAuthoritative: vi.fn(), onError: vi.fn() });
      queue.enqueue("bot-1", { name: "A" }, bot());
      await vi.advanceTimersByTimeAsync(100);
      expect(send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(400);
      expect(send).toHaveBeenCalledTimes(1);
    });
  });
});
