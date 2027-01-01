// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// DESIGN-CHANTOKEN-1216, the paired Cloud window (murage-home:) through the shipped Settings window and the real api() client.
// Astra 1: Settings, Messaging apps draws the real Telegram, Slack, Discord and WhatsApp cards there (not the on-your-computer stub),
// so the owner sees Save keys, and a Slack save reaches the home as one PATCH /api/config, never this computer's bridge.
// Astra 2: a 503 DATABASE_BUSY answer to that PATCH is never sent again by api() (each repeat would ask the owner to confirm again).
// Only the network (fetch), the store's state, the surface answer, the origin and a deliberately present bridge are fixtures.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../../testing/dom-harness";
import { initialState, reducer, type Action } from "@/state/store";
import { resetSettingsModeForTest, setSettingsMode } from "@/lib/settings-mode";
import { LazyOverlay } from "../LazyOverlay";
import { SettingsModal } from "../SettingsModal";
import { SlackSettings } from "../SlackSettings";
import { DiscordSettings } from "../DiscordSettings";

const fixture = vi.hoisted(() => ({ state: {} as typeof initialState, dispatch: vi.fn<(action: Action) => void>(), desktop: false as boolean, cloud: true }));
// The store's state is a fixture; api() is the real client, so every request below is a real fetch.
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }),
  useStoreSelector: <T,>(select: (state: typeof initialState) => T) => select(fixture.state),
}));
vi.mock("@/lib/use-surface", () => ({ useSurfaceState: () => ({ desktop: fixture.desktop, confirmed: true }), useDesktopSurface: () => fixture.desktop }));
// isCloudHome too: in the paired window api() reads /api/config again after a settings write (store.tsx), as it does there.
vi.mock("@/lib/cloud-workspace", async (original) => ({ ...await original<typeof import("@/lib/cloud-workspace")>(), isCloudOrigin: () => fixture.cloud, isCloudHome: () => fixture.cloud }));

const APP = "xapp-route-canary-3d1a", BOT = "xoxb-route-canary-8e2b";
const idle = { state: "idle", configured: false, paired: false, enabled: false, requiresRevoke: false, busy: false, pending: 0, uncertain: 0, rejected: 0, needsReview: 0, error: null, nextRetryAt: null };
const whatsappIdle = { state: "idle", linked: false, enabled: false, busy: false, error: null, blockedReason: null, nextRetryAt: null, pending: 0, uncertain: 0,
  rejected: 0, needsReview: 0, ingressWriteFailed: false, catchUpTruncated: false, number: null, pairing: [],
  settings: { mode: "self-chat", allowFrom: [], groups: { policy: "disabled", allow: [], senders: "members" }, readReceipts: false, quoteReplies: "groups" } };
const STATUS: Record<string, unknown> = {
  "/api/slack/status": { ...idle, appConfigured: false, botConfigured: false },
  "/api/discord/status": { ...idle, botConfigured: false },
  "/api/telegram/status": { configured: false, enabled: false, paired: false, connecting: false, pending: 0, uncertain: 0 },
};
const BUSY = { error: "The database is busy. Try again in a moment.", code: "DATABASE_BUSY", retryAfterSeconds: 1 };
const net = { calls: [] as Array<{ path: string; method: string; body?: string }>, patch: (): [number, unknown] => [200, {}], configRead: null as Promise<void> | null, whatsappCanUnlink: false };
const DESKTOP_WARNING = "Saving keys needs the Murage desktop app.";
const APPS = ["telegram-settings-title", "slack-settings-title", "discord-settings-title", "whatsapp-settings-title"];

let restore: () => void;
let setCredential: ReturnType<typeof vi.fn>;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  resetSettingsModeForTest();
  setSettingsMode("advanced");
  fixture.desktop = false;
  fixture.cloud = true;
  fixture.state = { ...initialState, bots: [{ id: "fixture-nova", name: "Nova" }] as never, appSettingsOpen: true };
  fixture.dispatch.mockImplementation((action) => { fixture.state = reducer(fixture.state, action); });
  net.calls.length = 0;
  net.patch = () => [200, {}];
  net.configRead = null;
  net.whatsappCanUnlink = false;
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : String((input as { url?: string }).url ?? input);
    const path = raw.startsWith("/") ? raw.split("?")[0] : new URL(raw, "http://fixture.invalid").pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    net.calls.push({ path, method, ...(typeof init?.body === "string" ? { body: init.body } : {}) });
    if (method === "GET" && path === "/api/whatsapp/status") return Response.json(net.whatsappCanUnlink ? { ...whatsappIdle, canUnlink: true } : whatsappIdle);
    if (method === "POST" && path === "/api/whatsapp/unlink") {
      net.whatsappCanUnlink = false;
      return Response.json(whatsappIdle);
    }
    if (path === "/api/config" && method === "GET" && net.configRead) await net.configRead;
    const [status, body] = method === "GET" && path in STATUS ? [200, STATUS[path]] : path === "/api/config" && method === "PATCH" ? net.patch() : [404, { error: "not found" }];
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }));
  setCredential = vi.fn(async () => ({}));
  // A bridge that should never be used from a Cloud window: present on purpose, so a save that reached it fails the test.
  (window as unknown as { muragebox: object }).muragebox = { setCredential };
});
afterEach(async () => {
  cleanup(); await settle();
  delete (window as unknown as { muragebox?: object }).muragebox;
  vi.unstubAllGlobals(); vi.clearAllMocks(); localStorage.clear(); resetSettingsModeForTest();
});

const shell = () => h(LazyOverlay, { name: "settings", kind: "window", covers: "always", onDismiss: vi.fn(), onRetry: vi.fn() }, h(SettingsModal));
const current = () => document.querySelector<HTMLElement>('[data-settings-section][aria-current="page"]')?.dataset.settingsSection;
async function openMessaging() {
  await act(async () => { fixture.dispatch({ type: "toggleAppSettings", open: true, section: "messaging" as never }); });
  cleanup();
  const app = mount(shell());
  await settle();
  expect(current()).toBe("messaging");
  return app;
}
const text = () => document.body.textContent ?? "";
const saveButtons = () => [...document.querySelectorAll("button")].filter((node) => node.textContent === "Save keys");
const patches = () => net.calls.filter((call) => call.path === "/api/config" && call.method === "PATCH");
async function readyField(name: string) {
  return vi.waitFor(() => {
    const field = document.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
    expect(field, name).not.toBeNull();
    expect(field.disabled, name).toBe(false);
    return field;
  });
}
async function type(name: string, value: string) {
  const field = await readyField(name);
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value); field.dispatchEvent(new Event("input", { bubbles: true })); });
}

describe("Astra 1: Settings, Messaging apps in the paired Cloud window draws the real cards", () => {
  it.each([["the surface answers remote", false], ["the surface answers desktop", true]] as const)("%s: no stubs, and Save keys on Slack and Discord", async (_name, desktop) => {
    fixture.desktop = desktop;
    await openMessaging();
    for (const anchor of APPS) {
      await vi.waitFor(() => expect(document.getElementById(anchor), anchor).not.toBeNull());
      expect(document.querySelector(`[data-testid="settings-stub-${anchor}"]`), `${anchor} is its real card`).toBeNull();
    }
    await vi.waitFor(() => expect(saveButtons()).toHaveLength(2));
    for (const name of ["slack-app-token", "slack-bot-token", "discord-bot-token"]) await readyField(name);
    expect(document.querySelector('input[data-setting-control="telegram-settings-title"]'), "Telegram token box").not.toBeNull();
    expect(text()).not.toContain(DESKTOP_WARNING);
    // Opus M3 and the storage lines: the Cloud window never says the keys are kept on this computer.
    expect(text()).toContain("Your token will be stored encrypted on your Cloud home and will not be shown again here.");
    expect(text()).toContain("Stored encrypted on your Cloud home. Saved keys are never shown here; leave a saved key blank to keep it.");
    expect(text()).not.toContain("this computer");
  });

  it("Slack's Save keys sends both tokens to the home as one PATCH through api(), never to this computer", async () => {
    await openMessaging();
    await vi.waitFor(() => expect(saveButtons()).toHaveLength(2));
    await type("slack-app-token", ` ${APP} `); await type("slack-bot-token", BOT);
    const save = saveButtons().find((node) => node.closest("section")?.querySelector('input[name="slack-bot-token"]'))!;
    await act(async () => { save.click(); }); await settle(); await settle();
    await vi.waitFor(() => expect(text()).toContain("Keys saved. Pairing has not started."));
    expect(patches().map((call) => JSON.parse(call.body!))).toEqual([{ slack: { appToken: APP, botToken: BOT } }]);
    expect(setCredential).not.toHaveBeenCalled();
    expect(document.body.innerHTML).not.toContain(BOT);
  });

  it.each(["simple", "advanced"] as const)("%s Settings can unlink an idle WhatsApp link left by Revoke", async (mode) => {
    setSettingsMode(mode);
    net.whatsappCanUnlink = true;
    await openMessaging();
    const card = () => document.getElementById("whatsapp-settings-name")?.closest("section");
    const button = (label: string) => [...(card()?.querySelectorAll("button") ?? [])].find((item) => item.textContent === label);
    await vi.waitFor(() => expect(card()?.querySelector('[role="status"]')?.textContent).toBe("Not linked"));
    if (mode === "simple") {
      const setup = card()!.querySelector<HTMLButtonElement>("[data-setup-area-button]")!;
      await act(async () => { setup.click(); });
    }
    expect(button("Unlink")?.disabled).toBe(false);
    await act(async () => { button("Unlink")!.click(); });
    expect(card()?.querySelector('[role="alertdialog"]')?.textContent).toContain("The saved link is removed from your Cloud home");
    const unlinkRequests = () => net.calls.filter(({ path }) => path === "/api/whatsapp/unlink");
    expect(unlinkRequests()).toEqual([]);
    await act(async () => { button("Yes, unlink")!.click(); });
    await vi.waitFor(() => {
      expect(button("Unlink")).toBeUndefined();
      expect(button("Yes, unlink")).toBeUndefined();
    });
    expect(unlinkRequests()).toEqual([{ path: "/api/whatsapp/unlink", method: "POST", body: "{}" }]);
  });

  it("this computer's window still draws its cards and keeps the bridge path", async () => {
    fixture.desktop = true; fixture.cloud = false;
    await openMessaging();
    await vi.waitFor(() => expect(saveButtons()).toHaveLength(2));
    for (const anchor of APPS) expect(document.querySelector(`[data-testid="settings-stub-${anchor}"]`), anchor).toBeNull();
    expect(text()).toContain("Your token will be stored encrypted on this computer and will not be shown again here.");
    expect(text()).not.toContain("your Cloud home");
  });

  it("a phone (not this computer, not the Cloud window) still sees the stubs", async () => {
    fixture.desktop = false; fixture.cloud = false;
    await openMessaging();
    for (const anchor of APPS) await vi.waitFor(() => expect(document.querySelector(`[data-testid="settings-stub-${anchor}"]`), anchor).not.toBeNull());
    expect(saveButtons()).toHaveLength(0);
  });
});

describe.each([
  { name: "Slack", render: () => h(SlackSettings), field: "slack-bot-token" },
  { name: "Discord", render: () => h(DiscordSettings), field: "discord-bot-token" },
])("Astra 2: $name, a busy home (503 DATABASE_BUSY) through the real api()", ({ render, field }) => {
  it("the credential PATCH is sent once, never repeated, and the card says the save is unconfirmed", async () => {
    net.patch = () => [503, BUSY];
    mount(render()); await settle(); await settle();
    await vi.waitFor(() => expect(saveButtons()).toHaveLength(1));
    await type(field, BOT);
    await act(async () => { saveButtons()[0].click(); }); await settle();
    // api() repeats a busy PATCH after its Retry-After (1 s here); wait past it.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_600)); }); await settle();
    expect(patches(), "sent once, never replayed").toHaveLength(1);
    await vi.waitFor(() => expect(text()).toContain("We couldn't check whether your credentials were saved. Refresh status before trying again."));
    expect(text()).not.toContain("Confirm this change to save your credentials.");
    expect(setCredential).not.toHaveBeenCalled();
    expect(patches()).toHaveLength(1);
  });
});

describe.each([
  { name: "Slack", render: () => h(SlackSettings), field: "slack-bot-token" },
  { name: "Discord", render: () => h(DiscordSettings), field: "discord-bot-token" },
])("Astra 1216 M2: $name, a confirmed save whose follow-up read of /api/config is slow", ({ render, field }) => {
  it("stops asking the owner to confirm once the PATCH is answered, while api()'s read of /api/config is still open", async () => {
    let release!: () => void;
    net.configRead = new Promise<void>((resolve) => { release = resolve; });
    mount(render()); await settle(); await settle();
    await vi.waitFor(() => expect(saveButtons()).toHaveLength(1));
    await type(field, BOT);
    await act(async () => { saveButtons()[0].click(); }); await settle();
    await vi.waitFor(() => expect(net.calls.some((call) => call.path === "/api/config" && call.method === "GET"), "the follow-up read is open").toBe(true));
    await settle();
    expect(patches()).toHaveLength(1);
    expect(text()).not.toContain("Confirm this change to save your credentials.");
    await act(async () => { release(); }); await settle(); await settle();
    await vi.waitFor(() => expect(text()).toContain("Keys saved. Pairing has not started."));
    expect(text()).not.toContain("Confirm this change to save your credentials.");
  });
});

it("keeps an unsaved Discord token when search opens the earlier Slack setup row", async () => {
  fixture.desktop = true;
  fixture.cloud = false;
  setSettingsMode("simple");
  const app = await openMessaging();
  const field = () => document.querySelector<HTMLInputElement>('input[name="discord-bot-token"]');
  const setup = () => document.querySelector<HTMLButtonElement>("#discord-settings-title [data-setup-area-button]");
  await vi.waitFor(() => expect(setup()).not.toBeNull());
  await act(async () => { setup()!.click(); });
  await type("discord-bot-token", "unsaved fixture");
  expect(field()?.value).toBe("unsaved fixture");
  const search = document.querySelector<HTMLInputElement>("#settings-search")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "Private Slack app setup");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const result = () => document.querySelector<HTMLButtonElement>('[data-settings-result="channels.slack-setup"]');
  await vi.waitFor(() => expect(result()).not.toBeNull());
  await act(async () => { result()!.click(); });
  app.rerender(shell());
  await vi.waitFor(() => expect(document.getElementById("slack-app-setup-heading")).not.toBeNull());
  expect(field()?.value).toBe("unsaved fixture");
  expect(patches()).toEqual([]);
});
