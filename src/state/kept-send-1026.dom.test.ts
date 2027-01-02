// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { Call } from "../components/CallView";
import { Composer } from "../components/Composer";
import { GroupCall } from "../components/GroupCallView";
import HelpAsk from "../components/help/HelpAsk";
import { currentCall, endCall, startCall } from "../lib/call";
import { setComposerDraftReply, setComposerDraftText } from "../lib/drafts";
import { learnForgetStamp } from "../lib/forget-stamp";
import { checkSession, resetSessionForTest } from "../lib/session-check";
import { nativeHello, resetNativeShellForTest } from "../lib/native-shell";
import { RemoteSignOutCard } from "../components/RemoteSignOut";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { en } from "../locales";
import { StoreProvider, useStore, type Action, type Bot, type Group } from "./store";

const OUTBOX = "murage-send-outbox-1026";
const LINES = "murage-draft-failed-sends";
const MINUTE = 60_000;
const WORDS = "Keep these words.";
const NOTICE = "Signing out deletes this account's drafts and unsent messages from this device. Older drafts without an account stay here.";
const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
// Time passing with the stream open: a real server pings every few seconds, so the live stream never goes stale
// (live-events.ts:700 closes a source silent for LIVE_EVENTS_STALE_MS and later frames on it are dropped).
const idle = async (ms: number) => {
  for (let left = ms; left > 0; left -= 10_000) {
    await act(async () => Stream.latest.send({ kind: "ping" }));
    await flush(Math.min(10_000, left));
  }
};
const stored = () => JSON.parse(localStorage.getItem(OUTBOX) ?? "[]") as Record<string, unknown>[];
const lines = (id = draftId) => (JSON.parse(localStorage.getItem(LINES) ?? "{}")[id] ?? []) as Record<string, unknown>[];
let bot: Bot;
let group: Group;
let draftId: string;
let roomDraftId: string;
let account: string;
let otherAccount: string;
let current: string | undefined;
let currentSubject: string | undefined;
let configPending: Promise<Response> | undefined;
let surface: "remote" | "desktop";
let voiceHost: boolean;
let serial = 0;
let snapshot: unknown;
let lock: Promise<unknown>;
let rejectWrite: (key: string, value: string) => boolean;
let atWrite: (key: string, value: string) => void;
let post: () => Promise<Response>;
let posts: Array<{ path: string; body: Record<string, unknown> }>;
// H211 (b2): the Forget stamp the fixture server answers on GET /api/forget-stamp (one fixed value; null = no answer)
const FORGET_STAMP = "fixture-forget-stamp-1";
let forgetStamp: string | null;
let notes: Array<{ threadId?: string; log: Array<{ said: string; outcome: string; detail?: string }> }>;
let dispatch: (action: Action) => void;
let state: ReturnType<typeof useStore>["state"];
let view: ReturnType<typeof mount>;
let restore: () => void;

class Stream {
  static latest: Stream;
  onopen?: () => void;
  onmessage?: (event: { data: string; lastEventId: string }) => void;
  constructor() { Stream.latest = this; }
  close() {}
  send(frame: object, lastEventId = "seq:2") { this.onmessage?.({ data: JSON.stringify(frame), lastEventId }); }
}

beforeAll(() => {
  restore = installDOMHarness();
  window.matchMedia ??= ((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })) as typeof window.matchMedia;
});
afterAll(() => restore());

beforeEach(() => {
  localStorage.clear();
  serial += 1;
  bot = { id: `bot-${serial}`, name: "Fixture", threadId: `thread-${serial}`, modelSelection: { instanceId: "engine" }, messages: [] } as unknown as Bot;
  group = { id: `room-${serial}`, name: "Fixture room", threadId: `room-thread-${serial}`, memberIds: [bot.id], defaultResponder: { kind: "member", botId: bot.id }, messages: [] } as unknown as Group;
  draftId = `bot:${bot.id}:${bot.threadId}`;
  roomDraftId = `group:${group.id}:${group.threadId}`;
  account = `one-${serial}@example.invalid`;
  otherAccount = `two-${serial}@example.invalid`;
  current = account;
  currentSubject = undefined;
  configPending = undefined;
  surface = "remote";
  voiceHost = false;
  snapshot = { bots: [bot], groups: [group] };
  posts = [];
  notes = [];
  forgetStamp = FORGET_STAMP;
  post = async () => Response.json({ ok: true });
  rejectWrite = () => false;
  atWrite = () => {};
  lock = Promise.resolve();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  const set = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
    if (rejectWrite(key, value)) throw new DOMException("full", "QuotaExceededError");
    atWrite(key, value);
    set.call(this, key, value);
  });
  const original = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", { configurable: true, value: {
    request<T>(name: string, run: () => T | Promise<T>) {
      if (name !== "murage-drafts") return Promise.reject(new Error("unexpected lock"));
      const task = lock.then(run);
      lock = task.catch(() => undefined);
      return task;
    },
  } });
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    // an automatic repeat carries ?autoRetry=<stamp> (store.tsx api()); match the route on the path alone
    const route = path.split("?")[0]!;
    if (route.endsWith("/api/forget-stamp")) return Response.json({ stamp: forgetStamp });
    if (path.endsWith("/api/config")) return configPending ?? Response.json({ surface, composio: {}, ...(voiceHost ? { tts: { routes: { host: true } } } : {}), ...(current === undefined ? {} : { profile: { name: "Fixture", email: current, subject: currentSubject } }) });
    if (path.endsWith("/api/instances")) return Response.json({ instances: [] });
    if (path.endsWith("/api/routines")) return Response.json({ routines: [], runs: [] });
    if (path.endsWith("/api/webhooks")) return Response.json({ webhooks: [] });
    if (path.includes("/api/bots?view=sidebar")) return Response.json(snapshot instanceof Promise ? await snapshot : snapshot);
    if (path.endsWith("/api/calls/sessions")) return Response.json({ callId: "call-fixture" });
    if (path.endsWith("/call-fixture/ticket")) return new Promise<Response>(() => {});
    if (path.endsWith("/call-note")) notes.push(JSON.parse(String(init?.body)));
    if (path.endsWith("/voice-host")) {
      const frame = JSON.stringify({ type: "hand_down", id: "handoff", request: "host request" });
      return new Response(`data: ${frame}\n\n`, { headers: { "content-type": "text/event-stream" } });
    }
    if (path.endsWith("/session/device")) return new Response(null, { status: 204 });
    if ((route.endsWith("/messages") || route.endsWith("/send-actions") || route.endsWith("/edit") || route.endsWith("/interrupt")) && init?.method === "POST") {
      posts.push({ path, body: JSON.parse(String(init.body)) });
      return post();
    }
    return Response.json({});
  });
  return () => {
    if (original) Object.defineProperty(navigator, "locks", original);
    else Reflect.deleteProperty(navigator, "locks");
  };
});
afterEach(() => {
  chat = false;
  cleanup();
  endCall();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetNativeShellForTest();
  vi.unstubAllGlobals();
});

type ViewOptions = { room?: boolean; settings?: boolean; composer?: boolean; call?: boolean; replyTo?: Bot["messages"][number] };
/** The chat's own composer; without it, the compact one of the Today page. */
let chat = false;
function Probe({ room = false, settings = false, composer = true, call = false, replyTo }: ViewOptions) {
  ({ state, dispatch } = useStore());
  if (settings) return h(RemoteSignOutCard);
  if (call) return room ? h(GroupCall, { group, members: [bot], collapsed: true }) : h(Call, { bot, collapsed: true });
  return !composer ? null : room ? h(Composer, { group, members: [bot] }) :
    h(Composer, { bot, ...(replyTo ? { replyTo } : {}), ...(chat ? {} : { compact: { placeholder: "Message", sendLabel: "Send" } }) });
}

async function start(options: Parameters<typeof Probe>[0] = {}) {
  resetSessionForTest();
  view = mount(h(StoreProvider, null, h(Probe, options)));
  await flush();
  await act(async () => {
    Stream.latest.onopen?.();
    Stream.latest.send({ kind: "hello", resumed: false, cursor: "seq:1" }, "seq:1");
  });
  await flush(50);
}
async function restart(options: Parameters<typeof Probe>[0] = {}) {
  view.unmount();
  vi.clearAllTimers();
  await start(options);
}
async function speak(options: ViewOptions = {}, spoken = WORDS, beforeSpeech?: () => void) {
  let transcript: ((line: { text: string; partial: false }) => void) | undefined;
  vi.stubGlobal("muragebox", {
    speechStart: async () => {},
    speechStop: async () => {},
    onSpeechTranscript: (listener: typeof transcript) => {
      transcript = listener;
      return () => { if (transcript === listener) transcript = undefined; };
    },
    onSpeechEnd: () => () => {},
  });
  const target = options.room ? group.id : bot.id;
  await start({ ...options, composer: false });
  await act(async () => { startCall(target); });
  view.rerender(h(StoreProvider, null, h(Probe, { ...options, call: true })));
  await flush(100);
  expect(currentCall()).toBe(target);
  expect(transcript).toBeTypeOf("function");
  if (beforeSpeech) await act(async () => beforeSpeech());
  await act(async () => { transcript!({ text: spoken, partial: false }); });
  await flush(1_250);
  await act(async () => { endCall(target); });
  view.rerender(h(StoreProvider, null, h(Probe, options)));
  await flush();
}
const button = (label: string) => [...view.container.querySelectorAll("button")].find(node => node.textContent?.trim() === label || node.getAttribute("aria-label") === `${label} message`);
const retries = () => [...view.container.querySelectorAll("button")].filter(node => node.textContent?.trim() === "Retry");
const click = async (label: string) => {
  await act(async () => { button(label)?.click(); });
  await flush();
};
const refused = async () => Response.json({ error: "fixture refusal" }, { status: 400 });
const offline = async () => { throw new TypeError("disconnected"); };
const line = (sendId = "spoken", owner: string | null = account) => ({
  id: sendId, sendId, text: WORDS, requestText: WORDS, threadId: bot.threadId, ...(owner ? { account: owner } : {}),
});
const seedLine = (row = line()) => localStorage.setItem(LINES, JSON.stringify({ [draftId]: [row] }));
const entry = (sendId = "spoken", age = 0, owner = account) => ({
  sendId, at: Date.now() - age, attempts: 0, kind: "bot", botId: bot.id, threadId: bot.threadId,
  account: owner, text: WORDS, keep: { draftId, text: WORDS },
  // H211 (b2) C2: pressed on a page that had learned the fixture's Forget stamp
  forgetStamp: FORGET_STAMP,
});
const send = (sendId = "spoken", through = dispatch) => act(() => through({
  type: "send", sendId, botId: bot.id, threadId: bot.threadId, text: WORDS,
  keep: { draftId, text: WORDS }, onError: () => true,
} as Action));
const setAccount = (email: string, through = dispatch) => through({ type: "configStatus", config: { profile: { email } } } as Action);

it.each(["outbox", "direct"])("a venue pick reaches the message endpoint through %s delivery", async (delivery) => {
  await start({ composer: false });
  const botId = delivery === "outbox" ? bot.id : "unlisted-bot";
  const threadId = delivery === "outbox" ? bot.threadId : undefined;
  const pick = { postTo: { venueId: group.id }, quoteMessageId: "quoted-bot-reply" };
  await act(() => dispatch({ type: "send", botId, threadId, sendId: "venue-send", text: WORDS, ...pick }));
  await flush();
  expect(posts).toEqual([{
    path: expect.stringContaining(`/api/bots/${botId}/messages`),
    body: expect.objectContaining({ text: WORDS, sendId: "venue-send", ...pick }),
  }]);
});

async function secondTab(composer = true) {
  vi.resetModules();
  const [fresh, { Composer: FreshComposer }] = await Promise.all([import("./store"), import("../components/Composer")]);
  let sendAction!: (action: Action) => void;
  const pending = new Set<string>();
  let tabState!: typeof state;
  function Reader({ show }: { show: boolean }) {
    const store = fresh.useStore();
    sendAction = store.dispatch;
    tabState = store.state;
    for (const row of store.state.pendingQueued[bot.threadId] ?? []) pending.add(row.text);
    return show ? h(FreshComposer, { bot, ...(chat ? {} : { compact: { placeholder: "Message", sendLabel: "Send" } }) }) : null;
  }
  const tree = (show: boolean) => h(fresh.StoreProvider, null, h(Reader, { show }));
  const tab = mount(tree(composer));
  await flush();
  await act(async () => {
    Stream.latest.onopen?.();
    Stream.latest.send({ kind: "hello", resumed: false, cursor: "seq:1" }, "seq:1");
  });
  await flush(50);
  return { tab, dispatch: sendAction, tree, pending, state: () => tabState };
}
const visibleRetries = (tab: ReturnType<typeof mount>) => [...tab.container.querySelectorAll("button")]
  .filter(node => node.textContent?.trim() === "Retry").length;

it("keeps a spoken send after ten minutes, then Retry sends that id once", async () => {
  post = offline;
  await speak();
  await flush(11 * MINUTE);
  expect(retries()).toHaveLength(1);
  const retryStart = posts.length;
  const sendId = posts[0]?.body.sendId;
  post = async () => Response.json({ ok: true });
  await click("Retry");
  expect(posts.slice(retryStart).map(request => request.body.sendId)).toEqual([sendId]);
  expect(retries()).toHaveLength(0);
});

it.each([{ age: 20, ids: ["spoken"], sent: 0 }, { age: 5, ids: [], sent: 1 }])(
  "restarts at $age minutes with a single owner of the words", async ({ age, ids, sent }) => {
    localStorage.setItem(OUTBOX, JSON.stringify([entry("spoken", age * MINUTE)]));
    await start();
    expect({ lines: lines().map(row => row.sendId), posts: posts.length }).toEqual({ lines: ids, posts: sent });
  });

// H211 (b2) C3 controls (MAIN r82): a kept send replayed by itself after a restart goes only on the stamp held at its press
it.each([
  { name: "matching stamp: the automatic attempt goes, carrying it", stamp: FORGET_STAMP, answer: FORGET_STAMP, sent: [`autoRetry=${FORGET_STAMP}`] },
  { name: "missing stamp (none held at the press): no automatic attempt", stamp: undefined, answer: FORGET_STAMP, sent: [] },
  { name: "missing stamp (the read has no answer): no automatic attempt", stamp: FORGET_STAMP, answer: null, sent: [] },
  { name: "changed stamp (a Forget happened): no automatic attempt", stamp: FORGET_STAMP, answer: "fixture-forget-stamp-2", sent: [] },
])("H211 restart replay, $name", async ({ stamp, answer, sent }) => {
  localStorage.setItem(OUTBOX, JSON.stringify([{ ...entry("spoken", 5 * MINUTE), forgetStamp: stamp }]));
  forgetStamp = answer;
  await start();
  await flush(MINUTE);
  const attempts = posts.map(request => request.path.split("?")[1] ?? "");
  // the page's stamp re-read loop (store.tsx refreshForgetStamp) is module-wide: let it end on an answer before the next case
  forgetStamp = FORGET_STAMP;
  await flush(2 * MINUTE);
  expect(attempts).toEqual(sent);
});

// FORGET-1028: the second of two quick messages waits for the answer to the first; a Forget on another device may complete meanwhile
it.each([
  { name: "no stamp at the press, a Forget meanwhile: not sent, the words stay", press: null, later: "fixture-forget-stamp-2", sent: ["first"], kept: ["second"] },
  { name: "a stamp at the press, a Forget meanwhile: not sent, the words stay", press: FORGET_STAMP, later: "fixture-forget-stamp-2", sent: ["first"], kept: ["second"] },
  { name: "a stamp at the press, no Forget: sent, carrying it", press: FORGET_STAMP, later: FORGET_STAMP, sent: ["first", `second autoRetry=${FORGET_STAMP}`], kept: [] },
])("a message held behind an unanswered one, $name", async ({ press, later, sent, kept }) => {
  forgetStamp = press;
  await start();
  post = () => new Promise(() => {});
  send("first"); send("second");
  await flush(100);
  expect(posts.map(request => request.body.sendId), "setup: the second waits").toEqual(["first"]);
  forgetStamp = later;
  await flush(3_000);
  const seen = posts.map(request => [request.body.sendId, request.path.split("?")[1]].filter(Boolean).join(" "));
  forgetStamp = FORGET_STAMP; // the page's stamp re-read loop ends on an answer before the next case
  await flush(5_000);
  expect({ seen, kept: lines().map(row => row.sendId) }).toEqual({ seen: sent, kept });
});

it("hides the line while a Retry survives restart and returns it once on give-up", async () => {
  seedLine();
  localStorage.setItem(OUTBOX, JSON.stringify([entry("spoken", 5 * MINUTE)]));
  post = offline;
  await start();
  expect(retries()).toHaveLength(0);
  await flush(6 * MINUTE);
  expect(lines().map(row => row.sendId)).toEqual(["spoken"]);
  expect(retries()).toHaveLength(1);
});

it("confirmed refusal shows one chip and retains ownership until the line is retired", async () => {
  seedLine();
  rejectWrite = key => key === LINES;
  const remove = Storage.prototype.removeItem;
  vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (this: Storage, key) {
    if (rejectWrite(key, "")) throw new DOMException("full", "QuotaExceededError");
    remove.call(this, key);
  });
  localStorage.setItem(OUTBOX, JSON.stringify([entry()]));
  post = () => new Promise(() => {});
  await start();
  await act(async () => { Stream.latest.send({ kind: "sends", threadId: bot.threadId, pending: [
    { queueId: "refusal", sendId: "spoken", state: "refused", text: WORDS, reason: "refused" },
  ] }); });
  const queued = state.pendingQueued[bot.threadId] ?? [];
  expect({ retry: retries().length, chips: queued.filter(row => row.refused).length, retired: stored()[0]?.retireLine }).toEqual({ retry: 0, chips: 1, retired: true });
  rejectWrite = () => false;
  posts = [];
  await restart();
  expect({ retry: retries().length, lines: lines().length, posts: posts.length }).toEqual({ retry: 0, lines: 0, posts: 0 });
});

it("stores all 21 ids across reload and makes the older line available as newer sends clear", async () => {
  const ids = Array.from({ length: 21 }, (_, index) => `spoken-${index}`);
  post = refused;
  await start();
  for (const id of ids) { send(id); await flush(); }
  await restart();
  expect(lines().map(row => row.sendId)).toEqual(ids);
  expect(retries()).toHaveLength(20);
  posts = [];
  post = async () => Response.json({ ok: true });
  for (const _id of ids) await click("Retry");
  const retried = posts.map(request => request.body.sendId);
  expect(retried.slice(0, 2)).toEqual([ids[1], ids[0]]);
  expect(retried.slice().sort()).toEqual(ids.slice().sort());
});

it.each(["full", "write refused"])("leaves the exact line when Retry admission is %s", async (reason) => {
  seedLine();
  if (reason === "full") localStorage.setItem(OUTBOX, JSON.stringify(Array.from({ length: 50 }, (_, index) => entry(`foreign-${index}`, 0, otherAccount))));
  else rejectWrite = key => key === OUTBOX;
  const before = localStorage.getItem(LINES);
  await start();
  await click("Retry");
  expect({ posts: posts.length, line: localStorage.getItem(LINES) }).toEqual({ posts: 0, line: before });
});

it("writes the failure line before releasing the outbox entry", async () => {
  post = refused;
  await start();
  const order: string[] = [];
  atWrite = (key, value) => {
    if (key === LINES && value.includes(WORDS)) order.push("words stored");
    if (key === OUTBOX && value === "[]") order.push("entry released");
  };
  send();
  await flush();
  expect(order).toEqual(["words stored", "entry released"]);
});

it("keeps a given-up entry until storage can save the line", async () => {
  localStorage.setItem(OUTBOX, JSON.stringify([entry("spoken", 20 * MINUTE)]));
  rejectWrite = key => key === LINES;
  await start();
  expect(stored()).toMatchObject([{ sendId: "spoken", givenUp: true }]);
  rejectWrite = () => false;
  await restart();
  expect({ lines: lines().length, posts: posts.length, outbox: stored().length }).toEqual({ lines: 1, posts: 0, outbox: 0 });
});

it.each([false, true])("a two-minute failure never POSTs again after restart (marker refused = %s)", async (denyMarker) => {
  let answer!: (result: Response) => void;
  post = () => new Promise(resolve => { answer = resolve; });
  await start();
  send();
  await flush();
  vi.setSystemTime(Date.now() + 2 * MINUTE);
  rejectWrite = key => key === LINES || (denyMarker && key === OUTBOX);
  answer(await refused());
  await flush();
  const outcome = stored().map(row => [row.sendId, row.givenUp]);
  const memoryLine = retries().length;
  rejectWrite = () => false;
  post = async () => Response.json({ ok: true });
  let release!: () => void;
  snapshot = new Promise(resolve => { release = () => resolve({ bots: [bot], groups: [group] }); });
  view.unmount();
  vi.clearAllTimers();
  view = (await secondTab()).tab;
  release();
  await flush(50);
  expect({ outcome, memoryLine, posted: posts.map(request => request.body.sendId), recovered: lines().length }).toEqual({
    outcome: denyMarker ? [] : [["spoken", true]],
    memoryLine: denyMarker ? 1 : 0,
    posted: ["spoken"],
    recovered: denyMarker ? 0 : 1,
  });
});

it.each([false, true])("reconciles an accepted Retry crash without exposing the old line (removal refused = %s)", async (denied) => {
  seedLine();
  localStorage.setItem(OUTBOX, JSON.stringify([entry()]));
  snapshot = { bots: [{ ...bot, sidebarLine: { sendId: "spoken", text: WORDS } }], groups: [] };
  rejectWrite = key => denied && key === LINES;
  const remove = Storage.prototype.removeItem;
  vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (this: Storage, key) {
    if (denied && rejectWrite(key, "")) throw new DOMException("full", "QuotaExceededError");
    remove.call(this, key);
  });
  await start();
  expect({ visible: retries().length, retained: stored().map(row => row.retireLine) }).toEqual({
    visible: 0, retained: denied ? [true] : [],
  });
  if (denied) {
    rejectWrite = () => false;
    snapshot = { bots: [bot], groups: [group] };
    await restart();
  }
  expect({ lines: lines().length, outbox: stored().length, posts: posts.length }).toEqual({ lines: 0, outbox: 0, posts: 0 });
});

it("binds the send to the account that started it", async () => {
  await start();
  let answer!: (result: Response) => void;
  post = () => new Promise(resolve => { answer = resolve; });
  send();
  await flush();
  await act(async () => setAccount(otherAccount));
  answer(await refused());
  await flush();
  expect({ owner: lines()[0]?.account, visible: retries().length }).toEqual({ owner: account, visible: 0 });
});

it("claims historical words durably for the first reader and hides them while identity is unknown", async () => {
  seedLine(line("spoken", null));
  current = undefined;
  await start();
  const before = retries().length;
  current = account;
  await act(async () => setAccount(account));
  await flush();
  const first = retries().length;
  current = otherAccount;
  await restart();
  expect({ before, first, owner: lines()[0]?.account, other: retries().length }).toEqual({ before: 0, first: 1, owner: account, other: 0 });
});

it("signs out an account without deleting the other account's kept words", async () => {
  localStorage.setItem(LINES, JSON.stringify({ [draftId]: [line(), line("other", otherAccount)] }));
  localStorage.setItem(OUTBOX, JSON.stringify([entry(), entry("other-outbox", 0, otherAccount)]));
  let answer: ((result: Response) => void) | undefined;
  post = () => new Promise(resolve => { answer = resolve; });
  const signOut = vi.fn(async () => undefined);
  vi.stubGlobal("murageNative", { hello: async () => ({ version: 1, methods: ["signOut"] }), signOut });
  await nativeHello();
  await start({ settings: true });
  expect(view.container.textContent).not.toContain(NOTICE);
  await click("Sign out this device");
  expect(view.container.textContent).not.toContain("Messages that were not sent are deleted from this device when you sign out.");
  const warnedOnce = view.container.textContent?.split(NOTICE).length === 2;
  await click("Sign out");
  answer?.(await refused());
  await flush();
  expect({ warnedOnce, lines: lines().map(row => row.sendId), outbox: stored().map(row => row.sendId) }).toEqual({
    warnedOnce: true, lines: ["other"], outbox: ["other-outbox"],
  });
});

it("merges a new failure into storage after another tab deleted a cached line", async () => {
  seedLine();
  post = refused;
  await start();
  const other = await secondTab();
  await act(async () => { view.container.querySelector<HTMLButtonElement>('[aria-label="Dismiss failed message"]')?.click(); });
  await flush();
  send("new", other.dispatch);
  await flush();
  expect(lines().map(row => row.sendId)).toEqual(["new"]);
});

it("two tabs claiming one old line produce one durable owner", async () => {
  seedLine(line("spoken", null));
  await start({ composer: false });
  current = otherAccount;
  const other = await secondTab(false);
  await act(async () => {
    view.rerender(h(StoreProvider, null, h(Probe)));
    other.tab.rerender(other.tree(true));
  });
  await flush();
  expect({ first: visibleRetries(view), second: visibleRetries(other.tab), account: lines()[0]?.account }).toEqual({
    first: 1, second: 0, account,
  });
});

it("a second tab cannot restore signed-out entries before its storage event", async () => {
  seedLine(line("older"));
  const nativeSignOut = vi.fn(async () => undefined);
  vi.stubGlobal("murageNative", { hello: async () => ({ version: 1, methods: ["signOut"] }), signOut: nativeSignOut });
  await nativeHello();
  await start({ settings: true });
  let answer!: (result: Response) => void;
  post = () => new Promise(resolve => { answer = resolve; });
  const other = await secondTab();
  send("in-flight", other.dispatch);
  await flush();
  await click("Sign out this device");
  await click("Sign out");
  const ownerRowsAtSignOut = lines().length;
  answer(await refused());
  await flush();
  act(() => setAccount(otherAccount, other.dispatch));
  send("other-account", other.dispatch);
  await flush();
  const kept = stored().map(row => [row.sendId, row.account]);
  await act(async () => {
    window.dispatchEvent(new StorageEvent("storage", { key: LINES, newValue: localStorage.getItem(LINES) }));
  });
  current = account;
  await restart();
  expect({ kept, visible: retries().length, otherVisible: visibleRetries(other.tab), ownerRowsAtSignOut, ownerRows: lines().length }).toEqual({
    kept: [["other-account", otherAccount]], visible: 0, otherVisible: 0, ownerRowsAtSignOut: 0, ownerRows: 0,
  });
});

it("retries a room hand-down to its original responder only", async () => {
  voiceHost = true;
  post = refused;
  await speak({ room: true });
  const first = posts[0]?.body.sendId;
  post = async () => Response.json({ ok: true });
  await click("Retry");
  expect(posts.map(request => [request.body.sendId, request.body.responderId, request.body.text])).toEqual([
    [first, bot.id, WORDS], [first, bot.id, WORDS],
  ]);
});

it.each(["full", "outbox write refused", "all writes refused"])("keeps a call send at its source when admission is %s", async (reason) => {
  if (reason === "full") localStorage.setItem(OUTBOX, JSON.stringify(Array.from({ length: 50 }, (_, index) => entry(`foreign-${index}`, 0, otherAccount))));
  else rejectWrite = key => key === OUTBOX || (reason === "all writes refused" && key === LINES);
  await speak({ room: reason === "full" });
  const id = reason === "full" ? roomDraftId : draftId;
  expect({ visible: retries().length, durable: lines(id).length, posts: posts.length }).toEqual({
    visible: 1, durable: reason === "all writes refused" ? 0 : 1, posts: 0,
  });
  if (reason === "all writes refused") {
    view.unmount();
    vi.clearAllTimers();
    vi.resetModules();
    const [fresh, { Composer: FreshComposer }] = await Promise.all([import("./store"), import("../components/Composer")]);
    view = mount(h(fresh.StoreProvider, null, h(FreshComposer, { bot, compact: { placeholder: "Message", sendLabel: "Send" } })));
    await flush(1_050);
    expect(retries()).toHaveLength(0);
  }
});

it("deleting a conversation also removes its pending kept send and cannot bring back the words", async () => {
  seedLine(line("older"));
  let answer!: (result: Response) => void;
  post = () => new Promise(resolve => { answer = resolve; });
  await start();
  const other = await secondTab(false);
  send();
  await flush();
  const before = localStorage.getItem(LINES);
  post = refused;
  const sibling = bot.threadId + "-other";
  await act(async () => other.dispatch({
    type: "send", sendId: "sibling", botId: bot.id, threadId: sibling, text: WORDS,
    keep: { draftId: `bot:${bot.id}:${sibling}`, text: WORDS }, onError: () => true,
  } as Action));
  await flush();
  const siblingLines = () => lines(`bot:${bot.id}:${sibling}`).map(row => row.sendId);
  expect(siblingLines()).toEqual(["sibling"]);
  const read = Storage.prototype.getItem;
  // An unlocked read can precede the other tab's commit. The lock sees the new line.
  await act(async () => {
    const spy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key) {
      return key === LINES ? before : read.call(this, key);
    });
    dispatch({ type: "deleteTask", botId: bot.id, threadId: bot.threadId });
    spy.mockRestore();
    // An older tab writes the unsigned map before the locked pass.
    localStorage.setItem("murage-drafts", JSON.stringify({ [draftId]: WORDS }));
  });
  await flush();
  const afterDelete = { lines: lines().length, outbox: stored().length };
  answer(await refused());
  await flush();
  expect({ legacy: localStorage.getItem("murage-drafts"), sibling: siblingLines(), afterDelete, lines: lines().length, outbox: stored().length, visible: retries().length }).toEqual({
    legacy: JSON.stringify({ [draftId]: WORDS }), sibling: ["sibling"],
    afterDelete: { lines: 0, outbox: 0 }, lines: 0, outbox: 0, visible: 0,
  });
});

it("handles an accepted stream receipt before an unanswered Retry POST can fail", async () => {
  seedLine();
  let answer!: (result: Response) => void;
  post = () => new Promise(resolve => { answer = resolve; });
  await start();
  await click("Retry");
  await act(async () => { Stream.latest.send({ kind: "sends", threadId: bot.threadId, pending: [
    { queueId: "accepted", sendId: "spoken", state: "queued", text: WORDS },
  ] }); });
  await flush();
  const afterReceipt = stored().map(row => row.sendId);
  answer(await refused());
  await flush();
  expect({ afterReceipt, retry: retries().length, lines: lines().length }).toEqual({ afterReceipt: [], retry: 0, lines: 0 });
});

it("cancellation retires a Retry line that could not be removed at admission", async () => {
  seedLine();
  const remove = Storage.prototype.removeItem;
  rejectWrite = key => key === LINES;
  vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (this: Storage, key) {
    if (rejectWrite(key, "")) throw new DOMException("full", "QuotaExceededError");
    remove.call(this, key);
  });
  post = async () => Response.json({ cancelled: true });
  await start();
  await click("Retry");
  expect({ visible: retries().length, retained: stored()[0]?.retireLine }).toEqual({ visible: 0, retained: true });
  rejectWrite = () => false;
  await restart();
  expect({ visible: retries().length, outbox: stored().length, posts: posts.length }).toEqual({ visible: 0, outbox: 0, posts: 1 });
});

it("keeps a failed call line only when its conversation still exists", async () => {
  post = refused;
  const liveBot = bot;
  bot = { ...liveBot, threadId: undefined } as unknown as Bot;
  snapshot = { bots: [], groups: [] };
  await speak({}, WORDS);
  const missing = { posts: posts.map(request => request.body.threadId ?? null), outbox: stored().length, lines: retries().length, log: notes[0]?.log };
  view.unmount();
  bot = liveBot;
  snapshot = { bots: [bot], groups: [] };
  await speak();
  expect({ missing, hasConversation: retries().length }).toEqual({
    missing: { posts: [null], outbox: 0, lines: 0, log: [{ said: WORDS, outcome: "not_started", detail: "fixture refusal" }] },
    hasConversation: 1,
  });
});

it("confirms the outbox write before retiring the line on Retry", async () => {
  seedLine();
  const order: string[] = [];
  const remove = Storage.prototype.removeItem;
  vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (this: Storage, key) {
    if (key === LINES) order.push("source removed");
    remove.call(this, key);
  });
  atWrite = (key, value) => {
    if (key === OUTBOX && value.includes('"sendId":"spoken"')) order.push("destination stored");
    if (key === LINES && value === "{}") order.push("source removed");
  };
  post = () => new Promise(() => {});
  await start();
  await click("Retry");
  expect(order).toEqual(["destination stored", "source removed"]);
});

it("a failed typed send returns to its box, an accepted send makes no line, and a failed call makes one", async () => {
  const typed = "Typed in the composer.";
  currentSubject = crypto.randomUUID();
  await start();
  await act(async () => { setComposerDraftText(draftId, typed); });
  await flush();
  post = refused;
  await click("Send");
  const typedFailure = { box: view.container.querySelector("textarea")?.value, visible: retries().length, posted: posts.at(-1)?.body.text };
  post = async () => Response.json({ ok: true });
  send("accepted");
  await flush();
  const accepted = { visible: retries().length, outbox: stored().length };
  post = refused;
  send("spoken");
  await flush();
  expect({ typedFailure, accepted, spoken: lines().map(row => row.sendId) }).toEqual({
    typedFailure: { box: typed, visible: 0, posted: typed },
    accepted: { visible: 0, outbox: 0 },
    spoken: ["spoken"],
  });
});

it.each([false, true])("a typed send after a busy reply follows its Forget stamp (changed = %s)", async changed => {
  const typed = "Typed during storage maintenance.";
  currentSubject = crypto.randomUUID();
  surface = "desktop";
  await start();
  learnForgetStamp(FORGET_STAMP);
  await act(async () => { setComposerDraftText(draftId, typed); });
  await flush();
  expect(view.container.querySelector("textarea")?.value).toBe(typed);
  post = async () => Response.json({ code: "DATABASE_BUSY", retryable: true }, { status: 503, headers: { "Retry-After": "1" } });
  await click("Send");
  expect(posts).toHaveLength(1);
  const first = posts[0]!;
  expect(first.body).toMatchObject({ sendId: expect.any(String), text: typed });
  expect(first.path).not.toContain("autoRetry");

  if (changed) forgetStamp = "fixture-forget-stamp-2";
  post = async () => Response.json({ ok: true }, { status: 202 });
  await flush(2_000);
  expect(posts.slice(1)).toEqual(changed ? [] : [{
    path: `${first.path}?autoRetry=${FORGET_STAMP}`, body: first.body,
  }]);
  expect(view.container.querySelector("textarea")?.value).toBe(changed ? typed : "");
  if (changed) {
    await click("Send");
    expect(posts.slice(1)).toEqual([first]);
    expect(view.container.querySelector("textarea")?.value).toBe("");
  }
});

it.each([
  { name: "the earlier press did not arrive", lookup: false, box: "Typed in the composer." },
  { name: "the earlier press did arrive", lookup: true, box: "" },
])("an answer that the send could not be confirmed is shown at once, posted once, and checked under its own id: $name", async ({ lookup, box }) => {
  const typed = "Typed in the composer.";
  currentSubject = crypto.randomUUID();
  await start();
  const base = globalThis.fetch, looked: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const sendId = posts[0]?.body.sendId as string | undefined;
    if (sendId && (init?.method ?? "GET") === "GET" && String(input).includes(sendId)) { looked.push(String(input)); return Response.json({ status: lookup ? "started" : "failed" }); }
    return base(input, init);
  });
  await act(async () => { setComposerDraftText(draftId, typed); });
  await flush();
  post = async () => Response.json({ code: "send_unconfirmed", error: "Raw server words" }, { status: 503 });
  await click("Send");
  await flush(100);
  expect({ said: state.error, posted: posts.length }).toEqual({ said: en["send.checkFailed"], posted: 1 });
  await flush(30_000);
  expect({ posted: posts.length, looked: looked.length > 0, box: view.container.querySelector("textarea")?.value }).toEqual({ posted: 1, looked: true, box });
  if (lookup) return;
  // Send again keeps the first press's id: the server can never run the words twice
  post = async () => Response.json({ ok: true });
  await click("Send");
  expect(posts.map(request => request.body.sendId)).toEqual([posts[0]!.body.sendId, posts[0]!.body.sendId]);
  expect(view.container.querySelector("textarea")?.value).toBe("");
});

it("explains sign-out only with kept words and removes the last line before the device leaves", async () => {
  const signOut = vi.fn(async () => localStorage.getItem(LINES));
  vi.stubGlobal("murageNative", { hello: async () => ({ version: 1, methods: ["signOut"] }), signOut });
  await nativeHello();
  await start({ settings: true });
  await click("Sign out this device");
  const withoutWords = view.container.textContent?.includes(NOTICE);
  await click("Cancel");
  post = refused;
  send();
  await flush();
  await click("Sign out this device");
  const withWords = view.container.textContent?.includes(NOTICE);
  await click("Sign out");
  expect({ withoutWords, withWords, afterSignOut: await signOut.mock.results[0]?.value, key: localStorage.getItem(LINES) }).toEqual({
    withoutWords: false, withWords: true, afterSignOut: null, key: null,
  });
});

it("an account cannot see an older line until the claim is stored", async () => {
  seedLine(line("spoken", null));
  rejectWrite = key => key === LINES;
  await start();
  const first = retries().length;
  rejectWrite = () => false;
  current = otherAccount;
  await restart();
  expect({ first, second: retries().length, owner: lines()[0]?.account }).toEqual({ first: 0, second: 1, owner: otherAccount });
});

it("two tabs pressing Retry while the first POST is pending keep one send id and one outbox owner", async () => {
  seedLine();
  post = () => new Promise(() => {});
  await start();
  const other = await secondTab();
  const firstRetry = button("Retry");
  const secondRetry = [...other.tab.container.querySelectorAll("button")].find(node => node.textContent?.trim() === "Retry");
  await act(async () => { firstRetry?.click(); secondRetry?.click(); });
  await flush();
  expect({ requests: posts.map(request => request.body.sendId), stored: stored().map(row => row.sendId) }).toEqual({
    requests: ["spoken"], stored: ["spoken"],
  });
});

it("a persisted given-up entry with time left writes its line without attempting a POST", async () => {
  localStorage.setItem(OUTBOX, JSON.stringify([{ ...entry("spoken", 2 * MINUTE), givenUp: true }]));
  let release!: () => void;
  snapshot = new Promise(resolve => { release = () => resolve({ bots: [bot], groups: [group] }); });
  await start();
  release();
  await flush(50);
  expect(posts).toHaveLength(0);
  expect({ stored: lines().map(row => row.sendId), visible: retries().length, outbox: stored().length }).toEqual({
    stored: ["spoken"], visible: 1, outbox: 0,
  });
});

it("a late acceptance retires a line after the outbox has already returned the words", async () => {
  seedLine();
  await start();
  await act(async () => { Stream.latest.send({ kind: "sends", threadId: bot.threadId, pending: [
    { queueId: "late", sendId: "spoken", state: "queued", text: WORDS },
  ] }); });
  await flush();
  expect({ retry: retries().length, lines: lines().length, posts: posts.length }).toEqual({ retry: 0, lines: 0, posts: 0 });
});

it("CONTROL: a paired phone with a redacted profile still delivers a spoken message", async () => {
  current = "";
  await speak();
  expect({ posted: posts.map(request => request.body.text), outbox: stored(), failed: lines() }).toEqual({
    posted: [WORDS], outbox: [], failed: [],
  });
  post = refused;
  await speak();
  expect({ posted: posts.map(request => request.body.text), outbox: stored(), failed: lines().map(row => [row.text, row.account]), visible: retries().length }).toEqual({
    posted: [WORDS, WORDS], outbox: [], failed: [[WORDS, undefined]], visible: 0,
  });
});

it.each([false, true])("keeps a definitive spoken failure before config loads (room=%s)", async room => {
  const subject = crypto.randomUUID();
  let answer!: (response: Response) => void;
  configPending = new Promise(resolve => { answer = resolve; });
  post = refused;
  await speak({ room });
  const id = room ? roomDraftId : draftId;
  expect({ posted: posts.map(request => request.body.text), outbox: stored(), failed: lines(id).map(row => [row.text, row.account]), visible: retries().length }).toEqual({
    posted: [WORDS], outbox: [], failed: [[WORDS, undefined]], visible: 0,
  });
  answer(Response.json({ surface, composio: {}, profile: { email: "", subject } }));
  await flush();
  expect({ owner: lines(id)[0]?.account, visible: retries().length }).toEqual({ owner: subject, visible: 1 });
});

it.each([false, true])("claims a pending spoken send before another subject can see or retry it (room=%s)", async room => {
  const first = crypto.randomUUID(), second = crypto.randomUUID();
  const id = room ? roomDraftId : draftId;
  let config!: (response: Response) => void;
  configPending = new Promise(resolve => { config = resolve; });
  let answer!: (response: Response) => void;
  post = () => new Promise(resolve => { answer = resolve; });
  const options = { room, composer: false };
  await speak(options);
  config(Response.json({ surface, composio: {}, profile: { email: "", subject: first } }));
  await flush();
  const claimed = { stored: stored()[0]?.account, shown: state.pendingQueued[room ? group.threadId : bot.threadId]?.find(row => row.text === WORDS)?.account };
  const frame = async (subject: string) => {
    await act(async () => Stream.latest.send({ kind: "config", profile: { email: "", subject } }));
    await flush();
  };
  await frame(second);
  view.rerender(h(StoreProvider, null, h(Probe, { room })));
  const visiblePending = (state.pendingQueued[room ? group.threadId : bot.threadId] ?? []).some(row => row.text === WORDS);
  post = refused;
  answer(Response.json({ error: "fixture busy" }, { status: 503 }));
  await flush(6_000);
  const foreignPosts = posts.length;
  const hidden = retries().length;
  await frame(first);
  expect({ claimed, visiblePending, foreignPosts, sendIds: posts.map(request => request.body.sendId), hidden, owner: lines(id)[0]?.account, visible: retries().length }).toEqual({
    claimed: { stored: first, shown: first }, visiblePending: false, foreignPosts: 1, sendIds: [posts[0]?.body.sendId, posts[0]?.body.sendId], hidden: 0, owner: first, visible: 1,
  });
});

it.each([false, true])("waits for config before replaying a recovered accountless send (subject=%s)", async hasSubject => {
  const subject = hasSubject ? crypto.randomUUID() : undefined;
  configPending = new Promise(() => {});
  post = offline;
  await speak({ composer: false });
  const sendId = posts[0]?.body.sendId;
  let answer!: (response: Response) => void;
  configPending = new Promise(resolve => { answer = resolve; });
  post = refused;
  const now = Date.now();
  view.unmount();
  vi.clearAllTimers();
  vi.setSystemTime(now);
  await start();
  const before = {
    posts: posts.length,
    pending: (state.pendingQueued[bot.threadId] ?? []).some(row => row.sendId === sendId),
  };
  answer(Response.json({ surface, composio: {}, profile: { email: "", subject } }));
  await flush();
  expect({
    before, posts: posts.map(request => request.body.sendId), failed: lines().map(row => [row.sendId, row.account]), visible: retries().length,
  }).toEqual({
    before: { posts: 1, pending: false }, posts: [sendId, sendId], failed: [[sendId, subject]], visible: hasSubject ? 1 : 0,
  });
});

async function leaveFailedHandoff(options: ViewOptions = {}) {
  current = "";
  post = refused;
  let sealOutbox = false;
  atWrite = key => { if (key === LINES) sealOutbox = true; };
  rejectWrite = key => key === OUTBOX && sealOutbox;
  const remove = Storage.prototype.removeItem;
  vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (this: Storage, key) {
    if (key === OUTBOX && rejectWrite(key, "")) throw new DOMException("full", "QuotaExceededError");
    remove.call(this, key);
  });
  await speak(options);
  rejectWrite = () => false;
}

it.each([LINES, OUTBOX])("keeps a durable accountless failure from reposting when claiming cannot write %s", async deniedKey => {
  const subject = crypto.randomUUID();
  await leaveFailedHandoff();
  const sendId = posts[0]?.body.sendId;
  const before = [stored().map(row => row.sendId), lines().map(row => row.sendId)];
  rejectWrite = key => key === deniedKey;
  await act(async () => Stream.latest.send({ kind: "config", profile: { email: "", subject } }));
  await flush();
  expect({
    before, posts: posts.map(request => request.body.sendId), held: stored().map(row => [row.sendId, row.account]), failed: lines().map(row => [row.sendId, row.account]), visible: retries().length,
  }).toEqual({ before: [[sendId], [sendId]], posts: [sendId], held: deniedKey === OUTBOX ? [[sendId, undefined]] : [], failed: [[sendId, undefined]], visible: 0 });
});

it("never replays a recovered accountless send whose failure line is already durable", async () => {
  vi.setSystemTime(Date.now() + MINUTE);
  const subject = crypto.randomUUID();
  const pending = { ...entry(), account: undefined };
  const failed = { ...line(pending.sendId, null), at: pending.at };
  localStorage.setItem(OUTBOX, JSON.stringify([pending]));
  seedLine(failed);
  rejectWrite = key => key === LINES;
  current = "";
  currentSubject = subject;
  post = refused;
  await start();
  expect({ posted: posts.map(request => request.body.sendId), held: stored(), failed: lines().map(row => [row.sendId, row.account]) }).toEqual({
    posted: [], held: [], failed: [[pending.sendId, undefined]],
  });
});

it("clears unowned kept words before a redacted device re-pairs", async () => {
  current = "";
  const navigate = vi.fn(async () => undefined);
  vi.stubGlobal("murageNative", { hello: async () => ({ version: 1, methods: ["signOut"] }), signOut: navigate });
  await nativeHello();
  post = refused;
  await speak();
  let answer!: (result: Response) => void;
  post = () => new Promise(resolve => { answer = resolve; });
  await send("still-pending");
  await flush();
  view.rerender(h(StoreProvider, null, h(Probe, { settings: true })));
  await click("Sign out this device");
  const warned = view.container.textContent?.includes(NOTICE);
  await click("Sign out");
  answer(await refused());
  await flush();
  expect({ warned, navigated: navigate.mock.calls.length, failed: lines(), pending: stored() }).toEqual({
    warned: true, navigated: 1, failed: [], pending: [],
  });
});

it("Cloud profile survives restart, image replacement and restore without losing older local words", async () => {
  vi.useRealTimers();
  const { launchVerificationServer } = await import("../../scripts/control-murage.ts");
  const { readFileSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const beforeMint = JSON.stringify({ profile: { name: "Home fixture" } });
  const cloud = { publicOrigin: "https://home.example.test", bootstrapSecret: crypto.randomUUID() };
  const boot = (config: string) => launchVerificationServer({}, undefined, {
    cloud,
    separateHome: true, seedFiles: { "config.json": config },
  });
  const home = await boot(beforeMint);
  const file = join(home.info.dataDir, "config.json");
  const read = () => readFileSync(file, "utf8");
  let backup: string, restarted: string, replacement: string, restored: string;
  try {
    backup = read();
    await home.restart();
    restarted = read();
    await home.stop();
    // A replacement launcher gets a fresh HOME and temporary directory. Only the data volume follows it.
    const updated = await launchVerificationServer({}, undefined, {
      cloud, separateHome: true, instrumentationSource: `process.env.MURAGE_DATA_DIR = ${JSON.stringify(home.info.dataDir)};`,
    });
    try { replacement = read(); } finally { await updated.close(); }
    writeFileSync(file, beforeMint);
    await home.restart();
    restored = read();
  } finally { await home.close(); }
  const recovered = await boot(backup);
  let recoveredConfig: string;
  try { recoveredConfig = readFileSync(join(recovered.info.dataDir, "config.json"), "utf8"); }
  finally { await recovered.close(); }

  vi.useFakeTimers();
  current = "";
  const original = JSON.parse(backup).profile?.subject;
  const next = JSON.parse(restored).profile?.subject;
  const old = original ?? crypto.randomUUID();
  const key = `murage-dr2:${old}:${draftId}`;
  const draft = JSON.stringify({ v: 3, n: 1, text: "Earlier draft", att: [], mode: "chat" });
  localStorage.setItem(key, draft);
  seedLine(line("previous", old));
  const kept = localStorage.getItem(LINES);
  currentSubject = old;
  await start();
  const visible = retries().length;
  currentSubject = next;
  await restart();
  expect({
    stable: typeof original === "string" && [restarted, replacement, recoveredConfig].every(raw => JSON.parse(raw).profile?.subject === original),
    reminted: typeof next === "string" && next !== old && next === state.config?.profile?.subject,
    visible, hidden: retries().length === 0 && !view.container.textContent?.includes(WORDS)
      && !view.container.querySelector("textarea")?.value.includes("Earlier draft"),
    draft: localStorage.getItem(key) === draft, kept: localStorage.getItem(LINES) === kept, sends: posts.length,
  }).toEqual({ stable: true, reminted: true, visible: 1, hidden: true, draft: true, kept: true, sends: 0 });
}, 120_000);

it("Cloud profile stays available after applying a settings write without a subject", async () => {
  const { api } = await import("./store");
  const meta = document.createElement("meta");
  meta.name = "murage-home-id";
  meta.content = "fixture";
  document.head.append(meta);
  current = "";
  currentSubject = crypto.randomUUID();
  seedLine(line("previous", currentSubject));
  const read = fetch;
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) =>
    path === "/api/config" && init?.method === "PATCH"
      ? Promise.resolve(Response.json({ profile: { name: "Updated", email: "" } })) : read(path, init));
  try {
    await start();
    const before = retries().length;
    const config = await api("/api/config", { method: "PATCH", body: JSON.stringify({ profile: { name: "Updated" } }) });
    await act(async () => dispatch({ type: "configStatus", config }));
    await flush();
    expect([before, retries().length, state.config?.profile?.subject === currentSubject]).toEqual([1, 1, true]);
  } finally { meta.remove(); }
});

it("binds paired call words and legacy claims to the subject with email redacted", async () => {
  current = "";
  currentSubject = crypto.randomUUID();
  const subject = currentSubject;
  seedLine(line("historical", null));
  post = refused;
  await speak();
  const sendId = posts[0]?.body.sendId;
  expect({
    claim: lines().find(row => row.sendId === "historical")?.account === subject,
    spoken: lines().find(row => row.sendId === sendId)?.account === subject,
    visible: retries().length,
  }).toEqual({ claim: true, spoken: true, visible: 2 });
});

it("uses the config frame subject to hide foreign words and sign out only this subject", async () => {
  const subject = crypto.randomUUID(), foreign = crypto.randomUUID();
  current = "";
  currentSubject = subject;
  localStorage.setItem(LINES, JSON.stringify({ [draftId]: [line("own", subject), line("foreign", foreign)] }));
  localStorage.setItem(OUTBOX, JSON.stringify([entry("owned-entry", 0, subject), entry("foreign-entry", 0, foreign)]));
  post = () => new Promise(() => {});
  const signOut = vi.fn(async () => undefined);
  vi.stubGlobal("murageNative", { hello: async () => ({ version: 1, methods: ["signOut"] }), signOut });
  await nativeHello();
  await start();
  const frame = async (value?: string) => {
    await act(async () => Stream.latest.send({ kind: "config", profile: { name: "Fixture", email: "", subject: value } }));
    await flush();
  };
  const initially = retries().length;
  await frame(crypto.randomUUID());
  const switched = retries().length;
  await frame();
  const missing = retries().length;
  const preserved = lines().map(row => row.sendId);
  await frame(subject);
  view.rerender(h(StoreProvider, null, h(Probe, { settings: true })));
  await click("Sign out this device");
  const warned = view.container.textContent?.includes(NOTICE);
  await click("Sign out");
  expect({
    initially, switched, missing, preserved, warned,
    lines: lines().map(row => row.sendId), outbox: stored().map(row => row.sendId),
    fenced: Object.hasOwn(JSON.parse(localStorage.getItem("murage-draft-signed-out-at") ?? "{}"), subject),
  }).toEqual({
    initially: 1, switched: 0, missing: 0, preserved: ["own", "foreign"], warned: true,
    lines: ["foreign"], outbox: ["foreign-entry"], fenced: true,
  });
});

it("delivers desktop email-stamped entries and stamps new failures with the subject", async () => {
  surface = "desktop";
  const subject = currentSubject = crypto.randomUUID();
  seedLine(line("legacy-line"));
  const legacyHelp = { ...entry("legacy-help", MINUTE), keep: undefined, noSteer: true };
  localStorage.setItem(OUTBOX, JSON.stringify([entry("legacy-outbox", MINUTE), legacyHelp]));
  await start();
  const legacyVisible = retries().length;
  const legacyPosted = posts.map(call => call.body.sendId).sort();
  await click("Retry");
  post = refused;
  await send("new");
  await flush();
  post = () => new Promise(() => {});
  await act(() => dispatch({ type: "send", sendId: "new-help", botId: bot.id, threadId: bot.threadId, text: WORDS, noSteer: true }));
  await flush();
  expect({
    legacyVisible, legacyPosted, posted: posts.slice(legacyPosted.length).map(call => call.body.sendId),
    remaining: lines().map(row => [row.sendId, row.account === subject]),
    helpOwner: stored().find(row => row.sendId === "new-help")?.account === subject,
  }).toEqual({
    legacyVisible: 1, legacyPosted: ["legacy-help", "legacy-outbox"], posted: ["legacy-line", "new", "new-help"],
    remaining: [["new", true]], helpOwner: true,
  });
});

it("keeps a late Help receipt for one account out of the next account's chat and queue", async () => {
  await start();
  await act(async () => setAccount(account));
  await flush();
  let answer: ((result: Response) => void) | undefined;
  post = () => new Promise(resolve => { answer = resolve; });
  await act(() => dispatch({ type: "send", sendId: "late-help", botId: bot.id, threadId: bot.threadId, text: WORDS, noSteer: true }));
  await flush();
  const posted = posts.map(call => [call.body.sendId, call.body.noSteer]);
  current = otherAccount;
  await act(async () => setAccount(otherAccount));
  await flush();
  const message = { id: "late-help-row", role: "user", kind: "text", text: WORDS, at: Date.now() };
  await act(async () => { answer?.(Response.json({ ok: true, threadId: bot.threadId, message, queued: true, queueId: "late-help-queue" })); });
  await flush();
  const shown = state.bots.find(row => row.id === bot.id);
  expect({
    posted, queued: (state.pendingQueued[bot.threadId] ?? []).map(row => row.text),
    message: Boolean(shown?.messages.some(row => row.id === message.id) || shown?.activeLeafId === message.id),
  }).toEqual({ posted: [["late-help", true]], queued: [], message: false });
});

it("keeps a late Send again receipt for one account out of the next account's queue", async () => {
  await start();
  await act(async () => setAccount(account));
  await flush();
  let answer: ((result: Response) => void) | undefined;
  const actions: string[] = [];
  const answerFixture = fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).split("?")[0]!.endsWith("/send-actions") && init?.method === "POST") {
      actions.push(JSON.parse(String(init.body)).replacementSendId);
      return new Promise<Response>(resolve => { answer = resolve; });
    }
    return answerFixture(input, init);
  });
  const action = {
    contract: 1, kind: "resend", actionId: "late-action", threadId: bot.threadId, sendId: "first-try", attemptId: "attempt-1",
    receiptRevision: 1, bindingEpoch: 1, replacementSendId: "late-again", confirmDuplicate: false,
  } as const;
  await act(() => dispatch({ type: "resendSend", kind: "bot", subjectId: bot.id, text: WORDS, action }));
  await flush();
  current = otherAccount;
  await act(async () => setAccount(otherAccount));
  await flush();
  const result = { actionId: "late-action", replacementSendId: "late-again", replacementAttemptId: "attempt-2", receipt: { state: "queued", queueId: "late-again-queue" } };
  await act(async () => { answer?.(Response.json(result)); });
  await flush();
  expect({ actions, queued: (state.pendingQueued[bot.threadId] ?? []).map(row => row.text) }).toEqual({ actions: ["late-again"], queued: [] });
});

it("still shows a late Help receipt to the account that asked", async () => {
  await start();
  await act(async () => setAccount(account));
  await flush();
  let answer: ((result: Response) => void) | undefined;
  post = () => new Promise(resolve => { answer = resolve; });
  await act(() => dispatch({ type: "send", sendId: "own-help", botId: bot.id, threadId: bot.threadId, text: WORDS, noSteer: true }));
  await flush();
  const message = { id: "own-help-row", role: "user", kind: "text", text: WORDS, at: Date.now() };
  await act(async () => { answer?.(Response.json({ ok: true, threadId: bot.threadId, message, queued: true, queueId: "own-help-queue" })); });
  await flush();
  const shown = state.bots.find(row => row.id === bot.id);
  expect({
    queued: (state.pendingQueued[bot.threadId] ?? []).map(row => row.text),
    message: Boolean(shown?.messages.some(row => row.id === message.id) || shown?.activeLeafId === message.id),
  }).toEqual({ queued: [WORDS], message: true });
});

it.each(["Dismiss", "Retry"])("keeps one Retry when storage refuses a legacy line rewrite before %s", async next => {
  surface = "desktop";
  currentSubject = crypto.randomUUID();
  localStorage.setItem(LINES, JSON.stringify({ [draftId]: [line("legacy-retry"), line("sibling", otherAccount)] }));
  await start();
  rejectWrite = key => key === LINES;
  post = async () => {
    rejectWrite = key => key === LINES || key === OUTBOX;
    return refused();
  };
  await click("Retry");
  const visible = retries().length;
  const legacyOnDisk = lines().find(row => row.sendId === "legacy-retry")?.account === account;
  rejectWrite = () => false;
  post = async () => Response.json({ ok: true });
  if (next === "Retry") await click("Retry");
  else await act(async () => { view.container.querySelector<HTMLButtonElement>('[aria-label="Dismiss failed message"]')?.click(); });
  await flush();
  expect({
    visible, legacyOnDisk, remaining: lines().map(row => row.sendId), after: retries().length,
    outbox: stored().length, posted: posts.map(call => call.body.sendId),
  }).toEqual({
    visible: 1, legacyOnDisk: true, remaining: ["sibling"], after: 0, outbox: 0,
    posted: next === "Retry" ? ["legacy-retry", "legacy-retry"] : ["legacy-retry"],
  });
});

it.each([true, false])("merges the fresh outbox just before admission (Web Locks: %s)", async locks => {
  if (!locks) Reflect.deleteProperty(navigator, "locks");
  localStorage.setItem(OUTBOX, JSON.stringify([entry("dismissed", 0, otherAccount)]));
  post = () => new Promise(() => {});
  await start();
  const read = Storage.prototype.getItem;
  let changed = false;
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key) {
    const snapshot = read.call(this, key);
    if (key === OUTBOX && !changed) {
      changed = true;
      this.setItem(OUTBOX, JSON.stringify([entry("sibling", 0, otherAccount)]));
    }
    return snapshot;
  });
  await send("new");
  await flush();
  expect(stored().map(row => row.sendId)).toEqual(["sibling", "new"]);
});

it.each([true, false])("rechecks the sign-out fence just before writing failed words (Web Locks: %s)", async locks => {
  if (!locks) Reflect.deleteProperty(navigator, "locks");
  seedLine(line("sibling", otherAccount));
  const read = Storage.prototype.getItem;
  await start();
  let fenceWritten = false;
  post = async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key) {
      const snapshot = read.call(this, key);
      if (key === LINES && !fenceWritten) {
        fenceWritten = true;
        this.setItem("murage-draft-signed-out-at", JSON.stringify({ [account]: Date.now() }));
      }
      return snapshot;
    });
    return refused();
  };
  await send("racing");
  await flush();
  // A later failure still writes normally, so a no-op writer cannot pass.
  vi.setSystemTime(Date.now() + 1);
  post = refused;
  await send("later");
  await flush();
  expect(lines().map(row => row.sendId)).toEqual(["sibling", "later"]);
  if (!locks) await flush(50);
});

it("an undrafted failure with a sibling outbox entry never posts twice after a refused rewrite", async () => {
  localStorage.setItem(OUTBOX, JSON.stringify([entry("unrelated", 0, otherAccount)]));
  let answer!: (result: Response) => void;
  post = () => new Promise(resolve => { answer = resolve; });
  await start();
  await send("failed");
  await flush();
  vi.setSystemTime(Date.now() + 2 * MINUTE);
  const remove = Storage.prototype.removeItem;
  let keyRemoved = false;
  vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (this: Storage, key) {
    remove.call(this, key);
    if (key === OUTBOX) keyRemoved = true;
  });
  rejectWrite = key => key === LINES || (key === OUTBOX && !keyRemoved);
  answer(await refused());
  await flush();
  const durable = stored().map(row => row.sendId);
  const onThisPage = retries().length;
  rejectWrite = () => false;
  post = async () => Response.json({ ok: true });
  let release!: () => void;
  snapshot = new Promise(resolve => { release = () => resolve({ bots: [bot], groups: [group] }); });
  view.unmount();
  vi.clearAllTimers();
  view = (await secondTab()).tab;
  release();
  await flush(2_000);
  expect({ durable, onThisPage, posted: posts.map(call => call.body.sendId) }).toEqual({
    durable: ["unrelated"], onThisPage: 1, posted: ["failed"],
  });
});

function unreadableFailures(mode: string) {
  const read = Storage.prototype.getItem;
  const spy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key) {
    if (key !== LINES) return read.call(this, key);
    if (mode === "throw") throw new DOMException("unavailable", "SecurityError");
    return "{";
  });
  return () => spy.mockRestore();
}

it.each(["throw", "json"])("defers an unreadable claim across a different subject's restart (%s)", async mode => {
  vi.setSystemTime(Date.now() + MINUTE);
  const first = crypto.randomUUID();
  await leaveFailedHandoff();
  const sendId = posts[0]!.body.sendId;
  expect([stored()[0]?.sendId, lines()[0]?.sendId]).toEqual([sendId, sendId]);
  const original = localStorage.getItem(LINES);
  const restoreRead = unreadableFailures(mode);
  await act(async () => Stream.latest.send({ kind: "config", profile: { email: "", subject: first } }));
  await flush();
  const held = stored().map(row => [row.sendId, row.account]);
  view.unmount();
  vi.clearAllTimers();
  restoreRead();
  const untouched = localStorage.getItem(LINES) === original;
  currentSubject = crypto.randomUUID();
  const other = await secondTab();
  const foreign = { visible: visibleRetries(other.tab), pending: other.tab.container.textContent?.includes(WORDS) };
  await act(async () => other.tab.container.querySelectorAll("button").forEach(button => {
    if (button.textContent?.trim() === "Retry") button.click();
  }));
  await flush();
  other.tab.unmount();
  currentSubject = first;
  view = (await secondTab()).tab;
  expect({ held, untouched, foreign, posted: posts.map(request => request.body.sendId), owner: lines()[0]?.account, visible: retries().length, outbox: stored() }).toEqual({
    held: [[sendId, undefined]], untouched: true, foreign: { visible: 0, pending: false }, posted: [sendId], owner: first, visible: 1, outbox: [],
  });
});

it.each(["online", "storage"])("resumes a blocked failure claim on %s without another POST", async event => {
  vi.setSystemTime(Date.now() + MINUTE);
  const subject = crypto.randomUUID();
  await leaveFailedHandoff();
  const sendId = posts[0]!.body.sendId;
  const restoreRead = unreadableFailures("throw");
  await act(async () => Stream.latest.send({ kind: "config", profile: { email: "", subject } }));
  await flush();
  const held = stored().map(row => [row.sendId, row.account]);
  restoreRead();
  await act(async () => { window.dispatchEvent(new Event(event)); });
  await flush();
  expect({ held, resumed: lines().map(row => [row.sendId, row.account]), visible: retries().length, posted: posts.length, outbox: stored() }).toEqual({
    held: [[sendId, undefined]], resumed: [[sendId, subject]], visible: 1, posted: 1, outbox: [],
  });
});

it.each(["throw", "json"])("blocks replay of an unreadable failure until storage recovers (%s)", async mode => {
  vi.setSystemTime(Date.now() + MINUTE);
  const pending = entry();
  localStorage.setItem(OUTBOX, JSON.stringify([pending]));
  const failed = { ...line(), at: pending.at };
  seedLine(failed);
  const restoreRead = unreadableFailures(mode);
  await start();
  const held = stored().map(row => row.sendId);
  restoreRead();
  await act(async () => { window.dispatchEvent(new Event("online")); });
  await flush();
  expect({ held, replayed: posts.length, visible: retries().length, outbox: stored(), failed: lines().map(row => row.sendId) }).toEqual({
    held: ["spoken"], replayed: 0, visible: 1, outbox: [], failed: ["spoken"],
  });
});

it("confirms both failed lines before releasing racing outbox entries without Web Locks", async () => {
  Reflect.deleteProperty(navigator, "locks");
  await start({ composer: false });
  const other = await secondTab(false);
  const replies: Array<(response: Response) => void> = [];
  post = () => new Promise(resolve => { replies.push(resolve); });
  await send("left");
  await send("right", other.dispatch);
  await flush();
  const ids = () => stored().map(row => String(row.sendId)).sort();
  expect(ids()).toEqual(["left", "right"]);
  expect(replies).toHaveLength(2);
  const read = Storage.prototype.getItem;
  const old = localStorage.getItem(LINES);
  const writes: string[][] = [];
  const early: string[] = [];
  const confirmed = new Set<string>();
  const startTime = Date.now();
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key) {
    const value = read.call(this, key);
    if (key !== LINES) return value;
    // Both tabs read before either write is visible to the other.
    if (writes.length < 2) return old;
    if (Date.now() - startTime >= 50) {
      for (const row of JSON.parse(value ?? "{}")[draftId] ?? []) confirmed.add(row.sendId);
    }
    return value;
  });
  atWrite = (key, value) => {
    if (key === LINES) writes.push(JSON.parse(value)[draftId].map((row: { sendId: string }) => row.sendId));
    if (key === OUTBOX) {
      for (const id of ids()) if (!value.includes(id) && !confirmed.has(id)) early.push(id);
    }
  };
  for (const reply of replies) reply(await refused());
  await flush(49);
  const during = ids();
  await flush(1);
  const merged = ids();
  await flush(50);
  expect({ initial: writes.slice(0, 2), during, merged, early, final: ids(), failed: lines().map(row => row.sendId).sort() }).toEqual({
    initial: [["left"], ["right"]], during: ["left", "right"], merged: ["left"], early: [], final: [], failed: ["left", "right"],
  });
});

it("waits for a durable handoff to read back before a lockless claim releases it", async () => {
  vi.setSystemTime(Date.now() + MINUTE);
  await leaveFailedHandoff();
  const sendId = posts[0]!.body.sendId;
  const subject = crypto.randomUUID();
  Reflect.deleteProperty(navigator, "locks");
  await act(async () => Stream.latest.send({ kind: "config", profile: { email: "", subject } }));
  await flush(49);
  const during = stored().map(row => [row.sendId, row.account]);
  await flush(1);
  expect({ during, outbox: stored(), failed: lines().map(row => [row.sendId, row.account]), posts: posts.length }).toEqual({
    during: [[sendId, undefined]], outbox: [], failed: [[sendId, subject]], posts: 1,
  });
});

it("resumes a historical claim after an unreadable list becomes available", async () => {
  seedLine(line("older", null));
  const restoreRead = unreadableFailures("throw");
  await start();
  const hidden = retries().length;
  restoreRead();
  await act(async () => { window.dispatchEvent(new Event("online")); });
  await flush();
  expect({ hidden, after: retries().length, owner: lines()[0]?.account, posted: posts.length }).toEqual({
    hidden: 0, after: 1, owner: account, posted: 0,
  });
});

it("resumes retirement after an unreadable list recovers without replay", async () => {
  let reply!: (response: Response) => void;
  post = () => new Promise(resolve => { reply = resolve; });
  await start();
  await send();
  await flush();
  const restoreRead = unreadableFailures("json");
  reply(Response.json({ ok: true }));
  await flush();
  const held = stored().map(row => row.retireLine);
  restoreRead();
  await act(async () => { window.dispatchEvent(new Event("storage")); });
  await flush();
  expect({ held, retired: stored(), posted: posts.length, visible: retries().length }).toEqual({
    held: [true], retired: [], posted: 1, visible: 0,
  });
});

it.each(["request", "all"])("keeps an unreadable handoff private when storage refuses the deferred owner (%s)", async denial => {
  vi.setSystemTime(Date.now() + MINUTE);
  const first = crypto.randomUUID();
  await leaveFailedHandoff();
  const sendId = posts[0]!.body.sendId;
  expect([stored()[0]?.sendId, lines()[0]?.sendId]).toEqual([sendId, sendId]);
  let refusedOwner = false;
  const restoreRead = unreadableFailures("throw");
  rejectWrite = key => {
    if (key === "murage-draft-deferred-claim") refusedOwner = true;
    return denial === "all" || key === "murage-draft-deferred-claim";
  };
  await act(async () => Stream.latest.send({ kind: "config", profile: { email: "", subject: first } }));
  await flush();
  const before = stored().map(row => [row.sendId, row.account]);
  view.unmount();
  vi.clearAllTimers();
  restoreRead();
  rejectWrite = () => false;
  currentSubject = crypto.randomUUID();
  view = (await secondTab()).tab;
  const foreign = { visible: retries().length, words: view.container.textContent?.includes(WORDS) };
  await click("Retry");
  view.unmount();
  currentSubject = first;
  view = (await secondTab()).tab;
  expect({ refusedOwner, before, foreign, attempts: posts.length, held: stored().map(row => row.sendId), failed: lines().map(row => [row.sendId, row.account]), visible: retries().length }).toEqual({
    refusedOwner: true, before: [[sendId, undefined]], foreign: { visible: 0, words: false }, attempts: 1,
    held: denial === "all" ? [sendId] : [], failed: [[sendId, denial === "all" ? undefined : first]], visible: denial === "all" ? 0 : 1,
  });
});

it("recovers a refused deferred owner in the original tab when quota returns", async () => {
  vi.setSystemTime(Date.now() + MINUTE);
  const subject = crypto.randomUUID();
  await leaveFailedHandoff();
  const sendId = posts[0]!.body.sendId;
  const restoreRead = unreadableFailures("throw");
  rejectWrite = () => true;
  await act(async () => Stream.latest.send({ kind: "config", profile: { email: "", subject } }));
  await flush();
  const held = stored().map(row => [row.sendId, row.account]);
  restoreRead();
  rejectWrite = () => false;
  await act(async () => { window.dispatchEvent(new Event("online")); });
  await flush();
  expect({ held, recovered: lines().map(row => [row.sendId, row.account]), visible: retries().length, posted: posts.length, outbox: stored() }).toEqual({
    held: [[sendId, undefined]], recovered: [[sendId, subject]], visible: 1, posted: 1, outbox: [],
  });
});

it.each(["permit", "request", "both", "verification"])("protects the first owner across an interrupted claim (%s)", async gap => {
  vi.setSystemTime(Date.now() + MINUTE);
  const first = crypto.randomUUID();
  await leaveFailedHandoff();
  const sendId = posts[0]!.body.sendId;
  expect([stored()[0]?.sendId, lines()[0]?.sendId]).toEqual([sendId, sendId]);
  const read = Storage.prototype.getItem;
  const spy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key) {
    if ((key === "murage-draft-claim-permit" && (gap === "permit" || gap === "both"))
      || (key === "murage-draft-deferred-claim" && (gap === "request" || gap === "both"))) {
      throw new DOMException("unavailable", "SecurityError");
    }
    return read.call(this, key);
  });
  if (gap === "verification") Reflect.deleteProperty(navigator, "locks");
  await act(async () => Stream.latest.send({ kind: "config", profile: { email: "", subject: first } }));
  await flush(49);
  const held = [stored()[0]?.sendId, lines()[0]?.account];
  view.unmount();
  vi.clearAllTimers();
  spy.mockRestore();
  currentSubject = crypto.randomUUID();
  view = (await secondTab()).tab;
  const foreign = { visible: retries().length, words: view.container.textContent?.includes(WORDS) };
  await click("Retry");
  view.unmount();
  currentSubject = first;
  view = (await secondTab()).tab;
  expect({ held, foreign, attempts: posts.length, failed: lines().map(row => [row.sendId, row.account]), visible: retries().length }).toEqual({
    held: [sendId, undefined], foreign: { visible: 0, words: false }, attempts: 1,
    failed: [[sendId, gap === "both" ? undefined : first]], visible: gap === "both" ? 0 : 1,
  });
});

async function interruptClaim(owner: string, failed: boolean) {
  vi.setSystemTime(Date.now() + MINUTE);
  current = "";
  if (failed) await leaveFailedHandoff({ composer: false });
  else {
    post = offline;
    await speak({ composer: false });
  }
  const sendId = posts[0]!.body.sendId;
  const restoreRead = unreadableFailures("throw");
  await act(async () => Stream.latest.send({ kind: "config", profile: { email: "", subject: owner } }));
  await flush();
  restoreRead();
  expect(stored()[0]).toMatchObject({ sendId, text: WORDS });
  expect(JSON.parse(localStorage.getItem("murage-draft-deferred-claim") ?? "{}").account).toBe(owner);
  return sendId;
}

it.each(["pending", "failed"])("keeps an interrupted claim private on a redacted restart (%s)", async phase => {
  const owner = crypto.randomUUID();
  const sendId = await interruptClaim(owner, phase === "failed");
  const now = Date.now();
  view.unmount();
  vi.clearAllTimers();
  vi.setSystemTime(now);

  post = async () => Response.json({ ok: true });
  const redacted = await secondTab();
  const hidden = {
    pending: [...redacted.pending], words: redacted.tab.container.textContent?.includes(WORDS),
    rows: redacted.tab.container.querySelectorAll("[data-queued-stack]").length,
    retries: visibleRetries(redacted.tab), posts: posts.length, held: stored().map(row => row.sendId),
  };
  redacted.tab.unmount();
  currentSubject = owner;
  view = (await secondTab()).tab;
  const recovered = retries().length;
  if (phase === "failed") await click("Retry");
  await flush(5_000);
  expect({ hidden, recovered, sent: posts.map(p => [p.body.sendId, p.body.text]), outbox: stored(), failed: lines() }).toEqual({
    hidden: { pending: [], words: false, rows: 0, retries: 0, posts: 1, held: [sendId] },
    recovered: phase === "failed" ? 1 : 0, sent: [[sendId, WORDS], [sendId, WORDS]], outbox: [], failed: [],
  });
});

it("does not count or clear a deferred owner's words on a redacted restart at sign-out", async () => {
  const owner = crypto.randomUUID();
  const sendId = await interruptClaim(owner, true);
  const signOut = vi.fn(async () => undefined);
  vi.stubGlobal("murageNative", { hello: async () => ({ version: 1, methods: ["signOut"] }), signOut });
  await nativeHello();
  const now = Date.now();
  view.unmount();
  vi.clearAllTimers();
  vi.setSystemTime(now);
  await start({ settings: true });
  await click("Sign out this device");
  const warned = view.container.textContent?.includes(NOTICE);
  await click("Sign out");
  view.unmount();
  currentSubject = owner;
  view = (await secondTab()).tab;
  expect({ warned, left: signOut.mock.calls.length, retries: retries().length, failed: lines().map(row => [row.sendId, row.account]), posts: posts.length }).toEqual({
    warned: false, left: 1, retries: 1, failed: [[sendId, owner]], posts: 1,
  });
});

async function askHelp(text = WORDS) {
  view.rerender(h(StoreProvider, null, h(HelpAsk, { screenTitle: "Settings", onOpenChat: vi.fn() })));
  const input = view.container.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("Ask");
}

async function resendChip(threadId: string, replacement: boolean, sendId = "original") {
  const target = { attemptId: "attempt", receiptRevision: 2, bindingEpoch: 1 };
  await act(async () => Stream.latest.send({ kind: "sends", threadId, pending: [
    { queueId: sendId === "original" ? "old" : `queue-${sendId}`, sendId, text: WORDS, state: "refused", ...(replacement ? target : {}) },
  ] }));
  await click("Send again");
}

it.each(["Help question", "Help resend", "bot resend", "room resend", "legacy bot", "legacy room", "unsigned Help", "unsigned room resend", "paired Help question", "paired Help resend"])(
  "late receipt ownership through %s", async route => {
    const room = route.includes("room");
    const help = route.includes("Help");
    const unsigned = route.startsWith("unsigned");
    const replacement = route.endsWith("resend");
    const { threadId } = room ? group : bot;
    const target = { attemptId: "attempt", receiptRevision: 2, bindingEpoch: 1 };
    Object.assign(bot, { chiefOfStaff: true, chiefScope: "workspace" });
    const desktop = help && !unsigned && !route.startsWith("paired");
    current = desktop ? account : "";
    currentSubject = desktop || unsigned ? undefined : crypto.randomUUID();
    const profile = { email: current, subject: currentSubject };
    const count = help && replacement ? 2 : 1;
    const results = [];
    for (const switchOwner of [true, false]) {
      if (switchOwner) await start({ room });
      else {
        // H133 restores this account's own kept Help question after a reload; the second press starts from an empty box.
        for (const key of Object.keys(localStorage)) if (/^murage\.help\.(record|draft):/.test(key)) localStorage.removeItem(key);
        await restart({ room });
      }
      await act(async () => Stream.latest.send({ kind: "config", profile, sendActionContract: 1 }));
      await flush();
      let answer!: (result: Response) => void;
      posts = [];
      post = () => new Promise(resolve => { answer = resolve; });
      if (help) {
        await askHelp();
        if (replacement) {
          answer(Response.json({ receipt: { ...target, contract: 1, botId: bot.id, threadId, sendId: posts[0]!.body.sendId,
            state: "refused", delivery: "not_submitted", actions: { resend: true } } }));
          await flush();
          expect(button("Send again")).toBeDefined();
          await click("Send again");
        }
        view.rerender(h(StoreProvider, null, h(Probe, { room })));
      } else {
        await resendChip(threadId, replacement);
        await act(async () => Stream.latest.send({ kind: "sends", threadId, pending: [] }));
      }
      expect(posts, route).toHaveLength(count);
      const { body, path } = posts.at(-1)!;
      expect(path).toContain(replacement ? "/send-actions" : "/messages");
      expect(replacement ? body.kind : help ? body.noSteer : body.resend).toBe(replacement ? "resend" : true);
      const text = stored()[0]!.text;
      expect(text).toContain(WORDS);
      if (switchOwner) {
        await act(async () => Stream.latest.send({ kind: "config", profile: { email: desktop ? otherAccount : "", subject: crypto.randomUUID() } }));
        await flush();
      }
      const pendingBeforeAnswer = switchOwner && (state.pendingQueued[threadId] ?? []).some(row => row.text === text);
      const message = { id: "late-row", role: "user", kind: "text", text, at: Date.now() };
      answer(Response.json(replacement ? {
        actionId: body.actionId, replacementSendId: body.replacementSendId, replacementAttemptId: "next",
        receipt: { state: "queued", queueId: "late" },
      } : { ok: true, threadId, message, queued: true, queueId: "late" }));
      await flush();
      expect(stored(), route).toHaveLength(0);
      const chat = (room ? state.groups : state.bots).find(row => row.threadId === threadId);
      results.push({
        pendingBeforeAnswer, queued: (state.pendingQueued[threadId] ?? []).map(row => row.text),
        message: chat?.messages.some(row => row.id === message.id),
        visible: view.container.textContent?.includes(WORDS), pending: stored().length, posts: posts.length,
      });
    }
    expect(results, route).toEqual([
      { pendingBeforeAnswer: false, queued: [], message: false, visible: false, pending: 0, posts: count },
      { pendingBeforeAnswer: false, queued: [expect.stringContaining(WORDS)], message: !replacement, visible: true, pending: 0, posts: count },
    ]);
  },
);

it("late receipt ownership while Help waits for the outbox lock", async () => {
  current = "";
  currentSubject = crypto.randomUUID();
  await start();
  let answer!: (result: Response) => void;
  const response = new Promise<Response>(resolve => { answer = resolve; });
  post = () => response;
  let release!: () => void;
  lock = new Promise<void>(resolve => { release = resolve; });
  await act(() => dispatch({ type: "send", sendId: "waiting", botId: bot.id, threadId: bot.threadId, text: WORDS, noSteer: true }));
  await act(async () => Stream.latest.send({ kind: "config", profile: { email: "", subject: crypto.randomUUID() } }));
  await flush();
  release();
  await flush();
  const foreign = {
    visible: view.container.textContent?.includes(WORDS), queued: state.pendingQueued[bot.threadId] ?? [],
    posts: posts.length, held: stored().map(row => row.account),
  };
  await act(async () => Stream.latest.send({ kind: "config", profile: { email: "", subject: currentSubject } }));
  await flush();
  await act(async () => Stream.latest.send({ kind: "config", profile: { email: "" } }));
  await flush();
  answer(Response.json({ queued: true, queueId: "late", threadId: bot.threadId }));
  await flush();
  expect({
    foreign, resumed: posts.map(call => call.body.sendId), pending: stored(), late: state.pendingQueued[bot.threadId] ?? [],
  }).toEqual({
    foreign: { visible: false, queued: [], posts: 0, held: [currentSubject] }, resumed: ["waiting"], pending: [], late: [],
  });
});

it.each(["Help", "bot resend", "legacy room"])("late receipt ownership on restart through unsigned %s", async route => {
  const room = route === "legacy room";
  const { threadId } = room ? group : bot;
  current = "";
  Object.assign(bot, { chiefOfStaff: true, chiefScope: "workspace" });
  post = () => new Promise(() => {});
  await start({ room });
  await act(async () => Stream.latest.send({ kind: "config", profile: { email: "" }, sendActionContract: 1 }));
  if (route === "Help") await askHelp();
  else await resendChip(threadId, !room);
  const id = stored()[0]!.sendId;
  expect(posts).toHaveLength(1);
  let config!: (answer: Response) => void;
  configPending = new Promise(resolve => { config = resolve; });
  const reload = async () => {
    const now = Date.now();
    view.unmount();
    vi.clearAllTimers();
    vi.setSystemTime(now);
    await start({ room });
  };
  await reload();
  const inspect = () => ({ posts: posts.length, visible: view.container.textContent?.includes(WORDS), held: stored().map(row => row.sendId) });
  const before = inspect();
  config(Response.json({ surface, composio: {}, profile: { email: "", subject: crypto.randomUUID() } }));
  await flush();
  const foreign = inspect();
  configPending = undefined;
  await reload();
  const hidden = { posts: 1, visible: false, held: [id] };
  expect({ before, foreign, resumed: posts.map(call => call.body.replacementSendId ?? call.body.sendId) }).toEqual({
    before: hidden, foreign: hidden, resumed: [id, id],
  });
});

it("late receipt ownership while unsigned Help waits for thread settings", async () => {
  current = "";
  Object.assign(bot, { chiefOfStaff: true, chiefScope: "workspace" });
  await start();
  const request = fetch;
  let save!: (result: Response) => void;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    init?.method === "PATCH" && String(input).endsWith(`/tasks/${bot.threadId}`)
      ? new Promise<Response>(resolve => { save = resolve; }) : request(input, init));
  await act(async () => dispatch({ type: "updateTask", botId: bot.id, threadId: bot.threadId, patch: { title: "Next" } }));
  await askHelp();
  const id = stored()[0]!.sendId;
  expect(posts).toHaveLength(0);
  view.rerender(h(StoreProvider, null, h(Probe)));
  await act(async () => Stream.latest.send({ kind: "config", profile: { email: "", subject: crypto.randomUUID() } }));
  await flush();
  save(Response.json({}));
  await flush();
  const foreign = { posts: posts.length, held: stored().map(row => row.sendId) };
  await act(async () => Stream.latest.send({ kind: "config", profile: { email: "" } }));
  await flush();
  expect({ foreign, resumed: posts.map(call => call.body.sendId), pending: stored() }).toEqual({
    foreign: { posts: 0, held: [id] }, resumed: [id], pending: [],
  });
});

it.each(["Help", "unsigned Help", "legacy bot", "legacy room", "replacement", "list first", "list refresh", "notice first", "unsigned replacement refresh"])(
  "queued receipt before profile change via %s", async route => {
    const room = route === "legacy room";
    const replacement = route.includes("replacement");
    const { threadId } = room ? group : bot;
    current = "";
    currentSubject = route.startsWith("unsigned") ? undefined : crypto.randomUUID();
    Object.assign(bot, { chiefOfStaff: true, chiefScope: "workspace" });
    await start({ room });
    await act(async () => Stream.latest.send({ kind: "config", profile: { email: "", subject: currentSubject }, sendActionContract: 1 }));
    let answer!: (result: Response) => void;
    post = () => new Promise(resolve => { answer = resolve; });
    if (replacement || route.startsWith("legacy")) await resendChip(threadId, replacement);
    else {
      await askHelp();
      view.rerender(h(StoreProvider, null, h(Probe)));
    }
    const body = posts[0]!.body;
    const queueId = "accepted";
    const text = stored()[0]!.text;
    const refresh = () => act(async () => Stream.latest.send({ kind: "sends", threadId, pending: [{ queueId, text, state: "queued", sendId: body.replacementSendId }] }));
    if (route.endsWith("first")) await refresh();
    answer(Response.json(replacement ? {
      actionId: body.actionId, replacementSendId: body.replacementSendId, replacementAttemptId: "next",
      receipt: { state: "queued", queueId },
    } : { queued: true, threadId, queueId, ...(route === "notice first" ? { noticeCode: "savedForRestart" } : {}) }));
    await flush();
    if (route.endsWith("refresh")) await refresh();
    const shown = () => ({
      queued: (state.pendingQueued[threadId] ?? []).filter(row => row.queueId === queueId).map(row => row.text),
      visible: view.container.textContent?.includes(WORDS),
    });
    const owner = shown();
    await act(async () => Stream.latest.send({ kind: "config", profile: { email: "", subject: route === "replacement" ? undefined : crypto.randomUUID() } }));
    await flush();
    expect({ owner, foreign: shown(), posts: posts.length, held: stored() }, route).toEqual({
      owner: { queued: [expect.stringContaining(WORDS)], visible: true },
      foreign: { queued: [], visible: false }, posts: 1, held: [],
    });
  },
);

it.each(["unsigned Help question", "unsigned legacy bot", "unsigned legacy room", "owned legacy bot", "ownerless Help", "owned replacement", "unsigned replacement",
  "refusal list then replacement", "owned Help replacement", "unsigned Help replacement", "other tab unsigned Help question", "other tab unsigned legacy bot",
  "answer first unsigned Help question", "answer first unsigned legacy bot"])(
  "sending row listed before profile change via %s", async route => {
    const room = route.endsWith("room");
    const kept = route === "ownerless Help";
    const replacement = route.includes("replacement");
    const legacy = route.includes("legacy");
    const { threadId } = room ? group : bot;
    current = "";
    currentSubject = (replacement || legacy) && !route.includes("unsigned") ? crypto.randomUUID() : undefined;
    Object.assign(bot, { chiefOfStaff: true, chiefScope: "workspace" });
    await start({ room });
    await act(async () => Stream.latest.send({ kind: "config", profile: { email: "", ...(currentSubject ? { subject: currentSubject } : {}) }, sendActionContract: 1 }));
    let answer!: (result: Response) => void;
    post = () => new Promise(resolve => { answer = resolve; });
    const help = route.includes("Help");
    if (!help) await resendChip(threadId, replacement);
    else {
      await askHelp();
      if (replacement) {
        answer(Response.json({ receipt: { attemptId: "attempt", receiptRevision: 2, bindingEpoch: 1, contract: 1, botId: bot.id, threadId,
          sendId: posts[0]!.body.sendId, state: "refused", delivery: "not_submitted", actions: { resend: true } } }));
        await flush();
        await click("Send again");
      }
    }
    if (!legacy) view.rerender(h(StoreProvider, null, h(Probe, { room })));
    const { text } = stored()[0]!;
    const body = posts.at(-1)!.body;
    // The ids the real server lists: a replacement's own id, a legacy press's r-<actionId> (server/send-store.ts:735,
    // pinned by server/pm-sends-102-r3-api.test.ts:193), otherwise the send id.
    const sendId = replacement ? body.replacementSendId : legacy ? `r-${String(body.actionId)}` : stored()[0]!.sendId;
    const reply = () => answer(Response.json(replacement ? {
      actionId: body.actionId, replacementSendId: body.replacementSendId, replacementAttemptId: "next",
      receipt: { state: "queued", queueId: "listed" },
    } : { queued: true, threadId, queueId: "listed" }));
    if (route.startsWith("other tab")) {
      // A second tab on the same storage learns the server has the send and retires the shared entry while this POST is out.
      const own = Stream.latest;
      snapshot = { bots: [bot], groups: [group], pendingSends: { [threadId]: [
        ...(legacy ? [{ queueId: "old", sendId: String(body.sendId), text, state: "refused" }] : []),
        { queueId: "listed", sendId, text, state: "queued" },
      ] } };
      post = async () => Response.json({ queued: true, threadId, queueId: "listed" });
      const other = await secondTab(false);
      await flush();
      other.tab.unmount();
      Stream.latest = own;
      expect(stored(), "retired by the other tab").toEqual([]);
    }
    if (route.startsWith("answer first")) {
      reply();
      await flush();
      expect(stored(), "retired by the answer").toEqual([]);
    }
    if (route.startsWith("refusal list")) {
      await act(async () => Stream.latest.send({ kind: "sends", threadId, pending: [
        { queueId: "old", sendId: "original", text: WORDS, state: "refused", attemptId: "attempt", receiptRevision: 2, bindingEpoch: 1 },
      ] }));
      await flush();
    }
    // An unrelated server row (another send, no owner known here) is H133 frame policy; this fix must leave it as it was.
    const unrelated = { queueId: "unrelated", text: "another line", state: "queued" as const };
    await act(async () => Stream.latest.send({ kind: "sends", threadId, pending: [unrelated, { queueId: "listed", text, state: "sending", sendId }] }));
    await flush();
    const shown = () => ({
      queued: (state.pendingQueued[threadId] ?? []).filter(row => row.text.includes(WORDS)).map(row => row.queueId),
      unrelated: (state.pendingQueued[threadId] ?? []).some(row => row.queueId === unrelated.queueId),
      visible: view.container.textContent?.includes(WORDS),
    });
    const owner = shown();
    await act(async () => Stream.latest.send({ kind: "config", profile: kept ? {} : { email: "", subject: crypto.randomUUID() } }));
    await flush();
    const switched = shown();
    if (!route.startsWith("answer first")) reply();
    await flush();
    // Until its POST answers, a legacy press also keeps its own Sending line: the server lists it under r-<actionId>.
    const mine = legacy && !route.startsWith("answer first") ? ["listed", `sending:${String(body.sendId)}`] : ["listed"];
    expect({ owner, switched, foreign: shown(), posts: posts.length, held: stored() }, route).toEqual({
      owner: { queued: mine, unrelated: true, visible: true },
      switched: kept ? owner : { queued: [], unrelated: true, visible: false },
      foreign: kept ? owner : { queued: [], unrelated: true, visible: false }, posts: help && (replacement || route.startsWith("other tab")) ? 2 : 1, held: [],
    });
  },
);

// H133 joint proof (MAIN :27619/:27795): rows the server lists AFTER a paired switch (Help closed, both emails empty) reach
// the next account through a later list, a reload's hello snapshot or a tab that never saw the press. Distinct queue and send ids.
it.each(["Help question", "Help replacement", "owned replacement", "owned legacy bot", "unsigned Help question", "unsigned legacy bot"])(
  "H133-LATER-FRAMES: a row listed after the paired switch via %s stays with its owner", async route => {
    const replacement = route.includes("replacement");
    const legacy = route.includes("legacy");
    const help = route.includes("Help");
    const { threadId } = bot;
    const owner = route.startsWith("unsigned") ? undefined : crypto.randomUUID();
    const next = crypto.randomUUID();
    current = "";
    currentSubject = owner;
    Object.assign(bot, { chiefOfStaff: true, chiefScope: "workspace" });
    snapshot = { bots: [bot], groups: [group] };
    await start();
    await act(async () => Stream.latest.send({ kind: "config", profile: { email: "", ...(owner ? { subject: owner } : {}) }, sendActionContract: 1 }));
    let answer!: (result: Response) => void;
    post = () => new Promise(resolve => { answer = resolve; });
    if (!help) await resendChip(threadId, replacement);
    else {
      await askHelp();
      if (replacement) {
        answer(Response.json({ receipt: { attemptId: "attempt", receiptRevision: 2, bindingEpoch: 1, contract: 1, botId: bot.id, threadId,
          sendId: posts[0]!.body.sendId, state: "refused", delivery: "not_submitted", actions: { resend: true } } }));
        await flush();
        await click("Send again");
      }
      // Help closes before the switch: only the composer stays on screen.
      view.rerender(h(StoreProvider, null, h(Probe, {})));
    }
    await flush();
    const body = posts.at(-1)!.body;
    const text = stored().find(row => String(row.text).includes(WORDS))?.text as string ?? WORDS;
    const sendId = replacement ? String(body.replacementSendId) : legacy ? `r-${String(body.actionId)}` : String(body.sendId);
    // "sending" rows draw their words (a waiting row folds them), so the shown text is checked as well as the state.
    const listed = { queueId: `queue-${sendId}`, sendId, text, state: "sending" as const };
    const unrelated = { queueId: "unrelated-queue", sendId: "unrelated-send", text: "another device's line", state: "queued" as const };
    const frame = () => act(async () => Stream.latest.send({ kind: "sends", threadId, pending: [unrelated, listed] }));
    const shown = () => ({
      mine: (state.pendingQueued[threadId] ?? []).filter(row => row.text.includes(WORDS)).map(row => row.queueId),
      unrelated: (state.pendingQueued[threadId] ?? []).some(row => row.queueId === unrelated.queueId),
      visible: view.container.textContent?.includes(WORDS),
    });
    currentSubject = next;
    await act(async () => Stream.latest.send({ kind: "config", profile: { email: "", subject: next }, sendActionContract: 1 }));
    await flush();
    await frame();
    await flush();
    const later = shown();
    snapshot = { bots: [bot], groups: [group], pendingSends: { [threadId]: [unrelated, listed] } };
    await restart();
    const reloaded = shown();
    await frame();
    await flush();
    const reloadedLater = shown();
    const own = Stream.latest;
    const other = await secondTab();
    const unseen = { mine: [...other.pending].filter(row => row.includes(WORDS)), unrelated: other.pending.has(unrelated.text) };
    other.tab.unmount();
    Stream.latest = own;
    currentSubject = owner;
    await restart();
    await frame();
    await flush();
    const recalled = shown();
    const none = { mine: [], unrelated: true, visible: false };
    expect({ later, reloaded, reloadedLater, unseen, recalled }, route).toEqual({
      later: none, reloaded: none, reloadedLater: none, unseen: { mine: [], unrelated: true },
      recalled: { mine: expect.arrayContaining([listed.queueId]), unrelated: true, visible: true },
    });
  },
);

// H133 r15 (Astra rv-71aeb328bf High 1): an unsigned press is marked "" under its listed id. After a paired switch, the
// server's committed user `message` frame for that id stays out of the next account's transcript and the marker stays;
// the unsigned context that pressed it still sees it.
it.each(["unsigned Help question", "unsigned legacy bot", "unsigned Help replacement", "control unsigned Help question", "control unsigned legacy bot"])(
  "H133-MESSAGE-FRAME: a committed message for a press via %s reaches only its own context", async route => {
    const replacement = route.includes("replacement");
    const legacy = route.includes("legacy");
    const help = route.includes("Help");
    const control = route.startsWith("control");
    const { threadId } = bot;
    current = "";
    currentSubject = undefined;
    Object.assign(bot, { chiefOfStaff: true, chiefScope: "workspace" });
    snapshot = { bots: [bot], groups: [group] };
    await start();
    await act(async () => Stream.latest.send({ kind: "config", profile: { email: "" }, sendActionContract: 1 }));
    let answer!: (result: Response) => void;
    post = () => new Promise(resolve => { answer = resolve; });
    if (!help) await resendChip(threadId, replacement);
    else {
      await askHelp();
      if (replacement) {
        answer(Response.json({ receipt: { attemptId: "attempt", receiptRevision: 2, bindingEpoch: 1, contract: 1, botId: bot.id, threadId,
          sendId: posts[0]!.body.sendId, state: "refused", delivery: "not_submitted", actions: { resend: true } } }));
        await flush();
        await click("Send again");
      }
      view.rerender(h(StoreProvider, null, h(Probe, {})));
    }
    await flush();
    const body = posts.at(-1)!.body;
    const sendId = replacement ? String(body.replacementSendId) : legacy ? `r-${String(body.actionId)}` : String(body.sendId);
    const marker = () => localStorage.getItem(`murage-queue-owner:${sendId}`);
    const pressed = marker();
    if (!control) {
      currentSubject = crypto.randomUUID();
      await act(async () => Stream.latest.send({ kind: "config", profile: { email: "", subject: currentSubject }, sendActionContract: 1 }));
      await flush();
    }
    answer(Response.json(replacement ? {
      actionId: body.actionId, replacementSendId: body.replacementSendId, replacementAttemptId: "next", receipt: { state: "queued", queueId: `queue-${sendId}` },
    } : { queued: true, threadId, queueId: `queue-${sendId}` }));
    await flush();
    // The Composer probe draws no transcript, so the transcript is read from the store the chat view renders.
    const message = { id: `committed-${sendId}`, role: "user", kind: "text", text: WORDS, sendId, queueId: `queue-${sendId}`, at: Date.now() };
    const has = (s: typeof state) => { const row = s.bots.find(b => b.id === bot.id); return Boolean(row?.messages.some(m => m.id === message.id) || row?.activeLeafId === message.id); };
    // Another tab on the same storage already runs as account B and gets the same broadcast after this tab.
    const own = Stream.latest;
    currentSubject = crypto.randomUUID();
    const other = await secondTab(false);
    const otherStream = Stream.latest;
    Stream.latest = own;
    await act(async () => own.send({ kind: "message", threadId, message }));
    await flush();
    await act(async () => otherStream.send({ kind: "message", threadId, message }));
    await flush();
    const seen = { message: has(state), otherTab: has(other.state()), marker: marker() };
    other.tab.unmount();
    expect({ pressed, seen }, route).toEqual({
      pressed: "",
      seen: control ? { message: true, otherTab: false, marker: "" } : { message: false, otherTab: false, marker: "" },
    });
  },
);

// H133 + A2 (Astra precheck on 084269e228): A2 stamps a legacy Send again with its account; a Settings sign-out deletes it
// like a Help Ask or a pending Send again, and the same subject re-pairing never replays it.
it("H133-SIGNOUT-LEGACY: a Settings sign-out deletes this account's pending legacy Send again; re-pair and reload never replay it", async () => {
  const owner = crypto.randomUUID();
  current = "";
  currentSubject = owner;
  await start();
  await act(async () => Stream.latest.send({ kind: "config", profile: { email: "", subject: owner }, sendActionContract: 1 }));
  post = () => new Promise(() => {});
  await resendChip(bot.threadId, false);
  await flush();
  const pressed = { posts: posts.length, held: stored().filter(row => row.resend && row.account === owner).length };
  vi.stubGlobal("murageNative", { hello: async () => ({ version: 1, methods: ["signOut"] }), signOut: vi.fn(async () => undefined) });
  await nativeHello();
  view.unmount();
  await start({ settings: true });
  await click("Sign out this device");
  await click("Sign out");
  await flush();
  const afterSignOut = stored().filter(row => row.resend).length;
  view.unmount();
  posts = [];
  post = async () => Response.json({ ok: true });
  await start();
  await flush(MINUTE);
  expect({ pressed, afterSignOut, held: stored().filter(row => row.resend).length, replayed: posts.length }).toEqual({
    pressed: { posts: 1, held: 1 }, afterSignOut: 0, held: 0, replayed: 0,
  });
});

// H133 r15 (Astra rv-71aeb328bf High 2): the sign-out fence is written before the Help and resend entries are deleted.
// A crash between the two leaves them on disk; the restart under that fence deletes this subject's entries before
// the same subject re-pairs, and nothing is posted. Another account's entry and an unsigned one stay (belongs(), :26844).
it.each(["Help question", "Send again", "legacy Send again"])(
  "H133-SIGNOUT-CRASH: a crash after the sign-out fence never replays a pending %s after same-subject re-pair", async route => {
    const owner = crypto.randomUUID();
    const FENCE = "murage-draft-signed-out-at";
    current = "";
    currentSubject = owner;
    Object.assign(bot, { chiefOfStaff: true, chiefScope: "workspace" });
    await start();
    await act(async () => Stream.latest.send({ kind: "config", profile: { email: "", subject: owner }, sendActionContract: 1 }));
    post = () => new Promise(() => {});
    if (route === "Help question") {
      await askHelp();
      view.rerender(h(StoreProvider, null, h(Probe, {})));
    } else await resendChip(bot.threadId, route === "Send again");
    await flush();
    const mine = () => stored().filter(row => row.account === owner && String(row.text).includes(WORDS)).length;
    const pressed = { posts: posts.length, held: mine() };
    const [entry] = stored().filter(row => row.account === owner);
    const unsignedEntry: Record<string, unknown> = { ...entry!, sendId: "unsigned-send" };
    delete unsignedEntry.account;
    localStorage.setItem(OUTBOX, JSON.stringify([...stored(), { ...entry!, sendId: "other-send", account: "other-subject" }, unsignedEntry]));
    let crash: Record<string, string> | undefined;
    atWrite = (key, value) => {
      if (!crash && key === FENCE && typeof JSON.parse(value)[owner] === "number") crash = { ...(localStorage as unknown as Record<string, string>), [key]: value };
    };
    vi.stubGlobal("murageNative", { hello: async () => ({ version: 1, methods: ["signOut"] }), signOut: vi.fn(async () => undefined) });
    await nativeHello();
    view.unmount();
    await start({ settings: true });
    await click("Sign out this device");
    await click("Sign out");
    await flush();
    atWrite = () => {};
    view.unmount();
    // The crash: the process stops right after the fence write. A restart has no memory of the sign-out.
    localStorage.clear();
    for (const [key, value] of Object.entries(crash ?? {})) localStorage.setItem(key, value);
    const atCrash = mine();
    posts = [];
    post = async () => Response.json({ ok: true, queued: true, threadId: bot.threadId, queueId: "replayed" });
    const back = await secondTab(false);
    await act(async () => Stream.latest.send({ kind: "config", profile: { email: "", subject: owner }, sendActionContract: 1 }));
    await flush(MINUTE);
    back.tab.unmount();
    expect({ pressed, atCrash, replayed: posts.length, held: mine(), kept: stored().map(row => row.sendId).filter(id => id === "other-send" || id === "unsigned-send") }, route).toEqual({
      pressed: { posts: 1, held: 1 }, atCrash: 1, replayed: 0, held: 0, kept: ["other-send", "unsigned-send"],
    });
  },
);

// H133 r16 (MAIN :27914 delayed config): the switch happens while the tab reloads, and the next account's profile only
// arrives after the server has listed and committed the press. Before and after that profile the row and its message stay
// with the press owner; the owner's own reload shows them once its profile is known. Another device's row is the control.
it.each(["Help question", "Help replacement", "owned legacy bot", "unsigned Help question", "unsigned legacy bot"])(
  "H133-DELAYED-CONFIG: a press via %s stays with its owner when the next profile arrives after its frames", async route => {
    const replacement = route.includes("replacement");
    const legacy = route.includes("legacy");
    const help = route.includes("Help");
    const { threadId } = bot;
    const owner = route.startsWith("unsigned") ? undefined : crypto.randomUUID();
    current = "";
    currentSubject = owner;
    Object.assign(bot, { chiefOfStaff: true, chiefScope: "workspace" });
    await start();
    await act(async () => Stream.latest.send({ kind: "config", profile: { email: "", ...(owner ? { subject: owner } : {}) }, sendActionContract: 1 }));
    let answer!: (result: Response) => void;
    post = () => new Promise(resolve => { answer = resolve; });
    if (!help) await resendChip(threadId, replacement);
    else {
      await askHelp();
      if (replacement) {
        answer(Response.json({ receipt: { attemptId: "attempt", receiptRevision: 2, bindingEpoch: 1, contract: 1, botId: bot.id, threadId,
          sendId: posts[0]!.body.sendId, state: "refused", delivery: "not_submitted", actions: { resend: true } } }));
        await flush();
        await click("Send again");
      }
      view.rerender(h(StoreProvider, null, h(Probe, {})));
    }
    await flush();
    const body = posts.at(-1)!.body;
    const sendId = replacement ? String(body.replacementSendId) : legacy ? `r-${String(body.actionId)}` : String(body.sendId);
    answer(Response.json(replacement ? {
      actionId: body.actionId, replacementSendId: body.replacementSendId, replacementAttemptId: "next", receipt: { state: "queued", queueId: `queue-${sendId}` },
    } : { queued: true, threadId, queueId: `queue-${sendId}` }));
    await flush();
    const listed = { queueId: `queue-${sendId}`, sendId, text: WORDS, state: "queued" as const };
    const unrelated = { queueId: "unrelated-queue", sendId: "unrelated-send", text: "another device's line", state: "queued" as const };
    const message = { id: `committed-${sendId}`, role: "user", kind: "text", text: WORDS, sendId, queueId: listed.queueId, at: Date.now() };
    const other = { ...message, id: "committed-unrelated", text: unrelated.text, sendId: unrelated.sendId, queueId: unrelated.queueId };
    const committed = (id: string) => {
      const row = state.bots.find(b => b.id === bot.id);
      return Boolean(row?.messages.some(m => m.id === id) || row?.activeLeafId === id);
    };
    const queued = (id: string) => (state.pendingQueued[threadId] ?? []).some(r => r.queueId === id);
    // The list is read before the messages: a committed message replaces its own queued row.
    const frames = async () => {
      await act(async () => Stream.latest.send({ kind: "sends", threadId, pending: [unrelated, listed] }));
      await flush();
      const rows = { listed: queued(listed.queueId), unrelated: queued(unrelated.queueId) };
      await act(async () => Stream.latest.send({ kind: "message", threadId, message }));
      await act(async () => Stream.latest.send({ kind: "message", threadId, message: other }));
      await flush();
      return { listed: rows.listed, message: committed(message.id), other: rows.unrelated, otherMessage: committed(other.id) };
    };
    // The tab reloads under `subject`; its profile is held until the server's frames for the press have arrived.
    const reload = async (subject: string | undefined) => {
      currentSubject = subject;
      let release!: () => void;
      configPending = new Promise(resolve => {
        release = () => resolve(Response.json({ surface, composio: {}, profile: { name: "Fixture", email: "", subject } }));
      });
      await restart();
      const early = await frames();
      release();
      configPending = undefined;
      await flush();
      await act(async () => Stream.latest.send({ kind: "config", profile: { email: "", ...(subject ? { subject } : {}) }, sendActionContract: 1 }));
      await flush();
      const known = { listed: queued(listed.queueId), message: committed(message.id) };
      return { early, known, later: await frames() };
    };
    const switched = await reload(crypto.randomUUID());
    const back = await reload(owner);
    // Before any profile the store applies no frame at all, so another device's row is not shown either.
    const held = { listed: false, message: false, other: false, otherMessage: false };
    expect({ switched, back: { early: back.early, later: back.later } }, route).toEqual({
      switched: { early: held, known: { listed: false, message: false }, later: { listed: false, message: false, other: true, otherMessage: true } },
      back: { early: held, later: { listed: true, message: true, other: true, otherMessage: true } },
    });
  },
);

// H133 r16/r17 positive control (MAIN joint finish (b)): after a sign-out that crashed after its fence and a same-subject
// re-pair, the purged press never posts while a NEW press of the same route from that subject posts exactly once.
// r17: the reloaded store applies `sends` frames once the stream stays alive (idle pings), so Send again is witnessed too.
it.each(["Help question", "Send again", "legacy Send again"])(
  "H133-REPAIR-NEW: after a crashed sign-out and same-subject re-pair a new %s posts once and the purged one never", async route => {
    const owner = crypto.randomUUID();
    const FENCE = "murage-draft-signed-out-at";
    const help = route === "Help question";
    const replacement = route === "Send again";
    const [oldMark, newMark] = help ? [WORDS, "Fresh words after re-pair."] : ["purged-send", "fresh-send"];
    const press = (mark: string) => help ? askHelp(mark) : resendChip(bot.threadId, replacement, mark);
    current = "";
    currentSubject = owner;
    Object.assign(bot, { chiefOfStaff: true, chiefScope: "workspace" });
    await start();
    await act(async () => Stream.latest.send({ kind: "config", profile: { email: "", subject: owner }, sendActionContract: 1 }));
    post = () => new Promise(() => {});
    await press(oldMark);
    view.rerender(h(StoreProvider, null, h(Probe, {})));
    await flush();
    const pressed = { posts: posts.length, held: stored().filter(row => row.account === owner).length };
    let crash: Record<string, string> | undefined;
    atWrite = (key, value) => {
      if (!crash && key === FENCE && typeof JSON.parse(value)[owner] === "number") crash = { ...(localStorage as unknown as Record<string, string>), [key]: value };
    };
    vi.stubGlobal("murageNative", { hello: async () => ({ version: 1, methods: ["signOut"] }), signOut: vi.fn(async () => undefined) });
    await nativeHello();
    view.unmount();
    await start({ settings: true });
    await click("Sign out this device");
    await click("Sign out");
    await flush();
    atWrite = () => {};
    view.unmount();
    localStorage.clear();
    for (const [key, value] of Object.entries(crash ?? {})) localStorage.setItem(key, value);
    // A crashed process holds no Web Lock: the first press's unanswered POST no longer holds the draft lock.
    lock = Promise.resolve();
    posts = [];
    // The server queues each post; a replacement Send again is answered with its replacement receipt.
    post = async () => {
      const body = posts.at(-1)!.body;
      return Response.json(body.replacementSendId ? {
        actionId: body.actionId, replacementSendId: body.replacementSendId, replacementAttemptId: "next", receipt: { state: "queued", queueId: "fresh-queue" },
      } : { ok: true, queued: true, threadId: bot.threadId, queueId: "fresh-queue" });
    };
    // The reload after the crash; the same subject pairs again and a minute of retries passes before the new press.
    await start();
    await act(async () => Stream.latest.send({ kind: "config", profile: { email: "", subject: owner }, sendActionContract: 1 }));
    await idle(MINUTE);
    const replayed = posts.length;
    await press(newMark);
    await idle(MINUTE);
    view.unmount();
    const said = (mark: string) => posts.filter(p => JSON.stringify(p.body).includes(mark)).length;
    // The fresh post also keeps its route: only the replacement Send again carries a replacement id.
    const contract = posts.map(p => p.body.replacementSendId !== undefined);
    expect({ pressed, replayed, purged: said(oldMark), fresh: said(newMark), posts: posts.length, contract }, route).toEqual({
      pressed: { posts: 1, held: 1 }, replayed: 0, purged: 0, fresh: 1, posts: 1, contract: [replacement],
    });
  },
);

it("holds manual navigation and passive re-pair until sign-out cleanup is durable", async () => {
  seedLine();
  localStorage.setItem(OUTBOX, JSON.stringify([entry("in-flight")]));
  post = () => new Promise(() => {});
  const leave = vi.fn(async () => undefined);
  const rePair = vi.fn(async () => undefined);
  vi.stubGlobal("murageNative", { hello: async () => ({ version: 1, methods: ["signOut", "rePair"] }), signOut: leave, rePair });
  await nativeHello();
  const answer = fetch;
  let revocations = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/session/device")) revocations += 1;
    if (String(input).endsWith("/session") && revocations) return new Response(null, { status: 401 });
    return answer(input, init);
  });
  const denied = (key: string) => key === LINES || key === OUTBOX || key === "murage-draft-signed-out-at";
  const remove = Storage.prototype.removeItem;
  vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (this: Storage, key) {
    if (rejectWrite(key, "")) throw new DOMException("full", "QuotaExceededError");
    remove.call(this, key);
  });
  await start({ settings: true });
  await click("Sign out this device");
  rejectWrite = denied;
  await click("Sign out");
  let session: Awaited<ReturnType<typeof checkSession>> | undefined;
  vi.setSystemTime(Date.now() + MINUTE);
  await act(async () => { session = await checkSession(); });
  expect(session).toBe("signed-out");
  await flush();
  expect({
    revocations, navigation: leave.mock.calls.length, passive: rePair.mock.calls.length,
    retry: view.container.querySelector('[role="alert"]')?.textContent,
  }).toEqual({ revocations: 1, navigation: 0, passive: 0, retry: "Couldn't sign out. Try again." });

  rejectWrite = () => false;
  await click("Sign out");
  expect({
    revocations, navigation: leave.mock.calls.length, outbox: stored().length, lines: lines().length,
    fenced: typeof JSON.parse(localStorage.getItem("murage-draft-signed-out-at") ?? "{}")[account] === "number",
  }).toEqual({ revocations: 1, navigation: 1, outbox: 0, lines: 0, fenced: true });
});


it("DAYFIX2 every refused Retry gives a distinct result without claiming a draft", async () => {
  post = async () => Response.json({ code: "resend_unavailable", error: en["sendNotice.refused"] }, { status: 409 });
  await start();
  // Tests before this one load the app afresh for a second tab: the chat and its store come from the same load.
  const [fresh, { ChatView }] = await Promise.all([import("./store"), import("../components/ChatView")]);
  HTMLElement.prototype.scrollTo ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  window.matchMedia ??= (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as any;
  const failed: Bot = { ...bot, modelSelection: { instanceId: "engine", model: "fixture" }, busy: false, tasks: [], messages: [
    { id: "original", at: Date.now(), role: "user", kind: "text", text: "Check the notes" },
    { id: "failed", at: Date.now(), role: "bot", kind: "activity", tool: { ok: false, name: "error: unexpected status 401 Unauthorized" } },
  ] };
  view.rerender(h(fresh.StoreProvider, null, h(ChatView, { bot: failed })));
  await flush();
  const answers = [];
  for (let i = 0; i < 2; i++) {
    const retry = [...view.container.querySelectorAll("button")].find(b => b.textContent?.trim() === "Retry")!;
    await act(async () => retry.click());
    await flush();
    answers.push(view.container.querySelector('[aria-label="Dismiss error"]')?.parentElement?.textContent);
  }
  expect({ presses: posts.map(p => p.path.split("?")[0]), answers, draft: view.container.querySelector("textarea")?.value })
    .toEqual({ presses: Array(2).fill(`/api/bots/${bot.id}/messages/original/edit`),
      answers: [1, 2].map(n => `Retry ${n}. ${en["sendNotice.sendAgainUsed"]}`), draft: "" });
});

it.each([
  ["a message that just left the queue", false, { stopped: false }, "Inject now didn’t run. The message may have left the queue."],
  ["a message that just left the queue", true, { stopped: false }, "Inject now didn’t run. The message may have left the queue."],
  ["an unconfirmed interruption", false, { unconfirmed: true }, en["engineClose.stopUnconfirmed"]],
  ["success without a Stop notice", true, {}, undefined],
] as const)("Inject now reports %s (room %s)", async (_case, room, result, notice) => {
  bot.busy = true;
  group.working = true;
  const threadId = room ? group.threadId : bot.threadId;
  post = async () => Response.json({ ok: true, ...result });
  await start({ room });
  await act(async () => Stream.latest.send({ kind: "sends", threadId, pending: [
    { queueId: "waiting", text: "Next message", state: "queued", at: Date.now() },
  ] }));
  await flush(50);
  await act(async () => view.container.querySelector<HTMLButtonElement>('[aria-label="Inject queued message now"]')!.click());
  await flush();
  expect(posts).toEqual([{ path: room ? `/api/groups/${group.id}/interrupt` : `/api/bots/${bot.id}/interrupt`, body: { threadId, queueIds: ["waiting"] } }]);
  expect(state.stopResult).toBe(notice);
  await flush(6000);
  expect(state.stopResult).toBeUndefined();
});

it("level delivery keeps spoken words when a save fails after hangup", async () => {
  currentSubject = crypto.randomUUID();
  bot.autoApprove = bot.fullAccess = true;
  const inner = globalThis.fetch;
  let fail!: (answer: Response) => void;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    init?.method === "PATCH" && String(input).endsWith("/tasks/" + bot.threadId)
      ? new Promise<Response>(resolve => { fail = resolve; }) : inner(input, init));
  await speak({}, WORDS, () => dispatch({ type: "updateTask", botId: bot.id, threadId: bot.threadId, patch: { autoApprove: false, fullAccess: false } }));
  expect([posts, notes]).toEqual([[], []]);
  fail(await refused());
  await flush(500);
  expect([posts, lines().map(row => row.text), retries().length]).toEqual([[], [WORDS], 1]);
  await restart();
  expect(retries()).toHaveLength(1);
});

it("level delivery recovers a spoken request after closing during the save", async () => {
  currentSubject = crypto.randomUUID();
  bot.autoApprove = bot.fullAccess = true;
  const inner = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    init?.method === "PATCH" && String(input).endsWith("/tasks/" + bot.threadId)
      ? new Promise<Response>(() => {}) : inner(input, init));
  await speak({}, WORDS, () => dispatch({ type: "updateTask", botId: bot.id, threadId: bot.threadId, patch: { autoApprove: false, fullAccess: false } }));
  await restart();
  await flush(500);
  expect([posts, lines().map(row => row.text), retries().length]).toEqual([[], [WORDS], 1]);
});

it.each(["switch", "reload", "delete zero", "replace all", "elicitation", "retry"])("a typed answer carries its original question through %s", async path => {
  chat = true;
  currentSubject = crypto.randomUUID();
  const question = (id: string, tool = "AskUserQuestion") => ({ id, role: "bot", at: 1, kind: "options", card: {
    title: "Question", subtitle: id, tool, options: ["Approve"], requestId: "q." + id, requestHandle: "q." + id,
    questions: [{ id: "q.0", question: id, options: [{ label: "Approve" }], multiSelect: false, allowOther: false }],
  } } as Bot["messages"][number]);
  bot.messages = [question("first", path === "elicitation" ? "elicitation" : undefined)];
  await start();
  const edit = async (value: string, data: string | null) => {
    const input = view.container.querySelector("textarea")!;
    input.focus();
    if (data) input.select();
    else input.setSelectionRange(0, 1);
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: data ? "insertText" : "deleteContentBackward", data }));
    });
    await flush();
  };
  const draft = path === "delete zero" ? "01" : path === "replace all" ? "a" : "1";
  await edit(draft, draft);
  post = () => new Promise(() => {});
  if (path === "retry") { learnForgetStamp(FORGET_STAMP); await click("Send"); post = async () => Response.json({ ok: true }); }
  bot.messages = [question("second")];
  if (path === "reload" || path === "retry") {
    const now = Date.now();
    view.unmount();
    vi.clearAllTimers();
    vi.setSystemTime(now);
    let release!: () => void;
    snapshot = new Promise(resolve => { release = () => resolve({ bots: [bot], groups: [group] }); });
    const fresh = await secondTab();
    view = fresh.tab;
    release();
    await flush(50);
  } else await restart();
  if (path === "delete zero") await edit("1", null);
  if (path === "replace all") await edit("Approve", "Approve");
  if (path !== "retry") await click("Send");
  else await flush(6000);
  expect(posts.map(p => [p.body.text, p.body.questionHandle])).toEqual(path === "retry"
    ? [["1", "q.first"], ["1", "q.first"]]
    : path === "replace all" ? [["Approve", "q.second"]] : [["1", "q.first"]]);
  if (path === "retry") expect(posts[1]?.body.sendId).toBe(posts[0]?.body.sendId);
});

it.each([["another message", "none"], ["the second question", "q.second"], ["nothing", "q.first"]])("a typed number in reply to %s names %s", async (target, handle) => {
  chat = true;
  currentSubject = crypto.randomUUID();
  const question = (id: string) => ({ id, role: "bot", at: 1, kind: "options", card: {
    title: "Question", subtitle: id, tool: "AskUserQuestion", options: ["Approve"], requestId: "q." + id, requestHandle: "q." + id,
    questions: [{ id: "q.0", question: id, options: [{ label: "Approve" }], multiSelect: false, allowOther: false }],
  } } as Bot["messages"][number]);
  const other = { id: "choices", role: "bot", at: 1, kind: "text", text: "1. Blue\n2. Red" } as Bot["messages"][number];
  bot.messages = [other, question("first"), ...(target === "the second question" ? [question("second")] : [])];
  const replyTo = target === "nothing" ? undefined : target === "another message" ? other : bot.messages[2];
  await start({ replyTo });
  if (replyTo) await act(async () => { setComposerDraftReply(draftId, replyTo.id); });
  await flush();
  const input = view.container.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "1");
    input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: "1" }));
  });
  await flush();
  await click("Send");
  expect(posts.map(p => [p.body.text, p.body.questionHandle])).toEqual([["1", handle]]);
  expect(posts[0]?.body.replyToId).toBe(replyTo?.id);
});

const granting = (tool: string) => ({ id: "first", role: "bot", at: 1, kind: "options", card: {
  title: "Question", subtitle: "first", tool, options: ["Approve"], requestId: "q.first", requestHandle: "q.first",
  ...(tool === "folder_trust" ? { folderTrust: { key: "/srv/demo", folder: "/srv/demo", sources: [] } } : {}),
  questions: [{ id: "q.0", question: "first", options: [{ label: "Approve" }], multiSelect: false, allowOther: false }],
} } as unknown as Bot["messages"][number]);
it.each([
  ["Today", "mcp_approval", "none"], ["Today", "folder_trust", "none"], ["Today", "AskUserQuestion", "none"],
  ["chat", "mcp_approval", ""], ["chat", "folder_trust", ""], ["chat", "AskUserQuestion", "q.first"],
])("a number typed in the %s box with a %s card open names \"%s\"", async (box, tool, handle) => {
  chat = box === "chat";
  currentSubject = crypto.randomUUID();
  bot.messages = [granting(tool)];
  await start();
  const input = view.container.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "1");
    input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: "1" }));
  });
  await flush();
  await click("Send");
  expect(posts.map(p => [p.body.text, p.body.questionHandle])).toEqual([["1", handle]]);
});

it.each(["chat to Today", "Today to chat"])("a draft that moves from %s answers no question", async path => {
  chat = path === "chat to Today";
  currentSubject = crypto.randomUUID();
  bot.messages = [granting("AskUserQuestion")];
  await start();
  const input = view.container.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "1");
    input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: "1" }));
  });
  await flush();
  chat = !chat;
  await restart();
  await click("Send");
  expect(posts.map(p => [p.body.text, p.body.questionHandle])).toEqual([["1", "none"]]);
});

const plain = (id: string, secret = false) => ({ id, role: "bot", at: 1, kind: "options", card: {
  title: "Question", subtitle: id, tool: "AskUserQuestion", options: secret ? [] : ["Approve"], requestId: "q." + id, requestHandle: "q." + id,
  questions: [{ id: "q.0", question: id, options: secret ? [] : [{ label: "Approve" }], multiSelect: false, allowOther: secret, ...(secret ? { secret } : {}) }],
} } as unknown as Bot["messages"][number]);
const type = async (value: string) => {
  const input = view.container.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
  });
  await flush();
};
const box = () => [posts.length, view.container.querySelector("textarea")!.value, view.container.querySelector('[role="alert"]')?.textContent ?? ""];
const SEVERAL = "More than one question is open. Please answer on the card.";
const NOT_USED = "Your answer was not used. Check the question and answer on its card.";

it.each(["chat", "Today"].flatMap(place => (["mcp_approval", "folder_trust", "a secret question", "an ordinary question"] as const).map(first => [place, first] as const)))(
  "in the %s box with %s and a numbered question open, nothing is sent and the words stay", async (place, first) => {
    chat = place === "chat";
    currentSubject = crypto.randomUUID();
    bot.messages = [first.endsWith("question") ? plain("first", first === "a secret question") : granting(first), plain("second")];
    await start();
    for (const words of ["1", "Please show my notes"]) {
      await type(words);
      await click("Send");
      expect(box()).toEqual([0, words, expect.stringContaining(SEVERAL)]);
    }
    await type("stop");
    await click("Send");
    expect(posts.map(p => p.body.text)).toEqual(["stop"]);
  });

it.each(["both close", "only the ordinary one closes", "a draft begun before", "the secret one is alone"])("a code typed beside a secret question never becomes chat: %s", async path => {
  chat = true;
  currentSubject = crypto.randomUUID();
  bot.messages = path === "a draft begun before" ? [] : path === "the secret one is alone" ? [plain("first", true)] : [plain("first", true), plain("second")];
  await start();
  if (path === "a draft begun before") { await type("My code"); bot.messages = [plain("first", true)]; await restart(); }
  const input = view.container.querySelector("textarea")!;
  if (path === "a draft begun before") {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "My code 4711");
      input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: "1" }));
    });
    await flush();
  } else await type("4711");
  if (path !== "the secret one is alone") {
    bot.messages = path === "only the ordinary one closes" ? [plain("first", true)] : [];
    await restart();
  }
  await click("Send");
  if (path === "the secret one is alone") return void expect(posts.map(p => [p.body.text, p.body.questionHandle])).toEqual([["4711", "q.first"]]);
  expect(box()).toEqual([0, path === "a draft begun before" ? "My code 4711" : "4711", expect.stringContaining(NOT_USED)]);
});

it.each([["questionsOpen", SEVERAL], ["answerNotUsed", NOT_USED]])("the server's own refusal (%s) leaves the words in the box and says so", async (noticeCode, words) => {
  chat = true;
  currentSubject = crypto.randomUUID();
  bot.messages = [plain("first")];
  await start();
  await type("1");
  post = async () => Response.json({ error: words, noticeCode }, { status: 409 });
  await click("Send");
  await flush(100);
  expect(box()).toEqual([1, "1", expect.stringContaining(words)]);
  expect([lines(), stored()]).toEqual([[], []]);
});
