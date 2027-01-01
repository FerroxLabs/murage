// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import "@/lib/settings-copy";
import { act, createElement } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "@/testing/dom-harness";
import { usageMonthKey } from "../../../shared/usage-month";
import type { PlanUsageReport, PlanUsageRow } from "@/lib/plan-usage-view";
import UsagePage from "./pages/UsagePage";
import WhoPaysPage from "./pages/WhoPaysPage";

const fixture = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn(), state: {} as Record<string, unknown> }));
vi.mock("@/state/store", async (load) => ({
  ...await load<typeof import("@/state/store")>(),
  api: (...args: unknown[]) => fixture.api(...args),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }),
  useStoreIfAny: () => ({ state: fixture.state }),
}));

const now = new Date(2026, 10, 8, 12).getTime();
const since = new Date(2026, 10, 5, 15).getTime();
const reset = now + 3_600_000;
const day = (n: number) => new Date(2026, 10, n, 9).getTime();
const run = (id: string, n: number) => ({ id, status: "completed", scheduledFor: day(n), startedAt: day(n), finishedAt: day(n) + 60_000 });
const engine = (id: string, name: string, billing?: string) => ({
  instanceId: id, driverKind: id, displayName: name, enabled: true,
  snapshot: { state: "available", authenticated: true, billing },
  models: { default: "m", options: [{ id: "m", label: "M" }] },
});
const bot = (name: string, replies: number, instanceId: string, extras: object = {}) => ({
  id: name, name, modelSelection: { instanceId, model: "m", ...extras }, tasks: [],
  usageMonths: { [usageMonthKey(now)]: { replies, input: replies * 10, output: 5, since } },
});
const connection = (id: string, preset: string, label: string) => ({
  id, preset, label, enabled: true, configured: true, state: "catalog-ready",
  catalog: { connectionId: id, models: [], assurance: "catalog-only" },
});
const row = (engine: string, instanceId: string, usedPercent: number | null, full = false): PlanUsageRow => ({
  id: instanceId, instanceId, engine, bot: null, status: "current", checkedAt: now, freshUntil: reset,
  refreshing: false, windows: [{ label: "session", usedPercent, resetsAt: reset, windowSeconds: 18_000, limitReached: full }],
});
const notice = (page: HTMLElement) => page.querySelector("#plan-usage-heading .lk-notice")?.textContent ?? "";
const report = (accounts: PlanUsageRow[]): PlanUsageReport => ({ accounts, serverNow: now, omitted: 0, nextCursor: null, cloud: false });
const asOf = new Date(now - 60_000).toISOString();
let plans: PlanUsageReport;
let spend: object;

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  fixture.state = {
    bots: [bot("Fern", 12, "claudeAgent"), bot("Reed", 4, "fuigoAgent", { connectionId: "work" }), bot("Moss", 8, "fuigoAgent", { model: "flux/weekday" })],
    instances: [engine("claudeAgent", "Claude", "subscription"), engine("fuigoAgent", "Local helper")],
    routineRuns: [run("a", 3), run("b", 7), run("c", 7), run("d", 8)],
    config: { flux: { configured: true }, spend: { keyFingerprint: "fixture", monthlyLimitUsd: 30 } },
  };
  plans = report([row("Claude", "claudeAgent", 100, true)]);
  spend = { fingerprint: "fixture", total: { state: "ok", spentUsd: 30, asOf, resetsAt: "2026-12-01T00:00:00.000Z" } };
  fixture.api.mockImplementation(async (path: string) => {
    if (path === "/api/plan-usage" || path === "/api/plan-usage/refresh") return plans;
    if (path === "/api/spend") return spend;
    if (path === "/api/provider-connections") return { connections: [connection("work", "openai", "Work key"), connection("grok", "supergrok", "Grok")] };
    if (path === "/api/flux-connection") return { configured: true, conflict: false, choices: [] };
    if (path === "/api/local-models") return { servers: [] };
    return {};
  });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.restoreAllMocks(); });

async function open(mode: "simple" | "advanced" = "simple") {
  const view = mount(createElement(UsagePage, { page: "usage", mode, desktop: true, cloud: false, anchor: null }));
  await act(async () => {});
  return view.container;
}
const button = (root: HTMLElement, label: string) => [...root.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
const read = (root: HTMLElement, id: string) => root.querySelector(`#${id}`)?.textContent ?? "";

describe("Usage and cost", () => {
  it("keeps the affected-bot action in the same warning as the reached plan", async () => {
    const page = await open();
    const action = button(page, "Use another account");
    expect(action).toBeDefined();
    const warning = action?.closest(".lk-notice")?.querySelector('[role="status"]')?.textContent ?? "";
    expect(warning).toContain("At the limit: Claude");
    expect(warning).toContain("Flux Router");
  });
  it("finds every reached limit and names the plan with no reading", async () => {
    const page = await open();
    const text = read(page, "plan-usage-heading");
    expect(text).toMatch(/At the limit: Claude[^.]*Flux Router/i);
    expect(text).toMatch(/Grok.*Plan usage not available for this account yet/);
    expect(text).toContain("Resets in");
    expect(page.querySelectorAll('#plan-usage-heading [role="progressbar"]')).toHaveLength(2);
  });

  it("shows a close Flux limit and moves keyboard focus to the existing editor", async () => {
    plans = report([row("Claude", "claudeAgent", 64)]);
    spend = { ...spend, total: { state: "ok", spentUsd: 26, asOf, resetsAt: "2026-12-01T00:00:00.000Z" } };
    const page = await open();
    expect(read(page, "plan-usage-heading")).toMatch(/Near the limit: Flux Router/i);
    const edit = button(page, "Edit limit");
    expect(edit).toBeDefined();
    await act(async () => { edit!.click(); });
    expect(document.activeElement?.id).toBe("monthly-limit");
  });

  it("keeps stale and absent plan readings out of the close-limit claim", async () => {
    plans = report([{ ...row("Claude", "claudeAgent", 99), status: "stale" }, row("Grok", "grok", null)]);
    spend = { fingerprint: "fixture", total: { state: "pending" } };
    const page = await open();
    const text = read(page, "plan-usage-heading");
    expect(text).toMatch(/No current limit readings/i);
    expect(text).toContain("Last reported: 99% used");
    expect(text).not.toContain("0% used");
  });

  it("keeps the available Flux limit and missing plan rows when the plan service fails", async () => {
    const readFixture = fixture.api.getMockImplementation()!;
    fixture.api.mockImplementation((path: string) => path === "/api/plan-usage"
      ? Promise.reject(new Error("Fixture plan read failed")) : readFixture(path));
    const page = await open();
    const text = read(page, "plan-usage-heading");
    expect(text).toContain("At the limit: Flux Router");
    expect(text).toMatch(/Grok.*Plan usage not available for this account yet/);
    expect(text).not.toContain("100% used");
  });

  it("removes account readings when Refresh loses access and keeps the Flux editor available", async () => {
    const page = await open();
    expect(read(page, "plan-usage-heading")).toContain("100% used");
    fixture.api.mockImplementationOnce(async () => { throw Object.assign(new Error("Unavailable"), { status: 403 }); });
    await act(async () => { button(page, "Refresh")!.click(); });
    expect(read(page, "plan-usage-heading")).not.toContain("100% used");
    expect(read(page, "plan-usage-heading")).toContain("Flux Router");
    expect(page.querySelector("#monthly-limit")).not.toBeNull();
    expect(button(page, "Edit limit")).toBeDefined();
  });

  it("opens the existing API key editor from an empty payer card", async () => {
    fixture.state.instances = [];
    fixture.state.bots = [];
    fixture.state.config = {};
    const readFixture = fixture.api.getMockImplementation()!;
    fixture.api.mockImplementation((path: string) => path === "/api/provider-connections"
      ? Promise.resolve({ connections: [] }) : readFixture(path));
    const page = await open();
    expect(page.querySelector('[aria-label="Who pays"]')?.textContent).toContain("No bot answers with an API key of yours.");
    const add = button(page, "Add an API key");
    expect(add).toBeDefined();
    await act(async () => { add!.click(); });
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: "toggleAppSettings", open: true, anchor: "paste-any-keys",
    }));
  });

  it("introduces coverage before money and keeps payer assignment in the present", async () => {
    const page = await open();
    const text = page.textContent ?? "";
    const groups = page.querySelector('[aria-label="Who pays"]')?.textContent ?? "";
    expect(groups.indexOf("Included in your subscriptions")).toBeGreaterThan(-1);
    expect(groups.indexOf("Included in your subscriptions")).toBeLessThan(groups.indexOf("$30.00"));
    expect(page.querySelector('[role="status"]')?.textContent).not.toContain("$");
    expect(text).toContain("OpenAI bills");
    expect(text).toContain("Murage does not record who paid for a past reply.");
    const botTable = page.querySelector("#usage-heading")!;
    expect(botTable.textContent).toContain("Current payer");
    const fern = [...botTable.querySelectorAll("span")].find((cell) => cell.textContent === "Fern");
    expect(fern?.closest(".grid")?.textContent).toContain("Included · Claude");
    expect(read(page, "usage-heading")).not.toContain("$");
  });

  it("shows a sign-in limit with no provider reset without showing the retry time as a reset", async () => {
    const readFixture = fixture.api.getMockImplementation()!;
    fixture.api.mockImplementation((path: string) => path === "/api/provider-connections"
      ? Promise.resolve({ connections: [{ ...connection("grok", "supergrok", "Grok"),
        signIn: { provider: "supergrok", state: "connected", unofficial: true, retryAt: now + 900_000 } }] })
      : readFixture(path));
    plans = report([]);
    spend = { fingerprint: "fixture", total: { state: "pending" } };
    const text = read(await open(), "plan-usage-heading");
    expect(text).toContain("At the limit: Grok");
    expect(text).toContain("Reset time not available.");
    expect(text).not.toContain("Resets in");
  });

  it("does not describe an expired full window as an active refusal", async () => {
    const reached = row("Claude", "claudeAgent", 100, true);
    reached.windows[0]!.resetsAt = now - 60_000;
    plans = report([reached]);
    spend = { fingerprint: "fixture", total: { state: "pending" } };
    const text = read(await open(), "plan-usage-heading");
    expect(text).toContain("Last reported: 100% used");
    expect(text).not.toContain("This account reached its limit.");
  });

  it("identifies which readings the headline covers when another plan page exists", async () => {
    plans = { ...report([row("Claude", "claudeAgent", 40)]), omitted: 1, nextCursor: 32 };
    spend = { fingerprint: "fixture", total: { state: "pending" } };
    const text = read(await open(), "plan-usage-heading");
    expect(text).toContain("This summary covers the accounts shown here.");
    expect(text).toMatch(/1 more accounts? not shown/);
  });

  it("keeps a disabled subscription's name without saying it is available", async () => {
    fixture.state.instances = [{ ...engine("claudeAgent", "Claude", "subscription"), enabled: false }];
    fixture.state.bots = [bot("Fern", 12, "claudeAgent")];
    const text = read(await open(), "usage-heading");
    expect(text).toContain("Claude");
    expect(text).not.toContain("Included · Claude");
  });

  it("offers another account for a bot on the reached plan", async () => {
    spend = { fingerprint: "fixture", total: { state: "pending" } };
    const page = await open();
    const alternate = button(page, "Use another account");
    expect(alternate).toBeDefined();
    await act(async () => { alternate!.click(); });
    const chooser = page.querySelector("dialog[aria-labelledby]");
    expect(chooser?.textContent).toContain("Fern");
    expect(chooser?.textContent).not.toContain("Moss");
    expect(fixture.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "setModel" }));
  });

  it.each([
    ["Usage and cost, a limit of the whole account", UsagePage, "usage", null, "Use another account", "At the limit: Claude"],
    ["Usage and cost, a limit reported under the shared name", UsagePage, "usage", "Fern", "Use another account", "At the limit: Claude"],
    ["Who pays, a limit of the whole account", WhoPaysPage, "whoPays", null, "Let another account answer", "Plans that need attention"],
  ] as const)("offers the list of bots instead of a switch when two of them share a name (%s)", async (_why, Page, page, reported, offer, limit) => {
    const show = async (second: string) => {
      fixture.state.bots = [{ ...bot("Fern", 12, "claudeAgent"), id: "one" }, { ...bot(second, 3, "claudeAgent"), id: "two" }];
      plans = report([{ ...row("Claude", "claudeAgent", 100, true), bot: reported, botId: reported && "one" }]);
      const view = mount(createElement(Page as typeof UsagePage, { page, mode: "advanced", desktop: true, cloud: false, anchor: null }));
      await act(async () => {});
      await act(async () => {});
      return view.container;
    };
    expect(button(await show("Birch"), offer)).toBeDefined();
    cleanup();
    const twins = await show("Fern");
    expect(twins.textContent).toContain(limit);
    expect(button(twins, offer)).toBeUndefined();
    const browse = button(twins, "Browse bots");
    expect(browse).toBeDefined();
    await act(async () => { browse!.click(); });
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "browseBots" });
  });

  it.each([
    ["Usage and cost", UsagePage, "usage", "Use another account"],
    ["Who pays", WhoPaysPage, "whoPays", "Let another account answer"],
  ] as const)("offers another account only to the bot the report is about, whatever it is called now (%s)", async (_why, Page, page, offer) => {
    const show = async (names: Record<string, string>, botId?: string) => {
      fixture.state.bots = Object.entries(names).map(([id, name]) => ({ ...bot(name, 12, "claudeAgent"), id }));
      plans = report([{ ...row("Claude", "claudeAgent", 100, true), bot: "Fern", botId }]);
      const view = mount(createElement(Page as typeof UsagePage, { page, mode: "advanced", desktop: true, cloud: false, anchor: null }));
      await act(async () => {});
      await act(async () => {});
      return view.container;
    };
    expect(button(await show({ two: "Fern" }, "one"), offer), "its name was used again").toBeUndefined();
    cleanup();
    expect(button(await show({ one: "Fern" }), offer), "no id").toBeUndefined();
    cleanup();
    const renamed = await show({ one: "Birch", two: "Fern" }, "one");
    await act(async () => { button(renamed, offer)!.click(); });
    const chooser = renamed.querySelector("dialog")?.textContent;
    expect(chooser).toContain("Birch");
    expect(chooser).not.toContain("Fern");
  });

  it("gives a reset beside the headline only when one account is meant", async () => {
    expect(notice(await open())).toContain("Flux Router");
    expect(notice(document.body)).not.toContain("Resets in");
    expect(read(document.body, "plan-usage-heading")).toContain("Resets in");
    cleanup();
    spend = { fingerprint: "fixture", total: { state: "pending" } };
    expect(notice(await open())).toContain("Resets in");
  });

  it("keeps the bot choice empty when a reached account stops affecting one bot", async () => {
    const fern = bot("Fern", 12, "claudeAgent");
    fixture.state.bots = [fern, bot("Birch", 3, "claudeAgent")];
    const render = () => createElement(UsagePage, { page: "usage", mode: "simple", desktop: true, cloud: false, anchor: null });
    const view = mount(render());
    await act(async () => {});
    await act(async () => { button(view.container, "Use another account")!.click(); });
    const choice = () => view.container.querySelector<HTMLSelectElement>("#another-account-bot");
    expect(choice()?.value).toBe("");
    fixture.state.bots = [fern];
    view.rerender(render());
    await act(async () => {});
    expect(choice()?.value).toBe("");
    expect(choice()?.options[1]?.text).toBe("Fern");
    expect(fixture.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "setModel" }));
  });

  it("keeps an unverified folder account out of plan coverage and the account chooser", async () => {
    fixture.state.bots = [{ ...bot("Fern", 12, "claudeAgent"), cwd: "/fixture/workspace" }];
    const page = await open();
    expect(read(page, "usage-heading")).not.toMatch(/(?:Covered|Included) · Claude/);
    expect(button(page, "Use another account")).toBeUndefined();
  });

  it("keeps the included and provider-billed labels with the matching bot", async () => {
    const page = await open();
    const table = page.querySelector("#usage-heading")!;
    const botRow = (name: string) => [...table.querySelectorAll("span")].find((cell) => cell.textContent === name)?.closest(".grid")?.textContent;
    expect(botRow("Fern")).toContain("Included · Claude");
    expect(botRow("Reed")).toContain("OpenAI bills it");
    expect(botRow("Moss")).toContain("Flux Router");
    expect(botRow("Moss")).not.toContain("$");
  });

  it("leaves a Fuigo route with an unverified payer out of the Flux group", async () => {
    fixture.state.instances = [{
      ...engine("fuigoAgent", "Fuigo"),
      models: { default: "flux-auto", options: [{ id: "flux-auto", label: "Auto" }], otherService: "all" },
    }];
    fixture.state.bots = [{
      ...bot("Moss", 8, "fuigoAgent", { model: "flux-auto" }),
      usageRoutineMonths: { [usageMonthKey(now)]: { brief: { name: "Morning brief", replies: 3, input: 30, output: 5, since } } },
    }];
    const page = await open();
    expect(read(page, "usage-heading")).toContain("Moss");
    expect(read(page, "usage-heading")).toContain("Not known");
    expect(read(page, "usage-heading")).not.toContain("Flux Router");
    expect(read(page, "usage-by-routine-heading")).toContain("Morning brief3Not known");
    expect(page.textContent).toContain("Current payer unknown for: Moss.");
    const groups = page.querySelector('[aria-label="Who pays"]')?.textContent;
    expect(groups).toContain("$30.00");
    expect(groups?.match(/Bots today: 0 · Replies from these bots this month: 0\./g)).toHaveLength(3);
  });

  it("preserves a nonzero average for a lightly used bot", async () => {
    fixture.state.bots = [bot("Fern", 1, "claudeAgent")];
    const page = await open();
    expect(page.textContent).toContain("Replies per day: about 0.25");
  });

  it("averages only the counted days and charts only dated routine runs", async () => {
    const page = await open();
    expect(page.textContent).toContain("Replies per day: about 6");
    expect(page.textContent).toMatch(/24 over 4 days/);
    expect(page.textContent).toMatch(/Nov(?:ember)? 5/);
    expect(page.textContent).toContain("Routine runs, last 7 days");
    expect(page.textContent).toContain("1 run so far today");
    expect(page.textContent).toContain("Routine runs only. Chats are not in these bars.");
    expect(page.textContent).not.toContain("Replies, last 7 days");
  });
});
