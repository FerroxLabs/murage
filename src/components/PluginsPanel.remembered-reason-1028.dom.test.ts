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
async function open(catalog: Record<string, unknown>, connected: Record<string, unknown> | Error = { configured: false, services: {}, inventoryScope: null }) {
  localStorage.setItem("murage-connected-apps", JSON.stringify({ at: 1, scope: "0123456789abcdef", services: { gmail: { connected: true, accounts: [{ id: "acct-a1", status: "ACTIVE" }] } } }));
  stub.api.mockImplementation((path: string) => {
    if (path.startsWith("/api/connectors/connected")) return connected instanceof Error ? Promise.reject(connected) : Promise.resolve(connected);
    if (path === "/api/connectors/catalog/cached") return Promise.resolve({ held: false,
      ...(connected instanceof Error ? {} : { credentialStoreCause: connected.credentialStoreCause }),
    });
    if (path.startsWith("/api/connectors/catalog")) return Promise.resolve({ configured: false, mode: "unavailable", source: "api", cards: [], total: 0, allApps: true, fluxBrokerEnabled: true, ...catalog });
    if (path === "/api/connectors/recovery/retry") return Promise.resolve({ reconnected: false });
    return Promise.reject(new Error(`unexpected panel request: ${path}`));
  });
  const { PluginsPanel } = await import("./PluginsPanel");
  mount(h<{ embedded?: boolean }>(PluginsPanel, { embedded: true }));
  await settle();
  if (stub.key) {
    await press(document.querySelector<HTMLButtonElement>('button[data-setting-control="connections-heading"]')!.textContent!);
  }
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
  expect(document.body.textContent).toContain("Connected apps can't be reached right now");
  await press(en["connectedApps.flux.retry"]);
  expect(stub.api).toHaveBeenCalledWith("/api/connectors/catalog?retry=1");
});

it("no Flux Router key any more: the remembered list says what to do and opens Settings", async () => {
  stub.key = false;
  await open({ fluxConfigured: false });
  expect(document.body.textContent).toContain(en["connectedApps.flux.tokenReconnect"]);
  await press(en["connectedApps.flux.legacyConnect"]);
  expect(stub.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "models", anchor: "flux-router-key" });
  expect(stub.api.mock.calls.map(([path]) => path)).toEqual(["/api/connectors/catalog/cached"]);
});

it("the system keychain cannot be read: the page names that alone, never a missing key", async () => {
  stub.key = false;
  await open({ fluxConfigured: false }, { configured: false, credentialStore: "unavailable", credentialStoreCause: "locked", services: {} });
  expect(document.body.textContent).toMatch(/keychain is locked/);
  expect(document.body.textContent).not.toContain(en["connectedApps.flux.tokenReconnect"]);
  expect(buttons().some(node => node.textContent === en["connectedApps.flux.legacyConnect"])).toBe(false);
  expect(stub.api.mock.calls.map(([path]) => path)).toEqual(["/api/connectors/catalog/cached"]);
});

const ready = { configured: true, fluxBrokerEnabled: true, broker: "flux", fluxConfigured: true, mode: "managed" };

it("Refresh uses the sign-in refusal on the current list even when the catalog was working", async () => {
  await open(ready, { ...ready, configured: false, migration: { state: "none", tokenError: "token_taken_over" } });
  expect(document.body.textContent).toContain(en["connectedApps.flux.takenOver"]);
  expect(buttons().some(button => button.textContent === en["connectedApps.flux.reconnect"])).toBe(true);
});

it.each([[401, "didn't accept this computer's sign-in"], [429, "too many requests"], [502, "aren't answering"], [0, "couldn't reach"]] as const)(
  "inventory failure %i gives a safe reason and next step after a good catalog", async (status, line) => {
    await open(ready, Object.assign(new Error("private upstream detail"), { status }));
    expect(document.body.textContent).toContain(line);
    expect(document.body.textContent).not.toContain("private upstream detail");
    if (status === 401) {
      await press(en["connectedApps.flux.reconnect"]);
      expect(stub.api).toHaveBeenCalledWith("/api/connectors/recovery/retry", { method: "POST" });
    }
  });

it("Try again sends an owner refresh for the list too", async () => {
  await open({ fluxConfigured: true });
  stub.api.mockClear();
  await press(en["connectedApps.flux.retry"]);
  expect(stub.api).toHaveBeenCalledWith("/api/connectors/connected?force=1&click=1");
});

it("Disconnect from the remembered list requests only that account and explains a refusal", async () => {
  await open({ fluxConfigured: true });
  await press("Connected 1");
  vi.spyOn(window, "confirm").mockReturnValue(true);
  stub.api.mockRejectedValueOnce(Object.assign(new Error("private upstream detail"), { status: 403 }));
  await press("Disconnect");
  expect(stub.api).toHaveBeenCalledWith("/api/connectors/gmail/accounts/acct-a1", { method: "DELETE" });
  expect(buttons().filter(button => button.textContent === "Disconnect")).toHaveLength(1);
  expect(document.querySelector('[role="alert"]')?.textContent ?? "").toMatch(/disconnect.*sign-in.*Settings/i);
  expect(document.body.textContent).not.toContain("private upstream detail");
});

it("a second sign-in rejection offers recovery without claiming to know which computer signed in", async () => {
  await open({ fluxConfigured: true, migration: { state: "none", tokenError: "token_taken_over" } });
  const before = document.body.textContent;
  await press(en["connectedApps.flux.reconnect"]);
  expect([before?.includes("Another computer signed in"), document.body.textContent]).toEqual([false, expect.stringContaining("couldn't reconnect")]);
});

it("a server still checking its own saved list does not call it current", async () => {
  await open(ready, { ...ready, known: true, revalidating: true, services: { calendar: { connected: true } } });
  expect(document.body.textContent).toContain("still checking");
});

it("one recovery action retries both the unavailable connections and featured-only list", async () => {
  await open({ fluxConfigured: true, source: "curated", reason: "network" });
  expect(buttons().filter(b => /^(Retry|Try again)$/.test(b.textContent ?? "")).map(b => b.textContent)).toEqual(["Try again"]);
  expect(document.body.textContent).toContain("Connected apps can't be reached right now");
  expect(document.body.textContent).toContain("You see the featured apps only. Murage keeps trying.");
  expect(document.body.textContent).not.toContain("Check your internet connection.");
  stub.api.mockClear();
  await press("Try again");
  expect(stub.api).toHaveBeenCalledWith("/api/connectors/connected?force=1&click=1");
  expect(stub.api).toHaveBeenCalledWith("/api/connectors/catalog?retry=1");
});

it("A saved connection during an outage cannot be called verified", async () => {
  await open({ fluxConfigured: true });
  await press("Connected 1");
  expect(document.body.textContent).toContain("Couldn't check");
  expect(buttons().some(button => button.textContent === "Disconnect")).toBe(true);
});

it("desktop Reconnect refreshes the list after cleanup without another mint", async () => {
  const reconnectConnectedApps = vi.fn().mockResolvedValue({ outcome: "completed", reason: "cleanup_completed", reconnected: false });
  vi.stubGlobal("muragebox", { reconnectConnectedApps });
  try {
    await open({ fluxConfigured: true, migration: { state: "none", tokenError: "token_taken_over" } });
    stub.api.mockClear();
    await press(en["connectedApps.flux.reconnect"]);
    expect(reconnectConnectedApps).toHaveBeenCalledOnce();
    expect(document.body.textContent).not.toContain("couldn't reconnect");
    expect(stub.api).toHaveBeenCalledWith("/api/connectors/catalog?retry=1");
    expect(stub.api).toHaveBeenCalledWith("/api/connectors/connected?force=1");
  } finally { vi.unstubAllGlobals(); }
});
