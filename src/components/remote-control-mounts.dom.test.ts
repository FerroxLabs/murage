// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1025-remotedm. 1.0.25 remotedm (A): the remote-control notice is mounted in Needs you (every bot's DM runs) and on a
// bot's Overview (that bot's runs). The two real parents render; their unrelated children are stubbed, and the route answers
// with one Telegram DM run on the bot, so the notice shows in both places with its rows.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const gets = vi.hoisted(() => [] as string[]);
const posts = vi.hoisted(() => [] as unknown[]);
vi.mock("@/state/store", async (original) => ({ ...(await original<Record<string, unknown>>()),
  useStore: () => ({ state: { routineRuns: [], selectedId: null }, dispatch: () => {} }),
  api: async (path: string, init?: { method?: string; body?: string }) => { await Promise.resolve();
    if (init?.method === "POST") posts.push(JSON.parse(init.body ?? "null")); else gets.push(path); return {
    paused: { telegram: false, slack: false, discord: false }, paired: { telegram: true, slack: false, discord: false },
    actions: [{ runId: "run-1", channel: "telegram", botId: "chief", botName: "Chief", what: "send the invoice", status: "completed", at: 1, actions: [] }] }; } }));
vi.mock("@/components/Inbox", () => ({ Inbox: ({ foot }: { foot: React.ReactNode }) => foot }));
vi.mock("@/components/Files", () => ({ openFiles: () => {} }));
vi.mock("@/components/OpenBotListButton", () => ({ OpenBotListButton: () => null }));
vi.mock("@/components/shell/lane-slots", () => ({ OtherWorkspacesStrip: () => null }));
vi.mock("@/components/today/MonthCardView", () => ({ MonthNeedsRow: () => null }));
vi.mock("./BotRoleControl", () => ({ BotRoleControl: () => null }));
vi.mock("./BotIntakeCard", () => ({ BotSetupAction: () => null }));
vi.mock("./LearningOverviewLine", () => ({ LearningOverviewLine: () => null }));
import { NeedsYouPageBody } from "./needs/NeedsYouPageBody";
import { OverviewRolePart } from "./bot-pages/BotOverviewPage";

let host: HTMLDivElement, root: Root;
const flush = async () => { for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); }); };
// q1025-rcpanel (MAIN-RULING :19349): the notice is closed to one summary line; its rows render after Show all
const showAll = async () => { const button = [...host.querySelectorAll("button")].find(b => b.textContent === "Show all 1"); expect(button, "Show all").toBeTruthy(); await act(async () => { button!.click(); }); };
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); gets.length = 0; posts.length = 0; });
afterEach(() => { act(() => root.unmount()); host.remove(); });

it("Needs you shows the notice with every bot's DM runs", async () => {
  await act(async () => root.render(createElement(NeedsYouPageBody, { tab: "decisions", onTabChange: () => {}, health: undefined } as never)));
  await flush();
  await showAll();
  expect(host.querySelector('[data-remote-action="run-1"]')?.textContent).toContain("send the invoice");
  expect(gets).toContain("/api/remote-control");
});

it("a bot's Overview shows the notice with that bot's DM runs", async () => {
  const ctx = { bot: { id: "chief", name: "Chief", threadId: "t" }, section: "overview", desktop: true, hasTeammates: false, state: { bots: [] } };
  await act(async () => root.render(createElement(OverviewRolePart, { ctx } as never)));
  await flush();
  await showAll();
  expect(host.querySelector('[data-remote-action="run-1"]')?.textContent).toContain("send the invoice");
  expect(gets).toContain("/api/remote-control?botId=chief");
});

it("with one app paired, Needs you offers that app's own pause as well as pausing every app", async () => {
  await act(async () => root.render(createElement(NeedsYouPageBody, { tab: "decisions", onTabChange: () => {}, health: undefined } as never)));
  await flush();
  // Only Telegram is paired here. The all-apps button pauses Slack and Discord too; the app's own button pauses Telegram only.
  const own = host.querySelector<HTMLButtonElement>('[data-remote-pause="telegram"]');
  expect(own?.textContent).toBe("Pause Telegram");
  await act(async () => { own!.click(); });
  await flush();
  expect(posts).toEqual([{ channel: "telegram", paused: true }]);
});
