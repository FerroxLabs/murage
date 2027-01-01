// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement as h, type ReactNode } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, press, settle } from "../testing/dom-harness";
import { setLocale, t } from "@/lib/i18n";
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

const { NewRoutineSheet } = await import("./routines/NewRoutineSheet");
const { EventEditor, EventDetails, QuickComposer } = await import("./RoutineCalendarPage");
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

it("offers sign-in for the bot that ran instead of the reused chat pick", () => {
  const pinned = { ...bot, tasks: [{ threadId: run.executionThreadId!, title: "Chat", createdAt: 0, modelSelection: { instanceId: "other", model: "chat" } }] } as Bot;
  fixture.state.instances = [{ instanceId: "fixture", displayName: "Report engine", driverKind: "codex" }];
  const error = "401 Unauthorized: Missing bearer authentication in header, url: https://api.openai.com/v1/responses";
  const view = mount(h(EventDetails, {
    lifecycle: {} as never, item: { kind: "routine", id: run.id, at: run.scheduledFor, durationMinutes: 30,
      run: { ...run, target: "bot", status: "failed", error }, routine: { ...routine, target: "bot" } },
    bots: [pinned], onClose: vi.fn(), onEdit: vi.fn(), onCallChanged: vi.fn(), onOpenRoom: vi.fn(),
  }));
  expect(view.container.textContent).toContain("Report engine needs you to sign in again");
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

it("quick creation shows the chosen bot model and follows a different bot", async () => {
  const other = { ...bot, id: "other", name: "Other", modelSelection: { instanceId: "other", model: "alternate-model" } };
  fixture.state.bots = [bot, other];
  fixture.api.mockResolvedValue({ timeZone: "UTC" });
  const view = mount(h(QuickComposer, {
    seed: { kind: "routine", at: Date.now() + 60_000, durationMinutes: 30, botIds: [bot.id] },
    bots: [bot, other], onClose: vi.fn(), onMore: vi.fn(), onSavedRoutine: vi.fn(), onSavedCall: vi.fn(),
  }));
  const select = view.container.querySelector<HTMLOptionElement>('option[value="other"]')!.parentElement as HTMLSelectElement;
  const before = view.container.textContent;
  await act(async () => { select.value = "other"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect([before?.includes("fixture"), view.container.textContent?.includes("alternate-model")]).toEqual([true, true]);
});

it("an existing Cloud routine shows the runner default instead of the local choice", () => {
  fixture.api.mockResolvedValue({ timeZone: "UTC" });
  fixture.state.instances = [{ instanceId: "box", driverKind: "boxAgent", displayName: "Box", snapshot: { state: "available" },
    models: { default: "remote-model", options: [{ id: "remote-model", label: "Remote model" }] } }];
  fixture.state.config = { box: { configured: true } };
  const existing = { ...routine, target: "bot" as const, groupId: undefined, runOn: "cloud" as const };
  const view = mount(h(EventEditor, {
    seed: { kind: "routine", at: Date.now() + 60_000, durationMinutes: 30, botIds: [bot.id], routine: existing },
    bots: [bot], onClose: vi.fn(), onSavedCall: vi.fn(),
  }));
  expect(view.container.textContent).toContain("Remote model");
  expect(view.container.textContent).not.toContain("fixture");
});

const local = { instanceId: "desktop", model: "local" };
const paid = { instanceId: "outside", model: "paid", connectionId: "metered" };
function setupSheet(profile = local, active: Bot["modelSelection"] = paid) {
  fixture.state.bots = [{ ...bot, threadId: "active", modelSelection: profile,
    tasks: [{ threadId: "other", modelSelection: local }, { threadId: "active", modelSelection: active }] }];
  fixture.state.instances = [
    { instanceId: "desktop", displayName: "Desktop", models: { options: [{ id: "local", label: "Local model", localPlace: "here" }] } },
    { instanceId: "outside", displayName: "Provider", models: { options: [{ id: "paid", label: "Paid model" }] } },
  ];
  fixture.state.config.modelConnections = [{ id: "metered", label: "Outside account" }];
  const sheet = () => h(NewRoutineSheet, { onClose: vi.fn(), onChange: vi.fn(), onAskInChat: vi.fn() });
  const view = mount(sheet());
  const field = view.container.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Review private notes");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const ask = [...view.container.querySelectorAll("button")].find(button => button.textContent === t("ux.l5b.new.ask", { bot: bot.name }))!;
  return { ...view, ask, field, refresh: () => view.rerender(sheet()) };
}

it.each([
  ["en", "Setup chat", "Routine runs"],
  ["de", "Chat zum Einrichten", "Ausführung der Routine"],
  ["es", "Chat de configuración", "Ejecución de la rutina"],
  ["fr", "Chat de configuration", "Exécution de la routine"],
  ["hi", "सेटअप के लिए चैट", "रूटीन चलाना"],
  ["ja", "設定用のチャット", "ルーティンの実行"],
  ["pt-BR", "Chat de configuração", "Execução da rotina"],
  ["zh", "用于设置的对话", "例行任务执行"],
])("shows the paid setup chat before Ask and Enter and the local routine in %s", async (locale, chat, runs) => {
  try {
    await setLocale(locale);
    fixture.api.mockResolvedValue({ setupModel: paid });
    const previews: string[] = [];
    for (const action of ["Ask", "Enter"]) {
      const view = setupSheet();
      await settle();
      previews.push(view.container.textContent!);
      expect(fixture.dispatch).not.toHaveBeenCalled();
      if (action === "Ask") act(() => view.ask.click());
      else press("Enter", view.field);
      expect(fixture.dispatch).toHaveBeenCalledExactlyOnceWith({
        type: "send", botId: bot.id, threadId: "active", noSteer: true, text: expect.stringContaining("Review private notes"),
      });
      view.unmount();
      fixture.dispatch.mockClear();
    }
    for (const before of previews) {
      expect(before).toContain(chat + " · Paid model · Provider · Outside account");
      expect(before).toContain(runs + " · Local model · Desktop");
    }
    expect(fixture.api.mock.calls.map(([path]) => path)).toEqual(["/api/bots/lead?routineSetup=active", "/api/bots/lead?routineSetup=active"]);
  } finally { await setLocale("en"); }
});

it.each([
  ["en", "after the limit resets"], ["de", "sobald das Limit zurückgesetzt ist"],
  ["es", "cuando se restablezca el límite"], ["fr", "après la réinitialisation de la limite"],
  ["hi", "सीमा रीसेट होने पर"], ["ja", "上限がリセットされると"],
  ["pt-BR", "quando o limite for redefinido"], ["zh", "额度重置后"],
])("shows the temporary setup model and its return destination together before sending in %s", async (locale, reset) => {
  try {
    await setLocale(locale);
    fixture.api.mockResolvedValue({ setupModel: local, afterReset: paid });
    const view = setupSheet(paid, local);
    await settle();
    const line = [...view.container.querySelectorAll("span")].find(span => span.textContent?.startsWith(t("ux.face-g1b.setupChat")) && !span.children.length);
    expect(line?.textContent).toEqual(expect.stringContaining(reset));
    expect(line?.textContent).toContain("Local model · Desktop");
    expect(line?.textContent).toContain("Paid model · Provider · Outside account");
    expect(view.ask.disabled).toBe(false);
  } finally { await setLocale("en"); }
});

it("shows a restored chat and the routine once even when the saved pin differs", async () => {
  fixture.api.mockResolvedValue({ setupModel: local });
  const view = setupSheet();
  await settle();
  expect(view.container.textContent).toContain("Setup and runs · Local model · Desktop");
  expect(view.container.textContent?.match(/Local model/g)).toHaveLength(1);
  expect(view.container.textContent).not.toContain("Paid model");
  expect(view.ask.disabled).toBe(false);
});

it("holds Ask and Enter until the current chat is known and ignores a late preview", async () => {
  const first = Promise.withResolvers<{ setupModel: typeof paid }>();
  fixture.api.mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ setupModel: local });
  const view = setupSheet();
  press("Enter", view.field);
  expect(view.ask.disabled).toBe(true);
  fixture.state.bots[0].threadId = "other";
  view.refresh();
  await act(async () => first.resolve({ setupModel: paid }));
  expect(view.container.textContent).not.toContain("Paid model");
  press("Enter", view.field);
  expect(fixture.dispatch).not.toHaveBeenCalled();
  const retry = [...view.container.querySelectorAll("button")].find(button => button.textContent === "Try again");
  expect(retry).toBeDefined();
  await act(async () => retry!.click());
  expect(view.container.textContent).toContain("Setup and runs · Local model");
  act(() => view.ask.click());
  expect(fixture.dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadId: "other", text: expect.stringContaining("Review private notes") }));
});
