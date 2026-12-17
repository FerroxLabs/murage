// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// M15 composer witness (MAIN 22:05Z; DESIGN-liveforget.md place 2). Owners: this witness = cl-liveforget (MC63); the composer and the store =
// unchanged owners. A held chip whose line a Forget rewrote arrives as the server sends it (GET /api/bots pendingSends: send-store.ts
// pendingItem, notice "refused", noticeDetail "forgotten"), with GET /api/config sendActionContract 1 (server/index.ts configStatus). The real
// StoreProvider and Composer draw it: the rewritten words, the forgotten sentence, and Send again. After an app restart the chip is still
// there, and one press sends exactly the chip's words, once. Made-up words only.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { Composer } from "../components/Composer";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { SEND_NOTICE_ENGLISH } from "../../shared/send-notice";
import { StoreProvider, type Bot } from "./store";

const SHOWN = "Ring [forgotten] about the sign";
const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
let bot: Bot;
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
  posts = [];
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/api/config")) return Response.json({ surface: "desktop", composio: {}, sendActionContract: 1 });
    if (path.endsWith("/api/instances")) return Response.json({ instances: [] });
    if (path.endsWith("/api/routines")) return Response.json({ routines: [], runs: [] });
    if (path.endsWith("/api/webhooks")) return Response.json({ webhooks: [] });
    if (path.includes("/api/bots?view=sidebar")) return Response.json({ bots: [bot], groups: [], pendingSends: { [bot.threadId]: [
      // the chip as send-store.ts pendingItem sends a line a Forget rewrote and held
      { queueId: "queue-held", sendId: "send-held", text: SHOWN, state: "refused", notice: "refused", noticeDetail: "forgotten", stopGen: "stop-held", at: Date.now() - 60_000 },
    ] } });
    if ((path.endsWith("/messages") || path.endsWith("/send-actions")) && init?.method === "POST") {
      posts.push({ path, body: JSON.parse(String(init.body)) });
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
  view = mount(h(StoreProvider, null, h(Composer, { bot, compact: { placeholder: "Message", sendLabel: "Send" } })));
  await flush();
  await act(async () => {
    Stream.latest.onopen?.();
    Stream.latest.send({ kind: "hello", resumed: false, cursor: "seq:1" }, "seq:1");
  });
  await flush(50);
}
const chip = () => view.container.querySelector<HTMLElement>("[data-testid='refused-send']")?.parentElement ?? null;
const sendAgain = () => [...(chip()?.querySelectorAll("button") ?? [])].find(button => button.textContent === "Send again");

it("a held chip a Forget rewrote: config -> store -> composer shows the rewritten words and the forgotten sentence; after a restart one Send again sends exactly them, once", async () => {
  await start();
  const before = { text: chip()?.textContent?.includes(SHOWN), sentence: chip()?.textContent?.includes(SEND_NOTICE_ENGLISH.forgotten), button: Boolean(sendAgain()) };
  // the app restarts: the chip comes back from the server as it was
  view.unmount();
  vi.clearAllTimers();
  await start();
  const after = { text: chip()?.textContent?.includes(SHOWN), sentence: chip()?.textContent?.includes(SEND_NOTICE_ENGLISH.forgotten), button: Boolean(sendAgain()) };
  await act(async () => { sendAgain()?.click(); });
  await flush(200);
  const sent = posts.map(post => [post.body.text, post.body.sendId, post.body.resend ?? post.body.kind, post.body.stopGen]);
  expect({ before, after, sent }).toEqual({
    before: { text: true, sentence: true, button: true }, after: { text: true, sentence: true, button: true },
    sent: [[SHOWN, "send-held", true, "stop-held"]],
  });
});
