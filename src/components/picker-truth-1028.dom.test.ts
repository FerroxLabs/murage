// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// The backup engine and the local server form (1.0.28): nothing that costs money is saved by looking, who pays is said in the
// picker's words, and a saved key stays with the host it was given for.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalServerView } from "../../shared/local-models";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import "@/lib/settings-copy";
import { mergeLocalInject } from "../../server/drivers/local-inject";
import { LimitBackupRow } from "./BotModelRows";
import { LocalModelsSettings, ServerCard } from "./LocalModelsSettings";
import { initialState, reducer, type Bot, type InstanceInfo } from "@/state/store";

const fixture = vi.hoisted(() => ({ api: vi.fn(), instances: [] as object[] }));
vi.mock("@/state/store", async (original) => ({ ...(await original<typeof import("@/state/store")>()), api: fixture.api, useStore: () => ({ state: { instances: fixture.instances }, dispatch: vi.fn() }) }));
let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => { fixture.api.mockReset().mockResolvedValue({ connections: [] }); });
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); });

const choose = async (node: Element, value: string) => { await act(async () => {
  Object.getOwnPropertyDescriptor(node instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype, "value")!.set!.call(node, value);
  node.dispatchEvent(new Event(node instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
}); await settle(); };
const calls = (method: string) => fixture.api.mock.calls.filter(([, init]) => init?.method === method).map(([path, init]) => [path, JSON.parse(init.body)]);

const engine = (instanceId: string, driverKind: string, displayName: string, billing: string | undefined, options: object[]) => ({ instanceId, driverKind, displayName, enabled: true,
  snapshot: { state: "available", authenticated: true, ...(billing ? { billing } : {}) }, models: { default: (options[0] as { id: string }).id, options } });
const option = (id: string, more: object = {}) => ({ id, label: id, ...more });
const local = { custom: true, localServer: "llama.cpp" };
describe("the backup engine", () => {
  const bot = (limitBackup?: object) => ({ id: "bot", modelSelection: { instanceId: "main", model: "main" }, ...(limitBackup ? { limitBackup } : {}) }) as never;
  beforeEach(() => { fixture.instances = [
    engine("fuigo", "fuigoAgent", "Fuigo", undefined, [option("flux-auto")]),
    engine("metered", "claudeAgent", "Claude work", "metered", [option("own-a"), option("own-b")]),
    engine("plan", "codex", "Codex", "subscription", [option("own-c")]),
    engine("provider", "piAgent", "Pi", undefined, [option("groq/own-d", { custom: true, provider: "groq" })]),
    engine("cloud", "openai-compat", "Cloud", undefined, [option("ollama::big:cloud", { ...local, localServer: "Ollama", localPlace: "elsewhere" })]),
    engine("unseen", "openai-compat", "Unseen", undefined, [option("llamacpp::m", local)]),
    engine("here", "openai-compat", "Here", undefined, [option("vllm::m", { ...local, localPlace: "here" })]),
    engine("unsaid", "geminiAgent", "Gemini", undefined, [option("own-e")]),
  ]; });
  const selects = () => [...document.querySelectorAll("select")] as HTMLSelectElement[];
  const show = async (limitBackup?: object) => { mount(h(LimitBackupRow, { bot: bot(limitBackup) })); await settle(); };

  it("says who pays, for every kind, in the picker's words", async () => {
    await show();
    expect([...selects()[0]!.options].slice(1).map((entry) => entry.text)).toEqual(["Fuigo · Flux credit", "Claude work · you pay them", "Codex · your subscription", "Pi · your own provider",
      "Cloud · runs on ollama.com", "Unseen · Through llama.cpp", "Here · runs here, nothing to pay", "Gemini"]);
  });
  it.each(["fuigo", "metered", "provider", "cloud", "unseen", "unsaid"])("choosing the engine %s to see its models saves nothing; choosing a model does", async (instanceId) => {
    await show({ selection: { instanceId: "plan", model: "own-c" }, routines: true, at: 1 });
    await choose(selects()[0]!, instanceId);
    expect(calls("PUT")).toEqual([]);
    const [engines, models] = selects();
    expect(engines!.value).toBe(instanceId);
    expect(models!.value).toBe("");
    expect(models!.selectedOptions[0]!.text).toBe("No model chosen");
    // the choice for routines belongs to the backup that is saved
    expect(document.querySelector('input[type="checkbox"]')).toBeNull();
    const model = models!.options[models!.options.length - 1]!.value;
    await choose(models!, model);
    expect(calls("PUT")).toEqual([["/api/bots/bot/limit-backup", { selection: { instanceId, model }, routines: true }]]);
  });
  it.each(["plan", "here"])("one that adds no bill (%s) starts on its default at once, as before", async (instanceId) => {
    await show();
    await choose(selects()[0]!, instanceId);
    expect(calls("PUT")).toHaveLength(1);
    expect(calls("PUT")[0]![1].selection.instanceId).toBe(instanceId);
  });
  it("browsing a mixed gateway never saves its paid default", async () => {
    const models = await mergeLocalInject({ default: "", options: [] }, { VITEST: "false", MURAGE_PROBE_LOCAL_INJECT: "1" }, (async (input: string) => {
      const url = new URL(input);
      if (url.port !== "1234") throw new TypeError("refused");
      if (url.pathname === "/api/v0/models") return Response.json({ data: [{ id: "stored", state: "loaded" }] });
      if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "upstream" }, { id: "stored" }] });
      return new Response("{}", { status: 404 });
    }) as typeof fetch);
    const paid = models.options.find(row => row.id.endsWith("::upstream"))!;
    fixture.instances.push(engine("mixed", "openai-compat", "Mixed", undefined, [paid, ...models.options.filter(row => row !== paid)]));
    await show();
    await choose(selects()[0]!, "mixed");
    expect(calls("PUT")).toEqual([]);
    expect(selects()[1]!.value).toBe("");
    await choose(selects()[1]!, paid.id);
    expect(calls("PUT")[0]![1].selection).toEqual({ instanceId: "mixed", model: paid.id });
  });
  it("going back to the saved engine shows its saved model again, and saves nothing", async () => {
    await show({ selection: { instanceId: "metered", model: "own-b" }, routines: false, at: 1 });
    await choose(selects()[0]!, "fuigo");
    await choose(selects()[0]!, "metered");
    expect(selects()[1]!.value).toBe("own-b");
    expect(calls("PUT")).toEqual([]);
  });
});

const server = (over: Partial<LocalServerView> = {}): LocalServerView => ({ id: "srv_fixture01", name: "Workshop", label: "llama.cpp on Workshop", kind: "llamacpp", address: "http://192.168.1.20:8080/v1",
  source: "added", editable: true, hasKey: true, status: "running", checkedAt: 1, models: [], ...over });
describe("the form of a saved local server", () => {
  const button = (text: string) => [...document.querySelectorAll("button")].find((node) => node.textContent?.trim() === text)!;
  const press = async (text: string) => { await act(async () => { button(text).click(); }); await settle(); };
  const field = (name: string) => document.querySelector<HTMLInputElement>(`[aria-label="${name} for llama.cpp on Workshop"]`)!;
  const edit = async () => { mount(h(ServerCard, { server: server(), now: 1, onChanged: vi.fn(), onTested: vi.fn() })); await press("Edit Workshop"); };
  const SAVED = "A key is saved · paste a replacement", ASKED = "Leave empty for a server with no key";

  it("another host empties the key field and asks for the key; another port or path keeps the saved one", async () => {
    await edit();
    const key = () => field("API key");
    expect(key().placeholder).toBe(SAVED);
    await choose(field("Address"), "192.168.1.20:9090/api");
    expect(key().placeholder).toBe(SAVED);
    await choose(key(), "typed-for-the-old-host");
    await choose(field("Address"), "192.168.1.21:9090");
    expect([key().value, key().placeholder]).toEqual(["", ASKED]);
    expect(document.querySelector('[aria-label="Remove the saved key for llama.cpp on Workshop"]')).toBeNull();
    await choose(key(), "replacement");
    await press("Save changes");
    expect(calls("PATCH")).toEqual([["/api/local-models/servers/srv_fixture01", { expectedAddress: server().address, address: "192.168.1.21:9090", apiKey: "replacement" }]]);
  });
  it("a replacement includes the address on the form and a move conflict clears it", async () => {
    await edit();
    const address = field("Address").value, moved = "http://192.168.1.21:9090/v1";
    fixture.api.mockRejectedValueOnce({ body: { code: "address-changed", address: moved, hasKey: false } });
    await choose(field("API key"), "replacement");
    await press("Save changes");
    expect.soft(calls("PATCH")[0]![1]).toEqual({ address, apiKey: "replacement" });
    expect([field("Address").value, field("API key").value, field("API key").placeholder]).toEqual([moved, "", ASKED]);
    await choose(field("API key"), "second");
    await press("Save changes");
    expect(calls("PATCH")[1]![1]).toEqual({ address: moved, apiKey: "second" });
  });
  it.each(["add", "edit"])("changing host clears a typed key without a saved one on %s", async (form) => {
    if (form === "edit") {
      mount(h(ServerCard, { server: server({ hasKey: false }), now: 1, onChanged: vi.fn(), onTested: vi.fn() }));
      await press("Edit Workshop");
    } else {
      fixture.api.mockResolvedValue({ servers: [], looked: [], checkedAt: 1 });
      mount(h(LocalModelsSettings)); await settle(); await press("Add a server");
    }
    const address = form === "edit" ? field("Address") : document.querySelector<HTMLInputElement>('[aria-label="Server address"]')!;
    const key = document.querySelector<HTMLInputElement>('input[type="password"]')!;
    await choose(address, "192.168.1.20:9090");
    await choose(key, "replacement");
    await choose(address, "192.168.1.21:9090");
    expect(key.value).toBe("");
  });
  it("sends only what was changed, so a form opened before another window's edit does not undo it", async () => {
    await edit();
    await choose(field("Name"), "Attic");
    await press("Save changes");
    expect(calls("PATCH")).toEqual([["/api/local-models/servers/srv_fixture01", { name: "Attic" }]]);
  });
});

it("the list of local servers: an answer asked for before a change does not come back over the one asked for after it", async () => {
  const answers: ((value: unknown) => void)[] = [];
  fixture.api.mockImplementation((path: string, init?: RequestInit) => init?.method ? Promise.resolve({ server: server() }) : path === "/api/local-models" ? new Promise((resolve) => answers.push(resolve)) : Promise.resolve({}));
  const list = (address: string) => ({ servers: [server({ address })], looked: [], checkedAt: 1 });
  mount(h(LocalModelsSettings)); await settle();
  await act(async () => { answers[0]!(list("http://192.168.1.20:8080/v1")); });
  const click = async (text: string) => { await act(async () => { [...document.querySelectorAll("button")].find((node) => node.textContent?.trim() === text)!.click(); }); await settle(); };
  await click("Edit Workshop");
  await click("Check again");
  await click("Save changes");
  await vi.waitFor(() => expect(answers).toHaveLength(3));
  await act(async () => { answers[2]!(list("http://192.168.1.99:8080/v1")); });
  await act(async () => { answers[1]!(list("http://192.168.1.20:8080/v1")); });
  expect(document.body.textContent).toContain("192.168.1.99");
  expect(document.body.textContent).not.toContain("192.168.1.20");
});

describe("the engine lists in the order they left the server", () => {
  const list = (localServer: string, localPlace?: "here") => [{ instanceId: "house", models: { default: "", options: [{ id: "srv_fixture01::m", label: `m · ${localServer}`, localServer, localPlace }] } }] as unknown as InstanceInfo[];
  const shown = (state: typeof initialState) => state.instances[0]!.models.options[0]!;
  const at = (n: number, run = "a") => ({ run, n });
  it("drops an answer that left before something already seen, whichever request it belongs to", () => {
    let state = reducer(initialState, { type: "instances", instances: list("Old", "here"), listed: at(1) });
    state = reducer(state, { type: "instancesChanged", listed: at(3) });
    expect(shown(state).localPlace).toBeUndefined();
    state = reducer(state, { type: "instances", instances: list("Old", "here"), listed: at(2) });
    expect(shown(state).localPlace).toBeUndefined();
    state = reducer(state, { type: "instances", instances: list("New", "here"), listed: at(4) });
    // a notice that was overtaken by its own answer takes nothing back
    state = reducer(state, { type: "instancesChanged", listed: at(3) });
    expect(shown(state)).toMatchObject({ localServer: "New", localPlace: "here" });
    // the server started again, or is one that gives no order
    state = reducer(state, { type: "instances", instances: list("Again"), listed: at(1, "b") });
    expect(shown(state).localServer).toBe("Again");
    expect(shown(reducer(state, { type: "instances", instances: list("Plain") })).localServer).toBe("Plain");
  });
  it.each([["192.0.2.7:8080", "Local server"], ["models.example", "Local server"], ["llama.cpp on 192.0.2.7", "llama.cpp"], ["llama.cpp on [2001:db8::1]:8080", "llama.cpp"], ["llama.cpp", "llama.cpp"], ["llama.cpp on Workshop", "llama.cpp on Workshop"], ["Workshop", "Workshop"]])
  ("until the new list is in, %s does not stand for an address the server may have left", (before, after) => {
    const state = reducer(initialState, { type: "instances", instances: list(before) });
    const row = shown(reducer(state, { type: "instancesChanged", moved: true }));
    expect([row.localServer, row.label]).toEqual([after, `m · ${after}`]);
    // a notice that no address changed leaves the name
    expect(shown(reducer(state, { type: "instancesChanged" })).localServer).toBe(before);
  });
});

it("a late chat billing answer cannot confirm the next account", async () => {
  const { useChatInstances, ModelChipLine } = await import("./ModelChip");
  const instances = [engine("one", "claudeAgent", "First", "subscription", [option("plain")]),
    engine("two", "claudeAgent", "Second", "subscription", [option("plain")])] as InstanceInfo[];
  const finish: ((result: unknown) => void)[] = [];
  fixture.api.mockImplementation(() => new Promise(resolve => finish.push(resolve)));
  function Line({ index }: { index: number }) {
    const active = instances[index]!;
    const scoped = useChatInstances(instances, "chat", "/work", false, active.instanceId);
    const bot = { modelSelection: { instanceId: active.instanceId, model: "plain" } } as Bot;
    return h(ModelChipLine, { bot, named: "Plain", instances: scoped });
  }
  const app = mount(h(Line, { index: 0 }));
  await act(async () => { finish[0]!({ subscriptions: ["one", "two"] }); });
  expect(app.container.textContent).toContain("First subscription");
  app.rerender(h(Line, { index: 1 }));
  expect(app.container.textContent).not.toContain("subscription");
  app.rerender(h(Line, { index: 0 }));
  await act(async () => { finish[1]!({ subscriptions: ["one", "two"] }); });
  expect(app.container.textContent).not.toContain("subscription");
  await act(async () => { finish[2]!({ subscriptions: ["one"] }); });
  expect(app.container.textContent).toContain("First subscription");
});
