// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// H51 (ACP-EFFORT-1018 r9 E15): the per-model Thinking picker. Unknown effort shows no control; a saved level the
// model no longer offers stays visible with one tap back to the engine's own setting; a catalog refresh never clears it.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { initialState, type Bot } from "../state/store";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { RuntimeErrorCard } from "./RuntimeErrorCard";
import { ModelPicker } from "./ModelPicker";

const fixture = vi.hoisted(() => ({ state: {} as typeof initialState, dispatch: vi.fn() }));
vi.mock("@/state/store", async original => ({
  ...await original<typeof import("../state/store")>(),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch, refreshInstances: async () => {} }),
  api: async () => ({ connections: [] }),
}));

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(() => { cleanup(); vi.unstubAllGlobals(); fixture.dispatch.mockClear(); });

const route = { instanceId: "fixture", model: "fixture/a" };
type Variant = { id: string; label: string };
const botWith = (variant?: string) => ({ id: "fixture-bot", name: "Fixture", threadId: "fixture-thread", busy: false, tasks: [],
  modelSelection: { ...route, ...(variant === undefined ? {} : { variant }) } }) as unknown as Bot;
function catalog(bot: Bot, variants?: Variant[]) {
  fixture.state = {
    ...initialState,
    bots: [bot],
    instances: [{
      instanceId: route.instanceId, displayName: "Fixture", driverKind: "custom",
      snapshot: { state: "available", authenticated: true },
      capabilities: {},
      models: { default: route.model, options: [{ id: route.model, label: "Fixture A", ...(variants ? { variants } : {}) }] },
    }] as unknown as typeof initialState.instances,
  };
}
async function openPicker(bot: Bot) {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
  const app = mount(h(ModelPicker, { bot, threadId: bot.threadId, contained: true }));
  await act(async () => { app.container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click(); });
  await act(async () => { await vi.dynamicImportSettled(); });
  return app;
}
const thinking = (root: HTMLElement) => root.querySelector<HTMLSelectElement>('select[aria-label="Thinking"]');

it("E15a unknown: a model with no levels and nothing saved shows no Thinking control", async () => {
  const bot = botWith(); catalog(bot);
  const { container } = await openPicker(bot);
  expect(container.querySelector('[data-model-picker-content]')).not.toBeNull();
  expect(thinking(container)).toBeNull();
});

it("E15b saved-not-offered: the saved level stays shown, and one tap returns to the engine's own setting", async () => {
  const bot = botWith("native-gone"); catalog(bot, [{ id: "native-a", label: "Native A" }]);
  const { container } = await openPicker(bot);
  const select = thinking(container)!;
  expect(select).not.toBeNull();
  expect(select.value).toBe("native-gone");
  await act(async () => {
    select.value = "";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(fixture.dispatch).toHaveBeenCalledOnce();
  expect(fixture.dispatch.mock.calls[0][0]).toEqual({ type: "setEffort", botId: "fixture-bot", threadId: "fixture-thread" });
});

it("E15c refresh: a catalog refresh that drops every level keeps the saved level shown and writes nothing", async () => {
  const bot = botWith("native-a"); catalog(bot, [{ id: "native-a", label: "Native A" }]);
  const app = await openPicker(bot);
  expect(thinking(app.container)!.value).toBe("native-a");
  catalog(bot);
  app.rerender(h(ModelPicker, { bot, threadId: bot.threadId, contained: true }));
  expect(thinking(app.container)?.value).toBe("native-a");
  expect(fixture.dispatch).not.toHaveBeenCalled();
});

it("a refused saved model opens this chat's picker without changing the choice", async () => {
  const bot = botWith();
  bot.modelSelection = { ...route, model: "fixture/retired" };
  catalog(bot);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
  const { container } = mount(h("div", null, h(ModelPicker, { bot, threadId: bot.threadId, contained: true }),
    h(RuntimeErrorCard, { message: 'Model "fixture/retired" is unavailable.', errorKind: "model_unavailable", onOpenProviderSettings: vi.fn() })));
  expect(container.querySelector('[role="alert"] p')?.textContent).toContain("fixture/retired");
  const action = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="alert"] button')).find(b => b.textContent?.includes("Use another AI"));
  expect(action).toBeDefined();
  await act(async () => { action!.click(); });
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(container.querySelector("[data-model-picker-content]")?.textContent).toContain("Fixture A");
  expect(fixture.dispatch).not.toHaveBeenCalled();
});
