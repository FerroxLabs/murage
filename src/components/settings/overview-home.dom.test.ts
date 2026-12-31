// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// The Overview as a page (settings-page-2 DESIGN.md section 8), through the page file the Settings shell mounts: who gets
// it, that it says only what is so, and where each line leads for each kind of caller.
import "@/lib/settings-copy";
import { act, createElement } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cloudSectionBlocked } from "@/lib/cloud-settings";
import { SETTINGS_PAGE_SWITCH } from "@/lib/settings-new-pages";
import { SECTION_PAGES } from "@/lib/settings-pages";
import { browsableBots } from "@/lib/settings-shell-bots";
import type { AppSettingsSection } from "@/lib/settings-sections";
import { cleanup, installDOMHarness, mount } from "@/testing/dom-harness";

const store = vi.hoisted(() => ({ state: {} as Record<string, unknown>, answers: {} as Record<string, unknown>, asked: [] as string[], sent: [] as Array<Record<string, unknown>>, update: null as unknown, reconnect: [] as object[], reconnectRead: true }));
vi.mock("@/state/store", async (load) => ({
  ...(await load<object>()),
  useStore: () => ({ state: store.state, dispatch: (action: Record<string, unknown>) => { store.sent.push(action); }, refreshInstances: async () => {} }),
  useStoreIfAny: () => ({ state: store.state }),
  api: async (path: string) => { store.asked.push(path); if (path in store.answers) return store.answers[path]; throw new Error("not in this fixture"); },
}));
vi.mock("@/lib/updater", () => ({ useUpdaterState: () => store.update }));
vi.mock("../ReconnectAppsBanner", async (load) => ({ ...(await load<object>()), useReconnectLine: () => ({ apps: store.reconnect, read: store.reconnectRead }) }));
const { default: OverviewPage } = await import("./pages/OverviewPage");

const engine = (driverKind: string, displayName: string, snapshot: object = {}) => ({
  instanceId: driverKind, driverKind, displayName, enabled: true, cli: driverKind, cliDefault: driverKind,
  snapshot: { state: "available", authenticated: true, billing: "subscription", ...snapshot }, models: { default: "m", options: [{ id: "m", label: "M" }] },
});
const bot = (id: string, instanceId: string, extra: object = {}) => ({ id, name: id, color: "blue", tasks: [], threadId: `t-${id}`, modelSelection: { instanceId, model: "m" }, ...extra });
const device = { id: "a", name: "Phone", createdAt: 1, lastSeenAt: 2, cloudDesktopAccess: false };
const phone = (extra: object = {}) => ({ enabled: true, keepAwake: false, port: 1, pairing: null, devices: [device], connectedDeviceIds: [], addresses: [], lan: null, browser: null, remoteAccess: { on: true, desired: true, url: null, available: true, reason: null, problem: null }, lanPairing: { on: false, chosen: true, mode: null }, ...extra });
const update = { onState: () => () => {}, install: vi.fn(async () => {}) };

const surface = vi.hoisted(() => ({ computer: true as boolean | undefined }));
vi.mock("@/lib/surface", async (load) => ({ ...(await load<object>()), knownComputer: () => surface.computer }));
afterEach(() => { surface.computer = true; });

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  localStorage.setItem(SETTINGS_PAGE_SWITCH, "on");
  update.install.mockClear();
  Object.assign(store, { asked: [], sent: [], update: { status: "idle" }, reconnect: [], reconnectRead: true });
  store.state = {
    config: {}, selectedId: "Bear", instances: [engine("fuigoAgent", "Fuigo"), engine("claudeAgent", "Claude"), engine("grokAgent", "Grok")],
    bots: [bot("Sable", "fuigoAgent"), bot("Moss", "claudeAgent", { busy: true }), bot("Bear", "grokAgent"), bot("Pip", "claudeAgent"), bot("Gone", "grokAgent", { hidden: true })],
  };
  store.answers = {
    "/api/provider-connections": { connections: [], storage: "encrypted" }, "/api/flux-connection": { configured: true, revision: "1", conflict: false, choices: [] },
    "/api/local-models": { servers: [], looked: [], checkedAt: 1 }, "/api/owner/timezone": { timeZone: "Europe/Lisbon" },
    "/api/connectors/connected": { services: { gmail: { connected: true }, slack: { connected: true }, x: { connected: false } } },
  };
});
afterEach(() => { cleanup(); document.body.replaceChildren(); vi.unstubAllGlobals(); localStorage.clear(); });

const wait = () => act(async () => { await new Promise((done) => setTimeout(done, 40)); });
const signOutGrok = () => { store.state = { ...store.state, instances: [engine("fuigoAgent", "Fuigo"), engine("claudeAgent", "Claude"), engine("grokAgent", "Grok", { authenticated: false })] }; };
async function open(props: { desktop?: boolean; cloud?: boolean; mode?: "simple" | "advanced"; phone?: object } = {}) {
  const desktop = props.desktop ?? true;
  // A Murage Cloud window has no bridge to this computer.
  vi.stubGlobal("muragebox", desktop && !props.cloud ? { platform: "darwin", updater: update, companion: { state: async () => props.phone ?? phone() }, startup: { status: async () => ({ login: { openAtLogin: true } }) } } : undefined);
  const view = mount(createElement(OverviewPage, { page: "overview", mode: props.mode ?? "advanced", desktop, cloud: props.cloud ?? false, anchor: null }));
  await wait();
  return { box: view.container, text: () => view.container.textContent ?? "" };
}
const buttons = () => [...document.querySelectorAll<HTMLElement>("[data-settings-home] button")];
const press = async (name: string) => { const button = buttons().find((each) => (each.getAttribute("aria-label") ?? each.textContent ?? "").trim().startsWith(name)); expect(button, name).toBeTruthy(); await act(async () => { button!.click(); }); };

describe("who gets the redrawn page", () => {
  it("the owner's desktop app with the Settings page on", async () => {
    expect((await open()).box.querySelector("[data-settings-home]")).not.toBeNull();
  });
  it("with the switch off, today's page stands", async () => {
    localStorage.setItem(SETTINGS_PAGE_SWITCH, "off");
    expect((await open()).box.querySelector("[data-settings-home]")).toBeNull();
  });
  it.each([768, 1024, 1440])("a phone or a browser session never does, at %s wide, and asks nothing for it", async (width) => {
    vi.stubGlobal("innerWidth", width);
    expect((await open({ desktop: false })).box.querySelector("[data-settings-home]")).toBeNull();
    for (const path of ["/api/provider-connections", "/api/flux-connection", "/api/connectors/connected"]) expect(store.asked).not.toContain(path);
  });
});

describe("Needs you", () => {
  it("nothing: only the sentences that were read to be so", async () => {
    const page = await open();
    expect(page.text()).toContain("Nothing needs you");
    for (const line of ["The accounts your bots use need nothing from you.", "No connected app has to be connected again.", "Murage knows of no newer version."]) expect(page.text()).toContain(line);
    cleanup();
    store.update = { status: "idle", staleCheckSince: 1 };
    store.reconnectRead = false; delete store.answers["/api/provider-connections"];
    const unsure = await open();
    for (const line of ["The accounts your bots use", "No connected app has", "Murage knows of no newer version"]) expect(unsure.text()).not.toContain(line);
  });
  it("an account a bot uses, never an archived bot's, and both sign-in links lead to AI subscriptions", async () => {
    signOutGrok();
    const page = await open();
    expect(page.text()).toContain("Needs you · 1");
    expect(page.text()).toContain("Grok needs you to sign in");
    expect(page.text()).toContain("Bear's usual model is Grok.");
    expect(page.text()).not.toContain("Gone");
    const links = [...page.box.querySelectorAll<HTMLButtonElement>('button[aria-label="Sign in to Grok"]')];
    expect(links).toHaveLength(2);
    for (const link of links) await act(async () => link.click());
    expect(store.sent).toEqual(links.map(() => ({ type: "toggleAppSettings", open: true, section: "subscriptions" })));
  });
  it("opens API keys from both actions for a refused named key", async () => {
    store.state = { ...store.state, bots: [bot("Bear", "grokAgent", { modelSelection: { instanceId: "grokAgent", model: "m", connectionId: "key-1" } })] };
    store.answers["/api/provider-connections"] = { storage: "encrypted", connections: [{
      id: "key-1", preset: "openai", label: "Work key", enabled: true, configured: true, keyRejected: true,
      catalog: { connectionId: "key-1", models: [], stale: false, assurance: "catalog-only" },
    }] };
    const page = await open();
    expect(page.text()).toContain("Key refused. Open API keys to replace it.");
    const links = [...page.box.querySelectorAll<HTMLButtonElement>('button[aria-label="Open Work key"]')];
    expect(links).toHaveLength(2);
    for (const link of links) await act(async () => link.click());
    expect(store.sent).toEqual(links.map(() => ({ type: "toggleAppSettings", open: true, section: "providers", anchor: "replace-key-1" })));
  });
  it("apps signed out, a phone link that stopped, and an update that is ready", async () => {
    store.reconnect = [{ slug: "gmail", label: "Gmail", accounts: [] }, { slug: "slack", label: "Slack", accounts: [] }];
    store.update = { status: "downloaded", version: "1.0.30", installMode: "restart" };
    const page = await open({ phone: phone({ remoteAccess: { on: false, desired: true, url: null, available: true, reason: "conflict", problem: "x" } }) });
    expect(page.text()).toContain("Needs you · 3");
    expect(page.text()).toContain("2 apps need to be connected again");
    expect(page.text()).toContain("An account of Gmail and Slack is no longer signed in.");
    await press("Show them");
    expect(store.sent.at(-1)).toMatchObject({ section: "connections" });
    await press("Open Your phone");
    expect(store.sent.at(-1)).toMatchObject({ section: "companion" });
    expect(update.install).not.toHaveBeenCalled();
    await press("Update");
    expect(update.install).toHaveBeenCalledTimes(1);
  });
  it("an update that is not ready here opens its own page instead of restarting", async () => {
    store.update = { status: "downloaded", version: "1.0.30", installMode: "handoff" };
    const page = await open();
    expect(page.text()).not.toContain("Murage restarts");
    await press("Open About");
    expect(store.sent).toEqual([{ type: "toggleAppSettings", open: true, section: "about", anchor: "updates-heading" }]);
    expect(update.install).not.toHaveBeenCalled();
  });
  it("a phone that is switched off is not a problem", async () => {
    expect((await open({ phone: phone({ enabled: false }) })).text()).toContain("Nothing needs you");
  });
});

it("says who pays for each account, and counts only what is connected", async () => {
  const text = (await open()).text();
  expect(text).toContain("Flux credit");
  expect(text).toContain("Your subscription");
  expect(text).toContain("2 connected");
  expect(text).toContain("1 paired");
  expect(text).toContain("Lisbon");
  expect(text).not.toMatch(/\bfree\b/i);
});

describe("One bot's settings", () => {
  it("the bot the owner came from first, then the roster; the count is the roster's and no archived bot is shown", async () => {
    await open();
    const bots = buttons().slice(-3).map((each) => (each.textContent ?? "").trim());
    expect(bots).toEqual(["BearThe chat you were in", "MossWorking now", "PipUsual model: Claude"]);
    store.state = { ...store.state, bots: [bot("Moss", "fuigoAgent", { modelSelection: { instanceId: "fuigoAgent", model: "ollama::llama" } })] };
    store.answers["/api/local-models"] = { servers: [{ id: "ollama", status: "running", address: "http://127.0.0.1:11434/v1", models: [{ id: "ollama::llama" }] }] };
    const local = (await open()).text();
    expect(buttons().at(-1)?.textContent?.trim()).toBe("Mosshttp://127.0.0.1:11434");
    expect(local).not.toContain("Usually runs on: This computer");
    expect(local).not.toContain("Usual model: This computer");
  });
  it("counts the roster", async () => {
    const page = await open();
    expect(page.text()).toContain(`All ${browsableBots((store.state as { bots: never[] }).bots).length} bots`);
    expect(page.text()).not.toContain("Gone");
    await press("Moss");
    expect(store.sent).toEqual([{ type: "toggleSettings", open: true, botId: "Moss" }]);
  });
  it("without a bot there is no such part", async () => {
    store.state = { ...store.state, bots: [], selectedId: null };
    expect((await open()).text()).not.toContain("One bot's settings");
  });
});

describe("every line leads only where this window may go", () => {
  const follow = async () => { for (const button of buttons()) await act(async () => { button.click(); }); return store.sent.filter((each) => each.type === "toggleAppSettings").map((each) => each.section as AppSettingsSection); };
  it("a Murage Cloud window: to no page or action of this computer, and it reads no account", async () => {
    signOutGrok();
    store.update = { status: "downloaded", version: "1.0.30", installMode: "restart" };
    const page = await open({ cloud: true });
    expect(page.text()).not.toContain("Sign in");
    expect(page.text()).not.toContain("Murage restarts");
    for (const path of ["/api/provider-connections", "/api/flux-connection", "/api/local-models"]) expect(store.asked).not.toContain(path);
    const led = await follow();
    expect(led.length).toBeGreaterThan(5);
    expect(led.filter((id) => cloudSectionBlocked(id, true))).toEqual([]);
    expect(store.sent.some((each) => each.anchor === "startup-heading")).toBe(false);
  });
  it("Simple: only to pages Simple has", async () => {
    await open({ mode: "simple" });
    const simple = new Set<string>(SECTION_PAGES.filter((each) => each.simple).map((each) => each.id));
    const led = await follow();
    expect(led.length).toBeGreaterThan(3);
    expect(led.filter((id) => !simple.has(id) && id !== "browseBots")).toEqual([]);
  });
});

describe("a fact that was not read is not said", () => {
  it("accounts that could not be read are no all clear", async () => {
    delete store.answers["/api/provider-connections"];
    const page = await open();
    expect(page.text()).not.toContain("Nothing needs you");
    expect(page.text()).toContain("No connected app has to be connected again.");
  });
  it("the check of the connected apps must have answered", async () => {
    store.reconnectRead = false;
    const page = await open();
    expect(page.text()).not.toMatch(/Nothing needs you|No connected app has/);
  });
  it("a bot on a stopped local server ends the all clear", async () => {
    store.state = { ...store.state, bots: [bot("Moss", "fuigoAgent", { modelSelection: { instanceId: "fuigoAgent", model: "ollama::llama" } })] };
    expect((await open()).text()).not.toMatch(/Nothing needs you|need nothing from you/);
  });
  it("a Cloud window says nothing about accounts it cannot read", async () => {
    expect((await open({ cloud: true })).text()).not.toMatch(/Nothing needs you|need nothing from you/);
  });
  it("devices are counted only while phone access can name them", async () => {
    expect((await open({ phone: phone({ enabled: false, devices: [] }) })).text()).not.toContain("paired");
    cleanup();
    expect((await open({ phone: phone({ devices: [], error: "the companion is not responding" }) })).text()).not.toContain("0 paired");
  });
});

it("R3 a Cloud-paired phone is not the computer", async () => {
  surface.computer = false;
  const page = await open({});
  expect(page.box.querySelector("[data-settings-home]")).toBeNull();
});

it.each(["Bedrock", "Vertex"])("R3 Overview shows the payer of %s beside Claude", async (name) => {
  store.state.instances = [engine("claudeAgent", "Claude"), { ...engine("claudeAgent", name, { billing: "metered" }), instanceId: "second" }];
  store.state.bots = [bot("Bear", "second")];
  const text = (await open()).text();
  expect(text).toContain(name + "Your key");
  expect(text).toContain("ClaudeYour subscription");
});

it.each([
  ["cloud flag", "running", [{ id: "ollama::small", cloud: true }]],
  ["missing model", "running", [{ id: "ollama::other" }]],
  ["stopped host", "not-answering", [{ id: "ollama::small" }]],
] as const)("R3 Overview checks the selected server and model (%s)", async (_why, status, models) => {
  store.state.bots = [bot("Bear", "fuigoAgent", { modelSelection: { instanceId: "fuigoAgent", model: "ollama::small" } })];
  store.answers["/api/local-models"] = { servers: [
    { id: "ollama", address: "http://127.0.0.1:11434/v1", status, models },
    { id: "vllm", address: "http://127.0.0.1:8000/v1", status: "running", models: [{ id: "vllm::small" }] },
  ] };
  const text = (await open()).text();
  expect(text).not.toMatch(/nothing to pay|Usually runs on: This computer/i);
  if (status !== "running" || _why === "missing model") expect(text).not.toContain("Nothing needs you");
});

it("R4 Overview names the selected alias server after restart beside an unrelated LAN server", async () => {
  store.state.bots = [bot("Bear", "fuigoAgent", { modelSelection: { instanceId: "fuigoAgent", model: "ollama::small" } })];
  store.answers["/api/local-models"] = { servers: [
    { id: "ollama", address: "http://127.0.0.1:11434/v1", status: "running", models: [{ id: "ollama::small" }] },
    { id: "vllm", address: "http://192.168.1.20:8000/v1", status: "running", models: [] },
  ] };
  const text = (await open()).text();
  expect(text).not.toMatch(/runs here|nothing to pay|usually runs on: this computer|\bfree\b/i);
  expect(text).toContain("http://127.0.0.1:11434Ready");
  expect(text).not.toContain("192.168.1.20");
});

it.each([null, { status: "checking" }])("R3 Nothing needs you waits for the updater (%j)", async (pending) => {
  store.update = pending;
  expect((await open()).text()).not.toContain("Nothing needs you");
});

it("R4 Overview metered compatible server without an owner key", async () => {
  store.state.instances = [engine("openai-compat", "Compatible", { billing: "metered" })];
  store.answers["/api/local-models"] = { servers: [{ id: "ollama", status: "running", address: "http://127.0.0.1:11434/v1", models: [{ id: "ollama::small" }] }] };
  const page = await open();
  expect(page.text()).toContain("CompatibleReady");
  expect(page.text()).not.toMatch(/your key/i);
});
