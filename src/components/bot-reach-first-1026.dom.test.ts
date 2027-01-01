// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// 1.0.26 H18 (Sean 11-20 Settings v4 decision 1): "What it can reach" is the first page in each bot's settings. Driven through
// the shipped BotSettingsPane: its first section row, the page a bot opens on, and its title.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { LazyOverlay } from "./LazyOverlay";
import { BotSettingsPane } from "./BotSettingsPane";
import { openSettingsAddress, restoreBotSettingsReturn } from "@/lib/open-settings-address";
import { SETTINGS_INDEX } from "@/lib/settings-index";
import { resetSettingsModeForTest, setSettingsMode, settingsMode } from "@/lib/settings-mode";

const fixture = vi.hoisted(() => ({ bots: [{ id: "nova", name: "Nova" }] as Array<Record<string, unknown>>, dispatch: vi.fn() }));
vi.mock("@/state/store", async (original) => ({
  ...(await original<typeof import("@/state/store")>()),
  useStore: () => ({ state: { config: null, bots: fixture.bots, settingsOpen: true, botSettingsIntent: null }, dispatch: fixture.dispatch }),
  api: vi.fn(async () => { throw new Error("no network in this test"); }),
}));
vi.mock("@/lib/use-surface", async (original) => ({ ...(await original<typeof import("@/lib/use-surface")>()), useDesktopSurface: () => true }));
vi.mock("@/lib/bot-email", async (original) => ({ ...(await original<typeof import("@/lib/bot-email")>()), useEmailStatus: () => ({ kind: "off" }) }));
// The section bodies are not what this checks; the pane's own rows, title and section choice are.
vi.mock("./SettingsPanel", () => ({ SettingsPanel: ({ section }: { section: string }) => h("div", { "data-panel-section": section }) }));
vi.mock("@/lib/learning-counts", async (original) => ({ ...(await original<typeof import("@/lib/learning-counts")>()), useLearningBadge: () => 0 }));

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); localStorage.clear(); });
// No bot row is Advanced today; the way back from one is kept, so these mark a row Advanced for their own run.
let unmark = () => {};
afterEach(() => { unmark(); unmark = () => {}; });
const advancedRow = () => {
  const entry = SETTINGS_INDEX.find((item) => item.scope === "bot" && item.section !== "access")! as { -readonly [K in keyof (typeof SETTINGS_INDEX)[number]]: (typeof SETTINGS_INDEX)[number][K] };
  const before = entry.advanced;
  entry.advanced = true;
  unmark = () => { entry.advanced = before; };
  return entry;
};
const render = () => h(LazyOverlay, { name: "settings", kind: "window", covers: "always", onDismiss: vi.fn(), onRetry: vi.fn() },
  h(BotSettingsPane, { bot: fixture.bots[0] as never, onClose: vi.fn() }));

it("H18: the first section row is What it can reach, and a bot with no remembered page opens on it", async () => {
  localStorage.clear();
  mount(render());
  await settle();
  const rows = [...document.querySelectorAll<HTMLButtonElement>('nav[aria-label="Bot settings sections"] button[aria-pressed]')];
  expect(rows[0]?.textContent).toBe("What it can reach");
  expect(rows[0]?.getAttribute("aria-pressed")).toBe("true");
  expect(document.querySelector("h2")?.textContent).toBe("What it can reach");
  // The page under that title is the bot's access page (apps, folder, browser, computer): the one the Help topic names.
  expect(document.querySelector("[data-panel-section]")?.getAttribute("data-panel-section")).toBe("access");
});

it("H18: the old name Access still finds the renamed page in the bot's own search", async () => {
  mount(render());
  await settle();
  const input = document.querySelector<HTMLInputElement>("#bot-settings-search")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "access");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const rows = [...document.querySelectorAll<HTMLButtonElement>('nav[aria-label="Bot settings sections"] button[aria-pressed]')].map((row) => row.textContent);
  expect(rows).toContain("What it can reach");
});

it("H18 sibling path: an address for an Advanced row, with no page remembered, returns the bot to What it can reach", async () => {
  resetSettingsModeForTest();
  setSettingsMode("simple");
  localStorage.clear();
  // An Advanced bot row, opened by its address from Simple: the opener keeps where to come back to.
  const entry = advancedRow();
  const name = entry.id.slice(`bot.${entry.section}.`.length);
  const dispatch = vi.fn();
  expect(openSettingsAddress({ scope: "bot", botId: "nova", section: entry.section, name }, { botIds: ["nova"], selectedBotId: "nova" }, dispatch)).toBe(true);
  dispatch.mockClear();
  expect(restoreBotSettingsReturn(dispatch)).toBe(true);
  const reopened = dispatch.mock.calls.map(([action]) => action).find((action) => action.type === "toggleSettings");
  expect(reopened?.intent?.section).toBe("access");
  resetSettingsModeForTest();
});

vi.mock("./BotProfileAvatarCard", () => ({ BotProfileAvatarCard: ({ children }: { children?: unknown }) => children }));
it("the instructions box admits the Chief's full brief and displays a longer existing one intact", async () => {
  const { IdentityPart } = await import("./bot-pages/BotIdentityPage");
  const description = "Read the whole brief. ".repeat(410);
  const ctx = { bot: { ...fixture.bots[0], description }, patch: vi.fn(), persona: "", section: "identity" };
  const { container } = mount(h(IdentityPart, { ctx: ctx as never }));
  const box = container.querySelector<HTMLTextAreaElement>("#bot-setting-instructions textarea")!;
  expect(box.value).toBe(description);
  expect(box.maxLength).toBe(8000);
});

it("Back from an advanced bot row keeps the mode the owner chose", async () => {
  resetSettingsModeForTest();
  setSettingsMode("simple");
  const entry = advancedRow();
  const name = entry.id.slice(`bot.${entry.section}.`.length);
  expect(openSettingsAddress({ scope: "bot", botId: "nova", section: entry.section, name }, { botIds: ["nova"], selectedBotId: "nova" }, fixture.dispatch)).toBe(true);
  mount(render());
  await settle();
  await act(async () => { setSettingsMode("advanced"); });
  fixture.dispatch.mockClear();
  const back = [...document.querySelectorAll("button")].find(button => button.textContent === "Back");
  expect(back).toBeDefined();
  await act(async () => { back!.click(); });
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleSettings", open: true, botId: "nova", intent: { section: "access" } });
  expect(settingsMode()).toBe("advanced");
  resetSettingsModeForTest();
});
