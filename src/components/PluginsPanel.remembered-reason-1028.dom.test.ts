// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// murage #29: while the list an earlier launch saved is on screen and Connected apps could not be reached, the page says why and
// keeps the button that repairs it. Entry point: the mounted PluginsPanel over the real preload; only the HTTP boundary is a fixture.
import { createElement as h, act } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { en } from "../locales";
import { initialState } from "../state/store";

const stub = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn(), key: true }));
vi.mock("@/state/store", async original => ({
  ...await original<typeof import("../state/store")>(), api: stub.api,
  useStore: () => ({ state: { ...initialState, config: { flux: { configured: stub.key }, composio: { configured: false } } }, dispatch: stub.dispatch }),
}));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => true }));
let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); });
beforeEach(() => { vi.resetModules(); stub.api.mockReset(); stub.dispatch.mockReset(); stub.key = true; });

const REMEMBERED = /Showing the previous account inventory/;
const buttons = () => [...document.querySelectorAll("button")];
async function open(catalog: Record<string, unknown>, connected: Record<string, unknown> = { configured: false, services: {}, inventoryScope: null }) {
  localStorage.setItem("murage-connected-apps", JSON.stringify({ at: 1, scope: "0123456789abcdef", services: { gmail: { connected: true, accounts: [{ id: "acct-a1", status: "ACTIVE" }] } } }));
  stub.api.mockImplementation((path: string) => {
    if (path.startsWith("/api/connectors/connected")) return Promise.resolve(connected);
    if (path === "/api/connectors/catalog/cached") return Promise.resolve({ held: false });
    if (path.startsWith("/api/connectors/catalog")) return Promise.resolve({ configured: false, mode: "unavailable", source: "api", cards: [], total: 0, allApps: true, fluxBrokerEnabled: true, ...catalog });
    if (path === "/api/connectors/recovery/retry") return Promise.resolve({ reconnected: false });
    return Promise.reject(new Error(`unexpected panel request: ${path}`));
  });
  const { PluginsPanel } = await import("./PluginsPanel");
  mount(h<{ embedded?: boolean }>(PluginsPanel, { embedded: true }));
  await settle();
  act(() => buttons().find(node => /Refresh connections/.test(node.textContent ?? ""))!.click());
  await settle();
  expect(document.body.textContent).toMatch(REMEMBERED);
}
const press = async (label: string) => { const button = buttons().find(node => node.textContent === label); expect(button, label).toBeTruthy(); act(() => button!.click()); await settle(); };

it("another computer took over: the remembered list says so, and Reconnect here asks for it back", async () => {
  await open({ fluxConfigured: true, migration: { state: "none", legacyUntil: null, tokenError: "token_taken_over" } });
  expect(document.body.textContent).toContain(en["connectedApps.flux.takenOver"]);
  await press(en["connectedApps.flux.reconnect"]);
  expect(stub.api).toHaveBeenCalledWith("/api/connectors/recovery/retry", { method: "POST" });
});

it("Flux Router refused the key: the remembered list says so and opens Settings", async () => {
  await open({ fluxConfigured: true, migration: { state: "none", legacyUntil: null, tokenError: "flux_key_expired" } });
  expect(document.body.textContent).toContain(en["connectedApps.flux.tokenReconnect"]);
  await press(en["connectedApps.flux.openSettings"]);
  expect(stub.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "models" });
});

it("Flux Router cannot be reached: the remembered list says so and Try again asks again", async () => {
  await open({ fluxConfigured: true });
  expect(document.body.textContent).toContain(en["connectedApps.flux.unreachable"]);
  await press(en["connectedApps.flux.retry"]);
  expect(stub.api).toHaveBeenCalledWith("/api/connectors/catalog?retry=1");
});

it("no Flux Router key any more: the remembered list says what to do and opens Settings", async () => {
  stub.key = false;
  await open({ fluxConfigured: false });
  expect(document.body.textContent).toContain(en["connectedApps.flux.tokenReconnect"]);
  await press(en["connectedApps.flux.openSettings"]);
  expect(stub.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "models" });
});

it("the system keychain cannot be read: the page names that alone, never a missing key", async () => {
  stub.key = false;
  await open({ fluxConfigured: false }, { configured: false, credentialStore: "unavailable", credentialStoreCause: "locked", services: {} });
  expect(document.body.textContent).toMatch(/keychain is locked/);
  expect(document.body.textContent).not.toContain(en["connectedApps.flux.tokenReconnect"]);
});
