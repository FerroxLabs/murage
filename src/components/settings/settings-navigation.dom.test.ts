// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../../testing/dom-harness";
import { initialState, reducer, type Action } from "@/state/store";
import { resetSettingsModeForTest, setSettingsMode, settingsMode } from "@/lib/settings-mode";
import type { SettingsPageProps } from "@/lib/settings-page-contract";
import type { AnchorWait } from "@/lib/anchor-wait";
import { Check } from "lucide-react";
import { LazyOverlay } from "../LazyOverlay";
import { SettingsModal } from "../SettingsModal";
import { Anchor } from "../SettingsAnchor";
import { SkinPicker } from "../SkinPicker";
import { SendKeyRow } from "./rows/GeneralRows";
import { StateBlock } from "./StateBlock";
import { landOnSetting } from "@/lib/settings-landing";

const fixture = vi.hoisted(() => ({
  state: {} as typeof initialState,
  dispatch: vi.fn<(action: Action) => void>(),
  waits: [] as Array<{ mode: string; anchor: string | null }>,
}));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }),
  api: vi.fn(async () => { throw new Error("No network in the Settings navigation fixture"); }),
}));
vi.mock("@/lib/use-surface", () => ({
  useSurfaceState: () => ({ desktop: true, confirmed: true }),
  useDesktopSurface: () => true,
}));
// The real shell and search use isolated card bodies: no account or service effects.
vi.mock("./page-registry", async () => {
  const { MERGED_CARD_ANCHORS, SETTINGS_CARDS } = await import("@/lib/settings-card-registry");
  const { isSimpleCard } = await import("@/lib/settings-simple-cards");
  const { ChannelsPageBody } = await import("./pages/ChannelsPage");
  const { PageCards } = await import("./PageCards");
  return {
    hasPageFile: () => true,
    SettingsPageMount: ({ page, mode, anchor }: SettingsPageProps) => page === "messaging"
      ? h(ChannelsPageBody, { desktop: false, cloud: false, mode, anchor })
      : h(PageCards, {
      mode,
      cards: SETTINGS_CARDS.filter((card) => card.section === page && card.id !== "general.mode").map((card) => ({
        id: card.id, anchor: card.anchor, simple: isSimpleCard(card.id),
        render: () => h("div", null,
          h("button", { "data-setting-control": card.anchor }, card.id),
          ...Object.entries(MERGED_CARD_ANCHORS).filter(([, parent]) => parent === card.anchor)
            .map(([anchor]) => h("button", { key: anchor, id: anchor }, anchor))),
      })),
    }),
  };
});
vi.mock("@/lib/anchor-wait", () => ({
  waitForAnchor: (wait: AnchorWait<HTMLElement>) => {
    fixture.waits.push({ mode: settingsMode(), anchor: wait.find()?.id ?? null });
    return () => {};
  },
}));

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  resetSettingsModeForTest();
  setSettingsMode("simple");
  fixture.waits = [];
  fixture.state = { ...initialState, appSettingsOpen: true, appSettingsSection: "connections", appSettingsAnchor: null };
  fixture.dispatch.mockImplementation((action) => { fixture.state = reducer(fixture.state, action); });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
  resetSettingsModeForTest();
});

const settingsWindow = () => h(LazyOverlay, { name: "settings", kind: "window", covers: "always", onDismiss: vi.fn(), onRetry: vi.fn() }, h(SettingsModal));

it.each([
  ["appearance-heading", () => h<{ row?: boolean }>(SkinPicker, { row: true }), "radio"],
  ["send-key-heading", () => h<{ row?: boolean }>(SendKeyRow, { row: true }), "radio"],
  ["backups-heading", () => h(StateBlock, { icon: Check, title: "On", toggle: { label: "Backups", word: "On", checked: true, onChange: () => {}, control: "backups-heading" } }), "switch"],
] as const)("a search result for %s focuses the control in its row, not the row", (id, body, role) => {
  mount(h(Anchor, { id, children: body() }));
  const control = landOnSetting(document.getElementById(id)!, { afterPaint: () => {}, later: () => {} }) as HTMLElement;
  expect(control.getAttribute("role")).toBe(role);
  expect(control.getAttribute("aria-checked")).toBe("true");
  expect(document.activeElement).toBe(control);
});

describe("Settings target navigation", () => {
  it("keeps every available page when switching to Simple and opens Memory there", async () => {
    setSettingsMode("advanced");
    const app = mount(settingsWindow());
    const links = () => [...document.querySelectorAll<HTMLElement>("[data-settings-section]")].map(link => link.dataset.settingsSection);
    const all = links();
    act(() => setSettingsMode("simple"));
    expect(links()).toEqual(all);
    const memory = document.querySelector<HTMLButtonElement>('[data-settings-section="memory"]');
    expect(memory).not.toBeNull();
    act(() => memory!.click());
    app.rerender(settingsWindow());
    expect(settingsMode()).toBe("simple");
    expect(document.getElementById("memory-heading")).not.toBeNull();
  });

  it("opens only this page, reports the added rows and keeps focus on its disclosure", () => {
    fixture.state = { ...fixture.state, appSettingsSection: "messaging" };
    mount(settingsWindow());
    const button = document.querySelector<HTMLButtonElement>("[data-settings-more]")!;
    expect(button.getAttribute("aria-expanded")).toBe("false");
    const region = document.getElementById(button.getAttribute("aria-controls")!)!;
    expect(region.hidden).toBe(true);
    const label = button.textContent;
    expect(label).toContain("Private Slack app setup");
    expect(label).toContain("Private Discord app setup");
    expect(document.getElementById("whatsapp-allow-heading")).not.toBeNull();
    button.focus();
    act(() => button.click());
    expect(region.hidden).toBe(false);
    expect(region.querySelector("#slack-app-setup-heading")).not.toBeNull();
    expect(region.querySelector("#discord-app-setup-heading")).not.toBeNull();
    expect(label).toContain(String(region.children.length));
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(button);
    expect(settingsMode()).toBe("simple");
    act(() => button.click());
    expect(region.hidden).toBe(true);
    expect(document.activeElement).toBe(button);
  });

  it("keeps the header switch without a disclosure on an everyday page", () => {
    fixture.state = { ...fixture.state, appSettingsSection: "companion" };
    mount(settingsWindow());
    const advanced = document.querySelector<HTMLButtonElement>('header #advanced-mode-heading')!;
    expect(document.querySelector("[data-settings-more]")).toBeNull();
    expect(document.getElementById("settings-search")!.closest("header")).toBe(advanced.closest("header"));
    advanced.focus();
    act(() => advanced.click());
    expect(settingsMode()).toBe("advanced");
    expect(advanced.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(advanced);
    expect(document.getElementById("companion-heading")).not.toBeNull();
  });

  it("keeps changed settings and unavailable routing visible with the switch off", () => {
    fixture.state = { ...fixture.state, appSettingsSection: "rules", config: { rooms: { turnTimeoutMinutes: 20 }, decider: { available: true } } as never };
    const app = mount(settingsWindow());
    expect(document.getElementById("house-rules-heading")).not.toBeNull();
    expect(document.getElementById("room-turn-timeout")).toBeNull();
    expect(document.getElementById("room-routing-label")).toBeNull();
    fixture.state = { ...fixture.state, config: { rooms: { turnTimeoutMinutes: 45 }, decider: { available: false } } as never };
    app.rerender(settingsWindow());
    expect(document.getElementById("room-turn-timeout")).not.toBeNull();
    expect(document.getElementById("room-routing-label")).not.toBeNull();
    expect(settingsMode()).toBe("simple");
  });

  it("keeps an edited setting focused until the disclosure closes, then leaves it visible", () => {
    fixture.state = { ...fixture.state, appSettingsSection: "rules" };
    const app = mount(settingsWindow());
    const more = document.querySelector<HTMLButtonElement>("[data-settings-more]")!;
    act(() => more.click());
    const tool = document.querySelector<HTMLButtonElement>('[data-setting-control="tool-calls-heading"]')!;
    tool.focus();
    fixture.state = { ...fixture.state, config: { features: { showToolCalls: true } } as never };
    app.rerender(settingsWindow());
    expect(document.activeElement).toBe(tool);
    act(() => more.click());
    expect(document.getElementById("tool-calls-heading")).not.toBeNull();
  });

  it.each([
    ["messaging", "slack-app-setup-heading"],
    ["channels", "whatsapp-groups-heading"],
    ["connections", "claude-code-import-heading"],
    ["usage", "usage-learning-heading"],
    ["usage", "memory-limit-heading"],
  ] as const)("deep link to %s/%s reveals the requested row in Simple", async (section, anchor) => {
    fixture.state = reducer(fixture.state, { type: "toggleAppSettings", open: true, section, anchor });
    mount(settingsWindow());
    await settle();
    expect(settingsMode()).toBe("simple");
    expect(fixture.waits.length).toBeGreaterThan(0);
    expect(fixture.waits.every((wait) => wait.mode === "simple" && wait.anchor === anchor)).toBe(true);
  });

  it.each([
    ["Private Slack app setup", "channels.slack-setup", "slack-app-setup-heading"],
    ["Claude Code", "connections.claude-code", "claude-code-import-heading"],
    ["learning limit", "memory.limit", "memory-limit-heading"],
  ])("search opens only %s in Simple", async (query, id, anchor) => {
    const app = mount(settingsWindow());
    const search = document.querySelector<HTMLInputElement>("#settings-search")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, query);
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(settingsMode()).toBe("simple");
    const result = document.querySelector<HTMLButtonElement>(`[data-settings-result="${id}"]`)!;
    expect(result).not.toBeNull();
    act(() => result.click());
    app.rerender(settingsWindow());
    await settle();
    expect(settingsMode()).toBe("simple");
    expect(fixture.waits).toContainEqual({ mode: "simple", anchor });
    expect(fixture.waits.every((wait) => wait.mode === "simple")).toBe(true);
    fixture.dispatch({ type: "appSettingsAnchorDone" });
    app.rerender(settingsWindow());
    expect(document.getElementById(anchor)).not.toBeNull();
    for (const other of ["discord-app-setup-heading", "room-turn-timeout", "diagnostics-heading"]) {
      expect(document.getElementById(other)).toBeNull();
    }
    const toggle = document.getElementById("advanced-mode-heading");
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
    act(() => document.querySelector<HTMLButtonElement>('[data-settings-section="general"]')!.click());
    app.rerender(settingsWindow());
    expect(document.getElementById(anchor)).toBeNull();
    expect(document.getElementById("language-heading")).not.toBeNull();
    expect(document.getElementById("time-zone-heading")).not.toBeNull();
  });

  it.each([
    ["about.updates", "updates-heading", "simple"],
    ["about.previous-version", "previous-version-heading", "simple"],
    ["about.announcements", "announcements-heading", "simple"],
    ["announcements-heading", "announcements-heading", "simple"],
  ] as const)("merged target %s waits for %s in %s mode", async (target, anchor, mode) => {
    fixture.state = reducer(fixture.state, { type: "toggleAppSettings", open: true, section: "about", anchor: target });
    mount(settingsWindow());
    await settle();
    expect(settingsMode()).toBe(mode);
    expect(fixture.waits).toContainEqual({ mode, anchor });
    expect(fixture.waits.every((wait) => wait.mode === mode && wait.anchor === anchor)).toBe(true);
  });

  it("opens MCP servers from the Settings rail and preserves separate Apps navigation", async () => {
    const app = mount(settingsWindow());
    const mcp = document.querySelector<HTMLButtonElement>('[data-settings-section="mcp"]');
    expect(mcp?.textContent).toContain("MCP servers");
    act(() => mcp!.click());
    app.rerender(settingsWindow());
    await settle();
    expect(document.getElementById("mcp-servers-heading")).not.toBeNull();
    expect(document.getElementById("connections-heading")).toBeNull();
    const apps = document.querySelector<HTMLButtonElement>('[data-settings-section="connections"]')!;
    act(() => apps.click());
    app.rerender(settingsWindow());
    await settle();
    expect(document.getElementById("connections-heading")).not.toBeNull();
    expect(document.getElementById("mcp-servers-heading")).toBeNull();
  });

  it("ordinary Apps navigation and Simple card links keep Simple", async () => {
    const app = mount(settingsWindow());
    expect(settingsMode()).toBe("simple");
    expect(fixture.waits).toEqual([]);
    fixture.state = reducer(fixture.state, { type: "toggleAppSettings", open: true, section: "connections", anchor: "mcp-servers-heading" });
    app.rerender(settingsWindow());
    await settle();
    expect(settingsMode()).toBe("simple");
    expect(document.querySelector('[data-settings-section="mcp"][aria-current]')).not.toBeNull();
    expect(fixture.waits).toContainEqual({ mode: "simple", anchor: "mcp-servers-heading" });
  });
});
