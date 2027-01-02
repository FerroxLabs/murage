// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1025-remotedm (src/components/RemoteControlNotice.tsx; the route GET/POST /api/remote-control is server/index.ts,
// witnessed on the started server in server/remote-control-1025-api.test.ts). 1.0.25 remotedm (A): the notice lists what the
// owner's messaging DMs ran (what, when, which app; q1025-rcpanel: one summary line, the list after Show all, no steps) and its one-tap Pause remote control, per app and for all,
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
const needsYou = () => createElement(NeedsYouPageBody, { tab: "decisions", onTabChange: () => {}, health: undefined } as never);
const overview = (id: string) => createElement(OverviewRolePart, { ctx: { bot: { id, name: id, threadId: "t" }, section: "overview", desktop: true, hasTeammates: false, state: { bots: [] } } } as never);

let host: HTMLDivElement, root: Root;
const flush = async () => { for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); }); };
beforeEach(() => {
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  route.paused = { telegram: false, slack: false, discord: false }; route.paired = { telegram: true, slack: true, discord: false }; route.posts = []; route.gets = [];
  route.actions = [{ runId: "run-1", channel: "telegram", botId: "chief", botName: "Chief", what: "delete the old drafts", status: "completed", at: Date.UTC(2026, 11, 1, 9, 30), actions: ["shell: rm -rf drafts", "Read notes.md"] }];
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

it("Needs you: Show all lists what each DM ran, with when and which app, and not the steps", async () => {
  await act(async () => root.render(needsYou()));
  await flush();
  // Opened when the notice is closed (the fix); a notice that lists its rows unasked (the base) is read as it is, so this
  // assertion is reached on both and the steps line below is what decides.
  const showAll = [...host.querySelectorAll("button")].find(button => button.textContent === "Show all 1");
  if (showAll) { await act(async () => showAll.click()); await flush(); }
  const row = host.querySelector('[data-remote-action="run-1"]')!;
  expect(row).not.toBeNull();
  expect(row.textContent).toContain("Telegram");
  expect(row.textContent).toContain("Chief");
  expect(row.textContent).toContain("“delete the old drafts”");
  expect(row.querySelector("time")?.getAttribute("dateTime")).toBe("2026-12-01T09:30:00.000Z");
  // MAIN-RULING :19349 (Sean) drops the tool chips: the steps this row ran are no longer listed.
  expect(row.querySelector('[aria-label="Steps it ran"]')).toBeNull();
  expect(row.textContent).not.toContain("rm -rf drafts");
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
  const picker = host.querySelector("details")!;
  expect(picker.open).toBe(false);
  await act(async () => picker.querySelector("summary")!.click());
  expect(picker.open).toBe(true);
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

// q1025-rcpanel (MAIN-RULING :19349, Sean): 35 DM runs (back to Sep 15, each with tool steps) made the notice a 1,514 px list
// that could not be scrolled past. Closed, the notice is one summary line (last use + count) and the pause buttons; the list
// renders only after Show all and never lists the tool steps.
const thirtyFive = () => Array.from({ length: 35 }, (_, index) => ({ runId: `run-${index}`, channel: "telegram", botId: "chief", botName: "Chief",
  what: `task ${index}`, status: "completed", at: Date.UTC(2026, 11, 8, 9, 0) - index * 2 * 86_400_000, actions: ["Bash", "mcp__composio__send", "Read notes.md"] }));

it("35 runs: closed, the notice is one summary line and the pause buttons; Show all lists them without tool steps", async () => {
  route.paired = { telegram: true, slack: false, discord: false };
  route.actions = thirtyFive();
  await act(async () => root.render(needsYou()));
  await flush();
  const notice = host.querySelector("[data-remote-control]")!;
  expect(notice.querySelectorAll("[data-remote-action]").length).toBe(0);
  expect(notice.querySelectorAll("li").length).toBe(0);
  expect(notice.querySelector("[data-remote-summary]")?.textContent).toMatch(/^Last used .+ · 35 messages$/);
  // 1.0.26 H85 (MAIN-RULING 2026-12-10T05:33Z): in Needs you the notice shows only for runs the owner has not seen, and carries Got it first.
  expect([...notice.querySelectorAll("button")].map(button => button.textContent)).toEqual(["Got it", "Pause remote control", "Pause Telegram", "Show all 35"]);
  // The two pause buttons still work with the list closed.
  await act(async () => notice.querySelector<HTMLButtonElement>('[data-remote-pause="telegram"]')!.click()); await flush();
  expect(route.posts).toEqual([{ channel: "telegram", paused: true }]);
  const showAll = [...notice.querySelectorAll("button")].find(button => button.textContent === "Show all 35")!;
  await act(async () => showAll.click()); await flush();
  expect(notice.querySelectorAll("[data-remote-action]").length).toBe(35);
  expect(notice.querySelector('[aria-label="Steps it ran"]')).toBeNull();
  expect(notice.textContent).not.toContain("mcp__composio__send");
});
