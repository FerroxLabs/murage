// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// Today's Stops (1.0.28): one per running chat, never one for a chat that is idle, and each asks for that chat alone.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../../testing/dom-harness";
import { initialState } from "../../state/store";

const fixture = vi.hoisted(() => ({ state: {} as Record<string, unknown>, dispatch: vi.fn(), openChat: vi.fn(), api: vi.fn(async () => ({})) }));
vi.mock("../../state/store", async (original) => ({
  ...(await original<typeof import("../../state/store")>()), api: fixture.api,
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch, refreshInstances: vi.fn(async () => {}), refreshAfterKey: vi.fn() }),
  useStoreActions: () => ({ dispatch: fixture.dispatch }),
  useStoreSelector: (select: (state: unknown) => unknown) => select(fixture.state),
  useStoreSnapshot: () => () => fixture.state,
}));
vi.mock("../shell/shell-nav", () => ({ useShellNav: () => new Proxy({}, { get: (_, key) => key === "openChat" ? fixture.openChat : vi.fn() }) }));
vi.mock("./StarHeroCard", () => ({ StarHeroCard: () => null }));
vi.mock("./use-worth-a-look", () => ({ useWorthALook: () => ({ reconnect: [], handoffs: [] }) }));
vi.mock("./use-today-view", () => ({ useTodayView: () => ({ view: "calm", set: vi.fn() }) }));
vi.mock("./use-engine-health", () => ({ useEngineReading: () => ({ engine: null }), useEngineHealthAnswer: () => null }));
vi.mock("../shell/lane-slots", () => ({ ClientsCard: () => null, MonthCard: () => null, useClientsTag: () => null, useMonthTag: () => null }));
vi.mock("../../lib/connected-apps-preload", () => ({ cachedConnectorStatus: () => null, preloadConnectedApps: async () => undefined }));
vi.mock("../FirstRunChrome", () => ({ useSetupView: () => ({ view: null }) }));
vi.mock("../OpenBotListButton", () => ({ OpenBotListButton: () => null }));
vi.mock("../PushToTalk", () => ({ PushToTalk: () => null, browserPushToTalkFacts: () => ({}) }));
const { TodayView } = await import("./TodayView");
const { WorkingNowCard } = await import("./WorkingNowCard");
await import("./board-parts");

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  fixture.dispatch.mockClear();
  fixture.openChat.mockClear();
  window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
});
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); });

const T0 = Date.now() - 60_000;
const chat = (threadId: string, runs: boolean, start = T0) => ({ id: threadId, threadId, title: threadId, activity: runs ? "working" : "idle", busy: runs, ...(runs ? { turnStartedAt: start } : {}) });
/** The Chief with the chat "open" on screen. Its own `busy` sums up all it does, as the server sends it. */
async function today(open: boolean, other: boolean, inRoom = false, otherStart?: number, groups: unknown[] = [], failure?: string) {
  const works = open || other || inRoom;
  const chief = { id: "chief", name: "Robin", chiefOfStaff: true, chiefScope: "workspace", threadId: "open", color: "blue", title: "", description: "", notifications: false, unread: false, messages: [],
    sidebarLine: failure && { messageId: "last", at: T0, kind: "activity", role: "bot", tool: { name: failure, ok: false } },
    activity: works ? "working" : "idle", busy: works, modelSelection: { instanceId: "engine", model: "m" }, tasks: [chat("open", open), chat("other", other, otherStart)] };
  fixture.state = { ...initialState, connected: true, hydrated: true, groups, bots: [chief], templates: [] };
  let app!: ReturnType<typeof mount>;
  await act(async () => { app = mount(h(TodayView, { needs: { count: 0, rowsCount: 0, stale: false, top: [], rows: [] }, health: { level: "ok", line: "" }, firstRun: false, chiefBotId: "chief", remote: false })); });
  await vi.waitFor(() => expect(app.container.querySelector('[data-today="tell"] textarea')).not.toBeNull());
  const all = (within: string, name: string) => [...app.container.querySelectorAll<HTMLButtonElement>(`${within} button`)].filter((button) => button.getAttribute("aria-label") === name);
  return { box: all('[data-today="tell"]', "Stop this turn"), rows: all("[data-working-now]", "Stop Robin"), watch: all("[data-working-now]", "Watch Robin") };
}

it("names only the quiet conversation beside Watch when two chats are running", async () => {
  const { watch } = await today(true, true, false, Date.now() - 40 * 60_000);
  const row = (title: string) => watch.map(button => button.closest("li")?.textContent).find(text => text?.includes(title));
  expect(row("other")).toContain("Robin has been quiet for 40 min");
  expect(row("open")).not.toContain("quiet for");
});

it("the Chief's box has no Stop while only another chat of the Chief runs; that chat's row stops that chat, and no waiting message of it runs after", async () => {
  const { box, rows, watch } = await today(false, true);
  expect([box.length, rows.length, watch.length]).toEqual([0, 1, 1]);
  await act(async () => rows[0]!.click());
  expect(fixture.dispatch.mock.calls.filter(([action]) => action.type === "interrupt")).toEqual([[{ type: "interrupt", botId: "chief", threadId: "other", queueIds: [], turnStartedAt: T0 }]]);
});

it("the chat the Chief's box writes to has the box's Stop alone; its row keeps Watch", async () => {
  const { box, rows, watch } = await today(true, false);
  expect([box.length, rows.length, watch.length]).toEqual([1, 0, 1]);
  await act(async () => box[0]!.click());
  expect(fixture.dispatch.mock.calls.filter(([action]) => action.type === "interrupt")).toEqual([[{ type: "interrupt", botId: "chief", threadId: "open", queueIds: [], turnStartedAt: T0 }]]);
});

it("two running chats have one Stop each", async () => {
  const { box, rows, watch } = await today(true, true);
  expect([box.length, rows.length, watch.length]).toEqual([1, 1, 2]);
});

it("a Chief at work in a room is listed, with no Stop for its own idle chat", async () => {
  const { box, rows, watch } = await today(false, false, true);
  expect([box.length, rows.length, watch.length]).toEqual([0, 0, 1]);
});

it("a Stop pressed on one turn does not hold back the Stop of the next turn in the same chat", async () => {
  const onStop = vi.fn();
  const card = (since: number) => h(WorkingNowCard, { items: [{ botId: "b", botName: "Max", threadId: "t", what: "", since }], now: T0 + 60_000, onWatch: vi.fn(), onStop });
  const app = mount(card(T0));
  const stop = () => app.container.querySelector<HTMLButtonElement>('button[aria-label="Stop Max"]')!;
  act(() => stop().click());
  act(() => stop().click());
  expect(onStop).toHaveBeenCalledTimes(1);
  expect(stop().getAttribute("aria-disabled")).toBe("true");
  app.rerender(card(T0 + 30_000));
  expect(stop().getAttribute("aria-disabled")).toBeNull();
  act(() => stop().click());
  expect(onStop).toHaveBeenCalledTimes(2);
});

it("a Stop held down while the next turn in the same chat begins is not that turn's Stop", () => {
  const onStop = vi.fn();
  const card = (since: number) => h(WorkingNowCard, { items: [{ botId: "b", botName: "Max", threadId: "t", what: "", since }], now: T0 + 60_000, onWatch: vi.fn(), onStop });
  const app = mount(card(T0));
  const stop = () => app.container.querySelector<HTMLButtonElement>('button[aria-label="Stop Max"]')!;
  const held = stop();
  app.rerender(card(T0));
  expect(stop(), "the same turn keeps its button").toBe(held);
  app.rerender(card(T0 + 30_000));
  expect(stop()).not.toBe(held);
  act(() => held.click());
  expect(onStop).not.toHaveBeenCalled();
});

it.each([
  ["by their titles", ["Invoices", "Travel"], [T0, T0], ["Stop Max: Invoices", "Stop Max: Travel"]],
  ["by how long they run where the titles are the same", ["New chat", "New chat"], [T0 - 600_000, T0], ["Stop Max: New chat · 11 min so far", "Stop Max: New chat · 1 min so far"]],
  ["by a number where even that is the same", ["New chat", "New chat"], [T0, T0], ["Stop Max: New chat · 1 min so far (1)", "Stop Max: New chat · 1 min so far (2)"]],
])("two running chats of one bot have Stops told apart %s", (_how, titles, starts, names) => {
  const items = titles.map((what, at) => ({ botId: "b", botName: "Max", threadId: `t${at}`, what, since: starts[at]! }));
  const app = mount(h(WorkingNowCard, { items: [...items, { botId: "c", botName: "Ada", threadId: "x", what: "Mail", since: T0 }], now: T0 + 60_000, onWatch: vi.fn(), onStop: vi.fn() }));
  expect([...app.container.querySelectorAll("button")].map((button) => button.getAttribute("aria-label")).filter((name) => name?.startsWith("Stop"))).toEqual([...names, "Stop Ada"]);
});

it("Worth a look opens the unfinished project thread while Main stays out of the list", async () => {
  const group = { id: "book", name: "Field guide", threadId: "main", channelProject: { status: "active" }, memberIds: ["chief"], messages: [],
    tasks: [{ threadId: "main", title: "Main", createdAt: 1 }, { threadId: "map", title: "Foldout map", createdAt: 2, projectStatus: "idle", projectUnfinished: true }] };
  await today(false, true, false, Date.now() - 40 * 60_000, [group]);
  const rows = [...document.querySelectorAll<HTMLButtonElement>("[data-today-line]")];
  const row = rows.find(node => node.textContent?.includes("Foldout map"));
  expect(row?.textContent).toContain("Field guide");
  expect(rows.some(node => node.textContent?.includes("quiet for"))).toBe(true);
  expect(rows.some(node => node.textContent?.includes("Main"))).toBe(false);
  await act(async () => row!.click());
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "select", id: "book" });
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "switchGroupTask", groupId: "book", threadId: "map" });
});

it.each(["stopped: internal reason", "error: internal reason"])("Worth a look opens the stopped chat without repeating %s", async reason => {
  await today(false, true, false, Date.now() - 40 * 60_000, [], reason);
  const rows = [...document.querySelectorAll<HTMLButtonElement>("[data-today-line]")];
  const row = rows.find(node => node.textContent?.includes("did not finish"));
  expect(row?.textContent).toContain("Robin · open");
  expect(rows.some(node => node.textContent?.includes("quiet for"))).toBe(true);
  expect(document.body.textContent).not.toContain("internal reason");
  await act(async () => row!.click());
  expect(fixture.openChat).toHaveBeenCalledWith("chief", "open");
});
