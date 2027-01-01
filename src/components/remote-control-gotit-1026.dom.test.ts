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
import "@/lib/settings-copy";
import { sw } from "@/lib/settings-words";

const route = vi.hoisted(() => ({
  computer: false,
  paused: { telegram: false, slack: false, discord: false } as Record<string, boolean>,
  paired: { telegram: true, slack: false, discord: false } as Record<string, boolean>,
  actions: [] as { at: number }[],
  seenAt: 0,
  posts: [] as { path: string; body: unknown }[],
  reads: [] as { path: string; telegramPaused: boolean }[],
  statuses: {} as Record<string, unknown>,
  statusFailure: "",
  dispatch: vi.fn(),
}));
vi.mock("@/lib/surface", async (original) => ({ ...(await original<Record<string, unknown>>()), knownComputer: () => route.computer }));
vi.mock("@/state/store", async (original) => ({ ...(await original<Record<string, unknown>>()),
  useStore: () => ({ state: { bots: [], routineRuns: [], selectedId: null, config: {} }, dispatch: route.dispatch }), api: async (path: string, init?: RequestInit) => {
  await Promise.resolve();
  if (init?.method === "POST") {
    const body = JSON.parse(String(init.body)) as { channel?: string; paused?: boolean; at?: number };
    route.posts.push({ path, body });
    if (path === "/api/remote-control/seen") route.seenAt = Math.max(route.seenAt, body.at!);
    else for (const channel of body.channel === "all" ? Object.keys(route.paused) : [body.channel!]) route.paused[channel] = body.paused!;
    return { paused: route.paused, paired: route.paired, seenAt: route.seenAt };
  }
  if (Object.hasOwn(route.statuses, path)) {
    if (path === route.statusFailure) throw new Error("Status unavailable");
    return route.statuses[path];
  }
  if (path === "/api/remote-control") route.reads.push({ path, telegramPaused: route.paused.telegram });
  return { paused: { ...route.paused }, paired: route.paired, actions: route.actions, seenAt: route.seenAt };
} }));
vi.mock("@/lib/settings-card-registry", async original => ({
  ...await original<typeof import("@/lib/settings-card-registry")>(), signalSettingsEnabled: true,
}));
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
import ChannelsPage from "./settings/pages/ChannelsPage";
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
  route.actions = []; route.seenAt = 0; route.posts = []; route.reads = [];
  route.computer = false; route.statuses = { ...idleStatuses }; route.statusFailure = "";
  route.dispatch.mockClear();
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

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

it("pauses an app from Messaging apps and shows the state read back from the server", async () => {
  route.computer = true;
  await mount(createElement(ChannelsPage, { page: "messaging", mode: "simple", desktop: true, cloud: false, anchor: null }));
  const pause = host.querySelector<HTMLButtonElement>('[data-remote-pause="telegram"]');
  expect(pause?.getAttribute("role")).toBe("switch");
  expect(pause?.getAttribute("aria-checked")).toBe("true");
  route.reads = [];
  await act(async () => pause!.click()); await flush();
  expect(route.posts).toEqual([{ path: "/api/remote-control", body: { channel: "telegram", paused: true } }]);
  expect(route.reads).toContainEqual({ path: "/api/remote-control", telegramPaused: true });
  expect(pause?.getAttribute("aria-checked")).toBe("false");
});

it.each([
  [["telegram", "slack", "discord"], "Telegram, Slack, and Discord"],
  [["telegram", "discord"], "Telegram and Discord"],
])("names only the server pause scope %j and saves the bulk toggle", async (channels, names) => {
  route.computer = true;
  route.paused = Object.fromEntries(channels.map(channel => [channel, false]));
  await mount(createElement(ChannelsPage, { page: "messaging", mode: "simple", desktop: true, cloud: false, anchor: null }));
  const all = notice()?.querySelector<HTMLButtonElement>('[data-remote-pause="all"]');
  expect(notice()?.textContent).toContain(`Remote control from ${names}`);
  expect(all?.textContent).toBe(`Pause ${names}`);
  await act(async () => all!.click()); await flush();
  expect(route.posts).toEqual([{ path: "/api/remote-control", body: { channel: "all", paused: true } }]);
  expect(all?.textContent).toBe(`Resume ${names}`);
  expect(notice()?.querySelector('[data-remote-pause="whatsapp"], [data-remote-pause="signal"]')).toBeNull();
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

const connectedStatus = { state: "connected", configured: true, appConfigured: true, botConfigured: true,
  paired: true, linked: true, enabled: true, requiresRevoke: true, busy: false, error: null, nextRetryAt: null,
  connecting: false, pending: 0, uncertain: 0, rejected: 0, needsReview: 0, pairing: [],
  settings: { mode: "self-chat", allowFrom: [], groups: { policy: "disabled", allow: [], senders: "members" },
    readReceipts: false, quoteReplies: "groups" } };
const idleStatus = { ...connectedStatus, state: "idle", configured: false, paired: false, linked: false, enabled: false, requiresRevoke: false };
const idleStatuses = {
  "/api/slack/status": idleStatus, "/api/discord/status": idleStatus, "/api/telegram/status": idleStatus,
  "/api/whatsapp/status": idleStatus, "/api/signal/status": { state: "not-linked" },
};

it.each([
  ["slack", "Slack", connectedStatus],
  ["discord", "Discord", connectedStatus],
  ["telegram", "Telegram", connectedStatus],
  ["whatsapp", "WhatsApp", connectedStatus],
  ["signal", "Signal", { state: "linked", maskedNumber: "•••1234" }],
])("Messaging shows failed %s status on the page with Manage closed and recovers after a successful read", async (slug, app, reading) => {
  vi.useFakeTimers();
  route.computer = true;
  const path = `/api/${slug}/status`;
  route.statuses[path] = reading;
  await mount(createElement(ChannelsPage, { page: "messaging", mode: "simple", desktop: true, cloud: false, anchor: null }));
  const summary = () => host.querySelector(".lk-notice");
  const manage = () => host.querySelector(`[aria-label="Manage ${app}"]`);
  expect(manage()?.getAttribute("aria-expanded")).toBe("false");
  expect(summary()?.textContent).toContain(`Connected: ${app}`);
  route.statusFailure = path;
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(summary()?.getAttribute("data-tone")).toBe("warn");
  expect(summary()?.textContent).toContain("Couldn't check");
  expect(summary()?.textContent).toContain(app);
  expect(summary()?.textContent).not.toContain(`Connected: ${app}`);
  expect(manage()?.getAttribute("aria-expanded")).toBe("false");

  route.statusFailure = "";
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(summary()?.getAttribute("data-tone")).toBe("ok");
  expect(summary()?.textContent).toContain(`Connected: ${app}`);
});

it.each(["slack", "discord", "telegram", "whatsapp", "signal"])("Messaging warns if the first %s status read fails", async (slug) => {
  route.computer = true;
  route.statusFailure = `/api/${slug}/status`;
  route.statuses[route.statusFailure] = connectedStatus;
  await mount(createElement(ChannelsPage, { page: "messaging", mode: "simple", desktop: true, cloud: false, anchor: null }));
  expect(host.querySelector(".lk-notice[data-tone=warn]")?.textContent ?? "").toContain("Couldn't check");
});

const pendingReview = "A saved task record needs review in Murage. The task will not be run again automatically.";
const deliveryCases = [
  { app: "WhatsApp", status: { ...connectedStatus, ingressWriteFailed: true, uncertain: 1, rejected: 1, needsReview: 1 }, healthy: connectedStatus,
    warnings: ["whatsapp.status.uncertain", "whatsapp.status.rejected", "whatsapp.status.needsReview", "whatsapp.status.ingress"].map(key => sw(key)), action: "Storage" },
  { app: "Telegram", status: { ...connectedStatus, uncertain: 1, rejected: 1 }, healthy: connectedStatus,
    warnings: ["A message delivery is uncertain. Check Telegram before sending it again.", "A message could not be delivered. It will not be retried automatically."], action: "Manage Telegram", destination: "Refresh status" },
  ...["Slack", "Discord"].map(app => ({ app, status: { ...connectedStatus, uncertain: 1, rejected: 1, needsReview: 1 }, healthy: connectedStatus,
    warnings: [`A reply delivery is uncertain. Check ${app} before sending the message again.`, "A reply was rejected. Review app access and the task in Murage.", pendingReview], action: `Manage ${app}`, destination: "Dismiss these warnings" })),
  { app: "Signal", status: { state: "linked", maskedNumber: "•••1234", reviewCount: 1,
    reviews: [{ deliveryId: "fixture-reply", state: "uncertain", reason: "delivery-unknown", response: "Fixture reply", partial: false }] },
    healthy: { state: "linked", maskedNumber: "•••1234", reviewCount: 0, reviews: [] }, warnings: ["1 reply needs your review."], action: "Review", destination: "Send again" },
];

it.each(deliveryCases)("$app delivery warnings stay visible in Messaging and one press reaches the action", async ({ app, status, healthy, warnings, action, destination }) => {
  vi.useFakeTimers();
  route.computer = true;
  const path = `/api/${app.toLowerCase()}/status`;
  route.statuses[path] = status;
  await mount(createElement(ChannelsPage, { page: "messaging", mode: "simple", desktop: true, cloud: false, anchor: null }));
  const manage = host.querySelector<HTMLButtonElement>(`[aria-label="Manage ${app}"]`)!;
  const row = manage.closest(".settings-row")!;
  const summary = () => host.querySelector(".lk-notice");
  const visibleButton = (text: string) => [...host.querySelectorAll<HTMLButtonElement>("button")]
    .find(button => (button.getAttribute("aria-label") ?? button.textContent?.trim()) === text && !button.closest("[hidden]"));
  expect(manage.getAttribute("aria-expanded")).toBe("false");
  for (const warning of warnings) expect(row.textContent).toContain(warning);
  expect(row.textContent).not.toContain("Connected");
  expect(summary()?.getAttribute("data-tone")).toBe("warn");
  expect(summary()?.textContent).toContain(app);
  expect(summary()?.textContent).not.toContain(`Connected: ${app}`);

  const recovery = visibleButton(action);
  expect(recovery).toBeDefined();
  await act(async () => recovery!.click());
  if (destination) {
    expect(visibleButton(destination)).toBeDefined();
    expect(document.activeElement?.textContent?.trim()).toBe(app === "Signal" ? "Reply 1 of 1" : destination);
  }
  else expect(route.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "backups", anchor: "storage-heading" });
  expect(route.posts).toEqual([]);

  route.statusFailure = path;
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(summary()?.getAttribute("data-tone")).toBe("warn");
  for (const warning of warnings) expect(row.textContent).toContain(warning);

  route.statusFailure = "";
  route.statuses[path] = healthy;
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  for (const warning of warnings) expect(row.textContent).not.toContain(warning);
  expect(summary()?.getAttribute("data-tone")).toBe("ok");
  expect(summary()?.textContent).toContain(`Connected: ${app}`);

  const warningFields = ["uncertain", "rejected", "needsReview", "ingressWriteFailed", "reviewCount"];
  const warningsByField = Object.entries(status).filter(([field, value]) => warningFields.includes(field) && value);
  for (const [index, [field, value]] of warningsByField.entries()) {
    route.statuses[path] = { ...healthy, [field]: value };
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(row.textContent).toContain(warnings[index]);
    expect(summary()?.getAttribute("data-tone")).toBe("warn");
  }
});
