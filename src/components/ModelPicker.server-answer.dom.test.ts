// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// A model is switched when the server says so (1.0.28). The real store and the real picker meet the server's own answers: a refused
// pick is an error and never "Next message uses…", an accepted one is said once it is saved, and a paired phone, which the server
// refuses with a plain "not found", reads the list and is told where to change it.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { StoreProvider, useStore, type Bot } from "../state/store";
import { ModelPicker } from "./ModelPicker";
import { ModelPart } from "./bot-pages/BotModelPage";

const OPUS = { instanceId: "claude", model: "claude-opus-5-5" };
const BUSY = "Stop this thread before changing its settings";
const instances = [
  { instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", enabled: true, cli: "fixture", capabilities: { effortLevels: ["low", "high"] }, snapshot: { state: "available", authenticated: true, billing: "subscription" },
    models: { default: OPUS.model, options: [{ id: OPUS.model, label: "Claude Opus 5.5" }, { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" }] } },
  { instanceId: "fuigo", driverKind: "fuigoAgent", displayName: "Fuigo", enabled: true, cli: "fixture", capabilities: {}, snapshot: { state: "available", authenticated: true }, models: { default: "flux-auto", options: [{ id: "flux-auto", label: "Flux Auto" }] } },
];
const door = vi.hoisted(() => ({ answer: "desktop" }));
let extraEngines: object[], connections: object[];
// Which door the page came through is asked once and kept; each test here is its own page.
vi.mock("@/lib/surface", async (original) => ({ ...await original<typeof import("../lib/surface")>(), knownSurface: () => door.answer, surface: async () => door.answer }));
let presses: { shown?: Bot["modelSelection"]; status: number }[] = [];
let holdScan = false, refuse = false, open: () => void = () => {}, wait: Promise<void>, patches: { path: string; body: { modelSelection?: object; modelEffort?: object } }[] = [];
let saved: Bot, restore: () => void, nth = 0;

class Stream {
  static latest: Stream;
  onopen?: () => void;
  onmessage?: (event: { data: string; lastEventId: string }) => void;
  constructor() { Stream.latest = this; }
  close() {}
}
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  localStorage.clear();
  extraEngines = []; connections = [];
  nth++;
  door.answer = "desktop"; holdScan = false; refuse = false; patches = []; presses = [];
  wait = new Promise((resolve) => { open = resolve; });
  const threadId = `thread-pick-${nth}`;
  saved = { id: `bot-pick-${nth}`, name: "Sable", threadId, busy: false, modelSelection: OPUS, messages: [], tasks: [{ id: `task-${nth}`, threadId, title: "Fixture", modelSelection: OPUS }] } as unknown as Bot;
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/api/config")) return Response.json({ surface: door.answer, composio: {}, sendActionContract: 1, profile: { name: "Fixture", email: "owner@example.invalid", subject: "owner" } });
    if (path.endsWith("/api/instances") || path.endsWith("/api/instances?fresh=1")) { if (holdScan) await wait; return Response.json({ instances: [...instances, ...extraEngines] }); }
    if (path.endsWith("/api/provider-connections") || path.endsWith("/api/provider-connections?cached=1")) return Response.json({ connections });
    if (path.endsWith("/api/webhooks")) return Response.json({ webhooks: [] });
    if (path.endsWith("/api/routines")) return Response.json({ routines: [], runs: [] });
    if (path.includes("/api/bots?")) return Response.json({ bots: [saved], groups: [], pendingSends: {} });
    if (path.endsWith("/threads/follow-model")) {
      // The server's own rule (sl-ik-api.test.ts): only while the choice on the button is still the saved one.
      const shown = (JSON.parse(String(init!.body)) as { modelSelection?: Bot["modelSelection"] }).modelSelection, now = saved.modelSelection;
      const same = shown?.instanceId === now.instanceId && shown.model === now.model && shown.connectionId === now.connectionId;
      presses.push({ shown, status: same ? 200 : 409 });
      if (!same) return Response.json({ error: "This bot's engine changed. Check it and try again.", code: "stale", bot: saved }, { status: 409 });
      saved = { ...saved, tasks: saved.tasks!.map((task) => ({ ...task, followsBotModel: true })) } as Bot;
      return Response.json({ switched: 1, busy: 0, bot: saved });
    }
    if (init?.method === "PATCH") {
      const body = JSON.parse(String(init.body)) as { modelSelection?: Bot["modelSelection"]; modelEffort?: object };
      patches.push({ path, body });
      await wait;
      if (refuse) return Response.json({ error: BUSY }, { status: 409 });
      // The server's own rule (model-effort.http.test.ts): an effort alone lands on the model it holds now.
      const { instanceId, model, connectionId } = saved.modelSelection;
      const modelSelection = body.modelSelection ?? { instanceId, model, ...(connectionId ? { connectionId } : {}), ...body.modelEffort };
      saved = { ...saved, modelSelection, tasks: saved.tasks!.map((task) => ({ ...task, modelSelection })) } as Bot;
      return Response.json({ bot: saved, task: saved.tasks![0] });
    }
    return Response.json({});
  });
});
afterEach(() => { open(); cleanup(); vi.unstubAllGlobals(); });

const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await vi.dynamicImportSettled(); await new Promise((resolve) => setTimeout(resolve, 5)); }); };
function Page({ thread }: { thread: boolean }) {
  const { state, dispatch } = useStore();
  const bot = state.bots.find((row) => row.id === saved.id);
  return h("div", null, h("output", null, state.error ?? ""), bot && state.instances.length ? thread ? h(ModelPicker, { bot, threadId: bot.threadId })
    : h(ModelPart, { ctx: { bot, section: "model", desktop: true, state, dispatch, patch: (patch: object) => dispatch({ type: "updateBot", botId: bot.id, patch } as never), engine: state.instances[0] } as never }) : null);
}
const opener = () => document.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]:not([data-model-card])')!;
async function start(thread: boolean) {
  mount(h(StoreProvider, null, h(Page, { thread })));
  await settle();
  await act(async () => { Stream.latest.onopen?.(); Stream.latest.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "seq:1" }), lastEventId: "seq:1" }); });
  await settle();
  await act(async () => { opener().click(); });
  await settle();
  const model = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("[data-model-choice]")].find((node) => node.querySelector("b")?.textContent === name)!;
  return {
    model,
    pick: async () => { expect(model("Sonnet 5.5").disabled).toBe(false); await act(async () => { model("Sonnet 5.5").click(); }); await settle(); },
    answer: async () => { open(); await settle(); },
    look: () => ({ said: document.querySelector('[role="status"].sr-only')!.textContent, chip: opener().textContent!.split(" · ")[0], error: document.querySelector("output")!.textContent }),
  };
}

it("keeps focus on Check for new models during refresh and returns it on Escape", async () => {
  const page = await start(true);
  const check = document.querySelector<HTMLButtonElement>('button[title="Check for new models"]')!;
  holdScan = true;
  await act(async () => { check.focus(); check.click(); });
  expect(check.getAttribute("aria-disabled")).toBe("true");
  expect(check.disabled).toBe(false);
  expect(document.activeElement).toBe(check);
  await act(async () => { check.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(check.isConnected).toBe(false);
  expect(document.activeElement).toBe(opener());
  await page.answer();
  expect(document.activeElement).toBe(opener());
});

const gpt = { id: "gpt-6.1-sol", label: "GPT-6.1 Sol" };
const codex = (billing: string, options: object[]) => ({
  instanceId: "codex", driverKind: "codex", displayName: "Codex", enabled: true, capabilities: {},
  snapshot: { state: "available", authenticated: true, billing }, models: { default: gpt.id, options },
});
const buttons = (selector: string) => [...document.querySelectorAll<HTMLButtonElement>(selector)];

it.each(["Codex", "Murage"])("distinguishes the %s sign-in for the same ChatGPT model and saves its route", async source => {
  extraEngines = [codex("subscription", [gpt])];
  const id = "signin-chatgpt";
  connections = [{ id, preset: "chatgpt", label: "ChatGPT plan", protocol: "responses", enabled: true, configured: true,
    catalog: { stale: false, fetchedAt: 1, models: [{ ...gpt, connectionId: id, preset: "chatgpt", enabled: true, chatEligible: true, capabilities: { chat: true }, outputModalities: ["text"] }] } }];
  const page = await start(true);
  await act(async () => { document.querySelector<HTMLButtonElement>('[data-account="engine:codex"]')!.click(); });
  const input = document.querySelector<HTMLInputElement>('input[type="search"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "sol");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const payer = `ChatGPT plan · ${source} sign-in`;
  const choice = buttons("[data-model-choice]").find(node => node.querySelector("small")?.textContent === `ChatGPT · with your ${payer}`);
  expect(choice).toBeDefined();
  await act(async () => { choice!.click(); });
  await page.answer();
  const selection = { instanceId: "codex", model: gpt.id, ...(source === "Murage" ? { connectionId: id } : {}) };
  expect(patches[0]?.body.modelSelection).toEqual(selection);
  expect(saved.modelSelection).toEqual(selection);
  expect(page.look().said).toContain(payer);
  expect(opener().title).toContain(payer);
});

it.each([false, true])("separates metered Codex and custom provider models with custom active %s", async custom => {
  const other = { id: "openrouter::studio", label: "Studio (OpenRouter)", custom: true };
  extraEngines = [codex("metered", [gpt, other])];
  saved.modelSelection = { instanceId: "codex", model: custom ? other.id : gpt.id };
  const page = await start(true);
  const native = "Your ChatGPT key · ChatGPT bills you", provider = "Set up inside ChatGPT · you pay the provider";
  const group = (name: string) => buttons(".mp-key").find(node => node.textContent?.includes(name));
  const next = group(custom ? native : provider);
  expect(next?.getAttribute("aria-expanded")).toBe("false");
  expect(group(custom ? provider : native)?.getAttribute("aria-expanded")).toBe("true");
  await act(async () => { next!.click(); });
  const choice = next!.parentElement!.querySelector<HTMLButtonElement>("[data-model-choice]")!;
  expect(choice.querySelector("b")?.textContent).toBe(custom ? gpt.label : other.label);
  await act(async () => { choice.click(); });
  await page.answer();
  const selection = { instanceId: "codex", model: custom ? gpt.id : other.id };
  expect(patches[0]?.body.modelSelection).toEqual(selection);
  expect(saved.modelSelection).toEqual(selection);
  expect(page.look().said).toContain(custom ? "with your ChatGPT key" : "with your provider in ChatGPT");
});

describe.each([["a chat", true], ["a bot's settings", false]] as const)("%s", (_name, thread) => {
  it("says the switch only after the server has saved it", async () => {
    const page = await start(thread);
    await page.pick();
    expect(patches.map(({ body }) => body.modelSelection)).toEqual([{ instanceId: "claude", model: "claude-sonnet-5-5" }]);
    expect(page.look()).toEqual({ said: "", chip: "Opus 5.5", error: "" });
    await page.answer();
    expect(page.look()).toEqual({ said: "Next message uses Sonnet 5.5, on Claude with your Claude plan", chip: "Sonnet 5.5", error: "" });
  });

  it("an effort pressed while a pick is being saved keeps the pick", async () => {
    const page = await start(thread);
    await page.pick();
    const high = () => [...document.querySelectorAll<HTMLElement>("button, [role=radio]")].find((node) => node.textContent === "High" && !node.matches(":disabled"))!;
    if (thread && !document.querySelector(".mp-foot")) await act(async () => { opener().click(); });
    if (thread) {
      await vi.waitFor(() => expect(high()).toBeDefined());
      await act(async () => { high().click(); });
    } else {
      const list = () => document.querySelector<HTMLSelectElement>("#bot-setting-effort select:not(:disabled)")!;
      await vi.waitFor(() => expect([...list().options].map((option) => option.textContent)).toContain("High"));
      await act(async () => { list().value = "high"; list().dispatchEvent(new Event("change", { bubbles: true })); });
    }
    await settle();
    await page.answer();
    expect(saved.modelSelection).toEqual({ instanceId: "claude", model: "claude-sonnet-5-5", effort: "high" });
    expect(patches.at(-1)!.body).not.toHaveProperty("modelSelection");
    expect(page.look()).toMatchObject({ chip: "Sonnet 5.5", error: "" });
  });
  it("picking the model on show again says so only after the server has answered, and never when it refuses", async () => {
    const page = await start(thread);
    await act(async () => { page.model("Opus 5.5").click(); }); await settle();
    expect(page.look().said).toBe("");
    refuse = true;
    await page.answer();
    expect(page.look()).toMatchObject({ said: "", error: expect.stringContaining(BUSY) });
  });

  it("a refused pick keeps the model on show and says why, never that it switched", async () => {
    refuse = true;
    const page = await start(thread);
    await page.pick();
    await page.answer();
    expect(page.look()).toEqual({ said: "", chip: "Opus 5.5", error: expect.stringContaining(BUSY) });
  });

  it("on a paired phone the list opens to read, no pick is sent, and it says where to change the model", async () => {
    door.answer = "remote";
    const page = await start(thread);
    expect(page.model("Sonnet 5.5").disabled).toBe(true);
    expect(document.querySelector("[data-thread-model-busy]")?.textContent).toBe("Change this in the Murage app on your computer.");
    expect(document.querySelectorAll("fieldset:not(:disabled) select, fieldset:not(:disabled) [role=radio]")).toHaveLength(0);
    await act(async () => { page.model("Sonnet 5.5").click(); });
    expect(patches).toEqual([]);
  });
});

describe("Switch them too does what its button says", () => {
  const button = () => document.querySelector<HTMLButtonElement>("[data-follow-model-row] button")!;
  const row = () => document.querySelector("[data-follow-model-row]")!.textContent;
  const own = () => { saved = { ...saved, tasks: saved.tasks!.map((task) => ({ ...task, followsBotModel: false })) } as Bot; };
  const press = async () => { await act(async () => { button().click(); }); await settle(); };
  const pickFlux = async () => {
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-account="engine:fuigo"]')!.click(); }); await settle();
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-model-choice][data-model-key*="flux-auto"]')!.click(); }); await settle();
    expect(patches.at(-1)!.body.modelSelection).toMatchObject({ instanceId: "fuigo", model: "flux-auto" });
  };
  it("Flux picked and the button pressed at once: it is off until the pick is saved, then it names Flux credit", async () => {
    own();
    const page = await start(false);
    expect(button().textContent).toBe("Switch them too · Claude subscription");
    await pickFlux();
    expect(button().disabled).toBe(true);
    await press();
    expect(presses).toEqual([]);
    await page.answer();
    expect(button().textContent).toBe("Switch them too · Flux credit");
    expect(button().disabled).toBe(false);
    await press();
    expect(presses).toEqual([{ shown: { instanceId: "fuigo", model: "flux-auto" }, status: 200 }]);
  });
  it("a refused pick turns it on again, still for the choice it names", async () => {
    own(); refuse = true;
    const page = await start(false);
    await pickFlux();
    await page.answer();
    expect(button().textContent).toBe("Switch them too · Claude subscription");
    expect(button().disabled).toBe(false);
  });
  it("another window changed the choice: nothing is moved, it says why, and the picker shows the new choice", async () => {
    own();
    await start(false);
    // the other window's pick is saved; its frame has not come here yet
    saved = { ...saved, modelSelection: { instanceId: "fuigo", model: "flux-auto" } } as Bot;
    await press();
    expect(presses).toEqual([{ shown: OPUS, status: 409 }]);
    expect(button().textContent).toBe("Switch them too · Flux credit");
    expect(row()).toContain("This bot's engine changed. Check it and try again.");
    expect(opener().textContent).toContain("Flux");
  });
});

it.each(["config", "instances.changed"])("a %s notice withdraws the plan before the new scan answers", async kind => {
  const page = await start(true);
  expect(opener().textContent).toContain("Claude plan");
  holdScan = true;
  await act(async () => { Stream.latest.onmessage?.({ data: JSON.stringify({ kind, seq: 2 }), lastEventId: "seq:2" }); });
  expect(opener().textContent).not.toMatch(/subscription|Claude plan/);
  await page.answer();
  expect(opener().textContent).toContain("Claude plan");
});
