// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// SE31 (SWEEP-1210): a failed request shows the server's sentence, never `String(error)` with its literal "Error: " prefix.
// One row per site: each mounts the real component, clicks the real control, and api() rejects the way it does in
// production (state/store.tsx throws an Error whose message is the server's sentence).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn(), land: vi.fn() }));
vi.mock("@/state/store", () => ({
  api: mocks.api,
  useStore: () => ({ state: { bots: [], groups: [], routineRuns: [], config: { browserProfiles: [] }, pageIntent: {} }, dispatch: mocks.dispatch }),
}));
vi.mock("@/lib/focus-message", () => ({ landOnSearchHit: mocks.land }));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => true }));
vi.mock("./ChatPickerSearch", () => ({
  ChatPickerSearch: ({ onOpen }: { onOpen: (hit: unknown) => void }) => createElement("button", { onClick: () => onOpen({ threadId: "t", messageId: "m" }) }, "Open fixture hit"),
}));
import { BrowserChoice } from "./BrowserChoice";
import { BrowserSetupList } from "./BrowserSetupList";
import { BrowserUnavailableRow } from "./BrowserUnavailableRow";
import { NoLimitsFollowers } from "./NoLimitsFollowers";
import { GroupTaskPicker, TaskPicker } from "./TaskPicker";
import type { Bot, Group } from "@/state/store";
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const SENTENCE = "Fixture server sentence.";
const refusal = () => Object.assign(new Error(SENTENCE), { status: 409, body: { error: SENTENCE } });
const bot = { id: "a", name: "Ava", browserMode: "builtin", selectionRevision: 3, threadId: "t0", tasks: [] } as unknown as Bot;
let root: Root | undefined;
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; document.body.innerHTML = ""; localStorage.clear(); vi.clearAllMocks(); });
const mount = async (element: ReturnType<typeof createElement>) => {
  const node = document.createElement("div"); document.body.append(node); root = createRoot(node);
  await act(async () => root!.render(element));
};
const settle = async () => { for (let i = 0; i < 20; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); }); };
const click = async (text: string, nth = 0) => {
  const button = [...document.querySelectorAll("button")].filter(b => b.textContent === text || b.getAttribute("aria-label") === text)[nth];
  expect(button, `button "${text}"`).toBeDefined();
  await act(async () => button!.click()); await settle();
};
const alertText = () => [...document.querySelectorAll('[role="alert"]')].map(node => node.textContent).join("|");
const dispatchedError = () => mocks.dispatch.mock.calls.map(([action]) => action).filter(action => action?.type === "error").map(action => action.message).join("|");
const rejectOn = (match: (path: string, method?: string) => boolean, otherwise: (path: string) => unknown = () => ({})) =>
  mocks.api.mockImplementation(async (path: string, options?: { method?: string }) => { if (match(path, options?.method)) throw refusal(); return otherwise(path); });

// SITES.md rows, one per String(error) site the class grep returned.
const SITES: Array<[site: string, run: () => Promise<string>]> = [
  ["BrowserChoice.tsx:21 cancel a queued switch", async () => {
    rejectOn(path => path.endsWith("/browser-choice/cancel"));
    await mount(createElement(BrowserChoice, { bot: { ...bot, pendingBrowserChoice: { mode: "chrome-extension" } } as Bot, compact: true }));
    await click("Cancel"); return alertText();
  }],
  ["BrowserChoice.tsx:28 switch now", async () => {
    rejectOn(path => path.endsWith("/browser-choice/switch-now"));
    await mount(createElement(BrowserChoice, { bot: { ...bot, pendingBrowserChoice: { mode: "chrome-extension" } } as Bot, compact: true }));
    await click("Switch now (stops all of Ava's running replies)"); return alertText();
  }],
  ["BrowserChoice.tsx:30 retry the old browser release", async () => {
    rejectOn(path => path.endsWith("/browser-choice/retry"));
    await mount(createElement(BrowserChoice, { bot: { ...bot, browserRelease: { attempts: 1 } } as Bot, compact: true }));
    await click("Try again"); return alertText();
  }],
  ["BrowserUnavailableRow.tsx:68 retry from the chat row", async () => {
    rejectOn(path => path.endsWith("/browser-choice/retry"));
    await mount(createElement(BrowserUnavailableRow, { botId: "a", botName: "Ava", reason: "browser-cause:browser_release_failed:0|fixture cause" }));
    await click("Try again"); return alertText();
  }],
  ["NoLimitsFollowers.tsx:20 load the follower list", async () => {
    rejectOn(path => path === "/api/permissions/no-limits");
    await mount(createElement(NoLimitsFollowers)); await settle(); return alertText();
  }],
  ["BrowserSetupList.tsx:19 review the move", async () => {
    rejectOn(path => path.includes("/browser-choice/preview"), () => ({ bots: [{ id: "a", name: "Ava" }, { id: "b", name: "Kai" }] }));
    await mount(createElement(BrowserSetupList, { botId: "a" })); await settle();
    await click("Move these to their own browsers"); return alertText();
  }],
  ["BrowserSetupList.tsx:20 confirm the move", async () => {
    rejectOn((_path, method) => method === "PATCH", path => path.includes("/browser-choice/preview")
      ? { baseRevision: 3, disclosure: { lines: ["From now on, Ava uses its own browser."], disclosureKey: "k" } }
      : { bots: [{ id: "a", name: "Ava" }, { id: "b", name: "Kai" }] });
    await mount(createElement(BrowserSetupList, { botId: "a" })); await settle();
    await click("Move these to their own browsers"); await click("Switch from now on"); return alertText();
  }],
  ["TaskPicker.tsx:1145 open a message search hit (bot)", async () => {
    mocks.api.mockResolvedValue({}); mocks.land.mockRejectedValue(refusal());
    await mount(createElement(TaskPicker, { bot }));
    await click("Chat list"); await typeQuery("fixture"); await click("Open fixture hit"); return dispatchedError();
  }],
  ["TaskPicker.tsx:1191 open a message search hit (channel)", async () => {
    mocks.api.mockResolvedValue({}); mocks.land.mockRejectedValue(refusal());
    await mount(createElement(GroupTaskPicker, { group: { id: "g", name: "Room", threadId: "t0", tasks: [] } as unknown as Group }));
    await click("Chat list"); await typeQuery("fixture"); await click("Open fixture hit"); return dispatchedError();
  }],
];
async function typeQuery(text: string) {
  const input = document.querySelector<HTMLInputElement>('input[dir="auto"]');
  expect(input, "chat list search").not.toBeNull();
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { set.call(input, text); input!.dispatchEvent(new Event("input", { bubbles: true })); });
  await settle();
}

it.each(SITES)("SE31 %s shows the server's sentence without an Error: prefix", async (_site, run) => {
  const shown = await run();
  expect(shown).toContain(SENTENCE);
  expect(shown).not.toMatch(/Error: /);
});
