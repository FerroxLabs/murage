// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import "@/lib/settings-copy";
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "@/testing/dom-harness";
import { resetWaiting } from "@/lib/memory-review";
import { resetHeldEmailStatus } from "@/lib/bot-email";
import { SETTINGS_PAGE_SWITCH } from "@/lib/settings-new-pages";
import { LAST_BOT_SECTION_KEY } from "@/lib/last-bot-section";
import { initialState, type Bot, type InstanceInfo } from "@/state/store";
import { usageMonthKey } from "../../../shared/usage-month";
import { BotSettingsPane } from "../BotSettingsPane";
import { ArchiveOrDeleteRow } from "../bot-pages/BotArchiveRow";
import BotsRosterLive from "../BotsRosterLive";
import { SettingsAskLine } from "../SettingsAskLine";
import { SettingsModal } from "../SettingsModal";
import { LazyOverlay } from "../LazyOverlay";
import { HealthPageBody } from "../health/HealthPageBody";
import { DesktopCapabilitiesProvider } from "../DesktopCapabilities";
import { initialDesktopCapabilities } from "@/lib/desktop";
import { OverviewHome } from "./OverviewHome";
import { SETTINGS_V10_PAGE_LOADERS } from "./page-registry";

const fixture = vi.hoisted(() => ({ state: {} as typeof initialState, sent: vi.fn(), requests: [] as string[], writes: [] as Array<{ path: string; body: unknown }>, answers: {} as Record<string, unknown>,
  own: {} as Record<string, unknown[]>, changed: new Set<string>(), unread: false, follow: vi.fn(), desktop: true, flush: vi.fn(async () => {}) }));
vi.mock("@/state/store", async (load) => ({
  ...await load<typeof import("@/state/store")>(),
  useStore: () => ({ state: fixture.state, dispatch: fixture.sent, flushBotPatches: fixture.flush }),
  useStoreIfAny: () => ({ state: fixture.state, dispatch: fixture.sent }),
  useStoreActions: () => ({ dispatch: fixture.sent, flushBotPatches: vi.fn(async () => true) }),
  api: async (path: string, init?: RequestInit) => {
    fixture.requests.push(path);
    if (path.endsWith("/threads/follow-model")) return fixture.follow(JSON.parse(String(init?.body)));
    if (init?.method === "PATCH") fixture.writes.push({ path, body: JSON.parse(String(init.body)) });
    if (fixture.answers[path] instanceof Error) throw fixture.answers[path];
    if (path in fixture.answers) return fixture.answers[path];
    if (path === "/api/settings/payer/choices") {
      if (!init?.body && fixture.unread) throw new Error("not read");
      if (!init?.body) return { bots: fixture.state.bots.map(bot => ({ id: bot.id, confirmed: !fixture.changed.has(bot.id), chats: fixture.own[bot.id] ?? [] })) };
      const body = JSON.parse(String(init.body)) as { selections: Array<{ instanceId: string }> };
      const paid = { fuigoAgent: "flux", utility: "key" } as Record<string, string>;
      return { choices: body.selections.map(({ instanceId }) => ({
        payer: paid[instanceId] ?? "subscription", confirmation: "confirmed-" + instanceId, chats: fixture.own.moss,
      })) };
    }
    throw Object.assign(new Error("Fixture route unavailable"), { status: 404 });
  },
}));
vi.mock("@/lib/use-surface", () => ({
  useDesktopSurface: () => fixture.desktop,
  useSurfaceState: () => ({ desktop: fixture.desktop, confirmed: true }),
}));

const engine = (id: string, name: string, authenticated: boolean) => ({
  instanceId: id, driverKind: id, displayName: name, enabled: true, cli: id,
  snapshot: { state: "available", authenticated, billing: "subscription" },
  models: { default: "chat", options: [{ id: "chat", label: "Chat" }] },
} as InstanceInfo);
const grok = engine("grokAgent", "Grok", false);
const claude = engine("claudeAgent", "Claude", true);
const bot = (name: string, instance: InstanceInfo, chief = false) => ({
  id: name.toLowerCase(), name, title: "", description: "", notifications: false, unread: false,
  threadId: name.toLowerCase() + "-chat", color: "blue", tasks: [], messages: [],
  modelSelection: { instanceId: instance.instanceId, model: "chat" },
  ...(chief ? { chiefOfStaff: true, chiefScope: "workspace" } : {}),
} as Bot);
const moss = bot("Moss", grok, true);
const fern = bot("Fern", claude);

vi.mock("@/lib/surface", async (load) => ({
  ...await load<typeof import("@/lib/surface")>(),
  knownComputer: () => true,
}));
vi.mock("../ReconnectAppsBanner", async (load) => ({
  ...await load<typeof import("../ReconnectAppsBanner")>(),
  useReconnectLine: () => ({ apps: [{ slug: "calendar", label: "Calendar", accounts: [] }], away: false, read: true }),
}));

let restore: () => void;
const scrollTo = HTMLElement.prototype.scrollTo;
const scrollIntoView = HTMLElement.prototype.scrollIntoView;
beforeAll(() => {
  restore = installDOMHarness();
  HTMLElement.prototype.scrollTo = vi.fn();
  HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterAll(() => {
  restore();
  HTMLElement.prototype.scrollTo = scrollTo;
  HTMLElement.prototype.scrollIntoView = scrollIntoView;
});
beforeEach(() => {
  localStorage.setItem(SETTINGS_PAGE_SWITCH, "on");
  fixture.state = { ...initialState, hydrated: true, instances: [grok, claude], bots: [moss, fern] };
  fixture.requests = [];
  fixture.writes = [];
  fixture.own = {};
  fixture.changed = new Set();
  fixture.unread = false;
  fixture.desktop = true;
  fixture.flush.mockImplementation(async () => {});
  fixture.answers = {
    "/api/provider-connections": { connections: [] },
    "/api/flux-connection": { configured: false, revision: "1", conflict: false, choices: [] },
    "/api/local-models": { servers: [] },
  };
});
afterEach(() => { cleanup(); localStorage.clear(); resetHeldEmailStatus(); resetWaiting(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

it("shows the same sign-in problem in a bot's settings and Your bots", async () => {
  fixture.state.botSettingsIntent = { section: "overview" };
  const view = mount(h("div", null, h(BotSettingsPane, { bot: moss, onClose: vi.fn() }), h(BotsRosterLive)));
  await settle();
  const header = view.container.querySelector("[data-bot-settings-pane]");
  expect(header?.textContent).toContain("Can't answer: Grok needs you to sign in");
  expect(Array.from(header?.querySelectorAll("button") ?? []).some(button => button.textContent?.trim() === "Sign in to Grok")).toBe(true);
  expect(view.container.querySelector('[data-bot-row="moss"]')?.textContent).toContain("Can't answer: Grok needs you to sign in");
  expect(view.container.querySelector('[data-bot-row="fern"]')?.textContent).not.toContain("Can't answer");
});

it("shows the bot, its current work and a known model and folder alongside its repair", async () => {
  fixture.state.botSettingsIntent = { section: "model" };
  const profile = { ...moss, title: "Night watch", cwd: "/work/Books", busy: true, avatarCrop: "circle" as const };
  const view = mount(h(BotSettingsPane, { bot: profile, onClose: vi.fn() }));
  await settle();
  const repair = findButton(view.container, "Sign in to Grok");
  expect(repair).toBeDefined();
  const header = repair?.closest("header");
  expect(header?.textContent ?? "").toContain("Night watch");
  expect(header?.querySelector('[data-avatar-shape="circle"]')).not.toBeNull();
  expect(view.container.querySelector('[data-bot-header-chip="engine"]')?.textContent).toMatch(/Model\s*Chat/);
  expect(view.container.querySelector('[data-bot-header-chip="folder"]')?.textContent).toMatch(/Folder\s*\/work\/Books/);
  await press(findButton(header!, "Personalise")!);
  expect(view.container.querySelector('section[data-settings-section="identity"]:not([hidden])')).not.toBeNull();
});

it("reports real activity for a busy bot and shows empty values without inventing counts", async () => {
  fixture.state.botSettingsIntent = { section: "overview" };
  fixture.state.config = { ...fixture.state.config, composio: { configured: false } } as typeof initialState.config;
  const pane = (bot: Bot) => h(BotSettingsPane, { bot, onClose: vi.fn() });
  const view = mount(pane({ ...fern, busy: true, composio: false }));
  await settle();
  const header = findButton(view.container, "Personalise")?.closest("header");
  const apps = () => view.container.querySelector('[data-bot-header-chip="apps"]')?.textContent;
  expect(header?.textContent ?? "").toContain("Working");
  expect(apps()).toMatch(/^Apps\s*None$/);
  expect(view.container.querySelector('[data-bot-header-chip="folder"]')?.textContent).toMatch(/^Folder\s*None$/);
  view.rerender(pane({ ...fern, busy: true }));
  await settle();
  expect(apps()).toBe("Apps");
});

it("counts each connected app once and only when this bot can reach it", async () => {
  const instance = { ...claude, capabilities: { ...claude.capabilities, composioMcp: true } };
  fixture.state.instances = [instance];
  fixture.state.config = { ...fixture.state.config, composio: { configured: true } } as typeof initialState.config;
  fixture.state.botSettingsIntent = { section: "overview" };
  fixture.answers["/api/bots/fern/access"] = {
    enabled: true, connectedAppCount: 1,
    accounts: [{ toolkit: "calendar", accountId: "a" }, { toolkit: "calendar", accountId: "b" }, { toolkit: "notes", accountId: "c" }],
    policy: { mode: "restricted", grants: [{ toolkit: "calendar", accountId: "a", tools: ["read"] }, { toolkit: "calendar", accountId: "b", tools: ["read"] }] },
  };
  const pane = (bot: Bot) => h(BotSettingsPane, { bot, onClose: vi.fn() });
  const view = mount(pane(fern));
  await settle();
  const chip = () => view.container.querySelector('[data-bot-header-chip="apps"]')?.textContent;
  expect(chip()).toMatch(/Apps\s*1 connected/);
  view.rerender(pane({ ...fern, composio: false }));
  await settle();
  expect(chip()).toMatch(/^Apps\s*None$/);
});

it("counts the apps again once a new title is saved, because the server drops a limited bot's grants with its role", async () => {
  const instance = { ...claude, capabilities: { ...claude.capabilities, composioMcp: true } };
  fixture.state.instances = [instance];
  fixture.state.config = { ...fixture.state.config, composio: { configured: true } } as typeof initialState.config;
  fixture.state.botSettingsIntent = { section: "overview" };
  const access = (connectedAppCount: number) => ({ enabled: true, connectedAppCount, accounts: [], policy: { mode: "restricted", grants: [] } });
  fixture.answers["/api/bots/fern/access"] = access(1);
  let saved!: () => void;
  fixture.flush.mockImplementation(() => new Promise<void>(resolve => { saved = resolve; }));
  const pane = (bot: Bot) => h(BotSettingsPane, { bot, onClose: vi.fn() });
  const view = mount(pane(fern));
  await settle();
  const chip = () => view.container.querySelector('[data-bot-header-chip="apps"]')?.textContent;
  const reads = () => fixture.requests.filter(path => path === "/api/bots/fern/access").length;
  expect(chip()).toMatch(/Apps\s*1 connected/);
  const before = reads();
  for (const title of ["N", "Ni", "Night watch"]) view.rerender(pane({ ...fern, title }));
  await vi.waitFor(() => expect(fixture.flush).toHaveBeenCalledTimes(1), { timeout: 3000 });
  expect(fixture.flush).toHaveBeenCalledWith("fern");
  // The title is still on its way: an answer now would be the old one.
  expect(reads()).toBe(before);
  fixture.answers["/api/bots/fern/access"] = access(0);
  await act(async () => saved());
  await settle();
  expect(chip()).toMatch(/^Apps\s*None$/);
  expect(reads()).toBe(before + 1);
});

it.each([true, false])("offers the default for files only where that page exists (computer: %s)", async desktop => {
  fixture.desktop = desktop;
  fixture.state.botSettingsIntent = { section: "overview" };
  const view = mount(h(BotSettingsPane, { bot: fern, onClose: vi.fn() }));
  await settle();
  const files = view.container.querySelector("#bot-setting-file-display");
  expect(files).not.toBeNull();
  expect(Boolean(findButton(files as HTMLElement, "Open the default"))).toBe(desktop);
});

const fillSearch = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

it("opens Voice from Change while a Settings search is active", async () => {
  fixture.state.botSettingsIntent = { section: "identity" };
  const props = { bot: fern, onClose: vi.fn() };
  const view = mount(h(BotSettingsPane, props));
  await settle();
  const search = view.container.querySelector<HTMLInputElement>('#bot-settings-search')!;
  await fillSearch(search, "instructions");
  expect(search.value).toBe("instructions");
  const identity = view.container.querySelector('section[data-settings-section="identity"]:not([hidden])')!;
  const change = findButton(identity, "Change")!;
  expect(change).toBeInstanceOf(HTMLButtonElement);
  await press(change);
  expect(fixture.sent).toHaveBeenCalledWith({ type: "toggleSettings", open: true, botId: fern.id, intent: { section: "voice" } });
  fixture.state.botSettingsIntent = { section: "voice" };
  view.rerender(h(BotSettingsPane, props));
  await settle();
  expect(search.value).toBe("");
  expect(view.container.querySelector('section[data-settings-section="voice"]:not([hidden])')).not.toBeNull();
});

it("uses the relay's connected-app count even when the saved grant still allows Send", async () => {
  const instance = { ...claude, capabilities: { ...claude.capabilities, composioMcp: true } };
  fixture.state.instances = [instance];
  fixture.state.config = { ...fixture.state.config, composio: { configured: true } } as typeof initialState.config;
  fixture.state.botSettingsIntent = { section: "overview" };
  fixture.answers["/api/bots/fern/access"] = {
    enabled: true, connectedAppCount: 0,
    accounts: [{ toolkit: "gmail", accountId: "mail" }],
    policy: { mode: "restricted", allowWrites: false, grants: [{ toolkit: "gmail", accountId: "mail", tools: ["GMAIL_SEND_EMAIL"] }] },
  };
  const view = mount(h(BotSettingsPane, { bot: fern, onClose: vi.fn() }));
  await settle();
  expect(view.container.querySelector('[data-bot-header-chip="apps"]')?.textContent).toMatch(/^Apps\s*None$/);
});

it("filters the framed bot's page list without moving the open page", async () => {
  fixture.state.botSettingsIntent = { section: "overview" };
  const view = mount(h(LazyOverlay, { name: "bot settings", kind: "page", covers: "always", onDismiss: vi.fn(), onRetry: vi.fn() },
    h(BotSettingsPane, { bot: fern, onClose: vi.fn() })));
  await settle();
  const search = view.container.querySelector<HTMLInputElement>('nav input[type="search"]');
  expect(search).not.toBeNull();
  await fillSearch(search!, "memory");
  expect(Array.from(view.container.querySelectorAll('nav button[data-settings-section]'), button => button.getAttribute("data-settings-section"))).toEqual(["memory"]);
  expect(view.container.querySelector('section[data-settings-section="overview"]:not([hidden])')).not.toBeNull();
  expect(view.container.querySelector('nav select option[value="permissions"]')).not.toBeNull();
  await act(async () => { search!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  expect(search?.value).toBe("");
  await fillSearch(search!, "memory");
  await press(view.container.querySelector<HTMLButtonElement>('nav button[data-settings-section="memory"]')!);
  expect(view.container.querySelector('section[data-settings-section="memory"]:not([hidden])')).not.toBeNull();
});

it("opens instructions and shows facts and team faces on Overview", async () => {
  fixture.state.botSettingsIntent = { section: "overview" };
  const described = { ...fern, section: "Front office", description: "Read today's mail and flag urgent requests.\nHand the rest to your team." };
  const teammate = { ...moss, section: "Front office" };
  fixture.state.bots = [described, teammate];
  fixture.answers["/api/bots/fern/learning/counts"] = { counts: { lessons: 4, memories: 2 } };
  described.usageMonths = { [usageMonthKey(Date.now())]: { replies: 12, input: 20, output: 30, since: Date.now() } };
  fixture.state.routines = [{ id: "digest", botId: fern.id, enabled: true }] as typeof fixture.state.routines;
  const view = mount(h(BotSettingsPane, { bot: described, onClose: vi.fn() }));
  await settle();
  expect(view.container.textContent).toContain("Read today's mail and flag urgent requests.");
  expect(view.container.textContent).toContain("6 things");
  expect(view.container.textContent).toContain("1 enabled");
  expect(view.container.textContent).toContain("12 replies");
  expect(view.container.textContent).toContain("Usually runs on: Claude");
  expect(view.container.querySelectorAll('[role="radiogroup"] input[type="radio"]')).toHaveLength(4);
  expect(view.container.querySelector('button[aria-label="Moss"]')).not.toBeNull();
  await press(findButton(view.container, "Edit the instructions")!);
  expect(fixture.sent).toHaveBeenLastCalledWith({
    type: "toggleSettings", open: true, botId: fern.id, intent: { section: "identity", anchor: "bot-setting-instructions" },
  });
});

it("finds bots by team, keeps selection, and opens settings from the row", async () => {
  fixture.state.bots = [{ ...moss, section: "Front office" }, { ...fern, section: "Research" }];
  const view = mount(h(BotsRosterLive));
  await settle();
  const search = view.container.querySelector<HTMLInputElement>('input[type="search"]');
  expect(search).not.toBeNull();
  const checkbox = view.container.querySelector<HTMLInputElement>('[data-bot-row="fern"] input[type="checkbox"]')!;
  await act(async () => { checkbox.click(); });
  await fillSearch(search!, "front office");
  expect(view.container.querySelector('[data-bot-row="fern"]')).toBeNull();
  expect(view.container.textContent).toContain("Front office · 1");
  await press(view.container.querySelector<HTMLButtonElement>('[data-bot-row="moss"] button')!);
  expect(fixture.sent).toHaveBeenLastCalledWith({ type: "toggleSettings", open: true, botId: moss.id, intent: { section: "overview" } });
  await fillSearch(search!, "");
  expect(view.container.querySelector<HTMLInputElement>('[data-bot-row="fern"] input[type="checkbox"]')?.checked).toBe(true);
});

it("summarises effective Ask First levels across the active roster even while searching", async () => {
  const chief = { ...moss, autoApprove: true, fullAccess: true, noLimits: true };
  const explicitAsk = { ...fern, permissionExplicit: true, section: "Research" };
  const makeBot = (i: number) => ({
    ...bot(`Aster ${i}`, claude), permissionExplicit: i <= 24, section: "Field office",
  });
  fixture.state.bots = [chief, explicitAsk, ...Array.from({ length: 38 }, (_, i) => makeBot(i + 1)),
    { ...bot("Archived", claude), hidden: true, permissionExplicit: true }];
  const view = mount(h(BotsRosterLive));
  await settle();
  const summary = "25 of your 40 bots ask first. Each bot's level is under its name.";
  expect(view.container.textContent).toContain(summary);
  expect(view.container.querySelector('[data-bot-row="fern"]')?.textContent).toContain("Ask first");
  expect(view.container.querySelectorAll("[data-bot-row]")).toHaveLength(41);
  await fillSearch(view.container.querySelector<HTMLInputElement>('input[type="search"]')!, "Research");
  expect(view.container.querySelectorAll("[data-bot-row]")).toHaveLength(1);
  expect(view.container.textContent).toContain(summary);
  fixture.state.bots = [chief, { ...explicitAsk, permissionExplicit: false }];
  view.rerender(h(BotsRosterLive));
  expect(view.container.textContent).not.toContain("0 of");
  expect(view.container.textContent).not.toContain("ask first.");
});

it("displays only known roster, review and repair counts in the Murage list", async () => {
  fixture.state.appSettingsOpen = true;
  fixture.state.appSettingsSection = "overview";
  fixture.answers["/api/memory/action"] = { subjects: [], total: 3, later: 0 };
  const view = mount(settings(true));
  await settle();
  const item = (id: string) => view.container.querySelector(`nav [data-settings-section="${id}"]`)?.textContent ?? "";
  expect(item("bots")).toMatch(/Your bots\s*2/);
  expect(item("memory")).toContain("3 to review");
  expect(item("connections")).toContain("1 needs you");
  expect(item("computer")).not.toMatch(/\d/);
});

it("Ask names and opens the answering bot when the chief is signed out", async () => {
  const view = mount(h(SettingsAskLine));
  await settle();
  const ask = view.container.querySelector("button");
  expect(ask?.textContent).toContain("Ask Fern");
  await act(async () => { ask!.click(); });
  expect(fixture.sent).toHaveBeenLastCalledWith({ type: "select", id: fern.id });
});

it("puts one chat link and the save note in the footer of every bot page", async () => {
  fixture.state.bots = [{ ...moss, modelSelection: fern.modelSelection }, fern];
  const view = mount(h(BotSettingsPane, { bot: fern, onClose: vi.fn() }));
  await settle();
  const menu = view.container.querySelector<HTMLSelectElement>("nav select")!;
  for (const section of [...menu.options].map(option => option.value)) {
    await act(async () => { menu.value = section; menu.dispatchEvent(new Event("change", { bubbles: true })); });
    const lines = [...view.container.querySelectorAll("[data-settings-ask-line]")].filter(line => !line.closest("[hidden]"));
    expect(lines, section).toHaveLength(1);
    const link = lines[0].querySelector("a[href]");
    expect(link?.textContent, section).toBe("Ask Fern");
    expect(lines[0].closest("footer")?.textContent, section).toContain("Most changes save immediately.");
    expect(view.container.textContent?.match(/Most changes save immediately\./g), section).toHaveLength(1);
  }
  const link = view.container.querySelector<HTMLAnchorElement>("[data-settings-ask-line] a")!;
  await act(async () => link.click());
  expect(fixture.sent).toHaveBeenLastCalledWith({ type: "select", id: fern.id });
});

it("starts the menu at Overview and leaves the remembered page selected", async () => {
  localStorage.setItem(LAST_BOT_SECTION_KEY, "model");
  mount(h(LazyOverlay, { name: "bot settings", kind: "page", covers: "always", onDismiss: vi.fn(), onRetry: vi.fn() },
    h(BotSettingsPane, { bot: moss, onClose: vi.fn() })));
  await settle();
  const select = document.querySelector("nav select") as HTMLSelectElement;
  expect(select).not.toBeNull();
  expect(Array.from(select.options).slice(0, 7).map(option => option.value)).toEqual(["overview", "identity", "voice", "shapes", "model", "permissions", "access"]);
  expect(select.value).toBe("model");
});

it("shows Coming soon on the Email deep link without opening a mailbox", async () => {
  fixture.state.botSettingsIntent = { section: "email" };
  const view = mount(h(BotSettingsPane, { bot: moss, onClose: vi.fn() }));
  await settle();
  const email = view.container.querySelector('section[data-settings-section="email"]');
  expect(email?.textContent).toContain("Coming soon");
  expect(fixture.requests).not.toContain("/api/email/bots/moss");
});

const findButton = (root: ParentNode, title: string) => Array.from(root.querySelectorAll("button")).find(button => button.textContent?.trim() === title);
const press = async (button: HTMLButtonElement) => act(async () => { button.click(); });
const frameProps: NonNullable<Parameters<typeof SettingsModal>[0]> = {
  frame: { back: { label: { key: "workspacePane.backToChat" }, name: { key: "workspacePane.backToChat" } }, originBotId: fern.id, onReturn: vi.fn() },
};
const settings = (frame = false) => h(LazyOverlay, { name: "settings", kind: frame ? "page" : "window", covers: "always", onDismiss: vi.fn(), onRetry: vi.fn() },
  h<NonNullable<Parameters<typeof SettingsModal>[0]>>(SettingsModal, frame ? frameProps : {}));

it("reports the same Settings problems in Overview, the menu and Health", async () => {
  fixture.state.appSettingsOpen = true;
  fixture.state.appSettingsSection = "overview";
  const view = mount(h("div", null, settings(), h(OverviewHome, { mode: "advanced", cloud: false }), h(HealthPageBody, { onLeave: vi.fn(), onOpenNeedsYou: vi.fn() }),
    h(BotSettingsPane, { bot: moss, onClose: vi.fn() })));
  await settle();
  expect(view.container.querySelector("[data-settings-home]")?.textContent).toContain("Needs you · 2");
  const rail = document.querySelector("nav [data-settings-section=connections]");
  expect(rail?.querySelector("[data-settings-problem-count]")?.getAttribute("aria-label")).toBe("Needs you · 1");
  const health = view.container.querySelector('main[aria-labelledby="health-page-title"]');
  expect(health?.textContent).toContain("Needs you · 2");
  expect(health?.textContent).toContain("Calendar");
  expect(view.container.querySelector("[data-bot-answer-problem]")?.textContent).toContain("Needs you · 2");
});

it("includes a waiting skill in Overview and opens its existing library", async () => {
  fixture.answers["/api/skills?limit=1"] = { yours: [
    { kind: "collection", verdict: "review", usedBy: [] },
    { kind: "collection", verdict: "review", usedBy: [{ botId: fern.id, enabled: true }] },
    { kind: "collection", verdict: "clean", usedBy: [] },
  ] };
  const view = mount(h(OverviewHome, { mode: "advanced", cloud: false }));
  await settle();
  expect(view.container.textContent).toContain("1 skill waits for your review");
  const repair = Array.from(view.container.querySelectorAll("button")).find(button =>
    button.closest(".bg-warning-soft")?.textContent?.includes("1 skill waits for your review"));
  expect(repair).toBeDefined();
  await press(repair!);
  expect(fixture.sent).toHaveBeenLastCalledWith({
    type: "toggleAppSettings", open: true, section: "skills", anchor: "skills-settings-title",
  });
});

it("offers the existing Mac repair only after the computer reports missing permission", async () => {
  vi.stubGlobal("muragebox", { platform: "darwin", getCapabilities: async () => {
    const capabilities = initialDesktopCapabilities();
    return { ...capabilities, localComputer: { ...capabilities.localComputer, reasonCode: "permissions-required" } };
  } });
  const view = mount(h(DesktopCapabilitiesProvider, null, h(OverviewHome, { mode: "advanced", cloud: false })));
  await settle();
  const repair = view.container.querySelector<HTMLButtonElement>('button[aria-label="Open Computer"]');
  expect(repair).not.toBeNull();
  expect(view.container.textContent).toContain("Allow Murage to use this Mac");
  await press(repair!);
  expect(fixture.sent).toHaveBeenLastCalledWith({ type: "toggleComputer", open: true });
});

function limitedPlan() {
  const reading = Date.now();
  const paid = { ...engine("utility", "Metered", true), snapshot: { state: "available", authenticated: true, billing: "metered" } } as InstanceInfo;
  const codex = engine("codex", "Codex", true);
  const flux = { ...engine("fuigoAgent", "Fuigo", true), models: { default: "flux::chat", options: [{ id: "flux::chat", label: "Flux chat" }] } } as InstanceInfo;
  fixture.state.instances = [grok, claude, codex, flux, paid];
  fixture.state.botSettingsIntent = { section: "overview" };
  fixture.state.bots = [bot("Moss", grok, true)];
  fixture.answers["/api/flux-connection"] = { configured: true, revision: "1", conflict: false, choices: [] };
  fixture.answers["/api/plan-usage"] = { serverNow: reading, accounts: [
    { engine: "Grok", instanceId: grok.instanceId, windows: [{ usedPercent: 100, limitReached: true, resetsAt: reading + 60_000 }] },
    { engine: "Claude", instanceId: claude.instanceId, windows: [{ usedPercent: 70, limitReached: false, resetsAt: reading + 60_000 }] },
    { engine: "Codex", instanceId: codex.instanceId, windows: [{ usedPercent: 20, limitReached: false, resetsAt: reading + 60_000 }] },
  ].map(row => ({ ...row, bot: null, status: "current", checkedAt: reading, freshUntil: reading + 60_000 })) };
  fixture.state.instances = [{ ...grok, snapshot: { ...grok.snapshot, authenticated: true } }, ...fixture.state.instances.slice(1)];
}

it("offers the plan with more room before Flux and a key, and changes a bot only on confirmation", async () => {
  limitedPlan();
  const view = mount(h(BotSettingsPane, { bot: moss, onClose: vi.fn() }));
  await settle();
  const relief = findButton(view.container, "Let another account answer");
  expect(relief).toBeDefined();
  await press(relief!);
  const dialog = document.querySelector("dialog")!;
  const options = Array.from(dialog.querySelectorAll<HTMLInputElement>("input[type=radio]"));
  expect(options.map(option => option.labels?.[0]?.textContent?.split(" · ")[0]?.trim())).toEqual(["ChatGPT", "Claude", "Flux Router", "Metered"]);
  expect(options.filter(option => option.checked).map(option => option.value)).toEqual([options[0]!.value]);
  expect(fixture.sent.mock.calls.some(([action]) => action.type === "setModel")).toBe(false);
  await press(findButton(dialog, "Use this account")!);
  expect(fixture.sent).toHaveBeenCalledWith(expect.objectContaining({ type: "setModel", botId: moss.id, selection: expect.objectContaining({ instanceId: "codex" }) }));
});

it("shows a new-bot payer in Who pays and saves it only after confirmation", async () => {
  limitedPlan();
  fixture.state.appSettingsOpen = true;
  fixture.state.appSettingsSection = "whoPays" as typeof fixture.state.appSettingsSection;
  fixture.answers["/api/config"] = {};
  mount(settings());
  await vi.waitFor(() => expect(findButton(document, "A new bot is paid by")).toBeDefined());
  await press(findButton(document, "A new bot is paid by")!);
  const dialog = document.querySelector("dialog")!;
  expect(dialog.querySelector<HTMLInputElement>("input:checked")?.labels?.[0]?.textContent).toContain("ChatGPT");
  expect(fixture.writes).toEqual([]);
  await press(findButton(dialog, "Use this account")!);
  expect(fixture.writes).toEqual([{ path: "/api/config", body: { newBotModel: { instanceId: "codex", model: "chat" }, payerConfirmation: "confirmed-codex" } }]);
});

it("offers no preselected payer when the only alternative charges a key", async () => {
  limitedPlan();
  fixture.state.instances = fixture.state.instances.filter(engine => engine.instanceId === grok.instanceId || engine.instanceId === "utility");
  fixture.answers["/api/flux-connection"] = { configured: false, revision: "1", conflict: false, choices: [] };
  const view = mount(h(BotSettingsPane, { bot: moss, onClose: vi.fn() }));
  await settle();
  const relief = findButton(view.container, "Let another account answer");
  expect(relief).toBeDefined();
  await press(relief!);
  const dialog = document.querySelector("dialog")!;
  expect(dialog.querySelectorAll("input[type=radio]")).toHaveLength(1);
  expect(dialog.querySelector("input:checked")).toBeNull();
  expect(findButton(dialog, "Use this account")?.disabled).toBe(true);
  await press(findButton(dialog, "Cancel")!);
  expect(fixture.sent.mock.calls.some(([action]) => action.type === "setModel")).toBe(false);
});

it("retains the available bot address and own mailbox controls", async () => {
  fixture.state.botSettingsIntent = { section: "email" };
  fixture.answers["/api/email/status"] = { enabled: true, accountState: "active", limits: {}, removing: [], rows: [], termsVersion: null, ownerSignedIn: true };
  fixture.answers["/api/email/bots/moss"] = { state: "none", botId: "moss", activity: [], trusted: [], blocked: [] };
  fixture.answers["/api/email/bots/moss/mailbox"] = { mailbox: null };
  const view = mount(h(BotSettingsPane, { bot: moss, onClose: vi.fn() }));
  await settle();
  expect(fixture.requests).toContain("/api/email/bots/moss");
  expect(view.container.querySelector('[data-testid="bot-mailbox"]')).not.toBeNull();
  expect(view.container.querySelector('section[data-settings-section="email"]')?.textContent).not.toContain("Coming soon");
});

it("keeps the existing repair for an Email account that needs to sign in again", async () => {
  fixture.state.botSettingsIntent = { section: "email" };
  const refused = Object.assign(new Error("Fixture sign-in required"), { status: 404, body: { fluxSignIn: "Sign in again for bot email." } });
  fixture.answers["/api/email/status"] = refused;
  fixture.answers["/api/email/status?refresh=1"] = refused;
  const view = mount(h(BotSettingsPane, { bot: moss, onClose: vi.fn() }));
  await settle();
  const repair = view.container.querySelector<HTMLButtonElement>('[data-testid="bot-email-section-stub"] button');
  expect(repair).not.toBeNull();
  await press(repair!);
  expect(fixture.sent).toHaveBeenLastCalledWith({ type: "toggleAppSettings", open: true, section: "models" });
});


it("R5b B18 opens Overview from Murage and preserves the page between bots", async () => {
  fixture.state.appSettingsOpen = true;
  fixture.state.appSettingsSection = "skills";
  const app = mount(settings(true));
  await settle();
  await press(document.querySelector<HTMLButtonElement>("[data-settings-bot-cell]")!);
  await press(document.querySelector<HTMLButtonElement>('[data-chooser-bot="moss"]')!);
  expect(fixture.sent).toHaveBeenLastCalledWith({ type: "toggleSettings", open: true, botId: moss.id, intent: { section: "overview" } });
  app.unmount();
  fixture.state.botSettingsIntent = { section: "skills" };
  mount(h(LazyOverlay, { name: "bot settings", kind: "page", covers: "always", onDismiss: vi.fn(), onRetry: vi.fn() },
    h(BotSettingsPane, { bot: moss, onClose: vi.fn() })));
  await settle();
  await press(document.querySelector<HTMLButtonElement>("[data-settings-bot-cell]")!);
  await press(document.querySelector<HTMLButtonElement>('[data-settings-bot="fern"]')!);
  expect(fixture.sent).toHaveBeenLastCalledWith({ type: "toggleSettings", open: true, botId: fern.id, intent: { section: "skills" } });
});

it("R5b B18 the Model header chip opens the Model settings", async () => {
  fixture.state.botSettingsIntent = { section: "overview" };
  const view = mount(h(BotSettingsPane, { bot: { ...moss, modelSelection: { ...moss.modelSelection, model: "" } }, onClose: vi.fn() }));
  await settle();
  const chip = view.container.querySelector<HTMLButtonElement>('[data-bot-header-chip="engine"]')!;
  expect(chip.textContent).toBe("Model");
  await press(chip);
  expect(view.container.querySelector("nav select")?.querySelector("option:checked")?.getAttribute("value")).toBe("model");
});

it("R5b A11 shows the bot's own computer even when the new-bot default differs", async () => {
  fixture.state.botSettingsIntent = { section: "access" };
  fixture.state.config = { ...fixture.state.config, newBotComputer: "vm" } as typeof initialState.config;
  const view = mount(h(BotSettingsPane, { bot: { ...moss, computer: "off" }, onClose: vi.fn() }));
  await settle();
  const card = view.container.querySelector("#bot-setting-computer")!;
  expect(card.querySelector('[aria-pressed="true"]')?.textContent?.trim()).toBe("Off");
  expect(card.querySelector('[data-bot-computer-mode]')?.textContent?.trim()).toBe("No computer");
  expect(fixture.writes).toEqual([]);
});

it("R5b A11 leaves the roster quiet when hosted bot Email is off", async () => {
  fixture.answers["/api/email/status"] = { enabled: false };
  const view = mount(h(BotsRosterLive));
  await settle();
  expect(view.container.querySelectorAll("[data-bot-row]")).toHaveLength(2);
  expect(view.container.textContent).not.toContain("has its own email address");
  expect(fixture.requests.filter(path => path.startsWith("/api/email/bots/"))).toEqual([]);
});

it("R5b B20 describes No limits on the bot's unchecked permission choice", async () => {
  fixture.state.botSettingsIntent = { section: "permissions" };
  const view = mount(h(BotSettingsPane, { bot: moss, onClose: vi.fn() }));
  await settle();
  const unlimited = view.container.querySelector('[data-level-option="unlimited"]')!;
  const detail = view.container.querySelector(`#${unlimited.getAttribute("aria-describedby")}`)!;
  expect(unlimited.getAttribute("aria-checked")).toBe("false");
  expect(detail.textContent).toContain("At No limits, actions can run without asking.");
  expect(detail.textContent).toContain("The wipe check pauses only for signs of a wipe");
  expect(fixture.writes).toEqual([]);
});

it("R5b A10 confirms a bot delete only after its name and requests a permanent-deletion notice", async () => {
  fixture.answers["/api/deletion-preview?botId=moss"] = { messages: 0, savedFiles: 0 };
  const view = mount(h(ArchiveOrDeleteRow, { bot: moss }));
  await press(findButton(view.container, "Delete this bot")!);
  await settle();
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.textContent).toContain("There is no undo.");
  expect(dialog.textContent).toContain("Earlier backups still contain it until they expire.");
  expect(dialog.textContent).toContain("Archive it instead");
  const remove = findButton(dialog, "Delete bot")!;
  expect(remove.disabled).toBe(true);
  const input = dialog.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Moss");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await press(remove);
  const action = fixture.sent.mock.calls.find(([action]) => action.type === "deleteBot")?.[0];
  expect(action).toMatchObject({ botId: moss.id, successNotice: "Moss is deleted for good" });
});


it("R5b A11 shows None in Rules when bot Email is off without reading addresses", async () => {
  await SETTINGS_V10_PAGE_LOADERS.rules();
  fixture.state.appSettingsOpen = true;
  fixture.state.appSettingsSection = "rules";
  fixture.answers["/api/email/status"] = { enabled: false };
  mount(settings(true));
  await settle();
  await vi.waitFor(() => expect(document.querySelector("#bot-email-rules-heading")).not.toBeNull());
  const row = document.querySelector("#bot-email-rules-heading");
  expect(row).not.toBeNull();
  expect(row?.textContent).toContain("Email from a bot's own address");
  expect(row?.textContent).toContain("None");
  expect(row?.querySelector("button, input, [role=switch]")).toBeNull();
  expect(fixture.requests.filter(path => path.startsWith("/api/email/bots/"))).toEqual([]);
});

it("R5b A11 counts the active bot addresses in Rules from the existing account read", async () => {
  await SETTINGS_V10_PAGE_LOADERS.rules();
  fixture.state.appSettingsOpen = true;
  fixture.state.appSettingsSection = "rules";
  fixture.answers["/api/email/status"] = {
    enabled: true, accountState: "active", rows: [
      { section: "bot", botId: "moss", address: "moss@example.com" },
      { section: "parked", botId: "fern", address: "fern@example.com" },
    ],
  };
  mount(settings(true));
  await settle();
  await vi.waitFor(() => expect(document.querySelector("#bot-email-rules-heading")).not.toBeNull());
  const row = document.querySelector("#bot-email-rules-heading");
  expect(row?.textContent).toBe("Email from a bot's own address1");
  expect(row?.textContent).not.toContain("example.com");
  expect(fixture.requests.filter(path => path.startsWith("/api/email/bots/"))).toEqual([]);
});

it("waits for an explicit Flux choice when the only alternative is metered", async () => {
  limitedPlan();
  fixture.state.instances = fixture.state.instances.filter(engine => engine.instanceId === grok.instanceId || engine.driverKind === "fuigoAgent");
  const view = mount(h(BotSettingsPane, { bot: { ...moss, engineRev: 4 }, onClose: vi.fn() }));
  await settle();
  const relief = findButton(view.container, "Let another account answer");
  expect(relief).toBeDefined();
  await press(relief!);
  const dialog = document.querySelector("dialog")!;
  const choices = [...dialog.querySelectorAll<HTMLInputElement>("input[type=radio]")];
  expect(choices.map(choice => choice.value)).toEqual(["flux"]);
  expect(choices[0]!.checked).toBe(false);
  const confirm = findButton(dialog, "Use this account")!;
  expect(confirm.disabled).toBe(true);
  expect(fixture.sent.mock.calls.some(([action]) => action.type === "setModel")).toBe(false);
  await act(async () => choices[0]!.click());
  expect(confirm.disabled).toBe(false);
  expect(fixture.sent.mock.calls.some(([action]) => action.type === "setModel")).toBe(false);
  await press(confirm);
  expect(fixture.sent).toHaveBeenCalledWith(expect.objectContaining({ type: "setModel", botId: moss.id, ifEngineRev: 4, payerConfirmation: "confirmed-fuigoAgent",
    selection: expect.objectContaining({ instanceId: "fuigoAgent", model: "flux::chat" }) }));
});


it("asks for an explicit choice when the bot's folder leaves the Claude payer unknown", async () => {
  limitedPlan();
  fixture.state.instances = fixture.state.instances.filter(engine => [grok.instanceId, claude.instanceId].includes(engine.instanceId));
  fixture.answers["/api/settings/payer/choices"] = { choices: [{ payer: "unknown" }] };
  const view = mount(h(BotSettingsPane, { bot: { ...moss, cwd: "/example/project" }, onClose: vi.fn() }));
  await settle();
  await press(findButton(view.container, "Let another account answer")!);
  const dialog = document.querySelector("dialog")!;
  expect(dialog.querySelector("input:checked")).toBeNull();
  expect(dialog.textContent).not.toContain("Included in your Claude plan.");
  expect(dialog.textContent).toContain("Payer unknown");
  expect(findButton(dialog, "Use this account")?.disabled).toBe(true);
});

it("does not describe an overridden Flux Auto route as Flux Router", async () => {
  limitedPlan();
  fixture.state.instances = fixture.state.instances.filter(engine => [grok.instanceId, "fuigoAgent"].includes(engine.instanceId)).map(engine =>
    engine.driverKind !== "fuigoAgent" ? engine : { ...engine, models: { default: "flux-auto", otherService: ["flux-auto"], options: [{ id: "flux-auto", label: "Flux Auto" }] } });
  fixture.answers["/api/settings/payer/choices"] = { choices: [{ payer: "unknown" }] };
  const view = mount(h(BotSettingsPane, { bot: moss, onClose: vi.fn() }));
  await settle();
  await press(findButton(view.container, "Let another account answer")!);
  const dialog = document.querySelector("dialog")!;
  expect(dialog.querySelector('input[value="flux"]')).toBeNull();
  expect(dialog.querySelector("input:checked")).toBeNull();
  expect(findButton(dialog, "Use this account")?.disabled).toBe(true);
});

const tripPlan = { threadId: "trip", title: "Trip plan", selection: { instanceId: "fuigoAgent", model: "flux::chat" }, payer: "flux" };
const staysOnFlux = "1 chat keeps its own account: Trip plan (Flux Router, Flux credit).";

it.each(["whoPays", "overview", "bot"] as const)("names the chat that stays on Flux on the %s row, before the yes and in the result", async place => {
  limitedPlan();
  fixture.own = { moss: [tripPlan] };
  if (place === "bot") mount(h(BotSettingsPane, { bot: moss, onClose: vi.fn() }));
  else {
    fixture.state.appSettingsOpen = true;
    fixture.state.appSettingsSection = place as typeof fixture.state.appSettingsSection;
    mount(settings());
  }
  await vi.waitFor(() => expect(findButton(document, "Let another account answer")).toBeDefined());
  await settle();
  const relief = findButton(document.querySelector('[data-payer-bot="moss"]') ?? document, "Let another account answer")!;
  expect(document.body.textContent).toContain(staysOnFlux);
  await press(relief);
  const dialog = document.querySelector("dialog")!;
  await vi.waitFor(() => expect(dialog.textContent).toContain(staysOnFlux));
  expect(fixture.sent.mock.calls.some(([action]) => action.type === "setModel")).toBe(false);
  expect(findButton(dialog, "Use this account")).toBeDefined();
  await press(findButton(dialog, "Use this account")!);
  const saved = fixture.sent.mock.calls.map(([action]) => action).find(action => action.type === "setModel");
  // The bot's own model is all that is written; the result waits for the server's yes.
  expect(saved).toMatchObject({ botId: "moss", payerConfirmation: "confirmed-codex" });
  expect(saved.threadId).toBeUndefined();
  const results = () => fixture.sent.mock.calls.map(([action]) => action).filter(action => action.type === "deletionNote");
  expect(results()).toEqual([]);
  await act(async () => saved.saved());
  expect(results()).toEqual([{ type: "deletionNote", note: { title: "Moss now uses ChatGPT. " + staysOnFlux, items: [], settingsSuccess: true } }]);
});

it("groups several kept chats by who pays and says when a payer is not known", async () => {
  limitedPlan();
  const chat = (title: string, row: object) => ({ ...tripPlan, threadId: title, title, ...row });
  fixture.own = { moss: [tripPlan, chat("Garden", {}), chat("Budget", { selection: { instanceId: "claudeAgent", model: "chat" }, payer: "unknown" })] };
  const view = mount(h(BotSettingsPane, { bot: moss, onClose: vi.fn() }));
  await settle();
  expect(view.container.textContent).toContain("3 chats keep their own account: Trip plan, Garden (Flux Router, Flux credit); Budget (Claude, Payer unknown).");
});

it("names a kept chat with the account it was saved on while that account has to sign in again", async () => {
  limitedPlan();
  fixture.state.instances = fixture.state.instances.map(each => each.instanceId === claude.instanceId ? { ...claude, snapshot: { ...claude.snapshot, authenticated: false } } as InstanceInfo : each);
  fixture.own = { moss: [tripPlan, { ...tripPlan, threadId: "budget", title: "Budget", selection: { instanceId: "claudeAgent", model: "chat" }, payer: "unknown" }] };
  const view = mount(h(BotSettingsPane, { bot: moss, onClose: vi.fn() }));
  await settle();
  expect(view.container.textContent).toContain("2 chats keep their own account: Trip plan (Flux Router, Flux credit); Budget (Claude needs you to sign in).");
});

it("Switch them too sends the chats it names, and names the new list before another press", async () => {
  limitedPlan();
  fixture.own = { moss: [tripPlan] };
  fixture.state.botSettingsIntent = { section: "model" } as typeof fixture.state.botSettingsIntent;
  const row = () => document.querySelector("[data-follow-model-row]");
  const garden = { ...tripPlan, threadId: "garden", title: "Garden" };
  const sent = (chats: Array<typeof tripPlan>) => ({ modelSelection: { instanceId: "grokAgent", model: "chat" }, chats: chats.map(({ threadId, selection }) => ({ threadId, selection })) });
  fixture.follow.mockRejectedValueOnce(Object.assign(new Error("Check these chats and try again."), { status: 409, body: { code: "chats_changed", chats: [tripPlan, garden] } }));
  mount(h(BotSettingsPane, { bot: moss, onClose: vi.fn() }));
  await vi.waitFor(() => expect(row()?.textContent).toContain(staysOnFlux));
  await press(row()!.querySelector("button")!);
  expect(fixture.follow.mock.calls).toEqual([[sent([tripPlan])]]);
  expect(row()?.textContent).toContain("2 chats keep their own account: Trip plan, Garden (Flux Router, Flux credit).");
  expect(row()?.textContent).toContain("Check these chats and try again.");
  fixture.follow.mockResolvedValueOnce({ switched: 2, busy: 0 });
  await press(row()!.querySelector("button")!);
  expect(fixture.follow.mock.calls[1]).toEqual([sent([tripPlan, garden])]);
  expect(row()?.textContent).toBe("Done. Those chats now use this bot's model.");
});

it("offers no bot to ask while the server could not say who pays for its next turn", async () => {
  fixture.unread = true;
  const view = mount(h(SettingsAskLine));
  await settle();
  expect(fixture.requests).toContain("/api/settings/payer/choices");
  expect(view.container.querySelector("button")).toBeNull();
});

it("a bot whose account changed is not ready, and its own account can be chosen again", async () => {
  fixture.state.botSettingsIntent = { section: "overview" };
  fixture.changed.add("fern");
  const view = mount(h("div", null, h(BotSettingsPane, { bot: { ...fern, engineRev: 2 }, onClose: vi.fn() }), h(SettingsAskLine), h(BotsRosterLive)));
  await settle();
  expect(view.container.querySelector("[data-bot-settings-pane]")?.textContent).toContain("Can't answer: The AI account changed");
  expect(view.container.querySelector('[data-bot-row="fern"]')?.textContent).toContain("Can't answer: The AI account changed");
  expect(Array.from(view.container.querySelectorAll("button")).some(button => button.textContent?.includes("Ask Fern"))).toBe(false);
  await press(findButton(view.container.querySelector("[data-bot-settings-pane]")!, "Choose an account")!);
  const dialog = document.querySelector("dialog")!;
  await vi.waitFor(() => expect(dialog.querySelectorAll("input[type=radio]")).toHaveLength(1));
  expect(dialog.textContent).toContain("Claude");
  await press(findButton(dialog, "Use this account")!);
  expect(fixture.sent).toHaveBeenCalledWith(expect.objectContaining({ type: "setModel", botId: "fern", ifEngineRev: 2, payerConfirmation: "confirmed-claudeAgent", selection: fern.modelSelection }));
});

/** Picks ChatGPT in an open model picker, and lets the server take it. */
async function pickChatGpt(picker: Element) {
  await vi.waitFor(() => expect(picker.querySelector('[data-account="engine:codex"]')).not.toBeNull());
  await press(picker.querySelector<HTMLButtonElement>('button[data-account="engine:codex"]')!);
  await vi.waitFor(() => expect(picker.querySelector('[data-model-choice][data-model-key*="codex"]')).not.toBeNull());
  await press(picker.querySelector<HTMLButtonElement>('[data-model-choice][data-model-key*="codex"]')!);
  const saved = fixture.sent.mock.calls.map(([action]) => action).find(action => action.type === "setModel");
  expect(saved).toMatchObject({ botId: "moss", selection: { instanceId: "codex" } });
  await act(async () => saved.saved());
}

it("the plan notice on Who pays names the kept chat before a model is picked, and again when it is saved", async () => {
  limitedPlan();
  fixture.own = { moss: [tripPlan] };
  fixture.state.appSettingsOpen = true;
  fixture.state.appSettingsSection = "whoPays" as typeof fixture.state.appSettingsSection;
  mount(settings());
  await vi.waitFor(() => expect(document.querySelector('[data-payer-bot="moss"]')?.textContent).toContain(staysOnFlux));
  const notice = () => [...document.querySelectorAll("button")].find(button => button.textContent?.trim() === "Let another account answer" && !button.closest("[data-payer-bot]"));
  await vi.waitFor(() => expect(notice()).toBeDefined());
  await press(notice()!);
  const dialog = document.querySelector("dialog")!;
  await vi.waitFor(() => expect(dialog.querySelector("[data-own-chats]")?.textContent).toBe(staysOnFlux));
  await pickChatGpt(dialog);
  expect(fixture.sent).toHaveBeenCalledWith({ type: "deletionNote", note: { title: "Moss now uses ChatGPT. " + staysOnFlux, items: [], settingsSuccess: true } });
});

it("a bot's own Model page names the kept chat and its payer beside the model", async () => {
  limitedPlan();
  fixture.own = { moss: [tripPlan] };
  fixture.state.botSettingsIntent = { section: "model" } as typeof fixture.state.botSettingsIntent;
  mount(h(BotSettingsPane, { bot: moss, onClose: vi.fn() }));
  await vi.waitFor(() => expect(document.querySelector("[data-follow-model-row]")?.textContent).toContain(staysOnFlux));
  await press(document.querySelector<HTMLButtonElement>('#bot-setting-model button[aria-haspopup="dialog"]')!);
  await pickChatGpt(document.querySelector("#bot-setting-model")!);
  expect(fixture.sent).toHaveBeenCalledWith({ type: "deletionNote", note: { title: "Moss now uses ChatGPT. " + staysOnFlux, items: [], settingsSuccess: true } });
});

it("the plan notice still says how many chats keep their model when who pays for them could not be read", async () => {
  limitedPlan();
  fixture.unread = true;
  fixture.state.bots = [{ ...bot("Moss", grok, true), tasks: [{ threadId: "trip", title: "Trip plan", followsBotModel: false }] } as unknown as Bot];
  fixture.state.appSettingsOpen = true;
  fixture.state.appSettingsSection = "whoPays" as typeof fixture.state.appSettingsSection;
  mount(settings());
  const notice = () => [...document.querySelectorAll("button")].find(button => button.textContent?.trim() === "Let another account answer" && !button.closest("[data-payer-bot]"));
  await vi.waitFor(() => expect(notice()).toBeDefined());
  await press(notice()!);
  const dialog = document.querySelector("dialog")!;
  await vi.waitFor(() => expect(dialog.querySelector("[data-own-chats]")?.textContent).toBe("1 chat uses its own model"));
  await pickChatGpt(dialog);
  expect(fixture.sent).toHaveBeenCalledWith({ type: "deletionNote", note: { title: "Moss now uses ChatGPT. 1 chat uses its own model", items: [], settingsSuccess: true } });
});
