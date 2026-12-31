// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// M15 composer witness (MAIN 22:05Z; DESIGN-liveforget.md place 2). Owners: this witness = cl-liveforget (MC63); the composer and the store =
// unchanged owners. A held chip whose line a Forget rewrote arrives as the server sends it (GET /api/bots pendingSends: send-store.ts
// pendingItem, notice "refused", noticeDetail "forgotten"), with GET /api/config sendActionContract 1 (server/index.ts configStatus). The real
// StoreProvider and Composer draw it: the rewritten words and the forgotten sentence, with Dismiss and NO Send again (DESIGN-FENCEPOST-1216 C,
// MC63 cl-fencepost1: a rewritten instruction is never run again), before and after an app restart, for a bot chip and a room chip. Controls:
// an ordinary refusal, a Stop chip, a restore chip and an owner's own literal "[forgotten]" (no noticeDetail) keep Send again, and one press
// sends exactly the chip's words, once. Made-up words only.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { Composer } from "../components/Composer";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { SEND_NOTICE_ENGLISH } from "../../shared/send-notice";
import { StoreProvider, type Bot, type Group } from "./store";

const SHOWN = "Ring [forgotten] about the sign";
const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
let bot: Bot;
let group: Group;
let chips: Record<string, unknown>[];
let room = false;
let profile: Record<string, unknown> | undefined;
let refuse: Record<string, unknown> | undefined;
let posts: Array<{ path: string; body: Record<string, unknown> }>;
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
  bot = { id: "bot-held", name: "Fixture", threadId: "thread-held", modelSelection: { instanceId: "engine" }, messages: [] } as unknown as Bot;
  group = { id: "room-held", name: "Fixture room", threadId: "room-thread-held", memberIds: [bot.id], defaultResponder: { kind: "member", botId: bot.id }, messages: [] } as unknown as Group;
  // the chip as send-store.ts pendingItem sends a line a Forget rewrote and held
  chips = [{ queueId: "queue-held", sendId: "send-held", text: SHOWN, state: "refused", notice: "refused", noticeDetail: "forgotten", stopGen: "stop-held", at: Date.now() - 60_000 }];
  room = false;
  refuse = undefined;
  profile = undefined;
  posts = [];
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/api/config")) return Response.json({ surface: "desktop", composio: {}, sendActionContract: 1, ...(profile ? { profile } : {}) });
    if (path.endsWith("/api/instances")) return Response.json({ instances: [] });
    if (path.endsWith("/api/routines")) return Response.json({ routines: [], runs: [] });
    if (path.endsWith("/api/webhooks")) return Response.json({ webhooks: [] });
    if (path.includes("/api/bots?view=sidebar")) return Response.json({ bots: [bot], groups: [group], pendingSends: { [room ? group.threadId : bot.threadId]: chips } });
    if ((path.endsWith("/messages") || path.endsWith("/send-actions")) && init?.method === "POST") {
      posts.push({ path, body: JSON.parse(String(init.body)) });
      if (refuse) return Response.json(refuse, { status: 409 });
      return Response.json({ ok: true, queued: true });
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

async function start() {
  view = mount(h(StoreProvider, null, room ? h(Composer, { group, members: [bot] }) : h(Composer, { bot, compact: { placeholder: "Message", sendLabel: "Send" } })));
  await flush();
  await act(async () => {
    Stream.latest.onopen?.();
    Stream.latest.send({ kind: "hello", resumed: false, cursor: "seq:1" }, "seq:1");
  });
  await flush(50);
}
const chip = () => view.container.querySelector<HTMLElement>("[data-testid='refused-send']")?.parentElement ?? null;
const sendAgain = () => [...(chip()?.querySelectorAll("button") ?? [])].find(button => button.textContent === "Send again");

const dismiss = () => [...(chip()?.querySelectorAll("button") ?? [])].find(button => button.textContent === "Dismiss");
/** The chip before and after an app restart, then a press of Send again where one is shown (and a direct call of none where none is). */
async function pressAfterRestart() {
  await start();
  const look = () => ({ text: chip()?.textContent?.includes(SHOWN), forgotten: chip()?.textContent?.includes(SEND_NOTICE_ENGLISH.forgotten), sendAgain: Boolean(sendAgain()), dismiss: Boolean(dismiss()) });
  const before = look();
  view.unmount();
  vi.clearAllTimers();
  await start();
  const after = look();
  await act(async () => { sendAgain()?.click(); });
  await flush(200);
  return { before, after, sent: posts.map(post => [post.body.text, post.body.sendId, post.body.resend ?? post.body.kind]) };
}

for (const where of ["bot", "room"] as const) {
  it(`a ${where} chip a Forget held: the rewritten words and the forgotten sentence with Dismiss, no Send again before or after a restart, nothing sent`, async () => {
    room = where === "room";
    expect(await pressAfterRestart()).toEqual({
      before: { text: true, forgotten: true, sendAgain: false, dismiss: true }, after: { text: true, forgotten: true, sendAgain: false, dismiss: true }, sent: [] });
  });
}

it.each([
  [true, "Murage couldn’t check what you asked it to forget. Only you can see this message. It won’t be sent."],
  [false, "You asked Murage to forget something in this conversation. Your reply is saved here and won’t be sent."],
] as const)("restored reply stays visible and held (read failed %s)", async (forgetUnreadable, notice) => {
  chips = [{ ...chips[0], text: "My unsent reply", restoreGen: "restored", forgetUnreadable }];
  await start();
  expect(chip()?.textContent).toContain(notice);
  expect(chip()?.textContent).toContain("My unsent reply");
  expect(chip()?.textContent).not.toContain(SEND_NOTICE_ENGLISH.forgotten);
  expect([!!sendAgain(), !!dismiss(), posts.length]).toEqual([false, true, 0]);
});

const CONTROLS: Array<[string, Record<string, unknown>]> = [
  ["an ordinary refusal", { notice: "refused" }],
  ["a Stop chip", { notice: "refused", stopGen: "stop-held" }],
  ["a restore chip", { notice: "refused", restoreGen: "restore-held" }],
  ["the owner's own literal [forgotten] (no Forget hold)", { notice: "refused", stopGen: "stop-held" }],
];
for (const [name, fields] of CONTROLS) {
  it(`control: ${name} keeps Send again, and one press sends exactly the chip's words, once`, async () => {
    room = name.startsWith("the owner");
    chips = [{ queueId: "queue-held", sendId: "send-held", text: SHOWN, state: "refused", at: Date.now() - 60_000, ...fields }];
    const out = await pressAfterRestart();
    expect(out.after).toEqual({ text: true, forgotten: false, sendAgain: true, dismiss: true });
    expect(out.sent).toEqual([[SHOWN, "send-held", true]]);
  });
}

it("Send again on a chip the server can never send (a phone message after a restart): the words are in the message box, the chip stays, one request", async () => {
  chips = [{ queueId: "queue-held", sendId: "send-held", text: SHOWN, state: "refused", at: Date.now() - 60_000, notice: "refused", attemptId: "attempt-held", receiptRevision: 2, bindingEpoch: 1 }];
  refuse = { code: "stale_action", fromBox: true };
  profile = { name: "Fixture", email: "owner@example.invalid", subject: "owner" }; // the box belongs to a signed-in owner's draft
  await start();
  await act(async () => { sendAgain()?.click(); });
  await flush(60_000);
  expect({ box: view.container.querySelector("textarea")?.value, chip: Boolean(chip()), posts: posts.map(post => post.path.split("/").at(-1)) }).toEqual({ box: SHOWN, chip: true, posts: ["send-actions"] });
});
