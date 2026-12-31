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
import type { Message } from "../state/store";
import { initialState } from "../state/store";
import type { AppCard } from "../lib/app-catalog";

const stub = vi.hoisted(() => ({ api: vi.fn(), inventory: vi.fn() }));
vi.mock("@/state/store", async original => ({
  ...await original<typeof import("../state/store")>(), api: stub.api,
  useStore: () => ({ state: { ...initialState, config: { flux: { configured: true }, composio: { configured: true } } }, dispatch: vi.fn() }),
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
afterEach(() => { cleanup(); localStorage.clear(); vi.useRealTimers(); vi.restoreAllMocks(); });
const card = (slug: string): AppCard => ({ slug, label: "Market Twin US", blurb: "Trade on prediction markets", logo: null, domain: null });
const cards = [card("market_twin"), card("market_twin_us")];
const renderedSlugs = () => [...document.querySelectorAll("[data-connector-slug]")].map(node => node.getAttribute("data-connector-slug")).sort();
function respond(items: AppCard[]) {
  stub.api.mockImplementation(async (path: string) => {
    if (path === "/api/connectors/catalog/cached") return { held: false };
    if (path.includes("/catalog/search")) return { items, total: items.length, source: "service" };
    if (path.includes("/catalog/page")) return { items, total: items.length, source: "service", nextCursor: null };
    if (path === "/api/connectors/catalog") return { configured: true, mode: "managed", source: "api", cards: items, total: items.length, allApps: true };
    throw Error(`unexpected panel request: ${path}`);
  });
}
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
  expect(container.querySelector(".lk-row-lead")?.textContent).toBe("C");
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
