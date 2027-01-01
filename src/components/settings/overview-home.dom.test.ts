// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// The Overview as a page (settings-page-2 DESIGN.md section 8), through the page file the Settings shell mounts: who gets
// it, that it says only what is so, and where each line leads for each kind of caller.
import "@/lib/settings-copy";
import { act, createElement, useState } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cloudSectionBlocked } from "@/lib/cloud-settings";
import { SETTINGS_PAGE_SWITCH } from "@/lib/settings-new-pages";
import { SECTION_PAGES } from "@/lib/settings-pages";
import { applyWaitingSummary, resetWaiting } from "@/lib/memory-review";
import { resetEngineHealthForTests } from "../today/use-engine-health";
import { browsableBots } from "@/lib/settings-shell-bots";
import type { AppSettingsSection } from "@/lib/settings-sections";
import { sw as settingsWord } from "@/lib/settings-words";
import { cleanup, installDOMHarness, mount } from "@/testing/dom-harness";

const store = vi.hoisted(() => ({ state: {} as Record<string, unknown>, answers: {} as Record<string, unknown>, asked: [] as string[], sent: [] as Array<Record<string, unknown>>, update: null as unknown, reconnect: [] as object[], reconnectRead: true as boolean | undefined, capabilities: {} as object }));
vi.mock("@/state/store", async (load) => ({
  ...(await load<object>()),
  useStore: () => ({ state: store.state, dispatch: (action: Record<string, unknown>) => { store.sent.push(action); }, refreshInstances: async () => {} }),
  useStoreIfAny: () => ({ state: store.state }),
  api: async (path: string, init?: RequestInit) => {
    store.asked.push(path);
    if (path in store.answers) return store.answers[path];
    if (path === "/api/settings/payer/choices" && !init?.body) {
      return { bots: (store.state.bots as { id: string }[]).map(({ id }) => ({ id, confirmed: true, chats: [] })) };
    }
    throw new Error("not in this fixture");
  },
}));
vi.mock("@/lib/updater", () => ({ useUpdaterState: () => store.update }));
vi.mock("../ReconnectAppsBanner", async (load) => ({ ...(await load<object>()), useReconnectLine: () => ({ apps: store.reconnect, read: store.reconnectRead }) }));
vi.mock("../DesktopCapabilities", async (load) => ({ ...(await load<object>()), useDesktopCapabilities: () => ({ capabilities: store.capabilities, ready: true }) }));
const { default: OverviewPage } = await import("./pages/OverviewPage");
const { default: LocalModelsPage } = await import("./pages/LocalModelsPage");
const { settingsFacts, settingsHeadline, SettingsProblemsScope, useSettingsProblems } = await import("./settings-problems");

const engine = (driverKind: string, displayName: string, snapshot: object = {}) => ({
  instanceId: driverKind, driverKind, displayName, enabled: true, cli: driverKind, cliDefault: driverKind,
  snapshot: { state: "available", authenticated: true, billing: "subscription", ...snapshot }, models: { default: "m", options: [{ id: "m", label: "M" }] },
});
const healthy = (id: string, state = "ready") => ({ id, label: id, state, line: "" });
const healthOf = (...engines: object[]) => ({ engines, primary: null, flux: "ok", fluxInfo: { spendPct: 10 }, checkedAt: Date.now() });
const mac = (reasonCode?: string) => ({ host: { platform: "darwin" }, localComputer: { status: reasonCode ? "unavailable" : "ready", reasonCode } });
const bot = (id: string, instanceId: string, extra: object = {}) => ({ id, name: id, color: "blue", tasks: [], threadId: `t-${id}`, modelSelection: { instanceId, model: "m" }, ...extra });
const device = { id: "a", name: "Phone", createdAt: 1, lastSeenAt: 2, cloudDesktopAccess: false };
const phone = (extra: object = {}) => ({ enabled: true, keepAwake: false, port: 1, pairing: null, devices: [device], connectedDeviceIds: [], addresses: [], lan: null, browser: null, remoteAccess: { on: true, desired: true, url: null, available: true, reason: null, problem: null }, lanPairing: { on: false, chosen: true, mode: null }, ...extra });
const startPlan = vi.fn(async () => ({ ok: false, error: "cancelled" }));
const planSignIn = {
  status: async () => ({ providers: [{ provider: "chatgpt", enabled: true, state: "off" }] }),
  start: startPlan,
};
const update = { onState: () => () => {}, check: vi.fn(async () => {}), install: vi.fn(async () => {}) };

const surface = vi.hoisted(() => ({ computer: true as boolean | undefined }));
vi.mock("@/lib/surface", async (load) => ({ ...(await load<object>()), knownComputer: () => surface.computer }));
afterEach(() => { surface.computer = true; });

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  resetWaiting();
  resetEngineHealthForTests();
  localStorage.setItem(SETTINGS_PAGE_SWITCH, "on");
  update.install.mockClear();
  startPlan.mockClear();
  Object.assign(store, { asked: [], sent: [], update: { status: "idle", lastCheckOk: true }, reconnect: [], reconnectRead: true, capabilities: mac() });
  store.state = {
    config: {}, hydrated: true, selectedId: "Bear", instances: [engine("fuigoAgent", "Fuigo"), engine("claudeAgent", "Claude"), engine("grokAgent", "Grok")],
    bots: [bot("Sable", "fuigoAgent"), bot("Moss", "claudeAgent", { busy: true }), bot("Bear", "grokAgent"), bot("Pip", "claudeAgent"), bot("Gone", "grokAgent", { hidden: true })],
  };
  store.answers = {
    "/api/provider-connections": { connections: [], storage: "encrypted" }, "/api/flux-connection": { configured: true, revision: "1", conflict: false, choices: [] },
    "/api/local-models": { servers: [], looked: [], checkedAt: 1 }, "/api/owner/timezone": { timeZone: "Europe/Lisbon" },
    "/api/connectors/connected": { services: { gmail: { connected: true }, slack: { connected: true }, x: { connected: false } } },
    "/api/plan-usage": { accounts: [], serverNow: Date.now(), nextCursor: null, omitted: 0 },
    "/api/engine-health": healthOf(healthy("fuigoAgent"), healthy("claudeAgent"), healthy("grokAgent")),
    "/api/skills?limit=1": { yours: [] },
    "/api/memory/action": { subjects: [], total: 0, later: 0 },
  };
});
afterEach(() => { cleanup(); document.body.replaceChildren(); vi.unstubAllGlobals(); localStorage.clear(); });

const wait = () => act(async () => { await new Promise((done) => setTimeout(done, 40)); });
const signOutGrok = () => { store.state = { ...store.state, instances: [engine("fuigoAgent", "Fuigo"), engine("claudeAgent", "Claude"), engine("grokAgent", "Grok", { authenticated: false })] }; };
async function open(props: { desktop?: boolean; cloud?: boolean; mode?: "simple" | "advanced"; phone?: object } = {}) {
  const desktop = props.desktop ?? true;
  // A Murage Cloud window has no bridge to this computer.
  vi.stubGlobal("muragebox", desktop && !props.cloud ? { platform: "darwin", updater: update, modelSignIn: planSignIn, companion: { state: props.phone && "read" in props.phone ? props.phone.read : async () => props.phone ?? phone() }, startup: { status: async () => ({ login: { openAtLogin: true } }) } } : undefined);
  const view = mount(createElement(OverviewPage, { page: "overview", mode: props.mode ?? "advanced", desktop, cloud: props.cloud ?? false, anchor: null }));
  await wait();
  return { box: view.container, text: () => view.container.textContent ?? "" };
}
const buttons = () => [...document.querySelectorAll<HTMLElement>("[data-settings-home] button")];
const botButtons = (page: HTMLElement) => [...page.querySelectorAll<HTMLElement>("[data-overview-bot-shortcuts] button")];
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
  it("waits for hydration before reading Memory or giving the all-clear", async () => {
    store.state.hydrated = false;
    const page = await open();
    expect(store.asked).not.toContain("/api/memory/action");
    expect(page.text()).toContain("Checking…");
    expect(page.text()).not.toContain("Nothing needs you");
  });
  it("waits for payer confirmation even after hydration", async () => {
    store.answers["/api/settings/payer/choices"] = never();
    const page = await open();
    expect(store.asked).toContain("/api/settings/payer/choices");
    expect(page.text()).toContain("Checking…");
    expect(page.text()).not.toContain("Nothing needs you");
  });
  it("an unconnected owner can start with either Flux Router or the plans they already pay for", async () => {
    store.state = { ...store.state, hydrated: true, instances: [], bots: [] };
    store.answers["/api/flux-connection"] = { configured: false, conflict: false, choices: [] };
    const page = await open();
    expect(page.text()).toContain("Start by connecting an AI.");
    expect(page.text()).not.toContain("Nothing needs you");
    await press("I already pay for ChatGPT or Claude");
    expect(buttons().map(button => button.textContent?.trim())).toEqual(expect.arrayContaining(["ChatGPT", "Claude"]));
  });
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
  it.each(["simple", "advanced"] as const)("opens API keys from both actions for a refused named key in %s", async mode => {
    store.state = { ...store.state, bots: [bot("Bear", "grokAgent", { modelSelection: { instanceId: "grokAgent", model: "m", connectionId: "key-1" } })] };
    store.answers["/api/provider-connections"] = { storage: "encrypted", connections: [{
      id: "key-1", preset: "openai", label: "Work key", enabled: true, configured: true, keyRejected: true,
      catalog: { connectionId: "key-1", models: [], stale: false, assurance: "catalog-only" },
    }] };
    const page = await open({ mode });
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
    // The update has its own card above the group: two rows, and the count says two (r2016).
    expect(page.text()).toContain("Needs you · 2");
    expect(document.querySelectorAll(".settings-overview-needs .settings-row")).toHaveLength(2);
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
  it.each(["/api/plan-usage", "/api/skills?limit=1", "/api/memory/action", "/api/spend"])("withholds the all-clear when %s cannot be read", async path => {
    if (path === "/api/spend") store.state = { ...store.state, config: { spend: { pauseFingerprint: "fixture" } } };
    delete store.answers[path];
    const page = await open();
    expect(store.asked).toContain(path);
    expect(page.text()).not.toContain("Nothing needs you");
  });
  it("keeps a bot with an unverified folder payer out of plan relief on Overview", async () => {
    store.state = { ...store.state, bots: [bot("Moss", "claudeAgent", { cwd: "/fixture/workspace" })] };
    const now = Date.now();
    store.answers["/api/plan-usage"] = { serverNow: now, omitted: 0, nextCursor: null, accounts: [{
      id: "claudeAgent", instanceId: "claudeAgent", engine: "Claude", bot: null, status: "current", checkedAt: now,
      freshUntil: now + 60_000, refreshing: false, windows: [{ label: "session", usedPercent: 100, resetsAt: now + 60_000,
        windowSeconds: 18_000, limitReached: true }],
    }] };
    await open();
    expect(store.asked).toContain("/api/plan-usage");
    expect(buttons().map(button => button.textContent?.trim())).not.toContain("Let another account answer");
    expect(document.querySelector("[data-settings-home]")?.textContent).not.toContain("Nothing needs you");
    expect(document.querySelector("[data-settings-home]")?.textContent).toContain("Claude has reached its plan limit until");
    cleanup();
    store.state = { ...store.state, bots: [bot("Moss", "claudeAgent")] };
    await open();
    expect(buttons().map(button => button.textContent?.trim())).toContain("Let another account answer");
  });
  it.each(["/api/plan-usage", "/api/skills?limit=1", "/api/memory/action", "/api/spend"])("withholds the all-clear until %s answers", async path => {
    if (path === "/api/spend") {
      store.state = { ...store.state, config: { spend: { pauseFingerprint: "fixture" } } };
      store.answers[path] = { pauseFingerprint: "fixture", pause: { capability: "off", held: [], limitUsd: null } };
    }
    const answer = store.answers[path];
    let respond!: (answer: unknown) => void;
    store.answers[path] = new Promise(resolve => { respond = resolve; });
    const page = await open();
    expect(store.asked).toContain(path);
    expect(page.text()).not.toContain("Nothing needs you");
    await act(async () => respond(answer));
    expect(page.text()).toContain("Nothing needs you");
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
    const page = await open();
    const bots = botButtons(page.box).map((each) => (each.textContent ?? "").trim());
    expect(bots).toEqual(["BearThe chat you were in", "MossWorking now", "PipUsual model: Claude"]);
    store.state = { ...store.state, bots: [bot("Moss", "fuigoAgent", { modelSelection: { instanceId: "fuigoAgent", model: "ollama::llama" } })] };
    store.answers["/api/local-models"] = { servers: [{ id: "ollama", status: "running", address: "http://127.0.0.1:11434/v1", models: [{ id: "ollama::llama" }] }] };
    const local = await open();
    expect(botButtons(local.box).map(button => button.textContent?.trim())).toEqual(["Mosshttp://127.0.0.1:11434"]);
    expect(local.text()).not.toContain("Usually runs on: This computer");
    expect(local.text()).not.toContain("Usual model: This computer");
  });
  it("counts the roster", async () => {
    const page = await open();
    expect(page.text()).toContain(`All ${browsableBots((store.state as { bots: never[] }).bots).length} bots`);
    expect(page.text()).not.toContain("Gone");
    await press("Moss");
    expect(store.sent).toEqual([{ type: "toggleSettings", open: true, botId: "Moss" }]);
    await press("All 4 bots");
    expect(store.sent.at(-1)).toEqual({ type: "toggleAppSettings", open: true, section: "browseBots" });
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

it("offers the two account setup routes on an empty Overview", async () => {
  store.state = { ...store.state, bots: [], instances: [], selectedId: null, hydrated: true };
  store.answers["/api/flux-connection"] = { configured: false, revision: "1", conflict: false, choices: [] };
  const page = await open();
  expect(buttons().filter(button => ["Connect Flux Router", "I already pay for ChatGPT or Claude"].includes(button.textContent?.trim() ?? "")).map(button => button.textContent?.trim()))
    .toEqual(["Connect Flux Router", "I already pay for ChatGPT or Claude"]);
  expect(page.text()).not.toContain("Needs you");
  await press("I already pay for ChatGPT or Claude");
  expect(page.text()).toContain("Which one do you pay for?");
  expect(store.sent).toEqual([]);
  expect(startPlan).not.toHaveBeenCalled();
  await press("ChatGPT");
  await vi.waitFor(() => expect(startPlan).toHaveBeenCalledExactlyOnceWith("chatgpt"));
});

it("shows the single bot without an all-bots link", async () => {
  store.state = { ...store.state, bots: [bot("Moss", "claudeAgent")] };
  await open();
  expect(buttons().filter(button => button.textContent?.includes("Moss"))).toHaveLength(1);
  expect(buttons().some(button => button.textContent?.trim() === "Browse bots")).toBe(false);
  await press("Moss");
  expect(store.sent).toEqual([{ type: "toggleSettings", open: true, botId: "Moss" }]);
});

it("withholds the all-clear when reopened memory could not refresh a known empty snapshot", async () => {
  applyWaitingSummary({ subjects: [], total: 0, later: 0 });
  delete store.answers["/api/memory/action"];
  const page = await open();
  expect(store.asked).toContain("/api/memory/action");
  expect(page.text()).not.toContain("Nothing needs you");
  expect(page.text()).toContain("Murage couldn't check Memory.");
});

const until = () => Date.now() + 60_000;
const planAtLimit = () => ({ serverNow: Date.now(), omitted: 0, nextCursor: null, accounts: [{ id: "claudeAgent", instanceId: "claudeAgent", engine: "Claude", bot: null, status: "current", checkedAt: Date.now(),
  freshUntil: until(), refreshing: false, windows: [{ label: "session", usedPercent: 100, resetsAt: until(), windowSeconds: 18_000, limitReached: true }] }] });
const folderBot = () => { store.state = { ...store.state, bots: [bot("Moss", "claudeAgent", { cwd: "/fixture/workspace" })] }; };
const pauses = () => { store.state = { ...store.state, config: { spend: { pauseFingerprint: "fixture" } } }; };
const onFlux = () => { store.state = { ...store.state, bots: [bot("Sable", "fuigoAgent", { modelSelection: { instanceId: "fuigoAgent", model: "m", connectionId: "flux" } })], instances: [engine("fuigoAgent", "Fuigo")] };
  store.answers["/api/provider-connections"] = { connections: [{ id: "flux", preset: "flux", label: "Flux Router", enabled: true, configured: true, catalog: { connectionId: "flux", models: [], stale: false } }] }; };
interface FactRow { name: string; good?: () => void; needs: () => object | void; says: string; unknown: () => object | void; loading: () => object | void }
const never = () => new Promise(() => {});
const path = (at: string, needs: () => void, says: string, name: string): FactRow => ({ name, needs, says, unknown: () => { delete store.answers[at]; }, loading: () => { store.answers[at] = never(); } });
const rows: Record<string, FactRow> = {
  connections: path("/api/provider-connections", signOutGrok, "Grok needs you to sign in", "AI subscriptions"),
  fluxConnection: { ...path("/api/flux-connection", () => { store.answers["/api/flux-connection"] = { configured: false, conflict: true, choices: [] }; }, "Needs you", "AI subscriptions"), good: () => onFlux() },
  localServers: { ...path("/api/local-models", () => { store.answers["/api/local-models"] = { servers: [], looked: [], checkedAt: 1 }; }, "Needs you", "AI subscriptions"), good: () => {
    store.state = { ...store.state, bots: [bot("Moss", "fuigoAgent", { modelSelection: { instanceId: "fuigoAgent", model: "ollama::llama" } })] };
    store.answers["/api/local-models"] = { servers: [{ id: "ollama", status: "running", address: "http://127.0.0.1:11434/v1", models: [{ id: "ollama::llama" }] }] }; } },
  engineHealth: path("/api/engine-health", () => { store.answers["/api/engine-health"] = healthOf(healthy("fuigoAgent"), healthy("claudeAgent"), healthy("grokAgent", "limit")); }, "Grok has reached its plan limit", "AI subscriptions"),
  planUsage: path("/api/plan-usage", () => { store.answers["/api/plan-usage"] = planAtLimit(); }, "Claude has reached its plan limit until", "AI subscriptions"),
  payer: { name: "Who pays", good: () => { folderBot(); store.answers["/api/instances?billingFor=t-Moss"] = { subscriptions: ["claudeAgent"] }; },
    needs: () => { folderBot(); store.answers["/api/plan-usage"] = planAtLimit(); }, says: "Claude has reached its plan limit until",
    unknown: () => { delete store.answers["/api/instances?billingFor=t-Moss"]; }, loading: () => { store.answers["/api/instances?billingFor=t-Moss"] = never(); } },
  credit: { name: "Flux Router", good: onFlux, unknown: () => { store.answers["/api/engine-health"] = { ...healthOf(healthy("fuigoAgent")), fluxInfo: null }; },
    needs: () => { store.answers["/api/engine-health"] = { ...healthOf(healthy("fuigoAgent")), flux: "allowance-used-up" }; }, says: "Needs you", loading: () => { store.answers["/api/engine-health"] = never(); } },
  spend: { ...path("/api/spend", () => { store.answers["/api/spend"] = { pauseFingerprint: "fixture", pause: { capability: "on", limitUsd: 30, held: [{ credentialId: "bank:flux", emailOnly: false, holds: [{ kind: "limit" }] }] } }; }, "Needs you", "Usage and cost"), good: () => { onFlux(); pauses(); store.answers["/api/spend"] = { pauseFingerprint: "fixture", pause: { capability: "off", held: [], limitUsd: null } }; } },
  apps: { name: "Connected apps", needs: () => { store.reconnect = [{ slug: "gmail", label: "Gmail", accounts: [] }]; }, says: "Gmail needs to be connected again",
    unknown: () => { store.reconnectRead = false; }, loading: () => { store.reconnectRead = undefined; } },
  skills: path("/api/skills?limit=1", () => { store.answers["/api/skills?limit=1"] = { yours: [{ kind: "collection", verdict: "review", usedBy: [] }] }; }, "1 skill", "Skills"),
  memory: path("/api/memory/action", () => { store.answers["/api/memory/action"] = { subjects: [], total: 3, later: 0 }; }, "3 to review", "Memory"),
  phone: { name: "Your phone", needs: () => phone({ remoteAccess: { on: false, desired: true, url: null, available: true, reason: "conflict", problem: "x" } }), says: "Open",
    unknown: () => ({ read: async () => { throw new Error("no answer"); } }), loading: () => ({ read: never }) },
  computer: { name: "Computer", needs: () => { store.capabilities = mac("permissions-required"); }, says: "Needs you",
    unknown: () => { store.capabilities = { host: { platform: "other" }, localComputer: { status: "unavailable", reasonCode: "desktop-app-required" } }; },
    loading: () => { store.capabilities = { host: { platform: "darwin" }, localComputer: { status: "checking" } }; } },
  update: { name: "About and updates", needs: () => { store.update = { status: "downloaded", version: "1.0.30", installMode: "restart" }; }, says: "1.0.30",
    unknown: () => { store.update = { status: "idle", staleCheckSince: "2026-12-30T00:00:00Z" }; }, loading: () => { store.update = { status: "checking" }; } },
};

describe.each(Object.entries(rows))("the headline and %s", (_id, row) => {
  const show = async (set?: () => object | void) => { row.good?.(); const given = set?.(); return (await open({ phone: given ?? undefined })).text(); };
  it("good: nothing needs you", async () => { expect(await show()).toContain("Nothing needs you"); });
  it("needs you: says so", async () => {
    const text = await show(row.needs);
    expect(text).toContain(row.says);
    // An update is said by its own card, everything else by one counted row.
    expect(text.includes("Needs you · 1")).toBe(_id !== "update");
    expect(text).not.toContain("Nothing needs you");
  });
  it("not known: names what could not be checked", async () => {
    const text = await show(row.unknown);
    expect(text).not.toContain("Nothing needs you");
    expect(text).toContain("Murage couldn't check");
    expect(text).toContain(row.name);
    expect(text).toContain("Try again");
  });
  it("on its way: Checking", async () => {
    const text = await show(row.loading);
    expect(text).toContain("Checking…");
    expect(text).not.toMatch(/Nothing needs you|couldn't check/);
  });
});

describe("one rule for every fact", () => {
  const ids = Object.keys(settingsFacts([], {})) as Array<keyof ReturnType<typeof settingsFacts>>;
  const allRead = Object.fromEntries(ids.map(id => [id, true]));
  it("all read and fine is good", () => { expect(settingsHeadline(settingsFacts([], allRead))).toBe("good"); });
  it.each(ids)("%s alone decides", (id) => {
    const problem = { id: "x", fact: id, section: "about" as const, title: "x", bots: [], action: "page" as const, label: "x" };
    expect(settingsHeadline(settingsFacts([problem], allRead))).toBe("needs");
    expect(settingsHeadline(settingsFacts([], { ...allRead, [id]: false }))).toBe("unknown");
    expect(settingsHeadline(settingsFacts([], { ...allRead, [id]: undefined }))).toBe("checking");
    expect(settingsHeadline(settingsFacts([], { ...allRead, [id]: "untold" }))).toBe("untold");
    const { [id]: _left, ...without } = allRead;
    expect(settingsHeadline(settingsFacts([], without))).toBe("unknown");
  });
});

it("Try again reads a failed fact once more and then gives the all-clear", async () => {
  const answer = store.answers["/api/skills?limit=1"];
  delete store.answers["/api/skills?limit=1"];
  const page = await open();
  expect(page.text()).toContain("Murage couldn't check Skills.");
  store.answers["/api/skills?limit=1"] = answer;
  await press("Try again");
  await wait();
  expect(page.text()).toContain("Nothing needs you");
});

it("shows Murage's own limit beside its button and the Flux Router key budget without one", async () => {
  store.state = { ...store.state, config: { flux: { configured: true }, spend: { pauseFingerprint: "fixture", monthlyLimitUsd: 30 } } };
  store.answers["/api/spend"] = { pauseFingerprint: "fixture", pause: { capability: "off", held: [], limitUsd: null } };
  store.answers["/api/flux-connection?limit=1"] = { configured: true, revision: "1", conflict: false, choices: [], reading: { state: "ok", spend: 12, maxBudget: 60, validUntil: until() } };
  const page = await open();
  const change = buttons().find(button => button.textContent?.trim() === "Change the limit")!;
  const own = change.closest("[data-murage-limit]")!;
  expect(own, "Change the limit stands beside Murage's own limit").not.toBeNull();
  expect(own.textContent).toContain("$30");
  expect(own.textContent).not.toContain("$60");
  const budget = page.box.querySelector("[data-flux-card]")!;
  expect(budget.textContent).toContain("Flux Router key budget");
  expect(budget.textContent).toContain("$60");
  expect(budget.querySelector("button")).toBeNull();
  await act(async () => { change.click(); });
  expect(store.sent.at(-1)).toEqual({ type: "toggleAppSettings", open: true, section: "usage", anchor: "spend-limit-heading" });
});

describe("what an ordinary owner meets", () => {
  const clear = async () => (await open()).text();
  it("a background update check that failed goes back to idle and is still not an answer", async () => {
    store.update = { status: "idle", lastCheckOk: false };
    expect(await clear()).toContain("Murage couldn't check About and updates.");
    cleanup();
    store.update = { status: "idle" };
    expect(await clear()).not.toContain("Nothing needs you");
  });
  it("a plan last seen at its limit is not fine because its refresh failed", async () => {
    const report = planAtLimit();
    store.answers["/api/plan-usage"] = { ...report, accounts: report.accounts.map(row => ({ ...row, status: "stale" })) };
    expect(await clear()).toContain("Murage couldn't check AI subscriptions.");
  });
  it.each([["folder bot first", ["Moss", "Pip"]], ["folder bot last", ["Pip", "Moss"]]] as const)("one limited plan is one row that still offers another account (%s)", async (_why, order) => {
    store.state = { ...store.state, bots: order.map(id => bot(id, "claudeAgent", id === "Moss" ? { cwd: "/fixture/workspace" } : {})) };
    store.answers["/api/plan-usage"] = planAtLimit();
    expect(await clear()).toContain("Needs you · 1");
    expect(buttons().map(button => button.textContent?.trim())).toContain("Let another account answer");
  });
  it("an engine whose sign-in cannot be verified is settled as not known, never an endless check", async () => {
    store.state = { ...store.state, instances: [engine("grokAgent", "Grok", { authUnverified: true })], bots: [bot("Bear", "grokAgent")] };
    store.answers["/api/engine-health"] = healthOf(healthy("grokAgent", "checking"));
    expect(await clear()).toContain("Murage couldn't check AI subscriptions.");
  });
  it("a bot on a saved connection does not answer when its engine is gone", async () => {
    onFlux();
    store.state = { ...store.state, instances: [engine("fuigoAgent", "Fuigo", { state: "unavailable" })] };
    expect(await clear()).toContain("Needs you · 1");
  });
  it("a saved limit without any key asks for no figure and hides nothing", async () => {
    store.state = { ...store.state, config: { spend: { monthlyLimitUsd: 30 } } };
    expect(await clear()).toContain("Nothing needs you");
  });
  it("a stuck computer driver is not fine", async () => {
    store.capabilities = { host: { platform: "darwin" }, localComputer: { status: "error", reasonCode: "driver-stuck" } };
    expect(await clear()).toContain("Murage couldn't check Computer.");
  });
  it("Try again makes the server ask Flux once more", async () => {
    onFlux();
    store.answers["/api/engine-health"] = { ...healthOf(healthy("fuigoAgent")), fluxInfo: null };
    const page = await open();
    expect(page.text()).toContain("Murage couldn't check Flux Router.");
    store.answers["/api/engine-health/recheck"] = { ok: true };
    store.answers["/api/engine-health"] = healthOf(healthy("fuigoAgent"));
    await press("Try again");
    await wait();
    expect(store.asked).toContain("/api/engine-health/recheck");
    expect(page.text()).toContain("Nothing needs you");
  });
});

describe("r2039: what is known is said, and nothing more", () => {
  const relief = () => buttons().filter(button => button.textContent?.trim() === "Let another account answer");
  const limited = (...rows: Array<{ bot: string | null; botId?: string; full: boolean }>) => {
    const report = planAtLimit();
    return { ...report, accounts: rows.map(({ bot, botId, full }, n) => ({ ...report.accounts[0]!, id: `row-${n}`, bot, botId, checkedAt: Date.now() + n,
      windows: report.accounts[0]!.windows.map(window => ({ ...window, limitReached: full, usedPercent: full ? 100 : 10 })) })) };
  };
  it.each([["alone", [{ bot: "Moss", botId: "one", full: true }]], ["beside a newer good one", [{ bot: "Moss", botId: "one", full: true }, { bot: "Moss", botId: "two", full: false }]]] as const)(
    "a limit reported for one of two bots with the same name is said and moves neither (%s)", async (_why, reported) => {
      store.state = { ...store.state, bots: [bot("one", "claudeAgent", { name: "Moss" }), bot("two", "claudeAgent", { name: "Moss" })] };
      store.answers["/api/plan-usage"] = limited(...reported);
      const page = await open();
      expect(page.text()).toContain("Claude has reached its plan limit until");
      expect(page.text()).not.toContain("Nothing needs you");
      expect(relief()).toHaveLength(0);
      await press("Browse bots");
      expect(store.sent).toEqual([{ type: "toggleAppSettings", open: true, section: "browseBots" }]);
    });
  it("the only bot of that name, and a limit of the whole plan, still offer another account", async () => {
    store.state = { ...store.state, bots: [bot("one", "claudeAgent", { name: "Moss" }), bot("two", "claudeAgent", { name: "Pip" })] };
    for (const reported of ["Moss", null]) {
      store.answers["/api/plan-usage"] = limited({ bot: reported, botId: reported ? "one" : undefined, full: true });
      await open();
      expect(relief()).toHaveLength(1);
      if (!reported) {
        await press("Let another account answer");
        const chooser = document.querySelector<HTMLSelectElement>("dialog #another-account-bot");
        expect(chooser?.value).toBe("");
        expect([...chooser!.options].map(option => option.value)).toEqual(["", "one", "two"]);
        expect(store.sent).toEqual([]);
      }
      cleanup();
    }
  });
  // r2062: the reading is kept for a minute, and in that minute a name can be changed or used again. Its id stays the same.
  it.each([
    ["renamed", [bot("one", "claudeAgent", { name: "Moss 2" }), bot("two", "claudeAgent", { name: "Moss" })], ["one"]],
    ["deleted, and a new one made with its name", [bot("three", "claudeAgent", { name: "Moss" })], []],
    ["deleted, and its namesake left", [bot("two", "claudeAgent", { name: "Moss" })], []],
  ] as const)("a limited bot was %s while Settings was open: only that bot is ever offered another account", async (_why, bots, moved) => {
    store.state = { ...store.state, appSettingsSection: "overview", bots: [bot("one", "claudeAgent", { name: "Moss" }), bot("two", "claudeAgent", { name: "Moss" })] };
    store.answers["/api/plan-usage"] = limited({ bot: "Moss", botId: "one", full: true });
    vi.stubGlobal("muragebox", { platform: "darwin", updater: update, companion: { state: async () => phone() } });
    let show!: (id: "overview" | "localModels") => void;
    let facts!: NonNullable<ReturnType<typeof useSettingsProblems>>;
    const Reader = () => { facts = useSettingsProblems()!; return null; };
    const Settings = () => {
      const [id, set] = useState<"overview" | "localModels">("overview");
      show = next => { store.state = { ...store.state, appSettingsSection: next }; set(next); };
      return createElement(SettingsProblemsScope, null, page(id), createElement(Reader));
    };
    mount(createElement(Settings));
    await wait();
    expect(home()).toContain("Claude has reached its plan limit until");
    expect(relief()).toHaveLength(0);
    await act(async () => show("localModels"));
    store.state = { ...store.state, bots };
    await act(async () => show("overview"));
    await wait();
    expect(store.asked.filter(path => path === "/api/plan-usage"), "still the first reading").toHaveLength(1);
    expect([...facts.botProblems].filter(([, problem]) => problem.action === "relief").map(([id]) => id)).toEqual(moved);
    expect(relief()).toHaveLength(moved.length);
    if (!moved.length) return;
    await press("Let another account answer");
    expect(document.querySelector("dialog")?.textContent).toContain("Moss 2");
    // The opened picker reads for itself; let it finish before the next case counts.
    await vi.dynamicImportSettled();
    await wait();
  });
  it("a limit reported for a name without its id offers no switch and is no all-clear", async () => {
    store.state = { ...store.state, bots: [bot("one", "claudeAgent", { name: "Moss" })] };
    store.answers["/api/plan-usage"] = limited({ bot: "Moss", full: true });
    const text = (await open()).text();
    expect(relief()).toHaveLength(0);
    expect(text).toContain("Murage couldn't check AI subscriptions.");
  });
  // r2054: the choice shows names, so a name two bots share cannot say which one would be moved.
  it.each([
    ["both on the plan", [bot("one", "claudeAgent", { name: "Moss" }), bot("two", "claudeAgent", { name: "Moss" })]],
    ["beside a bot with its own name", [bot("one", "claudeAgent", { name: "Moss" }), bot("two", "claudeAgent", { name: "Moss" }), bot("three", "claudeAgent", { name: "Pip" })]],
    ["its namesake on another account", [bot("one", "claudeAgent", { name: "Moss" }), bot("two", "grokAgent", { name: "Moss" })]],
    ["names that only differ in case and spaces", [bot("one", "claudeAgent", { name: "Moss" }), bot("two", "claudeAgent", { name: "moss " })]],
  ] as const)("a limit of the whole account moves no bot whose name another bot shares (%s)", async (_why, bots) => {
    store.state = { ...store.state, bots };
    store.answers["/api/plan-usage"] = limited({ bot: null, full: true });
    const page = await open();
    expect(page.text()).toContain("Claude has reached its plan limit until");
    expect(page.text()).toContain("Needs you · 1");
    expect(relief()).toHaveLength(0);
    await press("Browse bots");
    expect(store.sent).toEqual([{ type: "toggleAppSettings", open: true, section: "browseBots" }]);
  });

  it("every reader of the shared list gets the row without a switch, and each bot's own page keeps its own", async () => {
    store.state = { ...store.state, bots: [bot("one", "claudeAgent", { name: "Moss" }), bot("two", "claudeAgent", { name: "Moss" })] };
    store.answers["/api/plan-usage"] = limited({ bot: null, full: true });
    let facts!: NonNullable<ReturnType<typeof useSettingsProblems>>;
    const Reader = () => { facts = useSettingsProblems()!; return null; };
    mount(createElement(SettingsProblemsScope, { enabled: true, children: createElement(Reader) }));
    await wait();
    expect(facts.problems.map(({ action, shared, bots }) => ({ action, shared, bots }))).toEqual([{ action: "page", shared: true, bots: ["one", "two"] }]);
    expect(["one", "two"].map(id => facts.botProblems.get(id)?.action)).toEqual(["relief", "relief"]);
  });

  const waiting = { rev: 1, at: 1, generation: 1, byThreadId: "t-Moss", byBotId: "Moss", reason: "edit", fields: { description: "Proposed" } };
  it.each([["stopped", "Needs you · 1"], ["running", "Nothing needs you"]] as const)("a bot with a proposed change waiting is checked like any other (Ollama %s)", async (status, says) => {
    onOllama();
    store.state = { ...store.state, bots: (store.state.bots as object[]).map(each => ({ ...each, pendingRevision: waiting })) };
    store.answers["/api/local-models"] = ollama(status === "running" ? status : "not-answering");
    const text = (await open()).text();
    expect(text).toContain(says);
    if (status === "stopped") expect(text).not.toContain("Nothing needs you");
  });
  it("a proposed change does not hide a plan at its limit, and a bot that is not switched on yet is left out", async () => {
    store.answers["/api/plan-usage"] = planAtLimit();
    store.state = { ...store.state, bots: [bot("Moss", "claudeAgent", { pendingRevision: waiting })] };
    expect((await open()).text()).toContain("Claude has reached its plan limit until");
    cleanup();
    store.state = { ...store.state, bots: [bot("Moss", "claudeAgent", { staged: { rev: 1, heldWork: [] } })] };
    expect((await open()).text()).toContain("Nothing needs you");
  });
  it("an engine on a saved key is not Ready from an older list of keys", async () => {
    const compat = engine("openai-compat", "Compatible", { state: "unavailable", authenticated: undefined, billing: "metered" });
    store.state = { ...store.state, appSettingsSection: "overview", instances: [compat], bots: [bot("Moss", "openai-compat")] };
    store.answers["/api/provider-connections"] = { storage: "encrypted", connections: [{ id: "router", preset: "openrouter", label: "Router", enabled: true, configured: true, protocol: "openai",
      catalog: { connectionId: "router", models: [], stale: false } }] };
    store.answers["/api/engine-health"] = healthOf(healthy("openai-compat", "missing"));
    vi.stubGlobal("muragebox", { platform: "darwin", updater: update, companion: { state: async () => phone() } });
    const view = mount(createElement(SettingsProblemsScope, null, page("overview")));
    await wait();
    expect(home()).toContain("Compatible");
    expect(home()).toMatch(/Compatible(Ready|Your key)/);
    store.answers["/api/provider-connections"] = { storage: "encrypted", connections: [] };
    store.state = { ...store.state, appSettingsSection: "models" };
    view.rerender(createElement(SettingsProblemsScope, null, page("overview")));
    await wait();
    expect(home()).not.toMatch(/Nothing needs you|Compatible(Ready|Your key)/);
  });

  const ollama = (status: string) => ({ servers: [{ id: "ollama", label: "Ollama", kind: "ollama", source: "found", status, address: "http://127.0.0.1:11434/v1",
    models: status === "running" ? [{ id: "ollama::llama", model: "llama", engines: [] }] : [] }], looked: [], checkedAt: 1 });
  const onOllama = () => { store.state = { ...store.state, appSettingsSection: "overview", bots: [bot("Moss", "fuigoAgent", { modelSelection: { instanceId: "fuigoAgent", model: "ollama::llama" } })] };
    store.answers["/api/local-models"] = ollama("running"); };
  const page = (id: "overview" | "localModels", anchor: string | null = null) =>
    createElement(id === "overview" ? OverviewPage : LocalModelsPage, { key: id, page: id, mode: "advanced", desktop: true, cloud: false, anchor });
  const home = () => document.querySelector("[data-settings-home]")!.textContent!;
  it("an Ollama that stopped while Settings was on another page is not Ready on return", async () => {
    onOllama();
    vi.stubGlobal("muragebox", { platform: "darwin", updater: update, companion: { state: async () => phone() } });
    let show!: (id: "overview" | "localModels") => void;
    const Settings = () => {
      const [id, set] = useState<"overview" | "localModels">("overview");
      show = next => { store.state = { ...store.state, appSettingsSection: next }; set(next); };
      return createElement(SettingsProblemsScope, null, page(id));
    };
    mount(createElement(Settings));
    await wait();
    expect(home()).toContain("Nothing needs you");
    expect(home()).toContain("http://127.0.0.1:11434Ready");
    store.answers["/api/local-models"] = ollama("not-answering");
    await act(async () => show("localModels"));
    await wait();
    await act(async () => show("overview"));
    await wait();
    expect(home()).not.toMatch(/Nothing needs you|Ready/);
    expect(home()).toContain("Needs you · 1");
  });
  it("whoever reads the local servers again tells Overview", async () => {
    onOllama();
    vi.stubGlobal("muragebox", { platform: "darwin", updater: update, companion: { state: async () => phone() } });
    let show!: () => void;
    const Settings = () => {
      const [both, set] = useState(false);
      show = () => set(true);
      return createElement(SettingsProblemsScope, null, page("overview"), both && createElement("div", { "data-other-page": "" }, page("localModels", "local-models-heading")));
    };
    mount(createElement(Settings));
    await wait();
    expect(home()).toContain("Nothing needs you");
    store.answers["/api/local-models"] = ollama("not-answering");
    const reads = () => store.asked.filter(path => path === "/api/provider-connections" || path === "/api/flux-connection").length;
    const before = reads();
    await act(async () => show());
    await wait();
    expect(reads(), "a page has no reading of its own").toBe(before);
    expect(document.querySelector("[data-other-page]")!.textContent).toContain(settingsWord("settings.models.serversSilent"));
    expect(home()).not.toMatch(/Nothing needs you|Ready/);
  });

  const settled = async (failed?: string) => {
    const page = await open();
    expect(page.text()).not.toMatch(/Nothing needs you|Needs you ·/);
    const text = [...page.box.querySelectorAll(".lk-notice")].map(each => each.textContent).join(" ");
    expect(text).not.toContain("Checking…");
    if (failed) expect(text).toContain(`Murage couldn't check ${failed}.`);
    else {
      expect(text).not.toMatch(/couldn't check|Try again/);
      expect(text).toContain("No connected app has to be connected again.");
    }
  };
  it.each([["every model", "m", { otherService: "all" }], ["a name with its provider", "openai/gpt", {}]] as const)(
    "Fuigo through another service settles on what is known (%s)", async (_why, model, extra) => {
      const fuigo = engine("fuigoAgent", "Fuigo");
      store.state = { ...store.state, instances: [{ ...fuigo, models: { ...fuigo.models, ...extra } }], bots: [bot("Sable", "fuigoAgent", { modelSelection: { instanceId: "fuigoAgent", model } })] };
      await settled();
    });
  it("a folder that answered with its own way to pay is no failed check", async () => {
    folderBot();
    store.answers["/api/instances?billingFor=t-Moss"] = { subscriptions: [] };
    await settled();
  });
  it.each([["copilotAgent", {}], ["geminiAgent", {}], ["museCode", {}], ["antigravityAgent", {}], ["qwenAgent", { signInAnswerIsLocalHint: true }]] as const)(
    "%s never says whether its sign-in works, which is no failed check", async (kind, hint) => {
      store.state = { ...store.state, instances: [engine(kind, "Engine", { authenticated: undefined, authUnverified: true, billing: undefined, ...hint })], bots: [bot("Bear", kind)] };
      store.answers["/api/engine-health"] = healthOf(healthy(kind, "checking"));
      await settled();
      cleanup();
      delete store.answers["/api/skills?limit=1"];
      await settled("Skills");
    });
  it.each(["claudeAgent", "codex", "kimiAgent"])("%s whose sign-in check gave no answer is a failed check", async kind => {
    store.state = { ...store.state, instances: [engine(kind, "Engine", { authenticated: undefined, authUnverified: true, billing: undefined, ...(kind === "kimiAgent" ? { signInAnswerIsLocalHint: true } : {}) })], bots: [bot("Bear", kind)] };
    store.answers["/api/engine-health"] = healthOf(healthy(kind, "checking"));
    await settled("AI subscriptions");
  });

  it("the start card stands beside what the phone, the apps and an update need", async () => {
    store.state = { ...store.state, instances: [], bots: [] };
    store.answers["/api/flux-connection"] = { configured: false, conflict: false, choices: [] };
    store.reconnect = [{ slug: "gmail", label: "Gmail", accounts: [] }];
    store.update = { status: "downloaded", version: "1.0.30", installMode: "restart" };
    const text = (await open({ phone: phone({ remoteAccess: { on: false, desired: true, url: null, available: true, reason: "conflict", problem: "x" } }) })).text();
    expect(text).toContain("Start by connecting an AI.");
    expect(text).toContain("Needs you · 2");
    expect(text).toContain("Gmail needs to be connected again");
    expect(text).toContain("1.0.30");
    expect(document.querySelector('[data-settings-home] button[aria-label="Open Your phone"]')).not.toBeNull();
  });
});


it("keeps repair, reconnect and update visible after the only Flux account is disconnected", async () => {
  store.state = { ...store.state, bots: [bot("Sable", "fuigoAgent")],
    instances: [engine("fuigoAgent", "Fuigo", { authenticated: false })], hydrated: true };
  store.answers["/api/flux-connection"] = { configured: false, revision: "2", conflict: false, choices: [] };
  store.reconnect = [{ slug: "calendar", label: "Calendar", accounts: [] }];
  store.update = { status: "downloaded", version: "1.0.30", installMode: "restart" };
  const page = await open();
  expect(page.text()).toContain("Calendar");
  expect(buttons().some(button => button.textContent?.trim() === "Update")).toBe(true);
  expect(page.text()).toContain("Can't answer");
  const needs = page.box.querySelector(".settings-overview-needs");
  expect(needs?.querySelector("h2")?.textContent).toBe("Needs you · 2");
  const rows = [...needs!.querySelectorAll(".settings-row")];
  expect(rows).toHaveLength(2);
  const flux = rows.find(row => row.querySelector('button[aria-label="Connect Flux Router"]'));
  expect(flux?.textContent).toContain("Flux Router needs a Flux key");
  expect(rows.find(row => row !== flux)?.textContent).toContain("Calendar needs to be connected again");

  const updates = buttons().filter(button => button.textContent?.trim() === "Update");
  expect(updates).toHaveLength(1);
  const card = updates[0]!.closest(".lk-notice");
  expect(card?.querySelector(".lk-notice-title")?.textContent).toBe("Murage 1.0.30 is ready");
  expect(needs!.contains(updates[0]!)).toBe(false);
  expect(update.install).not.toHaveBeenCalled();
  await act(async () => updates[0]!.click());
  expect(update.install).toHaveBeenCalledTimes(1);
});
