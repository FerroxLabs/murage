// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement as h, type HTMLAttributes } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bot, Message } from "../state/store";
import { installDOMHarness, mount } from "../testing/dom-harness";
import { BotCallMessage } from "./BotCallMessage";
import { BotCallCard, McpEnableCard, TriageCard, WidgetMessage } from "./LazyChatCards";

const chunk = vi.hoisted(() => vi.fn(() => () => "Review"));
vi.mock("./widget/WidgetMessage", () => ({ get WidgetMessage() { return chunk(); } }));
vi.mock("./TriageReview", () => ({ get TriageCard() { return chunk(); } }));

beforeEach(installDOMHarness);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  chunk.mockClear();
  api.mockClear();
});

it.each(["widget", "triage"])("keeps the %s text and retries a failed import in place", async kind => {
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const reject = () => { throw new TypeError("Failed to fetch dynamically imported module"); };
  chunk.mockImplementationOnce(reject).mockImplementationOnce(reject);
  const message = { text: "Two cards need review" } as Message;
  const row = () => kind === "widget" ? h(WidgetMessage, { message, threadId: "thread" }) : h(TriageCard, { message, botName: () => "" });
  const app = mount(row());
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(app.container.textContent).toContain(message.text);
  const retry = app.container.querySelector("button");
  expect(retry?.textContent).toBe("Try again");
  const reload = vi.fn();
  vi.stubGlobal("window", Object.create(window, { location: { value: { reload } } }));
  expect(retry!.disabled).toBe(true);
  act(() => retry!.click());
  expect(reload).not.toHaveBeenCalled();
  // Remount without resetting modules: retaining React.lazy's rejection must fail this check.
  app.unmount();
  const reopened = mount(row());
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(chunk).toHaveBeenCalledTimes(2);
  expect(reopened.container.textContent).toContain(message.text);
  const tryAgain = reopened.container.querySelector("button")!;
  expect(tryAgain.disabled).toBe(true);
  online.mockReturnValue(true);
  act(() => { window.dispatchEvent(new Event("online")); });
  expect(tryAgain.disabled).toBe(false);
  expect(reload).not.toHaveBeenCalled();
  await act(async () => {
    tryAgain.click();
    await vi.dynamicImportSettled();
  });
  expect(reload).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  expect(chunk).toHaveBeenCalledTimes(3);
  expect(reopened.container.textContent).toBe("Review");
});

const api = vi.hoisted(() => vi.fn(async () => ({})));
let release!: () => void;
const controls = new Promise<void>(resolve => { release = resolve; });
vi.mock("../state/store", () => ({ api }));
vi.mock("./BotCallCard", async importOriginal => {
  await controls;
  return importOriginal();
});

it("recovers a cold app card and accepts the first click with its English words", async () => {
  const { en } = await import("@/locales");
  const title = en["mcp.enable.title"];
  // Vitest serves the full catalogue. Start with the title absent as in the production renderer.
  Reflect.deleteProperty(en, "mcp.enable.title");
  vi.doMock("./McpEnableCard", () => ({ get McpEnableCard() { throw new TypeError("Failed to fetch dynamically imported module"); } }));
  const message: Message = { id: "offer", role: "bot", kind: "options", at: 1,
    card: { title: "Notes", subtitle: "", options: [], kind: "mcpEnable",
      mcpEnable: { name: "Notes", rev: "1", botId: "helper", bot: "Helper", kind: "remote", pendingKeys: [] } } };
  const app = mount(h(McpEnableCard, { botId: "helper", threadId: "chat", message }));
  try {
    await act(async () => { await vi.dynamicImportSettled(); });
    const retry = app.container.querySelector("button");
    expect(retry?.textContent).toBe("Try again");
    vi.doUnmock("./McpEnableCard");
    await act(async () => { retry!.click(); await vi.dynamicImportSettled(); });
    expect(app.container.textContent).toContain("Turn on Notes?");
    const dismiss = [...app.container.querySelectorAll("button")].find(button => button.textContent === "Not now");
    expect(dismiss).toBeTruthy();
    await act(async () => { dismiss!.click(); });
    expect(api.mock.calls).toEqual([["/api/bots/helper/mcp-enable-cards/offer/dismiss", { method: "POST", body: JSON.stringify({ threadId: "chat" }) }]]);
  } finally {
    vi.doUnmock("./McpEnableCard");
    en["mcp.enable.title"] = title;
    app.unmount();
  }
});

function observeCall() {
  vi.useFakeTimers();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  let watched: Element | undefined;
  let visible!: (...ratios: number[]) => void;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: (entries: Partial<IntersectionObserverEntry>[]) => void) {
      visible = (...ratios) => callback(ratios.map(ratio => ({ isIntersecting: ratio > 0, intersectionRatio: ratio })));
    }
    observe(element: Element) { watched = element; }
    disconnect() { watched = undefined; }
  });
  const message = { text: "A call is waiting", botCall: { state: "waiting", intentId: "waiting" } } as Message;
  return { message, visible: (...ratios: number[]) => visible(...ratios), get watched() { return watched; } };
}

it("counts two seconds of visible call text before escalation even when the controls take two seconds", async () => {
  const call = observeCall();
  const { message, visible } = call;
  const app = mount(h(BotCallCard, { bot: { id: "bot" } as Bot, message }));
  expect(app.container.querySelector('[aria-label="Loading"]')).not.toBeNull();
  expect(call.watched?.textContent).toBe(message.text);
  visible(1);
  vi.advanceTimersByTime(1999);
  expect(api).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(api).toHaveBeenCalledWith("/api/calls/waiting/seen", { method: "POST", body: "{}" });
  vi.useRealTimers();
  await act(async () => {
    release();
    await import("./BotCallCard");
    await vi.dynamicImportSettled();
  });
  expect(app.container.textContent).toContain("Call me now");
  expect(api).toHaveBeenCalledOnce();

  vi.useFakeTimers();
  const next = { ...message, botCall: { ...message.botCall!, intentId: "next" } };
  app.rerender(h(BotCallCard, { bot: { id: "bot" } as Bot, message: next }));
  visible(0.1);
  vi.advanceTimersByTime(2000);
  visible(1);
  vi.advanceTimersByTime(1000);
  app.unmount();
  vi.advanceTimersByTime(2000);
  expect(api).toHaveBeenCalledOnce();
});

it.each([
  ["compact workspace", { inert: true, "aria-hidden": true, style: { visibility: "hidden" } }],
  ["inert chat", { inert: true }],
  ["hidden chat", { style: { visibility: "hidden" } }],
  ["expanded workspace", { "aria-hidden": true }],
] as const)("requires two fresh seconds after returning from %s", async (_, covered) => {
  const { message, visible } = observeCall();
  const hidden: HTMLAttributes<HTMLDivElement> = covered;
  const chat = (open: boolean) => h("div", open ? hidden : {}, h(BotCallMessage, { message, children: null }));
  const app = mount(chat(false));
  visible(1);
  vi.advanceTimersByTime(1000);
  app.rerender(chat(true));
  await Promise.resolve();
  vi.advanceTimersByTime(3000);
  expect(api).not.toHaveBeenCalled();
  app.rerender(chat(false));
  await Promise.resolve();
  vi.advanceTimersByTime(1999);
  expect(api).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(api).toHaveBeenCalledOnce();
  expect(api).toHaveBeenCalledWith("/api/calls/waiting/seen", { method: "POST", body: "{}" });
});

it("uses the last intersection in a batch and restarts after a brief interruption", () => {
  const { message, visible } = observeCall();
  mount(h(BotCallMessage, { message, children: null }));
  visible(1, 0.5);
  vi.advanceTimersByTime(2000);
  expect(api).not.toHaveBeenCalled();
  visible(1);
  vi.advanceTimersByTime(1000);
  visible(0, 0.6);
  vi.advanceTimersByTime(1999);
  expect(api).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(api).toHaveBeenCalledOnce();
});
