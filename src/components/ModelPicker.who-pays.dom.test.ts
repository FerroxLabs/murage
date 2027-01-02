// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// Who pays is never left out and never guessed (1.0.28): a model that is reached through a program on this computer but answers
// elsewhere, an old Flux connection id, and any connection whose list has not come, in the picker, on its button, and on every
// button that would move a chat.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { initialState, type Bot } from "../state/store";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { ModelPicker } from "./ModelPicker";
import { ChatHeader } from "./ChatHeader";
import { ModelChipLine } from "./ModelChip";
import { BotFollowModelRow, LimitBackupRow } from "./BotModelRows";
import { ModelPart } from "./bot-pages/BotModelPage";

const NOW = Date.UTC(2026, 11, 25, 12);
const fixture = vi.hoisted(() => ({ state: {} as typeof initialState, dispatch: vi.fn(), calls: [] as string[], connections: [] as unknown[] | null, usage: [] as unknown[], refreshed: undefined as (() => void) | undefined, desktop: true, credit: undefined as (() => unknown) | undefined }));
vi.mock("@/state/store", async original => ({
  ...await original<typeof import("../state/store")>(),
  useStoreIfAny: () => ({ state: fixture.state }),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch, refreshInstances: async () => {} }),
  api: async (path: string, init?: { method?: string }) => {
    fixture.calls.push(`${init?.method ?? "GET"} ${path}`);
    if (path === "/api/plan-usage") return { accounts: fixture.usage, serverNow: NOW };
    if (path === "/api/flux-credit") { if (!fixture.credit) throw new Error("Fixture credit unavailable"); return fixture.credit(); }
    if (path.endsWith("/refresh")) { fixture.refreshed?.(); return {}; }
    if (!fixture.connections) throw new Error("Fixture list unavailable");
    return { connections: fixture.connections };
  },
}));
vi.mock("@/lib/use-surface", async original => ({ ...await original<typeof import("../lib/use-surface")>(), useDesktopSurface: () => fixture.desktop, useSurfaceState: () => ({ desktop: fixture.desktop, confirmed: true }) }));

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); localStorage.clear(); Object.assign(fixture, { calls: [], connections: [], usage: [], refreshed: undefined, desktop: true, credit: undefined }); delete (window as { muragebox?: unknown }).muragebox; });

type Selection = { instanceId: string; model: string; connectionId?: string };
const engine = (instanceId: string, driverKind: string, displayName: string, options: object[], billing?: string) => ({ instanceId, driverKind, displayName, enabled: true, cli: "fixture", capabilities: { effortLevels: ["low", "high"] },
  snapshot: { state: "available", authenticated: true, ...(billing ? { billing } : {}) }, models: { default: "", options } });
const FLUX = ["flux-auto", "flux-fast"].map((id) => ({ id, label: id }));
const fuigo = engine("fuigo", "fuigoAgent", "Fuigo", FLUX);
const claude = engine("claude", "claudeAgent", "Claude", [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }, ...FLUX], "subscription");
const served = (id: string, over: object = {}) => ({ id: `ollama::${id}`, label: `${id} · Ollama`, localServer: "Ollama", custom: true, localTools: "pass", ...over });
const pi = engine("pi", "piAgent", "Pi", [served("qwen3", { localPlace: "here" }), served("kimi-k3:cloud", { localPlace: "elsewhere" }), served("helper", { localPlace: "elsewhere" }), served("fresh")]);
/** What the server says of every connection a bot may hold, before any list has loaded. */
const NAMED = [{ id: "legacy-flux", preset: "flux", label: "Flux Router" }, { id: "old-flux", preset: "flux", label: "Flux Router", alias: true }, { id: "bank-flux", preset: "flux", label: "Flux work" }, { id: "key-1", preset: "anthropic", label: "Anthropic" }];
const botOn = (modelSelection: Selection, over: object = {}) => ({ id: "bot", name: "Sable", threadId: "t", busy: false, tasks: [], modelSelection, ...over }) as unknown as Bot;
const settle = async () => { for (let i = 0; i < 3; i++) await act(async () => { await vi.dynamicImportSettled(); await Promise.resolve(); }); };
function page(bot: Bot, instances: object[], config: object | null = { modelConnections: NAMED }) { fixture.state = { ...initialState, bots: [bot], config: config as never, instances: instances as typeof initialState.instances }; }
async function open(bot: Bot, instances: object[] = [fuigo, claude, pi], props: object = {}, config?: object) {
  page(bot, instances, config);
  const app = mount(h(ModelPicker, { bot, threadId: "t", ...props }));
  await act(async () => { app.container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click(); });
  await settle();
  return app;
}
const $ = <T extends HTMLElement = HTMLElement>(css: string) => document.querySelector<T>(css);
const all = (css: string) => [...document.querySelectorAll<HTMLElement>(css)];
const press = async (node: HTMLElement | null | undefined) => { expect(node).toBeTruthy(); await act(async () => { node!.click(); }); await settle(); };
const type = async (value: string) => { const input = $<HTMLInputElement>('input[type="search"]')!; await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); }); };
const account = (id: string) => $(`[data-account="${id}"]`);
const said = () => (`${document.body.textContent} ${all("[title]").map((node) => node.title).join(" ")} ${all("[aria-label]").map((node) => node.getAttribute("aria-label")).join(" ")}`).replaceAll("not on this computer", "");
const FREE = /runs here|nothing to pay|this computer/i;

it("shows the Claude model name in the chat header and Model settings", () => {
  const bot = botOn({ instanceId: "claude", model: "claude@opus" });
  const ready = { ...claude, models: { default: "opus", options: [{ id: "opus", selectionId: "claude@opus", label: "Opus" }] } };
  const header = () => h(ChatHeader, { bot, messages: [], mascotMotion: null, findOpen: false, onToggleFind: fixture.dispatch, settingsPanelOpen: false, onToggleSettingsPanel: fixture.dispatch });
  page(bot, [{ ...claude, models: { default: "", options: [] } }]);
  const chat = mount(header());
  expect(chat.container.querySelector('[aria-label^="Thread model:"]')?.textContent).toMatch(/^Opus(?: · |$)/);
  page(bot, [ready]);
  chat.rerender(header());
  mount(h(ModelPart, { ctx: { bot, section: "model", desktop: true, state: fixture.state, dispatch: fixture.dispatch, engine: ready } as never }));
  const label = $("[data-model-card] b")?.textContent;
  expect(label).toBe("Opus");
  expect(chat.container.querySelector('[aria-label^="Thread model:"]')?.textContent?.split(" · ")[0]).toBe(label);
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  chat.unmount();
  const narrow = mount(header());
  expect(narrow.container.querySelector("[data-chip-line]")?.textContent).toBe("Uses Opus · Claude. Change");
  bot.modelSelection = { instanceId: "claude", model: "claude@fixture-model" };
  narrow.rerender(header());
  expect(narrow.container.querySelector("[data-chip-line]")?.textContent).toBe("Uses Fixture Model · Claude. Change");
});

it.each([
  ["a cloud model", "ollama::kimi-k3:cloud", "runs on ollama.com", "These models run on ollama.com, not on this computer.", "Next message uses kimi-k3:cloud, on Pi through Ollama (ollama.com)"],
  ["an untagged copy of one", "ollama::helper", "runs on ollama.com", "These models run on ollama.com, not on this computer.", "Next message uses helper, on Pi through Ollama (ollama.com)"],
  ["one whose place nobody knows", "ollama::fresh", "through Ollama", "You reach these models through Ollama. Murage can't tell where they run or who pays.", "Next message uses fresh, on Pi through Ollama"],
])("Ollama serving %s: never here, never free, and it says what is known", async (_name, model, payer, about, next) => {
  const others = { ...pi, models: { default: "", options: pi.models.options.filter((option) => (option as { id: string }).id === model) } };
  const bot = botOn({ instanceId: "pi", model });
  await open(bot, [fuigo, others]);
  expect($("[data-chip-payer]")?.textContent).toBe(` · ${payer}`);
  expect($("[data-account-about]")?.textContent).toBe(about);
  expect(said()).not.toMatch(FREE);
  await type(model.split("::")[1]!);
  expect(all("[data-model-choice]")).toHaveLength(1);
  expect(said()).not.toMatch(FREE);
  await press($("[data-model-choice]"));
  await act(async () => { fixture.dispatch.mock.calls[0]![0].saved?.(); });
  expect($('[role="status"].sr-only')!.textContent!.toLowerCase()).toBe(next.toLowerCase());
  cleanup();
  mount(h(BotFollowModelRow, { bot: botOn({ instanceId: "pi", model }, { tasks: [{ id: "x", followsBotModel: false }] }) }));
  expect($("[data-follow-model-row] button")!.textContent).toBe(`Switch them too · ${payer}`);
});
it("keeps the known Ollama cloud disclosure when its model is unlisted", async () => {
  await open(botOn({ instanceId: "pi", model: "ollama::kimi-k3:cloud" }), [fuigo, { ...pi, models: { default: "", options: [] } }]);
  expect($("[data-chip-payer]")?.textContent).toBe(" · runs on ollama.com");
});
it("one Ollama is up to three accounts: what runs here, what runs on ollama.com, and what nobody can say", async () => {
  await open(botOn({ instanceId: "pi", model: "ollama::qwen3" }));
  for (const [id, label, models] of [["local", "On this computer", ["qwen3"]], ["ollama-cloud", "Through Ollama (ollama.com)", ["helper", "kimi-k3:cloud"]], ["through:Ollama", "Through Ollama", ["fresh"]]] as const) {
    const section = account(id)!;
    expect(section.textContent).toContain(label);
    if (!section.querySelector("[data-model-choice]")) await press(section.querySelector("button"));
    expect([...section.querySelectorAll("[data-model-choice]")].map(node => JSON.parse(node.getAttribute("data-model-key")!)[2].split("::")[1]).sort()).toEqual(models);
  }
});

/** A server that answers on this computer and that nobody recognised (a proxy, for all Murage knows), and one the owner named. */
const unknown = (id: string, server: string, over: object = {}) => ({ id, label: `${id.split("::")[1]} · ${server}`, localServer: server, custom: true, ...over });
const servers = engine("pi", "piAgent", "Pi", [served("qwen3", { localPlace: "here" }), unknown("llamacpp::house", "127.0.0.1:8080"), unknown("vllm::house", "127.0.0.1:8000"), unknown("srv_abcdefgh::house", "Workshop")]);
it.each([["the menu", {}], ["the phone sheet and the settings column", { contained: true }]])("an unrecognised server is named, stays usable and is never free or here: %s", async (_where, props) => {
  await open(botOn({ instanceId: "pi", model: "llamacpp::house" }), [fuigo, claude, servers], props);
  expect($("[data-chip-payer]")?.textContent).toBe(" · through 127.0.0.1:8080");
  expect(account("local")?.textContent).toContain("On this computer");
  for (const [id, name] of [["through:127.0.0.1:8080", "127.0.0.1:8080"], ["through:127.0.0.1:8000", "127.0.0.1:8000"], ["through:Workshop", "Workshop"]] as const) {
    const section = account(id)!;
    expect(section.textContent).toContain(`Through ${name}`);
    if (!section.querySelector("[data-model-choice]")) await press(section.querySelector("button"));
    expect(section.querySelector("[data-account-about]")?.textContent).toBe(`You reach these models through ${name}. Murage can't tell where they run or who pays.`);
    expect(section.querySelectorAll("[data-model-choice]")).toHaveLength(1);
  }
  await type("house");
  expect(all("[data-model-choice]")).toHaveLength(3);
  for (const node of all("[data-model-choice]")) expect(node.textContent).toMatch(/Pi · through (127\.0\.0\.1:80[08]0|Workshop)/);
  for (const node of all("[data-model-choice]")) expect(node.textContent).not.toMatch(FREE);
  await press(all("[data-model-choice]").find((node) => node.textContent!.includes("Workshop")));
  expect(fixture.dispatch.mock.calls.at(-1)![0]).toMatchObject({ type: "setModel", selection: { instanceId: "pi", model: "srv_abcdefgh::house" } });
});
it("a signed-in engine that only lists local and Flux models is in the column, with its own name, and offers nothing it does not have", async () => {
  const qwen = engine("qwen", "qwenAgent", "Qwen", [served("qwen3", { localPlace: "here" }), ...FLUX]);
  await open(botOn({ instanceId: "fuigo", model: "flux-auto" }), [fuigo, qwen]);
  expect(account("engine:qwen")!.querySelector(".mp-name > span")!.textContent).toBe("Qwen");
  expect(account("engine:qwen")!.querySelector(".mp-status")!.textContent).toBe("Ready");
  await press(account("engine:qwen"));
  expect(all("[data-model-choice]").map(node => JSON.parse(node.dataset.modelKey!))).toEqual([["qwen", null, "flux-auto"], ["qwen", null, "flux-fast"], ["qwen", null, "ollama::qwen3"]]);
  expect($("[data-account-broken]")).toBeNull();
});
it("a row another engine would answer says that engine's name, in the list and in the search", async () => {
  const all3 = [served("qwen3", { localPlace: "here" }), served("pebble", { localPlace: "here" })];
  const codex = engine("codex", "codex", "Codex", all3.slice(0, 1)), both = engine("pi", "piAgent", "Pi", all3);
  await open(botOn({ instanceId: "codex", model: "ollama::qwen3" }), [codex, both]);
  expect(all("[data-model-choice]").map(node => JSON.parse(node.dataset.modelKey!))).toEqual([["codex", null, "ollama::qwen3"]]);
  await type("ollama");
  expect(all("[data-model-choice]").map(node => [JSON.parse(node.dataset.modelKey!)[2], node.querySelector("small")!.textContent]).sort()).toEqual([
    ["ollama::pebble", "Pi · on this computer · Ollama"], ["ollama::qwen3", "ChatGPT · on this computer · Ollama"], ["ollama::qwen3", "Pi · on this computer · Ollama"],
  ]);
  await press(all("[data-model-choice]").find((node) => node.textContent!.includes("pebble")));
  expect(fixture.dispatch.mock.calls.at(-1)![0]).toMatchObject({ type: "setModel", selection: { instanceId: "pi", model: "ollama::pebble" } });
});

it.each([
  ["an old Flux id", "old-flux", [{ id: "legacy-flux", preset: "flux", label: "Flux Router", enabled: true, configured: true, protocol: "openai", revision: "1", catalog: { stale: false, fetchedAt: 1, models: [] } }]],
  ["an old Flux id, before any list has come", "old-flux", null],
  ["a Flux connection before its list has come", "bank-flux", null],
])("%s is Flux credit: on the button, in the list, and before Switch them too", async (_name, connectionId, connections) => {
  fixture.connections = connections;
  const selection = { instanceId: "fuigo", model: "flux-auto", connectionId };
  await open(botOn(selection));
  expect($("[data-chip-payer]")?.textContent).toMatch(/^ · Flux/);
  expect(said()).not.toContain("An account you removed");
  const used = $("[data-in-use]")!.closest("[data-account]")!;
  expect(used.textContent).toContain("Fuigo");
  expect(account("flux")?.textContent).toContain("Flux credit");
  await press(account("engine:claude"));
  expect($("[data-just-looking]")?.textContent).toContain("Sable still uses Fuigo, Auto with Flux Router");
  cleanup();
  mount(h(BotFollowModelRow, { bot: botOn(selection, { tasks: [{ id: "x", followsBotModel: false }] }) }));
  await settle();
  expect($("[data-follow-model-row] button")!.textContent).toBe("Switch them too · Flux credit");
});
it.each([
  ["a subscription", { instanceId: "claude", model: "claude-opus-5-5" }, "Claude subscription"],
  ["an own key", { instanceId: "claude", model: "claude-opus-5-5", connectionId: "key-1" }, "Anthropic, you pay them"],
  ["this computer", { instanceId: "pi", model: "ollama::qwen3" }, "this computer"],
  ["a connection that is gone", { instanceId: "claude", model: "claude-opus-5-5", connectionId: "gone" }, "An account you removed"],
])("Switch them too names the payer before the press: %s", async (_name, selection, payer) => {
  fixture.connections = null;
  const bot = botOn(selection, { tasks: [{ id: "x", followsBotModel: false }] });
  page(bot, [fuigo, claude, pi]);
  mount(h(BotFollowModelRow, { bot }));
  await settle();
  expect($("[data-follow-model-row] button")!.textContent).toBe(`Switch them too · ${payer}`);
});
it("on a paired phone Switch them too is off and says where to do it", async () => {
  fixture.desktop = false;
  const bot = botOn({ instanceId: "fuigo", model: "flux-auto" }, { tasks: [{ id: "x", followsBotModel: false }] });
  page(bot, [fuigo]);
  mount(h(BotFollowModelRow, { bot }));
  expect($<HTMLButtonElement>("[data-follow-model-row] button")!.disabled).toBe(true);
  expect($("[data-follow-model-row]")!.textContent).toContain("Change this in the Murage app on your computer.");
});

it("on a paired phone the effort in a bot's settings is off and says where to change it", async () => {
  fixture.desktop = false;
  const bot = botOn({ instanceId: "claude", model: "claude-opus-5-5" });
  page(bot, [claude]);
  mount(h(ModelPart, { ctx: { bot, section: "model", desktop: false, state: fixture.state, dispatch: fixture.dispatch, patch: fixture.dispatch, engine: claude } as never }));
  const card = $("#bot-setting-effort")!, levels = card.querySelector("select")!;
  expect(levels.options.length).toBeGreaterThan(2);
  expect(levels.disabled).toBe(true);
  expect(card.querySelector("button:not(:disabled)")).toBeNull();
  expect(card.textContent).toContain("Change this in the Murage app on your computer.");
});
it("a search keeps the engine named in the result", async () => {
  await open(botOn({ instanceId: "claude", model: "claude-opus-5-5" }));
  await press(account("engine:fuigo"));
  await type("flux fast");
  await press(all("[data-model-choice]").find(node => node.textContent?.includes("Claude · with Flux Router")));
  expect(fixture.dispatch.mock.calls[0]![0].selection).toEqual({ instanceId: "claude", model: "flux-fast" });
});
it("used up is said once with its time, and the button says it too", async () => {
  fixture.usage = [{ id: "x", engine: "Claude", instanceId: "claude", bot: null, status: "current", checkedAt: NOW, freshUntil: NOW + 60_000, refreshing: false, windows: [{ label: "Claude", usedPercent: 100, resetsAt: Date.now() + 4 * 86_400_000, windowSeconds: 604_800, limitReached: true }] }];
  const app = await open(botOn({ instanceId: "claude", model: "claude-opus-5-5" }));
  expect(app.container.querySelector('[aria-haspopup="dialog"]')!.textContent).toMatch(/Used up until \w+ \d\d:\d\d/);
  expect(($("[data-model-picker-content]")!.textContent!.match(/Used up until/g) ?? [])).toHaveLength(1);
});
it.each([["another bot's, under this bot's name", "other", 0], ["this bot's, under its old name", undefined, 1]] as const)("used up is said for the bot the report is about: %s", async (_why, id, times) => {
  const bot = botOn({ instanceId: "claude", model: "claude-opus-5-5" });
  fixture.usage = [{ id: "x", engine: "Claude", instanceId: "claude", bot: id ? bot.name : "Old name", botId: id ?? bot.id, status: "current", checkedAt: NOW, freshUntil: NOW + 60_000, refreshing: false, windows: [{ label: "Claude", usedPercent: 100, resetsAt: Date.now() + 4 * 86_400_000, windowSeconds: 604_800, limitReached: true }] }];
  const app = await open(bot);
  expect(app.container.querySelector('[aria-haspopup="dialog"]')!.textContent!.match(/Used up until/g) ?? []).toHaveLength(times);
  expect($("[data-model-picker-content]")!.textContent!.match(/Used up until/g) ?? []).toHaveLength(times);
});
it("nothing to refresh by hand: opening reads the lists past their time again, and managing accounts is under Add another", async () => {
  const model = (id: string, label: string) => ({ id, label, connectionId: "key-1", preset: "anthropic", enabled: true, chatEligible: true, capabilities: { chat: true }, outputModalities: ["text"] });
  const row = (stale: boolean, models: object[]) => ({ id: "key-1", preset: "anthropic", label: "Anthropic", enabled: true, configured: true, protocol: "anthropic", revision: "1", catalog: { stale, fetchedAt: 1, models } });
  fixture.connections = [row(true, [model("old", "Old one")])];
  fixture.refreshed = () => { fixture.connections = [row(false, [model("old", "Old one"), model("new", "New one")])]; };
  await open(botOn({ instanceId: "claude", model: "old", connectionId: "key-1" }));
  expect(fixture.calls.filter((call) => call.startsWith("POST"))).toEqual(["POST /api/provider-connections/key-1/refresh"]);
  expect(all('[data-account="connection:key-1"] [data-model-choice] b').map((node) => node.textContent).sort()).toEqual(["New one", "Old one"]);
  expect(all(".mp-head button")).toEqual([]);
  await press($("[data-add-account]"));
  await press(all("[data-add-panel] button").find((node) => node.textContent === "Manage models and providers"));
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "models" });
});
it("looking at another engine leaves the search and only its own choices available", async () => {
  await open(botOn({ instanceId: "claude", model: "claude-opus-5-5" }));
  await press(account("engine:fuigo"));
  expect($('input[type="search"]')!.closest("[hidden]")).toBeNull();
  expect(all("[data-model-choice]").map(node => JSON.parse(node.dataset.modelKey!))).toEqual([["fuigo", null, "flux-auto"], ["fuigo", null, "flux-fast"]]);
  expect(fixture.dispatch).not.toHaveBeenCalled();
});
it.each([["opens your browser", true, "Opens your browser"], ["opens settings", false, "Opens settings"]])("Connect Flux %s when that is what the press does", async (_name, browser, words) => {
  const start = vi.fn(async () => ({ error: "stopped here" }));
  if (browser) (window as { muragebox?: unknown }).muragebox = { fluxSignin: start, localEngineLogin: {} };
  const config = { modelConnections: [], fluxDesktopSignin: browser, fluxSignin: browser };
  await open(botOn({ instanceId: "claude", model: "claude-opus-5-5" }), [{ ...claude, models: { default: "", options: claude.models.options.slice(0, 1) } }], {}, config);
  await press(account("engine:fuigo"));
  const button = $("[data-connect-flux] button")!;
  expect(button.textContent).toBe("Connect Flux Router");
  expect($("[data-connect-flux]")!.textContent).toContain(words);
  await press(button);
  const opened = fixture.dispatch.mock.calls.some(([action]) => action.type === "toggleAppSettings");
  expect(opened).toBe(!browser);
});
it("a Flux list that cannot be read says so on opening and while searching", async () => {
  fixture.connections = [{ id: "legacy-flux", preset: "flux", label: "Flux Router", enabled: true, configured: true, protocol: "openai", revision: "1", catalog: { stale: true, fetchedAt: 1, models: [], error: { code: "offline", message: "Fixture offline" } } }];
  await open(botOn({ instanceId: "fuigo", model: "flux-auto" }));
  const alert = () => all('[data-picker-notes] [role="alert"]').map((node) => node.textContent);
  expect(alert()).toEqual([expect.stringContaining("Some model lists could not refresh.")]);
  await type("flux fast");
  expect(all("[data-model-choice]").length).toBeGreaterThan(0);
  expect(alert()).toEqual([expect.stringContaining("Some model lists could not refresh.")]);
});

it.each([{ cwd: "/second" }, { tasksTotal: 3 }])("Switch them too with separate folders or unseen chats omits the plan %j", async over => {
  const bot = botOn({ instanceId: "claude", model: "claude-opus-5-5" }, {
    tasks: [{ id: "x", followsBotModel: false }, { id: "y", followsBotModel: false, cwd: over.cwd }], tasksTotal: over.tasksTotal,
  });
  page(bot, [fuigo, claude]);
  mount(h(BotFollowModelRow, { bot }));
  await settle();
  expect($("[data-follow-model-row] button")!.textContent).toBe("Switch them too");
});
it("browsing a folder-dependent backup neither promises a plan nor saves it", async () => {
  const bot = botOn({ instanceId: "fuigo", model: "flux-auto" }, { tasks: [{ id: "x", cwd: "/first" }] });
  page(bot, [fuigo, claude]);
  mount(h(LimitBackupRow, { bot }));
  const select = $<HTMLSelectElement>("[data-limit-backup] select")!;
  await act(async () => { select.value = "claude"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
  expect([select.options[1]!.text, fixture.calls.filter(call => call.startsWith("PUT")), all("[data-limit-backup] select").length]).toEqual(["Claude", [], 2]);
});
it("the phone follows account renames and removal while the picker stays closed", async () => {
  const bot = botOn({ instanceId: "claude", model: "claude-opus-5-5", connectionId: "key-1" });
  fixture.connections = [{ ...NAMED[3], enabled: true, catalog: { models: [] } }];
  page(bot, [claude]);
  const line = () => h(ModelChipLine, { bot, named: "Opus" });
  const app = mount(line());
  await settle();
  expect(document.body.textContent).toContain("Anthropic, you pay them");
  page(bot, [claude], { modelConnections: [{ ...NAMED[3], label: "Studio" }] });
  app.rerender(line());
  expect(document.body.textContent).toContain("Studio, you pay them");
  page(bot, [claude], { modelConnections: [] });
  app.rerender(line());
  expect(document.body.textContent).not.toContain("you pay them");
});

it("the Model card for an Ollama pick does not ask for a Fuigo login", async () => {
  const local = { ...engine("fuigo", "fuigoAgent", "Fuigo", [served("small")]), snapshot: { state: "available", authenticated: false } };
  const bot = botOn({ instanceId: "fuigo", model: "ollama::small" });
  page(bot, [local]);
  mount(h(ModelPart, { ctx: { bot, section: "model", desktop: false, state: fixture.state, dispatch: fixture.dispatch, engine: local } as never }));
  await settle();
  const card = $("#bot-setting-model")!;
  expect(card.textContent).toContain("small");
  expect(card.textContent).not.toContain("Fuigo needs you to sign in");
});

it.each([
  ["signed out", { authenticated: false }],
  ["still checking", { authUnverified: true }],
])("Codex %s never claims a subscription in the picker or chip", async (_, reading) => {
  const codex = engine("codex", "codex", "Codex", [{ id: "sample", label: "Sample" }]);
  await open(botOn({ instanceId: "codex", model: "sample" }), [{ ...codex, snapshot: { state: "available", billing: "subscription", ...reading } }]);
  expect(said()).not.toMatch(/your subscription|ChatGPT subscription|signed in\. Paid/i);
  expect(account("engine:codex")).toBeTruthy();
});

it("Codex keeps models usable without saying signed in during an unanswered check", async () => {
  const codex = engine("codex", "codex", "Codex", [{ id: "sample", label: "Sample" }]);
  await open(botOn({ instanceId: "codex", model: "sample" }), [{ ...codex, snapshot: { state: "available", authUnverified: true } }]);
  expect(said()).not.toMatch(/signed in/i);
  expect(account("engine:codex")?.textContent).toContain("Checking Codex's sign-in");
  expect($("[data-account-about]")?.textContent).toContain("Checking Codex's sign-in");
  expect($("[data-model-choice]")).toBeTruthy();
});

it("marks the Flux payer separately from the engine in the list and search", async () => {
  await open(botOn({ instanceId: "fuigo", model: "flux-auto" }), [fuigo, claude], { payer: true });
  const mark = 'svg[stroke="#ff6b35"] path[d^="M9 19h8.5"]';
  expect(account("engine:fuigo")?.querySelector('path[d^="M16.005"]')).toBeTruthy();
  expect(account("engine:fuigo")?.querySelector(mark)).toBeNull();
  expect.soft(account("flux")?.querySelector(`.mp-section ${mark}`)).toBeTruthy();
  await type("flux fast");
  const result = all("[data-row-pays]").find(row => row.textContent?.includes("Claude · with Flux Router"));
  expect(result?.querySelector(mark)).toBeTruthy();
});

const CREDIT = (fingerprint = "fp") => ({ fingerprint, credit: { usd: 12.4, checkedAt: Date.now() - 130_000 } });
const creditAsks = () => fixture.calls.filter((call) => call === "GET /api/flux-credit").length;
const fluxHead = () => account("flux")?.querySelector(".mp-section > span")?.textContent;
it("the Flux credit left and its age stand next to Flux Router, asked for on opening and then once a minute, never while the picker is closed", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    fixture.credit = () => CREDIT();
    const bot = botOn({ instanceId: "fuigo", model: "flux-auto" }), config = { modelConnections: NAMED, spend: { keyFingerprint: "fp" } };
    page(bot, [fuigo, claude], config);
    const app = mount(h(ModelPicker, { bot, threadId: "t" })), chip = app.container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]');
    await settle();
    expect(creditAsks()).toBe(0);
    await press(chip);
    expect(fluxHead()).toBe("Flux credit · $12.40 · Reported 2 minutes ago");
    expect(creditAsks()).toBe(1);
    await act(async () => { vi.advanceTimersByTime(59_999); });
    expect(creditAsks()).toBe(1);
    // a read that fails takes the amount away: what is not known is not shown
    fixture.credit = undefined;
    await act(async () => { vi.advanceTimersByTime(1); });
    await settle();
    expect(creditAsks()).toBe(2);
    expect(fluxHead()).toBe("Flux credit");
    await press(chip);
    await act(async () => { vi.advanceTimersByTime(600_000); });
    expect(creditAsks()).toBe(2);
  } finally { vi.useRealTimers(); }
});
it.each([
  ["Flux is not connected", { spend: { keyFingerprint: null } }, () => CREDIT(), 0],
  ["this is not the owner's computer", {}, () => CREDIT(), 0],
  ["Flux did not say", { spend: { keyFingerprint: "fp" } }, () => ({ fingerprint: "fp", credit: null }), 1],
  ["it was read with another key", { spend: { keyFingerprint: "fp" } }, () => CREDIT("old"), 1],
])("no amount at all, never a zero, when %s", async (_why, config, credit, asks) => {
  fixture.credit = credit;
  await open(botOn({ instanceId: "fuigo", model: "flux-auto" }), [fuigo, claude], {}, { modelConnections: NAMED, ...config });
  expect(fluxHead()).toBe("Flux credit");
  expect(said()).not.toContain("$0");
  expect(creditAsks()).toBe(asks);
});
