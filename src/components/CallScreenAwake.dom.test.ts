// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// #8462: during a voice call in a phone's browser the screen went dark by itself, and the phone could then suspend the
// call. The browser holds the screen on only while asked, and drops the request whenever the page is hidden.
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ said: [] as string[], dispatch: vi.fn() }));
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
  const state = { routines: [], config: {}, bots: [{ id: "bot-1", name: "Fixture bot", color: "orange" }], groups: [] };
  return { ...real, useStore: () => ({ state, dispatch: mocks.dispatch }), useStreaming: () => ({ streaming: {} }) };
});

import { CallBarStrip } from "./CallControls";
import { useCallBarState } from "@/lib/call-bar";
import { registerCallSlot } from "@/lib/call-slot";
import { currentCall, endCall, startCall } from "@/lib/call";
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
  await act(async () => root.unmount()); registerCallSlot(null); endCall(); document.body.replaceChildren(); vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "wakeLock"); Reflect.deleteProperty(document, "visibilityState"); Reflect.deleteProperty(window, "matchMedia");
});

describe.each(["bot", "room"] as const)("a %s call on a phone", kind => {
  it.each([true, false])("names the conversation, keeps Hang up inside the safe area and respects the keyboard (touch %s)", async phone => {
    device(phone);
    const slot = document.createElement("div");
    document.body.append(slot);
    registerCallSlot(slot);
    const target = kind === "bot" ? bot : group;
    startCall(target.id);
    await act(async () => root.render(kind === "bot"
      ? createElement(Call, { bot } as never)
      : createElement(GroupCall, { group, members: [bot] } as never)));
    expect(slot.querySelector("h2")?.textContent).toBe(target.name);
    const hangUp = slot.querySelector<HTMLButtonElement>('[role="group"] button[aria-label="Hang up"]');
    expect(hangUp?.textContent).toBe("Hang up");
    const column = hangUp!.closest<HTMLElement>("[style*='--inset-top']")!;
    expect(column.style.top).toBe("var(--inset-top)");
    expect(column.style.bottom).toBe("var(--inset-bottom)");
    expect(slot.textContent?.includes("Space interrupts · Esc hangs up")).toBe(!phone);
    expect(currentCall()).toBe(target.id);
    await act(async () => hangUp!.click());
    expect(currentCall()).toBeNull();
  });

  it("publishes the live status, returns to the frozen thread and clears only on unmount", async () => {
    device(false);
    const slot = document.createElement("div");
    document.body.append(slot);
    registerCallSlot(slot);
    const target = kind === "bot" ? bot : group;
    startCall(target.id);
    function ReadBar() {
      const bar = useCallBarState();
      return createElement("output", null, JSON.stringify(bar));
    }
    const render = (threadId?: string, name = target.name) => root.render(createElement(Fragment, null,
      threadId && (kind === "bot"
        ? createElement(Call, { bot: { ...bot, threadId, name }, collapsed: true } as never)
        : createElement(GroupCall, { group: { ...group, threadId, name }, members: [bot], collapsed: true } as never)),
      createElement(ReadBar),
      createElement(CallBarStrip, { ownId: "another" })));
    const read = () => JSON.parse(host.querySelector("output")!.textContent!);
    await act(async () => render(target.threadId));
    expect(read()).toMatchObject({ name: target.name, targetId: target.id, kind: kind === "bot" ? "bot" : "group", threadId: target.threadId });
    if (kind === "room") expect(read().status).toBe("live");
    await act(async () => render("another-thread", "Updated name"));
    expect(read().threadId).toBe(target.threadId);
    expect(read().name).toBe("Updated name");
    expect(host.textContent).toContain("Updated name · " + read().label);
    const back = [...host.querySelectorAll("button")].find(node => node.textContent === "Back to the call");
    expect(back).toBeDefined();
    mocks.dispatch.mockClear();
    await act(async () => back!.click());
    expect(mocks.dispatch.mock.calls).toEqual([[{ type: "select", id: target.id }], [kind === "bot"
      ? { type: "switchTask", botId: target.id, threadId: target.threadId }
      : { type: "switchGroupTask", groupId: target.id, threadId: target.threadId }]]);
    expect(currentCall()).toBe(target.id);
    await act(async () => render());
    expect(read()).toBeNull();
  });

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
