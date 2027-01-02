// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-or-later
// Reader/renderer owner: salv-spend. Spend status producer owner: salv-spend.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SpendPauseStatus } from "../../shared/spend-pause";
const f = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn(), spend: { monthlyLimitUsd: 100, headsUpLeft: null, keyFingerprint: "key" as string | null, pauseFingerprint: "inventory" } }));
vi.mock("@/state/store", () => ({ api: f.api, useStore: () => ({ state: { config: { flux: { configured: true }, spend: f.spend } }, dispatch: f.dispatch }) }));
import { resetMeterGatesForTest, useMonthReading, useMonthNeedsRow, useMonthTag } from "../components/today/MonthCard";
let root: Root, host: HTMLDivElement, pause: SpendPauseStatus;
let reading: ReturnType<typeof useMonthReading>, needs: ReturnType<typeof useMonthNeedsRow>, tag: ReturnType<typeof useMonthTag>;
function Probe() {
  reading = useMonthReading(); needs = useMonthNeedsRow(() => {}); tag = useMonthTag();
  return createElement("div", null, JSON.stringify({ total: reading.total, needs, tag }));
}
const mount = async () => { await act(async () => root.render(createElement(Probe))); };
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetMeterGatesForTest(); f.api.mockReset(); f.spend.keyFingerprint = "key";
  pause = { capability: "on", limitUsd: 100, figure: { month: "2026-11", asOf: "2026-11-14T00:00:00Z", spentUsd: 100 }, headsUpOnlyNotice: false, held: [] };
  f.api.mockImplementation(async () => ({ fingerprint: f.spend.keyFingerprint, pauseFingerprint: "inventory", total: { state: "ok", spentUsd: 100, asOf: "2026-11-14T00:00:00Z", resetsAt: "2026-12-01T00:00:00Z" }, pause }));
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); resetMeterGatesForTest(); });
it("Today labels an active account-wide figure as account spend", async () => {
  await mount(); expect(tag?.text).toBe("Account spend through Flux Router: $100 of $100 · 100%");
});
it("a saved Flux connection without a legacy key still shows its account figure", async () => {
  f.spend.keyFingerprint = null; await mount();
  expect(reading.total).toMatchObject({ state: "ok", spentUsd: 100 });
  expect(tag?.text).toContain("Account spend");
});
it("Needs you scopes an email-only hold instead of claiming all Flux work waits", async () => {
  pause.held = [{ credentialId: "bot:fixture", botName: "Sam", emailOnly: true, holds: [{ kind: "flux", limit: "bot_monthly_spend" }] }];
  await mount(); expect(needs?.line).toBe("Only Sam's email waits.");
});
it("an accepted owner action refreshes every mounted reader", async () => {
  pause.held = [{ credentialId: "account", holds: [{ kind: "limit" }] }];
  await mount(); const before = f.api.mock.calls.length;
  expect(before).toBe(3); expect(reading.pause?.held).toHaveLength(1);
  pause = { ...pause, held: [] };
  await act(async () => reading.refresh());
  expect(f.api.mock.calls.length).toBe(before + 3);
  expect(reading.pause?.held).toEqual([]);
});

it("A14 a matched total over $50 gives one local notice per calendar month and never holds work", async () => {
  const { ComposerSpendPause } = await import("../components/SpendPauseCard");
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-15T00:00:00Z"));
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  let onScreen = true;
  let intersect: (shown: boolean) => void;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private callback: IntersectionObserverCallback) {}
    observe(target: Element) {
      intersect = shown => this.callback([{ target, isIntersecting: shown } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      intersect(onScreen);
    }
    disconnect() {}
  });
  const render = async (id: string) => {
    await act(async () => root.render(createElement(ComposerSpendPause, { key: id, model: "flux-chat", onOpenUsage: vi.fn() })));
  };
  const saved = f.spend;
  f.spend = { ...saved, monthlyLimitUsd: null, monthlyNoticeUsd: 50 } as unknown as typeof saved;
  let month = "11", spentUsd = 50;
  pause = { ...pause, limitUsd: null, figure: null };
  f.api.mockImplementation(async () => ({ fingerprint: "key", pauseFingerprint: "inventory", total: {
    state: "ok", spentUsd, asOf: `${month === "01" ? 2027 : 2026}-${month}-14T00:00:00Z`, resetsAt: month === "01" ? "2027-02-01T00:00:00Z" : month === "11" ? "2026-12-01T00:00:00Z" : "2027-01-01T00:00:00Z",
  }, pause }));
  localStorage.clear();
  try {
    await render("at");
    expect(host.textContent).toBe("");
    spentUsd = 50.01;
    await render("over");
    expect(host.querySelector('[role="status"]')?.textContent ?? "").toContain("Flux spending passed $50 this month");
    expect(host.querySelector("[data-spend-pause]")).toBeNull();
    await render("again");
    expect(host.textContent).toBe("");
    vi.setSystemTime(new Date("2026-12-15T00:00:00Z"));
    month = "12";
    await render("next");
    expect(host.textContent).toContain("Flux spending passed $50 this month");
    expect(f.api.mock.calls).toEqual(Array(4).fill(["/api/spend"]));
    month = "01";
    vi.setSystemTime(new Date("2027-01-15T00:00:00Z"));
    f.spend = { ...saved, monthlyNoticeUsd: 50 } as typeof saved;
    localStorage.clear();
    await render("saved");
    expect(host.textContent).toBe("");
    f.spend = { ...saved, monthlyLimitUsd: null, monthlyNoticeUsd: 50 } as unknown as typeof saved;
    onScreen = false;
    await render("offscreen");
    expect.soft(host.textContent).toBe("");
    expect.soft(localStorage.getItem("murage.fluxNoticeMonth")).toBeNull();
    focus.mockReturnValue(false);
    await act(async () => intersect?.(true));
    expect.soft(host.textContent).toBe("");
    focus.mockReturnValue(true);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(host.textContent).toContain("Flux spending passed $50 this month");
    vi.setSystemTime(new Date("2027-01-31T23:59:59Z"));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(host.textContent).toBe("");
  } finally { f.spend = saved; localStorage.clear(); focus.mockRestore(); vi.unstubAllGlobals(); vi.useRealTimers(); }
});

it.each(["shared", "expired", "background", "offscreen", "behind Cloud"] as const)("monthly notice stays unread when %s", async kind => {
  const { ComposerSpendPause } = await import("../components/SpendPauseCard");
  const saved = f.spend;
  vi.useFakeTimers();
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(kind !== "background");
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private callback: IntersectionObserverCallback) {}
    observe(target: Element) { this.callback([{ target, isIntersecting: kind !== "offscreen" } as IntersectionObserverEntry], this as unknown as IntersectionObserver); }
    disconnect() {}
  });
  const bot = { threadId: "chat", tasks: [{ threadId: "chat", ...(kind === "shared" ? { sharedWork: { teamId: "team", teamName: "Team", createdAt: 1 } } : {}) }] };
  f.spend = { ...saved, monthlyLimitUsd: null, monthlyNoticeUsd: 50 } as unknown as typeof saved;
  const month = String(4 + ["shared", "expired", "background", "offscreen", "behind Cloud"].indexOf(kind)).padStart(2, "0");
  vi.setSystemTime(new Date(`2028-${month}-15T00:00:00Z`));
  f.api.mockImplementation(async () => ({ fingerprint: "key", pauseFingerprint: "inventory", total: {
    state: "ok", spentUsd: 80, asOf: `2028-${month}-01T00:00:00Z`, resetsAt: `2028-${month}-${kind === "expired" ? "15" : "30"}T00:00:00Z`,
  }, pause: { ...pause, limitUsd: null, figure: null } }));
  localStorage.clear();
  try {
    const props = { bot, model: "flux-chat", onOpenUsage: vi.fn() };
    const { AppUnderCloud } = await import("../components/cloud/WorkspaceSwitch");
    const children = createElement(ComposerSpendPause, props);
    const render = (covered: boolean) => act(async () => root.render(createElement(AppUnderCloud, { covered, children })));
    await render(kind === "behind Cloud");
    expect(host.textContent).toBe("");
    expect(localStorage.getItem("murage.fluxNoticeMonth")).toBeNull();
    if (kind === "behind Cloud") {
      await render(false);
      expect(host.textContent).toContain("Flux spending passed $50 this month");
      expect(localStorage.getItem("murage.fluxNoticeMonth")).toBe("2028-08");
    }
  } finally { f.spend = saved; localStorage.clear(); focus.mockRestore(); vi.unstubAllGlobals(); vi.useRealTimers(); }
});
