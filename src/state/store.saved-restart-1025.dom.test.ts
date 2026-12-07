// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// @vitest-environment jsdom
// 1.0.25 S-e (arbiter fd-stopexact10, MAIN-RULING :16548, placement per the q1025-lateseal stage-3 completion): a send the server
// decided after its close sealed messages.db, never dispatched, is answered 202 queued with noticeCode savedForRestart
// (server/index.ts admitDirectSend). The owner reads why under the queued chip, the way a refused line carries its reason
// (ComposerQueuedMessages refusedQueuedRow), never a bare chip.
// Through the production path: the owner's "send" goes through StoreProvider's outbox (deliveryRef.current.submit), the server's answer
// comes back over fetch, the receipt puts the line in pendingQueued, and the Composer's QueuedComposerMessages draws that list.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement, useEffect } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { QueuedComposerMessages } from "../components/ComposerQueuedMessages";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { StoreProvider, useStore } from "./store";

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
class Stream {
  static latest: Stream | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  constructor() { Stream.latest = this; }
  close() {}
  send(frame: object, lastEventId: string) { this.onmessage?.({ data: JSON.stringify(frame), lastEventId }); }
}
const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const SAVED = (JSON.parse(readFileSync(join(process.cwd(), "src/locales/en.json"), "utf8")) as Record<string, string>)["sendNotice.savedForRestart"]!;
let answer: Record<string, unknown> = {};
let posted = 0;
const LINE = "the line sent as Murage closes";
// every owner press whose 2xx queued answer becomes a pending chip (store.tsx pendingQueued sites), each through its own route
const PRESSES = {
  send: { route: "/api/bots/bot-saved/messages", action: { type: "send", botId: "bot-saved", threadId: "thread-saved", text: LINE } },
  respondWidget: { route: "/api/threads/thread-saved/widgets/widget-saved/respond", action: { type: "respondWidget", threadId: "thread-saved", widgetId: "widget-saved", ref: "choice" } },
  answerQuestion: { route: "/api/threads/thread-saved/respond", action: { type: "answerQuestion", threadId: "thread-saved", requestId: "request-saved", behavior: "answer" } },
  sendQuestionAsMessage: { route: "/api/threads/thread-saved/respond", action: { type: "sendQuestionAsMessage", botId: "bot-saved", threadId: "thread-saved", requestId: "request-saved", text: LINE, answers: [] } },
} as const;
let press: keyof typeof PRESSES = "send";
// the server's own "sends" frame (send-store notify on accept) lists the waiting line, still "sending" to it, before the late answer arrives
let frameFirst = false;
// the same frame delivered and applied while the POST is still unanswered (the answer comes after the seal)
let frameBefore = false;
let release: (() => void) | null = null;
const SENDING_FRAME = () => ({ kind: "sends", threadId: "thread-saved", pending: [{ queueId: answer.queueId, text: LINE, state: "sending" }] });

function Probe({ go }: { go: boolean }) {
  const { state, dispatch } = useStore();
  useEffect(() => { if (go) dispatch(PRESSES[press].action as Parameters<typeof dispatch>[0]); }, [go, dispatch]);
  return createElement(QueuedComposerMessages, { items: state.pendingQueued["thread-saved"] ?? [], onCancel: () => {} });
}

beforeEach(() => {
  posted = 0;
  frameFirst = false;
  frameBefore = false;
  release = null;
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith(PRESSES[press].route) && init?.method === "POST") {
      posted++;
      if (frameFirst) act(() => { Stream.latest?.send(SENDING_FRAME(), "s:2"); });
      if (frameBefore) return new Promise<Response>((resolve) => { release = () => resolve(Response.json(answer, { status: 202 })); });
      return Response.json(answer, { status: press === "send" ? 202 : 200 });
    }
    return Response.json({ bots: [], groups: [] });
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

const sendAndRead = async () => {
  const view = mount(createElement(StoreProvider, null, createElement(Probe, { go: false })));
  await flush(500);
  view.rerender(createElement(StoreProvider, null, createElement(Probe, { go: true })));
  await flush(500);
  if (frameBefore) {
    act(() => { Stream.latest?.send(SENDING_FRAME(), "s:2"); });
    await flush(50);
    release?.();
    await flush(500);
  }
  const stack = document.querySelector("[data-queued-stack]");
  return { posted, chip: stack?.textContent?.includes(LINE) ?? false, notice: document.querySelector("[data-testid=saved-send]")?.textContent ?? null };
};

it.each(Object.keys(PRESSES) as Array<keyof typeof PRESSES>)("SAVED-FOR-RESTART %s: the queued answer with noticeCode savedForRestart shows the saved words under the queued chip", async (which) => {
  press = which;
  answer = { ok: true, queued: true, queueId: "queue-saved", threadId: "thread-saved", text: LINE, noticeCode: "savedForRestart" };
  // 2e9e3cf756: the receipt drops the code, so the chip stands alone (notice null)
  expect(await sendAndRead()).toEqual({ posted: 1, chip: true, notice: SAVED });
});

it("SAVED-FOR-RESTART-AFTER-FRAME: the server's sends frame lists the line (sending) before the saved 202 arrives: the words still show under the chip", async () => {
  press = "send";
  frameFirst = true;
  answer = { ok: true, queued: true, queueId: "queue-saved", threadId: "thread-saved", noticeCode: "savedForRestart" };
  // 68d49fb0a4: the reducer finds the queueId already listed and drops the notice (and the line stays "sending")
  expect(await sendAndRead()).toEqual({ posted: 1, chip: true, notice: SAVED });
});

it("SAVED-FOR-RESTART-FRAME-BEFORE: the server's sends frame (sending) is applied while the POST is unanswered; the saved 202 then arrives: the words show under the chip", async () => {
  press = "send";
  frameBefore = true;
  answer = { ok: true, queued: true, queueId: "queue-saved", threadId: "thread-saved", noticeCode: "savedForRestart" };
  // 68d49fb0a4: the reducer finds the queueId already listed and returns the state unchanged (the notice is dropped)
  expect(await sendAndRead()).toEqual({ posted: 1, chip: true, notice: SAVED });
});

it.each(Object.keys(PRESSES) as Array<keyof typeof PRESSES>)("QUEUED-PLAIN %s: a queued answer with no notice shows the chip alone (the saved words never appear for an ordinary wait)", async (which) => {
  press = which;
  answer = { ok: true, queued: true, queueId: "queue-plain", threadId: "thread-saved", text: LINE };
  expect(await sendAndRead()).toEqual({ posted: 1, chip: true, notice: null });
});
