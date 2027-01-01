// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// G9 gap check H5: two of the bar's tasks open the card that answers them, proved on the rendered card, not by id.
// "What have I spent" lands on the card that shows the month's amount in dollars; "use my Chrome" lands on the control
// that picks the owner's Chrome, not on the built-in browser's permission switch. The landing helper is the real one.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { searchSettingsIndex } from "./settings-search";
import { landingControl } from "./settings-landing";
import { setLocale, t } from "./i18n";
import { resetSettingsModeForTest, setSettingsMode } from "./settings-mode";
import { installDOMHarness } from "../testing/dom-harness";

const choose = vi.fn();
const warningRig = vi.hoisted(() => ({
  config: null as null | { spend: { monthlyLimitUsd?: number; keyFingerprint?: string; warnings: { enabled: boolean; thresholds: "standard" | "earlier" | "reached" } } },
  bots: [] as Partial<import("@/state/store").Bot>[],
  instances: [] as Partial<import("@/state/store").InstanceInfo>[],
  pause: null as null | import("../../shared/spend-pause").SpendPauseStatus,
  activeView: "chat" as import("@/state/store").AppState["activeView"],
  showSpend: true, request: vi.fn(), dispatch: vi.fn(),
}));

// The month reading is the meter's own hook (GET /api/spend); here it answers with a known amount.
vi.mock("@/components/today/MonthCard", async (original) => ({
  ...await original<typeof import("@/components/today/MonthCard")>(),
  useMonthReading: () => ({
    show: warningRig.showSpend, refresh: vi.fn(), pause: warningRig.pause,
    total: { state: "ok", spentUsd: 12.34, asOf: "2026-11-18T03:00:00Z", resetsAt: "2026-12-01T00:00:00Z" },
    state: { limitUsd: null, percent: null },
  }),
}));
vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), api: warningRig.request, useStore: () => ({ state: { activeView: warningRig.activeView, selectedId: warningRig.bots[0]?.id, config: warningRig.config, bots: warningRig.bots, groups: [], instances: warningRig.instances }, dispatch: warningRig.dispatch }) }));

import { SpendLimitCard } from "@/components/SpendLimitCard";
import { LimitNotices } from "@/components/LimitNotices";
import { ComposerSpendPause } from "@/components/SpendPauseCard";
import { BrowserChoiceView } from "@/components/BrowserChoice";
import { settingsPanelSource } from "../../server/testing/settings-panel-source.ts";

const CONTEXT = { desktop: true, cloud: false, bots: [{ id: "b-nova", name: "Nova" }] };
let root: Root, container: HTMLDivElement;
let restoreDOM: () => void;
beforeEach(async () => {
  restoreDOM = installDOMHarness();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  await setLocale("en");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount()); container.remove();
  warningRig.config = null;
  warningRig.bots = [];
  warningRig.instances = [];
  warningRig.showSpend = true;
  warningRig.pause = null;
  warningRig.activeView = "chat";
  warningRig.request.mockReset();
  warningRig.dispatch.mockReset();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetSettingsModeForTest();
  restoreDOM();
});

const warningPreferences = { enabled: true, thresholds: "standard" } as const;
const planModel = { instanceId: "plan", model: "plan-chat" };
const fluxModel = { instanceId: "flux", model: "flux-fast", connectionId: "legacy-flux" };
const asterOn = (threadId: string, folder?: string) => ({
  id: "bot-a", name: "Aster", modelSelection: fluxModel, threadId, engineRev: 4,
  tasks: [
    { threadId: "work-chat", title: "Work", createdAt: 1, modelSelection: fluxModel },
    { threadId: "private-chat", title: "Private", createdAt: 2, modelSelection: fluxModel, ...(folder ? { cwd: folder } : {}) },
  ],
}) as import("@/state/store").Bot;
const named = (key: "ux.l2c.warnings.usePlan" | "ux.l2c.warnings.choosePlan" | "ux.l2c.warnings.openChat") => [...container.querySelectorAll("button")]
  .filter(button => button.textContent?.trim() === t(key, { name: "Aster" }));

/** Aster's work chat stopped first and its private chat after it. `waiting` is what the server still lists. */
function mockStoppedChats(threads = ["work-chat", "private-chat"], waiting = () => threads) {
  warningRig.config = { spend: { monthlyLimitUsd: 100, warnings: warningPreferences } };
  warningRig.bots = [asterOn("work-chat")];
  warningRig.instances = [{
    instanceId: "plan", driverKind: "claudeAgent", displayName: "Claude", enabled: true,
    snapshot: { state: "available", billing: "subscription", authenticated: true } as import("@/state/store").InstanceInfo["snapshot"],
    models: { options: [{ id: planModel.model, label: "Plan model" }], default: planModel.model } as import("@/state/store").InstanceInfo["models"],
  }];
  warningRig.pause = { capability: "on", limitUsd: 100, figure: null, headsUpOnlyNotice: false, held: [{ credentialId: "account", holds: [{ kind: "limit" }] }] };
  const stop = { limitUsd: 100, resetsAt: Date.now() + 600_000 };
  let told = false;
  warningRig.request.mockImplementation(async (path: string) => {
    if (path === "/api/provider-connections?cached=1") return { connections: [] };
    if (path === "/api/plan-usage") return { accounts: [] };
    if (path.startsWith("/api/instances?billingFor=")) return { subscriptions: path.endsWith("=work-chat") ? ["plan"] : [] };
    const notices = told ? [] : threads.map(threadId => ({ ...stop, kind: "flux", spentUsd: 100, threshold: 100, stopped: true, willPause: true,
      chat: { botId: "bot-a", threadId, botName: "Aster", title: threadId === "work-chat" ? "Work" : "Private" } }));
    told = true;
    return { preferences: warningPreferences, computer: [], notices, stopped: { ...stop, chats: waiting() } };
  });
}
const settle = () => act(async () => { await vi.dynamicImportSettled(); await vi.advanceTimersByTimeAsync(500); });

it("changes only the stopped chat on screen, after a second chat of the same bot stopped", async () => {
  vi.useFakeTimers();
  mockStoppedChats();
  const inChat = (threadId: string) => { warningRig.bots = [asterOn(threadId, "/fixture/private")]; return <><LimitNotices /><ComposerSpendPause bot={asterOn(threadId, "/fixture/private")} model="flux-fast" onOpenUsage={() => {}} /></>; };
  await act(async () => root.render(inChat("private-chat")));
  await settle();
  expect.soft(container.querySelector("[data-limit-notice]")!.textContent).not.toContain(t("ux.l2c.warnings.usePlan", { name: "Aster" }));
  expect(named("ux.l2c.warnings.usePlan")).toHaveLength(1);
  await act(async () => named("ux.l2c.warnings.usePlan")[0]!.click());
  expect(container.querySelector("dialog")).not.toBeNull();
  // Back in the work chat, the choice opened for the private chat is gone.
  await act(async () => root.render(inChat("work-chat")));
  expect.soft(container.querySelector("dialog")).toBeNull();
  await act(async () => named("ux.l2c.warnings.usePlan")[0]!.click());
  await settle();
  const dialog = container.querySelector("dialog")!;
  expect.soft(dialog.textContent).toContain(t("ux.l2c.warnings.onlyChat", { chat: "Work", name: "Aster" }));
  const account = dialog.querySelector("select")!;
  expect.soft(account.value).toBe("");
  await act(async () => {
    account.value = "engine:plan";
    account.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => named("ux.l2c.warnings.choosePlan")[0]!.click());
  expect(warningRig.dispatch.mock.calls.map(([action]) => action)).toEqual([
    expect.objectContaining({ type: "setModel", botId: "bot-a", threadId: "work-chat", shownThreadId: "work-chat", ifEngineRev: 4, selection: planModel }),
  ]);
});

it("offers no plan where the bot's composer is shown without its chat", async () => {
  vi.useFakeTimers();
  mockStoppedChats();
  warningRig.activeView = "today";
  await act(async () => root.render(<ComposerSpendPause bot={asterOn("work-chat")} model="flux-fast" onOpenUsage={() => {}} />));
  await settle();
  expect.soft(container.querySelector("[data-spend-pause]")).not.toBeNull();
  expect(named("ux.l2c.warnings.usePlan")).toHaveLength(0);
});

it("offers a chat its Claude plan although another chat of the bot has a working folder", async () => {
  vi.useFakeTimers();
  mockStoppedChats();
  await act(async () => root.render(<ComposerSpendPause bot={asterOn("work-chat", "/fixture/private")} model="flux-fast" onOpenUsage={() => {}} />));
  expect(named("ux.l2c.warnings.usePlan")).toHaveLength(1);
  await act(async () => named("ux.l2c.warnings.usePlan")[0]!.click());
  await settle();
  expect(container.querySelector('dialog option[value="engine:plan"]')).not.toBeNull();
});

it("offers no plan that another bot on the same sign-in just used up", async () => {
  vi.useFakeTimers();
  mockStoppedChats();
  const answer = warningRig.request.getMockImplementation()!;
  const now = Date.now();
  const row = (id: string, bot: string, checkedAt: number, used: boolean) => ({ id, engine: "Claude", instanceId: "plan", bot, status: "current", checkedAt, freshUntil: now + 600_000, refreshing: false,
    windows: [{ scope: "account", usedPercent: used ? 100 : 40, limitReached: used, resetsAt: now + 3_600_000, windowSeconds: 18_000 }] });
  warningRig.request.mockImplementation(async (path: string) => path === "/api/plan-usage"
    ? { accounts: [row("a", "Aster", now - 60_000, false), row("b", "Birch", now, true)], serverNow: now } : answer(path));
  await act(async () => root.render(<ComposerSpendPause bot={asterOn("work-chat")} model="flux-fast" onOpenUsage={() => {}} />));
  await act(async () => named("ux.l2c.warnings.usePlan")[0]!.click());
  await settle();
  expect.soft(container.querySelector("dialog")!.textContent).toContain(t("ux.l2c.warnings.noPlan"));
  expect(container.querySelector('dialog option[value="engine:plan"]')).toBeNull();
});

it("takes the old Flux account's note off the screen when another account is connected", async () => {
  vi.useFakeTimers();
  const note = (spentUsd: number) => ({ kind: "flux", threshold: 80, spentUsd, limitUsd: 100, resetsAt: Date.now() + 600_000, stopped: false, willPause: true });
  const batch = (fluxAccount: string, notices: unknown[]) => ({ preferences: warningPreferences, fluxAccount, stopped: null, computer: [], notices });
  const connected = (keyFingerprint: string) => { warningRig.config = { spend: { monthlyLimitUsd: 100, keyFingerprint, warnings: warningPreferences } }; return <LimitNotices />; };
  const shown = () => container.querySelector("[data-limit-notice]")?.textContent ?? "";
  warningRig.request.mockResolvedValueOnce(batch("first", [note(85)])).mockResolvedValue(batch("first", []));
  await act(async () => root.render(connected("key-1")));
  await settle();
  expect(shown()).toContain("$85.00");
  // The same account's key saved again keeps its note.
  await act(async () => root.render(connected("key-2")));
  await settle();
  expect.soft(shown()).toContain("$85.00");
  let answer = (_batch: unknown) => {};
  warningRig.request.mockReset().mockReturnValueOnce(new Promise(resolve => { answer = resolve; })).mockResolvedValue(batch("second", []));
  await act(async () => root.render(connected("key-3")));
  await settle();
  // Not even while the new account's first answer is on its way.
  expect.soft(shown()).toBe("");
  await act(async () => answer(batch("second", [])));
  expect.soft(shown(), "the new account has nothing to say").toBe("");
  warningRig.request.mockResolvedValueOnce(batch("second", [note(81)]));
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect.soft(shown()).toContain("$81.00");
  expect(shown()).not.toContain("$85.00");
});

it("lists each stopped chat and opens the one the person picks", async () => {
  vi.useFakeTimers();
  mockStoppedChats();
  warningRig.activeView = "today";
  await act(async () => root.render(<LimitNotices />));
  await settle();
  expect(container.querySelector("[data-limit-notice] details")).not.toBeNull();
  const list = container.querySelector("[data-limit-notice] details")!;
  expect.soft(list.querySelector("summary")?.textContent).toBe(t("ux.l2c.warnings.chatsStopped", { count: 2 }));
  expect.soft([...list.querySelectorAll("button")].map(button => button.textContent)).toEqual(["Work · Aster", "Private · Aster"]);
  await act(async () => list.querySelectorAll("button")[1]!.click());
  expect.soft(warningRig.dispatch).toHaveBeenLastCalledWith({ type: "switchTask", botId: "bot-a", threadId: "private-chat" });
  expect.soft(container.querySelector("[data-limit-notice]")?.textContent).toContain(t("ux.l2c.warnings.chatStopped", { chat: "Work", name: "Aster" }));
  await act(async () => named("ux.l2c.warnings.openChat")[0]!.click());
  expect.soft(warningRig.dispatch).toHaveBeenLastCalledWith({ type: "switchTask", botId: "bot-a", threadId: "work-chat" });
  expect(container.querySelector("[data-limit-notice]")).toBeNull();
});

it("drops the notice of a chat that no longer waits and offers no plan in it", async () => {
  vi.useFakeTimers();
  let waiting = ["work-chat"];
  mockStoppedChats(waiting, () => waiting);
  warningRig.activeView = "today";
  await act(async () => root.render(<LimitNotices />));
  await settle();
  expect.soft(named("ux.l2c.warnings.openChat")).toHaveLength(1);
  expect.soft(named("ux.l2c.warnings.usePlan")).toHaveLength(0);
  waiting = [];
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(container.querySelector("[data-limit-notice]")).toBeNull();
});

it("notifies the computer from the background at once and shows one corner note in the window that gets focus", async () => {
  vi.useFakeTimers();
  const notify = vi.fn();
  vi.stubGlobal("Notification", class {
    static permission = "granted";
    constructor() { notify(); }
  });
  vi.mocked(document.hasFocus).mockReturnValue(false);
  warningRig.config = { spend: { monthlyLimitUsd: 100, warnings: warningPreferences } };
  const early = { kind: "flux", threshold: 80, spentUsd: 80, limitUsd: 100, resetsAt: Date.now() + 600_000, stopped: false, willPause: true };
  // One server for both windows: the notification goes out once, the note waits for a window in front.
  let sent = false, shown = false;
  warningRig.request.mockImplementation(async (_path: string, init: { body: string }) => {
    const { focused } = JSON.parse(init.body);
    const computer = sent ? [] : [early], notices = focused && !shown ? [early] : [];
    sent = true;
    if (focused) shown = true;
    return { preferences: warningPreferences, stopped: null, computer, notices };
  });
  await act(async () => root.render(<LimitNotices />));
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect.soft(notify).toHaveBeenCalledTimes(1);
  expect.soft(container.querySelector("[data-limit-notice]")).toBeNull();
  const focusedWindow = document.createElement("div");
  document.body.append(focusedWindow);
  const focusedRoot = createRoot(focusedWindow);
  try {
    vi.mocked(document.hasFocus).mockReturnValue(true);
    await act(async () => focusedRoot.render(<LimitNotices />));
    await settle();
    expect.soft(focusedWindow.querySelector("[data-limit-notice]")).not.toBeNull();
    expect.soft(container.querySelector("[data-limit-notice]")).toBeNull();
    expect(notify).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => focusedRoot.unmount());
    focusedWindow.remove();
  }
});

describe("H5: the named tasks open the answer", () => {
  it("'what have I spent' opens the card that shows this month's amount in dollars", async () => {
    const hit = searchSettingsIndex("what have I spent", CONTEXT).hits[0]!;
    expect(hit.entry.id).toBe("usage.spend-limit");
    // The card the hit lands on, mounted the way the Usage page mounts it (anchor = the hit's anchor).
    await act(async () => { root.render(<section id={hit.entry.anchor}><SpendLimitCard /></section>); });
    const card = container.querySelector(`#${hit.entry.anchor}`)!;
    expect(card.querySelector('[data-testid="spend-month"]')?.textContent).toMatch(/\$12\.34/);
  });

  it("'use my Chrome' lands on the Browser choice row that holds Your Chrome, not on the built-in browser switch", async () => {
    const hit = searchSettingsIndex("use my chrome", CONTEXT).hits[0]!;
    expect(hit.entry.id).toBe("bot.access.browser-choice");
    expect(hit.entry.anchor).toBe("bot-setting-browser-choice");
    // The bot page renders this row id around the Browser choice (SettingsPanel.tsx), apart from #bot-setting-browser.
    const panel = settingsPanelSource(); // vitest runs at the repo root
    expect(panel).toMatch(/<div id="bot-setting-browser-choice" data-setting="bot.access.browser-choice"><BrowserChoice /);
    await act(async () => { root.render(<div id={hit.entry.anchor}><BrowserChoiceView name="Nova" mode="builtin" choose={choose} /></div>); });
    const landed = landingControl(container.querySelector<HTMLElement>(`#${hit.entry.anchor}`)!, document) as HTMLElement;
    const chrome = [...landed.querySelectorAll("button")].find((button) => button.textContent === t("browser.BrowserChoice.2"))!;
    expect(chrome).toBeTruthy();
    await act(async () => { chrome.click(); });
    expect(choose).toHaveBeenCalledWith({ mode: "your-chrome" });
  });
});

it("lets a plan-only owner switch warnings off from Usage and shows threshold choices only in Advanced", async () => {
  warningRig.config = { spend: { warnings: { enabled: true, thresholds: "standard" } } };
  warningRig.showSpend = false;
  warningRig.request.mockResolvedValue({ enabled: false, thresholds: "standard" });
  setSettingsMode("simple");
  await act(async () => root.render(<SpendLimitCard />));
  const toggle = container.querySelector<HTMLButtonElement>('[role="switch"]');
  expect(toggle?.getAttribute("aria-checked")).toBe("true");
  expect(container.querySelector("select")).toBeNull();
  await act(async () => setSettingsMode("advanced"));
  expect(container.querySelector("select")?.value).toBe("standard");
  await act(async () => toggle?.click());
  expect(warningRig.request).toHaveBeenCalledWith("/api/spend/warnings", {
    method: "PUT", body: JSON.stringify({ enabled: false }),
  });
  expect(toggle?.getAttribute("aria-checked")).toBe("false");
  expect(container.querySelector("select")).toBeNull();
});

it.each([80, 95, 100])("shows the Flux note at %s percent and sends one computer notification", async (threshold) => {
  vi.useFakeTimers();
  const notify = vi.fn();
  vi.stubGlobal("Notification", class {
    static permission = "granted";
    constructor() { notify(); }
  });
  const warnings = { enabled: true, thresholds: "standard" } as const;
  warningRig.config = { spend: { monthlyLimitUsd: 100, warnings } };
  const notice = { kind: "flux", limitUsd: 100, spentUsd: threshold, threshold, resetsAt: Date.now() + 60_000, stopped: false, willPause: false };
  warningRig.request.mockResolvedValue({ preferences: warnings, stopped: null, notices: [notice], computer: [notice] });
  await act(async () => root.render(<LimitNotices />));
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(container.querySelector("[data-limit-notice]")).not.toBeNull();
  expect(notify).toHaveBeenCalledTimes(1);
});
