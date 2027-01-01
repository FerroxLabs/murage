// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// Exercise the page loaders and old anchors used by Settings.
import { SETTINGS_V10_PAGE_LOADERS, type SettingsV10Page } from "./page-registry";
import { resolveSettingsCard } from "@/lib/settings-card-registry";
import "@/lib/settings-copy";
import { act, createElement } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "@/testing/dom-harness";
import { SETTINGS_PAGE_SWITCH } from "@/lib/settings-new-pages";
import { landOnSetting, type LandingElement } from "@/lib/settings-landing";
import { resetSettingsModeForTest, setSettingsMode, useSettingsMode } from "@/lib/settings-mode";
import { forgetSetupView, readSetupView } from "../FirstRunChrome";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mutateProviderBank, PROVIDER_PRESETS } from "../../../electron/provider-connections.mjs";
import { ProviderConnectionsService } from "../../../server/provider-connections";
import type { ProviderConnectionMutation } from "../../../shared/provider-connections";

const store = vi.hoisted(() => ({ dispatch: vi.fn(), state: {} as Record<string, unknown>, answers: {} as Record<string, unknown>, asked: [] as string[], patches: [] as string[][] }));
vi.mock("@/state/store", async (load) => ({
  ...(await load<object>()),
  useStore: () => ({ state: store.state, dispatch: store.dispatch, refreshInstances: async () => {} }),
  useStoreIfAny: () => ({ state: store.state }),
  api: async (path: string, init?: { method?: string; body?: string }) => {
    store.asked.push(`${init?.method ?? "GET"} ${path}`);
    if (path === "/api/config" && init?.method === "PUT") store.patches.push(Object.keys(JSON.parse(init.body!)));
    if (path in store.answers) return store.answers[path];
    throw new Error("not in this fixture");
  },
}));


const engine = (driverKind: string, displayName: string, snapshot: object = {}, extra: object = {}) => ({
  instanceId: driverKind, driverKind, displayName, enabled: true, cli: driverKind, cliDefault: driverKind,
  snapshot: { state: "available", authenticated: true, billing: "subscription", ...snapshot }, models: { default: "m", options: [{ id: "m", label: "M" }] }, ...extra,
});
const key = { id: "k1", preset: "openai", label: "Work key", enabled: true, revision: "1", baseUrl: "", protocol: "openai", configured: true, state: "catalog-ready", catalog: { connectionId: "k1", models: [], stale: false, assurance: "catalog-only" } };
const grokPlan = { ...key, id: "signin-grok", preset: "supergrok", label: "Grok", signIn: { provider: "supergrok", state: "needs-sign-in", unofficial: true } };
const chatPlan = { ...key, id: "signin-chatgpt", preset: "chatgpt", label: "ChatGPT", signIn: { provider: "chatgpt", state: "needs-sign-in", unofficial: false } };
const bot = (name: string, instanceId: string, extra: object = {}) => ({ id: name, name, modelSelection: { instanceId, model: "m" }, ...extra });

const surface = vi.hoisted(() => ({ computer: true as boolean | undefined }));
vi.mock("@/lib/surface", async (load) => ({ ...(await load<object>()), knownComputer: () => surface.computer }));
afterEach(() => { surface.computer = true; });

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  localStorage.setItem(SETTINGS_PAGE_SWITCH, "on");
  store.asked = [];
  store.patches = [];
  store.dispatch.mockReset();
  store.state = { config: {}, bots: [bot("Bear", "grokAgent"), bot("Old", "grokAgent", { hidden: true })], instances: [engine("fuigoAgent", "Fuigo"), engine("claudeAgent", "Claude"), engine("grokAgent", "Grok", { authenticated: false })] };
  store.answers = {
    "/api/provider-connections": { connections: [key], storage: "encrypted" }, "/api/flux-connection": { configured: true, revision: "1", conflict: false, choices: [] },
    "/api/local-models": { servers: [], looked: [], checkedAt: 1 }, "/api/instances/hidden": { instances: [] }, "/api/claude-accounts": { accounts: [] },
  };
});
afterEach(() => { cleanup(); document.body.replaceChildren(); vi.unstubAllGlobals(); localStorage.clear(); resetSettingsModeForTest(); });

const wait = () => act(async () => { await new Promise((done) => setTimeout(done, 30)); });
async function open(props: { page?: SettingsV10Page; plans?: boolean | "both"; desktop?: boolean; cloud?: boolean; mode?: "simple" | "advanced"; anchor?: string } = {}) {
  const plans = props.plans === "both" ? ["chatgpt", "supergrok"] : ["chatgpt"];
  const modelSignIn = props.plans ? { status: async () => ({ providers: plans.map(provider => ({ provider, enabled: true, state: "signed-out" })) }) } : undefined;
  vi.stubGlobal("muragebox", (props.desktop ?? true) ? { modelSignIn } : undefined);
  const page = props.page ?? resolveSettingsCard(props.anchor ?? "")?.section ?? "subscriptions";
  const { default: Page } = await SETTINGS_V10_PAGE_LOADERS[page]();
  const view = mount(createElement(Page, { page, mode: props.mode ?? "advanced", desktop: props.desktop ?? true, cloud: props.cloud ?? false, anchor: props.anchor ?? null }));
  await wait();
  return { box: view.container, text: () => view.container.textContent ?? "" };
}
const named = (name: string) => [...document.querySelectorAll<HTMLElement>("button")].find((each) => (each.getAttribute("aria-label") ?? each.textContent) === name);
const press = async (name: string) => { const button = named(name); expect(button, name).toBeTruthy(); await act(async () => { button!.click(); }); await wait(); };
const fold = async (name: string) => { const button = [...document.querySelectorAll<HTMLElement>("button[aria-controls]")].find((each) => each.textContent!.startsWith(name)); expect(button, name).toBeTruthy(); await act(async () => { button!.click(); }); await wait(); };

describe("who gets the redrawn page", () => {
  it("the owner's desktop app with the Settings page on", async () => {
    expect((await open()).box.querySelector("[data-model-accounts]")).not.toBeNull();
  });
  it("with the switch off, today's page stands", async () => {
    localStorage.setItem(SETTINGS_PAGE_SWITCH, "off");
    const page = await open({ page: "models" });
    expect(page.box.querySelector("[data-model-accounts]")).toBeNull();
    expect(page.text()).toContain("Model connections");
  });
  it.each([768, 1024, 1440])("a phone or a browser session never does, at %s wide: a readout and no key field", async (width) => {
    vi.stubGlobal("innerWidth", width);
    const page = await open({ page: "models", desktop: false });
    expect(page.box.querySelector("[data-model-accounts]")).toBeNull();
    expect(page.box.querySelector("input")).toBeNull();
    expect(store.asked).not.toContain("GET /api/flux-connection");
  });
  it("a Murage Cloud window keeps the read-only page", async () => {
    const page = await open({ page: "models", cloud: true });
    expect(page.box.querySelector("[data-model-accounts]")).toBeNull();
    expect(page.box.querySelector("[data-engines-readout]")).not.toBeNull();
    expect(page.box.querySelector("input")).toBeNull();
  });
});

describe("the top of the page", () => {
  it("names the account that stopped and the bot it matters to, never an archived one", async () => {
    const page = await open();
    const block = page.box.querySelector("[data-state-block=warn]")!;
    expect(block.textContent).toContain("Grok needs you to sign in");
    expect(block.textContent).toContain("Bear's usual model is Grok. 1 other account is ready.");
    expect(page.text()).not.toContain("Old");
    expect(page.text()).not.toMatch(/can't answer|cannot answer/i);
    expect(block.textContent).not.toContain("Opens your browser");
  });
  it("Sign in opens that account's own steps", async () => {
    const page = await open();
    await press("Sign in to Grok");
    expect(page.box.querySelector('[data-account="engine:grokAgent"] [data-account-controls]')).not.toBeNull();
  });
  it("a plan Murage signs in itself starts at the press, once", async () => {
    const start = vi.fn(async () => ({ ok: false, error: "cancelled" }));
    store.state = { ...store.state, instances: [engine("fuigoAgent", "Fuigo")], bots: [{ id: "Bear", name: "Bear", modelSelection: { instanceId: "fuigoAgent", model: "m", connectionId: "signin-chatgpt" } }] };
    store.answers["/api/provider-connections"] = { connections: [chatPlan], storage: "encrypted" };
    const page = await open();
    (window as never as { muragebox: object }).muragebox = { modelSignIn: { status: async () => ({ providers: [{ provider: "chatgpt", enabled: true, state: "needs-sign-in" }, { provider: "supergrok", enabled: true, state: "signed-out" }] }), start } };
    expect(page.text()).toContain("Opens your browser");
    expect(start).not.toHaveBeenCalled();
    await press("Sign in to ChatGPT");
    for (let i = 0; i < 40 && start.mock.calls.length === 0; i++) await wait();
    await wait();
    expect(start.mock.calls).toEqual([["chatgpt"]]);
  });
  it("one press on an ended Grok plan opens the sign-in of Grok's own program, never Murage's own", async () => {
    const start = vi.fn(), preview = vi.fn(async () => ({ ok: true, kind: "headless", label: "Grok", driverKind: "grokAgent", accountRoot: "" }));
    store.state = { ...store.state, instances: [engine("fuigoAgent", "Fuigo"), engine("grokAgent", "Grok", { authenticated: false })], bots: [{ id: "Bear", name: "Bear", modelSelection: { instanceId: "fuigoAgent", model: "m", connectionId: "signin-grok" } }] };
    store.answers["/api/provider-connections"] = { connections: [grokPlan], storage: "encrypted" };
    store.answers["/api/grok-plan/move"] = { grokMove: { instanceId: "grokAgent", pressed: false, earlier: "me@example.invalid", users: [{ id: "Bear", name: "Bear" }] } };
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };
    await open();
    (window as never as { muragebox: object }).muragebox = { modelSignIn: { status: async () => ({ providers: [{ provider: "supergrok", enabled: true, state: "needs-sign-in" }] }), start },
      localEngineLogin: { preview, start: async () => ({ ok: true, id: "s" }), stop: async () => ({ ok: true }), cancel: async () => true, onData: () => () => {}, onClosed: () => () => {} } };
    await press("Sign in to Grok");
    await vi.waitFor(() => expect(document.querySelector("[data-engine-signin-dialog]")).not.toBeNull());
    expect(start).not.toHaveBeenCalled();
  });
  it.each([[true, "connected"], [true, "needs-sign-in"], [false, "connected"]] as const)("one button signs in to Grok: the move card's while it is there (%s, earlier sign-in %s), the general one without it", async (moving, earlier) => {
    const grok = engine("grokAgent", "Grok", { authenticated: false }, { install: { native: true, platform: "darwin", command: { darwin: "fixture install" }, signInCommand: "grok login" } });
    store.state = { ...store.state, instances: [engine("fuigoAgent", "Fuigo"), grok], bots: [{ id: "Bear", name: "Bear", modelSelection: { instanceId: "fuigoAgent", model: "m", connectionId: "signin-grok" } }] };
    store.answers["/api/provider-connections"] = { connections: [{ ...grokPlan, signIn: { ...grokPlan.signIn, state: earlier } }], storage: "encrypted" };
    const grokMove = { instanceId: "grokAgent", pressed: false, earlier: "me@example.invalid", users: moving ? [{ id: "Bear", name: "Bear" }] : [] };
    store.answers["/api/grok-plan/move"] = { grokMove };
    store.answers["/api/setup"] = { steps: [], agents: [], signedOutAgents: [], ownerName: "", grokMove };
    await open();
    (window as never as { muragebox: object }).muragebox = { modelSignIn: { status: async () => ({ providers: [{ provider: "supergrok", enabled: true, state: earlier }] }) },
      localEngineLogin: { preview: async () => ({ ok: true, kind: "headless", label: "Grok", driverKind: "grokAgent", accountRoot: "" }), onData: () => () => {}, onClosed: () => () => {} } };
    forgetSetupView(); await act(async () => { await readSetupView(true); });
    await act(async () => { [...document.querySelectorAll<HTMLElement>("[data-account] button[aria-expanded]")].find(each => each.textContent!.includes("Grok"))!.click(); });
    await vi.waitFor(() => expect(document.querySelector("[data-grok-plan]")).not.toBeNull());
    const signIns = [...document.querySelectorAll("[data-state-block] button, [data-account-controls] button")].map(each => each.textContent!).filter(name => /^(Sign in|Continue)/.test(name));
    expect(signIns, signIns.join()).toEqual(moving ? ["Continue with Grok"] : expect.arrayContaining(["Sign in to Grok"]));
    forgetSetupView();
  });
  it("says so when nothing needs the owner, and what to do when nothing is ready", async () => {
    store.state = { ...store.state, bots: [] };
    const page = await open();
    expect(page.box.querySelector("[data-state-block]")!.textContent).toBe("1 account is readyNothing here needs you.");
    cleanup();
    store.state = { ...store.state, instances: [] };
    store.answers["/api/provider-connections"] = { connections: [] };
    store.answers["/api/flux-connection"] = { configured: false, revision: "1", conflict: false, choices: [] };
    const none = await open({ plans: true });
    expect(none.text()).toContain("No subscription is ready yet");
    await press("Add an account");
    expect(named("Continue with ChatGPT")).toBeTruthy();
  });
  it.each(["/api/local-models", "/api/flux-connection"])("offers both available plans when %s cannot be read", async (missing) => {
    store.state = { ...store.state, bots: [], instances: [] };
    store.answers["/api/provider-connections"] = { connections: [] };
    delete store.answers[missing];
    await open({ plans: "both" });
    await vi.waitFor(() => expect(named("Add an account")).toBeTruthy());
    await press("Add an account");
    expect(named("Continue with ChatGPT")).toBeTruthy();
    expect(named("Continue with Grok")).toBeTruthy();
  });
});

describe("every control of today's page is here", () => {
  const row = async (id: string) => { const button = document.querySelector<HTMLElement>(`[data-account="${id}"] button[aria-expanded]`); expect(button, id).toBeTruthy(); await act(async () => { button!.click(); }); await wait(); return document.querySelector(`[data-account="${id}"]`)!; };
  it("does not claim a saved key is unused when no bot or chat matches it", async () => {
    const keys = await open({ page: "providers" });
    expect(keys.text()).toContain("Work key");
    expect(keys.text()).toContain("No matching bot or chat shown. Other features may use this key.");
  });
  it("opens Flux, Claude's accounts, a saved key and local servers on their pages", async () => {
    expect((await open({ page: "models" })).box.querySelector("#flux-router-connection")).not.toBeNull();
    cleanup();
    const keys = await open({ page: "providers" });
    await press("Work key");
    const work = keys.box.querySelector('[aria-label="Work key connection"]')!;
    for (const name of ["Refresh models for Work key", "Rename Work key", "Remove Work key"]) expect(work.textContent).toContain(name);
    expect(work.querySelector("[role=switch]")).not.toBeNull();
    cleanup();
    await open({ page: "localModels" });
    await press("Local model servers");
    expect(document.querySelector("#local-models")).not.toBeNull();
    cleanup();
    await open();
    const claude = await row("engine:claudeAgent");
    expect(claude.textContent).toContain("Disable");
    expect(store.asked).toContain("GET /api/claude-accounts");
  });
  it("one row is open at a time, and a second press closes it", async () => {
    await open();
    await row("engine:claudeAgent"); await row("engine:grokAgent");
    expect(document.querySelectorAll("[data-account-controls]")).toHaveLength(1);
    await row("engine:grokAgent");
    expect(document.querySelectorAll("[data-account-controls]")).toHaveLength(0);
  });
  it("exposes effort, keys and model lists even with every row closed, and hidden engines", async () => {
    expect((await open({ page: "whoPays" })).box.querySelector("[data-setting-control=new-bot-effort-heading]")).not.toBeNull();
    cleanup();
    const page = await open({ page: "providers" });
    expect(page.text()).toContain("OpenCode provider");
    expect(page.box.querySelector("[aria-label='Search chat models']")).toBeNull();
    expect(page.box.querySelector("[aria-label='Work key models']")).toBeNull();
    cleanup();
    const engines = await open({ page: "engines" });
    expect(engines.box.querySelector("[aria-label='Search chat models']")).not.toBeNull();
    expect(engines.box.querySelector("[aria-label='Work key models']")).not.toBeNull();
    expect(engines.box.querySelector("[data-hide-engine=claudeAgent]")).not.toBeNull();
    await fold("Hidden engines");
    expect(engines.text()).toContain("An engine you hide is left out");
  });
  it("Add another has the key form", async () => {
    const page = await open({ page: "providers" });
    expect(page.box.querySelector("[aria-label='Model API key']")).toBeNull();
    await fold("Add another");
    expect(page.box.querySelector("[aria-label='Model API key']")).not.toBeNull();
  });
  it("Engines opens by itself when one needs a repair", async () => {
    store.state = { ...store.state, instances: [engine("claudeAgent", "Claude",
      { state: "unavailable", setupAction: "repair", reason: "Claude did not start." },
      { install: { platform: "linux", command: { linux: "claude install" } } })] };
    const guidance = (await open({ page: "engines" })).box.querySelector("#engines-heading [data-engine-fix-target]");
    expect(guidance?.textContent).toContain("Claude did not start.");
    expect(guidance?.querySelector("code")?.textContent).toBe("claude install");
  });
  it.each([["models-heading", "[aria-label='Model API key']"], ["local-models-heading", "#local-models"], ["claude-accounts-heading", "[data-setting-control='claude-accounts-heading']"], ["existing-keys-heading", "[data-setting-control='existing-keys-heading']"],
    ["model-catalogs-heading", "[data-setting-control='model-catalogs-heading']"], ["paste-any-keys", "[data-setting-control='paste-any-keys']"], ["engine-command-lines-heading", "[data-setting-control='engine-command-lines-heading']"]])("a link to %s lands on its control", async (anchor, control) => {
    const page = await open({ anchor });
    expect(document.getElementById(anchor), anchor).not.toBeNull();
    expect(page.box.querySelectorAll(control)).toHaveLength(1);
    expect(page.box.querySelectorAll(`[id="${anchor}"]`)).toHaveLength(1);
  });
  it("Simple leaves out what Simple left out before, and says where it is", async () => {
    const page = await open({ mode: "simple" });
    for (const word of ["Effort for a new bot", "Model lists", "OpenCode provider"]) expect(page.text()).not.toContain(word);
    expect(page.box.querySelector('[data-account="computer"] button')).toBeNull();
    cleanup();
    const keys = await open({ page: "providers", mode: "simple" });
    expect(keys.box.querySelector("[data-setting-control=paste-any-keys]")).not.toBeNull();
    expect(keys.text()).not.toContain("OpenCode provider");
    expect(keys.box.querySelector("[aria-label='Search chat models']")).toBeNull();
    const more = keys.box.querySelector<HTMLButtonElement>("[data-settings-more]");
    expect(more?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => more!.click());
    expect(more?.getAttribute("aria-expanded")).toBe("true");
    expect(keys.text()).toContain("OpenCode provider");
    cleanup();
    const engines = await open({ page: "engines", mode: "simple" });
    expect(engines.box.querySelector("[aria-label='Search chat models']")).toBeNull();
  });
});

describe("the top says only what was read", () => {
  const top = (page: { box: HTMLElement }) => page.box.querySelector("[data-state-block]")!.textContent!;
  it("does not give the all clear over an unused engine that needs repair", async () => {
    store.state = { ...store.state, bots: [], instances: [engine("claudeAgent", "Claude"),
      engine("codex", "Codex", { state: "unavailable", setupAction: "repair" })] };
    const page = await open();
    expect(page.text()).toContain("needs a repair");
    expect(top(page)).not.toContain("Nothing here needs you.");
  });
  it("does not count an unverified Antigravity login as a ready account", async () => {
    store.state = { ...store.state, bots: [], instances: [engine("antigravityAgent", "Antigravity", { authUnverified: true, authenticated: undefined })] };
    const page = await open();
    expect(page.text()).toContain("Checking Antigravity");
    expect(top(page)).toContain("No subscription is ready yet.");
    expect(top(page)).not.toContain("Nothing here needs you.");
  });
  it("a failed read is not an empty list and not an all clear", async () => {
    store.state = { ...store.state, bots: [], instances: [engine("fuigoAgent", "Fuigo")] };
    delete store.answers["/api/provider-connections"]; delete store.answers["/api/flux-connection"];
    const none = await open();
    expect(top(none)).toContain("Murage could not read this right now.");
    expect(top(none)).not.toMatch(/No AI account is ready|Nothing here needs you/);
  });
  it.each([
    ["on a local server that stopped", { modelSelection: { instanceId: "fuigoAgent", model: "ollama::llama" } }],
    ["on a connection that was removed", { modelSelection: { instanceId: "fuigoAgent", model: "m", connectionId: "gone" } }],
  ])("a bot %s ends the all clear", async (_what, extra) => {
    store.state = { ...store.state, instances: [engine("fuigoAgent", "Fuigo"), engine("claudeAgent", "Claude")], bots: [bot("Bear", "claudeAgent")] };
    expect(top(await open())).toContain("Nothing here needs you.");
    cleanup();
    store.state = { ...store.state, bots: [bot("Bear", "claudeAgent"), bot("Moss", "fuigoAgent", extra)] };
    expect(top(await open())).not.toContain("Nothing here needs you.");
  });
  it("Simple never asks to open a row that does not open", async () => {
    expect((await open({ mode: "simple" })).text()).not.toContain("Open this to add one");
    cleanup();
    expect((await open({ page: "localModels" })).text()).toContain("Open this to add one");
    await press("Local model servers");
    expect(named("Add a server")).toBeTruthy();
  });
});

describe("a sign-in Murage starts", () => {
  const plan = () => {
    store.state = { ...store.state, instances: [engine("fuigoAgent", "Fuigo")], bots: [{ id: "Bear", name: "Bear", modelSelection: { instanceId: "fuigoAgent", model: "m", connectionId: "signin-chatgpt" } }] };
    store.answers["/api/provider-connections"] = { connections: [chatPlan, key], storage: "encrypted" };
  };
  const bridge = (start: () => Promise<object>) => { (window as never as { muragebox: object }).muragebox = { modelSignIn: { status: async () => ({ providers: [{ provider: "chatgpt", enabled: true, state: "needs-sign-in" }] }), start } }; };
  it("R3 Add another cannot replay a finished sign-in", async () => {
    const start = vi.fn(async () => ({ ok: false, error: "cancelled" }));
    plan(); await open(); bridge(start);
    await press("Sign in to ChatGPT");
    for (let i = 0; i < 40 && !start.mock.calls.length; i++) await wait();
    expect(start).toHaveBeenCalledTimes(1);
    store.answers["/api/provider-connections"] = { connections: [key] };
    await act(async () => { window.dispatchEvent(new Event("murage:provider-connections-changed")); });
    await wait();
    await press("Add an account");
    expect(document.querySelector('[data-part-slot="models.signin.chatgpt"] button')).not.toBeNull();
    expect(start).toHaveBeenCalledTimes(1);
  });
  it("can be pressed again after it was cancelled", async () => {
    const start = vi.fn(async () => ({ ok: false, error: "cancelled" }));
    plan(); const page = await open(); bridge(start);
    await press("Sign in to ChatGPT");
    for (let i = 0; i < 40 && start.mock.calls.length === 0; i++) await wait();
    await wait();
    await act(async () => { page.box.querySelector<HTMLElement>("[data-state-block] button")!.click(); });
    for (let i = 0; i < 20 && start.mock.calls.length < 2; i++) await wait();
    expect(start).toHaveBeenCalledTimes(2);
  });
  it("is noticed when it ends after its row was closed", async () => {
    let end: (value: object) => void = () => {};
    const start = vi.fn(() => new Promise<object>((done) => { end = done; }));
    plan(); await open(); bridge(start);
    await press("Sign in to ChatGPT");
    for (let i = 0; i < 40 && start.mock.calls.length === 0; i++) await wait();
    await act(async () => { document.querySelector<HTMLElement>('[data-account="plan:signin-chatgpt"] button[aria-expanded]')!.click(); }); await wait();
    const before = store.asked.filter((each) => each === "GET /api/provider-connections").length;
    await act(async () => { end({ ok: true }); }); await wait();
    expect(store.asked.filter((each) => each === "GET /api/provider-connections").length).toBeGreaterThan(before);
  });
});

it("an old key keeps its warning about running tasks", async () => {
  store.state = { ...store.state, instances: [engine("fuigoAgent", "Fuigo"), engine("opencodeGo", "OpenCode")] };
  await open({ anchor: "existing-keys-heading" });
  await wait();
  expect(document.querySelector("#existing-keys-heading")!.textContent).toContain("Saving can reload engines and interrupt running tasks.");
});

it("R3 Models separates Claude logins, a saved plan, a key and Flux", async () => {
  store.state.instances = [
    engine("claudeAgent", "Claude"),
    engine("claudeAgent", "Bedrock", { billing: "metered" }, { instanceId: "second" }),
    engine("claudeAgent", "Vertex", { billing: "metered" }, { instanceId: "third" }),
    engine("grokAgent", "Grok CLI"),
  ];
  store.state.bots = [bot("Bear", "second"), bot("Moss", "third", { modelSelection: { instanceId: "third", model: "flux::flux-auto" } })];
  const catalog = { ...grokPlan.catalog, connectionId: grokPlan.id, models: [{ id: "m", label: "Model", enabled: true, chatEligible: true, capabilities: { chat: true }, outputModalities: ["text"] }] };
  store.answers["/api/provider-connections"] = { connections: [key, { ...grokPlan, catalog, signIn: { ...grokPlan.signIn, state: "connected" } }] };
  const page = await open();
  await press("Grok");
  const lines = [...page.box.querySelectorAll("[data-account]")].flatMap(row => {
    const methods = [...row.querySelectorAll("[data-account-controls] > section > h3")];
    return methods.length ? methods.map(method => method.textContent) : [row.textContent];
  });
  expect(lines).toEqual(expect.arrayContaining([
    expect.stringMatching(/^ClaudeReady · your subscription/), expect.stringMatching(/^BedrockReady · your key.*1 bot/),
    expect.stringMatching(/^VertexReady · your key/), "Grok CLI · Ready · your subscription",
    "Grok · Ready · your subscription",
  ]));
  expect(lines).toHaveLength(5);
  cleanup();
  const keys = await open({ page: "providers" });
  await press("Work key");
  expect(keys.box.querySelector('[aria-label="Work key connection"]')).not.toBeNull();
  expect(keys.box.querySelector('[aria-label="Grok connection"]')).toBeNull();
  cleanup();
  const payers = await open({ page: "whoPays" });
  expect(payers.box.querySelector('[data-payer-bot="Moss"]')?.textContent).toContain("Flux");
  expect(payers.box.querySelector('[data-payer-bot="Bear"]')?.textContent).toContain("Bedrock");
});

it("R3 Models never prices a cloud model as free", async () => {
  store.state.bots = [bot("Bear", "fuigoAgent", { modelSelection: { instanceId: "fuigoAgent", model: "ollama::small" } })];
  store.answers["/api/local-models"] = { servers: [{ id: "ollama", status: "running", address: "http://127.0.0.1:11434/v1", models: [{ id: "ollama::small", cloud: true }] }] };
  expect((await open({ page: "localModels" })).text()).not.toContain("nothing to pay");
});

it("R3 switch off discards a sign-in completed after unmount", async () => {
  localStorage.setItem(SETTINGS_PAGE_SWITCH, "off");
  const { default: SubscriptionSignIn } = await import("../SubscriptionSignIn");
  const changed = vi.fn();
  let end = () => {};
  const start = vi.fn(() => new Promise((resolve) => { end = () => resolve({ ok: true }); }));
  vi.stubGlobal("muragebox", { modelSignIn: { status: async () => ({ providers: [{ provider: "chatgpt", enabled: true, state: "signed-out" }] }), start } });
  mount(createElement(SubscriptionSignIn, { connections: [], onChanged: changed }));
  await wait();
  await press("Continue with ChatGPT");
  expect(start).toHaveBeenCalledTimes(1);
  cleanup();
  await act(async () => { end(); });
  expect(changed).not.toHaveBeenCalled();
  expect(store.asked).toEqual([]);
});

it("R3 a Cloud-paired phone is not the computer", async () => {
  surface.computer = false;
  const page = await open({});
  expect(page.box.querySelector("[data-model-accounts]")).toBeNull();
  expect(page.box.querySelector("input")).toBeNull();
  expect(store.asked).not.toContain("GET /api/flux-connection");
});

it("R4 OFF keeps browser owner controls", async () => {
  localStorage.setItem(SETTINGS_PAGE_SWITCH, "off");
  surface.computer = false;
  const page = await open({ page: "models", desktop: true, cloud: false });
  expect(page.box.querySelector("[aria-label='Model API key']")).not.toBeNull();
  expect(page.box.querySelector("[data-model-accounts]")).toBeNull();
  expect(store.asked).toContain("GET /api/flux-connection");
});

const endpoint = "http://127.0.0.1:11434";
const server = { id: "srv_12345678", name: "One", label: "One", kind: "openai", source: "added", editable: true, hasKey: false,
  status: "running", checkedAt: 1, address: endpoint + "/v1", models: [{ id: "srv_12345678::small", model: "small", engines: ["openai-compat"], loaded: true }] };

it("keeps the payer warning when a bot uses a server with unknown billing", async () => {
  store.state.bots = [bot("Birch", "fuigoAgent", { modelSelection: { instanceId: "fuigoAgent", model: server.models[0].id } })];
  store.state.instances = [engine("fuigoAgent", "Fuigo", {}, { models: {
    default: server.models[0].id, options: [{ id: server.models[0].id, label: "Small", localServer: server.name }],
  } })];
  store.answers["/api/local-models"] = { servers: [server] };
  const { box } = await open({ page: "whoPays" });
  expect(box.querySelector("[data-state-block]")?.textContent).not.toContain("Every bot has an account that pays.");
  expect(box.querySelector("[data-state-block]")?.textContent).not.toContain("Review how each bot's usual model is paid for.");
  expect(box.querySelector("[data-state-block=warn]")?.textContent).toContain("Birch");
  expect(box.querySelector('[data-payer-bot="Birch"]')?.textContent).toContain("Payer unknown");
});

it("R4 Models names the endpoint without pricing a listed model", async () => {
  store.state.bots = [bot("Bear", "fuigoAgent", { modelSelection: { instanceId: "fuigoAgent", model: "srv_12345678::small" } })];
  store.answers["/api/local-models"] = { servers: [server] };
  const row = (await open({ page: "localModels" })).box.querySelector("#local-models-heading")!;
  expect(row.textContent).not.toMatch(/this computer|nothing to pay|runs here|\bfree\b/i);
  expect(row.textContent).toContain(endpoint);
});

it("offers the existing Add a server control as soon as Local models opens", async () => {
  store.answers["/api/local-models"] = { servers: [], looked: [], checkedAt: 1 };
  const page = await openAIPage("localModels");
  const add = [...page.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Add a server");
  expect(add).toBeDefined();
  await act(async () => add!.click());
  expect(page.querySelector('[aria-label="Server address"]')).not.toBeNull();
  expect(store.asked.every(call => call.startsWith("GET "))).toBe(true);
});

it("keeps the Add server draft when the local-server row is collapsed and reopened", async () => {
  await openAIPage("localModels");
  await press("Add a server");
  const address = () => document.querySelector<HTMLInputElement>('[aria-label="Server address"]');
  const name = () => document.querySelector<HTMLInputElement>('[aria-label="Server name (optional)"]');
  const fields = [[address, "https://models.example.test"], [name, "Studio"]] as const;
  await act(async () => {
    for (const [field, value] of fields) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), value);
      field()!.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
  await press("Local model servers");
  expect(Boolean(address() && !address()?.closest("[hidden]"))).toBe(false);
  await press("Add a server");
  for (const [field, value] of fields) expect(field()?.value).toBe(value);
  expect(address()?.closest("[hidden]")).toBeNull();
  expect(document.activeElement).toBe(address());
  expect(store.asked.every(call => call.startsWith("GET "))).toBe(true);
});

it("R4 expanded server avoids unproved test assurances", async () => {
  store.answers["/api/local-models"] = { servers: [server] };
  const row = (await open({ anchor: "local-models-heading" })).box.querySelector("#local-models")!;
  expect(row.textContent).toContain("Test small");
  expect(row.textContent).not.toMatch(/on this computer|only this computer|nothing .*sent to a cloud provider/i);
});

it("R4 Models metered compatible server without an owner key", async () => {
  store.state.instances = [engine("openai-compat", "Compatible", { billing: "metered" })];
  store.answers["/api/provider-connections"] = { connections: [] };
  store.answers["/api/local-models"] = { servers: [server] };
  const row = (await open()).box.querySelector('[data-account="engine:openai-compat"]')!;
  const title = row.querySelector("button[aria-expanded]")!;
  expect(title.textContent).toBe("Compatible");
  expect(document.getElementById(title.getAttribute("aria-describedby")!)?.textContent).toBe("Ready");
});

it.each(["POST", "PATCH", "DELETE"])("R4 Models refreshes the outer server row after %s", async (method) => {
  const next = "https://models.example.test";
  const list = "/api/local-models";
  const path = list + "/servers" + (method === "POST" ? "" : "/" + server.id);
  const updated = { ...server, address: next + "/v1" };
  store.answers[list] = { servers: method === "POST" ? [] : [server], looked: [] };
  store.answers[path] = { server: updated, cleanup: [] };
  const page = await open({ anchor: "local-models-heading" });
  const title = () => page.box.querySelector("#local-models-heading button[aria-expanded]")!.textContent;
  const before = title();
  const reads = () => store.asked.filter((each) => each === "GET " + list).length;
  const start = reads();
  await press(method === "POST" ? "Add a server" : method === "PATCH" ? "Edit One" : "Remove One");
  if (method !== "DELETE") {
    const field = page.box.querySelector<HTMLInputElement>(method === "POST" ? '[aria-label="Server address"]' : '[aria-label="Address for One"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, next);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  store.answers[list] = { servers: method === "DELETE" ? [] : [updated], looked: [] };
  await press(method === "POST" ? "Add server" : method === "PATCH" ? "Save changes" : "Remove this server");
  expect(store.asked).toContain(method + " " + path);
  expect(reads()).toBeGreaterThan(start);
  expect(title()).not.toBe(before);
  expect(title()).toBe(method === "DELETE" ? "Local model servers" : next);
});

it("Check again clears Ready when Ollama stops", async () => {
  const list = "/api/local-models";
  store.answers[list] = { servers: [{ ...server, kind: "ollama" }], looked: [] };
  const { box } = await open({ anchor: "local-models-heading" });
  const account = () => box.querySelector("#local-models-heading")!.textContent;
  expect(account()).toContain("Ready");
  store.answers[list] = { servers: [], looked: [] };
  await act(async () => box.querySelector<HTMLButtonElement>('#local-models button[aria-label^="Check"]')!.click());
  expect(account()).not.toContain("Ready");
  expect(account()).not.toContain(endpoint);
});

it("a plan with no chat model offers a working refresh", async () => {
  const id = "signin-chatgpt";
  const chat = { ...key, id, preset: "chatgpt", label: "ChatGPT", signIn: { provider: "chatgpt", state: "connected" },
    catalog: { ...key.catalog, connectionId: id, fetchedAt: 1 } };
  store.state.instances = [engine("fuigoAgent", "Fuigo")];
  store.state.bots = [bot("Bear", "fuigoAgent", { modelSelection: { instanceId: "fuigoAgent", model: "m", connectionId: id } })];
  store.answers["/api/provider-connections"] = { connections: [chat] };
  const page = await open();
  const action = page.box.querySelector<HTMLButtonElement>("[data-state-block] button");
  expect(action).toBeTruthy();
  await act(async () => action!.click());
  await wait();
  const catalog = { ...chat.catalog, models: [{ id: "m", label: "Model", enabled: true, chatEligible: true, capabilities: { chat: true }, outputModalities: ["text"] }] };
  store.answers["/api/provider-connections"] = { connections: [{ ...chat, catalog }] };
  const path = "/api/provider-connections/" + id + "/refresh";
  store.answers[path] = catalog;
  await press("Refresh models for ChatGPT");
  expect(store.asked).toContain("POST " + path);
  expect(page.box.querySelector("[data-state-block] button")).toBeNull();
});

it("Antigravity without login proof offers sign-in on desktop", async () => {
  const agy = engine("antigravityAgent", "Antigravity", { authUnverified: true, authenticated: undefined },
    { install: { signInCommand: "agy", platform: "linux", command: {} } });
  store.state = { ...store.state, bots: [], instances: [agy] };
  const page = await open();
  vi.stubGlobal("muragebox", { localEngineLogin: {} });
  const account = page.box.querySelector('[data-account="engine:antigravityAgent"]')!;
  const toggle = account.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
  await act(async () => toggle.click());
  expect(account.textContent).toContain("Sign in to Antigravity");
  expect(account.textContent).not.toContain("Ready, signed in");
});

async function openAIPage(section: string) {
  const { SETTINGS_V10_PAGE_LOADERS } = await import("./page-registry");
  const { resolveSettingsSection } = await import("@/lib/settings-pages");
  const page = resolveSettingsSection(section).section;
  const { default: Page } = await SETTINGS_V10_PAGE_LOADERS[page]();
  vi.stubGlobal("muragebox", {});
  const view = mount(createElement(Page, { page, mode: "simple", desktop: true, cloud: false, anchor: null }));
  await wait();
  return view.container;
}

it("limits a refusal to visible bots on that exact named connection", async () => {
  const using = (name: string, id: string, hidden = false) => bot(name, "fuigoAgent", { hidden, modelSelection: { instanceId: "fuigoAgent", model: "m", connectionId: id } });
  store.state.bots = [using("Birch", "k1"), using("Pine", "k2"), using("Oak", "k1", true)];
  store.answers["/api/provider-connections"] = { connections: [{ ...key, keyRejected: true }, { ...key, id: "k2" }] };
  const page = await openAIPage("providers");
  const refusal = page.querySelector('[data-refused-connection="k1"]');
  expect(refusal?.textContent).toContain("Birch");
  expect(refusal!.textContent).not.toMatch(/Pine|Oak/);
  expect(page.querySelector('[data-refused-connection="k2"]')).toBeNull();
  cleanup();
  const payers = await openAIPage("whoPays");
  expect(payers.querySelector("[data-state-block=warn]")?.textContent).toContain("Birch");
  expect(payers.querySelector('[data-payer-bot="Birch"]')?.textContent).toContain("Refused");
  expect(payers.querySelector('[data-payer-bot="Pine"]')?.textContent).not.toContain("Refused");
  expect(payers.querySelector('[data-payer-bot="Oak"]')).toBeNull();
});

it("replaces a named connection in place with its original revision and clears the field", async () => {
  const page = await openAIPage("providers");
  const updates: object[] = [];
  vi.stubGlobal("muragebox", { mutateProviderConnection: async ({ action, id, revision }: Record<string, string>) => {
    updates.push({ action, id, revision });
    return { connections: [{ ...key, revision: "2" }] };
  } });
  const button = page.querySelector<HTMLButtonElement>('[aria-label="Replace Work key"]');
  expect(button).toBeTruthy();
  await act(async () => button!.click());
  const input = page.querySelector<HTMLInputElement>('input[autocomplete="new-password"]')!;
  expect(input.type).toBe("password");
  expect(input.value).toBe("");
  await act(async () => {
    input.value = "fixture";
    window.dispatchEvent(new CustomEvent("murage:model-catalog-checked", { detail: [{ ...key, revision: "changed" }] }));
  });
  await act(async () => input.form!.requestSubmit());
  expect(updates).toEqual([{ action: "update", id: key.id, revision: key.revision }]);
  expect(input.value).toBe("");
  expect(page.textContent).not.toContain("fixture");
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Replace Work key");
});

it("groups only confirmed usual-model payers, while each bot still opens its model", async () => {
  store.state.bots = [
    bot("Birch", "fuigoAgent", { modelSelection: { instanceId: "fuigoAgent", model: "m", connectionId: "k1" } }),
    bot("Oak", "fuigoAgent", { modelSelection: { instanceId: "fuigoAgent", model: "m", connectionId: "k1" } }),
    bot("Pine", "fuigoAgent", { modelSelection: { instanceId: "fuigoAgent", model: "m", connectionId: "gone" } }),
  ];
  const page = await openAIPage("whoPays");
  const account = [...page.querySelectorAll("h2")].find(heading => heading.textContent === "Work key")?.parentElement;
  expect([...account?.querySelectorAll("[data-payer-bot]") ?? []].map(row => row.getAttribute("data-payer-bot"))).toEqual(["Birch", "Oak"]);
  expect(page.querySelector('[data-payer-bot="Pine"]')?.textContent).toContain("Payer unknown");
  await act(async () => account!.querySelector<HTMLButtonElement>('[data-payer-bot="Oak"] button')!.click());
  expect(store.dispatch.mock.calls).toEqual([[{ type: "toggleSettings", open: true, botId: "Oak", intent: { section: "model" } }]]);
  expect(store.asked.every(call => call.startsWith("GET "))).toBe(true);
});

it("opens the bot model from Who pays without changing a selection", async () => {
  store.state.bots = [bot("Birch", "fuigoAgent", { modelSelection: { instanceId: "fuigoAgent", model: "m", connectionId: "k1" } })];
  const page = await openAIPage("whoPays");
  const row = page.querySelector<HTMLElement>('[data-payer-bot="Birch"]');
  expect(row?.textContent).toContain("Work key");
  await act(async () => row!.querySelector("button")!.click());
  expect(store.dispatch.mock.calls).toEqual([[{ type: "toggleSettings", open: true, botId: "Birch", intent: { section: "model" } }]]);
  expect(store.asked.every(call => call.startsWith("GET "))).toBe(true);
});


it.each(["models", "subscriptions", "providers", "engines", "localModels", "whoPays"] as const)("keeps %s editors off the phone and Cloud", async page => {
  for (const origin of [{ desktop: false }, { cloud: true }]) {
    const { box } = await open({ page, ...origin });
    expect(box.querySelector("input,textarea,[data-account-controls],[data-payer-bot]")).toBeNull();
    expect(store.asked).not.toContain("GET /api/provider-connections");
    cleanup();
  }
});

it("never offers a second sign-in for a connected plan", async () => {
  store.answers["/api/provider-connections"] = { connections: [{ ...key, preset: "chatgpt", signIn: { provider: "chatgpt", state: "connected" } }] };
  await open({ plans: true });
  expect(named("Add another")).toBeUndefined();
  expect(named("Add an account")).toBeUndefined();
});


it("clears a rejected replacement and never echoes a provider message", async () => {
  const page = await openAIPage("providers");
  vi.stubGlobal("muragebox", { mutateProviderConnection: async () => { throw new Error("stale revision: private fixture"); } });
  await press("Replace Work key");
  const input = page.querySelector<HTMLInputElement>('input[autocomplete="new-password"]')!;
  await act(async () => { input.value = "fixture"; input.form!.requestSubmit(); });
  expect(input.value).toBe("");
  expect(page.querySelector("[role=alert]")?.textContent).toContain("changed");
  expect(page.textContent).not.toContain("fixture");
  await press("Cancel");
  expect(page.querySelector('input[autocomplete="new-password"]')).toBeNull();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Replace Work key");
});

it("keeps folder billing unknown and identifies chats that use another model", async () => {
  store.state.bots = [bot("Birch", "claudeAgent", { cwd: "work", tasks: [{ followsBotModel: false }] })];
  const page = await openAIPage("whoPays");
  const row = page.querySelector('[data-payer-bot="Birch"]')!;
  expect(row.textContent).not.toContain("Claude subscription");
  expect(row.textContent).toContain("Payer unknown");
  expect(row.textContent).toContain("1 chat");
});

it("names a visible bot whose chat alone uses the refused connection", async () => {
  const chat = { threadId: "chat", followsBotModel: false, modelSelection: { instanceId: "fuigoAgent", model: "m", connectionId: "k1" } };
  store.state.bots = [
    bot("Birch", "fuigoAgent", { tasks: [chat, { ...chat, threadId: "another" }] }),
    bot("Oak", "fuigoAgent", { hidden: true, tasks: [chat] }),
    bot("Pine", "fuigoAgent", { tasks: [{ ...chat, modelSelection: { ...chat.modelSelection, connectionId: "k2" } }] }),
  ];
  store.answers["/api/provider-connections"] = { connections: [{ ...key, keyRejected: true }] };
  const page = await openAIPage("providers");
  const refusal = page.querySelector('[data-refused-connection="k1"]')!;
  expect(refusal.textContent).toContain("Birch");
  expect(refusal.textContent).not.toMatch(/Oak|Pine|Birch.*Birch/);
});

it.each(["matching issuer", "different issuer", "conflicting variable name", "unrecognized assignment"])(
  "handles a named replacement pasted as an assignment with %s", async (scenario) => {
    const page = await openAIPage("providers");
    const cacheDir = mkdtempSync(join(tmpdir(), "settings-catalog-"));
    let bank = JSON.stringify([{ id: key.id, preset: key.preset, label: key.label, enabled: true, key: "old fixture", revision: key.revision }]);
    const matches = scenario === "matching issuer";
    const openAI = ["sk", "proj", "a".repeat(18)].join("-");
    const anthropic = ["sk", "ant", "a".repeat(18)].join("-");
    const requests: { endpoint: string; onlyValue: boolean }[] = [];
    const service = new ProviderConnectionsService({
      readBank: () => bank, cacheDir,
      fetch: async (url, init) => {
        requests.push({ endpoint: String(url), onlyValue: new Headers(init?.headers).get("authorization") === `Bearer ${openAI}` });
        return Response.json({ data: [] });
      },
    });
    vi.stubGlobal("muragebox", { mutateProviderConnection: async (change: ProviderConnectionMutation) => {
      bank = JSON.stringify(mutateProviderBank(bank, change, () => "next"));
      await service.refreshDue();
      return { connections: service.list(), storage: "encrypted" };
    } });
    try {
      await press("Replace Work key");
      const field = page.querySelector<HTMLInputElement>('input[autocomplete="new-password"]')!;
      await act(async () => {
        field.value = scenario === "unrecognized assignment" ? "UNRECOGNIZED=unrecognized"
          : scenario === "different issuer" ? `ANTHROPIC_API_KEY=${anthropic}`
          : `export OPENAI_API_KEY="${matches ? openAI : anthropic}"`;
        field.form!.requestSubmit();
      });
      expect(requests).toEqual(matches ? [{ endpoint: PROVIDER_PRESETS.openai.catalogUrl, onlyValue: true }] : []);
      if (scenario === "different issuer" || scenario === "conflicting variable name") {
        expect(page.querySelector("[role=alert]")?.textContent).toContain("The key does not match this provider");
      }
    } finally { rmSync(cacheDir, { recursive: true, force: true }); }
  },
);

it.each([
  ["legacy-xai", "xAI workspace", "xaiApiKey"],
  ["legacy-openai-image", "OpenAI image", "openaiImageApiKey"],
  ["legacy-openai-compatible", "OpenAI compatible", null],
  ["opencode", "OpenCode provider", "opencodeGoApiKey"],
] as const)("focuses %s and saves only its credential", async (id, label, slot) => {
  store.answers["/api/provider-connections"] = { connections: [
    { ...key, id: "legacy-xai", label: "xAI workspace", preset: "xai", legacy: true },
    { ...key, id: "legacy-openai-image", label: "OpenAI image", legacy: true },
    { ...key, id: "legacy-openai-compatible", label: "OpenAI compatible", legacy: true },
  ] };
  store.answers["/api/config"] = {};
  const writes: { credential: string; matches: boolean }[] = [];
  const value = "replacement fixture";
  vi.stubGlobal("muragebox", { setCredential: async (credential: string, next: string) => {
    writes.push({ credential, matches: next === value });
    return {};
  } });
  const { default: Page } = await SETTINGS_V10_PAGE_LOADERS.providers();
  const land = () => landOnSetting(document.getElementById("existing-keys-heading")! as unknown as LandingElement,
    { afterPaint: () => {}, later: () => {} });
  let pending = false;
  store.dispatch.mockImplementation((action) => {
    if (action.anchor === "existing-keys-heading") {
      pending = true;
      setSettingsMode("advanced");
    }
  });
  const Providers = () => createElement(Page, { page: "providers", mode: useSettingsMode(), desktop: true, cloud: false, anchor: null });
  if (id === "opencode") setSettingsMode("advanced");
  mount(createElement(Providers));
  await wait();
  if (id !== "opencode") {
    const row = named(label)!.parentElement!.parentElement!.parentElement!;
    const button = [...row.querySelectorAll("button")].find(button => button.textContent === "Replace the key")!;
    expect(button).toBeTruthy();
    await act(async () => button.click());
  }
  if (pending || id === "opencode") land();
  const field = document.activeElement as HTMLInputElement;
  expect(field.getAttribute("aria-label")).toBe(`${label} key`);
  expect(field.type).toBe("password");
  await act(async () => {
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await press(`Save ${label} key`);
  expect(writes).toEqual(slot ? [{ credential: slot, matches: true }] : []);
  expect(store.patches).toEqual(slot ? [] : [["openaiCompat"]]);
});

it("shows which default accounts need attention and opens the existing sign-in page", async () => {
  const now = Date.now();
  store.state.instances = [engine("claudeAgent", "Claude"), engine("codex", "Codex"), engine("fuigoAgent", "Fuigo")];
  store.state.bots = [
    bot("Fern", "claudeAgent"),
    bot("Moss", "codex"),
    bot("Reed", "fuigoAgent", { modelSelection: { instanceId: "fuigoAgent", model: "m", connectionId: grokPlan.id } }),
  ];
  store.answers["/api/provider-connections"] = { connections: [grokPlan] };
  const reached = { bot: null, checkedAt: now, freshUntil: now + 60_000, refreshing: false,
    windows: [{ label: "session", usedPercent: 100, resetsAt: now + 60_000, windowSeconds: 18_000, limitReached: true }] };
  store.answers["/api/plan-usage"] = { accounts: [
    { ...reached, id: "fern-plan", instanceId: "claudeAgent", engine: "Claude", status: "current" },
    { ...reached, id: "moss-plan", instanceId: "codex", engine: "Codex", status: "stale" },
  ], serverNow: now, omitted: 0, nextCursor: null, cloud: false };
  const { box } = await open({ page: "whoPays" });
  const status = box.querySelector("[data-state-block]");
  expect(status?.textContent).toContain("Fern");
  expect(status?.textContent).toContain("Reed");
  expect(status?.textContent).not.toContain("Moss");
  expect(status?.textContent).toContain("This account reached its limit.");
  expect(status?.textContent).toContain("Resets in");
  expect(status?.querySelectorAll("button")).toHaveLength(1);
  await press("Sign in to Grok");
  expect(store.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "toggleAppSettings", section: "subscriptions" }));
  expect(store.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "setModel" }));
});
