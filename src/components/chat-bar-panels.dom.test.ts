// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// What the bar's buttons and the panels beside the chat share (1.0.28): one choice between Browser and Computer, when a
// panel lies over the chat, opening order, and the "..." menu's groups.
import { act, createElement, createRef } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), state: { computerOpen: false, inspectorOpen: false, workspacePane: { open: false } } }));
vi.mock("@/state/store", () => ({ useStore: () => fixture, useStoreIfAny: () => fixture }));
const { sidePanelRoom, useSidePanelRoom } = await import("@/lib/side-panel-room");
const { ChatHeaderMenu } = await import("./ChatHeaderMenu");
const { useBotSidePanel } = await import("@/lib/use-bot-side-panel");
const { selectComputerPanelView, useComputerPanelView } = await import("@/lib/computer-panel-view");

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => { fixture.dispatch.mockClear(); fixture.state = { computerOpen: false, inspectorOpen: false, workspacePane: { open: false } }; });
afterEach(() => cleanup());

it("settings docks when a 600px conversation fits, and overlays below that", () => {
  expect([1232, 1000, 999, 940, 939, 720].map(width => sidePanelRoom(width, [340]))).toEqual([false, false, false, false, true, true]);
  expect(sidePanelRoom(0, [340])).toBe(true);
});

it("a choice made in one place shows in the other at once, per bot", () => {
  const View = ({ bot }: { bot: string }) => createElement("i", null, useComputerPanelView(bot));
  const { container } = mount(createElement("div", null, createElement(View, { bot: "a" }), createElement(View, { bot: "a" }), createElement(View, { bot: "b" })));
  act(() => selectComputerPanelView("a", "browser"));
  expect(container.textContent).toBe("browserbrowsercomputer");
});

describe("the bot's settings panel and the others", () => {
  let panel: ReturnType<typeof useBotSidePanel>;
  const Host = ({ botId }: { botId: string }) => {
    useSidePanelRoom(420, fixture.state.computerOpen);
    panel = useBotSidePanel(botId);
    useSidePanelRoom(440, fixture.state.workspacePane.open);
    return createElement("button", { ref: panel.button }, panel.open ? "open" : "closed");
  };
  it("stays mounted beneath a later panel and returns when it closes", () => {
    fixture.state.computerOpen = true;
    const { container, rerender } = mount(createElement(Host, { botId: "a" }));
    act(() => panel.toggle());
    expect(panel.over).toBe(true);
    expect(container.textContent).toBe("open");
    fixture.state = { ...fixture.state, computerOpen: false };
    rerender(createElement(Host, { botId: "a" }));
    expect(container.textContent).toBe("open");
    fixture.state = { ...fixture.state, workspacePane: { open: true } };
    rerender(createElement(Host, { botId: "a" }));
    expect(container.textContent).toBe("open");
    expect(panel.covered).toBe(true);
    fixture.state.workspacePane.open = false;
    rerender(createElement(Host, { botId: "a" }));
    expect(panel.covered).toBe(false);
    expect(panel.open).toBe(true);
  });
  it("closes with a change of bot, and gives focus back when it is closed", () => {
    const { container, rerender } = mount(createElement(Host, { botId: "a" }));
    act(() => panel.toggle());
    act(() => panel.close());
    expect(document.activeElement).toBe(container.querySelector("button"));
    act(() => panel.toggle());
    rerender(createElement(Host, { botId: "b" }));
    expect(container.textContent).toBe("closed");
    rerender(createElement(Host, { botId: "a" }));
    expect(container.textContent).toBe("closed");
  });
});

describe("focus after a window made narrow", () => {
  let panel: ReturnType<typeof useBotSidePanel>;
  const Host = ({ phone }: { phone: boolean }) => {
    panel = useBotSidePanel("a");
    return createElement("div", null, !phone && createElement("button", { ref: panel.button, "data-settings": "" }), createElement("button", { ref: panel.more, "data-more": "" }));
  };
  it("goes to the menu when neither the opener nor the settings button is left", () => {
    const { container, rerender } = mount(createElement(Host, { phone: false }));
    container.querySelector<HTMLButtonElement>("[data-settings]")!.focus();
    act(() => panel.toggle());
    rerender(createElement(Host, { phone: true }));
    act(() => panel.close());
    expect(document.activeElement).toBe(container.querySelector("[data-more]"));
  });
});

it("the menu draws a line before a new group, and arrows step over the line", () => {
  const items = [
    { id: "memory", label: "Memory", description: "What Sable remembers", onSelect: vi.fn() },
    { id: "find", label: "Find in this chat", description: "⌘F", line: true, onSelect: vi.fn() },
  ];
  const { container } = mount(createElement(ChatHeaderMenu, { items, label: "More actions", menuLabel: "More", triggerRef: createRef<HTMLButtonElement>() }));
  act(() => container.querySelector<HTMLButtonElement>("[data-chat-header-more]")!.click());
  const menu = container.querySelector('[role="menu"]')!;
  expect([...menu.children].map((node) => node.getAttribute("role"))).toEqual(["menuitem", "separator", "menuitem"]);
  act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
  expect(document.activeElement!.getAttribute("data-header-menu-item")).toBe("find");
});

describe("the Usage page the menu's Usage row opens", () => {
  const usage = { input: 313_000, output: 1_300, cachedInput: 300_000, costUsd: 0.42, turns: 4 };
  const page = async (task: Record<string, unknown>, patch: Record<string, unknown> = {}) => {
    await import("@/lib/settings-copy");
    const { UsagePart } = await import("./bot-pages/BotUsagePage");
    const now = new Date();
    const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
    const bot = { id: "a", name: "Sable", threadId: "t1", modelSelection: { instanceId: "i", model: "m" }, tasks: [{ threadId: "t1", title: "", createdAt: 0, ...task }, { threadId: "t2", title: "", createdAt: 0, usage: { ...usage, turns: 6 } }], usageMonths: { [month]: { replies: 7, input: 20_000, output: 0, since: 0 } }, ...patch };
    Object.assign(fixture.state, { instances: [] });
    return mount(createElement(UsagePart, { ctx: { bot, section: "usage" } } as never)).container;
  };
  it("shows the open chat on its own, with what its figures mean, and this month", async () => {
    const chat = (await page({ usage })).querySelector("[data-usage-chat]")!;
    expect(chat.textContent).toMatch(/^This chat/);
    expect(chat.textContent).toContain("14.3k");
    // Rendered figures under their own heads, as the popover's lines had them (usage-popover.human.spec.ts, 1.0.26).
    expect([...chat.querySelectorAll(".grid > div")].map((cell) => [...cell.children].map((node) => node.textContent))).toEqual([["Replies", "4"], ["Usage", "14.3k"], ["Cost", "$0.42"]]);
    // On the page as text, so a keyboard, a finger and a screen reader get it too.
    expect(chat.querySelector("[data-usage-breakdown]")!.textContent).toBe("In: 313k tokens, 300k of them cached. Out: 1.3k tokens.");
    expect(chat.querySelector("[title]")).toBeNull();
    expect(chat.textContent).toContain("Cached means the chat so far");
    expect(document.querySelector("[data-usage-month]")!.textContent).toBe("Replies this month: 7. Tokens this month: 20k.");
  });
  it("says when the figures are the last finished reply's, and when the engine tells no cache or cost", async () => {
    const chat = (await page({ usage: { input: 313_000, output: 1_300, costUsd: null, turns: 4 } }, { busy: true })).querySelector("[data-usage-chat]")!;
    expect(chat.textContent).toContain("up to the last finished reply");
    expect(chat.textContent).toContain("does not say how much it reads again");
    expect(chat.querySelector("[data-usage-breakdown]")!.textContent).toBe("In: 313k tokens. Out: 1.3k tokens.");
    expect(chat.textContent).toContain("This engine does not report a cost");
    expect(chat.textContent).not.toContain("Cached means");
  });
  it("leaves the chat out until a turn has settled", async () => {
    expect((await page({})).querySelector("[data-usage-chat]")).toBeNull();
  });
});
