// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// Settings v10 ships whole (DESIGN-sv10done W1-W3): the shipped SettingsModal, driven as an owner drives it. The rail is the
// pages that have content; old ids land on the page and card that hold their controls; the one search box finds skills.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../../testing/dom-harness";
import { api, initialState, reducer, type Action } from "@/state/store";
import { resetSettingsModeForTest, setSettingsMode } from "@/lib/settings-mode";
import { settingsPageLabel } from "@/lib/settings-sections";
import { SECTION_ALIASES, type SettingsPage } from "@/lib/settings-pages";
import { signalSettingsEnabled } from "@/lib/settings-card-registry";
import { LazyOverlay } from "../LazyOverlay";
import { SettingsModal } from "../SettingsModal";
import { FLUX_KEYS_PAGE } from "../../../shared/flux-links";
import { BotSettingsCenter } from "../BotSettingsCenter";
import "@/lib/settings-copy";

const fixture = vi.hoisted(() => ({
  state: {} as typeof initialState, dispatch: vi.fn<(action: Action) => void>(), desktop: true, cloud: false,
  connections: [] as object[], chromeConnected: false, fluxBudget: null as number | null,
}));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }),
  useStoreSelector: <T,>(select: (state: typeof initialState) => T) => select(fixture.state),
  api: vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/about-me") return { text: "# Studio profile", saved: true, chars: 16, maxChars: 4000, suggestion: "" };
    if (path === "/api/news") return { subscribed: false };
    if (path === "/api/flux-connection" || path === "/api/flux-connection?limit=1") {
      return { configured: fixture.fluxBudget !== null, revision: "fixture", conflict: false, choices: [],
        reading: { state: "ok", maxBudget: fixture.fluxBudget, spend: 7.25, validUntil: Date.now() + 60_000 } };
    }
    if (path === "/api/spend") return { fingerprint: "fixture", total: { state: "pending" } };
    if (path === "/api/spend/limit" && init?.method === "PUT") {
      const { monthlyLimitUsd } = JSON.parse(String(init.body));
      const config = fixture.state.config!;
      fixture.dispatch({ type: "configStatus", config: { ...config, spend: { ...config.spend!, monthlyLimitUsd } } });
      return {};
    }
    if (path === "/api/provider-connections") return { connections: fixture.connections, storage: "encrypted" };
    if (path === "/api/browser-extension/setup") return init?.method === "POST" ? { ok: true }
      : { connected: fixture.chromeConnected, extensionBuild: "release", storeUrl: "https://chromewebstore.google.com/detail/fixture" };
    throw new Error("No network in the v10 shell fixture");
  }),
}));
vi.mock("@/lib/surface", async (original) => ({ ...await original<typeof import("@/lib/surface")>(), knownComputer: () => fixture.desktop }));
vi.mock("@/lib/use-surface", () => ({ useSurfaceState: () => ({ desktop: fixture.desktop, confirmed: true }), useDesktopSurface: () => fixture.desktop }));
// A Cloud home window (W5): the shell reads the page's origin, the fixture answers it.
vi.mock("@/lib/cloud-workspace", async (original) => ({ ...await original<typeof import("@/lib/cloud-workspace")>(), isCloudOrigin: () => fixture.cloud }));
// The skills source answers one library skill; the sheet itself is a stand-in that names the ref and the bot it was asked to open on.
const SKILL = { ref: "library:weekly-report", name: "Weekly report", description: "Summarise the week", kind: "library", verdict: "clean", source: "Library", usedBy: [{ botId: "fixture-nova", botName: "Nova", enabled: true }], category: "Writing", isNew: false };
vi.mock("@/lib/skills-api", async (original) => ({
  ...await original<typeof import("@/lib/skills-api")>(),
  querySkills: vi.fn(async () => ({ rows: [SKILL], yours: [], total: 1, facets: [], next: null })),
  listSkills: vi.fn(async () => []),
}));
// W1: five cards draw nothing until their status answer arrives (this fixture has no network). Their REAL component is
// mounted inside a pass-through mark, so a row proves that card's own component is on its v10 page, not just its slot.
const marked = (name: string, real: (props: never) => unknown) => (props: never) => h("div", { "data-card-mounted": name }, h(real as never, props));
vi.mock("../SpendLimitCard", async (original) => { const real = await original<typeof import("../SpendLimitCard")>(); return { ...real, SpendLimitEditor: marked("SpendLimitEditor", real.SpendLimitEditor as never) }; });
vi.mock("../StorageSettings", async (original) => { const real = await original<typeof import("../StorageSettings")>(); return { ...real, StorageSettings: marked("StorageSettings", real.StorageSettings as never) }; });
vi.mock("../ProjectAutonomySetting", async (original) => { const real = await original<typeof import("../ProjectAutonomySetting")>(); return { ...real, ProjectAutonomySetting: marked("ProjectAutonomySetting", real.ProjectAutonomySetting as never) }; });
vi.mock("../TranscriptionSettings", async (original) => { const real = await original<typeof import("../TranscriptionSettings")>(); return { ...real, OwnTranscriptionKeyCard: marked("OwnTranscriptionKeyCard", real.OwnTranscriptionKeyCard as never) }; });
vi.mock("../PhoneCallsSettings", async (original) => { const real = await original<typeof import("../PhoneCallsSettings")>(); return { ...real, default: marked("PhoneCallsSettings", real.default as never) }; });
vi.mock("../skills/SkillReader", () => ({ SkillReader: ({ skillRef, mode }: { skillRef: string; mode: { kind: string; botId?: string } }) => h("div", { "data-skill-sheet": skillRef, "data-skill-sheet-bot": mode.kind === "bot" ? mode.botId : "" }) }));

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  resetSettingsModeForTest();
  setSettingsMode("advanced");
  fixture.desktop = true;
  fixture.cloud = false;
  fixture.connections = [];
  fixture.chromeConnected = false;
  fixture.fluxBudget = null;
  fixture.state = { ...initialState, bots: [{ id: "fixture-nova", name: "Nova", modelSelection: { instanceId: "none", model: "none" } }] as never, appSettingsOpen: true };
  fixture.dispatch.mockImplementation((action) => { fixture.state = reducer(fixture.state, action); });
});
afterEach(() => { cleanup(); Reflect.deleteProperty(window, "muragebox"); vi.clearAllMocks(); localStorage.clear(); resetSettingsModeForTest(); });

const shell = () => h(LazyOverlay, { name: "settings", kind: "window", covers: "always", onDismiss: vi.fn(), onRetry: vi.fn() }, h(SettingsModal));
const railEntry = (id: string) => document.querySelector<HTMLButtonElement>(`[data-settings-section="${id}"]`);
const current = () => document.querySelector<HTMLElement>('[data-settings-section][aria-current="page"]')?.dataset.settingsSection;
// The store is a fixture (a reducer behind a mocked useStore), so what an opener dispatched shows once the window is drawn again.
const redraw = async () => {
  cleanup();
  const view = mount(shell());
  // Wait for the real lazy page module and its async children before inspecting the card.
  await act(async () => { await vi.dynamicImportSettled(); });
  await settle();
  return view;
};
async function open(section: string) {
  await act(async () => { fixture.dispatch({ type: "toggleAppSettings", open: true, section: section as never }); });
  return redraw();
}

it("keeps the About me editor in a named disclosure and opens it from its legacy link", async () => {
  setSettingsMode("simple");
  const view = await open("general");
  const editor = () => document.querySelector<HTMLElement>('#about-me-heading [aria-label="About me"]');
  const disclosure = () => document.querySelector<HTMLDetailsElement>("#about-me-heading details");
  expect(disclosure()?.open).toBe(false);

  await act(async () => { fixture.dispatch({ type: "toggleAppSettings", open: true, section: "general", anchor: "about-me-heading" }); });
  view.rerender(shell());
  await settle();
  expect(disclosure()?.open).toBe(true);
  expect(document.activeElement).toBe(disclosure()?.querySelector("#about-me-title"));
  await act(async () => { disclosure()?.querySelector("summary")?.click(); });
  expect(disclosure()?.open).toBe(false);
  await act(async () => { disclosure()?.querySelector("summary")?.click(); });
  expect(disclosure()?.open).toBe(true);
  expect(editor()).not.toBeNull();
});

it("shows the saved Murage limit beside its Flux action and leaves the account budget alone", async () => {
  fixture.fluxBudget = 60;
  fixture.state.config = { flux: { configured: true }, spend: { monthlyLimitUsd: 40, keyFingerprint: "fixture", headsUpLeft: null } } as never;
  await open("models");
  const flux = () => document.querySelector("[data-flux-card]");
  const action = () => [...flux()!.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Change the limit")!;
  expect(action()).toBeDefined();
  await act(async () => { action().click(); });
  expect(fixture.state).toMatchObject({ appSettingsSection: "usage", appSettingsAnchor: "spend-limit-heading" });
  await redraw();
  const input = document.querySelector<HTMLInputElement>("#monthly-limit")!;
  expect(input?.value).toBe("40");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "20");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const save = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Save limit")!;
  await act(async () => { save.click(); });
  expect(api).toHaveBeenCalledWith("/api/spend/limit", { method: "PUT", body: '{"monthlyLimitUsd":20}' });
  await open("models");
  const limit = action().closest("section") ?? action().parentElement!.parentElement!;
  expect(limit.textContent).toContain("$20");
  expect(limit.textContent).not.toContain("$60");
  expect(limit.textContent).toContain("Murage’s monthly limit");
  const account = flux()!.querySelector(`a[href="${FLUX_KEYS_PAGE}"]`)?.closest("section");
  expect(account?.textContent).toContain("Flux Router key budget");
  expect(account?.textContent).toContain("$60");
  expect(account?.textContent).not.toContain("Change the limit");
  expect(account?.textContent).toContain("Set in your Flux Router account");
});

it.each([null, 40])("only offers the Flux limit editor while disconnected if it can edit the saved limit %s", async monthlyLimitUsd => {
  fixture.state.config = { flux: { configured: false }, spend: { monthlyLimitUsd, keyFingerprint: null, headsUpLeft: null } } as never;
  await open("models");
  const title = [...document.querySelectorAll("span")].find(el => el.textContent === "A limit you set");
  expect(title).toBeDefined();
  const row = title?.closest(".lk-card")?.querySelectorAll<HTMLButtonElement>("button");
  const action = [...row ?? []].find(button => button.parentElement?.parentElement?.contains(title!));
  if (monthlyLimitUsd === null) {
    expect(action).toBeUndefined();
  } else {
    expect(action).toBeDefined();
    await act(async () => { action!.click(); });
    await redraw();
    expect(document.querySelector<HTMLInputElement>("#monthly-limit")?.value).toBe(String(monthlyLimitUsd));
  }
});

it("opens the real speaking speed control from Answers read aloud", async () => {
  fixture.fluxBudget = 60;
  await open("models");
  const title = [...document.querySelectorAll("span")].find(el => el.textContent === "Answers read aloud");
  const row = title?.closest(".lk-card")?.querySelectorAll("button");
  const action = [...row ?? []].find(button => button.parentElement?.parentElement?.contains(title!));
  expect(action).toBeDefined();
  await act(async () => { action!.click(); });
  await redraw();
  expect(current()).toBe("tools");
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "tools", anchor: "voice-settings-heading" });
  const radio = document.querySelector<HTMLButtonElement>("#voice-settings-heading [data-speaking-speed=faster]");
  expect(radio).not.toBeNull();
  await act(async () => { radio!.click(); });
  expect(radio?.getAttribute("aria-checked")).toBe("true");
});

it.each([["win32", "Ctrl F"], ["linux", "Ctrl F"], ["darwin", "⌘F"]])("bot settings displays the %s search shortcut", async (platform, label) => {
  Object.defineProperty(window, "muragebox", { configurable: true, value: { platform } });
  mount(h(BotSettingsCenter, { bot: fixture.state.bots[0], close: vi.fn(), section: "overview", children: null }));
  const search = document.querySelector<HTMLInputElement>('input[type="search"]')!;
  expect(search.parentElement?.querySelector("kbd")?.textContent).toBe(label);
  await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: platform !== "darwin", metaKey: platform === "darwin", cancelable: true })); });
  expect(document.activeElement).toBe(search);
});

it("discloses that local model servers can send requests to cloud services", async () => {
  await open("localModels");
  expect(current()).toBe("localModels");
  expect(document.querySelector("[data-settings-page-note]")?.textContent).toContain("Some servers send requests to cloud services.");
});

describe("W1 the rail is the approved pages, none of 1.0.23's controls lost", () => {
  // The first card each page draws (its anchor is the card's heading id): present only when the page mounted with its content.
  const FIRST_CARD: Partial<Record<SettingsPage, string>> = {
    calls: "calls-settings-title", tools: "image-settings-heading", messaging: "telegram-settings-title", rules: "house-rules-heading",
    browser: "browser-settings-heading", computer: "default-computer-heading", mcp: "mcp-servers-heading",
    companion: "companion-heading", remote: "remote-pairing-heading", repair: "health-heading",
    connections: "connections-heading", models: "flux-router-heading", subscriptions: "signin-heading", providers: "models-heading", engines: "engines-heading", localModels: "local-models-heading", whoPays: "who-pays-heading", general: "profile-heading", skills: "skill-recorder-heading",
  };
  // Written out, not read from the registry: the rail is the promise (id and the name the owner sees).
  const RAIL: ReadonlyArray<readonly [SettingsPage, string]> = [
    ["overview", "Overview"], ["models", "Flux Router"], ["subscriptions", "AI subscriptions"], ["usage", "Usage and cost"],
    ["whoPays", "Who pays"], ["providers", "API keys"], ["engines", "Engines"], ["localModels", "Local models"],
    ["bots", "Your bots"], ["rules", "Rules for every bot"], ["memory", "Memory"], ["connections", "Connected apps"],
    ["skills", "Skills"], ["browser", "Browser"], ["computer", "Computer"], ["tools", "Web, images and built-in tools"],
    ["mcp", "MCP servers"], ["companion", "Your phone"], ["remote", "Your other computers"], ["messaging", "Messaging apps"],
    ["calls", "Voice and calls"], ["general", "General"], ["backups", "Backups and storage"], ["about", "About and updates"],
    ["repair", "Health and repair"],
  ];
  it.each(RAIL)("%s has a rail entry named %s, and opening it mounts its page", async (id, name) => {
    mount(shell());
    await settle();
    const entry = railEntry(id);
    expect(entry, `rail entry for ${id}`).not.toBeNull();
    expect(entry!.textContent).toBe(name);
    expect(settingsPageLabel(id)).toBe(name);
    await act(async () => { entry!.click(); });
    expect(fixture.state.appSettingsSection).toBe(id);
    await redraw();
    expect(current()).toBe(id);
    const card = FIRST_CARD[id];
    if (card) await vi.waitFor(() => expect(document.getElementById(card), `${id} first card`).not.toBeNull(), { timeout: 3000 });
  });
  // One row per card the 1.0.23 shell renders (dev/1024 src/lib/settings-card-registry.ts, written out): [card id, 1.0.23 page, anchor].
  // Its v10 page is the 1.0.23 page, except Bot defaults (now "rules") and the messaging apps (now their own page).
  const CARDS_1023: ReadonlyArray<readonly [string, string, string]> = [
    ["general.mode", "general", "advanced-mode-heading"], ["general.profile", "general", "profile-heading"],
    ["general.appearance", "general", "appearance-heading"], ["general.sidebar-density", "general", "sidebar-density-heading"],
    ["general.language", "general", "language-heading"], ["general.time-zone", "general", "time-zone-heading"],
    ["general.send-key", "general", "send-key-heading"], ["general.notifications", "general", "notifications-heading"],
    ["general.startup", "general", "startup-heading"], ["general.about-me", "general", "about-me-heading"],
    ["general.bring-your-ai", "general", "bring-your-ai-heading"], ["calls.calls", "calls", "calls-settings-title"],
    ["connections.phone-calls", "calls", "phone-calls-heading"], ["botDefaults.tool-calls", "botDefaults", "tool-calls-heading"],
    ["botDefaults.project-autonomy", "botDefaults", "project-autonomy-heading"],
    ["botDefaults.channel-turns", "botDefaults", "room-turn-timeout"], ["botDefaults.room-routing", "botDefaults", "room-routing-label"],
    ["botDefaults.starter-profiles", "botDefaults", "starter-profiles-heading"],
    ["botDefaults.house-rules", "botDefaults", "house-rules-heading"], ["skills.recorder", "skills", "skill-recorder-heading"],
    ["skills.library", "skills", "skills-settings-title"], ["skills.scan-rules", "skills", "skill-scan-rules-heading"],
    ["memory.overview", "memory", "memory-heading"], ["memory.browser", "memory", "memory-browser-heading"],
    ["memory.how-it-learns", "memory", "memory-how-heading"], ["memory.bots", "memory", "memory-bots-heading"],
    ["memory.learned", "memory", "memory-learned-heading"], ["memory.people", "memory", "memory-people-heading"],
    ["memory.import", "memory", "memory-import-heading"], ["memory.mode", "memory", "memory-mode-heading"],
    ["memory.connection", "memory", "memory-connection-heading"], ["memory.audience", "memory", "memory-audience-heading"],
    ["memory.procedures", "memory", "memory-procedures-heading"], ["memory.reindex", "memory", "memory-reindex-heading"],
    ["memory.health", "memory", "memory-health-heading"], ["models.providers", "providers", "models-heading"],
    ["models.engines", "engines", "engines-heading"], ["models.paste-keys", "providers", "paste-any-keys"],
    ["models.existing-keys", "providers", "existing-keys-heading"], ["models.catalogs", "engines", "model-catalogs-heading"],
    ["models.local-servers", "localModels", "local-models-heading"], ["models.claude-accounts", "subscriptions", "claude-accounts-heading"],
    ["botDefaults.new-bot-effort", "whoPays", "new-bot-effort-heading"], ["models.command-lines", "engines", "engine-command-lines-heading"],
    ["webSearch.search", "webSearch", "search-settings-heading"], ["webSearch.images", "webSearch", "image-settings-heading"],
    ["webSearch.voice", "webSearch", "voice-settings-heading"], ["webSearch.provider-keys", "webSearch", "search-keys-heading"],
    ["webSearch.daily-check", "webSearch", "image-daily-check-heading"], ["webSearch.voice-key", "webSearch", "voice-key-heading"],
    ["connections.apps", "connections", "connections-heading"], ["connections.bot-email", "connections", "bot-email-heading"],
    ["connections.mcp", "mcp", "mcp-servers-heading"], ["connections.claude-code", "skills", "claude-code-import-heading"],
    ["mcp.manual", "mcp", "mcp-manual-heading"],
    ["channels.telegram", "connections", "telegram-settings-title"], ["channels.slack", "connections", "slack-settings-title"],
    ["channels.discord", "connections", "discord-settings-title"], ["channels.whatsapp", "connections", "whatsapp-settings-title"],
    ["channels.signal", "connections", "signal-settings-title"], ["channels.slack-setup", "connections", "slack-app-setup-heading"],
    ["channels.discord-setup", "connections", "discord-app-setup-heading"],
    ["channels.allow-lists", "connections", "whatsapp-allow-heading"],
    ["channels.whatsapp-groups", "connections", "whatsapp-groups-heading"], ["companion.browser", "browser", "browser-settings-heading"],
    ["companion.pairing", "companion", "companion-heading"], ["companion.script-access", "computer", "script-access-heading"],
    ["companion.vps", "computer", "vps-heading"], ["companion.computer", "computer", "computer-settings-heading"],
    ["backups.backups", "backups", "backups-heading"], ["backups.storage", "backups", "storage-heading"],
    ["usage.by-bot", "usage", "usage-heading"], ["usage.learning", "usage", "usage-learning-heading"],
    ["memory.limit", "usage", "memory-limit-heading"], ["usage.spend-limit", "usage", "spend-limit-heading"],
    ["usage.by-routine", "usage", "usage-by-routine-heading"], ["usage.account", "usage", "plan-usage-heading"],
    ["about.version", "about", "about-version-heading"], ["about.whats-new", "about", "whats-new-heading"],
    ["about.diagnostics", "about", "diagnostics-heading"], ["about.setup", "about", "setup-heading"],
    ["about.shortcuts", "about", "shortcuts-heading"], ["about.news", "about", "news-heading"],
    ["about.health", "repair", "health-heading"],
  ];
  // Cards whose body waits on a status answer: the row asserts their real component's mark (see `marked` above).
  const AFTER_NETWORK: Readonly<Record<string, string>> = {
    "connections.phone-calls": "PhoneCallsSettings", "botDefaults.project-autonomy": "ProjectAutonomySetting", "webSearch.voice-key": "OwnTranscriptionKeyCard",
    "backups.storage": "StorageSettings", "usage.spend-limit": "SpendLimitEditor",
  };
  const NEEDS_APP_BRIDGE = new Set(["about.version", "about.diagnostics"]);
  const v10PageOf = (id: string, page: string): SettingsPage => (id.startsWith("channels.") ? "messaging" : page === "botDefaults" ? "rules" : page === "webSearch" ? "tools" : page) as SettingsPage;
  it.each(CARDS_1023.filter(([id]) => signalSettingsEnabled || id !== "channels.signal"))("card %s (1.0.23 page %s) renders on its v10 page", async (id, page, anchor) => {
    if (id === "about.diagnostics") {
      Object.defineProperty(window, "muragebox", { configurable: true, value: { exportDiagnostics: async () => ({ path: "diagnostics.zip" }) } });
    }
    if (id === "webSearch.voice-key") {
      fixture.state = { ...fixture.state, config: { tts: { routes: { transcribe: null } } } as never };
      Object.defineProperty(window, "muragebox", { configurable: true, value: { transcription: { status: async () => ({ configured: true }) } } });
    }
    mount(shell());
    await settle();
    const target = v10PageOf(id, page);
    const entry = railEntry(target);
    expect(entry, `rail entry ${target} for ${id}`).not.toBeNull();
    await act(async () => { entry!.click(); });
    await redraw();
    await vi.waitFor(() => expect(document.getElementById(anchor), `${id} card ${anchor} on ${target}`).not.toBeNull(), { timeout: 10_000 });
    const mark = AFTER_NETWORK[id];
    if (mark) await vi.waitFor(() => expect(document.getElementById(anchor)!.querySelector(`[data-card-mounted="${mark}"]`), `${id} card ${anchor} mounts ${mark}`).not.toBeNull(), { timeout: 10_000 });
    else await vi.waitFor(() => expect(document.getElementById(anchor)!.childElementCount, `${id} card ${anchor} draws`).toBeGreaterThan(0), { timeout: 10_000 });
    // This window is this computer (desktop, not Cloud): no card may stand in as the on-your-computer stub, except the two whose
    // controls come from the desktop app's own bridge (about-rows.tsx:51 exportDiagnostics, :215 updater), absent in any browser window.
    if (!NEEDS_APP_BRIDGE.has(id)) expect(document.getElementById(anchor)!.querySelector('[data-settings-stub="other-surface"]'), `${id} is a stub on this computer`).toBeNull();
  }, 30_000);
  it("the rendered rail puts those pages in the approved order", async () => {
    mount(shell());
    await settle();
    expect([...document.querySelectorAll<HTMLElement>("[data-settings-section]")].map((el) => el.dataset.settingsSection)).toEqual(RAIL.map(([id]) => id));
  });
});

describe("W2 every old id lands on the page and card that hold its controls", () => {
  // Written out, not read from SECTION_ALIASES: the table is the promise (the first five rows changed in v10, the rest are controls).
  const PAGE_OF: Record<string, [SettingsPage, string | null]> = {
    botDefaults: ["rules", null],
    houseRules: ["rules", "house-rules-heading"], channels: ["messaging", "telegram-settings-title"],
    aboutMe: ["general", "about-me-heading"], images: ["tools", "image-settings-heading"], voice: ["tools", "voice-settings-heading"],
    webSearch: ["tools", "search-settings-heading"],
    experimental: ["skills", "skill-recorder-heading"], storage: ["backups", "storage-heading"],
  };
  it("names every alias the shell has, once", () => { expect(Object.keys(PAGE_OF).sort()).toEqual(Object.keys(SECTION_ALIASES).sort()); });
  it.each(Object.entries(PAGE_OF))("%s", async (alias, [page, anchor]) => {
    await open(alias);
    expect(current(), alias).toBe(page);
    // storage-heading is a card that draws only once its disk-space answer arrives, which this fixture has no network for
    if (anchor && alias !== "storage") {
      await vi.waitFor(() => expect(document.getElementById(anchor), `${alias} card ${anchor}`).not.toBeNull());
      await vi.waitFor(() => expect(document.getElementById(anchor)!.contains(document.activeElement), `${alias} focus on ${anchor}, focus is on ${document.activeElement?.tagName}#${document.activeElement?.id || ""} anchor-state=${String(fixture.state.appSettingsAnchor)}`).toBe(true), { timeout: 8000 }); // past ANCHOR_WAIT_MS (5 s): a loaded run still lands
    }
  }, 20_000);
  // Every 1.0.23 page id that keeps its name stays a page id (an old link or phone opens that page, not an alias or the default).
  const KEPT = ["general", "calls", "skills", "memory", "models", "tools", "connections", "computer", "companion", "backups", "usage", "about"] as const;
  it.each(KEPT)("the 1.0.23 page id %s opens that page", async (page) => {
    await open(page);
    expect(current(), page).toBe(page);
  });
  it.each([["providers", "models-heading"], ["engines", "engines-heading"]])("opens %s directly and from an old anchor", async (page, anchor) => {
    await open(page);
    expect(current()).toBe(page);
    await act(async () => fixture.dispatch({ type: "toggleAppSettings", open: true, section: "models", anchor }));
    await redraw();
    await vi.waitFor(() => expect(document.getElementById(anchor)?.contains(document.activeElement)).toBe(true));
    expect(fixture.state.appSettingsSection).toBe(page);
  });
  it.each([["botDefaults", "rules", null], ["houseRules", "rules", "house-rules-heading"], ["channels", "messaging", "telegram-settings-title"]] as const)("the changed row %s is %s", (alias, page, anchor) => {
    expect(SECTION_ALIASES[alias as keyof typeof SECTION_ALIASES]).toEqual({ section: page, anchor });
  });
});

describe("W3 the one search box finds a skill after the settings rows, and its row opens that skill's sheet", () => {
  it("shows a skill row, and clicking it opens the Skills page on that skill", async () => {
    mount(shell());
    await settle();
    const input = document.querySelector<HTMLInputElement>("#settings-search")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "weekly");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await vi.waitFor(() => expect(document.querySelector("[data-settings-result-skill]")).not.toBeNull(), { timeout: 3000 });
    const row = document.querySelector<HTMLElement>("[data-settings-result-skill]")!;
    expect(row.dataset.settingsResultSkill).toBe(SKILL.ref);
    const settingRows = [...document.querySelectorAll("[data-settings-result]")];
    for (const each of settingRows) expect(each.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await act(async () => { row.click(); });
    expect(fixture.state.appSettingsSection).toBe("skills");
    await vi.waitFor(() => expect(document.querySelector(`[data-skill-sheet="${SKILL.ref}"]`)).not.toBeNull(), { timeout: 3000 });
    expect(document.querySelector<HTMLElement>(`[data-skill-sheet="${SKILL.ref}"]`)!.dataset.skillSheetBot, "the bot the result names").toBe("fixture-nova");
  });
  it("on a phone (Skills is a desktop-only page) the box shows no skill row it could not open", async () => {
    fixture.desktop = false;
    mount(shell());
    await settle();
    const input = document.querySelector<HTMLInputElement>("#settings-search")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "weekly");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 800)); });
    expect(document.querySelector("[data-settings-result-skill]"), "phone skill row").toBeNull();
  });
});

describe("W5 a Cloud home window draws Messaging apps as their real cards, which save to the Cloud home (DESIGN-CHANTOKEN-1216)", () => {
  const APPS = ["telegram-settings-title", "slack-settings-title", "discord-settings-title", "whatsapp-settings-title"];
  it.each([["Cloud home", true], ["this computer", false]] as const)("%s", async (_where, cloud) => {
    fixture.cloud = cloud;
    await open("messaging");
    expect(current()).toBe("messaging");
    for (const anchor of APPS) {
      await vi.waitFor(() => expect(document.getElementById(anchor)).not.toBeNull());
      expect(document.querySelector(`[data-testid="settings-stub-${anchor}"]`), `${anchor} stub (cloud=${cloud})`).toBeNull();
    }
    expect(document.querySelector('input[data-setting-control="telegram-settings-title"]'), `live Telegram token box (cloud=${cloud})`).not.toBeNull();
  });
});

it("DAYFIX10 Overview opens the settings pages available in this window", async () => {
  await open("overview");
  const pages = [...document.querySelectorAll<HTMLButtonElement>('[data-settings-page="overview"] button')];
  const models = pages.find(button => button.textContent?.includes(settingsPageLabel("models")));
  expect(models).toBeTruthy();
  await act(async () => { models!.click(); });
  await redraw();
  expect(current()).toBe("models");
});

const apiKey = (id: string, label: string) => ({
  id, label, preset: "openai", configured: true, enabled: true, revision: "1",
  state: "catalog-ready", catalog: { connectionId: id, models: [] },
});

it("both Overview Open actions take a rejected key to its own replacement control", async () => {
  const key = { ...apiKey("work", "Work key"), keyRejected: true };
  fixture.connections = [apiKey("spare", "Spare key"), key];
  const bot = fixture.state.bots[0]!;
  fixture.state.bots = [{ ...bot, modelSelection: { ...bot.modelSelection, connectionId: key.id } }];
  setSettingsMode("simple");
  for (const index of [0, 1]) {
    await open("overview");
    const actions = () => document.querySelectorAll<HTMLButtonElement>('button[aria-label="Open Work key"]');
    await vi.waitFor(() => expect(actions()).toHaveLength(2));
    await act(async () => actions()[index]!.click());
    await redraw();
    expect(current()).toBe("providers");
    await vi.waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe("Replace Work key"));
    await act(async () => (document.activeElement as HTMLButtonElement).click());
    expect(document.activeElement).toMatchObject({ type: "password" });
    expect(document.querySelector('button[aria-label="Replace Spare key"]')).not.toBeNull();
  }
});

it("Simple API keys keeps the saved compatible key's existing-key field in view", async () => {
  fixture.connections = [{ ...apiKey("legacy-openai-compatible", "Saved model"), preset: "openrouter", legacy: true }];
  setSettingsMode("simple");
  await open("providers");
  await vi.waitFor(() => {
    const field = document.querySelector('#existing-keys-heading input[aria-label="Saved model key"]');
    expect(field).not.toBeNull();
    expect(field?.closest("[hidden]")).toBeNull();
  });
  expect(document.querySelector("#advanced-mode-heading")?.getAttribute("aria-checked")).toBe("false");
});

it("Simple Engines shows a failed model catalog and its refresh control", async () => {
  const row = apiKey("work", "Work key");
  fixture.connections = [{ ...row, state: "needs-attention", catalog: { ...row.catalog, error: { code: "offline", message: "Review connection" } } }];
  setSettingsMode("simple");
  await open("engines");
  await vi.waitFor(() => {
    const refresh = [...document.querySelectorAll<HTMLButtonElement>("#model-catalogs-heading button")].find(button => button.textContent === "Refresh connections");
    expect(refresh).toBeDefined();
    expect(refresh?.closest("[hidden]")).toBeNull();
    const failed = [...document.querySelectorAll<HTMLElement>('#model-catalogs-heading section[aria-label="Work key models"] p')].find(line => line.textContent === "Review connection");
    expect(failed, "the reason the list failed, under Refresh connections").toBeDefined();
    expect(failed?.closest("[hidden]")).toBeNull();
  });
  expect(document.querySelector("#advanced-mode-heading")?.getAttribute("aria-checked")).toBe("false");
});

it.each([false, true])("the Browser card reopens the store after Added (connected: %s)", async connected => {
  localStorage.setItem("murage.settings.chrome", "added");
  fixture.chromeConnected = connected;
  await open("browser");
  const storeButton = () => [...document.querySelectorAll<HTMLButtonElement>('#browser-extension-heading button')]
    .find(button => button.textContent === "Open Chrome Web Store");
  await vi.waitFor(() => expect(storeButton()).toBeDefined());
  expect(api).not.toHaveBeenCalledWith("/api/browser-extension/setup", expect.objectContaining({ method: "POST" }));
  await act(async () => storeButton()!.click());
  expect(api).toHaveBeenCalledWith("/api/browser-extension/setup", { method: "POST", body: JSON.stringify({ action: "open-store" }) });
  expect(localStorage.getItem("murage.settings.chrome")).toBe("added");
});

it("Health and repair takes the owner straight to the existing setup action", async () => {
  setSettingsMode("simple");
  await open("repair");
  const action = [...document.querySelectorAll<HTMLButtonElement>('[data-settings-page="repair"] button')]
    .find(button => button.textContent?.trim() === "Start");
  expect(action).toBeDefined();
  await act(async () => action!.click());
  await redraw();
  expect(current()).toBe("about");
  await vi.waitFor(() => expect(document.getElementById("setup-heading")?.contains(document.activeElement)).toBe(true));
});
