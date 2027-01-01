// @vitest-environment jsdom
// The chat says which app needs signing in again. Its Reconnect opens
// Connected apps; the sign-in starts only from the confirmed label form.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { installDOMHarness, mount, settle } from "../testing/dom-harness";
import { PluginsPanel } from "./PluginsPanel";
import { initialState } from "../state/store";
import { describe, expect, it, vi } from "vitest";

import { openReconnect, ReconnectAppsBannerView, reconnectNotice, type ReconnectApp } from "./ReconnectAppsBanner";

const gmail = { slug: "gmail", label: "Gmail", accounts: [{ id: "ca_1", alias: "work" }] };
const cal = { slug: "googlecalendar", label: "Google Calendar", accounts: [{ id: "ca_2" }] };

describe("reconnect line in the chat", () => {
  it("says nothing when no app needs it", () => {
    expect(reconnectNotice([])).toBeNull();
  });
  it("names the app, singular and plural", () => {
    expect(reconnectNotice([gmail])).toBe("Gmail needs you to sign in again");
    expect(reconnectNotice([gmail, cal])).toBe("Gmail needs you to sign in again. Google Calendar needs you to sign in again");
  });
  it("never authorizes from the chat line: Reconnect opens Connected apps (#758)", () => {
    const source = readFileSync(resolve(import.meta.dirname, "ReconnectAppsBanner.tsx"), "utf8");
    expect(source).not.toMatch(/\/authorize/);
    expect(source).not.toMatch(/openExternalPage/);
    expect(source).toContain('accountId: app.accounts[0]?.id');
  });
  it("follows the copy rules", () => {
    const source = readFileSync(resolve(import.meta.dirname, "ReconnectAppsBanner.tsx"), "utf8");
    for (const text of [source, reconnectNotice([gmail, cal])!]) expect(text).not.toMatch(/—|\bsafe(ly|ty)?\b|\bunsafe\b|Composio/i);
  });
});

describe("the reconnect line as rendered", () => {
  const render = (apps: ReconnectApp[], desktop = true) =>
    renderToStaticMarkup(createElement(ReconnectAppsBannerView, { apps, busy: null, onReconnect: () => {}, desktop }));
  const buttons = (html: string) => [...html.matchAll(/<button[^>]*>(?:<span[^>]*>)+([^<]*)(?:<\/span>)+<\/button>/g)];

  it("renders nothing when no app needs reconnecting", () => {
    expect(render([])).toBe("");
  });
  it("shows the notice and one plain Reconnect for one app", () => {
    const html = render([gmail]);
    expect(html).toContain("Gmail needs you to sign in again");
    expect(buttons(html).map((m) => m[1])).toEqual(["Reconnect"]);
    expect(html).toContain('aria-label="Reconnect Gmail"');
  });
  it("shows one named button per app when several need it", () => {
    const html = render([gmail, cal]);
    // 1.0.20: one row per app, each sentence beside its own button (was one run-on sentence).
    expect([...html.matchAll(/<li data-reconnect-app="([^"]+)"[^>]*><span[^>]*>([^<]*)<\/span>/g)].map((m) => [m[1], m[2]])).toEqual([
      ["gmail", "Gmail needs you to sign in again"], ["googlecalendar", "Google Calendar needs you to sign in again"]]);
    expect(buttons(html).map((m) => m[1])).toEqual(["Reconnect Gmail", "Reconnect Google Calendar"]);
    expect(html).toContain('aria-label="Reconnect Gmail"');
    expect(html).toContain('aria-label="Reconnect Google Calendar"');
  });
  it("points to the computer instead of a button away from the desktop", () => {
    const html = render([gmail], false);
    expect(buttons(html)).toHaveLength(0);
    expect(html).toContain("Reconnect it on your computer.");
  });
});

describe("Connected apps panel Reconnect", () => {
  it("opens the affected account for confirmation without authorizing another account", () => {
    const dispatch = vi.fn();
    openReconnect(dispatch, { ...gmail, accounts: [...gmail.accounts, { id: "another", alias: "home" }] });
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "togglePlugins", open: true, surface: "apps",
      reconnect: { slug: "gmail", accountId: "ca_1", alias: "work" } });
  });
});

const api = vi.hoisted(() => vi.fn());
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => true }));
vi.mock("@/state/store", async original => ({
  ...await original<typeof import("../state/store")>(), api,
  useStore: () => ({ state: { ...initialState, config: { flux: { configured: true }, composio: { configured: true } } }, dispatch: vi.fn() }),
}));

it("requires a confirmed label to reconnect an expired account and leaves the active account alone", async () => {
  const restore = installDOMHarness();
  const app = { slug: "gmail", label: "Gmail", blurb: "Mail", logo: null, domain: null };
  api.mockImplementation(async (path: string) => {
    if (path.startsWith("/api/connectors/connected")) return {
      services: { gmail: { connected: true, accounts: [
        { id: "first", alias: "home", status: "ACTIVE" },
        { id: "second", alias: "work", status: "EXPIRED" },
      ] } }, apps: { gmail: app },
    };
    if (path === "/api/connectors/catalog/cached") return { held: false };
    if (path === "/api/connectors/catalog") return { configured: true, mode: "managed", broker: "flux", fluxConfigured: true, fluxBrokerEnabled: true, source: "api", cards: [app], total: 1, allApps: true };
    throw Error("No external sign-in during this test");
  });
  const authorizations = () => api.mock.calls.filter(([path]) => path.endsWith("/authorize")).map(([path, init]) => [path, JSON.parse(init.body)]);
  try {
    mount(createElement<{ embedded?: boolean }>(PluginsPanel, { embedded: true }));
    await settle();
    const reconnect = document.querySelector<HTMLButtonElement>('[aria-label="Reconnect work for Gmail"]');
    expect(reconnect?.disabled).toBe(false);
    act(() => reconnect!.click());
    await settle();
    expect(document.querySelector('[aria-label="Reconnect home for Gmail"]')).toBeNull();
    expect(document.querySelector<HTMLInputElement>("form input")?.value).toBe("work");
    expect(authorizations()).toEqual([]);
    act(() => document.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click());
    await settle();
    expect(authorizations()).toEqual([["/api/connectors/gmail/authorize", { alias: "work", reconnect: "second" }]]);
  } finally {
    restore();
    localStorage.clear();
  }
});
