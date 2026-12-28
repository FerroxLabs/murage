// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// #8462: during a voice call in a phone's browser the screen went dark by itself, and the phone could then suspend the
// call. The browser holds the screen on only while asked, and drops the request whenever the page is hidden.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ said: [] as string[] }));
vi.mock("@/lib/tts", async (orig) => {
  const real = await orig<typeof import("@/lib/tts")>();
  const record = async (text: string) => { mocks.said.push(text); return true; };
  return {
    ...real,
    speaker: new Proxy(real.speaker, {
      get(target, key, receiver) {
        if (key === "speak" || key === "say") return record;
        if (key === "isSpeaking") return () => false;
        if (key === "stop") return () => {};
        if (key === "fetchClip") return async () => null;
        return Reflect.get(target, key, receiver);
      },
    }),
  };
});
vi.mock("@/state/store", async (orig) => {
  const real = await orig<typeof import("@/state/store")>();
  const state = { routines: [], config: {}, bots: [], groups: [] };
  return { ...real, useStore: () => ({ state, dispatch: () => {} }), useStreaming: () => ({ streaming: {} }) };
});

import { endCall, startCall } from "@/lib/call";
import { Call } from "./CallView";
import { GroupCall } from "./GroupCallView";

const bot = { id: "bot-1", name: "Fixture bot", threadId: "thread-1", messages: [] };
const group = { id: "group-1", name: "Fixture room", threadId: "thread-1", messages: [], working: false, busyBotId: null, memberIds: ["bot-1"] };
const calls = {
  bot: () => { startCall("bot-1"); return createElement(Call, { bot, collapsed: true } as never); },
  room: () => { startCall("group-1"); return createElement(GroupCall, { group, members: [bot], collapsed: true } as never); },
};
let root: Root, host: HTMLDivElement, visible = true;
const holds = new Set<object>();
const request = vi.fn(async (_kind: string) => { const lock = { release: async () => { holds.delete(lock); } }; holds.add(lock); return lock; });
const settle = async () => { for (let i = 0; i < 8; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
const turn = async (to: boolean) => {
  visible = to;
  if (!to) holds.clear(); // the browser lets go by itself
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  await settle();
};
const device = (phone: boolean) => { window.matchMedia = ((media: string) => ({ matches: phone && media === "(pointer: coarse)", media, addEventListener() {}, removeEventListener() {} })) as never; };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  holds.clear(); visible = true; request.mockClear(); mocks.said = [];
  Object.defineProperty(navigator, "wakeLock", { configurable: true, value: { request } });
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visible ? "visible" : "hidden" });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); endCall(); document.body.replaceChildren(); vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "wakeLock"); Reflect.deleteProperty(document, "visibilityState"); Reflect.deleteProperty(window, "matchMedia");
});

describe.each(["bot", "room"] as const)("a %s call on a phone", kind => {
  it("keeps the screen on until it ends, also after the owner looked at another app", async () => {
    device(true);
    await act(async () => root.render(calls[kind]())); await settle();
    expect(holds.size).toBe(1); expect(request).toHaveBeenCalledWith("screen");
    await turn(false); expect(holds.size).toBe(0);
    await turn(true); expect(holds.size).toBe(1);
    await act(async () => root.render(null)); await settle();
    expect(holds.size).toBe(0);
    await turn(true); expect(holds.size, "nothing is held after the call").toBe(0);
  });

  it("goes on when the phone refuses", async () => {
    device(true); request.mockRejectedValueOnce(new DOMException("low battery", "NotAllowedError"));
    await act(async () => root.render(calls[kind]())); await settle();
    expect(request).toHaveBeenCalledTimes(1); expect(holds.size).toBe(0);
  });

  it("leaves a computer's own screen setting alone", async () => {
    device(false);
    await act(async () => root.render(calls[kind]())); await settle();
    expect(request).not.toHaveBeenCalled();
  });
});
