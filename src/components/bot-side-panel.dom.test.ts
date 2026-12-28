// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// "{name}'s settings" beside the chat (1.0.28): its rows and what each one opens, what it says when a value is not
// known, and focus in and out.
import { act, createElement } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";

const fixture = vi.hoisted(() => ({
  dispatch: vi.fn(),
  access: { policy: { mode: "unrestricted", grants: [] as { toolkit: string }[] } },
  memory: { mode: "active" } as { mode: string } | null,
  inventory: { confirmed: true, services: {} as Record<string, { connected: boolean }> },
  state: {} as Record<string, unknown>,
}));
vi.mock("@/state/store", async (original) => ({ ...(await original<typeof import("@/state/store")>()), api: (path: string) => path === "/api/memory/status" ? (fixture.memory ? Promise.resolve(fixture.memory) : Promise.reject(new Error("not answering"))) : Promise.resolve(fixture.access), useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }) }));
vi.mock("@/lib/connected-apps-preload", () => ({ preloadConnectedApps: () => Promise.resolve(fixture.inventory) }));
vi.mock("@/lib/use-known-models", () => ({ useKnownModels: () => undefined }));
const { BotSidePanel, routinesLine } = await import("./BotSidePanel");
const { formatClock } = await import("@/lib/clock-format");

const NOW = Date.now();
const bot = { id: "sable", name: "Sable", autoApprove: true, fullAccess: true, permissionExplicit: true, modelSelection: { instanceId: "fuigo", model: "auto" } };
const routine = (id: string, patch: object = {}) => ({ id, botId: "sable", enabled: true, nextRunAt: NOW + 3_600_000, ...patch });

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  fixture.dispatch.mockClear();
  fixture.access = { policy: { mode: "unrestricted", grants: [] } };
  fixture.memory = { mode: "active" };
  fixture.inventory = { confirmed: true, services: { gmail: { connected: true }, slack: { connected: true }, notion: { connected: false } } };
  fixture.state = {
    bots: [bot], routines: [], routinesLoaded: false,
    config: { composio: { configured: true } },
    instances: [{ instanceId: "fuigo", displayName: "Fuigo", capabilities: { composioMcp: true }, models: { options: [{ id: "auto", label: "Auto" }] }, snapshot: {} }],
  };
});
afterEach(() => cleanup());

async function show(onClose = vi.fn()) {
  const view = mount(createElement(BotSidePanel, { bot, onClose } as never));
  await act(async () => { await new Promise((done) => setTimeout(done)); });
  const rows = () => [...view.container.querySelectorAll<HTMLElement>(".lk-item")].map((row) => [row.querySelector("button")!.textContent, row.querySelector(".lk-row-meta")?.textContent ?? null]);
  const press = (title: string) => act(() => [...view.container.querySelectorAll("button")].find((button) => button.textContent === title)!.click());
  return { ...view, rows, press, onClose };
}

describe("the bot's settings beside the chat", () => {
  it("has the drawn rows, in order, each with what is known", async () => {
    const { rows, container } = await show();
    expect(container.querySelector("h2")!.textContent).toBe("Sable's settings");
    expect(container.querySelector("h2")!.closest("aside")!.textContent).toContain("Quick settings for the bot in this chat.");
    expect(rows()).toEqual([
      ["Model", "Auto · runs with Fuigo"],
      ["What Sable may do", "Full access"],
      ["Apps Sable can use", "2 connected"],
      ["Memory", "On · What Sable remembers"],
      ["Routines", null],
      ["Name, face and instructions", "Sable"],
      ["All of Sable's settings", "Email, skills, teams and more"],
      ["Murage settings", "For the whole app and every bot"],
    ]);
  });

  it("opens the page each row is about, for this bot", async () => {
    const { press } = await show();
    for (const [title, intent] of [
      ["Model", { section: "model" }], ["What Sable may do", { section: "permissions" }],
      ["Apps Sable can use", { section: "access", anchor: "bot-setting-apps" }], ["Memory", { section: "memory" }],
      ["Routines", { section: "routines" }], ["Name, face and instructions", { section: "identity" }],
    ] as const) {
      press(title);
      expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "toggleSettings", open: true, botId: "sable", intent });
    }
    press("All of Sable's settings");
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "toggleSettings", open: true, botId: "sable" });
    press("Murage settings");
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "toggleAppSettings", open: true });
  });

  it("says no number of apps it has not been told, or that this bot cannot use", async () => {
    fixture.inventory.confirmed = false;
    expect((await show()).rows()[2]).toEqual(["Apps Sable can use", null]);
    cleanup();
    fixture.inventory.confirmed = true;
    fixture.state.config = { composio: { configured: false } };
    expect((await show()).rows()[2]).toEqual(["Apps Sable can use", null]);
  });

  it.each([[{ mode: "paused" }, "Paused · What Sable remembers"], [{ mode: "off" }, "Off · What Sable remembers"], [{ mode: "capture" }, "Capture only · What Sable remembers"], [null, "What Sable remembers"]])("says how memory stands, and nothing when it is not told: %j", async (memory, line) => {
    fixture.memory = memory;
    expect((await show()).rows()[3]).toEqual(["Memory", line]);
  });

  it("reads memory again when the settings over it are closed", async () => {
    const { rows, rerender } = await show();
    const redraw = async (settingsOpen: boolean) => { fixture.state = { ...fixture.state, settingsOpen }; rerender(createElement(BotSidePanel, { bot, onClose: vi.fn() } as never)); await act(async () => { await new Promise((done) => setTimeout(done)); }); };
    await redraw(true);
    fixture.memory = { mode: "off" };
    await redraw(false);
    expect(rows()[3]).toEqual(["Memory", "Off · What Sable remembers"]);
  });

  it("counts again when Connections, where an app is connected, is closed, and names no number when that cannot be read", async () => {
    const { rows, rerender } = await show();
    const redraw = async (pluginsOpen: boolean) => { fixture.state = { ...fixture.state, pluginsOpen }; rerender(createElement(BotSidePanel, { bot, onClose: vi.fn() } as never)); await act(async () => { await new Promise((done) => setTimeout(done)); }); };
    await redraw(true);
    fixture.inventory = { confirmed: true, services: { ...fixture.inventory.services, notion: { connected: true } } };
    await redraw(false);
    expect(rows()[2]).toEqual(["Apps Sable can use", "3 connected"]);
    await redraw(true);
    fixture.inventory = { ...fixture.inventory, confirmed: false };
    await redraw(false);
    expect(rows()[2]).toEqual(["Apps Sable can use", null]);
  });

  it("counts the apps again when the settings over it, where access is changed, are closed", async () => {
    const { rows, rerender } = await show();
    expect(rows()[2]).toEqual(["Apps Sable can use", "2 connected"]);
    const redraw = async (settingsOpen: boolean) => { fixture.state = { ...fixture.state, settingsOpen }; rerender(createElement(BotSidePanel, { bot, onClose: vi.fn() } as never)); await act(async () => { await new Promise((done) => setTimeout(done)); }); };
    await redraw(true);
    fixture.access = { policy: { mode: "restricted", grants: [{ toolkit: "slack" }] } };
    await redraw(false);
    expect(rows()[2]).toEqual(["Apps Sable can use", "1 connected"]);
  });

  it("counts only the chosen apps for a bot held to them", async () => {
    fixture.access = { policy: { mode: "restricted", grants: [{ toolkit: "slack" }, { toolkit: "slack" }, { toolkit: "notion" }] } };
    expect((await show()).rows()[2]).toEqual(["Apps Sable can use", "1 connected"]);
  });

  it("takes focus on its name when it opens, and Escape closes it", async () => {
    const { container, onClose } = await show();
    expect(document.activeElement).toBe(container.querySelector("h2"));
    act(() => { container.querySelector("h2")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(onClose).toHaveBeenCalledTimes(1);
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe("the routines line", () => {
  it("counts this bot's routines that are on and says when the next one runs", () => {
    const routines = [routine("a", { nextRunAt: NOW + 7_200_000 }), routine("b"), routine("c", { enabled: false }), routine("d", { botId: "wren" })];
    expect(routinesLine({ routines, routinesLoaded: true } as never, "sable", NOW)).toBe(`2 on, next: ${formatClock(NOW + 3_600_000)}`);
  });
  it("names the date, not a weekday, when the next one is a week or more away", () => {
    const at = NOW + 20 * 86_400_000;
    const line = routinesLine({ routines: [routine("a", { nextRunAt: at })], routinesLoaded: true } as never, "sable", NOW)!;
    expect(line).toContain(String(new Date(at).getDate()));
    expect(line).not.toMatch(/day/i);
  });
  it("says nothing before they are read, and no time where none is planned", () => {
    expect(routinesLine({ routines: [], routinesLoaded: false } as never, "sable", NOW)).toBeUndefined();
    expect(routinesLine({ routines: [], routinesLoaded: true } as never, "sable", NOW)).toBe("None on");
    expect(routinesLine({ routines: [routine("a", { nextRunAt: null })], routinesLoaded: true } as never, "sable", NOW)).toBe("1 on");
  });
});

it("Browse bots identifies same-name bots by their team and role", async () => {
  const { BrowseBotsPage } = await import("./settings/BrowseBotsPage");
  const onOpen = vi.fn();
  const view = mount(createElement(BrowseBotsPage, { bots: [
    { ...bot, color: "orange", id: "one", name: "Wren", section: "Design", chiefOfStaff: true },
    { ...bot, color: "orange", id: "two", name: "Wren", section: "Sales", chiefOfStaff: false },
  ], onOpen }));
  const rows = [...view.container.querySelectorAll("[data-settings-browse-row]")];
  expect(rows.map(row => row.textContent)).toEqual([
    expect.stringContaining("Design · Team leader"), expect.stringContaining("Sales · Team member"),
  ]);
  rows[1]!.querySelector("button")!.click();
  expect(onOpen).toHaveBeenCalledWith("two");
});
