// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1026-rcnotice (src/components/RemoteControlNotice.tsx, its mounts in Needs you and Settings > Connections; the saved
// Got it is server/remote-control.ts, witnessed on the started server in server/remote-control-saved-1025.test.ts S-SEEN).
// 1.0.26 H85 (MAIN-RULING 2026-12-10T05:33Z): Needs you holds only what needs an answer. With an app paired, the remote-control
// notice is in Needs you only while a DM ran something newer than the owner's last Got it; Got it hides it until the next DM run
// and a new mount (an app restart) reads the saved mark; Pause stays on it. Settings > Connections always has the section with
// Pause. The real parents render; only the transport is a small in-memory route that keeps seenAt as the server does.
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const route = vi.hoisted(() => ({
  paused: { telegram: false, slack: false, discord: false } as Record<string, boolean>,
  paired: { telegram: true, slack: false, discord: false } as Record<string, boolean>,
  actions: [] as { at: number }[],
  seenAt: 0,
  posts: [] as { path: string; body: unknown }[],
}));
vi.mock("@/state/store", async (original) => ({ ...(await original<Record<string, unknown>>()),
  useStore: () => ({ state: { routineRuns: [], selectedId: null, config: {} }, dispatch: () => {} }), api: async (path: string, init?: RequestInit) => {
  await Promise.resolve();
  if (init?.method === "POST") {
    const body = JSON.parse(String(init.body)) as { channel?: string; paused?: boolean; at?: number };
    route.posts.push({ path, body });
    if (path === "/api/remote-control/seen") route.seenAt = Math.max(route.seenAt, body.at!);
    else for (const channel of body.channel === "all" ? ["telegram", "slack", "discord"] : [body.channel!]) route.paused[channel] = body.paused!;
    return { paused: route.paused, paired: route.paired, seenAt: route.seenAt };
  }
  return { paused: { ...route.paused }, paired: route.paired, actions: route.actions, seenAt: route.seenAt };
} }));
// Needs you's and the Connections card's unrelated children are stubbed.
vi.mock("@/components/Inbox", () => ({ Inbox: ({ foot }: { foot: React.ReactNode }) => foot }));
vi.mock("@/components/Files", () => ({ openFiles: () => {} }));
vi.mock("@/components/OpenBotListButton", () => ({ OpenBotListButton: () => null }));
vi.mock("@/components/shell/lane-slots", () => ({ OtherWorkspacesStrip: () => null }));
vi.mock("@/components/today/MonthCardView", () => ({ MonthNeedsRow: () => null }));
vi.mock("./PluginsPanel", () => ({ PluginsPanel: () => null }));
vi.mock("./ReconnectAppsBanner", () => ({ ReconnectAppsNeedsYou: () => null }));
import { NeedsYouPageBody } from "./needs/NeedsYouPageBody";
import { ConnectedAppsCard } from "./settings/pages/ConnectionsPage";
const needsYou = () => createElement(NeedsYouPageBody, { tab: "decisions", onTabChange: () => {}, health: undefined } as never);
const settings = (readOnly = false) => createElement(ConnectedAppsCard, { readOnly });
const row = (runId: string, at: number, status = "completed") => ({ runId, channel: "telegram", botId: "chief", botName: "Chief", what: "send the invoice", status, at, actions: [] });
const SEP_15 = Date.UTC(2026, 8, 15, 9, 0);
const DEC_10 = Date.UTC(2026, 11, 10, 9, 0);

let host: HTMLDivElement, root: Root;
const flush = async () => { for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); }); };
const mount = async (element: ReactElement) => { await act(async () => root.render(element)); await flush(); };
const remount = async (element: ReactElement) => {
  act(() => root.unmount()); root = createRoot(host); await mount(element);
};
const notice = () => host.querySelector("[data-remote-control]");
beforeEach(() => {
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  route.paused = { telegram: false, slack: false, discord: false }; route.paired = { telegram: true, slack: false, discord: false };
  route.actions = []; route.seenAt = 0; route.posts = [];
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

it("G-PAIRED-NONE: paired, and no DM ran anything: Needs you has no notice", async () => {
  await mount(needsYou());
  expect(notice()).toBeNull();
});

it("G-PAIRED-SEEN: paired, and the only DM run is one the owner already put away (Sep 15): Needs you has no notice", async () => {
  route.actions = [row("run-old", SEP_15)];
  route.seenAt = SEP_15;
  await mount(needsYou());
  expect(notice()).toBeNull();
});

it("G-QUEUED: a DM run still queued has run nothing yet: Needs you has no notice until it starts", async () => {
  route.actions = [row("run-queued", DEC_10, "queued"), row("run-old", SEP_15)];
  route.seenAt = SEP_15;
  await mount(needsYou());
  expect(notice()).toBeNull();
  route.actions = [row("run-queued", DEC_10 + 1_000, "running"), row("run-old", SEP_15)];
  await remount(needsYou());
  expect(notice()).not.toBeNull();
});

it("G-NEW: a DM run newer than Got it shows the notice in Needs you, with Got it and Pause", async () => {
  route.actions = [row("run-new", DEC_10), row("run-old", SEP_15)];
  route.seenAt = SEP_15;
  await mount(needsYou());
  const shown = notice();
  expect(shown).not.toBeNull();
  expect([...shown!.querySelectorAll("button")].map(button => button.textContent)).toEqual(["Got it", "Pause remote control", "Pause Telegram", "Show all 2"]);
  // Pause stays on it, as in 1.0.25.
  await act(async () => shown!.querySelector<HTMLButtonElement>('[data-remote-pause="telegram"]')!.click()); await flush();
  expect(route.posts).toEqual([{ path: "/api/remote-control", body: { channel: "telegram", paused: true } }]);
});

it("G-GOTIT: Got it saves the newest run, hides the notice, still hidden after a restart, and back for the next DM run", async () => {
  route.actions = [row("run-new", DEC_10)];
  await mount(needsYou());
  const gotIt = host.querySelector<HTMLButtonElement>("[data-remote-seen]");
  expect(gotIt?.textContent).toBe("Got it");
  await act(async () => gotIt!.click()); await flush();
  expect(route.posts).toEqual([{ path: "/api/remote-control/seen", body: { at: DEC_10 } }]);
  expect(notice()).toBeNull();
  await remount(needsYou());
  expect(notice()).toBeNull();
  route.actions = [row("run-next", DEC_10 + 60_000), row("run-new", DEC_10)];
  await remount(needsYou());
  expect(notice()).not.toBeNull();
});

it("G-SETTINGS: Settings > Connections always has the section with Pause, also with nothing new", async () => {
  route.actions = [row("run-old", SEP_15)];
  route.seenAt = SEP_15;
  await mount(settings());
  const shown = notice();
  expect(shown).not.toBeNull();
  expect(shown!.querySelector("[data-remote-summary]")?.textContent).toMatch(/^Last used .+ · 1 message$/);
  expect([...shown!.querySelectorAll("button")].map(button => button.textContent)).toEqual(["Pause remote control", "Pause Telegram", "Show all 1"]);
  await act(async () => shown!.querySelector<HTMLButtonElement>('[data-remote-pause="all"]')!.click()); await flush();
  expect(route.posts).toEqual([{ path: "/api/remote-control", body: { channel: "all", paused: true } }]);
});

it("G-SETTINGS-READONLY: a Cloud or browser window's Connections (read-only card) still has the section with Pause", async () => {
  route.actions = [row("run-old", SEP_15)];
  route.seenAt = SEP_15;
  await mount(settings(true));
  const shown = notice();
  expect(shown).not.toBeNull();
  await act(async () => shown!.querySelector<HTMLButtonElement>('[data-remote-pause="telegram"]')!.click()); await flush();
  expect(route.posts).toEqual([{ path: "/api/remote-control", body: { channel: "telegram", paused: true } }]);
});

it("after Got it a compact control still pauses just the chosen app", async () => {
  route.actions = [row("run", DEC_10)];
  route.paired.slack = true;
  await mount(needsYou());
  await act(async () => host.querySelector<HTMLButtonElement>("[data-remote-seen]")!.click());
  await flush();
  expect(notice()).toBeNull();
  const pause = host.querySelector<HTMLButtonElement>('[data-remote-pause="slack"]');
  expect(pause?.textContent).toBe("Pause Slack");
  host.querySelector<HTMLElement>("[data-remote-compact] summary")?.click();
  expect(pause?.closest("details")?.open).toBe(true);
  await act(async () => pause!.click());
  expect(route.posts.at(-1)).toEqual({ path: "/api/remote-control", body: { channel: "slack", paused: true } });
});
