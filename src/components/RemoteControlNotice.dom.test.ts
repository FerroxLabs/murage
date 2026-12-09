// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1025-remotedm (src/components/RemoteControlNotice.tsx; the route GET/POST /api/remote-control is server/index.ts,
// witnessed on the started server in server/remote-control-1025-api.test.ts). 1.0.25 remotedm (A): the notice lists what the
// owner's messaging DMs ran (what, when, which app, the steps) and its one-tap Pause remote control, per app and for all,
// sends the exact body the route takes. The real component renders; only the transport is a small in-memory route.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const route = vi.hoisted(() => ({
  paused: { telegram: false, slack: false, discord: false } as Record<string, boolean>,
  paired: { telegram: true, slack: true, discord: false } as Record<string, boolean>,
  actions: [] as unknown[],
  posts: [] as unknown[],
  gets: [] as string[],
}));
vi.mock("@/state/store", async (original) => ({ ...(await original<Record<string, unknown>>()),
  useStore: () => ({ state: { routineRuns: [], selectedId: null }, dispatch: () => {} }), api: async (path: string, init?: RequestInit) => {
  await Promise.resolve();
  if (init?.method === "POST") {
    const body = JSON.parse(String(init.body)) as { channel: string; paused: boolean };
    route.posts.push(body);
    for (const channel of body.channel === "all" ? ["telegram", "slack", "discord"] : [body.channel]) route.paused[channel] = body.paused;
    return { paused: route.paused, paired: route.paired };
  }
  route.gets.push(path);
  return { paused: { ...route.paused }, paired: route.paired, actions: route.actions };
} }));
// The notice renders inside its real parents (Needs you, a bot's Overview); their unrelated children are stubbed.
vi.mock("@/components/Inbox", () => ({ Inbox: () => null }));
vi.mock("@/components/Files", () => ({ openFiles: () => {} }));
vi.mock("@/components/OpenBotListButton", () => ({ OpenBotListButton: () => null }));
vi.mock("@/components/shell/lane-slots", () => ({ OtherWorkspacesStrip: () => null }));
vi.mock("@/components/today/MonthCardView", () => ({ MonthNeedsRow: () => null }));
vi.mock("./BotRoleControl", () => ({ BotRoleControl: () => null }));
vi.mock("./BotIntakeCard", () => ({ BotSetupAction: () => null }));
vi.mock("./LearningOverviewLine", () => ({ LearningOverviewLine: () => null }));
import { NeedsYouPageBody } from "./needs/NeedsYouPageBody";
import { OverviewHeadPart } from "./bot-pages/BotOverviewPage";
const needsYou = () => createElement(NeedsYouPageBody, { tab: "decisions", onTabChange: () => {}, health: undefined } as never);
const overview = (id: string) => createElement(OverviewHeadPart, { ctx: { bot: { id, name: id, threadId: "t" }, section: "overview", desktop: true, hasTeammates: false } } as never);

let host: HTMLDivElement, root: Root;
const flush = async () => { for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); }); };
beforeEach(() => {
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  route.paused = { telegram: false, slack: false, discord: false }; route.posts = []; route.gets = [];
  route.actions = [{ runId: "run-1", channel: "telegram", botId: "chief", botName: "Chief", what: "delete the old drafts", status: "completed", at: Date.UTC(2026, 11, 1, 9, 30), actions: ["shell: rm -rf drafts", "Read notes.md"] }];
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

it("Needs you: lists what each DM ran, with when, which app and the steps", async () => {
  await act(async () => root.render(needsYou()));
  await flush();
  const row = host.querySelector('[data-remote-action="run-1"]')!;
  expect(row).not.toBeNull();
  expect(row.textContent).toContain("Telegram");
  expect(row.textContent).toContain("Chief");
  expect(row.textContent).toContain("“delete the old drafts”");
  expect(row.querySelector("time")?.getAttribute("dateTime")).toBe("2026-12-01T09:30:00.000Z");
  expect([...row.querySelectorAll('[aria-label="Steps it ran"] li')].map(li => li.textContent)).toEqual(["shell: rm -rf drafts", "Read notes.md"]);
  expect(route.gets).toEqual(["/api/remote-control"]);
});

it("one tap pauses all apps, one app, and resumes; the button says what it will do", async () => {
  await act(async () => root.render(needsYou()));
  await flush();
  const all = () => host.querySelector<HTMLButtonElement>('[data-remote-pause="all"]')!;
  expect(all()?.textContent).toBe("Pause remote control");
  await act(async () => all().click()); await flush();
  expect(route.posts).toEqual([{ channel: "all", paused: true }]);
  expect(all().textContent).toBe("Resume remote control");
  expect(host.textContent).toContain("Remote control is paused");
  await act(async () => all().click()); await flush();
  const slack = host.querySelector<HTMLButtonElement>('[data-remote-pause="slack"]')!;
  expect(slack.textContent).toBe("Pause Slack");
  await act(async () => slack.click()); await flush();
  expect(route.posts.at(-1)).toEqual({ channel: "slack", paused: true });
  expect(host.textContent).toContain("Paused: Slack.");
  // An app that is not paired and ran nothing gets no button.
  expect(host.querySelector('[data-remote-pause="discord"]')).toBeNull();
});

it("a bot page asks for its own rows and shows nothing when DMs ran nothing on it", async () => {
  route.actions = [];
  await act(async () => root.render(overview("worker")));
  await flush();
  expect(route.gets).toEqual(["/api/remote-control?botId=worker"]);
  expect(host.querySelector("[data-remote-control]")).toBeNull();
});
