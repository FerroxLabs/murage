import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as draftsModule from "../lib/drafts";
import { busyRetriesFor, busyRetryDelayMs, createOutbox, deliverEdit, EDIT_DEADLINE_MS, createSendDelivery, isBusyRefusal, isDatabaseBusyAnswer, isDefinitiveFailure, retryWhileBusy, MAX_OUTBOX_ENTRIES, OUTBOX_GIVE_UP_MS, type OutboxEntry } from "./send-delivery";

/** localStorage stand-in that outlives a simulated renderer reload. */
function fakeStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
}

beforeEach(() => { vi.stubGlobal("localStorage", fakeStorage()); });
afterEach(() => vi.unstubAllGlobals());

const entry = (sendId: string, over: Partial<OutboxEntry> = {}): OutboxEntry => ({
  sendId, kind: "bot", botId: "b1", threadId: "t1", text: `words ${sendId}`, at: 1_000, attempts: 0,
  account: "owner", draft: { draftId: "owner:bot:b1:t1", attemptId: `a-${sendId}`, text: `words ${sendId}`, requestText: `words ${sendId}`, attachments: [] },
  ...over,
});

/** One "renderer": a delivery over the shared storage, with a recording of what it did. */
function renderer(storage: ReturnType<typeof fakeStorage>, post: (e: OutboxEntry) => Promise<any>, clock = { now: 2_000 }) {
  const log = { sending: [] as string[], settled: [] as string[], receipts: [] as string[], recovered: [] as string[], timers: [] as Array<() => void> };
  const delivery = createSendDelivery({
    outbox: createOutbox(storage, undefined, () => "owner"),
    post,
    now: () => clock.now,
    setTimer: (fn) => { log.timers.push(fn); return 0; },
    showSending: (e) => log.sending.push(e.sendId),
    settleSending: (e) => log.settled.push(e.sendId),
    receipt: (e) => log.receipts.push(e.sendId),
    recover: (e) => log.recovered.push(e.sendId),
  });
  return { delivery, log, outbox: createOutbox(storage, undefined, () => "owner"), clock };
}

describe("send outbox", () => {
  it("is written before the post starts and before anything else can clear the composer", async () => {
    const storage = fakeStorage();
    let outboxAtPost: string[] = [];
    const r = renderer(storage, async () => { outboxAtPost = createOutbox(storage, undefined, () => "owner").list().map((x) => x.sendId); return { ok: true }; });
    await r.delivery.submit(entry("s1"));
    expect(outboxAtPost).toEqual(["s1"]);
    expect(r.log.sending).toEqual(["s1"]);
  });

  it("leaves the outbox only when the server answered", async () => {
    const storage = fakeStorage();
    const r = renderer(storage, async () => ({ ok: true, queued: true, queueId: "q1" }));
    await r.delivery.submit(entry("s1"));
    expect(createOutbox(storage, undefined, () => "owner").list()).toEqual([]);
    expect(r.log.receipts).toEqual(["s1"]);
    expect(r.log.settled).toEqual(["s1"]);
  });

  it("a reload in the middle of a send loses nothing: the new renderer re-posts the same sendId and the text is not restored", async () => {
    const storage = fakeStorage();
    // renderer 1: the POST never answers (the page is reloaded while it is out)
    const first = renderer(storage, () => new Promise(() => {}));
    void first.delivery.submit(entry("s9"));
    expect(first.outbox.list()).toHaveLength(1);

    // renderer 2: a new page over the same storage; the server has no record yet
    const posts: string[] = [];
    const second = renderer(storage, async (e) => { posts.push(e.sendId); return { ok: true, steered: true }; });
    second.delivery.reconcile({ messageSendIds: new Set(), pendingSendIds: new Set() });
    await new Promise((r) => setTimeout(r, 0));
    expect(posts).toEqual(["s9"]);
    expect(second.log.sending).toEqual(["s9"]);
    expect(second.log.recovered).toEqual([]);
    expect(createOutbox(storage, undefined, () => "owner").list()).toEqual([]);
  });

  it("reload plus server restart: the server lost the request, the same sendId is posted again and runs once", async () => {
    const storage = fakeStorage();
    void renderer(storage, () => new Promise(() => {})).delivery.submit(entry("s2"));
    const seen = new Set<string>();
    let ran = 0;
    const serverPost = async (e: OutboxEntry) => { if (!seen.has(e.sendId)) { seen.add(e.sendId); ran++; } return { ok: true }; };
    const second = renderer(storage, serverPost);
    second.delivery.reconcile({ messageSendIds: new Set(), pendingSendIds: new Set() });
    second.delivery.reconcile({ messageSendIds: new Set(), pendingSendIds: new Set() });
    await new Promise((r) => setTimeout(r, 0));
    expect(ran).toBe(1);
  });

  it("drops what the server already holds: a message with that sendId, or a queued record", async () => {
    const storage = fakeStorage();
    const seed = createOutbox(storage, undefined, () => "owner");
    seed.add(entry("landed"));
    seed.add(entry("queued"));
    seed.add(entry("missing"));
    const post = vi.fn(async () => ({ ok: true }));
    const r = renderer(storage, post);
    r.delivery.reconcile({ messageSendIds: new Set(["landed"]), pendingSendIds: new Set(["queued"]) });
    await new Promise((x) => setTimeout(x, 0));
    expect(post).toHaveBeenCalledTimes(1);
    // H211 (b2) C3: a reconcile attempt is automatic (post's 3rd argument)
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ sendId: "missing" }), expect.anything(), true);
    expect(r.log.settled.sort()).toEqual(["landed", "missing", "queued"]);
  });

  it("tells the person only on a definitive refusal (an undrafted send; a drafted one keeps its words in its record)", async () => {
    const storage = fakeStorage();
    const refused = renderer(storage, async () => { throw Object.assign(new Error("too big"), { status: 413 }); });
    await refused.delivery.submit(entry("s3", { draft: undefined }));
    expect(refused.log.recovered).toEqual(["s3"]);
    expect(createOutbox(storage, undefined, () => "owner").list()).toEqual([]);
  });

  it("a dropped connection or a server error keeps the words, keeps the line on screen and tries again with the same sendId", async () => {
    const storage = fakeStorage();
    const results: Array<Error | object> = [new TypeError("fetch failed"), Object.assign(new Error("boom"), { status: 502 }), { ok: true }];
    const sendIds: string[] = [];
    const r = renderer(storage, async (e) => {
      sendIds.push(e.sendId);
      const next = results.shift()!;
      if (next instanceof Error) throw next;
      return next;
    });
    await r.delivery.submit(entry("s4"));
    expect(r.log.recovered).toEqual([]);
    expect(createOutbox(storage, undefined, () => "owner").list()).toHaveLength(1);
    expect(r.log.settled).toEqual([]);
    r.log.timers.shift()!();
    await new Promise((x) => setTimeout(x, 0));
    r.log.timers.shift()!();
    await new Promise((x) => setTimeout(x, 0));
    expect(sendIds).toEqual(["s4", "s4", "s4"]);
    expect(r.log.receipts).toEqual(["s4"]);
    expect(createOutbox(storage, undefined, () => "owner").list()).toEqual([]);
  });

  it("after the give-up window with no answer the words go back to the person (a resend reuses the same sendId)", async () => {
    const storage = fakeStorage();
    const clock = { now: 2_000 };
    const r = renderer(storage, async () => { throw new TypeError("offline"); }, clock);
    await r.delivery.submit(entry("s5", { at: 1_000, draft: undefined }));
    expect(r.log.recovered).toEqual([]);
    clock.now = 1_000 + OUTBOX_GIVE_UP_MS + 1;
    r.log.timers.shift()!();
    await new Promise((x) => setTimeout(x, 0));
    expect(r.log.recovered).toEqual(["s5"]);
    expect(createOutbox(storage, undefined, () => "owner").list()).toEqual([]);
  });

  it("classifies refusals: only a meant 4xx is definitive", () => {
    expect(isDefinitiveFailure(Object.assign(new Error(), { status: 409 }))).toBe(true);
    expect(isDefinitiveFailure(Object.assign(new Error(), { status: 413 }))).toBe(true);
    for (const status of [408, 425, 429, 500, 502, 503]) expect(isDefinitiveFailure(Object.assign(new Error(), { status }))).toBe(false);
    expect(isDefinitiveFailure(new TypeError("fetch failed"))).toBe(false);
  });

  it("a storage write that fails does not stop the send: it is posted and settles normally", async () => {
    const storage = { getItem: () => null, setItem: () => { throw new Error("quota"); } };
    const post = vi.fn(async () => ({ ok: true }));
    const r = renderer(storage as any, post);
    const received: string[] = [];
    await r.delivery.submit(entry("q1"), { onReceipt: (e) => { received.push(e.sendId); } });
    expect(post).toHaveBeenCalledTimes(1);
    expect(r.log.sending).toEqual(["q1"]);
    expect(received).toEqual(["q1"]);
    expect(r.log.recovered).toEqual([]);
    expect(r.outbox.list()).toEqual([]);
  });

  it("with no localStorage at all, a send is still posted, retried with the same sendId, and acknowledged", async () => {
    const posts: string[] = [];
    let first = true;
    const log = { timers: [] as Array<() => void>, receipts: [] as string[] };
    const delivery = createSendDelivery({
      outbox: createOutbox(undefined, undefined, () => "owner"),
      post: async (e) => { posts.push(e.sendId); if (first) { first = false; throw new TypeError("offline"); } return { ok: true }; },
      now: () => 2_000,
      setTimer: (fn) => { log.timers.push(fn); return 0; },
      showSending: () => {}, settleSending: () => {}, receipt: (e) => log.receipts.push(e.sendId),
      recover: () => { throw new Error("must not give the words back"); },
    });
    await delivery.submit(entry("n1"));
    expect(log.timers).toHaveLength(1);
    log.timers.shift()!();
    await new Promise((x) => setTimeout(x, 0));
    expect(posts).toEqual(["n1", "n1"]);
    expect(log.receipts).toEqual(["n1"]);
  });

  it("never evicts an unresolved send: past the cap a new send is refused and the old ones all stay", async () => {
    const storage = fakeStorage();
    const outbox = createOutbox(storage, undefined, () => "owner");
    for (let i = 0; i < MAX_OUTBOX_ENTRIES; i++) expect(outbox.add(entry(`e${i}`))).toBe("ok");
    expect(outbox.add(entry("overflow"))).toBe("full");
    expect(outbox.list()).toHaveLength(MAX_OUTBOX_ENTRIES);
    expect(outbox.has("e0")).toBe(true);
    expect(outbox.has("overflow")).toBe(false);
    expect(createOutbox(storage, undefined, () => "owner").list()).toHaveLength(MAX_OUTBOX_ENTRIES);
    // re-adding an entry it already holds is not growth
    expect(outbox.add(entry("e0"))).toBe("ok");
    // a resolved one frees room
    outbox.remove("e1");
    expect(outbox.add(entry("overflow"))).toBe("ok");
  });

  it("a full outbox hands the new send back to the composer instead of posting it", async () => {
    const storage = fakeStorage();
    const seed = createOutbox(storage, undefined, () => "owner");
    for (let i = 0; i < MAX_OUTBOX_ENTRIES; i++) seed.add(entry(`e${i}`));
    const post = vi.fn(async () => ({ ok: true }));
    const r = renderer(storage, post);
    await r.delivery.submit(entry("new"));
    expect(post).not.toHaveBeenCalled();
    expect(r.log.recovered).toEqual(["new"]);
    expect(createOutbox(storage, undefined, () => "owner").has("e0")).toBe(true);
  });

  it("a POST that never settles is abandoned by its own clock and retried with the same sendId", async () => {
    const storage = fakeStorage();
    const fires: Array<() => void> = [];
    const signals: AbortSignal[] = [];
    const sendIds: string[] = [];
    const log = { timers: [] as Array<() => void>, recovered: [] as string[] };
    const delivery = createSendDelivery({
      outbox: createOutbox(storage, undefined, () => "owner"),
      post: (e, signal) => { sendIds.push(e.sendId); if (signal) signals.push(signal); return new Promise(() => {}); },
      now: () => 2_000,
      setTimer: (fn) => { log.timers.push(fn); return 0; },
      attemptTimer: (fn) => { fires.push(fn); return () => {}; },
      showSending: () => {}, settleSending: () => {}, receipt: () => {},
      recover: (e) => log.recovered.push(e.sendId),
    });
    const done = delivery.submit(entry("h1"));
    expect(delivery.inFlight("h1")).toBe(true);
    fires[0]!();
    await done;
    expect(signals[0]!.aborted).toBe(true);
    expect(delivery.inFlight("h1")).toBe(false);
    expect(log.recovered).toEqual([]);
    expect(createOutbox(storage, undefined, () => "owner").list()).toHaveLength(1);
    expect(log.timers).toHaveLength(1); // a retry is scheduled
    log.timers.shift()!();
    await new Promise((x) => setTimeout(x, 0));
    expect(sendIds).toEqual(["h1", "h1"]);
  });

  it("the overall deadline holds even when every attempt hangs: past it the send fails with its sendId kept for a resend", async () => {
    const storage = fakeStorage();
    const clock = { now: 2_000 };
    const fires: Array<() => void> = [];
    const timers: Array<() => void> = [];
    const failed: Array<{ sendId: string; text: string }> = [];
    const delivery = createSendDelivery({
      outbox: createOutbox(storage, undefined, () => "owner"),
      post: () => new Promise(() => {}),
      now: () => clock.now,
      setTimer: (fn) => { timers.push(fn); return 0; },
      attemptTimer: (fn) => { fires.push(fn); return () => {}; },
      showSending: () => {}, settleSending: () => {}, receipt: () => {},
      recover: (e) => failed.push({ sendId: e.sendId, text: e.text }),
    });
    const first = delivery.submit(entry("h2", { at: 1_000, draft: undefined }));
    clock.now = 1_000 + OUTBOX_GIVE_UP_MS + 1;
    fires[0]!();
    await first;
    expect(failed).toEqual([{ sendId: "h2", text: "words h2" }]);
    expect(createOutbox(storage, undefined, () => "owner").list()).toEqual([]);
    expect(timers).toHaveLength(0);
  });
});

describe("r5: a reconnect that finds the accepted send runs the acknowledgement", () => {
  it("hydration during retry backoff calls the same receipt hook, so the composer stops waiting and its draft clears", async () => {
    const storage = fakeStorage();
    const post = vi.fn(async () => { throw Object.assign(new Error("offline"), { status: 503 }); });
    const r = renderer(storage, post);
    const acknowledged = vi.fn();
    await r.delivery.submit(entry("lost-ack"), { onReceipt: acknowledged });
    expect(r.outbox.has("lost-ack")).toBe(true); // in backoff, a retry is scheduled
    // the server HAD accepted it; hydration shows its line
    r.delivery.reconcile({ messageSendIds: new Set(["lost-ack"]), pendingSendIds: new Set() });
    expect(acknowledged).toHaveBeenCalledTimes(1);
    expect(createOutbox(storage, undefined, () => "owner").has("lost-ack")).toBe(false);
    expect(r.log.settled).toContain("lost-ack");
    // the scheduled retry finds nothing left to send
    for (const timer of r.log.timers.splice(0)) timer();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("a queued or refused send on the server counts too, once", async () => {
    const storage = fakeStorage();
    const r = renderer(storage, async () => { throw Object.assign(new Error("offline"), { status: 503 }); });
    const acknowledged = vi.fn();
    await r.delivery.submit(entry("held-ack"), { onReceipt: acknowledged });
    r.delivery.reconcile({ messageSendIds: new Set(), pendingSendIds: new Set(["held-ack"]) });
    r.delivery.reconcile({ messageSendIds: new Set(["held-ack"]), pendingSendIds: new Set() });
    expect(acknowledged).toHaveBeenCalledTimes(1);
  });

  /** A8: the real draft records over one Storage, reloaded as a fresh module, so these tests read the record on disk. */
  const recordsOnDisk = async () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => void values.set(k, v), removeItem: (k: string) => void values.delete(k),
      key: (i: number) => [...values.keys()][i] ?? null, get length() { return values.size; },
    };
    let chain: Promise<unknown> = Promise.resolve();
    const locks = { request: <T,>(_name: string, fn: () => T | Promise<T>): Promise<T> => { const run = chain.then(() => fn()); chain = run.catch(() => undefined); return run; } };
    const open = async () => {
      vi.resetModules();
      vi.stubGlobal("window", new EventTarget());
      vi.stubGlobal("localStorage", storage);
      vi.stubGlobal("navigator", { locks });
      const mod = await import("../lib/drafts"); mod.setDraftSubject("owner"); return mod;
    };
    const D = "bot:b1:t1";
    const drafts = await open();
    drafts.setComposerDraftText(D, "reload words");
    await new Promise((x) => setTimeout(x, 0));
    const begun = await drafts.beginDraftSend(D, { text: "reload words", att: [], mode: "chat" }, (sendId, content) => ({ sendId, kind: "bot", botId: "b1", threadId: "t1", text: content.text, at: Date.now(), attempts: 0 }));
    if (!begun.ok) throw new Error(begun.reason);
    return { storage, begun, reload: open, record: () => JSON.parse(values.get(`murage-dr2:owner:${D}`) ?? "null") };
  };

  it("after a reload (no composer hook), reconcile settles the draft record that holds the send as acked, on disk (A8)", async () => {
    const disk = await recordsOnDisk();
    const fresh = await disk.reload();
    const post = vi.fn();
    const second = createSendDelivery({
      outbox: createOutbox(disk.storage, fresh.draftJournal, () => "owner"), post, now: () => Date.now(), setTimer: () => 0,
      showSending: () => {}, settleSending: () => {}, receipt: () => {}, recover: () => {},
    });
    second.reconcile({ messageSendIds: new Set([disk.begun.sendId]), pendingSendIds: new Set() });
    await vi.waitFor(() => expect(disk.record()).toMatchObject({ text: "", last: { s: disk.begun.sendId, o: "acked" } }));
    expect(disk.record().out).toBeUndefined();
    expect(post).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("a replayed POST that succeeds with no stored hooks clears the record on disk; a drafted refusal keeps P with its words and recovers nothing (A8)", async () => {
    const ok = await recordsOnDisk();
    const recovered: string[] = [];
    const second = createSendDelivery({
      outbox: createOutbox(ok.storage, (await ok.reload()).draftJournal, () => "owner"), post: async () => ({ ok: true }), now: () => Date.now(), setTimer: () => 0,
      showSending: () => {}, settleSending: () => {}, receipt: () => {}, recover: (e) => recovered.push(e.sendId),
    });
    second.reconcile({ messageSendIds: new Set(), pendingSendIds: new Set() });
    await vi.waitFor(() => expect(ok.record()).toMatchObject({ text: "", last: { s: ok.begun.sendId, o: "acked" } }));
    expect(ok.record().out).toBeUndefined();
    const refused = await recordsOnDisk();
    const third = createSendDelivery({
      outbox: createOutbox(refused.storage, (await refused.reload()).draftJournal, () => "owner"), post: async () => { throw Object.assign(new Error("too large"), { status: 413 }); }, now: () => Date.now(), setTimer: () => 0,
      showSending: () => {}, settleSending: () => {}, receipt: () => {}, recover: (e) => recovered.push(e.sendId),
    });
    third.reconcile({ messageSendIds: new Set(), pendingSendIds: new Set() });
    await vi.waitFor(() => expect(refused.record()).toMatchObject({ text: "reload words", pin: { s: refused.begun.sendId }, last: { s: refused.begun.sendId, o: "failed" } }));
    expect(refused.record().out).toBeUndefined();
    expect(recovered).toEqual([]);
    vi.unstubAllGlobals();
  });

  it("its own sentences come from the language packs", async () => {
    const source = (await import("node:fs")).readFileSync(new URL("./send-delivery.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/"Earlier messages are still being delivered|"That took too long/);
    expect(source).toContain('t("send.outboxFull")');
    expect(source).toContain('t("send.timedOut")');
  });
});

describe("r8: the refused chip is the one surface for a send id", () => {
  it("forget removes the outbox entry for the id, and leaves an attempt in flight alone", async () => {
    const storage = fakeStorage();
    let release: () => void = () => {};
    const r = renderer(storage, () => new Promise((resolve) => { release = () => resolve({ ok: true }); }));
    const pending = r.delivery.submit(entry("send-r8-0000000000000001"));
    r.delivery.forget("send-r8-0000000000000001");
    expect(r.outbox.has("send-r8-0000000000000001")).toBe(true);
    release();
    await pending;
    const held = renderer(storage, async () => { throw Object.assign(new Error("offline"), { status: 0 }); });
    await held.delivery.submit(entry("send-r8-0000000000000002"));
    expect(held.outbox.has("send-r8-0000000000000002")).toBe(true);
    held.delivery.forget("send-r8-0000000000000002");
    expect(createOutbox(storage, undefined, () => "owner").has("send-r8-0000000000000002")).toBe(false);
  });
});

describe("r9: one resolution of a send id against a server refusal", () => {
  it("a 503 then chip reconciliation settles the composer callback and releases the frozen draft", async () => {
    const storage = fakeStorage();
    const released: string[] = [];
    const failed: string[] = [];
    const delivery = createSendDelivery({
      outbox: createOutbox(storage, undefined, () => "owner"),
      post: async () => { throw Object.assign(new Error("busy"), { status: 503 }); },
      now: () => 2_000,
      setTimer: () => 0,
      showSending: () => {},
      settleSending: () => {},
      receipt: () => {},
      recover: () => {},
      releaseRefused: (sendId) => released.push(sendId),
    });
    await delivery.submit(entry("send-r9-0000000000000001"), { onFailed: (e) => { failed.push(e.sendId); return true; } });
    expect(failed).toEqual([]);
    delivery.resolveRefused("send-r9-0000000000000001");
    expect(failed).toEqual(["send-r9-0000000000000001"]);
    expect(released).toEqual(["send-r9-0000000000000001"]);
    expect(createOutbox(storage, undefined, () => "owner").has("send-r9-0000000000000001")).toBe(false);
  });

  it("a refusal recorded while the POST is in flight stops the automatic retry after a 503", async () => {
    const storage = fakeStorage();
    const timers: Array<() => void> = [];
    const released: string[] = [];
    let fail: () => void = () => {};
    let posts = 0;
    const delivery = createSendDelivery({
      outbox: createOutbox(storage, undefined, () => "owner"),
      post: () => { posts += 1; return new Promise((_, reject) => { fail = () => reject(Object.assign(new Error("busy"), { status: 503 })); }); },
      now: () => 2_000,
      setTimer: (fn) => { timers.push(fn); return 0; },
      showSending: () => {},
      settleSending: () => {},
      receipt: () => {},
      recover: () => {},
      releaseRefused: (sendId) => released.push(sendId),
    });
    const pending = delivery.submit(entry("send-r9-0000000000000002"));
    delivery.resolveRefused("send-r9-0000000000000002");
    fail();
    await pending;
    expect(timers).toHaveLength(0);
    expect(posts).toBe(1);
    expect(released).toEqual(["send-r9-0000000000000002"]);
    expect(createOutbox(storage, undefined, () => "owner").has("send-r9-0000000000000002")).toBe(false);
    // Send again is a new attempt and posts.
    void delivery.submit(entry("send-r9-0000000000000002"));
    expect(posts).toBe(2);
  });
});

describe("r10: same send id submitted while its POST is in flight", () => {
  const make = (storage: ReturnType<typeof fakeStorage>, posts: Array<{ resolve: (v: any) => void; reject: (e: unknown) => void }>) => {
    const released: string[] = [];
    const delivery = createSendDelivery({
      outbox: createOutbox(storage, undefined, () => "owner"),
      post: () => new Promise((resolve, reject) => { posts.push({ resolve, reject }); }),
      now: () => 2_000,
      setTimer: () => 0,
      showSending: () => {},
      settleSending: () => {},
      receipt: () => {},
      recover: () => {},
      releaseRefused: (id) => released.push(id),
    });
    return { delivery, released };
  };

  it("refusal during the POST, then Send again: the original composer thaws and exactly one retry posts after the first resolves", async () => {
    const storage = fakeStorage();
    const posts: Array<{ resolve: (v: any) => void; reject: (e: unknown) => void }> = [];
    const { delivery } = make(storage, posts);
    const id = "send-r10-0000000000000001";
    const log: string[] = [];
    const first = delivery.submit(entry(id), { onFailed: () => { log.push("first-thawed"); return true; }, onReceipt: () => log.push("first-receipt") });
    delivery.resolveRefused(id); // refusal arrives during the POST
    const again = delivery.submit(entry(id), { onFailed: () => { log.push("retry-failed"); return true; }, onReceipt: () => log.push("retry-receipt") });
    expect(log).toEqual(["first-thawed"]);
    expect(posts).toHaveLength(1);
    expect(delivery.audit()).toEqual([]);
    posts[0]!.reject(Object.assign(new Error("busy"), { status: 503 }));
    await first;
    expect(posts).toHaveLength(2);
    posts[1]!.resolve({ ok: true });
    await again;
    expect(log).toEqual(["first-thawed", "retry-receipt"]);
    expect(createOutbox(storage, undefined, () => "owner").has(id)).toBe(false);
    expect(delivery.audit()).toEqual([]);
  });

  it("double click on Send again: one retry POST, every hook set settled exactly once", async () => {
    const storage = fakeStorage();
    const posts: Array<{ resolve: (v: any) => void; reject: (e: unknown) => void }> = [];
    const { delivery } = make(storage, posts);
    const id = "send-r10-0000000000000002";
    const log: string[] = [];
    const hooks = (name: string) => ({ onFailed: () => { log.push(`${name}-failed`); return true; }, onReceipt: () => log.push(`${name}-receipt`) });
    const p0 = delivery.submit(entry(id), hooks("a"));
    delivery.resolveRefused(id);
    const p1 = delivery.submit(entry(id), hooks("b"));
    const p2 = delivery.submit(entry(id), hooks("c"));
    expect(delivery.audit()).toEqual([]);
    posts[0]!.reject(Object.assign(new Error("busy"), { status: 503 }));
    await p0;
    expect(posts).toHaveLength(2);
    posts[1]!.resolve({ ok: true });
    await Promise.all([p1, p2]);
    expect(log.sort()).toEqual(["a-failed", "b-failed", "c-receipt"]);
    expect(posts).toHaveLength(2);
    expect(delivery.audit()).toEqual([]);
  });

  it("refusal observed, Send again, then the ORIGINAL 202 arrives: the resend still posts and settles from its own response", async () => {
    const storage = fakeStorage();
    const posts: Array<{ resolve: (v: any) => void; reject: (e: unknown) => void }> = [];
    const { delivery } = make(storage, posts);
    const id = "send-r10-0000000000000003";
    const log: string[] = [];
    const first = delivery.submit(entry(id), { onFailed: () => { log.push("first-thawed"); return true; }, onReceipt: () => log.push("first-receipt") });
    delivery.resolveRefused(id);
    const again = delivery.submit(entry(id), { onFailed: () => { log.push("retry-failed"); return true; }, onReceipt: () => log.push("retry-receipt") });
    posts[0]!.resolve({ ok: true, original: true }); // the delayed 202 of the original
    await first;
    expect(posts).toHaveLength(2);
    expect(log).toEqual(["first-thawed"]);
    posts[1]!.resolve({ ok: true });
    await again;
    expect(posts).toHaveLength(2);
    expect(log).toEqual(["first-thawed", "retry-receipt"]);
    expect(createOutbox(storage, undefined, () => "owner").has(id)).toBe(false);
    expect(delivery.audit()).toEqual([]);
  });
});

describe("a busy answer (DATABASE_BUSY, 503 with Retry-After) is retried with the same sendId", () => {
  const busy = (status = 503) => Object.assign(new Error("Busy for a moment, try again"), { status, body: { code: "DATABASE_BUSY", retryable: true, retryAfterSeconds: 1 } });

  it("is not a definitive failure, whatever status carries it (an older server answered 409)", () => {
    expect(isBusyRefusal(busy())).toBe(true);
    expect(isDefinitiveFailure(busy())).toBe(false);
    expect(isDefinitiveFailure(busy(409))).toBe(false);
    // an ordinary conflict is still final
    expect(isDefinitiveFailure(Object.assign(new Error("conflict"), { status: 409, body: { error: "x" } }))).toBe(true);
  });

  it("matches the busy code or any 503, and the comment says so (lane 5.4)", () => {
    expect(isBusyRefusal({ status: 503, body: {} })).toBe(true);
    expect(isBusyRefusal({ status: 200, body: { code: "DATABASE_BUSY" } })).toBe(true);
    expect(isBusyRefusal({ status: 500, body: { code: "OTHER" } })).toBe(false);
    // only the strict check needs the code itself
    expect(isDatabaseBusyAnswer({ status: 503, body: {} })).toBe(false);
    const source = readFileSync(fileURLToPath(new URL("./send-delivery.ts", import.meta.url)), "utf8");
    const at = source.indexOf("export function isBusyRefusal");
    expect(source.slice(Math.max(0, at - 700), at)).toMatch(/OR any 503/);
  });

  it("keeps the outbox entry, retries after the Retry-After, and delivers once with the same sendId", async () => {
    const storage = fakeStorage();
    const posts: string[] = [];
    let answers = 2;
    const r = renderer(storage, async (e) => { posts.push(e.sendId); if (answers-- > 0) throw busy(); return { ok: true }; });
    await r.delivery.submit(entry("s-busy"));
    expect(createOutbox(storage, undefined, () => "owner").list().map((x) => x.sendId)).toEqual(["s-busy"]); // kept, not dropped
    expect(r.log.recovered).toEqual([]);
    expect(r.log.receipts).toEqual([]);
    expect(r.log.timers).toHaveLength(1);
    r.log.timers.shift()!();
    await new Promise((res) => setTimeout(res, 0));
    expect(createOutbox(storage, undefined, () => "owner").list()).toHaveLength(1);
    r.log.timers.shift()!();
    await new Promise((res) => setTimeout(res, 0));
    expect(posts).toEqual(["s-busy", "s-busy", "s-busy"]);
    expect(createOutbox(storage, undefined, () => "owner").list()).toEqual([]);
    expect(r.log.receipts).toEqual(["s-busy"]);
    expect(r.log.recovered).toEqual([]);
  });

  it("waits the Retry-After, at least one second and at most five", () => {
    expect(busyRetryDelayMs(busy())).toBe(1_000);
    expect(busyRetryDelayMs(Object.assign(new Error("x"), { body: { retryAfterSeconds: 3 } }))).toBe(3_000);
    expect(busyRetryDelayMs(Object.assign(new Error("x"), { body: { retryAfterSeconds: 90 } }))).toBe(5_000);
    expect(busyRetryDelayMs(new Error("x"))).toBe(1_000);
  });

  it("retryWhileBusy (the senders that skip the outbox) repeats the same request while busy, then gives up, and passes any other failure straight through", async () => {
    const waits: number[] = [];
    const wait = async (ms: number) => { waits.push(ms); };
    let calls = 0;
    await expect(retryWhileBusy(async () => { if (++calls < 3) throw busy(); return "sent"; }, { wait })).resolves.toBe("sent");
    expect(calls).toBe(3);
    expect(waits).toEqual([1_000, 1_000]);
    calls = 0;
    await expect(retryWhileBusy(async () => { calls++; throw busy(); }, { tries: 3, wait })).rejects.toMatchObject({ status: 503 });
    expect(calls).toBe(3);
    calls = 0;
    await expect(retryWhileBusy(async () => { calls++; throw Object.assign(new Error("no"), { status: 403 }); }, { wait })).rejects.toMatchObject({ status: 403 });
    expect(calls).toBe(1);
  });

  it("every owner sender in the store repeats a busy send with its sendId (source check)", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("./store.tsx", import.meta.url), "utf8");
    // H211 (b2) C6: every repeat after try 1 goes through stampedRepeats (the Forget stamp check in api())
    expect(source).toContain("retryWhileBusy(stampedRepeats((stamped) => api(`/api/bots/${action.botId}/messages`");
    expect(source).toContain("void retryWhileBusy(post)");
  });

  // rc13-boot2 review (Astra High 1): an edit met by a busy answer was dropped, and the editor had already closed on its words
  it("deliverEdit repeats a busy edit under ONE sendId (Retry-After), then says sent once; past its tries it hands the failure back instead of dropping it", async () => {
    const waits: number[] = [], ids: string[] = [];
    const wait = async (ms: number) => { waits.push(ms); };
    let sent = 0, failed: unknown;
    await deliverEdit(async (sendId) => { ids.push(sendId); if (ids.length < 3) throw Object.assign(busy(), { body: { code: "DATABASE_BUSY", retryAfterSeconds: 2 } }); return { ok: true }; }, { sendId: "edit-1", onSent: () => { sent++; }, onFailed: (error) => { failed = error; } }, { wait });
    expect(ids).toEqual(["edit-1", "edit-1", "edit-1"]);
    expect(waits).toEqual([2_000, 2_000]);
    expect(sent).toBe(1);
    expect(failed).toBeUndefined();
    ids.length = 0;
    await deliverEdit(async (sendId) => { ids.push(sendId); throw busy(); }, { sendId: "edit-2", onSent: () => { sent++; }, onFailed: (error) => { failed = error; } }, { tries: 3, wait });
    expect(ids).toEqual(["edit-2", "edit-2", "edit-2"]);
    expect(sent).toBe(1);
    expect(failed).toMatchObject({ status: 503 });
  });

  // astra-boot2-r3 High 2: an unanswered edit stayed "Saving…" for ever
  it("deliverEdit gives the edit back as failed at its deadline when the server never answers, aborting the request; a late answer is ignored", async () => {
    let fire: (() => void) | undefined, deadline = 0, cancelled = false, seenSignal: AbortSignal | undefined;
    const setTimer = (fn: () => void, ms: number) => { fire = fn; deadline = ms; return () => { cancelled = true; }; };
    let answer: ((value: unknown) => void) | undefined;
    let sent = 0; const failures: unknown[] = [];
    const done = deliverEdit((_sendId, signal) => { seenSignal = signal; return new Promise((resolve) => { answer = resolve; }); },
      { sendId: "edit-3", onSent: () => { sent++; }, onFailed: (error) => { failures.push(error); } }, { setTimer });
    expect(deadline).toBe(EDIT_DEADLINE_MS);
    expect(EDIT_DEADLINE_MS).toBeLessThanOrEqual(20_000);
    fire!();
    await done;
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ status: 408 });
    expect(seenSignal!.aborted).toBe(true);
    answer!({ ok: true });
    await Promise.resolve();
    expect(sent).toBe(0);
    expect(failures).toHaveLength(1);
    expect(cancelled).toBe(true);
  });

  it("deliverEdit's deadline covers busy repeats: no repeat is posted once it has passed", async () => {
    vi.useFakeTimers();
    try {
      const ids: string[] = []; const failures: unknown[] = [];
      const done = deliverEdit(async (sendId) => { ids.push(sendId); throw busy(); }, { sendId: "edit-4", onFailed: (error) => { failures.push(error); } }, { tries: 100, deadlineMs: 2_500 });
      await vi.advanceTimersByTimeAsync(2_500);
      await done;
      const posted = ids.length;
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({ status: 408 });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(ids.length).toBe(posted);
      expect(new Set(ids)).toEqual(new Set(["edit-4"]));
    } finally { vi.useRealTimers(); }
  });

  it("deliverEdit stops on the person's Cancel: the request is aborted and neither hook runs", async () => {
    const cancel = new AbortController();
    let seenSignal: AbortSignal | undefined, sent = 0, failed = 0;
    const done = deliverEdit((_sendId, signal) => { seenSignal = signal; return new Promise(() => {}); },
      { sendId: "edit-5", onSent: () => { sent++; }, onFailed: () => { failed++; } }, { signal: cancel.signal, setTimer: () => () => {} });
    await Promise.resolve();
    cancel.abort();
    await done;
    expect(seenSignal!.aborted).toBe(true);
    expect(sent).toBe(0);
    expect(failed).toBe(0);
  });

  it("api() repeats a busy delete or settings write (PUT, PATCH, DELETE); a POST without its own sendId and a read are tried once", () => {
    for (const method of ["PUT", "PATCH", "DELETE", "delete"]) expect(busyRetriesFor(method)).toBeGreaterThan(1);
    for (const method of ["POST", "GET", undefined]) expect(busyRetriesFor(method)).toBe(1);
  });

  it("api() repeats on the server's DATABASE_BUSY answer only, never on another 503", () => {
    expect(isDatabaseBusyAnswer(busy())).toBe(true);
    expect(isDatabaseBusyAnswer(busy(409))).toBe(true);
    expect(isDatabaseBusyAnswer(Object.assign(new Error("Fixture save unavailable"), { status: 503, body: { error: "Fixture save unavailable" } }))).toBe(false);
    expect(isDatabaseBusyAnswer(Object.assign(new Error("gateway"), { status: 503 }))).toBe(false);
  });

  it("the edit goes through deliverEdit with a sendId, api() repeats by method, and the editor keeps the words until acknowledged (source check)", async () => {
    const { readFileSync } = await import("node:fs");
    const store = readFileSync(new URL("./store.tsx", import.meta.url), "utf8");
    // H211 (b2) C6: the edit's repeats go through stampedRepeats (the Forget stamp check in api())
    expect(store).toContain("void deliverEdit(stampedRepeats((stamped, sendId: string, signal: AbortSignal) => api(`/api/bots/${action.botId}/messages/${action.messageId}/edit`");
    expect(store).toContain("{ signal: action.signal });");
    expect(store).toContain("body: JSON.stringify({ text: action.text, threadId, sendId })");
    expect(store).toContain("busyTries: number = busyRetriesFor(init?.method)");
    expect(store).toContain("return api(path, init, busyTries - 1, reconnectTries, stillActive);");
    const chat = readFileSync(new URL("../components/ChatView.tsx", import.meta.url), "utf8");
    // one draft per message, one edit per message in flight, each answer keyed by its own sendId (lib/edit-drafts.test.ts)
    expect(chat).toContain("const next = beginEdit(editDraftStore.get(botId), messageId, text, newSendId());");
    expect(chat).toContain("if (!next) return;");
    expect(chat).toContain("type: \"editMessage\", botId, threadId: bot.threadId, messageId, text, sendId, signal: stop.signal,");
    expect(chat).toContain("editDraftStore.update(botId, (drafts) => editFailed(drafts, messageId, sendId, editErrorLine(error)));");
    expect(chat).toContain("editDraftStore.update(botId, (drafts) => editSent(drafts, messageId, sendId));");
    // astra-boot2-r3 High 1: drafts live in a per-bot store outside the view; switching bots reopens a waiting draft and never clears one
    expect(chat).toContain("const editDrafts = useSyncExternalStore(editDraftStore.subscribe, () => editDraftStore.get(bot.id));");
    expect(chat).toContain("setEditingId(Object.keys(editDraftStore.get(bot.id))[0] ?? null);");
    expect(chat).not.toContain("setEditDrafts(() => ({}))");
    // astra-boot2-r3 High 2: Cancel while saving aborts the delivery and leaves the words editable
    expect(chat).toContain("editDraftStore.update(botId, (drafts) => stopSaving(drafts, id));");
    expect(chat).toContain("<BubbleEditor initial={editText ?? text} saving={editSaving}");
    expect(chat).toContain("editText={editDrafts[m.id]?.text}");
  });
});

describe('L8 immutable receipt delivery', () => {
  it('F7-ML3-LOSTACK-E2E client: definitive failed receipt is passed with failure, never acknowledged as success', async () => {
    const storage = fakeStorage(); const seen = vi.fn(); let calls = 0;
    const r = renderer(storage, async () => { if (++calls === 1) throw new Error('lost acknowledgement'); return { ok: false, existing: true, threadId: 't1', receipt: { state: 'failed', attemptId: 'a', receiptRevision: 2 } }; });
    await r.delivery.submit(entry('s'), { onReceipt: seen }); r.log.timers[0](); await new Promise(resolve => setTimeout(resolve, 0));
    expect(seen).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ failure: 'failed' })); expect(r.outbox.list()).toEqual([]); expect(calls).toBe(2);
  });
  it('F7-ML3-COMPLETED-UNCHANGED GUARD: completed receipt still acknowledges', async () => {
    const seen = vi.fn(); const r = renderer(fakeStorage(), async () => ({ ok: true })); await r.delivery.submit(entry('s'), { onReceipt: seen }); expect(seen).toHaveBeenCalledWith(expect.anything(), { ok: true });
  });
  it('UI-INDEX-RELOAD: maintenance retains the exact send beyond the ordinary give-up deadline', async () => {
    const storage = fakeStorage(); const clock = { now: 2000 }; const e = entry('index', { noSteer: true } as any);
    const r = renderer(storage, async () => { throw Object.assign(new Error('indexing'), { status: 503, body: { code: 'turn_index_not_ready', accepted: false, retryAfterMs: 5000 } }); }, clock);
    await r.delivery.submit(e); clock.now += OUTBOX_GIVE_UP_MS + 1; r.log.timers[0](); await new Promise(resolve => setTimeout(resolve, 0)); expect(createOutbox(storage, undefined, () => "owner").list()).toHaveLength(1);
    const posted = vi.fn(async () => ({ ok: true })); const next = renderer(storage, posted, clock); next.delivery.reconcile({ messageSendIds: new Set(), pendingSendIds: new Set() }); await new Promise(resolve => setTimeout(resolve, 0)); expect(posted).toHaveBeenCalledWith(expect.objectContaining({ sendId: e.sendId, text: e.text, draft: e.draft, noSteer: true }), expect.anything(), true);
  });
});

it.each(['stale_action', 'stop_required', 'duplicate_confirmation_required', 'target_dismissed'])('F7-COMPOSER fences: %s is definitive and never creates a replacement chip', async code => {
  const storage = fakeStorage(); const received = vi.fn(); const failed = vi.fn(() => true);
  const r = renderer(storage, async () => { throw Object.assign(Error(code), { status: 409, body: { code } }); });
  const action = { contract: 1, actionId: 'press', threadId: 't1', sendId: 'old', attemptId: 'a', receiptRevision: 1, bindingEpoch: 1, kind: 'resend', replacementSendId: 'new', confirmDuplicate: false };
  await r.delivery.submit(entry('new', { draft: undefined, sendAction: action } as any), { onReceipt: received, onFailed: failed });
  expect(received).not.toHaveBeenCalled(); expect(failed).toHaveBeenCalledOnce(); expect(r.outbox.list()).toEqual([]); expect(r.log.timers).toEqual([]);
});
it('F7-COMPOSER-RELOAD: malformed action acknowledgement keeps the durable action for identical retry', async () => {
  const storage = fakeStorage(); const r = renderer(storage, async () => ({ ok: true }));
  const sendAction = { contract: 1, actionId: 'press', threadId: 't1', sendId: 'old', attemptId: 'a', receiptRevision: 1, bindingEpoch: 1, kind: 'resend', replacementSendId: 'new', confirmDuplicate: false };
  await r.delivery.submit(entry('new', { draft: undefined, sendAction } as any)); expect(r.outbox.list()[0]).toMatchObject({ sendAction }); expect(r.log.receipts).toEqual([]);
});
it('F7-COMPOSER durable press: storage failure prevents the action request', async () => {
  const storage = fakeStorage(); storage.setItem = () => { throw Error('quota'); }; const post = vi.fn(); const r = renderer(storage, post);
  await r.delivery.submit(entry('new', { draft: undefined, sendAction: { actionId: 'press' } } as any)); expect(post).not.toHaveBeenCalled(); expect(r.log.recovered).toEqual(['new']);
});

it("a young failed send whose give-up marker cannot be written is removed before restart can POST it", async () => {
  vi.useFakeTimers();
  try {
    const storage = fakeStorage();
    const acceptWrite = storage.setItem;
    const account = "one@example.invalid";
    const kept = {
      ...entry("young-failed", { draft: undefined, account }),
      keep: { draftId: "bot:b1:t1", text: "words young-failed" },
    };
    const open = (post: (send: OutboxEntry) => Promise<unknown>) => {
      const deps = {
        outbox: createOutbox(storage, undefined, () => account),
        keepWords: () => false,
        now: () => kept.at + 120_000,
        setTimer: setTimeout,
        showSending: () => {},
        settleSending: () => {},
        receipt: () => {},
        recover: () => {},
        post,
      };
      return createSendDelivery(deps);
    };
    const first = open(async () => {
      storage.setItem = () => { throw Error("quota"); };
      throw Object.assign(new Error("refused"), { status: 400 });
    });
    await first.submit(kept);
    const persistedBeforeRestart = storage.getItem("murage-send-outbox-1026");
    storage.setItem = acceptWrite;
    const post = vi.fn(async () => ({ ok: true }));
    open(post).reconcile({ messageSendIds: new Set(), pendingSendIds: new Set() });
    await vi.advanceTimersByTimeAsync(0);
    expect({ requests: post.mock.calls.length, persistedBeforeRestart }).toEqual({ requests: 0, persistedBeforeRestart: null });
  } finally {
    vi.useRealTimers();
  }
});

it.each([true, false])("a refused outbox rewrite gives up without a restart POST (remainder write succeeds: %s)", async restoreRemainder => {
  vi.useFakeTimers();
  try {
    const storage = fakeStorage();
    const acceptWrite = storage.setItem;
    let account: string | undefined = "one@example.invalid";
    const otherAccount = "other@example.invalid";
    const other = {
      ...entry("unrelated", { draft: undefined, account: otherAccount }),
      keep: { draftId: "bot:b2:t2", text: "words unrelated" },
    };
    createOutbox(storage, undefined, () => otherAccount).add(other);
    const remove = storage.removeItem;
    let removed = false;
    storage.removeItem = key => { remove(key); removed = true; };
    const kept = {
      ...entry("young-failed", { draft: undefined, account }),
      keep: { draftId: "bot:b1:t1", text: "words young-failed" },
    };
    let signedOut = false;
    const allowed = (owner?: string) => owner !== otherAccount || !signedOut;
    const open = (post: (send: OutboxEntry) => Promise<unknown>) => {
      const deps = {
        outbox: createOutbox(storage, undefined, () => account, {
          allowed, changed: () => {}, lock: async run => run(),
        }),
        keepWords: () => false,
        now: () => kept.at + 120_000,
        setTimer: setTimeout,
        showSending: () => {},
        settleSending: () => {},
        receipt: () => {},
        recover: () => {},
        post,
      };
      return { delivery: createSendDelivery(deps), outbox: deps.outbox };
    };
    const first = open(async () => {
      storage.setItem = (key, value) => {
        if (key === "murage-send-outbox-1026" && !(restoreRemainder && removed)) throw Error("quota");
        acceptWrite(key, value);
      };
      throw Object.assign(new Error("refused"), { status: 400 });
    });
    await first.delivery.submit(kept);
    const durable = createOutbox(storage, undefined, () => otherAccount).list().map(send => send.sendId);
    account = otherAccount;
    const inPage = first.outbox.list().map(send => send.sendId);
    let afterSignOut: string[] | undefined;
    if (!restoreRemainder) {
      signedOut = true;
      // The durable sign-out fence has already removed rows from shared storage.
      first.delivery.purgeSignedOut?.(allowed);
      signedOut = false;
      afterSignOut = first.outbox.list().map(send => send.sendId);
    }
    account = kept.account;
    storage.setItem = acceptWrite;
    const post = vi.fn(async () => ({ ok: true }));
    open(post).delivery.reconcile({ messageSendIds: new Set(), pendingSendIds: new Set() });
    await vi.advanceTimersByTimeAsync(0);
    expect({ requests: post.mock.calls.length, durable, inPage, afterSignOut }).toEqual({
      requests: 0, durable: restoreRemainder ? ["unrelated"] : [], inPage: ["unrelated"],
      afterSignOut: restoreRemainder ? undefined : [],
    });
  } finally {
    vi.useRealTimers();
  }
});

it.each([true, false])("reads again when another tab replaces a row during admission (Web Locks: %s)", async locks => {
  vi.useFakeTimers();
  vi.stubGlobal("navigator", locks ? { locks: { request: async <T>(_name: string, run: () => T) => run() } } : {});
  try {
    const storage = fakeStorage();
    const outboxKey = "murage-send-outbox-1026";
    const account = "one@example.invalid";
    const sibling = (id: string) => entry(id, { draft: undefined, account: "two@example.invalid" });
    storage.setItem(outboxKey, JSON.stringify([sibling("dismissed")]));
    const outbox = createOutbox(storage, undefined, () => account, {
      allowed: () => true, changed: () => {}, lock: draftsModule.withDraftLock,
    });
    const delivery = createSendDelivery({
      outbox, now: () => 1_000, setTimer: setTimeout,
      showSending: () => {}, settleSending: () => {}, receipt: () => {}, recover: () => {},
      post: () => new Promise(() => {}),
    });
    outbox.list();
    storage.setItem(outboxKey, JSON.stringify([sibling("earlier")]));
    const read = storage.getItem;
    let replaced = false;
    storage.getItem = key => {
      const current = read(key);
      if (key === outboxKey && !replaced) {
        replaced = true;
        storage.setItem(outboxKey, JSON.stringify([sibling("latest")]));
      }
      return current;
    };
    void delivery.submit({ ...entry("new", { draft: undefined, account }), keep: { draftId: "bot:b1:t1", text: "words new" } });
    await vi.advanceTimersByTimeAsync(0);
    const persisted = JSON.parse(read(outboxKey) ?? "[]") as OutboxEntry[];
    expect(persisted.map(send => send.sendId)).toEqual([replaced ? "latest" : "earlier", "new"]);
  } finally {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
it("keeps a sibling signed out during refused outbox recovery off disk", async () => {
  const storage = fakeStorage();
  const key = "murage-send-outbox-1026";
  const failed = { ...entry("rejected", { draft: undefined, account: "one@example.invalid" }), keep: { draftId: "bot:b1:t1", text: "rejected" } };
  const sibling = { ...failed, sendId: "sibling", account: "two@example.invalid" };
  const unrelated = { ...sibling, sendId: "unrelated", account: "three@example.invalid" };
  storage.setItem(key, JSON.stringify([sibling, unrelated]));
  const write = storage.setItem;
  const remove = storage.removeItem;
  let removed = false;
  let fenced = false;
  storage.removeItem = name => {
    remove(name);
    if (name !== key) return;
    removed = true;
  };
  const delivery = createSendDelivery({
    outbox: createOutbox(storage, undefined, () => failed.account, {
      allowed: () => true, changed: () => {}, lock: draftsModule.withDraftLock,
    }),
    keepWords: () => false, now: () => failed.at + 120_000,
    setTimer: setTimeout, showSending: () => {}, settleSending: () => {}, receipt: () => {}, recover: () => {},
    post: async () => {
      storage.setItem = (name, value) => {
        if (name === key && !removed) {
          write("murage-draft-signed-out-at", JSON.stringify({ [sibling.account]: sibling.at }));
          fenced = true;
          throw Error("quota");
        }
        write(name, value);
      };
      throw Object.assign(new Error("refused"), { status: 400 });
    },
  });
  await delivery.submit(failed);
  const durable = JSON.parse(storage.getItem(key) ?? "[]") as OutboxEntry[];
  expect({ fenced, signedOutSibling: durable.some(row => row.sendId === sibling.sendId) }).toEqual({ fenced: true, signedOutSibling: false });
  expect({ removed, durable }).toEqual({ removed: true, durable: [unrelated] });
});

describe("two quick messages in one chat (SENDORDERLOCK)", () => {
  /** Posts that are answered by hand. */
  const wired = () => {
    const posted: string[] = [], answer = new Map<string, (failure?: Error) => void>();
    const r = renderer(fakeStorage(), (e) => { posted.push(e.sendId); return new Promise((ok, fail) => answer.set(e.sendId, failure => failure ? fail(failure) : ok({ ok: true }))); });
    return { ...r, posted, answer: async (id: string, failure?: Error) => { answer.get(id)!(failure); await new Promise(done => setTimeout(done, 0)); } };
  };
  const send = (r: ReturnType<typeof wired>, id: string, over: Partial<OutboxEntry> = {}) => void r.delivery.submit(entry(id, { draft: undefined, ...over }));

  it("the second goes out when the first is answered, or refused, and another chat never waits", async () => {
    const r = wired();
    send(r, "s1"); send(r, "s2"); send(r, "s3"); send(r, "other", { threadId: "t2" });
    await new Promise(done => setTimeout(done, 20));
    expect(r.posted).toEqual(["s1", "other"]);
    await r.answer("s1");
    expect(r.posted).toEqual(["s1", "other", "s2"]);
    await r.answer("s2", Object.assign(new Error("refused"), { status: 400 }));
    expect(r.posted).toEqual(["s1", "other", "s2", "s3"]);
    expect(r.log.sending, "every line shows at once").toEqual(["s1", "s2", "s3", "other"]);
  });
  it("a message without an answer holds the next one two seconds, not longer", async () => {
    vi.useFakeTimers();
    try {
      const r = wired();
      send(r, "s1"); send(r, "s2");
      await vi.advanceTimersByTimeAsync(1_900);
      expect(r.posted).toEqual(["s1"]);
      await vi.advanceTimersByTimeAsync(200);
      expect(r.posted).toEqual(["s1", "s2"]);
    } finally { vi.useRealTimers(); }
  });
  it("a third never overtakes the second: its two seconds start when the second goes out, not while that one still waits", async () => {
    vi.useFakeTimers();
    try {
      const r = wired();
      send(r, "s1"); await vi.advanceTimersByTimeAsync(500);
      send(r, "s2"); await vi.advanceTimersByTimeAsync(10);
      send(r, "s3");
      await vi.advanceTimersByTimeAsync(2_100); // s1 is given up at 2.0 s and s2 goes out; at 2.61 s it still has no answer
      expect(r.posted).toEqual(["s1", "s2"]);
      await vi.advanceTimersByTimeAsync(1_300);
      expect(r.posted).toEqual(["s1", "s2"]);
      await vi.advanceTimersByTimeAsync(200);
      expect(r.posted, "and it is not held longer").toEqual(["s1", "s2", "s3"]);
    } finally { vi.useRealTimers(); }
  });
  it("one that waited goes out under the Forget checks, also one pressed without a stamp", async () => {
    const seen: Array<[string, boolean | undefined]> = [], answers: Array<() => void> = [];
    let stamp: string | undefined = "stamp-1";
    const delivery = createSendDelivery({
      outbox: createOutbox(fakeStorage(), undefined, () => "owner"), pressStamp: () => stamp,
      post: (e, _signal, automatic) => { seen.push([e.sendId, automatic]); return new Promise(ok => answers.push(() => ok({ ok: true }))); },
      now: () => 2_000, setTimer: () => 0, showSending: () => {}, settleSending: () => {}, receipt: () => {}, recover: () => {},
    });
    const press = (id: string) => void delivery.submit(entry(id, { draft: undefined })), next = async () => { answers.shift()!(); await new Promise(done => setTimeout(done, 0)); };
    press("s1"); press("s2"); stamp = undefined; press("s3");
    await next(); await next();
    expect(seen).toEqual([["s1", false], ["s2", true], ["s3", true]]);
  });
});
