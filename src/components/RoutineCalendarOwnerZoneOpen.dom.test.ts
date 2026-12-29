// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// SP12: the routine editor and the quick composer can open before GET /api/owner/timezone answers (first open, nothing cached).
// What they save must still be on the owner's clock. Computer in London, owner in New York, winter: 09:00 New York = 14:00 London.
// Each test loads the page module fresh, so the owner zone the page keeps between opens starts unknown.
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { Bot } from "@/state/store";
import type { Routine } from "@/lib/routines";

const fixture = vi.hoisted(() => {
  process.env.TZ = "Europe/London";
  return { state: {} as any, dispatch: vi.fn(), api: vi.fn() };
});
vi.mock("@/state/store", () => ({ useStore: () => fixture, api: fixture.api }));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => true }));
vi.mock("@/components/DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({ capabilities: {} }) }));
vi.mock("@/components/CalendarLayer", () => ({ useCalendarLayer: () => null, CalendarLifetime: ({ children }: { children: (lifecycle: unknown) => ReactNode }) => children({}) }));
vi.mock("@/components/LayerSurface", () => ({ LayerSurface: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/Avatar", () => ({ BotAvatar: () => null }));
vi.mock("@/lib/analytics", () => ({ track: () => {}, analyticsEnabled: () => false }));
vi.mock("@/components/routines/CalendarSidebar", () => ({ CalendarSidebar: () => null }));

const DAY = Date.UTC(2026, 11, 9); // Wednesday 9 December 2026, London = UTC
const bot = { id: "lead", name: "Lead", color: "blue", tasks: [], modelSelection: { instanceId: "fixture", model: "fixture" } } as unknown as Bot;
const routine: Routine = {
  id: "standup", name: "Morning notes", prompt: "Write the notes", target: "bot", botId: bot.id, runOn: "ember", enabled: true,
  schedule: { type: "daily", time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] }, durationMinutes: 30, nextRunAt: null, createdAt: 0, updatedAt: 0,
} as Routine;

let answerZone: (zone: string) => void;
let failZone: () => void;
let restoreDom: (() => void) | undefined;
beforeEach(() => {
  answerZone = () => {}; // a page that never asks gets no answer
  failZone = () => {};
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(DAY + 8 * 3_600_000);
  fixture.state = { bots: [bot], groups: [], instances: [], routines: [routine], routineRuns: [], webhooks: [], config: {} };
  fixture.api.mockReset();
  fixture.api.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
    if (path === "/api/owner/timezone") return new Promise((resolve, reject) => { answerZone = (timeZone) => resolve({ timeZone }); failZone = () => reject(new Error("offline")); });
    if (path === "/api/calendar-calls") return { calls: [] };
    if (path.startsWith("/api/routines")) return { routine: { ...routine, ...JSON.parse(init?.body ?? "{}") } };
    return {};
  });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
afterAll(() => restoreDom?.());

// React, the harness and the page from one fresh module graph: the page's kept owner zone is unknown again.
async function fresh() {
  restoreDom?.();
  vi.resetModules();
  const react = await import("react");
  const harness = await import("../testing/dom-harness");
  const page = await import("./RoutineCalendarPage");
  restoreDom = harness.installDOMHarness();
  HTMLElement.prototype.scrollTo = () => {}; // jsdom has no element scrolling
  const flush = async () => { for (let i = 0; i < 5; i++) await react.act(async () => { await Promise.resolve(); }); };
  return { react, harness, page, flush };
}
function setInput(input: HTMLInputElement, value: string, act: (fn: () => void) => void) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const saveButton = (root: HTMLElement, label: string) => Array.from(root.querySelectorAll("button")).find(b => b.textContent?.trim() === label) as HTMLButtonElement;
const sentBody = (path: string, method: string) => {
  const sent = fixture.api.mock.calls.find(([p, init]) => p === path && init?.method === method);
  return sent ? JSON.parse(sent[1].body) : null;
};

it("SP12 editor opened before the owner-zone answer: the untouched daily time moves to 14:00 London when it lands", async () => {
  const { react, harness, page, flush } = await fresh();
  const view = harness.mount(react.createElement(page.RoutineEditor, { routine, bots: [bot], lockedBotId: bot.id, onClose: () => {} }));
  await flush();
  const start = () => view.container.querySelector<HTMLInputElement>("input[aria-label='Start time']")!;
  await react.act(async () => { answerZone("America/New_York"); });
  await flush();
  expect(start().value).toBe("14:00");
  harness.cleanup();
});

it("SP12 editor opened before the owner-zone answer: a time set to 15:30 London saves 10:30, the owner's clock", async () => {
  const { react, harness, page, flush } = await fresh();
  const view = harness.mount(react.createElement(page.RoutineEditor, { routine, bots: [bot], lockedBotId: bot.id, onClose: () => {} }));
  await flush();
  setInput(view.container.querySelector<HTMLInputElement>("input[aria-label='Start time']")!, "15:30", react.act);
  await react.act(async () => { answerZone("America/New_York"); });
  await flush();
  react.act(() => { saveButton(view.container, "Save routine").click(); });
  await flush();
  expect(sentBody("/api/routines/standup", "PATCH")?.schedule?.time).toBe("10:30");
  harness.cleanup();
});

it("SP12 editor opened before the owner-zone answer: Save left untouched keeps the routine at 09:00", async () => {
  const { react, harness, page, flush } = await fresh();
  const view = harness.mount(react.createElement(page.RoutineEditor, { routine, bots: [bot], lockedBotId: bot.id, onClose: () => {} }));
  await flush();
  react.act(() => { saveButton(view.container, "Save routine").click(); }); // before the answer: nothing is sent on the computer's clock
  await flush();
  expect(sentBody("/api/routines/standup", "PATCH")).toBeNull();
  await react.act(async () => { answerZone("America/New_York"); });
  await flush();
  react.act(() => { saveButton(view.container, "Save routine").click(); });
  await flush();
  expect(sentBody("/api/routines/standup", "PATCH")?.schedule?.time).toBe("09:00");
  harness.cleanup();
});

it("SP12 quick composer opened before the owner-zone answer: weekly at 02:00 Wednesday London saves Tuesday 21:00", async () => {
  const { react, harness, page, flush } = await fresh();
  const seed = { kind: "routine" as const, at: DAY + 2 * 3_600_000, durationMinutes: 30, botIds: [bot.id], name: "Night check", description: "Check the queue", recurrence: "weekly" as const };
  const view = harness.mount(react.createElement(page.QuickComposer, { seed, bots: [bot], onClose: () => {}, onMore: () => {}, onSavedCall: () => {}, onSavedRoutine: () => {} }));
  await flush();
  await react.act(async () => { answerZone("America/New_York"); });
  await flush();
  react.act(() => { saveButton(view.container, "Save").click(); });
  await flush();
  expect(sentBody("/api/routines", "POST")?.schedule).toEqual({ type: "daily", time: "21:00", weekdays: [2] });
  harness.cleanup();
});

it("SP12 quick composer opened before the owner-zone answer: Save sends nothing until it lands", async () => {
  const { react, harness, page, flush } = await fresh();
  const seed = { kind: "routine" as const, at: DAY + 2 * 3_600_000, durationMinutes: 30, botIds: [bot.id], name: "Night check", description: "Check the queue", recurrence: "weekly" as const };
  const view = harness.mount(react.createElement(page.QuickComposer, { seed, bots: [bot], onClose: () => {}, onMore: () => {}, onSavedCall: () => {}, onSavedRoutine: () => {} }));
  await flush();
  react.act(() => { saveButton(view.container, "Save").click(); });
  await flush();
  expect(sentBody("/api/routines", "POST")).toBeNull();
  harness.cleanup();
});

it("SP12 a zone kept from an earlier open is not saved with: the composer waits for this open's answer", async () => {
  const { react, harness, page, flush } = await fresh();
  const seed = { kind: "routine" as const, at: DAY + 2 * 3_600_000, durationMinutes: 30, botIds: [bot.id], name: "Night check", description: "Check the queue", recurrence: "weekly" as const };
  const open = () => harness.mount(react.createElement(page.QuickComposer, { seed, bots: [bot], onClose: () => {}, onMore: () => {}, onSavedCall: () => {}, onSavedRoutine: () => {} }));
  open(); // an earlier open learned Tokyo; the owner has since moved the clock to New York in Settings
  await flush();
  await react.act(async () => { answerZone("Asia/Tokyo"); });
  await flush();
  harness.cleanup();
  const view = open();
  await flush();
  react.act(() => { saveButton(view.container, "Save").click(); });
  await flush();
  expect(sentBody("/api/routines", "POST")).toBeNull();
  await react.act(async () => { answerZone("America/New_York"); });
  await flush();
  react.act(() => { saveButton(view.container, "Save").click(); });
  await flush();
  expect(sentBody("/api/routines", "POST")?.schedule).toEqual({ type: "daily", time: "21:00", weekdays: [2] });
  harness.cleanup();
});

it("SP12 a failed answer leaves Save waiting: a zone kept from an earlier open is not saved with", async () => {
  const { react, harness, page, flush } = await fresh();
  const seed = { kind: "routine" as const, at: DAY + 2 * 3_600_000, durationMinutes: 30, botIds: [bot.id], name: "Night check", description: "Check the queue", recurrence: "weekly" as const };
  const open = () => harness.mount(react.createElement(page.QuickComposer, { seed, bots: [bot], onClose: () => {}, onMore: () => {}, onSavedCall: () => {}, onSavedRoutine: () => {} }));
  open(); // an earlier open learned Tokyo; the owner has since moved the clock in Settings, and this open's ask fails
  await flush();
  await react.act(async () => { answerZone("Asia/Tokyo"); });
  await flush();
  harness.cleanup();
  const view = open();
  await flush();
  await react.act(async () => { failZone(); });
  await flush();
  react.act(() => { saveButton(view.container, "Save").click(); });
  await flush();
  expect(sentBody("/api/routines", "POST")).toBeNull();
  harness.cleanup();
});

// The card on Wednesday 9 December for one event; its top is the hour it is drawn at on this computer's grid.
function card(container: HTMLElement, name: string): HTMLElement {
  const cell = Array.from(container.querySelectorAll<HTMLElement>("[role=gridcell]")).find(c => c.getAttribute("aria-label")?.includes("9"));
  const found = Array.from(cell?.querySelectorAll<HTMLElement>("[data-event-card]") ?? []).find(c => c.title.startsWith(name));
  if (!found) throw new Error(`no ${name} card on 9 December`);
  return found;
}
function dragTo(element: HTMLElement, hour: number, act: (fn: () => void) => void) {
  const data = new Map<string, string>();
  const transfer = { types: [] as string[], effectAllowed: "", dropEffect: "", setData: (k: string, v: string) => { data.set(k, v); transfer.types.push(k); }, getData: (k: string) => data.get(k) ?? "" };
  const fire = (target: Element, type: string, clientY = 0) => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY });
    Object.defineProperty(event, "dataTransfer", { value: transfer });
    act(() => { target.dispatchEvent(event); });
  };
  fire(element, "dragstart");
  fire(element.closest("[role=gridcell]")!, "drop", hour * 52);
}

it("SP12 page: a drag before the owner-zone answer saves nothing; after it, 15:30 London saves 10:30", async () => {
  const { react, harness, page, flush } = await fresh();
  vi.spyOn(window, "confirm").mockReturnValue(true);
  const view = harness.mount(react.createElement(page.RoutinesPage, { onBack: () => {}, onOpenRoom: () => {} }));
  await flush();
  dragTo(card(view.container, "Morning notes"), 15.5, react.act);
  await flush();
  expect(sentBody("/api/routines/standup", "PATCH")).toBeNull();
  await react.act(async () => { answerZone("America/New_York"); });
  await flush();
  dragTo(card(view.container, "Morning notes"), 15.5, react.act);
  await flush();
  expect(sentBody("/api/routines/standup", "PATCH")?.schedule?.time).toBe("10:30");
  harness.cleanup();
});

it("SP12 editor opened before the owner-zone answer keeps a weekly routine's weekday (Wednesday 21:00 Tokyo stays Wednesday)", async () => {
  const { react, harness, page, flush } = await fresh();
  const weekly = { ...routine, schedule: { type: "daily" as const, time: "21:00", weekdays: [3] } };
  fixture.state.routines = [weekly];
  const view = harness.mount(react.createElement(page.RoutineEditor, { routine: weekly, bots: [bot], lockedBotId: bot.id, onClose: () => {} }));
  await flush();
  await react.act(async () => { answerZone("Asia/Tokyo"); });
  await flush();
  react.act(() => { saveButton(view.container, "Save routine").click(); });
  await flush();
  expect(sentBody("/api/routines/standup", "PATCH")?.schedule).toEqual({ type: "daily", time: "21:00", weekdays: [3] });
  harness.cleanup();
});
