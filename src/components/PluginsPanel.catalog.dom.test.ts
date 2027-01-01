// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// Catalog response producer and panel consumer owner: catalog-dupes.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { PluginsPanel } from "./PluginsPanel";
import { setLocale, t } from "../lib/i18n";
import { ConnectorCard } from "./ConnectorCard";
import "@/lib/settings-copy";
import type { Message } from "../state/store";
import { initialState } from "../state/store";
import type { AppCard } from "../lib/app-catalog";

const stub = vi.hoisted(() => ({ api: vi.fn(), inventory: vi.fn(), dispatch: vi.fn(), flux: true, legacy: false }));
vi.mock("@/state/store", async original => ({
  ...await original<typeof import("../state/store")>(), api: stub.api,
  useStore: () => ({ state: { ...initialState, config: { flux: { configured: stub.flux }, composio: { configured: stub.flux || stub.legacy } } }, dispatch: stub.dispatch }),
}));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => true }));
vi.mock("@/lib/connected-apps-preload", () => ({
  // No admission refusal is cached: the real module starts empty and tells a new subscriber so at once.
  cachedConnectedAppsAdmission: undefined, rememberConnectedAppsAdmission: vi.fn(), subscribeConnectedAppsAdmission: (listener: (status: undefined) => void) => { listener(undefined); return () => {}; },
  cachedConnectorStatus: null, cachedConnectorStatusAuthoritative: true, inventoryApps: {},
  preloadConnectedApps: () => stub.inventory(), pendingConnectedApps: () => null,
  isCredentialStoreUnreadable: () => false, isRememberedUnconfirmed: () => false, rememberConnectedApps: vi.fn(),
}));
let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(() => { cleanup(); stub.flux = true; stub.legacy = false; vi.clearAllMocks(); localStorage.clear(); vi.useRealTimers(); vi.restoreAllMocks(); });
const card = (slug: string): AppCard => ({ slug, label: "Market Twin US", blurb: "Trade on prediction markets", logo: null, domain: null });
const cards = [card("market_twin"), card("market_twin_us")];
const renderedSlugs = () => [...document.querySelectorAll("[data-connector-slug]")].map(node => node.getAttribute("data-connector-slug")).sort();
function respond(items: AppCard[], search = items) {
  stub.api.mockImplementation(async (path: string) => {
    if (path === "/api/connectors/catalog/cached") return { held: false };
    if (path.includes("/catalog/search")) return { items: search, total: search.length, source: "service" };
    if (path.includes("/catalog/page")) return { items, total: items.length, source: "service", nextCursor: null };
    if (path === "/api/connectors/catalog") return { configured: true, broker: "flux", fluxConfigured: true, mode: "managed", source: "api", cards: items, total: items.length, allApps: true };
    throw Error(`unexpected panel request: ${path}`);
  });
}

it("shows the built-in Gmail logo when the Settings catalogue has no logo URL", async () => {
  const { default: gmailLogo } = await import("@/assets/brand/gmail.svg");
  const gmail = { ...card("gmail"), label: "Gmail" };
  respond([gmail]);
  stub.inventory.mockResolvedValue({ apps: { gmail }, authoritative: true,
    services: { gmail: { connected: true, accounts: [{ id: "work", status: "ACTIVE" }] } } });
  mount(h<{ embedded?: boolean }>(PluginsPanel, { embedded: true }));
  await settle();
  const title = document.querySelector('[data-connector-slug="gmail"]');
  expect(title?.textContent).toBe("Gmail");
  expect(title?.parentElement?.parentElement?.querySelector("img")?.getAttribute("src")).toBe(gmailLogo);
});

it.each([[2_654, "2,600+ apps"], [4, "4 apps"], [1, "1 app"]])("uses the server's catalogue size %i in the Settings headline", async (total, headline) => {
  stub.api.mockImplementation(async (path: string) => path === "/api/connectors/catalog/cached"
    ? { held: false }
    : { configured: true, source: "api", cards, total, allApps: true });
  stub.inventory.mockResolvedValue({ apps: {}, authoritative: true, services: {} });
  mount(h<{ embedded?: boolean; compact?: boolean }>(PluginsPanel, { embedded: true, compact: true }));
  await settle();
  expect(document.querySelector("h3")?.textContent).toBe(headline);
});

it("uses the singular app count even when that app has several accounts", async () => {
  const gmail = { ...card("gmail"), label: "Gmail" };
  respond([gmail]);
  stub.inventory.mockResolvedValue({ apps: { gmail }, authoritative: true,
    services: { gmail: { connected: true, accounts: [{ id: "work", status: "ACTIVE" }, { id: "home", status: "ACTIVE" }] } } });
  mount(h<{ embedded?: boolean; compact?: boolean }>(PluginsPanel, { embedded: true, compact: true }));
  await settle();
  expect(document.body.textContent).toContain("Connected accounts: 2 in 1 app");
});

it("counts the healthy Gmail account and offers reconnect for its expired sibling", async () => {
  const gmail = { ...card("gmail"), label: "Gmail" };
  respond([gmail]);
  stub.inventory.mockResolvedValue({ apps: { gmail }, authoritative: true, services: {
    gmail: { connected: true, needsReconnect: true, status: "NEEDS_RECONNECT", accounts: [
      { id: "work", alias: "Work", status: "ACTIVE", needsReconnect: false },
      { id: "home", alias: "Home", status: "EXPIRED", needsReconnect: true },
    ] },
  } });
  mount(h<{ embedded?: boolean; compact?: boolean }>(PluginsPanel, { embedded: true, compact: true }));
  await settle();
  expect(document.body.textContent).toContain("Connected accounts: 1 in 1 app");
  await click(/^Connected/);
  expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim()).toBe("Connected 1");
  expect(renderedSlugs()).toEqual(["gmail"]);
  await click(/^Needs you/);
  expect(renderedSlugs()).toEqual(["gmail"]);
  expect(document.querySelector('[aria-label="Reconnect Home for Gmail"]')).not.toBeNull();
  expect(document.querySelector('[aria-label="Reconnect Work for Gmail"]')).toBeNull();
});

it("keeps an unverified active account visible while omitting it from the confirmed total", async () => {
  const gmail = { ...card("gmail"), label: "Gmail" };
  const slack = { ...card("slack"), label: "Slack" };
  respond([gmail, slack]);
  stub.inventory.mockResolvedValue({ apps: { gmail, slack }, authoritative: true, services: {
    gmail: { connected: true, accounts: [{ id: "work", status: "ACTIVE" }] },
    slack: { connected: true, accounts: [{ id: "unchecked", status: "ACTIVE", checkState: "unverified" }] },
  } });
  mount(h<{ embedded?: boolean; compact?: boolean }>(PluginsPanel, { embedded: true, compact: true }));
  await settle();
  expect(document.body.textContent).toContain("Connected accounts: 1 in 1 app");
  const manage = document.querySelector<HTMLButtonElement>('[aria-label="Manage Slack"]');
  expect(manage).not.toBeNull();
  act(() => manage!.click()); await settle();
  expect(document.querySelector('[aria-label="Disconnect Slack account from Slack"]')).not.toBeNull();
});

it("uses the same confirmed app count in the headline and Connected tab", async () => {
  const gmail = { ...card("gmail"), label: "Gmail" };
  const slack = { ...card("slack"), label: "Slack" };
  const notion = { ...card("notion"), label: "Notion" };
  const discord = { ...card("discord"), label: "Discord" };
  respond([gmail, slack, notion, discord]);
  stub.inventory.mockResolvedValue({ apps: { gmail, slack, notion, discord }, authoritative: true, services: {
    gmail: { connected: true, accounts: [{ id: "work", status: "ACTIVE" }, { id: "home", status: "ACTIVE" }] },
    slack: { connected: true, accounts: [{ id: "unchecked", status: "ACTIVE", checkState: "unverified" }] },
    notion: { connected: false, needsReconnect: true, accounts: [{ id: "expired", status: "EXPIRED" }] },
    discord: { connected: false, pending: true, accounts: [{ id: "in-progress", status: "INITIATED" }] },
  } });
  mount(h<{ embedded?: boolean; compact?: boolean }>(PluginsPanel, { embedded: true, compact: true }));
  await settle();
  expect(document.body.textContent).toContain("Connected accounts: 2 in 1 app");
  await click(/^Connected/);
  const tab = document.querySelector('[role="tab"][aria-selected="true"]');
  expect(tab?.textContent?.trim()).toBe("Connected 1");
  expect(renderedSlugs()).toEqual(["gmail"]);
  await click(/^Needs you/);
  expect(renderedSlugs()).toEqual(["discord", "notion", "slack"]);
});

it("updates the featured Notion and Slack marks when the live catalogue arrives", async () => {
  const cached = [{ ...card("notion"), label: "Notion" }, { ...card("slack"), label: "Slack" }];
  let release!: (value: unknown) => void;
  const live = new Promise(resolve => { release = resolve; });
  stub.api.mockImplementation(async (path: string) => path === "/api/connectors/catalog/cached"
    ? { held: true, source: "cache", cards: cached, total: 4, allApps: true }
    : live);
  stub.inventory.mockResolvedValue({ apps: {}, authoritative: true, services: {} });
  mount(h<{ embedded?: boolean; compact?: boolean }>(PluginsPanel, { embedded: true, compact: true }));
  await settle();
  expect(renderedSlugs()).toEqual(["notion", "slack"]);
  const cards = cached.map(app => ({ ...app, logo: `https://catalog.example.test/${app.slug}.svg` }));
  await act(async () => release({ configured: true, source: "api", cards, total: 2_654, allApps: true }));
  const renderedMarks = cards.map(({ slug }) => document.querySelector(`[data-connector-slug="${slug}"]`)
    ?.parentElement?.parentElement?.querySelector("img")?.getAttribute("src"));
  expect(renderedMarks).toEqual(cards.map(app => app.logo));
});

it("leaves counts out of empty filters while keeping the empty view reachable", async () => {
  respond([cards[1]!]);
  stub.inventory.mockResolvedValue({ services: {}, apps: {}, authoritative: true });
  mount(h<{ embedded?: boolean }>(PluginsPanel, { embedded: true }));
  await settle();
  await click(/^Connected/);
  const tab = document.querySelector('[role="tab"][aria-selected="true"]');
  expect(tab?.textContent?.trim()).toBe("Connected");
  expect(renderedSlugs()).toEqual([]);
  await click(/^All$/);
  expect(renderedSlugs()).toEqual(["market_twin_us"]);
});

it("keeps connected cards separate from featured apps on the default desktop Settings view", async () => {
  const gmail = { ...card("gmail"), label: "Gmail" };
  const notion = { ...card("notion"), label: "Notion", blurb: "Read and edit notes" };
  respond([gmail, notion]);
  stub.inventory.mockResolvedValue({ apps: { gmail }, authoritative: true,
    services: { gmail: { connected: true, accounts: [{ id: "work", status: "ACTIVE" }] } } });
  mount(h<{ embedded?: boolean }>(PluginsPanel, { embedded: true }));
  await settle();
  const section = (name: string) => [...document.querySelectorAll('section[aria-labelledby]')]
    .find(node => document.getElementById(node.getAttribute("aria-labelledby")!)?.textContent === name);
  const ready = section("Connected");
  const featured = section("Featured apps");
  expect(ready).toBeDefined();
  expect(ready!.querySelector('[data-connector-slug="gmail"]')).not.toBeNull();
  expect(featured).toBeDefined();
  expect(featured!.querySelector('[data-connector-slug="notion"]')).not.toBeNull();
  expect(featured!.querySelector('[data-connector-slug="gmail"]')).toBeNull();
});
const click = async (text: RegExp) => {
  const button = [...document.querySelectorAll("button")].find(node => text.test((node.textContent ?? "").trim()));
  expect(button, String(text)).toBeTruthy();
  act(() => button!.click()); await settle();
};

it.each(["gmail", "googlecalendar", "slack", "buffer"])("shows on-use sign-in checks for %s", async slug => {
  const app = { ...card(slug), label: slug };
  respond([app]);
  stub.inventory.mockResolvedValue({
    services: { [slug]: { connected: true, accounts: [{ id: "work", status: "ACTIVE" }] } },
    apps: { [slug]: app }, authoritative: true,
  });
  mount(h<{ embedded?: boolean }>(PluginsPanel, { embedded: true }));
  await settle();
  expect(renderedSlugs()).toEqual([slug]);
  expect(document.body.textContent).toContain("Murage checks this app when it is used.");
});

it.each(["outlook", "gmail"])("explains work approval only for Outlook when %s sign-in fails", async slug => {
  const app = { ...card(slug), label: slug };
  respond([app]);
  stub.inventory.mockResolvedValue({
    services: { [slug]: { connected: false, status: "FAILED" } }, apps: { [slug]: app }, authoritative: true,
  });
  mount(h<{ embedded?: boolean }>(PluginsPanel, { embedded: true }));
  await settle();
  expect(document.body.textContent).toContain("Authorization failed");
  expect(document.body.textContent!.includes("If your work account needs approval, ask your Microsoft 365 admin to approve the Outlook permissions shown at sign-in. Then try connecting again.")).toBe(slug === "outlook");
});

describe("rendered marketplace duplicate cards", () => {
  it.each([{ connected: ["market_twin"] }, { connected: ["market_twin", "market_twin_us"] }])("inventory arriving after featured cards restores $connected, including search and All apps", async ({ connected }) => {
    let release!: (value: unknown) => void;
    stub.inventory.mockReturnValue(new Promise(resolve => { release = resolve; }));
    // This models a response selected from an earlier checked-empty inventory.
    // Connected metadata must also restore a discarded alias in the real panel.
    respond([cards[1]!]);
    mount(h<{ embedded?: boolean; readOnly?: boolean }>(PluginsPanel, { embedded: true })); await settle();
    expect(renderedSlugs()).toEqual(["market_twin_us"]);
    await act(async () => release({ services: Object.fromEntries(connected.map(slug => [slug, { connected: true, accounts: [{ id: slug, status: "ACTIVE" }] }])), apps: Object.fromEntries(cards.map(app => [app.slug, app])), authoritative: true }));
    expect(renderedSlugs()).toEqual(connected);
    const calls = stub.api.mock.calls.length;
    await click(/Browse all/);
    expect(renderedSlugs()).toEqual(connected);
    await click(/^Featured$/);
    const input = document.querySelector('input[type="search"]') ?? document.querySelector('input[placeholder]');
    expect(input).toBeTruthy();
    act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "market twin"); input!.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 250)); });
    expect(renderedSlugs()).toEqual(connected);
    expect(stub.api.mock.calls.slice(calls).filter(([path]) => path === "/api/connectors/catalog")).toHaveLength(0);
    await click(/^Connected/);
    expect(renderedSlugs()).toEqual(connected);
  });

  it("full-description identity survives the actual rendered list despite equal short blurbs", async () => {
    const items = [{ ...cards[0]!, duplicateKey: "a".repeat(64) }, { ...cards[1]!, duplicateKey: "b".repeat(64) }];
    respond(items); stub.inventory.mockResolvedValue({ services: {}, authoritative: true });
    mount(h<{ embedded?: boolean; readOnly?: boolean }>(PluginsPanel, { embedded: true })); await settle();
    expect(renderedSlugs()).toEqual(["market_twin", "market_twin_us"]);
    await click(/Browse all/);
    expect(renderedSlugs()).toEqual(["market_twin", "market_twin_us"]);
  });

  it("featured, search and All apps show one card before any connection", async () => {
    respond(cards);
    stub.inventory.mockResolvedValue({ services: {}, authoritative: true });
    mount(h<{ embedded?: boolean; readOnly?: boolean }>(PluginsPanel, { embedded: true })); await settle();
    expect(renderedSlugs()).toEqual(["market_twin_us"]);
    await click(/Browse all/);
    expect(renderedSlugs()).toEqual(["market_twin_us"]);
  });
});

describe("browsing before sign-in", () => {
  const mail = { ...card("gmail"), label: "Gmail", categories: ["Mail and calendar"] };
  const tail = { ...card("atlas"), label: "Atlas", blurb: "Draft letters", categories: ["Mail and calendar"], logo: "https://example.test/logo" };
  const other = { ...card("forge"), label: "Forge", categories: ["Build"] };
  const open = async (embedded: boolean, held = true) => {
    stub.flux = false;
    stub.api.mockResolvedValue(held
      ? { held, cards: [mail], items: [mail, other, tail], source: "cache", allApps: true, total: 3 }
      : { held, cards: [mail], source: "curated", allApps: false });
    mount(h<{ embedded?: boolean }>(PluginsPanel, { embedded }));
    await settle();
  };
  const searchFor = async (query: string) => {
    const input = document.querySelector<HTMLInputElement>("input[placeholder]");
    expect(input).toBeTruthy();
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 250)); });
  };
  it("counts an expired-only app as unready while keeping its account reachable", async () => {
    respond([mail, other, tail]);
    stub.inventory.mockResolvedValue({ authoritative: true, services: {
      gmail: { connected: true, accounts: [{ id: "first", status: "ACTIVE" }] },
      forge: { connected: true, accounts: [{ id: "second", status: "ACTIVE" }] },
      atlas: { connected: false, accounts: [{ id: "third", status: "EXPIRED" }] },
    } });
    mount(h<{ embedded?: boolean }>(PluginsPanel, { embedded: true }));
    await settle();
    await click(/^Connected/);
    expect(document.querySelector('[role="tab"][aria-selected="true"] span')?.textContent).toBe("2");
    expect(document.body.textContent).toContain("1 more app is not ready yet");
    expect(renderedSlugs()).toEqual(["atlas", "forge", "gmail"]);
    await click(/^Needs you/);
    expect(renderedSlugs()).toEqual(["atlas"]);
  });
  it.each([{ active: false }, { toolCount: 0 }])("disables a saved match after a service update %j, even after clearing search", async update => {
    const saved = { ...tail, active: true, toolCount: 1 };
    respond([saved], [{ ...saved, ...update }]);
    stub.inventory.mockResolvedValue({ services: {}, authoritative: true });
    mount(h<{ embedded?: boolean }>(PluginsPanel, { embedded: true }));
    await settle();
    const action = () => document.querySelector<HTMLButtonElement>('[data-connector-action="atlas"]');
    expect(action()?.disabled).toBe(false);
    await searchFor("atlas");
    expect(action()?.disabled).toBe(true);
    expect(action()?.textContent).not.toMatch(/Connect/);
    await click(/^Clear$/);
    expect(action()?.disabled).toBe(true);
  });
  it.each([true, false])("searches the saved tail offline and offers only Flux sign-in (embedded %s)", async embedded => {
    await open(embedded);
    await searchFor("letters");
    expect(renderedSlugs()).toEqual(["atlas"]);
    expect(document.querySelector('img[src*="example.test"]')).toBeNull();
    expect(document.body.textContent).toMatch(/out of date/);
    const action = document.querySelector<HTMLButtonElement>('[data-connector-action="atlas"]')!;
    expect(action.getAttribute("aria-label")).toMatch(/needs Flux Router.*Atlas/);
    act(() => action.click());
    expect(document.querySelector("[data-connected-apps-lock-primary]")).toBe(document.activeElement);
    await click(/^Connect Flux Router$/);
    expect(stub.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "toggleAppSettings", open: true, section: "models" }));
    expect(stub.api.mock.calls.map(([path]) => path)).toEqual(["/api/connectors/catalog/cached"]);
    expect(stub.inventory).not.toHaveBeenCalled();
  });
  it("keeps featured cards browsable when no saved list exists and identifies the gap", async () => {
    await open(true, false);
    expect(renderedSlugs()).toEqual(["gmail"]);
    expect(document.body.textContent).toMatch(/featured apps only/i);
    expect(document.querySelector('[data-connector-action="gmail"]')?.getAttribute("aria-label")).toMatch(/needs Flux Router/);
  });
  it("A10: filters a loaded category and opens the complete A to Z list from its count", async () => {
    await open(true);
    await click(/^Mail and calendar/);
    expect(renderedSlugs()).toEqual(["atlas", "gmail"]);
    await click(/^Clear$/);
    await click(/^Browse all 2,600\+ apps, A to Z$/);
    expect([...document.querySelectorAll("[data-connector-action]")].map(node => node.getAttribute("data-connector-action"))).toEqual(["atlas", "forge", "gmail"]);
  });
  it("intersects app status with category and retains accounts outside the list", async () => {
    respond([mail, other, tail]);
    stub.inventory.mockResolvedValue({ authoritative: true, services: {
      gmail: { connected: true, accounts: [{ id: "first", status: "ACTIVE" }, { id: "second", status: "EXPIRED" }] },
      forge: { connected: true, accounts: [{ id: "third", status: "ACTIVE" }] },
      journal: { connected: false, accounts: [{ id: "fourth", status: "FAILED" }] },
    } });
    mount(h<{ embedded?: boolean }>(PluginsPanel, { embedded: true }));
    await settle();
    await click(/^Needs you/);
    expect(renderedSlugs()).toEqual(["gmail", "journal"]);
    const category = document.querySelector("select")!;
    act(() => { category.value = [...category.options].find(option => option.text === "Mail and calendar")!.value; category.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(renderedSlugs()).toEqual(["gmail"]);
    await click(/^Not connected/);
    expect(renderedSlugs()).toEqual(["atlas"]);
    await click(/^Clear$/);
    await click(/^Connected/);
    expect(renderedSlugs()).toEqual(["forge", "gmail", "journal"]);
  });
  it.each(["none", "legacy", "inactive", "empty"])("does not offer an authorization the service cannot run (%s)", async kind => {
    const item = { ...tail, active: kind !== "inactive", toolCount: kind === "empty" ? 0 : 1, signIn: kind === "none" ? "none" : "managed" };
    stub.api.mockImplementation(async (path: string) => path.endsWith("cached") ? { held: false } : {
      configured: true, broker: kind === "legacy" ? "legacy" : "flux", fluxConfigured: true, mode: "managed", source: "api", cards: [item],
    });
    stub.inventory.mockResolvedValue({ services: {}, authoritative: true });
    mount(h<{ embedded?: boolean }>(PluginsPanel, { embedded: true }));
    await settle();
    const action = document.querySelector<HTMLButtonElement>('[data-connector-action="atlas"]');
    expect(action?.disabled).toBe(true);
    expect(action?.textContent).not.toMatch(/Connect/);
    act(() => action!.click());
    expect(document.querySelector("form")).toBeNull();
  });
  it("reports a failed local read without exposing the cause or asking a broker", async () => {
    stub.flux = false;
    stub.api.mockRejectedValue(new Error("internal detail"));
    mount(h<{ embedded?: boolean }>(PluginsPanel, { embedded: true }));
    await settle();
    expect(document.body.textContent).toMatch(/could not read the saved app list/i);
    expect(document.body.textContent).not.toMatch(/internal detail|featured apps only/i);
    expect(stub.api.mock.calls.map(([path]) => path)).toEqual(["/api/connectors/catalog/cached"]);
  });
});

it("only affected accounts offer reconnect and require label confirmation", async () => {
  const app = { ...card("gmail"), label: "Gmail" };
  respond([app]);
  stub.inventory.mockResolvedValue({
    services: { gmail: { connected: true, accounts: [
      { id: "one", alias: "Home", status: "ACTIVE" },
      { id: "two", alias: "Work", status: "EXPIRED" },
      { id: "three", alias: "Team", status: "ACTIVE", needsReconnect: true },
    ] } }, apps: { gmail: app }, authoritative: true,
  });
  mount(h<{ embedded?: boolean }>(PluginsPanel, { embedded: true }));
  await settle();
  const reconnect = [...document.querySelectorAll<HTMLButtonElement>("button[data-connector-reconnect]")];
  expect(reconnect.map(button => button.getAttribute("aria-label"))).toEqual(["Reconnect Work for Gmail", "Reconnect Team for Gmail"]);
  stub.api.mockClear();
  act(() => reconnect[0]!.click());
  await settle();
  expect(stub.api).not.toHaveBeenCalled();
  expect(document.querySelector<HTMLInputElement>("form input")?.value).toBe("Work");
  act(() => document.querySelector<HTMLButtonElement>("form button[type=submit]")!.click());
  await settle();
  expect(stub.api).toHaveBeenCalledWith("/api/connectors/gmail/authorize", { method: "POST", body: JSON.stringify({ alias: "Work", reconnect: "two" }) });
});

it("Connect signs in to nothing before a label is confirmed in the form", async () => {
  const app = { ...card("gmail"), label: "Gmail" };
  respond([app]);
  stub.inventory.mockResolvedValue({ services: {}, authoritative: true });
  mount(h<{ embedded?: boolean }>(PluginsPanel, { embedded: true }));
  await settle();
  const asked = () => stub.api.mock.calls.filter(([path]) => String(path).includes("/authorize"));
  stub.api.mockClear();
  await click(/^Connect$/);
  const field = () => document.querySelector<HTMLInputElement>("form input");
  expect({ form: !!field(), asked: asked() }).toEqual({ form: true, asked: [] });
  const fill = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), value);
    field()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const confirm = async () => { act(() => document.querySelector<HTMLButtonElement>("form button[type=submit]")!.click()); await settle(); };
  fill("   ");
  await confirm();
  expect(asked()).toEqual([]);
  fill("  Work ");
  await confirm();
  expect(asked()).toEqual([["/api/connectors/gmail/authorize", { method: "POST", body: JSON.stringify({ alias: "Work" }) }]]);
});

it("uses the supplied logo before trying the app's icon and finally its initial", async () => {
  const app = { ...card("calendar"), label: "Calendar", logo: "https://example.test/calendar.svg", domain: "example.test" };
  respond([app]);
  stub.inventory.mockResolvedValue({ services: {}, authoritative: true });
  const { container } = mount(h<{ embedded?: boolean }>(PluginsPanel, { embedded: true }));
  await settle();
  const logo = container.querySelector("img")!;
  expect(logo.src).toBe(app.logo);
  act(() => logo.dispatchEvent(new Event("error")));
  expect(logo.src).toContain("domain=example.test");
  act(() => logo.dispatchEvent(new Event("error")));
  expect(container.querySelector("img")).toBeNull();
  expect(container.querySelector("[data-connector-slug=calendar]")?.parentElement?.previousElementSibling?.textContent).toBe("C");
});

it.each([
  ["outlook", "Admin approval required", true],
  ["outlook", "AADSTS90094: Admin consent is required.", true],
  ["outlook", "access_denied", false],
  ["outlook", "Administrator denied consent", false],
  ["outlook", "Consent required", false],
  ["gmail", "Admin approval required", false],
] as const)("offers an admin note for %s only on explicit approval errors (%s)", async (slug, statusReason, needed) => {
  const app = { ...card(slug), label: slug };
  respond([app]);
  stub.inventory.mockResolvedValue({
    services: { [slug]: { connected: false, status: "FAILED", statusReason } }, apps: { [slug]: app }, authoritative: true,
  });
  mount(h<{ embedded?: boolean }>(PluginsPanel, { embedded: true }));
  await settle();
  const copy = [...document.querySelectorAll("button")].find(button => button.textContent === "Copy");
  expect(Boolean(copy)).toBe(needed);
  if (!needed) {
    expect(document.body.textContent).toContain("Authorization failed. Try again.");
    return;
  }
  expect(document.body.textContent).toContain("Your work account needs administrator approval");
  const writeText = vi.fn().mockResolvedValue(undefined);
  const old = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  try {
    await act(async () => copy!.click());
    expect(writeText).toHaveBeenCalledWith("Please approve the Outlook permissions shown when I sign in to Microsoft 365 for Murage.");
  } finally {
    if (old) Object.defineProperty(navigator, "clipboard", old);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

it.each(["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"])("offers the note on an Outlook chat refusal in %s", async language => {
  const message = { id: "sign-in", connector: { slug: "outlook", label: "Outlook", status: "failed",
    error: "Your work account needs administrator approval to connect Outlook." } } as Message;
  try {
    expect(await setLocale(language)).toBe(language);
    mount(h(ConnectorCard, { botId: "bot", threadId: "thread", message }));
    await settle();
    expect([...document.querySelectorAll("button")].some(node => node.textContent === t("common.copy"))).toBe(true);
    expect(document.body.textContent).toContain(t("botEmail.approvalNote"));
    if (language !== "en") expect(document.body.textContent).not.toContain(message.connector!.error);
  } finally { await setLocale("en"); }
});

it.each(["poll", "authorize"])("offers the Outlook note when one account fails during %s", async stage => {
  const app = { ...card("outlook"), label: "Outlook" };
  respond([app]);
  const reason = "Your work account needs administrator approval to connect Outlook.";
  stub.inventory.mockResolvedValue({
    services: { outlook: { connected: true, accounts: [
      { id: "one", alias: "Home", status: "ACTIVE" },
      { id: "two", alias: "Work", status: "FAILED", statusReason: stage === "poll" ? "admin_consent_required" : "access_denied" },
    ] } }, apps: { outlook: app }, authoritative: true,
  });
  mount(h<{ embedded?: boolean }>(PluginsPanel, { embedded: true }));
  await settle();
  if (stage === "authorize") {
    act(() => document.querySelector<HTMLButtonElement>("[data-connector-reconnect]")!.click());
    await settle();
    stub.api.mockRejectedValueOnce(new Error(reason));
    act(() => document.querySelector<HTMLButtonElement>("form button[type=submit]")!.click());
    await settle();
  }
  expect([...document.querySelectorAll("button")].some(node => node.textContent === "Copy")).toBe(true);
});

it("reads only the saved catalog before Flux sign-in even if an earlier managed connection is configured", async () => {
  const app = { ...card("fixture"), label: "Fixture" };
  stub.flux = false;
  stub.legacy = true;
  stub.inventory.mockResolvedValue({ services: {}, authoritative: true });
  stub.api.mockImplementation(async (path: string) => path.endsWith("/cached")
    ? { held: true, cards: [app], items: [app], allApps: true, source: "cache" }
    : { configured: true, broker: "legacy", cards: [app], source: "api" });
  mount(h<{ embedded?: boolean }>(PluginsPanel, { embedded: true }));
  await settle();
  expect(stub.api.mock.calls.map(([path]) => path)).toEqual(["/api/connectors/catalog/cached"]);
  expect(stub.inventory).not.toHaveBeenCalled();
});
