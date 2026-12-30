// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement as h, type ReactNode } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import type { Bot, Group } from "@/state/store";
import type { Routine, RoutineRun } from "@/lib/routines";

const fixture = vi.hoisted(() => {
  // The packaged preload's per-launch proof, as Electron hands it to the window (live-events.ts bridgeSecret).
  (globalThis as { muragebox?: unknown }).muragebox = { desktopSurfaceSecret: "fixture-proof" };
  return { state: {} as any, dispatch: vi.fn(), api: vi.fn() };
});
vi.mock("@/state/store", () => ({ useStore: () => fixture, api: fixture.api }));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => true }));
vi.mock("@/components/CalendarLayer", () => ({ useCalendarLayer: () => null }));
vi.mock("@/components/LayerSurface", () => ({ LayerSurface: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/Avatar", () => ({ BotAvatar: () => null }));
vi.mock("@/lib/analytics", () => ({ track: () => {}, analyticsEnabled: () => false }));

const { EventEditor, EventDetails } = await import("./RoutineCalendarPage");
const bot = { id: "lead", name: "Lead", color: "blue", tasks: [], modelSelection: { instanceId: "fixture", model: "fixture" } } as unknown as Bot;
const room = (id: string) => ({ id, name: id, memberIds: [bot.id], messages: [] }) as unknown as Group;
const routine: Routine = {
  id: "goal", name: "Daily review", prompt: "Review the notes", target: "room-goal", groupId: "original-room",
  botId: bot.id, runOn: "ember", enabled: true, schedule: { type: "daily", time: "09:00", weekdays: [1] },
  durationMinutes: 30, nextRunAt: null, createdAt: 0, updatedAt: 0,
};
const run: RoutineRun = {
  id: "past-run", routineId: routine.id, routineName: routine.name, target: "room-goal", groupId: "original-room",
  botId: bot.id, runOn: "ember", scheduledFor: 1, status: "completed", manual: false, createdAt: 1,
  executionThreadId: "original-execution",
};
let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  fixture.state = { bots: [bot], groups: [room("original-room"), room("new-room")], instances: [], routines: [routine], routineRuns: [run], config: {} };
  fixture.dispatch.mockClear();
  fixture.api.mockReset();
});
afterEach(cleanup);

function editor() {
  return h(EventEditor, {
    lifecycle: {} as never, seed: { kind: "routine", at: Date.now() + 60_000, durationMinutes: 30, botIds: [bot.id], routine },
    bots: [bot], onClose: vi.fn(), onSavedCall: vi.fn(),
  });
}
const saveButton = (container: HTMLElement) => Array.from(container.querySelectorAll("button")).find(button => button.textContent === "Save routine")!;

it("keeps a valid room goal editable, then prevents saving when its room disappears", async () => {
  // SP12: the editor asks the owner's time zone when it opens and saves only once that answer is in.
  fixture.api.mockResolvedValue({ timeZone: "UTC" });
  const view = mount(editor());
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(saveButton(view.container).disabled).toBe(false);
  fixture.state.groups = [room("new-room")];
  view.rerender(editor());
  expect(saveButton(view.container).disabled).toBe(true);
  act(() => saveButton(view.container).click());
  expect(fixture.api.mock.calls.filter(([path]) => path !== "/api/owner/timezone")).toEqual([]);
});

it.each(["retargeted", "deleted"])("opens a past run's own room after its routine is %s", (change) => {
  const onOpenRoom = vi.fn();
  const view = mount(h(EventDetails, {
    lifecycle: {} as never,
    item: { kind: "routine", id: run.id, at: run.scheduledFor, durationMinutes: 30, run,
      routine: change === "retargeted" ? { ...routine, target: "bot", groupId: "new-room" } : null },
    bots: [bot], onClose: vi.fn(), onEdit: vi.fn(), onCallChanged: vi.fn(), onOpenRoom,
  }));
  expect(view.container.textContent).toContain("original-room");
  const open = Array.from(view.container.querySelectorAll("button")).find(button => button.textContent === "Open channel task")!;
  expect(open).toBeDefined();
  act(() => open.click());
  expect(onOpenRoom).toHaveBeenCalledExactlyOnceWith("original-room");
  expect(fixture.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "switchGroupTask", groupId: "original-room", threadId: "original-execution" });
});

it("uploads a routine attachment with the desktop proof (R15G-UI3)", async () => {
  // routines/RoutineEditor.tsx pickFiles: a pathless XMind file always goes through the /api/files converter.
  fixture.api.mockResolvedValue({ timeZone: "UTC" });
  const upload = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ path: "/fixture/plan.md", name: "plan.md", bytes: 8 }), { status: 201 }));
  vi.stubGlobal("fetch", upload);
  try {
    const view = mount(h(EventEditor, {
      lifecycle: {} as never, seed: { kind: "routine", at: Date.now() + 60_000, durationMinutes: 30, botIds: [bot.id], routine: { ...routine, target: "bot", groupId: undefined } },
      bots: [bot], onClose: vi.fn(), onSavedCall: vi.fn(),
    }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const input = view.container.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(input).not.toBeNull();
    Object.defineProperty(input, "files", { configurable: true, value: [Object.assign(new File(["map"], "plan.xmind"), { arrayBuffer: async () => new TextEncoder().encode("map").buffer })] });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    await vi.waitFor(() => expect(upload).toHaveBeenCalled());
    const [url, init] = upload.mock.calls[0]!;
    expect(url).toBe("/api/files?name=plan.xmind");
    expect(init?.headers).toMatchObject({ "x-murage-surface": "desktop", "x-murage-surface-secret": "fixture-proof" });
    // The converted file reaches the editor as a chip (its saved name), not just a request.
    await vi.waitFor(() => expect(view.container.textContent).toContain("plan.md"));
  } finally { vi.unstubAllGlobals(); }
});

it("DAYFIX1 the failed routine names Codex and offers its desktop sign-in", () => {
  const bridge = window.muragebox!;
  const previous = bridge.localEngineLogin;
  Object.assign(bridge, { localEngineLogin: {} });
  try {
    fixture.state.instances = [{ instanceId: "fixture", displayName: "Codex", driverKind: "codex" }];
    const error = "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses";
    const view = mount(h(EventDetails, {
      lifecycle: {} as never,
      item: { kind: "routine", id: run.id, at: run.scheduledFor, durationMinutes: 30,
        run: { ...run, target: "bot", status: "failed", error }, routine: { ...routine, target: "bot" } },
      bots: [bot], onClose: vi.fn(), onEdit: vi.fn(), onCallChanged: vi.fn(), onOpenRoom: vi.fn(),
    }));
    expect([view.container.textContent?.includes("Codex needs you to sign in again"),
      view.container.querySelector("[data-engine-signin-button]")?.textContent,
      /401|api\.openai/.test(view.container.textContent!)]).toEqual([true, "Sign in to Codex", false]);
  } finally { Object.assign(bridge, { localEngineLogin: previous }); }
});

it("DAYFIX1 an engine reporting signed out gets its own sign-in, a connected app does not", () => {
  const bridge = window.muragebox!;
  const previous = bridge.localEngineLogin;
  Object.assign(bridge, { localEngineLogin: {} });
  try {
    fixture.state.instances = [{ instanceId: "fixture", displayName: "Claude Code", driverKind: "claudeAgent",
      snapshot: { state: "available", authenticated: false }, install: { signInCommand: "claude login" } }];
    const details = (error: string) => h(EventDetails, {
      lifecycle: {} as never, item: { kind: "routine", id: run.id, at: run.scheduledFor, durationMinutes: 30,
        run: { ...run, target: "bot", status: "failed", error }, routine: { ...routine, target: "bot" } },
      bots: [bot], onClose: vi.fn(), onEdit: vi.fn(), onCallChanged: vi.fn(), onOpenRoom: vi.fn(),
    });
    const view = mount(details("401 Unauthorized"));
    const login = view.container.querySelector("[data-engine-signin-button]")?.textContent;
    const named = view.container.textContent?.includes("Claude Code needs you to sign in again");
    view.rerender(details("Gmail API 401 Unauthorized"));
    expect([login, named, view.container.querySelector("[data-engine-signin-button]")]).toEqual(["Sign in to Claude Code", true, null]);
  } finally { Object.assign(bridge, { localEngineLogin: previous }); }
});
