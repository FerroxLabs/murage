// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement as h, type ReactNode } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, press } from "../testing/dom-harness";
import { setDraftSubject } from "../lib/drafts";
import { ChatComposer } from "../lib/composer-focus";
import { initialState, type Bot } from "../state/store";

const fixture = vi.hoisted(() => ({ state: {} as Record<string, unknown>, dispatch: vi.fn(), api: vi.fn(), answer: vi.fn() }));
vi.mock("../state/store", async original => ({ ...await original<object>(), useStore: () => fixture, api: fixture.api }));
vi.mock("./FirstRunChrome", async original => ({ ...await original<object>(), useSetupView: () => ({ view: { agents: [], signedOutAgents: [], fluxReady: true, steps: [{ id: "chat", note: "brief" }], connectedJobApps: ["gmail", "googlecalendar"] } }), answerSetupStep: fixture.answer }));
vi.mock("../lib/use-surface", () => ({ useDesktopSurface: () => true, useSurfaceState: () => ({ desktop: true, confirmed: true }) }));
vi.mock("./CalendarLayer", () => ({ useCalendarLayer: () => null, CalendarLifetime: ({ children }: { children: (lifecycle: unknown) => ReactNode }) => children({}) }));
vi.mock("./LayerSurface", () => ({ LayerSurface: ({ children }: { children: ReactNode }) => children }));
vi.mock("./Avatar", () => ({ BotAvatar: () => null }));
const { FirstRunJobsCard, FirstRunDoItCard } = await import("./FirstRunJobsCard");
const { EventEditor, QuickComposer } = await import("./RoutineCalendarPage");
const { ComputerPanel } = await import("./ComputerPanel");
const { RoutineWatchPicker } = await import("./RoutineWatchPicker");
const { WebhooksPanel } = await import("./WebhooksPanel");
const { NewRoutineSheet } = await import("./routines/NewRoutineSheet");

const bots = ["first", "chief", "current"].map(id => ({
  id, name: id, threadId: id, tasks: [], messages: [], modelSelection: { instanceId: "local", model: "fixture" },
  ...(id === "chief" ? { chiefOfStaff: true, chiefScope: "workspace" } : {}),
})) as unknown as Bot[];
const seed = { kind: "routine" as const, at: Date.now() + 86400000, durationMinutes: 30, botIds: [], name: "Notes", description: "Write notes", recurrence: "daily" as const };
const props = { bots, onClose: vi.fn(), onSavedCall: vi.fn(), seed };
const button = (text: string) => [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === text)!;
const flush = () => act(async () => { await Promise.resolve(); });
const sent = (path: string) => JSON.parse(fixture.api.mock.calls.find(([p, init]) => p === path && init?.method === "POST")?.[1].body ?? "null");
let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(cleanup);
beforeEach(() => {
  fixture.state = { ...initialState, bots, selectedId: "current", config: { box: { configured: true } },
    instances: [{ driverKind: "boxAgent", instanceId: "box", snapshot: { state: "available" } }] };
  fixture.api.mockReset().mockImplementation(async (path: string) => {
    if (path === "/api/owner/timezone") return { timeZone: "UTC" };
    if (path.includes("watch-files")) return { entries: [{ relativePath: "notes.txt", name: "notes.txt", directory: false }] };
    return { routine: { id: "saved" }, pending: [] };
  });
});

it("A8 B6 starts only the brief and queues nothing by default", async () => {
  mount(h(FirstRunJobsCard, { settled: false }));
  await flush();
  expect([...document.querySelectorAll<HTMLInputElement>("input[type=checkbox]")].map(input => input.checked)).toEqual([true, false, false, false, false]);
  act(() => button("Set up these 1").click());
  await act(async () => { await vi.waitFor(() => expect(fixture.answer).toHaveBeenCalledWith("chat", "brief", expect.anything())); });
  expect(sent("/api/owner/first-run-jobs")).toEqual({ pending: [] });
});

it.each(["quick", "full"])("A9 %s saves the same repeating bot routine", async form => {
  if (form === "quick") mount(h(QuickComposer, { ...props, onMore: vi.fn(), onSavedRoutine: vi.fn() }));
  else mount(h(EventEditor, { ...props, seed: { ...seed, botIds: ["current"] } }));
  await flush();
  if (form === "quick") press("Enter", document.querySelector("input")!);
  else act(() => button("Save routine").click());
  await flush();
  expect(sent("/api/routines")).toMatchObject({ botId: "current", runOn: "ember", timeoutMinutes: 30, carryLastReport: true, schedule: { type: "daily" } });
});

it.each([true, false])("shows the existing brief time without promising a fresh run, enabled=%s", async enabled => {
  vi.useFakeTimers();
  try {
    setDraftSubject("owner");
    const sentRef = { current: null as (() => void) | null };
    const send = vi.fn(() => sentRef.current?.());
    const chat = { send: { current: send }, sent: sentRef, waitForNetwork: vi.fn() };
    const routine = { id: "brief", botId: "chief", enabled, name: "Morning brief", schedule: { type: "daily", time: "07:15", weekdays: [0, 1, 2, 3, 4, 5, 6] } };
    fixture.state.routines = [routine];
    mount(h(ChatComposer.Provider, { value: chat }, h(FirstRunDoItCard, { bot: bots[1]!, settled: false })));
    await act(async () => { await vi.dynamicImportSettled(); });
    const area = document.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "Report");
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => document.querySelector("button")!.click());
    expect(send).toHaveBeenCalledOnce();
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
    fixture.api.mockImplementation(async (path: string) => {
      if (path === "/api/setup/routine") return { routineId: "brief", brief: { time: "07:15", enabled } };
      if (path === "/api/routines") return { routines: [routine], runs: [] };
      return {};
    });
    const yes = button("Yes, every day at 8");
    const offer = yes.parentElement!.parentElement!;
    await act(async () => yes.click());
    expect(sent("/api/setup/routine")).toMatchObject({ template: "brief", time: "08:00" });
    const text = offer.textContent!;
    expect(!!button("Resume")).toBe(!enabled);
    expect(text).toContain("07:15");
    expect(/paused/i.test(text)).toBe(!enabled);
    expect(text).toContain(`Morning brief · 07:15 · ${enabled ? "Enabled" : "Paused"}`);
    expect(text).not.toMatch(/building now|build the first|every day at 8|next run|tomorrow/i);
  } finally { setDraftSubject(); vi.useRealTimers(); }
});

it("describes a remote bot without claiming work runs on this computer", async () => {
  mount(h(ComputerPanel, { bot: { ...bots[2]!, computer: "cloud", cloudBackend: "vps" } }));
  await flush();
  expect(document.body.textContent).toContain("Schedule work for current.");
});

it("A9 computer panel starts locally even with a ready Cloud VM", async () => {
  mount(h(ComputerPanel, { bot: bots[2]! }));
  await flush();
  act(() => button("New routine").click());
  await flush();
  const destination = document.querySelector<HTMLSelectElement>('select[aria-label="Runs on"]')!;
  expect(destination.selectedOptions[0]).toMatchObject({ textContent: "Bot’s current setup", value: "ember" });
});

it("A9 sentence starts with the current bot", () => {
  mount(h(NewRoutineSheet, { onClose: vi.fn(), onChange: vi.fn(), onAskInChat: vi.fn() }));
  expect(document.body.textContent).toContain("current");
});

it("A9 new webhook prefers Chief when the selection is a room", async () => {
  fixture.state.selectedId = "room";
  mount(h(WebhooksPanel, { bots }));
  act(() => button("New webhook").click());
  await flush();
  expect(document.querySelector<HTMLInputElement>('[role="radiogroup"] input[type="radio"]:checked')?.value).toBe("chief");
});

it("A9 watch opens the current bot’s folder", async () => {
  mount(h(RoutineWatchPicker, { bots, onClose: vi.fn() }));
  await flush();
  expect(document.querySelector("select")?.value).toBe("current");
});

it("A10 proposes enough checks for all seven days", async () => {
  mount(h(RoutineWatchPicker, { bots, onClose: vi.fn() }));
  await flush();
  act(() => document.querySelector<HTMLInputElement>("input[type=radio]")!.click());
  act(() => button("Review in chat").click());
  await flush();
  const call = fixture.api.mock.calls.find(([path]) => path.endsWith("/watch-proposal"));
  expect(call && JSON.parse(call[1].body)).toMatchObject({ everyMinutes: 15, maxChecks: 672 });
  expect(document.querySelectorAll("input[type=number]")).toHaveLength(2);
});

it("A9 choosing no limit survives switching to an interval", async () => {
  mount(h(EventEditor, { ...props, seed: { ...seed, botIds: ["current"] } }));
  await flush();
  const select = (label: string, value: string) => {
    const field = document.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
    act(() => { field.value = value; field.dispatchEvent(new Event("change", { bubbles: true })); });
  };
  select("Routine run limit", "");
  select("Repeat", "interval");
  act(() => button("Save routine").click());
  await flush();
  expect(sent("/api/routines")).toMatchObject({ timeoutMinutes: null, carryLastReport: true, schedule: { type: "interval" } });
});

it("A10 rejects an overlong watch and rounds up a partial interval", async () => {
  mount(h(RoutineWatchPicker, { bots, onClose: vi.fn() }));
  await flush();
  act(() => document.querySelector<HTMLInputElement>("input[type=radio]")!.click());
  const fields = document.querySelectorAll<HTMLInputElement>("input[type=number]");
  const set = (index: number, value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(fields[index], value);
    fields[index].dispatchEvent(new Event("input", { bubbles: true }));
  });
  set(1, "365");
  expect(button("Review in chat").disabled).toBe(true);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("10,000");
  set(1, "2");
  set(0, "17");
  act(() => button("Review in chat").click());
  await flush();
  expect(sent("/api/bots/current/watch-proposal")).toMatchObject({ everyMinutes: 17, maxChecks: 170 });
});
