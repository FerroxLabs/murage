// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, installDOMHarness, mount, settle } from '../../testing/dom-harness';
import type { NeedsSummaryRow } from '../shell/shell-contract';
import { initialState } from '../../state/store';

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), state: {} as Record<string, unknown>, api: vi.fn(async (_route?: string) => ({})), openChat: vi.fn() }));
vi.mock('../../state/store', async original => ({ ...await original<typeof import('../../state/store')>(), useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }), api: fixture.api }));
vi.mock('../shell/shell-nav', () => ({ useShellNav: () => new Proxy({ openChat: fixture.openChat }, { get: (nav, key) => Reflect.get(nav, key) ?? vi.fn() }) }));
vi.mock("@/lib/use-surface", async original => ({ ...await original<typeof import("@/lib/use-surface")>(), useDesktopSurface: () => true }));
vi.mock("./StarHeroCard", () => ({ StarHeroCard: () => null }));
vi.mock('./use-worth-a-look', () => ({ useWorthALook: () => ({ reconnect: [], handoffs: [] }) }));
vi.mock('./use-today-view', () => ({ useTodayView: () => ({ view: 'calm', set: vi.fn() }) }));
vi.mock('./use-engine-health', () => ({ useEngineReading: () => ({ engine: null }), useEngineHealthAnswer: () => null }));
vi.mock('../shell/lane-slots', () => ({ ClientsCard: () => null, MonthCard: () => null, useClientsTag: () => null, useMonthTag: () => null }));
vi.mock('../../lib/connectivity', () => ({ useConnectivity: () => ({ online: true }) }));
vi.mock('../../lib/connected-apps-preload', () => ({ cachedConnectorStatus: () => null, preloadConnectedApps: async () => undefined }));
vi.mock('../FirstRunChrome', () => ({ useSetupView: () => ({ view: null }) }));
vi.mock('../OpenBotListButton', () => ({ OpenBotListButton: () => null }));
const { TodayView } = await import('./TodayView');
await import('./board-parts'); // the board loads after the first paint since 1.0.27

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => { fixture.state = { ...initialState, connected: true, bots: [], templates: [] }; fixture.api.mockReset().mockResolvedValue({ bots: [], templates: [] }); fixture.openChat.mockClear(); });
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); });

const rows: NeedsSummaryRow[] = ["first", "next", "third", "fourth"].map(id => ({
  id, line: id, meta: "", segment: "approval", open: vi.fn(),
  request: { threadId: "thread", messageId: id, version: "1" },
}));

/** jsdom's MouseEvent carries no pointerType; a browser's PointerEvent does. */
const pointerEvent = (type: string, pointerType: "mouse" | "touch", relatedTarget?: EventTarget) =>
  Object.defineProperty(new MouseEvent(type, { bubbles: true, relatedTarget }), "pointerType", { value: pointerType });

it.each(["pointer", "keyboard", "touch"])("holds the answered row's measured slot on Today for %s", async input => {
  fixture.api.mockImplementation(async (route?: string) => {
    const id = route?.match(/messages\?around=(\w+)/)?.[1];
    if (id) return { messages: [{ id, card: { title: "Approval needed", options: ["Allow", "Deny"],
      requestId: id, tool: "Bash", lowRisk: true, subtitle: `ls ${id}` } }] };
    return { ok: true };
  });
  const page = (pending: NeedsSummaryRow[]) => h(TodayView, {
    needs: { count: pending.length, rowsCount: pending.length, stale: false, top: [], rows: pending },
    health: { level: "ok", line: "" }, firstRun: false, chiefBotId: null, remote: false,
  });
  let app!: ReturnType<typeof mount>;
  await act(async () => {
    app = mount(page(rows));
    await import("./TodayQuickAnswer");
  });
  const first = app.container.querySelector<HTMLElement>('[data-today-row="first"]')!;
  const next = app.container.querySelector<HTMLElement>('[data-today-row="next"]')!;
  const approve = await vi.waitFor(() => {
    const button = [...first.querySelectorAll<HTMLButtonElement>("button[data-needs-quick]")].find(node => node.textContent === "Approve");
    expect(button).toBeDefined();
    return button!;
  });
  vi.spyOn(first, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 400, 123));
  const nextOpen = next.querySelector<HTMLButtonElement>("button[data-today-line]")!;
  const focusNext = vi.spyOn(nextOpen, "focus");
  await act(async () => {
    if (input === "pointer") {
      approve.dispatchEvent(pointerEvent("pointerover", "mouse"));
      approve.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    }
    if (input === "touch") {
      // what a browser sends for one tap: the finger comes and goes, then the mouse events it makes up
      approve.dispatchEvent(pointerEvent("pointerover", "touch"));
      approve.dispatchEvent(pointerEvent("pointerdown", "touch"));
      approve.dispatchEvent(pointerEvent("pointerout", "touch", document.documentElement));
      approve.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    }
    if (input === "keyboard") {
      approve.focus();
      approve.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    }
    approve.click();
  });
  // the pressed button is gone, so the browser moves its made-up mouse off the list
  if (input === "touch") await act(async () => { next.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })); });
  expect(fixture.api).toHaveBeenCalledWith("/api/threads/thread/respond", expect.objectContaining({ method: "POST" }));
  const shown = () => [...app.container.querySelectorAll<HTMLElement>("li[data-today-row]")];
  const held = shown()[0]!;
  expect(held.dataset.todayRow).toBe("first");
  expect(held.textContent).toContain("Answered");
  expect(held.style.minHeight).toBe("123px");
  expect(held.querySelector("button")).toBeNull();
  expect(shown()[1]).toBe(next);
  expect(focusNext).toHaveBeenLastCalledWith({ preventScroll: input !== "keyboard" });
  expect(document.activeElement).toBe(nextOpen);
  // the line behind "and 1 more" is on the page below the others, and nothing is left to count
  expect(shown().map(row => row.dataset.todayRow)).toEqual(["first", "next", "third", "fourth"]);
  expect(app.container.textContent).not.toMatch(/and \d+ more/);
  app.rerender(page(rows.slice(1)));
  expect(shown().map(row => row.dataset.todayRow)).toEqual(["first", "next", "third", "fourth"]);
  await act(async () => {
    if (input === "pointer") {
      held.dispatchEvent(pointerEvent("pointerout", "mouse", document.body));
      held.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }));
    }
    else document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  });
  expect(shown().map(row => row.dataset.todayRow)).toEqual(["next", "third", "fourth"]);
});

it("Today drops the all-clear as soon as the tab knows about a request, even on a held board", async () => {
  fixture.state.routinesLoaded = true;
  const page = (count: number | undefined) => h(TodayView, {
    needs: { count, stale: false, top: [], rows: count ? rows.slice(0, count) : [] },
    health: { level: "ok", line: "" }, firstRun: false, chiefBotId: null, remote: false,
  });
  let app!: ReturnType<typeof mount>;
  await act(async () => { app = mount(page(undefined)); });
  const head = app.container.querySelector(".t-head")!;
  expect(head.textContent).not.toContain("Nothing needs you");
  app.rerender(page(0));
  expect(head.textContent).toContain("Nothing needs you");
  const board = app.container.querySelector("[data-today-view]")!;
  act(() => { board.dispatchEvent(pointerEvent("pointermove", "mouse")); });
  app.rerender(page(1));
  expect.soft(head.textContent).not.toContain("Nothing needs you");
  expect(head.textContent).toContain("1 needs you");
});

it("keeps live totals out of first run and out of a day still loading", async () => {
  fixture.state.bots = [{ id: "moss", name: "Moss", threadId: "notes", busy: true, messages: [], tasks: [] }];
  const page = (firstRun: boolean) => h(TodayView, {
    needs: { count: 1, stale: false, top: [], rows: rows.slice(0, 1) },
    health: { level: "ok", line: "" }, firstRun, chiefBotId: null, remote: false,
  });
  let app!: ReturnType<typeof mount>;
  await act(async () => { app = mount(page(false)); });
  const lead = () => app.container.querySelector("[data-today=lead]");
  expect(lead()).toBeNull();
  fixture.state.routinesLoaded = true;
  app.rerender(page(true));
  expect(lead()).toBeNull();
  app.rerender(page(false));
  expect(lead()?.textContent).toBe("1 bot working · 1 needs you.");
});

it("a stale zero removes the all-clear even with the pointer on the board", async () => {
  const page = (stale: boolean) => h(TodayView, {
    needs: { count: 0, stale, top: [], rows: [] },
    health: { level: "ok", line: "" }, firstRun: false, chiefBotId: null, remote: false,
  });
  let app!: ReturnType<typeof mount>;
  await act(async () => { app = mount(page(false)); });
  const head = app.container.querySelector(".t-head")!;
  expect(head.textContent).toContain("Nothing needs you");
  act(() => { app.container.querySelector("[data-today-view]")!.dispatchEvent(pointerEvent("pointermove", "mouse")); });
  app.rerender(page(true));
  expect(head.textContent).not.toContain("Nothing needs you");
});

it("the note that the count is old waits until the pointer has left, so it never pushes the rows down", async () => {
  const page = (stale: boolean) => h(TodayView, {
    needs: { count: rows.length, rowsCount: rows.length, stale, top: [], rows },
    health: { level: "ok", line: "" }, firstRun: false, chiefBotId: null, remote: false,
  });
  let app!: ReturnType<typeof mount>;
  await act(async () => { app = mount(page(false)); });
  const first = app.container.querySelector<HTMLElement>('[data-today-row="first"]')!;
  await act(async () => { first.dispatchEvent(pointerEvent("pointerover", "mouse")); });
  await act(async () => { app.rerender(page(true)); });
  expect(app.container.querySelector("[data-needs-stale]")).toBeNull();
  await act(async () => { first.dispatchEvent(pointerEvent("pointerout", "mouse", document.body)); });
  expect(app.container.querySelector("[data-needs-stale]")).not.toBeNull();
});

it("keeps the rows when the pointer leaves and is back before the page has drawn again", async () => {
  const page = (pending: NeedsSummaryRow[]) => h(TodayView, {
    needs: { count: pending.length, rowsCount: pending.length, stale: false, top: [], rows: pending },
    health: { level: "ok", line: "" }, firstRun: false, chiefBotId: null, remote: false,
  });
  let app!: ReturnType<typeof mount>;
  await act(async () => { app = mount(page(rows)); });
  const next = app.container.querySelector<HTMLElement>('[data-today-row="next"]')!;
  await act(async () => { next.dispatchEvent(pointerEvent("pointerover", "mouse")); });
  await act(async () => {
    next.dispatchEvent(pointerEvent("pointerout", "mouse", document.body));
    next.dispatchEvent(pointerEvent("pointerover", "mouse"));
  });
  await act(async () => { app.rerender(page(rows.slice(1))); });
  expect(app.container.querySelector('[data-today-row="first"]')?.textContent).toContain("No longer waiting");
});

it("V56 Today shows a running backup, opens Backups and clears on completion", async () => {
  const status = vi.fn().mockResolvedValue({ supported: true, enabled: true, pending: true, phase: "running" });
  vi.stubGlobal("muragebox", { backupSchedule: { status } });
  fixture.dispatch.mockClear();
  try {
    const app = mount(h(TodayView, {
      needs: { count: 0, rowsCount: 0, stale: false, top: [], rows: [] },
      health: { level: "ok", line: "" }, firstRun: false, chiefBotId: null, remote: false,
    }));
    await settle();
    expect(app.container.textContent).toContain("Backing up");
    const open = [...app.container.querySelectorAll("button")].find(button => button.textContent === "Open Backups");
    expect(open).toBeDefined();
    await act(async () => { open!.click(); });
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "backups" });
    status.mockResolvedValue({ supported: true, enabled: true, pending: false, phase: "idle", lastAttempt: "none" });
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(app.container.textContent).not.toContain("Backing up");
  } finally { vi.unstubAllGlobals(); }
});

it.each([true, false])("V56 holds backup progress over an approval until the pointer leaves (pending %s)", async pending => {
  const reading = (running: boolean) => ({ supported: true, enabled: true, pending: running, phase: running ? "running" : "idle", lastAttempt: "none" });
  const status = vi.fn().mockResolvedValue(reading(!pending));
  vi.stubGlobal("muragebox", { backupSchedule: { status } });
  try {
    fixture.api.mockResolvedValue({ messages: [{ id: "first", card: { title: "Approval needed", options: ["Allow", "Deny"],
      requestId: "first", tool: "Bash", lowRisk: true, subtitle: "ls first" } }] });
    const app = mount(h(TodayView, {
      needs: { count: 1, rowsCount: 1, stale: false, top: [], rows: rows.slice(0, 1) },
      health: { level: "ok", line: "" }, firstRun: false, chiefBotId: null, remote: false,
    }));
    await settle();
    const approve = await vi.waitFor(() => {
      const button = [...app.container.querySelectorAll("button[data-needs-quick]")].find(node => node.textContent === "Approve");
      expect(button).toBeDefined();
      return button!;
    });
    const backingUp = () => app.container.textContent?.includes("Backing up");
    expect(backingUp()).toBe(!pending);
    await act(async () => { approve.dispatchEvent(pointerEvent("pointerover", "mouse")); });
    status.mockResolvedValue(reading(pending));
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(backingUp()).toBe(!pending);
    await act(async () => { approve.dispatchEvent(pointerEvent("pointerout", "mouse", document.body)); });
    expect(backingUp()).toBe(pending);
  } finally { vi.unstubAllGlobals(); }
});

it("reports three routines for four runs, even when two attempts fail", async () => {
  const now = Date.now();
  fixture.state.routinesLoaded = true;
  fixture.state.routineRuns = ["a", "b", "c", "c"].map((routineId, i) => ({
    id: String(i), routineId, routineName: "Report", botId: "bot", target: "bot", runOn: "ember",
    scheduledFor: now, finishedAt: now, status: i < 2 ? "completed" : "failed", manual: false, createdAt: now,
  }));
  let app!: ReturnType<typeof mount>;
  await act(async () => {
    app = mount(h(TodayView, { needs: { count: 0, stale: false, top: [], rows: [] },
      health: { level: "ok", line: "" }, firstRun: false, chiefBotId: null, remote: false }));
  });
  expect(app.container.querySelector('[data-today="lead"]')?.textContent).toBe("3 routines ran, 1 did not finish.");
});
