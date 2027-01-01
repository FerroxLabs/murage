// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// H51 follow-up (ACP-EFFORT r9 E15 rule on the engine-wide effort controls): a saved effort the engine no longer
// lists stays the shown choice, and one tap returns to the engine's own setting. One row per site (SITES.md).
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { initialState, type Bot } from "../state/store";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { ModelPicker } from "./ModelPicker";
import { ModelPart } from "./bot-pages/BotModelPage";

const fixture = vi.hoisted(() => ({ state: {} as typeof initialState, dispatch: vi.fn(), patch: vi.fn() }));
vi.mock("@/state/store", async original => ({
  ...await original<typeof import("../state/store")>(),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch, refreshInstances: async () => {} }),
  api: async () => ({ connections: [] }),
}));

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(() => { cleanup(); vi.unstubAllGlobals(); fixture.dispatch.mockClear(); fixture.patch.mockClear(); });

const route = { instanceId: "fixture", model: "fixture/a" };
const bot = { id: "fixture-bot", name: "Fixture", threadId: "fixture-thread", busy: false, tasks: [],
  modelSelection: { ...route, effort: "max" } } as unknown as Bot;
const engine = {
  instanceId: route.instanceId, displayName: "Fixture", driverKind: "custom",
  snapshot: { state: "available", authenticated: true },
  capabilities: { effortLevels: ["low", "high"] },
  models: { default: route.model, options: [{ id: route.model, label: "Fixture A" }] },
};
fixture.state = { ...initialState, bots: [bot], instances: [engine] as unknown as typeof initialState.instances };
const withLevels = (levels: string[]) => {
  const next = { ...engine, capabilities: { effortLevels: levels } };
  fixture.state = { ...initialState, bots: [bot], instances: [next] as unknown as typeof initialState.instances };
  return next;
};
function stubLayout() {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
}

it.each([["some levels", ["low", "high"]], ["no levels", []]])("picker effort (%s): a saved effort the engine no longer lists stays selected; one tap back to Normal, the engine's own setting", async (_, levels) => {
  withLevels(levels); stubLayout();
  const { container } = mount(h(ModelPicker, { bot, threadId: bot.threadId, contained: true }));
  await act(async () => { container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click(); });
  await act(async () => { await vi.dynamicImportSettled(); });
  const choices = () => [...container.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="Effort"] [role="radio"]')];
  expect(choices().filter(choice => choice.getAttribute("aria-checked") === "true").map(choice => choice.textContent)).toEqual(["Max"]);
  await act(async () => { choices().find(choice => choice.textContent === "Normal")!.click(); });
  expect(fixture.dispatch).toHaveBeenCalledOnce();
  expect(fixture.dispatch.mock.calls[0][0]).toEqual({ type: "setEffort", botId: "fixture-bot", threadId: "fixture-thread" });
});

it.each([["some levels", ["low", "high"]], ["no levels", []]])("bot settings effort (%s): a saved effort the engine no longer lists stays selected; Normal restores the engine's own setting", async (_, levels) => {
  const current = withLevels(levels); stubLayout();
  const ctx = { bot, state: fixture.state, section: "model", desktop: false, dispatch: fixture.dispatch, patch: fixture.patch, engine: current };
  const { container } = mount(h(ModelPart, { ctx } as unknown as Parameters<typeof ModelPart>[0]));
  const select = container.querySelector<HTMLSelectElement>("#bot-setting-effort select")!;
  expect([...select.options].map(option => option.textContent)).toEqual(levels.length ? ["Low", "Normal", "High", "Max"] : ["Normal", "Max"]);
  expect([...select.selectedOptions].map(option => option.textContent)).toEqual(["Max"]);
  await act(async () => { select.value = ""; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(fixture.patch).not.toHaveBeenCalled();
  expect(fixture.dispatch).toHaveBeenCalledOnce();
  expect(fixture.dispatch.mock.calls[0][0]).toEqual({ type: "setEffort", botId: "fixture-bot" });
});

it("bot settings effort: while the bot works the control is disabled and the line says why, as the server refuses the change (1.0.28)", async () => {
  const current = withLevels(["low", "high"]); stubLayout();
  const ctx = { bot: { ...bot, busy: true }, state: fixture.state, section: "model", desktop: false, dispatch: fixture.dispatch, patch: fixture.patch, engine: current };
  const { container } = mount(h(ModelPart, { ctx } as unknown as Parameters<typeof ModelPart>[0]));
  const select = container.querySelector<HTMLSelectElement>("#bot-setting-effort select")!;
  expect(select?.disabled).toBe(true);
  await act(async () => { select.click(); });
  expect(fixture.patch).not.toHaveBeenCalled();
  expect(fixture.dispatch).not.toHaveBeenCalled();
  expect(container.querySelector("#bot-setting-effort")?.textContent).toContain("Fixture is working. Stop it or wait for the answer, then change the model or effort.");
});
