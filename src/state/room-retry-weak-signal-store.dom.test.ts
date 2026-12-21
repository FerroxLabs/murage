// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H75 (1.0.26, FABLE 3662c2cda7 High): on a weak signal the first room Retry is still going out when the person presses again. The
// legacy action on the real store and delivery. The room screen no longer offers the button.
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { StoreProvider, useStore, type Action } from "@/state/store";
import { installDOMHarness, mount } from "@/testing/dom-harness";
import { OfflineBand } from "@/components/shell/OfflineBand";
import { useConnectivity } from "@/lib/connectivity";
import { newSendId } from "@/lib/send-id";

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const flush = async () => { for (let i = 0; i < 12; i += 1) await act(async () => { await Promise.resolve(); }); };

const bot = { id: "bot-1", name: "Nova", threadId: "t-bot", messages: [], modelSelection: { instanceId: "fixture", model: "fixture" } };
const asked = { id: "m-1", role: "user", kind: "text", text: "Plan the weekend", at: 1 };
const failed = { id: "0b9f6c1e-52aa-4d3e-9c1b-7a8d2e4f6a10", role: "bot", kind: "activity", from: { botId: "bot-1", name: "Nova" }, tool: { name: "error: the turn failed", providerError: { provider: "openai", httpStatus: 503 } }, at: 2 };
const room = (messages: unknown[]) => ({ id: "room-1", threadId: "t-1", name: "Room", memberIds: ["bot-1"], defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 1, messages, busyBotId: null });

class InertObserver { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
let clean: () => void;
let posts: Array<{ body: { sendId: string; text: string; responderId?: string }; answer: (response: Response) => void }>;
let dispatch: (action: Action) => void;
let errors: string[];

function Room() {
  const store = useStore();
  dispatch = store.dispatch;
  if (store.state.error) errors.push(store.state.error);
  return createElement(OfflineBand, { connectivity: useConnectivity(), desktop: false });
}
const show = async (messages: unknown[]) => {
  await act(async () => {
    dispatch({ type: "hydrate", source: "http", sentAt: Date.now(), expired: false, bots: [bot], groups: [room(messages)], computerControl: {} } as unknown as Action);
  });
  await flush();
};
const press = async (sendId: string) => {
  await act(async () => {
    dispatch({ type: "sendGroup", groupId: "room-1", text: asked.text, sendId, skipWhileSending: true, threadId: "t-1", mode: "chat", responderId: "bot-1" });
  });
  await flush();
};

beforeEach(async () => {
  clean = installDOMHarness();
  localStorage.clear();
  posts = []; errors = [];
  vi.stubGlobal("ResizeObserver", InertObserver);
  vi.stubGlobal("IntersectionObserver", InertObserver);
  if (!window.matchMedia) vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  Element.prototype.scrollTo ??= function () {} as never;
  Element.prototype.scrollIntoView ??= function () {} as never;
  vi.stubGlobal("fetch", ((input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/api/groups/room-1/messages") && init?.method === "POST") {
      return new Promise<Response>((answer) => { posts.push({ body: JSON.parse(String(init.body)), answer }); });
    }
    return Promise.resolve(json({}));
  }) as typeof fetch);
  mount(createElement(StoreProvider, null, createElement(Room)));
  await flush();
  await show([asked, failed]);
});
afterEach(() => { clean(); vi.unstubAllGlobals(); localStorage.clear(); });

describe("room Retry on a weak signal", () => {
  it("the phone shows a slow room send after eight seconds and clears it on the response", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      await press(newSendId());
      expect(posts).toHaveLength(1);
      const band = () => document.querySelector("[data-slow-band]");
      await act(async () => { await vi.advanceTimersByTimeAsync(7_999); });
      expect(band()).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(2); });
      expect(band()?.textContent ?? "").toContain("Slow connection");
      await act(async () => { posts[0]!.answer(json({ ok: true })); });
      await flush();
      expect(band()).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("a second and third press while the first is still going out: one request, no error banner, before and after it is accepted", async () => {
    const sendId = newSendId();
    await press(sendId);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toMatchObject({ text: "Plan the weekend", responderId: "bot-1" });
    await press(sendId);
    await press(sendId);
    expect(errors).toEqual([]);
    await act(async () => { posts[0]!.answer(json({ ok: true })); });
    await flush();
    expect(posts).toHaveLength(1);
    expect(errors).toEqual([]);
  });
});
