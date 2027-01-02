// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// The model picker, version 5, as a person uses it (1.0.28): looking and searching switch nothing, one press switches exactly the
// model, engine and payer its row named, no plan figure is drawn that an engine did not report, and paid credit is always said.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { initialState, type Bot } from "../state/store";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { ModelPicker } from "./ModelPicker";
import { BotFollowModelRow, LimitBackupRow } from "./BotModelRows";
import { InboxEngineSignInRow } from "./InboxEngineSignInRow";
import { OutsideEngineNote } from "./engine/OutsideEngineNote";
import { UseFuigoInstead } from "./engine/UseFuigoInstead";

const fixture = vi.hoisted(() => ({ state: {} as typeof initialState, dispatch: vi.fn(), calls: [] as string[], connections: [] as unknown[], usage: [] as unknown[] }));
vi.mock("@/state/store", async original => ({
  ...await original<typeof import("../state/store")>(),
  useStoreIfAny: () => ({ state: fixture.state }),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch, refreshInstances: async () => {} }),
  api: async (path: string, init?: { method?: string }) => {
    fixture.calls.push(`${init?.method ?? "GET"} ${path}`);
    if (path !== "/api/plan-usage" && !fixture.connections) throw new Error("Offline");
    return path === "/api/plan-usage" ? { accounts: fixture.usage, serverNow: NOW } : { connections: fixture.connections };
  },
}));
vi.mock("@/lib/use-surface", async original => ({ ...await original<typeof import("../lib/use-surface")>(), useDesktopSurface: () => true }));
const NOW = Date.UTC(2026, 11, 25, 12);

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); localStorage.clear(); Object.assign(fixture, { calls: [], connections: [], usage: [] }); });

const engine = (instanceId: string, driverKind: string, displayName: string, models: string[], over: object = {}) => ({
  instanceId, driverKind, displayName, enabled: true, cli: "fixture", capabilities: { effortLevels: ["low", "high"] },
  snapshot: { state: "available", authenticated: true, ...(over as { billing?: string }) }, models: { default: models[0], options: models.map((id) => ({ id, label: id === "own/llama" ? "Own Llama" : id, ...(id.startsWith("own/") ? { custom: true, provider: "Own" } : {}), ...(id.startsWith("ollama::") ? { localServer: "Ollama", localPlace: "here", custom: true } : {}) })) },
});
const FLUX = ["flux-auto", "flux-fast", "flux-pinned-claude-opus-5-5"];
const fuigo = engine("fuigo", "fuigoAgent", "Fuigo", FLUX);
const claude = engine("claude", "claudeAgent", "Claude", ["claude-opus-5-5", "claude-sonnet-5-5", ...FLUX], { billing: "subscription" });
const codex = engine("codex", "codex", "Codex", ["gpt-6.1-sol", ...FLUX.map((id) => `flux::${id}`)], { billing: "subscription" });
const pi = engine("pi", "piAgent", "Pi", ["own/llama", "ollama::qwen3"]);
const ownKey = { id: "key-1", preset: "anthropic", label: "Anthropic", enabled: true, configured: true, protocol: "anthropic", revision: "1", catalog: { stale: false, fetchedAt: 1, models: [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", connectionId: "key-1", preset: "anthropic", enabled: true, chatEligible: true, capabilities: { chat: true }, outputModalities: ["text"] }] } };
type Selection = { instanceId: string; model: string; connectionId?: string; effort?: string };
const botOn = (modelSelection: Selection, over: object = {}) => ({ id: "bot", name: "Sable", threadId: "t", busy: false, tasks: [], modelSelection, ...over }) as unknown as Bot;

async function open(bot: Bot, instances: object[] = [fuigo, claude, codex, pi], props: object = {}) {
  fixture.state = { ...initialState, bots: [bot], instances: instances as typeof initialState.instances };
  const app = mount(h(ModelPicker, { bot, threadId: bot.threadId, ...props }));
  await act(async () => { app.container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click(); });
  await act(async () => { await vi.dynamicImportSettled(); });
  await act(async () => { await Promise.resolve(); });
  return app;
}
const $ = <T extends HTMLElement = HTMLElement>(css: string) => document.querySelector<T>(css);
const all = (css: string) => [...document.querySelectorAll<HTMLElement>(css)];
const press = async (node: HTMLElement | null | undefined) => { expect(node).toBeTruthy(); await act(async () => { node!.click(); }); };
const key = async (name: string) => { await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); }); };
const type = async (value: string) => { const input = $<HTMLInputElement>('input[type="search"]')!; await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); }); };
const account = (id: string) => $<HTMLButtonElement>(`[data-account="${id}"]`);
const row = (text: string) => all("[data-model-choice]").find((node) => node.querySelector("b")?.textContent === text);

const SETUPS: [string, Selection, string, string][] = [
  ["a Claude subscription", { instanceId: "claude", model: "claude-opus-5-5", effort: "high" }, "engine:claude", "Claude plan"],
  ["Codex", { instanceId: "codex", model: "gpt-6.1-sol" }, "engine:codex", "ChatGPT plan"],
  ["Flux through Fuigo", { instanceId: "fuigo", model: "flux-auto" }, "flux", "Flux Router"],
  ["Flux through Claude Code", { instanceId: "claude", model: "flux-auto" }, "flux", "Flux Router"],
  ["Flux through Codex", { instanceId: "codex", model: "flux::flux-auto" }, "flux", "Flux Router"],
  ["a local model", { instanceId: "pi", model: "ollama::qwen3" }, "local", "this computer"],
  ["an own key", { instanceId: "fuigo", model: "claude-opus-5-5", connectionId: "key-1" }, "connection:key-1", "your key"],
];
it.each(SETUPS)("%s: the chip names the payer, and opening, looking everywhere, searching and closing change nothing", async (_name, selection, inUse, payer) => {
  fixture.connections = [ownKey];
  const bot = botOn(selection);
  await open(bot);
  expect($("[data-chip-payer]")?.textContent).toBe(` · ${payer}`);
  expect(account("engine:" + selection.instanceId)!.querySelector("[data-in-use]")).not.toBeNull();
  expect($(`[data-account="${inUse}"]`)).toBeTruthy();
  expect(all("[data-in-use]")).toHaveLength(1);
  expect(all('[data-model-choice][aria-checked="true"]')).toHaveLength(1);
  for (const node of all(".mp-acct")) { await press(node); node.focus(); }
  await press(account("engine:fuigo"));
  account("engine:fuigo")!.focus();
  for (const name of ["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft"]) await key(name);
  await type("opus");
  await type("");
  await key("Escape");
  expect(fixture.dispatch).not.toHaveBeenCalled();
  // nothing is written, and no engine is asked for anything
  expect(fixture.calls.filter((call) => !call.startsWith("GET /api/provider-connections") && !["GET /api/plan-usage", "GET /api/engine-health"].includes(call))).toEqual([]);
  expect(bot.modelSelection).toEqual(selection);
});

it("the same model in three accounts has every route, each with where it runs and who pays; a press sends exactly that row", async () => {
  fixture.connections = [ownKey];
  const bot = botOn({ instanceId: "claude", model: "claude-opus-5-5", effort: "high" });
  const app = await open(bot);
  await type("opus 5.5");
  const rows = all("[data-model-choice]");
  expect(rows.map((node) => node.querySelector("small")!.textContent).sort()).toEqual(["ChatGPT · with Flux Router · Flux credit", "Claude · with Flux Router · Flux credit", "Claude · with your Anthropic key", "Claude · with your Claude plan", "Fuigo · with Flux Router · Flux credit", "Fuigo · with your Anthropic key"]);
  expect($("[data-search-line]")?.textContent).toBe("1 model in 6 places. Each line says the engine and how you pay.");
  await press(rows.find((node) => node.textContent!.includes("Fuigo · with your Anthropic key")));
  expect(fixture.dispatch).toHaveBeenCalledOnce();
  const { selection } = fixture.dispatch.mock.calls[0]![0];
  expect(selection).toEqual({ instanceId: "fuigo", model: "claude-opus-5-5", connectionId: "key-1" });
  // Said when the server has it, not at the press.
  const said = () => document.querySelector('[role="status"].sr-only')!.textContent;
  expect(said()).toBe("");
  await act(async () => { app.rerender(h(ModelPicker, { bot: { ...bot, modelSelection: selection } as Bot, threadId: "t" })); });
  expect(said()).toBe("");
  await act(async () => { fixture.dispatch.mock.calls[0]![0].saved(); });
  expect(said()).toBe("Next message uses Claude Opus 5.5, on Fuigo with your Anthropic key");
});

it("the saved announcement uses the server and payer after the move", async () => {
  const bot = botOn({ instanceId: "fuigo", model: "flux-auto" });
  const app = await open(bot);
  await press(account("engine:pi"));
  await press(account("local")!.querySelector("button"));
  await press($('[data-model-key*="ollama"]'));
  const { selection, saved } = fixture.dispatch.mock.calls[0]![0];
  const moved = { ...pi, models: { ...pi.models, options: [{ id: selection.model, label: "Workshop model", custom: true, localServer: "Workshop" }] } };
  fixture.state = { ...fixture.state, instances: [fuigo, moved] as unknown as typeof initialState.instances };
  await act(async () => { app.rerender(h(ModelPicker, { bot: botOn(selection), threadId: "t" })); });
  const said = () => $('[role="status"].sr-only')!.textContent;
  expect(said()).toBe("");
  await act(async () => { saved(); });
  expect(said()).toMatch(/^Next message uses .*through Workshop$/);
  expect(said()).not.toMatch(/nothing to pay|Ollama/i);
});

it.each(["engine:fuigo", "engine:omp"])("the catalog cap follows browsing in both directions from %s", async (start) => {
  const native = engine("omp", "ompAgent", "OMP", ["fixture/model"]);
  const note = "Showing 128 of 130 models.";
  const omp = { ...native, models: { ...native.models, note } };
  const on = start === "engine:fuigo" ? { instanceId: "fuigo", model: "flux-auto" } : { instanceId: "omp", model: "fixture/model" };
  await open(botOn(on), [fuigo, omp]);
  for (const id of [start, start === "engine:fuigo" ? "engine:omp" : "engine:fuigo", start]) {
    await press(account(id));
    expect($("[data-model-catalog-note]")?.textContent).toBe(id === "engine:fuigo" ? undefined : note);
  }
  expect(fixture.dispatch).not.toHaveBeenCalled();
});

it("no press can move a person to paid credit without the words Flux credit on the row or over it", async () => {
  await open(botOn({ instanceId: "claude", model: "claude-opus-5-5" }));
  for (const node of all('[role="tab"]')) {
    await press(node);
    if (node.dataset.account !== "engine:pi") await press($("[data-exact-model]"));
    const flux = all('[data-model-choice][data-model-key*="flux-"]');
    if (node.dataset.account === "engine:pi") expect(flux).toEqual([]);
    else {
      expect(flux.length).toBeGreaterThan(2);
      for (const choice of flux) expect(choice.closest("section")?.querySelector(".mp-section")?.textContent).toContain("Flux credit");
    }
  }
  await type("opus");
  const results = all('[data-model-choice][data-model-key*="flux-"]');
  expect(results).not.toEqual([]);
  for (const choice of results) expect(choice.querySelector("[data-row-pays]")?.textContent).toContain("Flux credit");
});

it("looking at another account says nothing has changed, and what the other engine cannot do", async () => {
  const loses = { ...claude, capabilities: { effortLevels: ["low", "high"], browserMcp: true } };
  await open(botOn({ instanceId: "claude", model: "claude-opus-5-5" }), [fuigo, loses, codex]);
  expect($("[data-just-looking]")).toBeNull();
  expect($('[role="radiogroup"][aria-label="Effort"]')).not.toBeNull();
  await press(account("engine:codex"));
  expect($("[data-just-looking]")?.textContent).toBe("Just looking. Sable still uses Claude, Opus 5.5 with your Claude plan until you pick a model here.");
  expect($('[role="radiogroup"][aria-label="Effort"]')).toBeNull();
  expect($("[data-engine-switch-notice]")?.textContent).toContain("the browser isn't used");
  await press(account("engine:claude"));
  expect($("[data-engine-switch-notice]")).toBeNull();
});

it("Flux runs on Fuigo unless the person says otherwise, stays on the engine a bot already has, and changing it is a press", async () => {
  await open(botOn({ instanceId: "codex", model: "gpt-6.1-sol" }));
  await press(account("engine:fuigo"));
  expect($(".mp-title")?.textContent).toContain("Fuigo");
  expect($(".mp-about")?.textContent).toContain("Our own engine");
  await press(account("engine:codex"));
  expect($(".mp-about")?.textContent).not.toContain("Our own engine");
  expect($(".mp-right")?.textContent).toContain("Flux credit");
  // the bot is not on Flux: this names the engine for the model picked next, and switches nothing by itself
  expect(fixture.dispatch).not.toHaveBeenCalled();
  await press($('[data-flux-lean="fast"]'));
  expect(fixture.dispatch.mock.calls[0]![0].selection).toEqual({ instanceId: "codex", model: "flux::flux-fast" });
});
it("a bot on Flux through Claude Code: its own row keeps that engine, and picking Fuigo moves the same model there", async () => {
  await open(botOn({ instanceId: "claude", model: "flux-auto" }));
  expect(account("engine:claude")?.getAttribute("aria-selected")).toBe("true");
  expect($('[data-flux-lean="auto"]')?.getAttribute("aria-checked")).toBe("true");
  await press(account("engine:fuigo"));
  expect(fixture.dispatch).not.toHaveBeenCalled();
  await press($('[data-flux-lean="auto"]'));
  expect(fixture.dispatch.mock.calls[0]![0].selection).toEqual({ instanceId: "fuigo", model: "flux-auto" });
});

const reading = (over: object = {}, window: object = {}) => ({ id: "x", engine: "Claude", instanceId: "claude", bot: null, status: "current", checkedAt: NOW - 60_000, freshUntil: NOW + 60_000, refreshing: false,
  windows: [{ label: "Claude", usedPercent: 10, resetsAt: NOW + 3_600_000, windowSeconds: 18_000, limitReached: false }, { label: "Claude", usedPercent: 58, resetsAt: NOW + 4 * 86_400_000, windowSeconds: 604_800, limitReached: false, ...window }], ...over });
it("what is left of a plan is drawn exactly as the engine reported it: the tighter window, its reset", async () => {
  fixture.usage = [reading()];
  await open(botOn({ instanceId: "claude", model: "claude-opus-5-5" }));
  expect($("[data-plan-left]")?.dataset.planLeft).toBe("42");
  expect($("[data-plan-left]")?.textContent).toMatch(/42% left this week\s*resets Tue /);
  await press(account("engine:codex"));
  expect($("[data-plan-left]")).toBeNull();
});
it.each([
  ["never reported", []], ["too old", [reading({ status: "stale" })]], ["past its time", [reading({ freshUntil: NOW - 1 })]], ["of another engine", [reading({ instanceId: "claude-work" })]], ["of another bot", [reading({ bot: "Moss" })]],
  ["reported without a share", [reading({ windows: [{ label: "Claude", usedPercent: null, resetsAt: null, windowSeconds: 604_800, limitReached: false }] })]],
])("a reading that was %s draws no bar and no number", async (_name, usage) => {
  fixture.usage = usage;
  await open(botOn({ instanceId: "claude", model: "claude-opus-5-5" }));
  expect($("[data-plan-left]")).toBeNull();
  expect($(".mp-right")?.textContent).not.toContain("%");
});
it("an open picker stops offering paid credit when the plan resets on the server clock", async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  try {
    vi.setSystemTime(NOW + 86_400_000);
    fixture.usage = [reading({}, { usedPercent: 100, limitReached: true, resetsAt: NOW + 1000 })];
    await open(botOn({ instanceId: "claude", model: "claude-opus-5-5" }));
    expect($("[data-used] button")).not.toBeNull();
    await act(async () => { vi.advanceTimersByTime(1001); });
    expect($("[data-used]")).toBeNull();
    expect(account("engine:claude")?.textContent).not.toContain("Used up");
    expect($("[data-plan-left]")?.dataset.planLeft).toBe("90");
    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect($("[data-plan-left]")).toBeNull();
    expect(fixture.dispatch).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});
it("a used-up plan says until when, only in a chat that uses it, and offers the same model on Flux credit", async () => {
  fixture.usage = [reading({}, { usedPercent: 100, limitReached: true })];
  const app = await open(botOn({ instanceId: "claude", model: "claude-opus-5-5" }));
  expect(account("engine:claude")?.textContent).toContain("Used up");
  expect($("[data-used] b")?.textContent).toMatch(/^Used up until Tue \d\d:\d\d$/);
  expect($("[data-plan-left]")).toBeNull();
  expect($("[data-used]")?.textContent).toContain("the same model on Flux credit");
  await press($("[data-used] button"));
  expect(fixture.dispatch.mock.calls[0]![0].selection).toEqual({ instanceId: "fuigo", model: "flux-pinned-claude-opus-5-5" });
  app.unmount();
  await open(botOn({ instanceId: "codex", model: "gpt-6.1-sol" }));
  expect(account("engine:claude")!.textContent).not.toContain("Used up");
  await press(account("engine:claude"));
  expect($("[data-used]")).toBeNull();
});

it("the keyboard: opens on the model in use, moves in and between the columns, types into the search, and Escape clears then closes", async () => {
  const app = await open(botOn({ instanceId: "claude", model: "claude-opus-5-5" }));
  expect(document.activeElement).toBe(row("Opus 5.5"));
  await key("ArrowDown"); expect(document.activeElement).toBe(row("Sonnet 5.5"));
  await key("ArrowLeft"); expect(document.activeElement).toBe(account("engine:claude"));
  await key("ArrowDown"); expect(document.activeElement).toBe(account("engine:codex"));
  expect(account("engine:codex")!.getAttribute("aria-selected")).toBe("true");
  await key("ArrowRight"); expect((document.activeElement as HTMLElement).dataset.modelKey).toContain("gpt-6.1-sol");
  await key("g"); expect(document.activeElement).toBe($('input[type="search"]'));
  await type("gpt");
  await key("Escape"); expect($<HTMLInputElement>('input[type="search"]')!.value).toBe("");
  await key("Escape"); expect($("[data-model-picker-content]")).toBeNull();
  expect(document.activeElement).toBe(app.container.querySelector('[aria-haspopup="dialog"]'));
  expect(fixture.dispatch).not.toHaveBeenCalled();
});

it("a pick shows its check, then closes and gives the focus back", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const app = await open(botOn({ instanceId: "claude", model: "claude-opus-5-5" }));
    await press(row("Sonnet 5.5"));
    expect($("[data-model-picker-content]")).not.toBeNull();
    await act(async () => { vi.advanceTimersByTime(120); });
    expect($("[data-model-picker-content]")).toBeNull();
    expect(document.activeElement).toBe(app.container.querySelector('[aria-haspopup="dialog"]'));
  } finally { vi.useRealTimers(); }
});

it("a kept model stands at the top of its account and is remembered", async () => {
  await open(botOn({ instanceId: "claude", model: "claude-opus-5-5" }));
  await press($('[aria-label="Keep Sonnet 5.5 at the top"]'));
  expect(all('section[data-section="engine:claude"] [data-model-choice] b')[0]!.textContent).toBe("Sonnet 5.5");
  expect(JSON.parse(localStorage.getItem("murage-model-picker-v1")!).favorites).toHaveLength(1);
  expect(fixture.dispatch).not.toHaveBeenCalled();
});

it("at phone width Escape clears the search before closing the sheet", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  await open(botOn({ instanceId: "fuigo", model: "flux-auto" }));
  const search = () => $<HTMLInputElement>('[data-phone-sheet] input[type="search"]');
  search()!.focus();
  await type("opus");
  expect(search()?.value).toBe("opus");
  await key("Escape");
  expect(search()?.value).toBe("");
  await key("Escape");
  expect($("[data-phone-sheet]")).toBeNull();
  expect(fixture.dispatch).not.toHaveBeenCalled();
});

it("on a phone it is the sheet: one engine open at a time, the exact Flux models in place, and where a phone cannot sign in it says where", async () => {
  const grok = { ...engine("grok", "grokAgent", "Grok", ["grok-4.7"]), snapshot: { state: "available", authenticated: false } };
  await open(botOn({ instanceId: "fuigo", model: "flux-auto" }), [fuigo, claude, grok], { hideTrigger: true });
  expect($("[data-phone-sheet]")).not.toBeNull();
  expect(all('.mp-acct[data-account][aria-expanded="true"]').map((node) => node.dataset.account)).toEqual(["engine:fuigo"]);
  await press($("[data-exact-model]"));
  expect(row("Claude Opus 5.5")).toBeTruthy();
  await press($("[data-exact-model]"));
  await press(account("engine:grok"));
  expect(all("[data-account-open]").map((node) => node.dataset.accountOpen)).toEqual(["engine:grok"]);
  expect($("[data-account-open]")?.textContent).toContain("Sign in to Grok on your computer. Its models then show here.");
  await press(account("engine:claude"));
  await press(row("Opus 5.5"));
  expect(fixture.dispatch.mock.calls[0]![0].selection).toEqual({ instanceId: "claude", model: "claude-opus-5-5" });
});

it("an engine that does not start gives its own reason and a way to look again", async () => {
  await open(botOn({ instanceId: "claude", model: "claude-opus-5-5" }), [claude, { ...codex, cliCandidates: ["/opt/bin/codex"], snapshot: { state: "unavailable", reason: "It stopped at the start." } }]);
  await press(account("engine:codex"));
  expect($(".mp-right")?.textContent).toContain("It stopped at the start.");
  expect(all("[data-account-broken] button").map((node) => node.textContent)).toContain("Try again");
});

it("Add another keeps all three ways in, and the way to manage them", async () => {
  await open(botOn({ instanceId: "claude", model: "claude-opus-5-5" }));
  await press($("[data-add-account]"));
  expect(all("[data-add-door]").map((node) => node.dataset.addDoor)).toEqual(["engines", "key", "local", "top"]);
  await press($('[data-add-door="local"]'));
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "models", anchor: "local-models-heading" });
});

it("the backup choice says Flux credit wherever it would spend it, and nowhere else; a plan is said to be the subscription", async () => {
  const bot = botOn({ instanceId: "claude", model: "claude-opus-5-5" }, { limitBackup: { selection: { instanceId: "codex", model: "gpt-6.1-sol" }, routines: false, at: 1 } });
  fixture.state = { ...initialState, bots: [bot], instances: [fuigo, claude, codex] as unknown as typeof initialState.instances };
  mount(h(LimitBackupRow, { bot }));
  await act(async () => { await Promise.resolve(); });
  const [engines, models] = all("select") as HTMLSelectElement[];
  expect([...engines!.options].slice(1).map((option) => option.text)).toEqual(["Fuigo · Flux credit", "Codex · your subscription"]);
  const paid = [...models!.options].filter((option) => option.text.endsWith(" · Flux credit")).map((option) => option.value);
  expect(paid.sort()).toEqual(FLUX.map((id) => `flux::${id}`).sort());
});
it("a model on this computer names its server once, and its context", async () => {
  const local = engine("pi", "piAgent", "Pi", ["own/llama"]);
  local.models.options.push({ id: "ollama::qwen3", label: "Qwen3 · Ollama", custom: true, localServer: "Ollama", localPlace: "here", localTools: "pass", contextWindow: 65_536 } as never);
  await open(botOn({ instanceId: "pi", model: "ollama::qwen3" }), [fuigo, local]);
  const row = $('[data-model-key][aria-checked="true"]')!;
  expect(row.querySelector("b")!.textContent).toBe("Qwen3");
  expect(row.querySelector("small")!.textContent).toBe("Ollama · Tools work · 64K context");
});
it("in one column a refresh that failed is said while searching, and the list stays", async () => {
  await open(botOn({ instanceId: "claude", model: "claude-opus-5-5" }), undefined, { contained: true });
  await type("opus");
  fixture.connections = null as never;
  expect($('[role="alert"]')).toBeNull();
  // The lists are read again by themselves: on opening, and when an account changes in Settings.
  await act(async () => { window.dispatchEvent(new Event("murage:provider-connections-changed")); });
  await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
  expect($('[role="alert"]')!.textContent).toBeTruthy();
  expect(all("[data-model-choice]").length).toBeGreaterThan(0);
});
it("Use Fuigo instead says Flux credit where the press would spend it, and nothing where it would not", async () => {
  const words = (instances: object[]) => {
    fixture.state = { ...initialState, instances: instances as typeof initialState.instances };
    const wall = mount(h(UseFuigoInstead, { bot: botOn({ instanceId: "claude", model: "claude-opus-5-5" }) as never, engineName: "Claude", instances: fixture.state.instances }));
    const row = mount(h(InboxEngineSignInRow, { engine: { id: "claude", name: "Claude", usedBy: [] }, fuigoReady: true, onUseFuigo() {}, onOpenModels() {}, onDone() {}, bridge: {} as never } as never));
    const said = [wall, row].map(({ container }) => [...container.querySelectorAll("button")].find((button) => button.textContent!.startsWith("Use Fuigo instead"))!.textContent);
    cleanup();
    return said;
  };
  expect(words([fuigo, claude])).toEqual(["Use Fuigo instead · Flux credit", "Use Fuigo instead · Flux credit"]);
  expect(words([engine("fuigo", "fuigoAgent", "Fuigo", ["own/llama"]), claude])).toEqual(["Use Fuigo instead", "Use Fuigo instead"]);
});
it.each([["a chat", { threadId: "t" }], ["the bot's settings", { threadId: undefined, contained: true }]])("while the bot works, in %s, every account can be looked at and nothing can be changed (B14)", async (_where, props) => {
  const selection = { instanceId: "claude", model: "claude-opus-5-5" };
  await open(botOn(selection, { busy: true }), undefined, props);
  expect($("[data-thread-model-busy]")?.textContent).toBe("Sable is working. Stop it or wait for the answer, then change the model or effort.");
  for (const id of ["engine:codex", "engine:fuigo", "engine:claude"]) {
    await press(account(id));
    expect(all("[data-model-choice]").length).toBeGreaterThan(0);
    for (const node of all("[data-model-choice]")) await press(node);
  }
  expect($<HTMLFieldSetElement>(".mp-effort")?.disabled ?? true).toBe(true);
  expect(fixture.dispatch).not.toHaveBeenCalled();
});
it("a turn that starts with the menu open leaves the keyboard in the menu", async () => {
  const bot = botOn({ instanceId: "claude", model: "claude-opus-5-5" });
  const app = await open(bot);
  expect(document.activeElement).toBe(row("Opus 5.5"));
  const busy = { ...bot, busy: true } as Bot;
  fixture.state = { ...fixture.state, bots: [busy] };
  await act(async () => { app.rerender(h(ModelPicker, { bot: busy, threadId: "t" })); });
  await act(async () => { await new Promise((done) => setTimeout(done, 5)); });
  expect(document.activeElement).toBe(account("engine:claude"));
  await key("ArrowDown");
  expect(document.activeElement).toBe(account("engine:codex"));
});
it("on a phone the fold of exact Flux models says who pays, and each step keeps the focus", async () => {
  await open(botOn({ instanceId: "claude", model: "claude-opus-5-5" }), undefined, { hideTrigger: true });
  const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 5)); });
  await press(account("engine:fuigo"));
  $("[data-exact-model]")!.focus();
  await press($("[data-exact-model]")); await settle();
  expect($("[data-exact-model]")?.closest("section")?.textContent).toContain("Flux credit");
  expect(document.activeElement).toBe($("[data-exact-model]"));
  expect(row("Claude Opus 5.5")).toBeTruthy();
  await press($("[data-exact-model]")); await settle();
  expect(row("Claude Opus 5.5")).toBeUndefined();
  expect(document.activeElement).toBe($("[data-exact-model]"));
});
it("a menu opened again right after a pick is not shut by that pick", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const app = await open(botOn({ instanceId: "claude", model: "claude-opus-5-5" }));
    const chip = app.container.querySelector<HTMLElement>('[aria-haspopup="dialog"]');
    await press(row("Sonnet 5.5"));
    await press(chip);
    await press(chip);
    await act(async () => { vi.advanceTimersByTime(500); });
    expect($("[data-model-picker-content]")).not.toBeNull();
  } finally { vi.useRealTimers(); }
});
it("the Flux account says Flux credit in its line, a subscription never does", async () => {
  await open(botOn({ instanceId: "claude", model: "claude-opus-5-5" }));
  expect($("section[data-account=flux]")!.textContent).toContain("Flux credit");
  for (const id of ["engine:claude", "engine:codex"]) expect(account(id)!.textContent).not.toContain("Flux credit");
});
it("a window whose reset has passed since it was read is not drawn", async () => {
  fixture.usage = [reading({}, { resetsAt: NOW - 1 })];
  await open(botOn({ instanceId: "claude", model: "claude-opus-5-5" }));
  expect($("[data-plan-left]")?.dataset.planLeft).toBe("90");
});
it("every other button that moves a bot to Flux credit says so: the note of an outside engine, and Switch them too", async () => {
  const words = (instances: object[], selection: Selection) => {
    fixture.state = { ...initialState, instances: instances as typeof initialState.instances };
    const note = mount(h(OutsideEngineNote, { card: { outsideEngine: { name: "Claude", driver: "claudeAgent" } } as never, bot: botOn({ instanceId: "claude", model: "claude-opus-5-5" }) }));
    const follow = mount(h(BotFollowModelRow, { bot: botOn(selection, { tasks: [{ id: "x", followsBotModel: false }] }) }));
    const said = [note, follow].map(({ container }) => [...container.querySelectorAll("button")].map((button) => button.textContent!).find((text) => text.startsWith("Switch")));
    cleanup();
    return said;
  };
  expect(words([fuigo, claude], { instanceId: "fuigo", model: "flux-auto" })).toEqual(["Switch to Fuigo · Flux credit", "Switch them too · Flux credit"]);
  expect(words([engine("fuigo", "fuigoAgent", "Fuigo", ["own/llama"]), claude], { instanceId: "claude", model: "claude-opus-5-5" })).toEqual(["Switch to Fuigo", "Switch them too · Claude subscription"]);
});
it("with two Fuigo engines the inbox row says credit when one of them would spend it", () => {
  fixture.state = { ...initialState, instances: [fuigo, engine("fuigo-2", "fuigoAgent", "Fuigo 2", ["own/llama"]), claude] as unknown as typeof initialState.instances };
  const { container } = mount(h(InboxEngineSignInRow, { engine: { id: "claude", name: "Claude", usedBy: [] }, fuigoReady: true, onUseFuigo() {}, onOpenModels() {}, onDone() {}, bridge: {} as never } as never));
  expect(container.textContent).toContain("Use Fuigo instead · Flux credit");
});

const router = { ...ownKey, id: "legacy-flux", label: "Flux Router", protocol: "openai", preset: "flux", catalog: { stale: false, fetchedAt: 1, models: [] } };
it("browses every engine by name and keeps an exact choice on the engine pressed", async () => {
  fixture.connections = [ownKey];
  await open(botOn({ instanceId: "claude", model: "claude-opus-5-5" }), [codex, claude, fuigo, pi]);
  expect(all('[role="tab"] .mp-name > span:first-child').map(node => node.textContent)).toEqual(["Fuigo", "ChatGPT", "Claude", "Pi"]);
  await press(account("engine:codex"));
  expect($(".mp-right")?.textContent).toContain("With Flux Router");
  expect($(".mp-right")?.textContent).toContain("With your ChatGPT plan");
  expect($(".mp-right")?.textContent).not.toContain("Anthropic");
  await press($("[data-exact-model]"));
  expect(fixture.dispatch).not.toHaveBeenCalled();
  await press(row("Claude Opus 5.5"));
  expect(fixture.dispatch.mock.calls[0]?.[0].selection).toEqual({ instanceId: "codex", model: "flux::flux-pinned-claude-opus-5-5" });
});
it("names both ChatGPT sign-ins above their models and keeps the selected one open", async () => {
  const id = "signin-chatgpt", model = "gpt-6.1-sol";
  fixture.connections = [{ ...ownKey, id, preset: "chatgpt", protocol: "responses", label: "ChatGPT plan",
    catalog: { ...ownKey.catalog, models: [{ ...ownKey.catalog.models[0], id: model, label: "GPT-6.1 Sol", connectionId: id, preset: "chatgpt" }] } }];
  await open(botOn({ instanceId: "codex", model, connectionId: id }), [codex]);
  const section = (name: string) => all("button.mp-section").find(node => node.textContent?.includes(name));
  expect(section("ChatGPT plan · Murage sign-in")?.getAttribute("aria-expanded")).toBe("true");
  const native = section("ChatGPT plan · Codex sign-in");
  expect(native?.getAttribute("aria-expanded")).toBe("false");
  await press(native);
  await press(native!.closest("section")!.querySelector<HTMLElement>("[data-model-choice]"));
  expect(fixture.dispatch.mock.calls[0]?.[0].selection).toEqual({ instanceId: "codex", model });
});

it("on Cloud a metered Codex choice discloses the key without promising plan billing", async () => {
  const meta = document.createElement("meta");
  meta.name = "murage-home-id"; meta.content = "fixture"; document.head.append(meta);
  try {
    await open(botOn({ instanceId: "codex", model: "gpt-6.1-sol" }), [engine("codex", "codex", "Codex", ["gpt-6.1-sol"], { billing: "metered" }), fuigo]);
    expect($(".mp-key")?.textContent).toContain("Your ChatGPT key");
    expect($(".mp-quiet")?.textContent).toContain("On Murage Cloud, ChatGPT cannot use Flux Router.");
    expect($(".mp-right")?.textContent).not.toContain("ChatGPT plan");
  } finally { meta.remove(); }
});
it.each([claude, codex])("on Cloud never offers Flux under $displayName, even in search", async engine => {
  const meta = document.createElement("meta");
  meta.name = "murage-home-id"; meta.content = "fixture"; document.head.append(meta);
  try {
    fixture.connections = [router];
    await open(botOn({ instanceId: engine.instanceId, model: engine.models.default! }), [engine, fuigo]);
    await type("flux fast");
    expect(new Set(all("[data-model-choice]").map(node => JSON.parse(node.dataset.modelKey!)[0]))).toEqual(new Set(["fuigo"]));
    await type("");
    expect($(".mp-right")?.textContent).toContain("On Murage Cloud");
    expect($(".mp-right")?.textContent).not.toContain("With Flux Router");
  } finally { meta.remove(); }
});
it("one Grok keeps both engines selectable and refuses unverified Flux transport", async () => {
  fixture.connections = [router];
  await open(botOn({ instanceId: "api", model: "api-model" }), [engine("api", "grok", "Grok", ["api-model"]), engine("agent", "grokAgent", "Grok agent", ["agent-model"]), fuigo]);
  expect(all('[role="tab"] .mp-name > span:first-child').map(node => node.textContent)).toEqual(["Fuigo", "Grok"]);
  expect($(".mp-right")?.textContent).not.toContain("With Flux Router");
  await press(all("button").find(node => node.textContent === "Grok agent"));
  expect($('[data-model-key*="agent-model"]')).toBeTruthy();
  expect(fixture.dispatch).not.toHaveBeenCalled();
  await type("flux fast");
  expect(new Set(all("[data-model-choice]").map(node => JSON.parse(node.dataset.modelKey!)[0]))).toEqual(new Set(["fuigo"]));
  await type("agent-model");
  await press($("[data-model-choice]"));
  expect(fixture.dispatch.mock.calls[0]?.[0].selection).toEqual({ instanceId: "agent", model: "agent-model" });
});
it("keeps a signed-out Claude ready for Flux without claiming a plan or balance", async () => {
  fixture.connections = [router];
  await open(botOn({ instanceId: "fuigo", model: "flux-auto" }), [fuigo, engine("other", "claudeAgent", "Claude Code", ["claude-opus-5-5"], { authenticated: false })]);
  expect(account("engine:other")?.textContent).toBe("ClaudeReady");
  await press(account("engine:other"));
  expect($(".mp-right")?.textContent).toContain("Sign in to Claude on your computer");
  expect($(".mp-right")?.textContent).not.toMatch(/runs Claude models|\$\d|% left/);
  await press($('[data-flux-lean="auto"]'));
  expect(fixture.dispatch.mock.calls[0]?.[0].selection).toEqual({ instanceId: "other", model: "flux-auto", connectionId: "legacy-flux" });
});
it("finds a named key by engine and label and charges just that key", async () => {
  fixture.connections = [ownKey, { ...ownKey, id: "second", label: "Writing" }];
  await open(botOn({ instanceId: "fuigo", model: "flux-auto" }));
  await type("Writing Fuigo");
  expect($("[data-row-pays]")?.textContent).toBe("Fuigo · with your key “Writing”");
  await press($("[data-model-choice]"));
  expect(fixture.dispatch.mock.calls[0]?.[0].selection).toEqual({ instanceId: "fuigo", model: "claude-opus-5-5", connectionId: "second" });
});
it("names the destination before a paid fallback changes this chat", async () => {
  fixture.usage = [reading({}, { usedPercent: 100, limitReached: true })];
  await open(botOn({ instanceId: "claude", model: "claude-opus-5-5" }));
  expect($("[data-used]")?.textContent).toContain("This chat with Sable will use Fuigo.");
  expect($("[data-used]")?.textContent).toContain("the same model on Flux credit");
  expect(fixture.dispatch).not.toHaveBeenCalled();
  await press($("[data-used] button"));
  expect(fixture.dispatch.mock.calls[0]?.[0]).toMatchObject({ botId: "bot", threadId: "t", selection: { instanceId: "fuigo", model: "flux-pinned-claude-opus-5-5" } });
});
it("keeps a broken key and an expired sign-in identifiable with their recovery controls", async () => {
  const failed = (code: string) => ({ stale: true, fetchedAt: 1, models: [], error: { code, message: "List unavailable" } });
  fixture.connections = [{ ...ownKey, label: "Writing", catalog: failed("offline") },
    { ...ownKey, id: "plan", preset: "chatgpt", label: "Studio", catalog: failed("needs-sign-in") }];
  await open(botOn({ instanceId: "fuigo", model: "flux-auto" }));
  const recovery = (label: string) => all("[data-account-broken]").find(el => el.textContent?.includes(label))?.textContent ?? "";
  expect(recovery("Writing")).toContain("List unavailable");
  for (const label of ["Writing", "Studio"]) {
    expect(recovery(label)).toContain("Try again");
    expect(recovery(label)).toContain("Open settings");
  }
  expect(fixture.dispatch).not.toHaveBeenCalled();
});

it("OpenClaw explains its access before a pick, even on a named agent", async () => {
  const agent = engine("desk", "openclawAgent", "Desk", ["openclaw-default"]);
  await open(botOn({ instanceId: "claude", model: "claude-opus-5-5" }), [fuigo, claude, agent]);
  const entry = account("engine:desk");
  expect(entry?.textContent).toContain("Works only with No limits");
  expect(account("engine:claude")?.textContent).not.toContain("No limits");
  await press(entry);
  expect(document.body.textContent).toContain("Murage can't yet check");
  await type("openclaw-default");
  expect($("[data-model-choice]")?.textContent).toContain("Works only with No limits");
});

it("shows the version warning instead of suggesting a level that cannot work", async () => {
  const versionNote = "OpenClaw cannot run this turn with your folder restrictions.";
  const agent = engine("desk", "openclawAgent", "Desk", ["openclaw-default"], { versionNote });
  await open(botOn({ instanceId: "claude", model: "claude-opus-5-5" }), [fuigo, claude, agent]);
  const entry = account("engine:desk");
  expect.soft(entry?.textContent).toContain(versionNote);
  expect.soft(entry?.textContent).not.toContain("Works only with No limits");
  await press(entry);
  await type("openclaw-default");
  const choice = $("[data-model-choice]");
  expect.soft(choice?.textContent).toContain(versionNote);
  expect(choice?.textContent).not.toContain("Works only with No limits");
});
