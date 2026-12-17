// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// SP12: the calendar page itself (RoutinesPage) draws and drags daily routines and calls on the owner's clock
// (GET /api/owner/timezone), not this computer's. Computer in London, owner in New York, winter: 09:00 New York = 14:00 London.
import { act, createElement as h, type ReactNode } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import type { Routine } from "@/lib/routines";
import type { CalendarCall } from "@/lib/calendar-calls";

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
vi.mock("@/components/routines/CalendarSidebar", () => ({ CalendarSidebar: () => null }));
vi.mock("@/lib/analytics", () => ({ track: () => {}, analyticsEnabled: () => false }));

const { cleanup, installDOMHarness, mount } = await import("../testing/dom-harness");
const { RoutineEditor, RoutinesPage } = await import("./RoutineCalendarPage");

const DAY = Date.UTC(2026, 11, 9); // Wednesday 9 December 2026, London = UTC
const bot = { id: "lead", name: "Lead", color: "blue", tasks: [], modelSelection: { instanceId: "fixture", model: "fixture" } } as unknown as Bot;
const routine: Routine = {
  id: "standup", name: "Morning notes", prompt: "Write the notes", target: "bot", botId: bot.id, runOn: "ember", enabled: true,
  schedule: { type: "daily", time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] }, durationMinutes: 30, nextRunAt: null, createdAt: 0, updatedAt: 0,
} as Routine;
const call: CalendarCall = {
  id: "sync", name: "Team call", description: "", botIds: [bot.id], schedule: { type: "daily", time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] },
  durationMinutes: 30, attachments: [], nextRunAt: null, createdAt: 0, updatedAt: 0,
} as CalendarCall;

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); HTMLElement.prototype.scrollTo = () => {}; }); // jsdom has no element scrolling
afterAll(() => restore());
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(DAY + 8 * 3_600_000);
  vi.spyOn(window, "confirm").mockReturnValue(true);
  fixture.state = { bots: [bot], groups: [], instances: [], routines: [routine], routineRuns: [], webhooks: [], config: {} };
  fixture.dispatch.mockClear();
  fixture.api.mockReset();
  fixture.api.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
    if (path === "/api/owner/timezone") return { timeZone: "America/New_York" };
    if (path === "/api/calendar-calls") return { calls: [call] };
    if (init?.method === "PATCH" && path.startsWith("/api/routines/")) return { routine: { ...routine, ...JSON.parse(init.body!) } };
    if (init?.method === "PATCH" && path.startsWith("/api/calendar-calls/")) return { call: { ...call, ...JSON.parse(init.body!) } };
    return {};
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

async function page() {
  const view = mount(h(RoutinesPage, { onBack: () => {}, onOpenRoom: () => {} }));
  for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
  return view.container;
}
// The card on Wednesday 9 December for one event; its top is the hour it is drawn at on this computer's grid.
function card(container: HTMLElement, name: string): HTMLElement {
  const cell = Array.from(container.querySelectorAll<HTMLElement>("[role=gridcell]")).find(c => c.getAttribute("aria-label")?.includes("9"));
  const found = Array.from(cell?.querySelectorAll<HTMLElement>("[data-event-card]") ?? []).find(c => c.title.startsWith(name));
  if (!found) throw new Error(`no ${name} card on 9 December`);
  return found;
}
const hourDrawn = (element: HTMLElement) => parseFloat(element.style.top) / 64;
function dragTo(element: HTMLElement, hour: number) {
  const data = new Map<string, string>();
  const transfer = { types: [] as string[], effectAllowed: "", dropEffect: "", setData: (k: string, v: string) => { data.set(k, v); transfer.types.push(k); }, getData: (k: string) => data.get(k) ?? "" };
  const fire = (target: Element, type: string, clientY = 0) => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY });
    Object.defineProperty(event, "dataTransfer", { value: transfer });
    act(() => { target.dispatchEvent(event); });
  };
  fire(element, "dragstart");
  fire(element.closest("[role=gridcell]")!, "drop", hour * 64);
}
const patchBody = (path: string) => {
  const sent = fixture.api.mock.calls.find(([p, init]) => p === path && init?.method === "PATCH");
  return sent ? JSON.parse(sent[1].body) : null;
};

// First in the file: nothing has asked for the owner zone yet, as when the Computer panel opens the editor before any calendar page.
it("SP12 editor opened from the Computer panel shows a daily 09:00 routine at 14:00 on a London computer", async () => {
  const view = mount(h(RoutineEditor, { routine, bots: [bot], lockedBotId: bot.id, onClose: () => {} }));
  for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
  const start = view.container.querySelector<HTMLInputElement>("input[aria-label='Start time']");
  expect(start?.value).toBe("14:00");
});

it("SP12 page: a daily 09:00 routine is drawn at 14:00 on a London computer when the owner's clock is New York", async () => {
  const container = await page();
  expect(hourDrawn(card(container, "Morning notes"))).toBe(14);
  expect(fixture.api).toHaveBeenCalledWith("/api/owner/timezone");
});

it("SP12 page: a daily 09:00 call is drawn at 14:00 on a London computer when the owner's clock is New York", async () => {
  const container = await page();
  expect(hourDrawn(card(container, "Team call"))).toBe(14);
});

it("SP12 page: dragging the routine to 15:30 London saves 10:30, the owner's clock", async () => {
  const container = await page();
  dragTo(card(container, "Morning notes"), 15.5);
  await act(async () => { await Promise.resolve(); });
  expect(patchBody("/api/routines/standup")?.schedule?.time).toBe("10:30");
});

it("SP12 page: dragging the call to 15:30 London saves 10:30, the owner's clock", async () => {
  const container = await page();
  dragTo(card(container, "Team call"), 15.5);
  await act(async () => { await Promise.resolve(); });
  expect(patchBody("/api/calendar-calls/sync")?.schedule?.time).toBe("10:30");
});
