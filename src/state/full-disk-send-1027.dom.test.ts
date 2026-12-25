// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// A message sent while the drive is full. The real StoreProvider and Composer meet the server's own answer (server/index.ts busyJson for
// "disk-floor"): the owner reads the disk sentence beside the message at once, the words are theirs again in the box, nothing goes out by
// itself, and the owner's own next Send carries the same send id (the server answers a repeat of an id it has with that send, never a second
// one). A held lock (the plain busy answer) keeps its quiet repeat. Made-up words only.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Composer } from "../components/Composer";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { DISK_FLOOR_OWNER_COPY } from "../../server/db-busy";
import { ErrorBanner } from "../components/ChatView";
import { StoreProvider, useStore, type Bot, type Group } from "./store";

const WORDS = "Fixture words for a full drive";
const DISK = { error: DISK_FLOOR_OWNER_COPY, code: "DATABASE_BUSY", reason: "disk-floor", retryable: true, retryAfterSeconds: 1 };
const LOCK = { error: "Busy for a moment, try again", code: "DATABASE_BUSY", retryable: true, retryAfterSeconds: 1 };
const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
let bot: Bot;
let group: Group;
let room = false;
let surface = "desktop";
let refusal: object | undefined;
let chipFirst = false;
let taken: object | undefined;
let posts: Array<{ text: string; sendId: string }>;
let view: ReturnType<typeof mount>;
let restore: () => void;
let nth = 0;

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
  localStorage.setItem("murage-forget-stamp-1026", "stamp-fixture"); // an automatic repeat goes only on this (lib/forget-stamp.ts)
  nth++; // the draft module outlives a test: every test has its own chat
  bot = { id: `bot-full-${nth}`, name: "Fixture", threadId: `thread-full-${nth}`, modelSelection: { instanceId: "engine" }, messages: [] } as unknown as Bot;
  group = { id: `room-full-${nth}`, name: "Fixture room", threadId: `room-thread-full-${nth}`, memberIds: [bot.id], defaultResponder: { kind: "member", botId: bot.id }, messages: [] } as unknown as Group;
  room = false;
  surface = "desktop";
  refusal = DISK;
  chipFirst = false;
  taken = undefined;
  posts = [];
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/api/config")) return Response.json({ surface, composio: {}, sendActionContract: 1, profile: { name: "Fixture", email: "owner@example.invalid", subject: "owner" } });
    if (path.endsWith("/api/forget-stamp")) return Response.json({ stamp: "stamp-fixture" });
    if (path.endsWith("/api/instances")) return Response.json({ instances: [] });
    if (path.endsWith("/api/routines")) return Response.json({ routines: [], runs: [] });
    if (path.endsWith("/api/webhooks")) return Response.json({ webhooks: [] });
    if (path.includes("/api/bots?view=sidebar")) return Response.json({ bots: [bot], groups: [group], pendingSends: {} });
    if (path.split("?")[0]!.endsWith("/messages") && init?.method === "POST") {
      const { text, sendId } = JSON.parse(String(init.body)) as { text: string; sendId: string };
      posts.push({ text, sendId });
      const answer = refusal;
      if (chipFirst) { chip(sendId); await new Promise(resolve => setTimeout(resolve, 300)); } // past the press, so the entry is drawn first
      if (taken) return Response.json(taken, { status: 202 });
      if (answer) return Response.json(answer, { status: 503, headers: { "retry-after": "1" } });
      return Response.json({ ok: true }, { status: 202 });
    }
    return Response.json({});
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The server's own frame for a send it had taken in and then could not start: the "Not sent" entry, with Send again and Dismiss. */
const chip = (sendId: string) => Stream.latest.send({ kind: "sends", threadId: room ? group.threadId : bot.threadId, pending: [
  { queueId: "queue-full", sendId, text: WORDS, state: "refused", notice: "refused", at: Date.now() }] });
/** The chat's own error line above the box (ChatView.tsx draws it from the same state). */
function ErrorLine() {
  const { state } = useStore();
  return state.error ? h(ErrorBanner, { message: state.error, onDismiss() {} }) : null;
}
async function start() {
  view = mount(h(StoreProvider, null, h(ErrorLine), room ? h(Composer, { group, members: [bot] }) : h(Composer, { bot })));
  await flush();
  await act(async () => {
    Stream.latest.onopen?.();
    Stream.latest.send({ kind: "hello", resumed: false, cursor: "seq:1" }, "seq:1");
  });
  await flush(50);
}
const box = () => view.container.querySelector("textarea")!;
async function type(words: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), words);
    box().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush(50);
}
async function press() {
  await act(async () => { view.container.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!.click(); });
  await flush(200);
}
const look = () => ({ told: [...view.container.querySelectorAll('[role="alert"]')].some(alert => alert.textContent?.includes(DISK_FLOOR_OWNER_COPY)), box: box().value, locked: box().readOnly, posts: posts.length });

describe.each([["a bot on the desktop", false, "desktop"], ["a room on the desktop", true, "desktop"], ["a bot on the phone", false, "remote"], ["a room on the phone", true, "remote"]] as const)("a full drive: %s", (_name, inRoom, from) => {
  beforeEach(() => { room = inRoom; surface = from; });

  it("says so beside the message at the first answer and gives the words back; with room again only the owner's Send sends them, once", async () => {
    await start();
    await type(WORDS);
    await press();
    expect(look()).toEqual({ told: true, box: WORDS, locked: false, posts: 1 });
    // the sentence stays, and nothing goes out by itself, not even once there is room
    refusal = undefined;
    await flush(11 * 60_000);
    expect(look()).toEqual({ told: true, box: WORDS, locked: false, posts: 1 });
    await press();
    expect(look()).toEqual({ told: false, box: "", locked: false, posts: 2 });
    await flush(11 * 60_000);
    expect(posts).toEqual([{ text: WORDS, sendId: posts[0]!.sendId }, { text: WORDS, sendId: posts[0]!.sendId }]);
  });
});

it.each([["before", true], ["after", false]] as const)("a message the server had taken in, its Not sent entry shown %s the answer: the disk sentence is there, the words are in one place, nothing goes out by itself", async (_when, first) => {
  chipFirst = first;
  await start();
  await type(WORDS);
  await press();
  if (first) expect(view.container.querySelectorAll("[data-testid='refused-send']").length).toBe(1);
  else await act(async () => { chip(posts[0]!.sendId); });
  await flush(200);
  expect(look().told).toBe(true);
  refusal = undefined;
  await flush(11 * 60_000);
  expect({ ...look(), entry: view.container.querySelectorAll("[data-testid='refused-send']").length }).toEqual(
    { told: !first, box: "", locked: false, posts: 1, entry: 1 });
});

it("a message the server had taken in, Send pressed by hand before its Not sent entry shows: the server's answer to the same send id, one entry, no second send", async () => {
  await start();
  await type(WORDS);
  await press();
  // server/send-store.ts existingAttemptResponse: a repeat of a refused send is never run
  taken = { ok: false, existing: true, threadId: bot.threadId, receipt: { state: "refused", attemptId: "attempt-full", receiptRevision: 2 } };
  await press();
  await act(async () => { chip(posts[0]!.sendId); });
  await flush(11 * 60_000);
  expect({ ...look(), entry: view.container.querySelectorAll("[data-testid='refused-send']").length, ids: new Set(posts.map(post => post.sendId)).size }).toEqual(
    { told: false, box: "", locked: false, posts: 2, entry: 1, ids: 1 });
});

it("a restart of the app while the drive is full keeps the words in the box and sends nothing by itself", async () => {
  await start();
  await type(WORDS);
  await press();
  // no send is left in flight on this device, so no restart, reconnect or other window can send it; the words and their send id stay
  const record = JSON.parse(localStorage.getItem(`murage-dr2:owner:bot:${bot.id}:${bot.threadId}`)!) as { out?: unknown; text: string; pin: { s: string } };
  expect({ out: record.out, text: record.text, id: record.pin.s }).toEqual({ out: undefined, text: WORDS, id: posts[0]!.sendId });
  view.unmount();
  vi.clearAllTimers();
  refusal = undefined;
  await start();
  await flush(60_000);
  expect(look()).toEqual({ told: false, box: WORDS, locked: false, posts: 1 });
});

it("control: a held lock says nothing, is tried again by itself with the same send id, and is sent once", async () => {
  refusal = LOCK;
  await start();
  await type(WORDS);
  await press();
  expect(look()).toEqual({ told: false, box: WORDS, locked: true, posts: 1 });
  expect(view.container.querySelector('[role="alert"]')).toBeNull();
  refusal = undefined;
  await flush(1_500);
  expect(look()).toEqual({ told: false, box: "", locked: false, posts: 2 });
  await flush(11 * 60_000);
  expect(posts).toEqual([{ text: WORDS, sendId: posts[0]!.sendId }, { text: WORDS, sendId: posts[0]!.sendId }]);
});
