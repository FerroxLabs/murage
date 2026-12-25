// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, installDOMHarness, mount, settle } from '../../testing/dom-harness';
import type { NeedsSummaryRow } from '../shell/shell-contract';
import { initialState } from '../../state/store';

const fixture = vi.hoisted(() => ({ state: {} as Record<string, unknown>, api: vi.fn(async (_route?: string) => ({})), openChat: vi.fn() }));
vi.mock('../../state/store', async original => ({ ...await original<typeof import('../../state/store')>(), useStore: () => ({ state: fixture.state, dispatch: vi.fn() }), api: fixture.api }));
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

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => { fixture.state = { ...initialState, connected: true, bots: [], templates: [] }; fixture.api.mockReset().mockResolvedValue({ bots: [], templates: [] }); fixture.openChat.mockClear(); });
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); });

const rows: NeedsSummaryRow[] = ["first", "next", "third", "fourth"].map(id => ({
  id, line: id, meta: "", segment: "approval", open: vi.fn(),
  request: { threadId: "thread", messageId: id, version: "1" },
}));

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
    if (input === "pointer") approve.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    if (input === "touch") approve.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    if (input === "keyboard") {
      approve.focus();
      approve.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    }
    approve.click();
  });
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
  app.rerender(page(rows.slice(1)));
  expect(shown().map(row => row.dataset.todayRow)).toEqual(["first", "next", "third"]);
  await act(async () => {
    if (input === "pointer") held.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }));
    else document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  });
  expect(shown().map(row => row.dataset.todayRow)).toEqual(["next", "third", "fourth"]);
});
