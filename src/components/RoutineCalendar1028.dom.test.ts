// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// UI-05: the editor shows this computer's times, so the weekdays beside them are this computer's too; the schedule is kept on the
// owner's clock. Computer in Los Angeles, owner on UTC, winter: 20:00 on a Tuesday here is 04:00 on Wednesday there.
// UI-06: Save waits for files that are still being added.
import { act, createElement as h, type ReactNode } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";

const fixture = vi.hoisted(() => {
  process.env.TZ = "America/Los_Angeles";
  return { state: {} as any, dispatch: vi.fn(), api: vi.fn(), intake: vi.fn() };
});
vi.mock("@/state/store", () => ({ useStore: () => fixture, api: fixture.api }));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => true }));
vi.mock("@/components/DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({ capabilities: {} }) }));
vi.mock("@/components/CalendarLayer", () => ({ useCalendarLayer: () => null, CalendarLifetime: ({ children }: { children: (lifecycle: unknown) => ReactNode }) => children({}) }));
vi.mock("@/components/LayerSurface", () => ({ LayerSurface: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/Avatar", () => ({ BotAvatar: () => null }));
vi.mock("@/lib/analytics", () => ({ track: () => {}, analyticsEnabled: () => false }));
vi.mock("@/components/routines/CalendarSidebar", () => ({ CalendarSidebar: () => null }));
vi.mock("@/lib/composer-attachments", async original => ({ ...await original<object>(), intakeFiles: fixture.intake }));
const { RoutineEditor, QuickComposer } = await import("./RoutineCalendarPage");

const bot = { id: "lead", name: "Lead", color: "blue", tasks: [], modelSelection: { instanceId: "fixture", model: "fixture" } };
const routine = (weekdays: number[], time = "04:00") => ({ id: "r", name: "Evening notes", prompt: "Write the notes", target: "bot", botId: bot.id, runOn: "ember", enabled: true,
  schedule: { type: "daily", time, weekdays }, durationMinutes: 30, nextRunAt: null, createdAt: 0, updatedAt: 0 });
let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); HTMLElement.prototype.scrollTo = () => {}; });
afterAll(() => restore());
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.UTC(2026, 11, 9, 18));
  fixture.state = { bots: [bot], groups: [], instances: [], routines: [], routineRuns: [], webhooks: [], config: {} };
  fixture.intake.mockReset();
  fixture.api.mockReset().mockImplementation(async (path: string, init?: { body?: string }) =>
    path === "/api/owner/timezone" ? { timeZone: "UTC" } : { routine: { ...routine([1]), ...JSON.parse(init?.body ?? "{}") } });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });
const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); }); };
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(el => el.textContent?.trim() === label)!;
const saved = () => fixture.api.mock.calls.filter(([path, init]) => path.startsWith("/api/routines") && init?.body).map(([, init]) => JSON.parse(init.body));
const repeats = () => [...document.querySelectorAll<HTMLSelectElement>("select")].find(el => [...el.options].some(option => option.value === "weekdays"))!;
const choose = async (value: string) => { await act(async () => { Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(repeats(), value); repeats().dispatchEvent(new Event("change", { bubbles: true })); }); };

it("UI-05 weekday evenings here are saved as the owner's Tuesday to Saturday", async () => {
  mount(h(QuickComposer, { seed: { kind: "routine", at: Date.UTC(2026, 11, 9, 4), durationMinutes: 30, botIds: [bot.id], name: "Evening notes", description: "Write", recurrence: "weekdays" }, bots: [bot] as never, onClose: () => {}, onMore: () => {}, onSavedCall: () => {}, onSavedRoutine: () => {} }));
  await flush();
  await act(async () => button("Save").click());
  await flush();
  expect(saved()[0]?.schedule).toEqual({ type: "daily", time: "04:00", weekdays: [2, 3, 4, 5, 6] });
});

it("UI-05 the editor opens that schedule as every weekday, and an untouched Save changes no day", async () => {
  mount(h(RoutineEditor, { routine: routine([2, 3, 4, 5, 6]) as never, bots: [bot] as never, lockedBotId: bot.id, onClose: () => {} }));
  await flush();
  expect(repeats().value).toBe("weekdays");
  await act(async () => button("Save routine").click());
  await flush();
  expect(saved()[0]?.schedule).toEqual({ type: "daily", time: "04:00", weekdays: [2, 3, 4, 5, 6] });
});

it("UI-05 picked days are this computer's days", async () => {
  mount(h(RoutineEditor, { routine: routine([2, 4]) as never, bots: [bot] as never, lockedBotId: bot.id, onClose: () => {} }));
  await flush();
  expect(repeats().value).toBe("custom");
  await choose("custom");
  const days = [...document.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")].filter(el => /^[SMTWF]$/.test(el.textContent ?? ""));
  expect(days.map(el => el.textContent).join("")).toBe("SMTWTFS");
  expect(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].filter((_day, index) => days[index]!.getAttribute("aria-pressed") === "true")).toEqual(["Mon", "Wed"]);
  await act(async () => button("Save routine").click());
  await flush();
  expect(saved()[0]?.schedule.weekdays).toEqual([2, 4]);
});

it("UI-06 Save waits for a file that is still being added, then sends it", async () => {
  let done!: (value: unknown) => void;
  fixture.intake.mockImplementation(() => new Promise(resolve => { done = resolve; }));
  mount(h(RoutineEditor, { routine: routine([1], "18:00") as never, bots: [bot] as never, lockedBotId: bot.id, onClose: () => {} }));
  await flush();
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { configurable: true, value: [new File(["x"], "plan.txt")] });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(button("Save routine").disabled).toBe(true);
  await act(async () => button("Save routine").click());
  expect(saved()).toEqual([]);
  await act(async () => { done({ attachments: [{ id: "f", kind: "file", name: "plan.txt", path: "/fixture/plan.txt", size: 1 }] }); });
  await flush();
  expect(button("Save routine").disabled).toBe(false);
  await act(async () => button("Save routine").click());
  await flush();
  expect(saved()[0]?.attachments).toHaveLength(1);
});

it.each(["editor", "quick"])("CB8 morning %s offers the paired computer switch without changing it on open", async site => {
  const state = { enabled: true, devices: [{ id: "phone" }], keepAwake: false };
  const keepAwake = vi.fn(async (on: boolean) => ({ ...state, keepAwake: on }));
  vi.stubGlobal("muragebox", { companion: { state: async () => state, keepAwake } });
  try {
    const props = { bots: [bot] as never, onClose: () => {} };
    mount(site === "editor" ? h(RoutineEditor, { ...props, routine: routine([1], "16:00") as never, lockedBotId: bot.id })
      : h(QuickComposer, { ...props, seed: { kind: "routine", at: Date.UTC(2026, 11, 10, 16), durationMinutes: 30, botIds: [bot.id], recurrence: "daily" }, onMore: () => {}, onSavedCall: () => {}, onSavedRoutine: () => {} }));
    await flush();
    expect(keepAwake).not.toHaveBeenCalled();
    const toggle = document.querySelector<HTMLButtonElement>('button[aria-label^="Keep this computer awake"]');
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
    await act(async () => toggle!.click());
    expect(keepAwake).toHaveBeenCalledWith(true);
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
    expect(saved()).toEqual([]);
  } finally { vi.unstubAllGlobals(); }
});

it.each([false, true])("CB8 cannot promise a wake change the computer did not confirm (paired %s)", async paired => {
  const state = { enabled: true, devices: paired ? [{ id: "phone" }] : [], keepAwake: false };
  const keepAwake = vi.fn(async () => state);
  vi.stubGlobal("muragebox", { companion: { state: async () => state, keepAwake } });
  try {
    mount(h(RoutineEditor, { bots: [bot] as never, onClose: () => {}, routine: routine([1]) as never, lockedBotId: bot.id }));
    await flush();
    const toggle = document.querySelector<HTMLButtonElement>('button[aria-label^="Keep this computer awake"]');
    if (!paired) {
      expect(toggle).toBeNull();
      expect(keepAwake).not.toHaveBeenCalled();
      return;
    }
    expect(toggle).not.toBeNull();
    await act(async () => toggle!.click());
    expect(keepAwake).toHaveBeenCalledWith(true);
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
  } finally { vi.unstubAllGlobals(); }
});
