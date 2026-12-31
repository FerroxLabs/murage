// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// 1.0.26 H17 (Sean 11-20 Settings v4 decision 5, frozen v10 rail): the Settings menu groups are Keys & engines, Tools & access,
// Phone & messaging, Bots, This app, and the old names stay as search aliases. Driven through the shipped SettingsModal: the
// headings the rail draws, the heading each page sits under, and what the one search box finds for an old or a new name.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../../testing/dom-harness";
import { initialState, reducer, type Action } from "@/state/store";
import { resetSettingsModeForTest, setSettingsMode } from "@/lib/settings-mode";
import { SETTINGS_CARDS } from "@/lib/settings-card-registry";
import type { SettingsPage } from "@/lib/settings-pages";
import { LazyOverlay } from "../LazyOverlay";
import { SettingsModal } from "../SettingsModal";
import { CommandPaletteHost } from "../CommandPaletteHost";
import { OPEN_PALETTE_EVENT } from "@/lib/app-events";

const fixture = vi.hoisted(() => ({ state: {} as typeof initialState, dispatch: vi.fn<(action: Action) => void>() }));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }),
  useStoreSelector: <T,>(select: (state: typeof initialState) => T) => select(fixture.state),
  api: vi.fn(async () => { throw new Error("No network in the settings names fixture"); }),
}));
vi.mock("@/lib/use-surface", () => ({ useSurfaceState: () => ({ desktop: true, confirmed: true }), useDesktopSurface: () => true }));
vi.mock("@/lib/cloud-workspace", async (original) => ({ ...await original<typeof import("@/lib/cloud-workspace")>(), isCloudOrigin: () => false }));

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  resetSettingsModeForTest();
  setSettingsMode("advanced");
  fixture.state = { ...initialState, bots: [{ id: "fixture-nova", name: "Nova" }] as never, appSettingsOpen: true };
  fixture.dispatch.mockImplementation((action) => { fixture.state = reducer(fixture.state, action); });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); localStorage.clear(); resetSettingsModeForTest(); });

const shell = () => h(LazyOverlay, { name: "settings", kind: "window", covers: "always", onDismiss: vi.fn(), onRetry: vi.fn() }, h(SettingsModal));
const APPROVED = ["AI", "Tools & access", "Phone & messaging", "Bots", "This app"];
/** The heading text drawn over a rail entry, or null when its group draws none. */
const headingOver = (entry: Element): string | null => entry.closest('[role="group"]')?.querySelector('[id^="settings-group-"]')?.textContent ?? null;

describe("H17 the rail draws the five approved group names", () => {
  // Written out from the frozen v10 rail (settings-v10-1120/_gen/core.py APP_RAIL), with the 1.0.19 pages it did not have
  // (Search, images and dictation; Calls) beside their nearest v10 neighbour. Overview stands alone, as in v10.
  const UNDER: ReadonlyArray<readonly [SettingsPage, string | null]> = [
    ["overview", null],
    ["models", "AI"], ["subscriptions", "AI"], ["providers", "AI"], ["engines", "AI"],
    ["localModels", "AI"], ["whoPays", "AI"], ["usage", "AI"], ["webSearch", "Tools & access"],
    ["tools", "Tools & access"], ["connections", "Tools & access"], ["computer", "Tools & access"],
    ["messaging", "Phone & messaging"], ["companion", "Phone & messaging"], ["calls", "Phone & messaging"],
    ["bots", "Bots"], ["rules", "Bots"], ["skills", "Bots"], ["memory", "Bots"],
    ["general", "This app"], ["backups", "This app"], ["about", "This app"],
  ];

  it("draws exactly the approved headings, in the approved order", async () => {
    mount(shell());
    await settle();
    const headings = [...document.querySelectorAll('[id^="settings-group-"]')].map((node) => node.textContent);
    expect(headings).toEqual(APPROVED);
  });

  it.each(UNDER)("%s sits under %s", async (page, heading) => {
    mount(shell());
    await settle();
    const entry = document.querySelector(`[data-settings-section="${page}"]`);
    expect(entry, `rail entry for ${page}`).not.toBeNull();
    expect(headingOver(entry!)).toBe(heading);
  });

  it("each bot's own row is drawn under Bots, after its pages, with no heading of its own", async () => {
    mount(shell());
    await settle();
    const row = document.querySelector("[data-settings-bot]");
    expect(row, "Nova's row").not.toBeNull();
    expect(headingOver(row!)).toBe("Bots");
    expect(document.querySelectorAll('[role="group"][aria-label="Bots"], [role="group"][aria-labelledby="settings-group-bots"]')).toHaveLength(0);
    const memory = document.querySelector('[data-settings-section="memory"]')!;
    expect(memory.compareDocumentPosition(row!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const general = document.querySelector('[data-settings-section="general"]')!;
    expect(row!.compareDocumentPosition(general) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("H17 in Simple, the default view", () => {
  // Simple hides every Bots page (all desktop Advanced pages): the heading stays, over each bot's own row.
  it("draws the five approved headings, each bot's row under Bots", async () => {
    setSettingsMode("simple");
    mount(shell());
    await settle();
    const headings = [...document.querySelectorAll('[id^="settings-group-"]')].map((node) => node.textContent);
    expect(headings).toEqual(APPROVED);
    const row = document.querySelector("[data-settings-bot]");
    expect(row, "Nova's row").not.toBeNull();
    expect(headingOver(row!)).toBe("Bots");
  });
});

describe("H17 the one search box finds a page by its group's old name and by its new one", () => {
  const PAGE_OF = new Map(SETTINGS_CARDS.map((card) => [card.id, card.section] as const));
  async function pagesFound(query: string): Promise<Set<string>> {
    mount(shell());
    await settle();
    const input = document.querySelector<HTMLInputElement>("#settings-search")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle();
    const more = document.querySelector<HTMLButtonElement>("[data-settings-more-results]");
    if (more) { await act(async () => { more.click(); }); await settle(); }
    return new Set([...document.querySelectorAll<HTMLElement>("[data-settings-result]")]
      .filter((row) => !row.dataset.settingsResultBot)
      .map((row) => PAGE_OF.get(row.dataset.settingsResult!) ?? `?${row.dataset.settingsResult}`));
  }
  // [what the owner types, pages that must be among the results]: every old heading finds the pages that sat under it,
  // every new heading the pages under it now. The pages are ones whose own card words do not carry the name.
  const FINDS: ReadonlyArray<readonly [string, readonly SettingsPage[]]> = [
    ["Models and tools", ["models", "webSearch"]],
    ["Connections", ["computer", "companion"]],
    ["All bots", ["skills", "memory"]],
    ["Keys & engines", ["usage", "webSearch"]],
    ["Tools & access", ["computer", "connections"]],
    ["Phone & messaging", ["calls", "companion"]],
    ["This app", ["general", "about"]],
    ["You", ["calls"]],
    ["App", ["usage"]],
  ];
  it.each(FINDS)("%s finds %j", async (query, pages) => {
    const found = await pagesFound(query);
    for (const page of pages) expect([...found], `${query} -> ${page}`).toContain(page);
  });

  // The bot rows the box keeps for a query (each bot's own pages).
  async function botRowsFound(query: string): Promise<string[]> {
    await pagesFound(query);
    return [...document.querySelectorAll<HTMLElement>("[data-settings-result-bot]")].map((row) => row.dataset.settingsResultBot!);
  }
  it("the old heading Each bot finds Nova's own pages", async () => {
    expect(await botRowsFound("Each bot"), "Each bot -> Nova's rows").toContain("fixture-nova");
  });
});

describe("H17 the command palette finds Browse bots by the old name and shows the new one", () => {
  it("Each bot lists Browse bots under Bots, and choosing it opens that page", async () => {
    mount(h(CommandPaletteHost));
    act(() => { window.dispatchEvent(new CustomEvent(OPEN_PALETTE_EVENT, { detail: { query: "Each bot" } })); });
    await act(async () => { await import("../CommandPalette"); await import("@/lib/settings-search"); });
    await settle();
    const row = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Command palette"] button')]
      .find((node) => node.textContent?.startsWith("Browse bots"));
    expect(row, "Browse bots row for Each bot").toBeDefined();
    expect(row!.textContent).toBe("Browse botsBots");
    await act(async () => { row!.click(); });
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "browseBots" });
  });
});

describe("H18 the bot's crumb opens the bot on What it can reach", () => {
  it("clicking the bot's name in the crumbs of its settings opens the access page", async () => {
    mount(h(LazyOverlay, { name: "settings", kind: "window", covers: "always", onDismiss: vi.fn(), onRetry: vi.fn() },
      h(SettingsModal as unknown as (props: { bot: never; onBotClose: () => void }) => null, { bot: { id: "fixture-nova", name: "Nova" } as never, onBotClose: vi.fn() })));
    await settle();
    const crumb = [...document.querySelectorAll<HTMLButtonElement>("nav button")].find((node) => node.textContent === "Nova");
    expect(crumb, "Nova's crumb").toBeDefined();
    await act(async () => { crumb!.click(); });
    const opened = fixture.dispatch.mock.calls.map(([action]) => action).filter((action) => action.type === "toggleSettings");
    expect(opened.at(-1)).toMatchObject({ botId: "fixture-nova", intent: { section: "access" } });
  });
});
