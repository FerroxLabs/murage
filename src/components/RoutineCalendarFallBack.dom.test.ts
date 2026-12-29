// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// SP12: the editor shows a time on this computer's clock and saves it on the owner's. In the hour the computer's clock
// falls back, one wall time names two instants: a daily 06:30 UTC routine opens at the SECOND 01:30 New York (1 November
// 2026). Read back from the fields, "01:30" is the first one (05:30 UTC). Save left untouched must keep 06:30.
// The owner's clock skips an hour too: 02:30 Chicago never shows on 8 March 2026, so that day reads 03:30.
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { Bot } from "@/state/store";
import type { Routine } from "@/lib/routines";

const fixture = vi.hoisted(() => {
  process.env.TZ = "America/New_York";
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

const NOW = Date.UTC(2026, 10, 1, 12); // Sunday 1 November 2026, 07:00 in New York (clocks went back at 06:00 UTC)
const bot = { id: "lead", name: "Lead", color: "blue", tasks: [], modelSelection: { instanceId: "fixture", model: "fixture" } } as unknown as Bot;
const routine: Routine = {
  id: "early", name: "Early notes", prompt: "Write the notes", target: "bot", botId: bot.id, runOn: "ember", enabled: true,
  schedule: { type: "daily", time: "06:30", weekdays: [0, 1, 2, 3, 4, 5, 6] }, durationMinutes: 30, nextRunAt: null, createdAt: 0, updatedAt: 0,
} as Routine;

let ownerZone = "UTC";
let restoreDom: (() => void) | undefined;
beforeEach(() => {
  ownerZone = "UTC";
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  fixture.state = { bots: [bot], groups: [], instances: [], routines: [routine], routineRuns: [], webhooks: [], config: {} };
  fixture.api.mockReset();
  fixture.api.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
    if (path === "/api/owner/timezone") return { timeZone: ownerZone };
    if (path.startsWith("/api/routines")) return { routine: { ...routine, ...JSON.parse(init?.body ?? "{}") } };
    return {};
  });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
afterAll(() => restoreDom?.());

// The page module fresh per test (it keeps the owner zone between opens).
async function open(props: Record<string, unknown>) {
  vi.resetModules();
  const react = await import("react");
  const harness = await import("../testing/dom-harness");
  const page = await import("./RoutineCalendarPage");
  restoreDom = harness.installDOMHarness();
  const flush = async () => { for (let i = 0; i < 5; i++) await react.act(async () => { await Promise.resolve(); }); };
  const view = harness.mount(react.createElement(page.RoutineEditor, { bots: [bot], lockedBotId: bot.id, onClose: () => {}, ...props }));
  await flush();
  const field = <T extends HTMLElement>(selector: string) => view.container.querySelector<T>(selector)!;
  const set = (element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) => react.act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!.call(element, value);
    element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
  const click = async (label: string) => {
    const button = Array.from(view.container.querySelectorAll("button")).find(b => b.textContent?.trim() === label) as HTMLButtonElement;
    react.act(() => { button.click(); });
    await flush();
  };
  return { harness, field, set, click };
}
const sent = (path: string, method: string) => {
  const call = fixture.api.mock.calls.find(([p, init]) => p === path && init?.method === method);
  return call ? JSON.parse(call[1].body) : null;
};

it("SP12 fall-back hour: Save left untouched keeps a daily 06:30 UTC routine at 06:30 (computer in New York)", async () => {
  const { harness, field, click } = await open({ routine });
  const shown = field<HTMLInputElement>("input[aria-label='Start time']").value;
  await click("Save routine");
  expect(sent("/api/routines/early", "PATCH")?.schedule).toEqual({ type: "daily", time: "06:30", weekdays: [0, 1, 2, 3, 4, 5, 6] });
  expect(shown).toBe("01:30"); // the owner's 06:30 on this computer's clock
  harness.cleanup();
});

it("SP12 fall-back hour: a new every-15-minutes routine starts 15 minutes from now, not an hour before", async () => {
  vi.setSystemTime(Date.UTC(2026, 10, 1, 6, 5, 30, 250)); // the second 01:05 in New York, mid-minute
  const { harness, field, set, click } = await open({});
  set(field<HTMLInputElement>("input[placeholder='Add title']"), "Check the inbox");
  set(field<HTMLTextAreaElement>("textarea[placeholder='Add instructions for the bot']"), "Look for new mail");
  set(field<HTMLSelectElement>("select[aria-label='Repeat']"), "interval");
  await click("Save routine");
  expect(sent("/api/routines", "POST")?.schedule).toEqual({ type: "interval", everyMinutes: 15, anchorAt: Date.UTC(2026, 10, 1, 6, 20) });
  harness.cleanup();
});

it("SP12 spring-forward night on the owner's clock: Save left untouched keeps a daily 02:30 Chicago routine at 02:30", async () => {
  vi.setSystemTime(Date.UTC(2026, 2, 8, 14)); // Sunday 8 March 2026: Chicago went from 02:00 to 03:00 at 08:00 UTC
  ownerZone = "America/Chicago";
  const nightly = { ...routine, schedule: { type: "daily" as const, time: "02:30", weekdays: [0, 1, 2, 3, 4, 5, 6] } };
  fixture.state.routines = [nightly];
  const { harness, click } = await open({ routine: nightly });
  await click("Save routine");
  expect(sent("/api/routines/early", "PATCH")?.schedule).toEqual({ type: "daily", time: "02:30", weekdays: [0, 1, 2, 3, 4, 5, 6] });
  harness.cleanup();
});

it("SP12 spring-forward night on the owner's clock: a weekly Sunday 02:30 Chicago routine keeps Sunday 02:30", async () => {
  vi.setSystemTime(Date.UTC(2026, 2, 8, 14));
  ownerZone = "America/Chicago";
  const weekly = { ...routine, schedule: { type: "daily" as const, time: "02:30", weekdays: [0] } };
  fixture.state.routines = [weekly];
  const { harness, click } = await open({ routine: weekly });
  await click("Save routine");
  expect(sent("/api/routines/early", "PATCH")?.schedule).toEqual({ type: "daily", time: "02:30", weekdays: [0] });
  harness.cleanup();
});

it("SP12 fall-back hour: Save left untouched keeps a one-time routine at the second 01:30 New York", async () => {
  const once = { ...routine, schedule: { type: "once" as const, at: Date.UTC(2026, 10, 1, 6, 30) } };
  fixture.state.routines = [once];
  const { harness, click } = await open({ routine: once });
  await click("Save routine");
  expect(sent("/api/routines/early", "PATCH")?.schedule).toEqual({ type: "once", at: Date.UTC(2026, 10, 1, 6, 30) });
  harness.cleanup();
});
