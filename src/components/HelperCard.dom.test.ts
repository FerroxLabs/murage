// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { initialState } from "../state/store";
import { chooseSidebarDensity } from "../lib/sidebar-preferences";
import { startCall, endCall } from "../lib/call";
import { Sidebar } from "./Sidebar";
import { TipsRow } from "./settings/rows/GeneralRows";
import { undoHost } from "../lib/undo";
import { localDay } from "../lib/helpers-record";
import { AnnouncementBanner } from "./Announcements";
import { OfflineBand } from "./shell/OfflineBand";

const fixture = vi.hoisted(() => ({ state: {} as Record<string, unknown>, dispatch: vi.fn(), update: "idle" }));
vi.mock("../lib/updater", () => ({ useUpdaterState: () => ({ status: fixture.update, version: "2" }) }));
vi.mock("../lib/use-surface", async original => ({ ...await original<typeof import("../lib/use-surface")>(), useDesktopSurface: () => true }));
vi.mock("../state/store", async original => ({
  ...await original<typeof import("../state/store")>(),
  useStore: () => fixture, useStoreActions: () => fixture,
  useStoreSelector: (select: (state: Record<string, unknown>) => unknown) => select(fixture.state),
  api: async () => ({ bots: [], groups: [], playbooks: [], routines: [], skills: [], templates: [] }),
}));

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
const bot = { id: "one", name: "One", tasks: [], threadId: "chat" };
const sidebar = (count = 0) => {
  const props = { open: true, onClose: vi.fn(), needs: { count, stale: false }, setupReady: true };
  return h(Sidebar, props);
};
const tip = () => document.querySelector<HTMLElement>("article[data-tip-id]");
async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); await vi.dynamicImportSettled(); });
}
beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2026, 5, 12, 12) });
  vi.stubGlobal("innerWidth", 1440);
  vi.stubGlobal("innerHeight", 900);
  fixture.state = { ...initialState, activeView: "chat", selectedId: bot.id, connected: true, rosterPending: false, bots: [bot] };
  fixture.update = "idle";
  fixture.dispatch.mockClear();
  chooseSidebarDensity("compact");
});
afterEach(async () => {
  cleanup();
  undoHost.onPageHide();
  endCall();
  await settle();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("waits thirty minutes after the last approval is answered", async () => {
  const app = mount(sidebar(1));
  await advance(600_000);
  expect(tip()).toBeNull();
  app.rerender(sidebar());
  await advance(30 * 60_000 - 1);
  expect(tip()).toBeNull();
  await advance(1);
  expect(tip()?.dataset.tipId).toBe("fw-routine");
});

it("offers the next tip in a browser with a desktop layout but no backup bridge", async () => {
  vi.stubGlobal("muragebox", {});
  localStorage.setItem("murage.tips", JSON.stringify({ firstDay: localDay(Date.now()), shown: [], closed: ["fw-today", "fw-routine", "fw-phone"], pressed: [], level: "on" }));
  mount(sidebar());
  await advance(600_000);
  expect(tip()?.dataset.tipId).toBe("fw-needs");
});

it("keeps the first ten minutes clear and shows one tip above the doors", async () => {
  mount(sidebar());
  await advance(599_999);
  expect(tip()).toBeNull();
  await advance(1);
  expect(tip()?.textContent ?? "").toContain("Schedule a recurring job");
  expect(document.querySelectorAll("article[data-tip-id]")).toHaveLength(1);
});

it.each(["approval", "call", "open chat", "error", "offline", "update", "announcement", "pictures only", "narrow", "short"])(
  "yields the visible sidebar slot to %s", async reason => {
    const app = mount(sidebar());
    await advance(600_000);
    expect(tip()).not.toBeNull();
    switch (reason) {
      case "approval": app.rerender(sidebar(1)); break;
      case "call": act(() => startCall(bot.id)); break;
      case "open chat": fixture.state.bots = [{ ...bot, busy: true }]; app.rerender(sidebar()); break;
      case "error": fixture.state.error = "Unable to load"; app.rerender(sidebar()); break;
      case "offline": mount(h(OfflineBand, { desktop: true, connectivity: "offline" })); break;
      case "update":
        vi.stubGlobal("muragebox", { updater: {} });
        fixture.update = "downloaded";
        app.rerender(sidebar());
        expect(document.querySelector('[data-testid="update-button"]')).not.toBeNull();
        break;
      case "announcement": mount(h(AnnouncementBanner, {
        item: { id: "news", kind: "info", layout: "hero", accent: "orange", title: "News", body: "Welcome" },
        imageUrl: null, onAct: vi.fn(), onDismiss: vi.fn(),
      })); break;
      case "pictures only": act(() => chooseSidebarDensity("icons")); break;
      default:
        vi.stubGlobal(reason === "narrow" ? "innerWidth" : "innerHeight", reason === "narrow" ? 899 : 759);
        act(() => { window.dispatchEvent(new Event("resize")); });
    }
    await settle();
    expect(tip()).toBeNull();
  },
);

it("Undo restores this card for eight seconds and a close survives remount", async () => {
  const app = mount(sidebar());
  await advance(600_000);
  const close = () => act(() => tip()!.querySelector("button")!.click());
  close();
  await advance(7_999);
  const undo = () => document.querySelector<HTMLButtonElement>("[data-tip-space] [role=status] button");
  expect(undo()?.textContent).toBe("Undo");
  act(() => undo()!.click());
  expect(tip()?.dataset.tipId).toBe("fw-routine");
  close();
  await advance(8_000);
  expect(undo()).toBeNull();
  app.unmount();
  vi.setSystemTime(new Date(2026, 5, 16, 12));
  mount(sidebar());
  await advance(600_000);
  expect(tip()).not.toBeNull();
  expect(tip()?.dataset.tipId).not.toBe("fw-routine");
});

it("Off immediately clears the slot, leaves updates and survives restart", async () => {
  const app = mount(sidebar());
  await advance(600_000);
  expect(tip()).not.toBeNull();
  const settings = mount(h(TipsRow));
  const toggle = settings.container.querySelector<HTMLButtonElement>("[role=switch]")!;
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  act(() => toggle.click());
  expect(tip()).toBeNull();
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  vi.stubGlobal("muragebox", { updater: {} });
  fixture.update = "available";
  app.rerender(sidebar());
  expect(document.querySelector('[data-testid="update-button"]')).not.toBeNull();
  app.unmount();
  fixture.update = "idle";
  vi.setSystemTime(new Date(2026, 5, 16, 12));
  mount(sidebar());
  await advance(600_000);
  expect(tip()).toBeNull();
  act(() => toggle.click());
  expect(tip()?.dataset.tipId).toBe("fw-routine");
});

it("reset reopens only closed tips, leaving a pressed tip retired", async () => {
  const app = mount(sidebar());
  await advance(600_000);
  act(() => tip()!.querySelectorAll("button")[1]!.click());
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "showRoutines" });
  expect(tip()).toBeNull();
  app.unmount();
  vi.setSystemTime(new Date(2026, 5, 13, 12));
  const second = mount(sidebar());
  await advance(600_000);
  expect(tip()?.dataset.tipId).toBe("fw-today");
  act(() => tip()!.querySelector("button")!.click());
  await advance(8_000);
  const settings = mount(h(TipsRow));
  const reset = settings.container.querySelector<HTMLButtonElement>("button:not([role=switch])")!;
  expect(reset.disabled).toBe(false);
  act(() => reset.click());
  expect(reset.disabled).toBe(true);
  expect(tip()).toBeNull();
  second.unmount();
  vi.setSystemTime(new Date(2026, 5, 17, 12));
  mount(sidebar());
  await advance(600_000);
  expect(tip()?.dataset.tipId).toBe("fw-today");
});

it("waits thirty minutes after a call ends", async () => {
  startCall(bot.id);
  mount(sidebar());
  await advance(600_000);
  expect(tip()).toBeNull();
  act(() => { endCall(); });
  await advance(1_799_999);
  expect(tip()).toBeNull();
  await advance(1);
  expect(tip()).not.toBeNull();
});

it("uses the current room, the roster without archived bots and all routines including paused ones", async () => {
  fixture.state.routines = [{ id: "paused", paused: true }];
  fixture.state.bots = [bot, { ...bot, id: "two" }, { ...bot, id: "three", hidden: true }];
  fixture.state.selectedId = "room";
  fixture.state.groups = [{ id: "room", name: "Team", memberIds: [bot.id], working: true }];
  localStorage.setItem("murage.tips", JSON.stringify({ firstDay: localDay(Date.now()), shown: [], closed: ["fw-today", "fw-needs", "fw-backup"], pressed: [], level: "on" }));
  const app = mount(sidebar());
  await advance(600_000);
  expect(tip()).toBeNull();
  fixture.state.groups = [{ id: "room", name: "Team", memberIds: [bot.id], working: false }];
  app.rerender(sidebar());
  expect(tip()?.dataset.tipId).toBe("fw-hire");
});

it("offers Undo for a press after navigating and writes only the local tip record", async () => {
  const app = mount(sidebar());
  await advance(600_000);
  const stores = vi.spyOn(Storage.prototype, "setItem");
  const fetch = vi.spyOn(globalThis, "fetch");
  act(() => tip()!.querySelectorAll("button")[1]!.click());
  expect(undoHost.view()?.message).toContain("Done.");
  expect(stores.mock.calls).toEqual([["murage.tips", JSON.stringify({
    level: "on", firstDay: localDay(Date.now()), shown: [{ id: "fw-routine", day: localDay(Date.now()) }], closed: [], pressed: ["fw-routine"],
  })]]);
  expect(fetch).not.toHaveBeenCalled();
  act(() => { undoHost.undo(); });
  app.unmount();
  vi.setSystemTime(new Date(2026, 5, 16, 12));
  mount(sidebar());
  await advance(600_000);
  expect(tip()?.dataset.tipId).toBe("fw-routine");
});

it("stays quiet with unreadable history or an unavailable store", async () => {
  localStorage.setItem("murage.tips", "{");
  const app = mount(sidebar());
  await advance(600_000);
  expect(tip()).toBeNull();
  app.unmount();
  localStorage.clear();
  const write = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
    if (key === "murage.tips") throw new Error("storage full");
    write.call(this, key, value);
  });
  mount(sidebar());
  await advance(600_000);
  expect(tip()).toBeNull();
});
