// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, press } from "../testing/dom-harness";
import { A, B, browser, deferred, flush, id, room } from "../testing/account-drafts";
import { action, attachment, command, markers, oldBox, unsigned } from "../testing/unsigned-drafts";

let device: ReturnType<typeof browser>;
let restore: () => void;

beforeAll(() => {
  restore = installDOMHarness();
  HTMLElement.prototype.scrollIntoView ??= () => {};
  window.matchMedia ??= ((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })) as typeof window.matchMedia;
});
afterAll(() => restore());
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  device = browser();
});
afterEach(() => {
  cleanup();
  device.dispose();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "locks");
});

async function reloadText(subject: string) {
  const page = await device.open(subject);
  const text = page.text();
  page.close();
  return text;
}

it.each([true, false])("D1 both accounts keep independent drafts across reloads (Web Locks %s)", async locks => {
  if (!locks) Reflect.deleteProperty(navigator, "locks");
  const page = await device.open(A);
  await page.type("first draft");
  await page.switchTo(B);
  const initial = page.text();
  await page.type("second draft");
  page.close();
  expect([initial, await reloadText(A), await reloadText(B)]).toEqual(["", "first draft", "second draft"]);
});

it("D2 another tab's edit never replaces the current composer's words", async () => {
  const page = await device.open(B);
  await page.type("second draft");
  const other = await device.open(A);
  const before = { ...localStorage };
  await other.type("first draft");
  await page.storageChanges(before);
  expect([page.text(), other.text()]).toEqual(["second draft", "first draft"]);
});

const queued = () => Response.json({ queued: true, threadId: "main", queueId: "waiting" });

it.each(["empty", "cut"])("keeps a new chat's words when the send success body is %s", async kind => {
  device.conversation = async () => Response.json({ bot: { id: "blue", name: "Blue", threadId: "new", messages: [] } });
  const response = deferred<Response>();
  device.post = () => response.promise;
  const page = await device.open(A);
  await page.click("New chat");
  await page.type("Please keep these words");
  await page.click("Send");
  expect(device.posts).toEqual([expect.objectContaining({ text: "Please keep these words", threadId: "new" })]);
  expect(page.text()).toBe("Please keep these words");
  response.resolve(kind === "empty" ? Response.json({}, { status: 202 }) : new Response('{"ok":', { status: 202 }));
  await flush(150);
  expect(page.text()).toBe("Please keep these words");
  device.post = async () => Response.json({ ok: true, threadId: "new" }, { status: 202 });
  await flush(5_000);
  expect(device.posts).toEqual([device.posts[0], device.posts[0]]);
  expect(page.text()).toBe("");
});

it.each([
  ["slow", "stays"], ["slow", "switches"], ["slow", "reloads"], ["slow", "double-clicks"],
  ["refused", "stays"], ["refused", "switches"], ["refused", "reloads"], ["refused", "double-clicks"],
])("keeps 25 messages with %s sends when the owner %s", async (answer, nav) => {
  const botAt = (threadId: string): NonNullable<typeof device.currentBot> => ({
    id: "blue", name: "Blue", title: "", description: "", color: "orange", notifications: false, unread: false,
    threadId, messages: [], modelSelection: { instanceId: "engine", model: "fixture" },
  });
  let create = deferred<Response>();
  const openChat = vi.fn(async (threadId?: string) => {
    if (!threadId) return create.promise;
    device.currentBot = botAt(threadId);
    return Response.json({ bot: device.currentBot });
  });
  device.conversation = openChat;
  let page = await device.open(A);
  await page.type("Previous chat draft");
  await page.click("New chat");
  expect(page.text()).toBe("Previous chat draft");
  if (nav === "double-clicks") await page.click("New chat");
  expect(openChat).toHaveBeenCalledTimes(1);
  create.resolve(Response.json({ error: "create refused" }, { status: 409 }));
  await flush(150);
  expect(page.text()).toBe("Previous chat draft");
  expect(page.locked()).toBe(false);
  expect(device.posts).toHaveLength(0);

  const targets = new Map<string, { sendId: string; words: string }>();
  for (let i = 0; i < 25; i++) {
    const threadId = `new-${i}`, words = `Message ${i}`;
    create = deferred<Response>();
    await page.click("New chat");
    expect(page.locked()).toBe(true);
    device.currentBot = botAt(threadId);
    create.resolve(Response.json({ bot: device.currentBot }));
    await flush(150);

    const reply = deferred<Response>();
    device.post = () => reply.promise;
    await page.type(words);
    const before = device.posts.length;
    await page.click("Send");
    const sent = device.posts[before];
    expect(sent).toMatchObject({ threadId, text: words });
    targets.set(threadId, { sendId: sent.sendId, words });
    expect(page.text()).toBe(words);
    if (i === 0 && nav === "switches") {
      await page.click("Previous chat");
      expect(page.text()).toBe("Previous chat draft");
      await act(async () => page.dispatch({ type: "switchTask", botId: "blue", threadId }));
      await flush(150);
      expect(page.text()).toBe(words);
    }
    if (i === 0 && nav === "reloads") {
      page.close();
      page = await device.open(A);
      expect(page.text()).toBe(words);
    }
    if (answer === "slow") {
      await flush(9_000);
      expect(page.text()).toBe(words);
      const message = { id: `row-${i}`, sendId: sent.sendId, role: "user", kind: "text", text: words };
      reply.resolve(Response.json({ ok: true, threadId, message }, { status: 202 }));
      if (i === 0 && nav === "reloads") await page.frame({ kind: "message", threadId, message });
    } else reply.resolve(Response.json({ error: "send refused" }, { status: 409 }));
    await flush(150);
    expect(page.text()).toBe(answer === "slow" ? "" : words);
    expect(page.messages()).toEqual(answer === "slow" ? [words] : []);
  }
  expect(new Set(device.posts.map(p => p.sendId)).size).toBe(25);
  for (const post of device.posts) expect(targets.get(post.threadId ?? "")).toEqual({ sendId: post.sendId, words: post.text });
});

it("D3 a queued row visible to its sender disappears on account change", async () => {
  device.post = async () => queued();
  const page = await device.open(A);
  await page.type("private request");
  await page.click("Send");
  const own = page.rows();
  await page.switchTo(B);
  expect([own, page.rows()]).toEqual([[expect.stringContaining("private request")], []]);
});

it("D4 a late queue receipt cannot show A's words or erase B's edit", async () => {
  const reply = deferred<Response>();
  device.post = () => reply.promise;
  const page = await device.open(A);
  await page.type("late request");
  await page.click("Send");
  expect(device.posts.map(p => p.text)).toEqual(["late request"]);
  await page.switchTo(B);
  await page.type("keep this");
  reply.resolve(queued());
  await flush(150);
  const visible = [page.text(), page.rows()];
  page.close();
  expect([visible, await reloadText(B)]).toEqual([["keep this", []], "keep this"]);
});

async function pressDuringSave() {
  const gate = deferred<Response>();
  const save = device.save = vi.fn(() => gate.promise);
  const page = await device.open(A);
  await act(async () => page.dispatch({ type: "updateTask", botId: "blue", threadId: "main", patch: { title: "Work" } }));
  await page.type("waiting for save");
  await page.click("Send");
  expect(save).toHaveBeenCalledOnce();
  expect(device.posts).toHaveLength(0);
  expect(page.rows()).toEqual([expect.stringContaining("waiting for save")]);
  const [send] = page.drafts.draftJournal.entries();
  expect(send.text).toBe("waiting for save");
  return { page, send, finish: async () => { gate.resolve(Response.json({})); await flush(2000); } };
}

it("S1 a switch hides the held draft and Sending row before the POST", async () => {
  const { page } = await pressDuringSave();
  await page.switchTo(B);
  expect([page.text(), page.rows()]).toEqual(["", []]);
});

it("S2 the settings wait rechecks the owner before POST and resumes once on return", async () => {
  device.post = async () => Response.json({ ok: true });
  const { page, send, finish } = await pressDuringSave();
  await page.switchTo(B);
  await finish();
  const foreign = device.posts.splice(0);
  await page.switchTo(A);
  await flush(5000);
  await page.switchTo(A);
  page.close();
  const resumed = device.posts.splice(0);
  const restored = await reloadText(A);
  expect({ foreign, resumed, restored, repeated: device.posts }).toEqual({
    foreign: [], resumed: [expect.objectContaining({ text: send.text, sendId: send.sendId })], restored: "", repeated: [],
  });
});

it("S3 sign-out after the press drops the waiting send even after signing back in", async () => {
  const { page, finish } = await pressDuringSave();
  await page.signOut();
  await finish();
  page.close();
  const restored = await reloadText(A);
  expect({ posts: device.posts, restored }).toEqual({ posts: [], restored: "" });
});

it.each([true, false])("S4 recovery cannot replay A's journal under B (delayed config %s)", async delayed => {
  const first = await device.open(A);
  await first.type("recover me");
  await first.click("Send");
  const [send] = first.drafts.draftJournal.entries();
  expect(device.posts.splice(0)).toEqual([expect.objectContaining({ text: "recover me", sendId: send.sendId })]);
  first.close();
  const next = await device.open(delayed ? undefined : B);
  const initial = [next.text(), next.rows(), device.posts.splice(0)];
  if (delayed) await next.identify(B);
  const journal = next.drafts.draftJournal;
  const other = [next.text(), next.rows(), journal.entries(), journal.holds(send), device.posts.splice(0)];
  device.post = async () => Response.json({ ok: true });
  await next.switchTo(A);
  await flush(5000);
  expect({ initial, other, resumed: device.posts }).toEqual({
    initial: ["", [], []], other: ["", [], [], false, []],
    resumed: [expect.objectContaining({ text: send.text, sendId: send.sendId })],
  });
});

it("S5 a switch while Send waits on the draft lock blocks both the message and the setup answer", async () => {
  device.surface = "desktop";
  const page = await device.open(A);
  await page.type("private answer");
  const release = device.holdLock();
  await page.click("Send");
  expect([device.posts.length, device.intake.length]).toEqual([0, 0]);
  await page.switchTo(B);
  release();
  await flush(150);
  const foreign = { messages: device.posts.splice(0), answers: device.intake.splice(0) };
  await page.switchTo(A);
  await flush(5000);
  expect({ foreign, resumed: device.posts.map(p => p.text) }).toEqual({
    foreign: { messages: [], answers: [] }, resumed: ["private answer"],
  });
});

it("S6 a late message receipt cannot put the sender's words in another account's transcript", async () => {
  const reply = deferred<Response>();
  device.post = () => reply.promise;
  const page = await device.open(A);
  await page.type("private message");
  await page.click("Send");
  expect(device.posts.map(p => p.text)).toEqual(["private message"]);
  await page.switchTo(B);
  const message = { id: "posted", kind: "text", role: "user", text: "private message", sendId: device.posts[0].sendId };
  reply.resolve(Response.json({ threadId: "main", message }));
  await flush(100);
  expect([page.messages().includes(message.text), page.visible().includes(message.text), page.rows()]).toEqual([false, false, []]);
});

it.each(["bot", "group"] as const)("S7 a busy %s send waits for its owner before retrying once", async kind => {
  const page = await device.open(A, kind);
  device.post = async () => Response.json({ retryAfterSeconds: 2 }, { status: 503 });
  await page.type("retry these words");
  await page.click("Send");
  const [first] = device.posts.splice(0);
  expect(first).toMatchObject({ text: "retry these words", threadId: kind === "group" ? "other" : "main" });
  device.post = async () => Response.json({ ok: true });
  await page.switchTo(B);
  await flush(6000);
  const foreign = device.posts.splice(0);
  await page.switchTo(A);
  await flush(6000);
  expect({ foreign, resumed: device.posts }).toEqual({ foreign: [], resumed: [first] });
});

// H211 (b2) C3/C6 on this fixture: a busy send's one automatic attempt goes only on the stamp its press held and carries it; a Forget
// (a new stamp) or a Forget in flight (a null stamp) between the press and the retry leaves the words with the owner and sends nothing.
it.each([
  ["bot", "fixture-forget-stamp-1", ["fixture-forget-stamp-1"]],
  ["group", "fixture-forget-stamp-1", ["fixture-forget-stamp-1"]],
  ["bot", "fixture-forget-stamp-2", []],
  ["group", "fixture-forget-stamp-2", []],
  ["bot", null, []],
] as const)("H211 a busy %s send after the stamp reads %s retries only on its own stamp", async (kind, stamp, retried) => {
  const page = await device.open(A, kind);
  device.post = async () => Response.json({ retryAfterSeconds: 2 }, { status: 503 });
  await page.type("retry these words");
  await page.click("Send");
  const [first] = device.posts.splice(0);
  expect([first?.text, device.retries.splice(0)]).toEqual(["retry these words", [null]]);
  device.forgetStamp = stamp;
  device.post = async () => Response.json({ ok: true });
  await flush(6000);
  expect({ sent: device.posts.map(p => [p.sendId, p.text]), retries: device.retries })
    .toEqual({ sent: retried.map(() => [first!.sendId, first!.text]), retries: retried });
});

const warning = "Signing out deletes this account's drafts and unsent messages from this device. Older drafts without an account stay here.";

it("P1 a typed draft alone triggers the warning before sign-out", async () => {
  const page = await device.open(A);
  await page.type("unsent note");
  await page.click("Sign out this device");
  expect(document.body.textContent).toContain(warning);
});

it("P2 device sign-out clears only A's words in memory and on disk", async () => {
  const page = await device.open(B);
  await page.type("other note");
  await page.switchTo(A);
  await page.type("departing note");
  await page.signOut();
  const live = page.text();
  page.close();
  const retained = JSON.stringify(localStorage).includes("departing note");
  expect([live, retained, await reloadText(A), await reloadText(B)]).toEqual(["", false, "", "other note"]);
});

it.each(["reply", "goal"])("P3 sign-out removes a %s-only draft across reloads", async kind => {
  const page = await device.open(A);
  await act(async () => {
    if (kind === "reply") page.drafts.setComposerDraftReply(id, "target");
    else page.drafts.setComposerDraftMode(room, "goal");
  });
  await flush(100);
  page.close();
  const draft = kind === "reply" ? id : room;
  const next = await device.open(A);
  const before = next.drafts.readComposerDraft(draft);
  expect(kind === "reply" ? before.reply : before.mode).toBe(kind === "reply" ? "target" : "goal");
  const warned = (await next.signOut())?.includes(warning);
  const live = next.drafts.readComposerDraft(draft);
  next.close();
  const back = await device.open(A);
  const empty = { text: "", att: [], mode: "chat", held: false };
  expect([warned, live, back.drafts.readComposerDraft(draft)]).toEqual([true, empty, empty]);
});

it.each([true, false])("P4 a second tab drops even never-stored input on sign-out (Web Locks %s)", async locks => {
  if (!locks) Reflect.deleteProperty(navigator, "locks");
  const stale = await device.open(A);
  const leaving = await device.open(A);
  const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });
  await stale.type("unsaved edit");
  full.mockRestore();
  expect(stale.text()).toBe("unsaved edit");
  expect(JSON.stringify(localStorage)).not.toContain("unsaved edit");
  const before = { ...localStorage };
  await leaving.signOut();
  await stale.storageChanges(before);
  const live = stale.text();
  await act(async () => { await stale.drafts.persistDraft(id); });
  expect([live, await reloadText(A)]).toEqual(["", ""]);
});

it.each([
  { type: "deleteTask", botId: "blue", threadId: "main" },
  { type: "deleteBot", botId: "blue", source: "local", attempt: "delete" },
  { type: "deleteGroupTask", groupId: "green", threadId: "other" },
  { type: "deleteGroup", groupId: "green" },
] as const)("X1 $type deletes both accounts' drafts and spares unrelated words", async action => {
  const [gone, kept] = "groupId" in action ? [room, id] : [id, room];
  const page = await device.open(A);
  for (const [subject, words] of [[A, "first note"], [B, "second note"]]) {
    await page.switchTo(subject);
    await act(async () => {
      page.drafts.setComposerDraftText(gone, words);
      page.drafts.setComposerDraftText(kept, "unrelated");
    });
    await flush(100);
  }
  // Count both removals. Empty after reload alone also passes if B overwrote A before deletion.
  const known = ["first note", "second note"];
  const stored = () => known.filter(words => JSON.stringify(localStorage).includes(words));
  const before = stored();
  await act(async () => page.dispatch(action));
  await flush(100);
  page.close();
  const left = stored();
  const removed = before.filter(words => !left.includes(words));
  const restored = [];
  for (const subject of [A, B]) {
    const back = await device.open(subject);
    restored.push([back.drafts.readComposerDraft(gone).text, back.drafts.readComposerDraft(kept).text]);
    back.close();
  }
  expect({ removed, left, restored }).toEqual({ removed: known, left: [], restored: [["", "unrelated"], ["", "unrelated"]] });
});

const owned = (subject: string, chat = id) => "murage-dr2:" + subject + ":" + chat;
// Read either real writer's output when damaging a saved attempt on the two versions.
const diskKey = (subject: string, chat: string) => localStorage.getItem(owned(subject, chat)) ? owned(subject, chat) : "murage-draft:" + chat;
const fence = "murage-draft-signed-out-at";
const oldRecord = "murage-draft:" + id;
const get = (key: string) => JSON.parse(localStorage.getItem(key) ?? "null");
const put = (key: string, value: unknown) => localStorage.setItem(key, JSON.stringify(value));
const plain = { v: 3, n: 1, text: "hidden text", mode: "chat", att: [] };
const empty = { text: "", att: [], mode: "chat", held: false };
const emptyOwnedView = { ...empty, calendarStarter: undefined, questionHandle: undefined };
const notice = /older drafts.*device.*copy.*check.*chat/i;
const atRisk = /not saved|unsaved|couldn.t save|could not save|can.t save/i;
type Page = Awaited<ReturnType<typeof device.open>>;

it.each([10, 1000])("D5 first render in a shared room selects the complete pair among %i records", async n => {
  for (let i = 0; i < n; i++) put(owned(B, "group:green:other" + i), plain);
  const page = await device.open(A, "group", "full");
  await page.type("first draft");
  await page.click("Reply");
  await page.click("Goal");
  const first = page.current();
  await page.switchTo(B);
  const foreign = page.current();
  await page.type("second draft");
  device.email = "changed@example.invalid";
  await page.switchTo(A);
  const resumed = page.current();
  const leak = page.commits.some(c => c.owner === B && (c.text === "first draft" || c.visible.includes("picked reply")));
  page.close();
  const back = await device.open(A, "group");
  const restored = back.current();
  await back.switchTo(B);
  const mine = { ...empty, text: "first draft", reply: "target", mode: "goal" };
  expect({ first, foreign, resumed, restored, leak, other: back.current() }).toEqual({
    first: mine, foreign: empty, resumed: mine, restored: mine, leak: false, other: { ...empty, text: "second draft" },
  });
});

it("D6 removal in another subject and resume cannot clear this draft", async () => {
  const page = await device.open(A);
  await page.type("keep this");
  const other = await device.open(B);
  await other.type("discard this");
  const before = { ...localStorage };
  await other.type("");
  await page.storageChanges(before);
  await page.reconnect();
  expect([page.text(), await reloadText(A), await reloadText(B)]).toEqual(["keep this", "keep this", ""]);
});

it.each(["record", "bot only", "text map", "attachment map", "mode map", "pin map", "pin", "out", "later", "reply", "goal"])(
  "L1 %s stays private on first open, sign-out and restored profiles", async kind => {
    const entry = { ...action("hidden send"), text: "hidden text" };
    const pin = { s: entry.sendId, fp: "hidden fingerprint", at: entry.at };
    const sources: Record<string, [string, unknown]> = {
      record: [oldRecord, plain],
      "bot only": ["murage-draft:bot:blue", plain],
      "text map": ["murage-drafts", { [id]: "hidden text" }],
      "attachment map": ["murage-draft-attachments", { [id]: [attachment] }],
      "mode map": ["murage-draft-channel-modes", { [id]: "goal" }],
      "pin map": ["murage-draft-send-ids", { [id]: entry.sendId }],
      pin: [oldRecord, { ...plain, pin }],
      out: [oldRecord, { ...plain, pin, out: { a: "attempt", fp: pin.fp, entry }, later: [attachment] }],
      later: [oldRecord, { ...plain, text: "", later: [attachment] }],
      reply: [oldRecord, { ...plain, text: "", reply: "hidden reply" }],
      goal: [oldRecord, { ...plain, text: "", mode: "goal" }],
    };
    const [key, value] = sources[kind];
    put(key, value);
    const original = localStorage.getItem(key);
    const views = [];
    // A record with no words, no file and nothing in flight shows no line (owner decision, 24 Dec).
    const shown = !["mode map", "pin map", "reply", "goal"].includes(kind);
    for (const subject of [B, A, B]) {
      const page = await device.open(subject);
      views.push([page.current(), notice.test(page.visible()), /hidden/.test(JSON.stringify(page.commits)), localStorage.getItem(key)]);
      if (subject === A) await page.signOut();
      page.close();
    }
    const previous = await device.open(A);
    const before = { ...localStorage };
    localStorage.setItem(key, " " + original);
    await previous.storageChanges(before);
    await previous.reconnect();
    const event = [previous.current(), notice.test(previous.visible()), localStorage.getItem(key)];
    previous.close();
    const copies = Object.keys(localStorage).filter(k => k !== key && (k.startsWith("murage-dr2:") || k.startsWith("murage-draft:")));
    expect({ views, copies, event, posts: device.posts, lookups: device.lookups }).toEqual({
      views: Array(3).fill([empty, shown, false, original]), copies: [], event: [empty, shown, " " + original], posts: [], lookups: [],
    });
  },
);

it.each(["before", "after"])("L2 a late old tab write %s sign-out stays private on storage event and re-upgrade", async when => {
  const page = await device.open(A);
  if (when === "after") await page.signOut();
  const before = { ...localStorage };
  put(oldRecord, plain);
  await page.storageChanges(before);
  const event = [page.text(), notice.test(page.visible()), page.visible().includes(plain.text)];
  if (when === "before") await page.signOut();
  page.close();
  const first = await reloadText(B);
  put(oldRecord, { ...plain, text: "rollback words" });
  const restored = [await reloadText(A), await reloadText(B)];
  expect({ event, first, restored, old: get(oldRecord)?.text, posts: device.posts }).toEqual({
    event: ["", true, false], first: "", restored: ["", ""], old: "rollback words", posts: [],
  });
});

it.each(markers)("L3 %s never becomes a message, lookup or retry on startup and reconnect", async marker => {
  const row = unsigned(marker);
  put(oldBox, [row]);
  const page = await device.open(B);
  const first = [page.rows(), page.current(), notice.test(page.visible())];
  const before = { ...localStorage };
  const later = unsigned(marker, "late");
  put(oldBox, [row, later]);
  await page.storageChanges(before);
  await page.switchTo(A);
  await page.reconnect();
  await flush(6000);
  await page.signOut();
  page.close();
  const restored = await reloadText(B);
  expect([first, restored, device.posts, device.lookups, get(oldBox), get(oldRecord)]).toEqual([
    [[], empty, true], "", [], [], [row, later], null,
  ]);
});

// H211 (b2) C7: an entry kept with no Forget stamp (a 1.0.25 outbox) never goes by itself; one stamped at its press still delivers once.
it.each([
  ["stamped at its press", "fixture-forget-stamp-1", true],
  ["kept from 1.0.25 with no stamp", undefined, false],
] as const)("L4 old email-stamped work %s delivers once only with its stamp, beside hidden rows without rewriting them", async (_, forgetStamp, delivers) => {
  device.email = "member@example.invalid";
  const entry = { ...action(), account: device.email, ...(forgetStamp ? { forgetStamp } : {}) };
  const rows = [...markers.map(marker => unsigned(marker)), { invalid: true }];
  put(oldBox, [entry, ...rows]);
  device.post = async () => Response.json({ ok: true });
  const page = await device.open(A);
  await page.reconnect();
  page.close();
  await reloadText(B);
  expect([device.posts.map(p => p.sendId), get(oldBox)]).toEqual([delivers ? [entry.sendId] : [], rows]);
});

it("L5 owner paste at the caret occurs once across hold, reload and settlement", async () => {
  const page = await device.open(A);
  await page.type("one three");
  const before = { ...localStorage };
  put(oldRecord, { ...plain, text: "two" });
  await page.storageChanges(before);
  const initial = page.text();
  page.field().setSelectionRange(4, 4);
  await page.paste("two ");
  const pasted = page.text();
  const automatic = device.posts.splice(0);
  await page.click("Send");
  const first = device.posts.splice(0);
  page.close();
  const back = await device.open(A);
  const held = [back.text(), back.locked()];
  await back.paste("two ");
  back.close();
  device.post = async () => Response.json({ ok: true });
  const settled = [await reloadText(A), await reloadText(A)];
  expect({ initial, pasted, automatic, first, held, settled, old: get(oldRecord)?.text, attempts: device.posts }).toEqual({
    initial: "one three", pasted: "one two three", automatic: [], first: [expect.objectContaining({ text: "one two three" })],
    held: ["one two three", true], settled: ["", ""], old: "two", attempts: [first[0], first[0]],
  });
});

function speech() {
  let transcript: (line: { session: string; text: string }) => void;
  let session = "";
  const start = vi.fn(async (arg: { session: string }) => { session = arg.session; });
  const stop = vi.fn(async () => {});
  vi.stubGlobal("muragebox", {
    platform: "darwin", speechStart: start, speechStop: stop,
    onDictationTranscript: (listener: typeof transcript) => { transcript = listener; return () => {}; },
    onDictationEnd: () => () => {},
  });
  return { start, stop, say: (text: string) => act(async () => { if (session) transcript({ session, text }); }) };
}

async function prefill() {
  const { prefillBotChat } = await import("../lib/compose-link");
  await act(async () => prefillBotChat({ botId: "blue", threadId: "main" }, "retry question"));
  await flush(100);
}

it.each(["input", "paste", "Reply", "Goal", "dictation", "upload", "prefill", "Send"])(
  "W1 %s waits for the profile and can be retried after config", async kind => {
    const voice = kind === "dictation" ? speech() : undefined;
    const page = await device.open(undefined, kind === "Goal" ? "group" : "bot", kind === "Send" ? "compact" : "full");
    const tryInput = async () => {
      switch (kind) {
        case "input": await page.type("typed"); break;
        case "paste": await page.paste("words ".repeat(200)); break;
        case "Reply": await page.click("Reply"); break;
        case "Goal": await page.click("Finish together"); break;
        case "dictation":
          await act(async () => page.root.querySelector<HTMLButtonElement>('[title="Dictate"]')?.click());
          await voice!.say("spoken");
          break;
        case "upload": await page.upload(); break;
        case "prefill": await prefill(); break;
        case "Send": await page.type("request"); await page.click("Send"); break;
      }
    };
    await tryInput();
    const waiting = [page.text(), page.current().att, page.current().reply, page.current().mode, device.posts.length,
      device.upload.mock.calls.length, voice?.start.mock.calls.length ?? 0, page.commits.every(c => c.locked),
      /wait|loading|connecting|account|draft/i.test(page.visible())];
    await page.identify(A);
    const ready = [page.text(), page.locked()];
    await tryInput();
    const current = page.current();
    const result = {
      input: page.text() === "typed", paste: current.att.length === 1, Reply: current.reply === "target",
      Goal: current.mode === "goal", dictation: page.text() === "spoken", upload: current.att.length === 1,
      prefill: page.text() === "retry question", Send: device.posts.length === 1,
    }[kind];
    expect({ waiting, ready, result }).toEqual({ waiting: ["", [], undefined, "chat", 0, 0, 0, true, true], ready: ["", false], result: true });
  },
);

it.each(["empty", "saved", "held"])("W2 no editable frame until the %s state is known, including restart", async state => {
  if (state !== "empty") {
    const page = await device.open(A);
    await page.type("stored words");
    if (state === "held") await page.click("Send");
    page.close();
  }
  const next = await device.open();
  await next.type("premature");
  const waiting = [next.text(), next.commits.every(c => c.locked)];
  await next.identify(A);
  const known = [next.text(), next.locked()];
  next.close();
  const words = state === "empty" ? "" : "stored words";
  expect([waiting, known, await reloadText(A), JSON.stringify(localStorage).includes("premature")]).toEqual([
    ["", true], [words, state === "held"], words, false,
  ]);
});

function refuseRead(key: string) {
  const read = Storage.prototype.getItem;
  return vi.spyOn(Storage.prototype, "getItem").mockImplementation(name => {
    if (name === key) throw new DOMException("unavailable");
    return read.call(localStorage, name);
  });
}

it.each(["fence", "record", "malformed", "missing subject"])("W3 %s cannot be treated as an empty draft", async kind => {
  const first = await device.open(A);
  await first.type("do not replace");
  first.close();
  const key = owned(A);
  if (kind === "malformed") localStorage.setItem(key, "{");
  const before = localStorage.getItem(key);
  const refused = ["record", "fence"].includes(kind) ? refuseRead(kind === "record" ? key : fence) : null;
  device.email = "member@example.invalid";
  const page = await device.open(A);
  if (kind === "missing subject") await page.switchTo("");
  await page.type("replace");
  await page.click("Send");
  refused?.mockRestore();
  expect([page.locked(), page.text(), /account|wait|loading|draft|read/i.test(page.visible()), device.posts, localStorage.getItem(key)])
    .toEqual([true, "", true, [], before]);
});

function refuseWrites() {
  const write = Storage.prototype.setItem;
  return vi.spyOn(Storage.prototype, "setItem").mockImplementation((key, value) => {
    if (key.startsWith("murage-dr2:") || key.startsWith("murage-draft:")) throw new DOMException("full", "QuotaExceededError");
    write.call(localStorage, key, value);
  });
}

it.each(["quota", "competing edit"])("W4 %s leaves pending words copyable with a persistent warning and no unseen send", async reason => {
  const page = await device.open(A);
  await page.type("saved");
  const other = await device.open(A);
  const blocked = refuseWrites();
  await page.type("pending note");
  await flush(6000);
  const warning = atRisk.test(page.visible());
  const leave = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(leave);
  blocked.mockRestore();
  if (reason === "competing edit") {
    const before = { ...localStorage };
    await other.type("newer note");
    await page.storageChanges(before);
    await page.click("Send");
  }
  const pending = page.text();
  const conflict = atRisk.test(page.visible());
  await page.switchTo(B);
  const foreign = [page.text(), atRisk.test(page.visible())];
  await page.switchTo(A);
  await page.reconnect();
  const disk = await reloadText(A);
  expect({ warning, leave: leave.defaultPrevented, pending, conflict, foreign, posts: device.posts, disk, live: page.text() }).toEqual({
    warning: true, leave: true, pending: "pending note", conflict: true, foreign: ["", false], posts: [],
    disk: reason === "quota" ? "pending note" : "newer note", live: "pending note",
  });
});

it("S8 surface resolution after switching cannot publish the setup reply", async () => {
  device.surface = "desktop";
  const gate = deferred<void>();
  device.surfaceWait = gate.promise;
  const page = await device.open(A);
  await page.type("private answer");
  await page.click("Send");
  expect(device.posts.map(p => p.text)).toEqual(["private answer"]);
  expect(device.intake).toEqual([]);
  await page.switchTo(B);
  gate.resolve();
  await flush(200);
  expect(device.intake).toEqual([]);
});

function sendCommand(page: Page) {
  return act(async () => page.dispatch({
    type: "sendEngineCommand", botId: "blue", threadId: "main", ...command, sendId: "selected", text: "private command",
  }));
}

it("S9 command dispatch rechecks ownership at the end of a thread write", async () => {
  const page = await device.open(A);
  const save = deferred<Response>();
  device.save = () => save.promise;
  await act(async () => page.dispatch({ type: "updateTask", botId: "blue", threadId: "main", patch: { title: "Work" } }));
  await sendCommand(page);
  await flush(100);
  expect(device.posts).toHaveLength(0);
  await page.switchTo(B);
  save.resolve(Response.json({}));
  await flush(2000);
  const foreign = [page.rows(), device.posts.splice(0)];
  await page.switchTo(A);
  await flush(5000);
  expect([foreign, device.posts]).toEqual([[[], []], [{ ...command, sendId: "selected", threadId: "main" }]]);
});

it.each(["missing", "different"])("S10 a %s owner on a stored attempt fails closed without rewriting it", async kind => {
  const first = await device.open(A);
  await first.type("private message");
  await first.click("Send");
  first.close();
  const key = diskKey(A, id);
  const record = get(key);
  if (kind === "missing") delete record.out.entry.account;
  else record.out.entry.account = B;
  put(key, record);
  device.posts.length = 0;
  const page = await device.open(A);
  await page.reconnect();
  expect([page.text(), page.rows(), page.drafts.draftJournal.entries(), device.posts, get(key)]).toEqual(["", [], [], [], record]);
});

it.each(["ack", "edited", "failure", "refusal", "cancelled", "later upload"])(
  "S11 late %s settles only the original attempt and preserves the exact remainder", async outcome => {
    const reply = deferred<Response>();
    device.post = () => reply.promise;
    const page = await device.open(A);
    await page.type("sent words");
    await page.click("Send");
    const [post] = device.posts;
    expect(post.text).toBe("sent words");
    const key = diskKey(A, id);
    if (outcome === "edited") {
      const before = { ...localStorage };
      put(key, { ...get(key), text: "changed elsewhere" });
      await page.storageChanges(before);
    }
    if (outcome === "later upload") {
      await act(async () => { await page.drafts.appendComposerDraftAttachments(id, [attachment]); });
      expect(get(key).later).toEqual([attachment]);
    }
    await page.switchTo(B);
    await page.type("other draft");
    const otherBefore = localStorage.getItem(owned(B));
    reply.resolve(outcome === "failure" ? Response.json({ error: "not accepted" }, { status: 400 })
      : Response.json({ ok: true, threadId: "main", cancelled: outcome === "cancelled", failure: outcome === "refusal" ? "refused" : undefined }));
    await flush(200);
    const foreign = [page.text(), page.rows(), page.visible().includes("not accepted")];
    const other = page.current();
    page.close();
    const back = await device.open(A);
    const remainder = back.current();
    back.close();
    const otherBack = await device.open(B);
    const text = outcome === "edited" ? "changed elsewhere" : ["failure", "cancelled"].includes(outcome) ? "sent words" : "";
    const otherExpected = { ...emptyOwnedView, text: "other draft", questionHandle: "none" };
    expect([foreign, otherBack.text(), remainder, device.posts, other, otherBack.current()]).toStrictEqual([
      ["other draft", [], false], "other draft",
      { ...emptyOwnedView, text, questionHandle: text ? "none" : undefined, att: outcome === "later upload" ? [attachment] : [] },
      [post], otherExpected, otherExpected,
    ]);
    expect(otherBefore).not.toBeNull();
    expect(localStorage.getItem(owned(B))).toBe(otherBefore);
  },
);

it.each([true, false])("S11 a late routed send (ack %s) settles only its own persisted metadata", async ack => {
  const otherDraft = { ...emptyOwnedView, text: "other plan", calendarStarter: true, questionHandle: "q.other" } as const;
  const other = await device.open(B);
  await act(async () => { other.drafts.setComposerDraftText(id, otherDraft.text, otherDraft.calendarStarter, otherDraft.questionHandle); });
  await flush(100);
  other.close();
  const otherBefore = localStorage.getItem(owned(B));
  const reply = deferred<Response>();
  device.post = () => reply.promise;
  const fetchCalls = vi.spyOn(globalThis, "fetch");
  const page = await device.open(A, "bot", "full");
  await act(async () => { page.drafts.setComposerDraftText(id, "my answer", false, "q.mine"); });
  await flush(100);
  expect(get(owned(A))).toMatchObject({ text: "my answer", questionHandle: "q.mine" });
  expect(press("Enter", page.field()).defaultPrevented).toBe(true);
  await flush(100);
  await act(async () => { await page.drafts.appendComposerDraftAttachments(id, [attachment]); });
  await page.switchTo(B);
  reply.resolve(ack ? Response.json({ ok: true, threadId: "main", questionAnswered: true }) : Response.json({ error: "not accepted" }, { status: 400 }));
  await flush(200);
  expect([page.text(), page.current(), page.rows(), localStorage.getItem(owned(B))]).toStrictEqual([
    otherDraft.text, otherDraft, [], otherBefore,
  ]);
  page.close();
  const mine = await device.open(A);
  const theirs = await device.open(B);
  expect([mine.text(), mine.current(), theirs.text(), theirs.current()]).toStrictEqual([
    ack ? "" : "my answer", { ...emptyOwnedView, text: ack ? "" : "my answer", questionHandle: ack ? undefined : "q.mine", att: [attachment] },
    otherDraft.text, otherDraft,
  ]);
  const routes = fetchCalls.mock.calls.filter(([url, init]) => init?.method === "POST" && String(url).includes("/messages"));
  expect(routes.map(([url]) => new URL(String(url), window.location.href).pathname)).toEqual(["/api/bots/blue/messages"]);
  expect(device.posts).toEqual([expect.objectContaining({ text: "my answer", questionHandle: "q.mine", threadId: "main", sendId: expect.any(String) })]);
});

it.each(["image", "transcript", "upload", "dictation", "prefill"])(
  "I1 %s completing across a switch belongs only to its starting account", async source => {
    const voice = source === "dictation" ? speech() : undefined;
    const page = await device.open(A, "bot", "full");
    const result = deferred<unknown>();
    const finish = deferred<Response>();
    let pending: Promise<unknown> | undefined;
    let release: (() => void) | undefined;
    switch (source) {
      case "image": {
        const { addImageReference } = await import("../lib/image-reference");
        pending = addImageReference({ source: { kind: "attachment", attachmentId: "image" } }, () => result.promise);
        break;
      }
      case "transcript": {
        const { shareTranscript } = await import("../lib/phone-calls");
        pending = shareTranscript(() => result.promise, "call");
        break;
      }
      case "upload":
        device.upload.mockReturnValue(finish.promise);
        await page.upload();
        expect(device.upload).toHaveBeenCalledOnce();
        break;
      case "dictation":
        await page.click("Start dictation");
        await voice!.say("partial");
        await flush(100);
        expect(page.text()).toBe("partial");
        break;
      case "prefill":
        release = device.holdLock();
        await prefill();
        break;
    }
    await page.switchTo(B);
    const before = page.current();
    await act(async () => {
      release?.();
      finish.resolve(Response.json({ path: "/data/attachments/note.zip", name: "note.zip", bytes: 1 }));
      result.resolve({ reference: { id: "image" }, attachment: {
        path: "/data/attachments/image.png", name: "image.png", bytes: 4, mime: "image/png", text: "call words",
      } });
      await pending;
    });
    if (voice) await voice.say("late speech");
    await flush(2000);
    const after = page.current();
    page.close();
    const back = await device.open(A);
    const mine = back.current();
    await back.switchTo(B);
    const expected = {
      image: { att: [expect.objectContaining({ name: "image.png" })] },
      transcript: { att: [expect.objectContaining({ text: "call words" })] },
      upload: { att: [expect.objectContaining({ name: "note.zip" })] },
      dictation: { text: "partial" }, prefill: { text: "retry question" },
    }[source];
    expect([before, after, back.current(), mine, voice?.stop.mock.calls.length, device.posts]).toEqual([
      empty, empty, empty, { ...empty, ...expected }, voice ? 1 : undefined, [],
    ]);
  },
);

async function starter() {
  const page = await device.open(A, "bot", "starter");
  await page.click("Review profile");
  await page.click("Import starter profile");
  return page;
}

it.each(["Reply", "Goal", "pending", "attachment", "held", "read error", "contention", "metadata contention", "switch", "empty"])(
  "T1 StarterProfiles checks %s inside the lock and never fills another account", async state => {
    const page = await starter();
    const suggestion = expect.stringContaining("organize the household");
    const other = state.endsWith("contention") ? await device.open(A) : undefined;
    if (state === "Reply") await page.click("Reply");
    if (state === "Goal") await act(async () => { page.drafts.setComposerDraftMode(id, "goal"); });
    if (state === "attachment") await act(async () => { await page.drafts.appendComposerDraftAttachments(id, [attachment]); });
    if (state === "held") { await page.type("mine"); await page.click("Send"); }
    await flush(100);
    const read = state === "read error" ? refuseRead(owned(A)) : null;
    const release = device.holdLock();
    const before = { ...localStorage };
    if (other) {
      if (state === "metadata contention") {
        await act(async () => { other.drafts.setComposerDraftText(id, "earlier", true, "q.earlier"); });
      } else {
        await other.type("earlier");
      }
    }
    await page.click("Open first task");
    if (state === "pending") await page.type("pending");
    if (state === "switch") await page.switchTo(B);
    release();
    await flush(200);
    if (other) await page.storageChanges(before);
    read?.mockRestore();
    const error = page.visible().includes("could not be saved");
    const live = page.current();
    const foreign = await device.open(B);
    const theirs = foreign.current();
    foreign.close();
    expect(device.posts).toEqual(state === "held" ? [expect.objectContaining({ text: "mine", questionHandle: "none", threadId: "main" })] : []);
    const mine = await device.open(A);
    const expected = {
      ...emptyOwnedView, text: state === "held" ? "mine" : state === "pending" ? "pending" : other ? "earlier"
        : state === "empty" || state === "switch" ? suggestion : "",
      ...(state === "Reply" ? { reply: "target" } : {}), mode: state === "Goal" ? "goal" : "chat",
      att: state === "attachment" ? [attachment] : [], held: state === "held",
      calendarStarter: state === "metadata contention" ? true : undefined,
      questionHandle: state === "metadata contention" ? "q.earlier" : other || state === "held" || state === "pending" ? "none" : undefined,
    };
    expect([live, mine.current(), theirs, state === "read error" && error]).toStrictEqual([
      state === "switch" ? emptyOwnedView : expected, expected, emptyOwnedView, state === "read error",
    ]);
  },
);

it("P5 a pending Reply alone in another tab warns before any deletion", async () => {
  const page = await device.open(A);
  const leaving = await device.open(A);
  const block = refuseWrites();
  await page.click("Reply");
  block.mockRestore();
  expect(page.current().reply).toBe("target");
  await leaving.click("Sign out this device");
  expect([leaving.visible().includes(warning), page.current().reply, device.deletes]).toEqual([true, "target", 0]);
});

it.each(["write fence", "remove draft", "remove command"])("P6 refusal to %s leaves a retry before reporting success", async stage => {
  const page = await device.open(A);
  await page.type("private words");
  await sendCommand(page);
  await flush(100);
  await page.click("Sign out this device");
  const { setItem, removeItem } = Storage.prototype;
  const guard = (key: string) => {
    if (stage === "write fence" ? key === fence : stage === "remove draft" ? key === owned(A)
      : localStorage.getItem(key)?.includes("private command")) throw new DOMException("unavailable");
  };
  const writes = vi.spyOn(Storage.prototype, "setItem").mockImplementation((k, v) => { guard(k); setItem.call(localStorage, k, v); });
  const deletes = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(k => { guard(k); removeItem.call(localStorage, k); });
  await page.click("Sign out");
  writes.mockRestore();
  deletes.mockRestore();
  const refused = [device.signedOut.mock.calls.length, page.visible().includes("Try again")];
  const retry = [...page.root.querySelectorAll("button")].find(button => button.textContent === "Sign out");
  if (retry) await page.click("Sign out");
  page.close();
  device.posts.length = 0;
  expect([refused, device.signedOut.mock.calls.length, device.deletes, await reloadText(A), device.posts]).toEqual([[0, true], 1, 1, "", []]);
});

function captureStorage(refuse?: (key: string, value: string) => boolean) {
  const changes: { key: string; disk: Record<string, string> }[] = [];
  const { setItem, removeItem } = Storage.prototype;
  const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation((key, value) => {
    if (refuse?.(key, value)) throw new DOMException("full", "QuotaExceededError");
    setItem.call(localStorage, key, value);
    changes.push({ key, disk: { ...localStorage } });
  });
  const remove = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(key => {
    removeItem.call(localStorage, key);
    changes.push({ key, disk: { ...localStorage } });
  });
  return () => { set.mockRestore(); remove.mockRestore(); return changes; };
}

it.each([true, false])("P7 restart after every sign-out mutation completes the fenced purge (Web Locks %s)", async locks => {
  if (!locks) Reflect.deleteProperty(navigator, "locks");
  const page = await device.open(B);
  await page.type("retained");
  await page.switchTo(A);
  await page.type("departing");
  await sendCommand(page);
  await flush(150);
  const old = unsigned("displayCommand", "previous");
  put(oldBox, [...(get(oldBox) ?? []), old]);
  const held = ["private command", "departing", "retained"].every(text => JSON.stringify(localStorage).includes(text));
  await page.click("Sign out this device");
  const stop = captureStorage();
  await page.click("Sign out");
  const snapshots = stop();
  page.close();
  const first = snapshots.findIndex(({ key, disk }) => key === fence && Number.isFinite(JSON.parse(disk[key] ?? "{}")[A]));
  const failures = [];
  for (const { key, disk } of [...snapshots, { key: "final", disk: { ...localStorage } }]) {
    localStorage.clear();
    for (const [k, value] of Object.entries(disk)) localStorage.setItem(k, value);
    device.posts.length = 0;
    const back = await device.open(A);
    const exposed = back.commits.some(c => c.text === "departing" || c.visible.includes("private command"));
    back.close();
    if (exposed || device.posts.length || JSON.stringify(localStorage).match(/departing|private command/)
      || await reloadText(B) !== "retained" || JSON.stringify(get(oldBox)) !== JSON.stringify([old])) failures.push(key);
  }
  expect([held, device.deletes, device.signedOut.mock.calls.length, first, failures]).toEqual([true, 1, 1, 0, []]);
});

it("P8 sign-out fences an upload in another tab even before a storage event", async () => {
  const first = await device.open(A, "bot", "full");
  const leaving = await device.open(A);
  const pending = deferred<Response>();
  device.upload.mockReturnValue(pending.promise);
  await first.upload();
  expect(device.upload).toHaveBeenCalledOnce();
  await leaving.signOut();
  pending.resolve(Response.json({ path: "/data/attachments/note.zip", name: "note.zip", bytes: 1 }));
  await flush(100);
  await first.reconnect();
  const back = await device.open(A);
  expect([first.current(), back.current(), JSON.stringify(localStorage).includes("note.zip")]).toEqual([empty, empty, false]);
});

it("S12 the delivery boundary independently rejects an already enumerated foreign journal", async () => {
  const sender = await device.open(A);
  await sender.type("stored words");
  await sender.click("Send");
  const current = await device.open(B);
  const { createOutbox } = await import("./send-delivery");
  const box = createOutbox(localStorage, sender.drafts.draftJournal, current.subject);
  const [send] = sender.drafts.draftJournal.entries();
  expect(send.text).toBe("stored words");
  const hidden = [box.list(), box.has(send.sendId)];
  await current.switchTo(A);
  expect([hidden, box.list()]).toEqual([[[], false], [send]]);
});

it.each(["bot", "group"] as const)("S13 a %s press has one durable source with the subject only on disk", async kind => {
  const page = await device.open(A, kind);
  await page.type("typed content");
  await page.click("Send");
  const chat = kind === "bot" ? id : room;
  const [post] = device.posts;
  const sources = Object.keys(localStorage).filter(key => localStorage.getItem(key)?.includes("typed content"));
  const record = get(owned(A, chat));
  expect([sources, record?.out?.entry, post, JSON.stringify(device.posts).includes(A)]).toEqual([
    [owned(A, chat)], expect.objectContaining({ account: A, sendId: post?.sendId, text: "typed content" }),
    expect.objectContaining({ sendId: expect.any(String), text: "typed content" }), false,
  ]);
});

it("L6 no intermediate active outbox write or quota fallback removal can lose the old array", async () => {
  const page = await device.open(A);
  const old = JSON.stringify(markers.map(marker => unsigned(marker)));
  localStorage.setItem(oldBox, old);
  const response = deferred<Response>();
  device.post = () => response.promise;
  const done = captureStorage();
  const send = { type: "send" as const, botId: "blue", threadId: "main", text: "call words", sendId: "voice",
    keep: { draftId: id, text: "call words" }, onError: () => true };
  await act(async () => page.dispatch(send));
  await flush(100);
  const writes = done();
  const active = writes.find(({ key, disk }) => disk[key]?.includes("call words"))?.key;
  const finish = captureStorage((key, value) => value.includes("call words") || key === active);
  response.resolve(Response.json({ error: "failed" }, { status: 400 }));
  await flush(200);
  const changes = finish();
  expect([device.posts.map(p => p.sendId), active && active !== oldBox,
    changes.some(({ key, disk }) => key === active && !(key in disk)),
    [...writes, ...changes].every(({ disk }) => disk[oldBox] === old), localStorage.getItem(oldBox)]).toEqual([
    ["voice"], true, true, true, old,
  ]);
});

it("L7 the update notice explains the old draft before restart without a preview", async () => {
  vi.resetModules();
  put(oldRecord, plain);
  const { UpdateBanner } = await import("../components/UpdateBanner");
  const { openUpdateCard } = await import("../lib/update-card");
  vi.stubGlobal("muragebox", { updater: { onState: (notify: (state: object) => void) => {
    notify({ status: "downloaded", version: "1.0.26", installMode: "restart" });
    return () => {};
  } } });
  openUpdateCard();
  mount(h(UpdateBanner));
  await flush(150);
  const copy = document.body.textContent ?? "";
  expect(copy).toContain("Restart");
  expect([notice.test(copy), copy.includes(plain.text), get(oldRecord)]).toEqual([true, false, plain]);
});

it("L8 a failed read of the old array warns without erasing it or blocking a new edit", async () => {
  const row = unsigned("draft");
  put(oldBox, [row]);
  const failure = refuseRead(oldBox);
  const page = await device.open(A);
  await page.type("new edit");
  const warned = /could not read|couldn.t read|unavailable|couldn.t check|can.t check/i.test(page.visible());
  failure.mockRestore();
  expect([warned, get(oldBox), get(owned(A))?.text, device.posts]).toEqual([true, [row], "new edit", []]);
});

it("S14 a refused chip owns the words once and a different account cannot see the earlier send", async () => {
  const page = await device.open(A);
  device.post = async () => Response.json({ error: "refused" }, { status: 400 });
  await page.type("try again");
  await page.click("Send");
  const [send] = device.posts;
  await page.switchTo(B);
  const other = [page.text(), page.rows()];
  await page.switchTo(A);
  await page.refused(send.sendId, send.text);
  const chips = [...page.root.querySelectorAll('[data-testid="refused-send"]')].map(node => node.parentElement?.textContent);
  expect([other, page.text(), page.rows(), chips, page.drafts.draftJournal.entries(), device.posts]).toEqual([
    ["", []], "", [], [expect.stringContaining("try again")], [], [send],
  ]);
});

it("S15 late setup refusal stays with the account that answered the question", async () => {
  device.surface = "desktop";
  const answer = deferred<Response>();
  device.answer = () => answer.promise;
  const page = await device.open(A);
  await page.type("setup words");
  await page.click("Send");
  expect(device.intake).toEqual(["setup words"]);
  await page.switchTo(B);
  answer.resolve(Response.json({ error: "refused" }, { status: 400 }));
  await flush(200);
  expect(page.visible()).not.toContain("could not be added as your answer");
});

it("D7 a clear event and resume never select an unsigned replacement", async () => {
  const page = await device.open(A);
  await page.type("gone");
  localStorage.clear();
  put(oldRecord, plain);
  await act(async () => { window.dispatchEvent(new StorageEvent("storage", { key: null, storageArea: localStorage })); });
  await page.reconnect();
  expect([page.text(), await reloadText(A), get(oldRecord)]).toEqual(["", "", plain]);
});

it("S16 a message event settling by send id alone cannot consume another subject's matching id", async () => {
  const page = await device.open(A);
  await page.type("original");
  await page.click("Send");
  const [send] = device.posts;
  const other = await device.open(B, "group");
  await other.type("unrelated");
  await other.click("Send");
  const key = diskKey(B, room);
  const record = get(key);
  record.out.entry.sendId = send.sendId;
  record.pin.s = send.sendId;
  put(key, record);
  await page.acknowledge(send.sendId);
  expect([page.text(), get(key), page.messages()]).toEqual(["", record, ["original"]]);
});

it.each(["bot", "group"] as const)("S17 offline %s recovery waits for the author after reconnect", async kind => {
  device.post = async () => { throw new TypeError("disconnected"); };
  const page = await device.open(A, kind);
  await page.type("offline");
  await page.click("Send");
  const [first] = device.posts.splice(0);
  expect(first.text).toBe("offline");
  page.close();
  device.post = async () => Response.json({ ok: true });
  const back = await device.open(B, kind);
  await back.reconnect();
  await flush(6000);
  const foreign = [back.text(), back.rows(), device.posts.splice(0)];
  await back.switchTo(A);
  await back.reconnect();
  await flush(6000);
  back.close();
  const restored = await device.open(A, kind);
  expect([foreign, device.posts, restored.text(), restored.rows()]).toEqual([["", [], []], [first], "", []]);
});

it.each(["frame", "snapshot", "before receipt", "missing subject"] as const)("D8 queue ownership survives a server %s", async source => {
  const reply = deferred<Response>();
  device.post = () => reply.promise;
  const page = await device.open(A);
  await page.type("private request");
  await page.click("Send");
  const pending = [{ queueId: "waiting", state: "queued", sendId: device.posts[0].sendId, text: "private request" }];
  if (source !== "before receipt") {
    reply.resolve(queued());
    await flush(150);
  }
  device.pendingSends = { main: pending };
  if (source === "snapshot") await page.reconnect();
  else await page.queue(pending);
  const own = page.rows();
  await page.switchTo(source === "missing subject" ? "" : B);
  const switched = page.rows();
  reply.resolve(queued());
  await flush(150);
  await page.queue(pending);
  const repeated = page.rows();
  await page.reconnect();
  const hydrated = page.rows();
  page.close();
  const other = await device.open(B);
  expect([own, switched, repeated, hydrated, other.rows(), device.posts.length]).toEqual([
    [expect.stringContaining("private request")], [], [], [], [], 1,
  ]);
});

it.each(["inspect", "run"])("S18 late /%s acknowledgement preserves words typed after returning", async label => {
  const reply = deferred<Response>();
  device.post = () => reply.promise;
  const page = await device.open(A, "bot", "full");
  await page.type("/" + label);
  await page.click("/" + label);
  if (label === "run") {
    await page.type("/run first");
    await page.click("Send message");
  }
  expect(device.posts).toEqual([expect.objectContaining({ commandHandle: "c." + "a".repeat(16) + (label === "run" ? ".0" : ".1") })]);
  await page.switchTo(B);
  await page.switchTo(A);
  await page.type("new words");
  reply.resolve(Response.json({}));
  await flush(200);
  const visible = page.text();
  page.close();
  expect([visible, await reloadText(A), device.posts.length]).toEqual(["new words", "new words", 1]);
});

it.each(["bot retry", "group retry", "bot call", "group call"])("D9 a queued %s belongs to its sender across frames and reload", async source => {
  const group = source.startsWith("group");
  const kind = group ? "group" : "bot";
  const draftId = group ? room : id;
  const threadId = group ? "other" : "main";
  const text = "private call words", sendId = crypto.randomUUID();
  if (source.endsWith("retry")) {
    put("murage-draft-failed-sends", { [draftId]: [
      { id: sendId, sendId, threadId, account: A, at: Date.now(), text, requestText: text },
    ] });
  }
  const page = await device.open(A, kind);
  device.post = async () => Response.json({ queued: true, threadId, queueId: "waiting" });
  if (source.endsWith("retry")) await page.click("Retry");
  else {
    const send = { threadId, text, sendId, keep: { draftId, text } };
    await act(async () => page.dispatch(group
      ? { type: "sendGroup", groupId: "green", ...send }
      : { type: "send", botId: "blue", ...send }));
    await flush(150);
  }
  const pending = [{ state: "queued", queueId: "waiting", text, sendId }];
  await page.queue(pending, threadId);
  const own = page.rows();
  await page.switchTo(B);
  await page.queue(pending, threadId);
  const other = page.rows();
  page.close();
  device.pendingSends = { [threadId]: pending };
  const restarted = await device.open(B, kind);
  expect([device.posts, own, other, restarted.rows()]).toEqual([
    [expect.objectContaining({ sendId, text, threadId })], [expect.stringContaining(text)], [], [],
  ]);
});

it("S19 a late message frame cannot publish the previous author's send", async () => {
  const page = await device.open(A);
  await page.type("original");
  await page.click("Send");
  const [send] = device.posts;
  await page.switchTo(B);
  await page.acknowledge(send.sendId);
  expect([page.messages(), page.visible().includes("original"), device.posts]).toEqual([
    [], false, [expect.objectContaining({ text: "original" })],
  ]);
});

it.each(["refused", "queued"])("D10 a %s row arriving before config waits for its author", async state => {
  const page = await device.open(A);
  device.post = async () => queued();
  await page.type("recover my words");
  await page.click("Send");
  const [{ sendId }] = device.posts;
  page.close();
  device.pendingSends = { main: [{ state, queueId: "waiting", sendId, text: "recover my words" }] };
  const returning = await device.open();
  const waiting = returning.visible().includes("recover my words");
  await returning.identify(A);
  await flush(200);
  expect([waiting, returning.visible().includes("recover my words"), device.posts.length]).toEqual([false, true, 1]);
});

it("W5 rapid edits without Web Locks reload only for their author and send in full", async () => {
  Reflect.deleteProperty(navigator, "locks");
  const page = await device.open(A);
  await page.type("a", 15);
  await page.type("ab");
  const visible = page.text();
  const saved = await reloadText(A);
  const foreign = await reloadText(B);
  await page.click("Send");
  await flush(150);
  expect([visible, saved, foreign, device.posts.map(post => post.text)]).toEqual(["ab", "ab", "", ["ab"]]);
});

const unsaved = "Draft not saved. Copy your words before leaving this chat.";
const draftStorageKey = `murage-dr2:${A}:${id}`;

it("keeps saving through a held key without Web Locks or a warning", async () => {
  Reflect.deleteProperty(navigator, "locks");
  const page = await device.open(A);
  const writes = vi.spyOn(Storage.prototype, "setItem");
  const text = "a".repeat(90);
  for (let length = text.length; length > 0; length--) {
    await page.type(text.slice(0, length), 30);
  }
  await flush(100);
  expect(writes.mock.calls.filter(([key]) => key === draftStorageKey).length).toBeGreaterThan(40);
  expect(JSON.parse(localStorage.getItem(draftStorageKey)!).text).toBe("a");
  expect(page.commits.some(commit => commit.visible.includes(unsaved))).toBe(false);
});

it("keeps the warning out of every paint during a 300 ms save and an Enter send", async () => {
  const page = await device.open(A);
  const unlock = device.holdLock();
  setTimeout(unlock, 300);
  await page.type("first line\nsecond line", 0);
  await flush(299);
  expect(localStorage.getItem(draftStorageKey)).toBeNull();
  await flush(1);
  expect(JSON.parse(localStorage.getItem(draftStorageKey)!).text).toBe("first line\nsecond line");
  expect(press("Enter", page.field()).defaultPrevented).toBe(true);
  await flush(100);
  expect(device.posts.map(post => post.text)).toEqual(["first line\nsecond line"]);
  expect(page.commits.some(commit => commit.visible.includes(unsaved))).toBe(false);
});

it("shows the warning as soon as storage refuses the draft, and clears on a successful write", async () => {
  const page = await device.open(A);
  const unlock = device.holdLock();
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("Storage full", "QuotaExceededError"); });
  await page.type("keep these words", 0);
  expect.soft(page.visible()).not.toContain(unsaved);
  unlock();
  await flush();
  expect(page.root.querySelector('[role="alert"]')?.textContent).toBe(unsaved);
  expect(page.text()).toBe("keep these words");
  expect(localStorage.getItem(draftStorageKey)).toBeNull();
  write.mockRestore();
  await act(async () => { expect(await page.drafts.persistDraft(id)).toBe(true); });
  expect(page.visible()).not.toContain(unsaved);
  expect(JSON.parse(localStorage.getItem(draftStorageKey)!).text).toBe("keep these words");
});

it("warns after two seconds behind a five-second lock and clears when the draft reaches storage", async () => {
  const page = await device.open(A);
  const unlock = device.holdLock();
  setTimeout(unlock, 5_000);
  await page.type("waiting for storage", 0);
  await flush(1_999);
  expect.soft(page.visible()).not.toContain(unsaved);
  await flush(1);
  expect(page.root.querySelector('[role="alert"]')?.textContent).toBe(unsaved);
  await flush(2_999);
  expect(page.visible()).toContain(unsaved);
  expect(localStorage.getItem(draftStorageKey)).toBeNull();
  await flush(1);
  expect(page.visible()).not.toContain(unsaved);
  expect(JSON.parse(localStorage.getItem(draftStorageKey)!).text).toBe("waiting for storage");
});

it("keeps the warning out of every paint while Send checks an earlier id for 1.5 seconds", async () => {
  localStorage.setItem(draftStorageKey, JSON.stringify({
    v: 3, n: 1, at: Date.now(), text: "earlier words", att: [], mode: "chat",
    pin: { s: "earlier-send", fp: "legacy", at: Date.now() },
  }));
  const page = await device.open(A);
  const lookup = vi.fn(() => new Promise<"none">(resolve => setTimeout(() => resolve("none"), 1_500)));
  page.drafts.setDraftSendLookup(lookup);
  const unlock = device.holdLock();
  await page.type("edited words", 0);
  expect(press("Enter", page.field()).defaultPrevented).toBe(true);
  unlock();
  await flush();
  expect(lookup).toHaveBeenCalledWith("main", "earlier-send", expect.any(AbortSignal), false);
  await flush(1_499);
  expect(device.posts).toHaveLength(0);
  await flush(101);
  expect(device.posts.map(post => post.text)).toEqual(["edited words"]);
  expect(page.commits.some(commit => commit.visible.includes(unsaved))).toBe(false);
});

async function pickLevel(root: ParentNode, ...selectors: string[]) {
  for (const selector of selectors) {
    const button = root.querySelector<HTMLButtonElement>(selector);
    expect(button).toBeTruthy();
    if (selector.startsWith("[data-level-confirm")) {
      expect(button!.disabled).toBe(true);
      await flush(400);
    }
    expect(button!.disabled).toBe(false);
    await act(async () => button!.click());
    if (selector === "[data-routine-level]") await act(async () => { await vi.dynamicImportSettled(); });
    await flush(50);
  }
}

it.each(["chat", "routine"])("an unconfirmed lower level in a %s keeps Send out of a second tab and a reload", async kind => {
  const older = await device.open(A);
  const gate = deferred<Response>();
  const save = device.save = vi.fn(() => gate.promise);
  device.automatic = true;
  device.routine = kind === "routine";
  const page = await device.open(A, "bot", "full");
  await page.type("keep this until confirmed");
  if (device.routine) await pickLevel(page.root, "[data-routine-level]", '[data-level-option="ask"]');
  else await pickLevel(page.root, '[data-level-toggle="full"]');
  expect(save).toHaveBeenCalledOnce();
  await page.click("Send message");
  await older.reconnect();
  page.close();
  const next = await device.open(A);
  await flush(1000);
  expect(device.posts).toEqual([]);
  expect(next.text()).toBe("keep this until confirmed");
  expect(next.locked()).toBe(false);
  gate.resolve(Response.json({}, { status: 409 }));
  await flush(100);
  expect(device.posts).toEqual([]);
});

const askFirst = { type: "updateTask", botId: "blue", threadId: "main", patch: { autoApprove: false, fullAccess: false } } as const;

it("UI-07 a message sent before a lowered level was confirmed is not posted after a reload, only by a new press", async () => {
  device.save = () => new Promise<Response>(() => {});
  device.post = async () => queued();
  const page = await device.open(A);
  await act(async () => page.dispatch(askFirst));
  await page.type("only under ask first");
  await page.click("Send");
  expect(device.posts).toEqual([]);
  page.close();
  const again = await device.open(A);
  await flush(120_000);
  await again.reconnect();
  await flush(120_000);
  expect(device.posts).toEqual([]);
  expect(again.text()).toBe("only under ask first");
  await again.click("Send");
  expect(device.posts.map(post => post.text)).toEqual(["only under ask first"]);
});

it("UI-07 in the same window the message goes by itself once the level is confirmed, also after a lost first attempt", async () => {
  const saved = deferred<Response>();
  device.save = () => saved.promise;
  let lost = true;
  device.post = async () => { if (lost) { lost = false; throw new TypeError("network"); } return queued(); };
  const page = await device.open(A);
  await act(async () => page.dispatch(askFirst));
  await page.type("goes once confirmed");
  await page.click("Send");
  expect(device.posts).toEqual([]);
  await act(async () => saved.resolve(Response.json({ task: { autoApprove: false, fullAccess: false } })));
  await flush(10_000);
  expect(device.posts.map(post => post.text)).toEqual(["goes once confirmed", "goes once confirmed"]);
});

it.each(["edit", "send-actions"])("UI-07 %s waits for a lowered level too", async kind => {
  const saved = deferred<Response>(), seen: string[] = [], inner = globalThis.fetch;
  device.save = () => saved.promise;
  const page = await device.open(A);
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).split("?")[0]!;
    if (path.endsWith("/" + kind)) seen.push(path);
    return inner(input, init);
  });
  await act(async () => page.dispatch(askFirst));
  await act(async () => page.dispatch(kind === "edit"
    ? { type: "editMessage", botId: "blue", threadId: "main", messageId: "m1", text: "changed words" }
    : { type: "resendSend", kind: "bot", subjectId: "blue", text: "again", action: { contract: 1, sendId: "s1", threadId: "main", actionId: "a1", replacementSendId: "r1" } } as unknown as Parameters<typeof page.dispatch>[0]));
  await flush(1_000);
  expect(seen).toEqual([]);
  await act(async () => saved.resolve(Response.json({ task: { autoApprove: false, fullAccess: false } })));
  await flush(100);
  expect(seen).toHaveLength(1);
});

it.each(["command", "kept"])("UI-07 a pending %s cannot be replayed by an older tab", async kind => {
  const older = await device.open(A);
  const page = await device.open(A);
  const save = deferred<Response>();
  device.save = () => save.promise;
  await act(async () => page.dispatch(askFirst));
  if (kind === "command") await sendCommand(page);
  else await act(async () => page.dispatch({ type: "send", botId: "blue", threadId: "main", text: "kept", keep: { draftId: id, text: "kept" } }));
  await older.reconnect();
  await flush(1500);
  expect(device.posts).toHaveLength(0);
  save.resolve(Response.json({ task: { autoApprove: false, fullAccess: false } }));
  await flush(1000);
  expect(device.posts).toHaveLength(1);
});

it("UI-07 a failed level change leaves the message editable without a reload", async () => {
  const page = await device.open(A);
  const save = deferred<Response>();
  device.save = () => save.promise;
  await act(async () => page.dispatch(askFirst));
  await page.type("keep this");
  await page.click("Send");
  save.resolve(Response.json({ task: { autoApprove: true, fullAccess: true } }));
  await flush(1000);
  expect(device.posts).toHaveLength(0);
  expect(page.text()).toBe("keep this");
  expect(page.locked()).toBe(false);
});

const lowerSaved = () => Response.json({ task: { autoApprove: false, fullAccess: false } });

it.each(["draft", "direct", "edit", "send-actions"])("level delivery checks Forget after a delayed %s", async kind => {
  const page = await device.open(A);
  const saved = deferred<Response>(), inner = globalThis.fetch;
  device.save = () => saved.promise;
  device.post = async () => queued();
  const posted: string[] = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST" && /\/(messages|edit|send-actions)(\?|$)/.test(String(input))) posted.push(String(input));
    return inner(input, init);
  });
  await act(async () => page.dispatch(askFirst));
  if (kind === "draft") {
    await page.type("keep in the box");
    await page.click("Send");
  } else await act(async () => page.dispatch(kind === "direct"
    ? { type: "send", botId: "blue", threadId: "main", text: "direct" }
    : kind === "edit" ? { type: "editMessage", botId: "blue", threadId: "main", messageId: "m1", text: "changed" }
    : { type: "resendSend", kind: "bot", subjectId: "blue", text: "again", action: { contract: 1, sendId: "s1", threadId: "main", actionId: "a1", replacementSendId: "r1" } } as unknown as Parameters<typeof page.dispatch>[0]));
  await flush(kind === "edit" ? 1_000 : 46_000);
  expect(posted).toEqual([]);
  device.forgetStamp = "changed";
  saved.resolve(lowerSaved());
  await flush(65_000);
  expect(posted).toEqual([]);
  if (kind === "draft") expect([page.text(), page.locked()]).toEqual(["keep in the box", false]);
});

it("level delivery gives back the draft at ten minutes and explains the failure", async () => {
  const page = await device.open(A);
  const save = deferred<Response>();
  device.save = () => save.promise;
  await act(async () => page.dispatch(askFirst));
  await page.type("still mine");
  await page.click("Send");
  await flush(600_000);
  expect([page.locked(), page.text(), page.visible()]).toEqual([false, "still mine", expect.stringContaining("Your words are still here")]);
  await page.type("changed");
  save.resolve(lowerSaved());
  await flush(65_000);
  expect([page.text(), device.posts]).toEqual(["changed", []]);
});

it.each([{ fullAccess: true }, { autoApprove: true, fullAccess: false }, { noLimits: true }])("level delivery sends immediately when raising to %j", async patch => {
  const page = await device.open(A);
  device.save = () => new Promise<Response>(() => {});
  device.post = async () => queued();
  await act(async () => page.dispatch({ ...askFirst, patch }));
  await page.type("send now");
  await page.click("Send");
  expect(device.posts.map(p => p.text)).toEqual(["send now"]);
});

it("level delivery releases the selected command after a changed Forget stamp", async () => {
  const page = await device.open(A, "bot", "full");
  const save = deferred<Response>();
  device.save = () => save.promise;
  await act(async () => page.dispatch(askFirst));
  await page.type("/run");
  await page.click("/run");
  await page.type("/run first");
  await page.click("Send message");
  expect(page.locked()).toBe(true);
  device.forgetStamp = "changed";
  await page.reconnect();
  save.resolve(lowerSaved());
  await flush(1000);
  expect([page.locked(), page.text(), device.posts]).toEqual([false, "/run first", []]);
});

it.each(["new press", "reload"])("level delivery recovers routine access after reconnect for a %s", async kind => {
  device.automatic = device.routine = true;
  device.post = async () => queued();
  const page = await device.open(A, "bot", "full");
  const inner = globalThis.fetch;
  let offline = true, reads = 0;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/api/routines")) {
      reads++;
      if (offline) return Promise.resolve(Response.json({}, { status: 503 }));
    }
    return inner(input, init);
  });
  device.save = async () => Response.json({}, { status: 400 });
  await pickLevel(page.root, "[data-routine-level]", '[data-level-option="ask"]');
  expect(reads).toBe(1);
  await page.type("routine words");
  if (kind === "reload") {
    await page.click("Send message");
    page.close();
    offline = false;
    const again = await device.open(A);
    await flush(5000);
    expect([device.posts, again.text(), again.locked()]).toEqual([[], "routine words", false]);
    return;
  }
  offline = false;
  await page.reconnect();
  expect(reads).toBeGreaterThan(1);
  await page.click("Send message");
  await flush(1000);
  expect(device.posts.map(p => p.text)).toEqual(["routine words"]);
});

it("level delivery keeps a failed lowering ahead of an unrelated task write", async () => {
  const page = await device.open(A);
  const save = deferred<Response>();
  device.save = vi.fn().mockReturnValueOnce(save.promise).mockResolvedValueOnce(Response.json({ task: { title: "Work" } }));
  await act(async () => {
    page.dispatch(askFirst);
    page.dispatch({ ...askFirst, patch: { title: "Work" } });
  });
  await page.type("pending changes");
  await page.click("Send");
  save.resolve(Response.json({}, { status: 400 }));
  await flush(1000);
  expect([device.posts, page.locked(), page.text()]).toEqual([[], false, "pending changes"]);
});

it("level delivery sends immediately when raising a routine", async () => {
  device.automatic = true;
  const inner = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).endsWith("/api/routines")
      ? Promise.resolve(Response.json({ routines: [{ id: "daily", name: "Daily", botId: "blue", threadId: "main", permissionMode: "ask" }], runs: [] }))
      : inner(input, init));
  const page = await device.open(A, "bot", "full");
  const save = device.save = vi.fn(() => new Promise<Response>(() => {}));
  await pickLevel(page.root, "[data-routine-level]", '[data-level-option="auto"]');
  expect(save).toHaveBeenCalledOnce();
  await page.type("send at once");
  await page.click("Send message");
  expect(device.posts.map(p => p.text)).toEqual(["send at once"]);
});

it.each(["draft", "command", "direct"])("level delivery never releases a %s into a different account", async kind => {
  const page = await device.open(A);
  const save = deferred<Response>();
  device.save = () => save.promise;
  await act(async () => page.dispatch(askFirst));
  if (kind === "draft") {
    await page.type("original owner");
    await page.click("Send");
  } else if (kind === "command") await sendCommand(page);
  else await act(async () => page.dispatch({ type: "send", botId: "blue", threadId: "main", text: "original owner" }));
  await page.switchTo(B);
  save.resolve(lowerSaved());
  await flush(65_000);
  expect([device.posts, page.text()]).toEqual([[], ""]);
});

it.each(["chat", "routine"])("level delivery waits for both choices in a %s", async kind => {
  const first = deferred<Response>(), second = deferred<Response>();
  const save = device.save = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  device.post = async () => queued();
  const routine = { id: "daily", name: "Daily", botId: "blue", threadId: "main", permissionMode: "ask" };
  if (kind === "routine") {
    device.automatic = true;
    device.surface = "desktop";
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/api/routines") ? Promise.resolve(Response.json({ routines: [routine], runs: [] })) : inner(input, init));
  }
  const page = await device.open(A, "bot", "full");
  if (kind === "routine") {
    await import("../components/approval/LevelConfirmCard");
    await pickLevel(document, "[data-routine-level]", '[data-level-option="full"]', '[data-level-confirm="full"] button:not([data-layer-keep])',
      "[data-routine-level]", '[data-level-option="auto"]');
  } else await act(async () => {
    page.dispatch({ ...askFirst, patch: { fullAccess: true } });
    page.dispatch({ ...askFirst, patch: { autoApprove: true, fullAccess: false } });
  });
  await page.type("only at the final level");
  await page.click("Send message");
  expect(save).toHaveBeenCalledOnce();
  const before = device.posts.length;
  first.resolve(Response.json({ task: { fullAccess: true, noLimits: false }, routine: { ...routine, permissionMode: "full" } }));
  await flush(100);
  expect(save).toHaveBeenCalledTimes(2);
  const between = device.posts.length;
  second.resolve(Response.json({ task: { autoApprove: true, fullAccess: false }, routine: { ...routine, permissionMode: "auto" } }));
  await flush(500);
  expect([before, between, device.posts.map(p => p.text), device.retries]).toEqual([0, 0, ["only at the final level"], [device.forgetStamp]]);
});

it.each(["Auto", "Full"])("level delivery refuses a higher level when the second choice of %s fails", async choice => {
  const page = await device.open(A);
  const first = deferred<Response>(), second = deferred<Response>();
  device.save = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const full = { fullAccess: true };
  await act(async () => {
    page.dispatch({ ...askFirst, patch: choice === "Auto" ? full : { noLimits: true } });
    page.dispatch({ ...askFirst, patch: choice === "Auto" ? { autoApprove: true, fullAccess: false } : full });
  });
  const task = { fullAccess: true, noLimits: choice === "Full" };
  first.resolve(Response.json({ task }));
  await flush(100);
  await page.type("never at the higher level");
  await page.click("Send");
  second.resolve(choice === "Auto" ? Response.json({}, { status: 409 }) : Response.json({ task }));
  await flush(500);
  expect([device.posts, page.locked(), page.text()]).toEqual([[], false, "never at the higher level"]);
});

it("level delivery answers desktop setup immediately and never again on a late receipt", async () => {
  device.surface = "desktop";
  const page = await device.open(A);
  const save = deferred<Response>(), receipt = deferred<Response>();
  device.save = () => save.promise;
  device.post = () => receipt.promise;
  await act(async () => page.dispatch(askFirst));
  await page.type("my setup answer");
  await page.click("Send");
  expect([device.posts, device.intake]).toEqual([[], ["my setup answer"]]);
  save.resolve(lowerSaved());
  await flush(500);
  expect([device.posts.map(p => p.text), device.retries]).toEqual([["my setup answer"], [device.forgetStamp]]);
  device.forgetStamp = "changed";
  receipt.resolve(queued());
  await flush(500);
  expect([device.posts.map(p => p.text), device.intake]).toEqual([["my setup answer"], ["my setup answer"]]);
});

it("level delivery does not post words edited by another tab while waiting", async () => {
  const page = await device.open(A);
  const save = deferred<Response>();
  device.save = () => save.promise;
  await act(async () => page.dispatch(askFirst));
  await page.type("before edit");
  await page.click("Send");
  const other = await device.open(A);
  await other.type("after edit");
  save.resolve(lowerSaved());
  await flush(500);
  expect([device.posts, other.text()]).toEqual([[], "after edit"]);
});

it("level delivery gives back a draft even if storage fills during the wait", async () => {
  const page = await device.open(A);
  device.save = () => new Promise<Response>(() => {});
  await act(async () => page.dispatch(askFirst));
  await page.type("still editable");
  await page.click("Send");
  const set = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
    if (key.startsWith(page.drafts.DRAFT_RECORD_PREFIX)) throw new DOMException("full", "QuotaExceededError");
    set.call(this, key, value);
  });
  await flush(600_000);
  expect([device.posts, page.locked(), page.text()]).toEqual([[], false, "still editable"]);
});

it("level delivery checks the original stamp on success without Web Locks", async () => {
  Reflect.deleteProperty(navigator, "locks");
  const page = await device.open(A);
  const save = deferred<Response>();
  device.save = () => save.promise;
  device.post = async () => queued();
  await act(async () => page.dispatch(askFirst));
  await page.type("confirmed");
  await page.click("Send");
  await flush(46_000);
  expect(device.posts).toHaveLength(0);
  save.resolve(lowerSaved());
  await flush(65_000);
  expect([device.retries, page.locked(), page.text()]).toEqual([[device.forgetStamp], false, ""]);
});
