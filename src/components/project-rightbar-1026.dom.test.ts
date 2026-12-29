// @vitest-environment jsdom
// q1026-rightbarui witnesses (MAIN-RULING r172/r173 Scope B, design UI-SIDEBAR-PILLS-1222 §4.3 and acceptance B5):
// the project page's right bar (ProjectSidePanel / ThreadsList) mounted through the real GroupView, as the app mounts
// it. Only external I/O (the api boundary), the call surfaces and the chat header are replaced, as in
// project-page-1026.dom.test.ts.
// RB1 Threads | Context is one segmented control: each tab names the panel it controls and the panel is labelled by the
//     selected tab, and switching tabs still switches the panel.
// RB2 New thread is an icon and the words "New thread" (no typed "＋" glyph in its name), and still starts a thread.
// RB3 Main leads with the lead's face, not a dot, and is the current row while it is open, with the selected background (design B5).
// RB4 every other thread row, and every queued hand-off, leads with one status dot whose status is its group's.
// RB5 a group heading is its label plus a separate count badge (the waiting group's badge is the amber one), and the
//     count is the number of rows under it.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { initialState, type AppState, type Bot, type Group } from "../state/store";
import { resetProjectTabsForTest } from "../lib/project-tab";

const fixture = vi.hoisted(() => ({
  state: {} as AppState, dispatch: vi.fn(),
  requestPage: (_path: string) => ({ requests: [] }) as unknown,
}));
const PROJECT = {
  lifecycle: "open", settings: { groupId: "proj1", mode: "ongoing", leadBotId: "sable", parts: {}, runState: "running", closedAt: null, endedAt: null, revision: 3, workProfile: "auto-in-roots", parallelCards: 3 },
  brief: null, goal: null, budgets: [], strip: { line: "", needsYou: 0, usage: { workMs: 0, input: 0, output: 0, tokensReported: true, charge: null } },
  sinceYouLeft: { messages: 0, cards: 0, decisions: 0 }, revision: 3,
};
async function fakeApi(path: string) {
  if (path === "/api/groups/proj1/project") return PROJECT;
  if (path.startsWith("/api/groups/proj1/requests?")) return fixture.requestPage(path);
  if (path === "/api/memory/status") return { scopes: [{ id: "scope-room-proj1", kind: "room", ownerKey: "proj1" }] };
  if (path === "/api/memory/action") return { records: [] };
  return {};
}
vi.mock("@/state/store", async (original) => ({
  ...(await original<typeof import("../state/store")>()),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch, refreshInstances: vi.fn(async () => {}), refreshAfterKey: vi.fn() }),
  useStoreActions: () => ({ dispatch: fixture.dispatch }),
  useStoreSelector: (select: (state: AppState) => unknown) => select(fixture.state),
  useStoreSnapshot: () => () => fixture.state,
  api: vi.fn(fakeApi),
}));
vi.mock("./CallControls", () => ({ CallBarStrip: () => null, GroupCallButton: () => null, CallOverlaySlot: () => null, CallOverlay: () => null, CallButton: () => null, CallStatus: () => null }));
vi.mock("./ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./PendingApprovalQueue", () => ({ PendingApprovalQueue: () => null }));
vi.mock("./PushToTalk", () => ({ PushToTalk: () => null, browserPushToTalkFacts: () => ({}) }));
const { GroupView } = await import("./GroupView");

const bot = (id: string, name: string) => ({ id, name, threadId: `t-${id}`, color: "blue", title: name, description: "", notifications: false, unread: false, activity: "idle", busy: false, tasks: [], modelSelection: { instanceId: "engine", model: "m" }, messages: [] }) as unknown as Bot;
const project = (): Group => ({
  id: "proj1", name: "Lighthouse Books", threadId: "room-main", memberIds: ["sable", "karl"], defaultResponder: { kind: "member", botId: "sable" },
  bulletin: "A world bible.", unread: false, setupCompletedAt: 1, messages: [], section: "", createdAt: 1, cwd: "/fixture/Books/Lighthouse",
  channelProject: { goal: "A world bible.", status: "active" },
  // served order: newest first, Main (the oldest) last (shared/project.ts)
  tasks: [
    { threadId: "room-t4", title: "Cover brief", createdAt: 5, projectStatus: "working" },
    { threadId: "room-t3", title: "Launch date", createdAt: 4, projectStatus: "waiting" },
    { threadId: "room-t2", title: "Short drama outline", createdAt: 3, projectStatus: "waiting" },
    { threadId: "room-t1", title: "Bible fixes", createdAt: 2, projectStatus: "done" },
    { threadId: "room-main", title: "Chat", createdAt: 1 },
  ],
} as unknown as Group);

let restore: () => void;
beforeAll(() => {
  restore = installDOMHarness();
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value() {} });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value() {} });
});
afterAll(() => { restore(); Reflect.deleteProperty(HTMLElement.prototype, "scrollTo"); Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView"); });
beforeEach(() => {
  vi.clearAllMocks(); localStorage.clear(); resetProjectTabsForTest();
  fixture.requestPage = () => ({ requests: [{ id: "request-1", verb: "ask", state: "queued", toBotId: "karl" }] });
  window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { headers: { "Content-Type": "application/json" } })));
  fixture.state = { ...initialState, bots: [bot("sable", "Sable"), bot("karl", "Karl")], groups: [project()], instances: [],
    config: { features: { projectsLead: true, roomsQueue: true } } as unknown as AppState["config"] };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const flush = async () => { for (let i = 0; i < 8; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const open = async () => { mount(h(GroupView, { group: fixture.state.groups[0] })); await flush(); };
const panel = () => document.querySelector<HTMLElement>('aside[aria-label="Side panel"]');
const body = () => panel()?.querySelector<HTMLElement>('[role="tabpanel"]') ?? null;
const tab = (name: string) => [...(panel()?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [])].find((el) => el.textContent?.trim() === name);
// a thread row (or a queued hand-off row) by its title: the innermost panel button/div holding a span with that title and a line under it
const row = (title: string) => [...(body()?.querySelectorAll<HTMLElement>("button, div") ?? [])]
  .filter((el) => [...el.querySelectorAll("span")].some((span) => span.textContent === title) && el.querySelector("small, span + span")).pop();
const LABEL: Record<string, string> = { waiting: "Waiting for you", working: "Working", queued: "Queued", idle: "Idle", done: "Done" };
const dot = (el: HTMLElement | undefined) => el?.querySelector<HTMLElement>("[data-status]")?.dataset.status;
const group = (label: string) => body()?.querySelector<HTMLElement>(`section[aria-label="${label}"]`) ?? null;

describe("RB1 Threads | Context is one segmented control wired to its panel", () => {
  it("each tab controls the panel, the panel is labelled by the selected tab, and Context switches it", async () => {
    await open();
    expect(panel(), "the side panel").not.toBeNull();
    const threads = tab("Threads"), context = tab("Context");
    expect(threads?.getAttribute("aria-controls"), "Threads names the panel it controls").toBe(body()?.id);
    expect(context?.getAttribute("aria-controls"), "Context names the panel it controls").toBe(body()?.id);
    expect(body()?.id, "the panel has an id").toBeTruthy();
    expect(body()?.getAttribute("aria-labelledby"), "the panel is labelled by Threads").toBe(threads?.id);
    await act(async () => { context?.click(); }); await flush();
    expect(tab("Context")?.getAttribute("aria-selected")).toBe("true");
    expect(body()?.getAttribute("aria-labelledby"), "the panel is labelled by Context once it is selected").toBe(tab("Context")?.id);
  });
});

describe("RB6 a hand-off that did not finish says so on its thread", () => {
  it("stays under Idle, its line and the crumb read Did not finish, and a plain idle thread still reads Idle", async () => {
    const group = fixture.state.groups[0]!;
    const tasks = group.tasks!.map((task) => task.threadId === "room-t4" ? { ...task, projectStatus: "idle", projectUnfinished: true } : task.threadId === "room-t3" ? { ...task, projectStatus: "idle" } : task);
    fixture.state = { ...fixture.state, groups: [{ ...group, tasks, threadId: "room-t4" } as unknown as Group] };
    await open();
    const line = (title: string) => row(title)?.querySelector("small")?.textContent;
    expect(line("Cover brief")).toBe("Did not finish");
    expect(line("Launch date")).toBe("Idle");
    expect(body()?.querySelector('section[aria-label="Idle"]')?.textContent).toContain("Cover brief");
    expect(document.querySelector('nav[aria-label="Where you are"]')?.textContent).toContain("Cover brief· Did not finish");
  });
});

describe("RB2 New thread is an icon plus the words, and starts a thread", () => {
  it("names itself New thread with an icon, not a typed plus glyph", async () => {
    await open();
    const add = [...(body()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((el) => /New thread/.test(el.textContent ?? ""));
    expect(add, "the New thread button").toBeTruthy();
    expect(add!.textContent?.trim(), "its name is the words only").toBe("New thread");
    expect(add!.querySelector("svg"), "its plus is an icon").not.toBeNull();
    await act(async () => { add!.click(); }); await flush();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "newGroupTask", groupId: "proj1" });
  });
});

describe("RB3 Main leads with the lead's face and is current while open", () => {
  it("shows the lead's avatar, no status dot, the lead's name in its line, and aria-current", async () => {
    await open();
    const main = row("Main");
    expect(main, "the Main row").toBeTruthy();
    expect(main!.querySelector('[aria-label="Sable"], [data-bot-avatar="sable"]'), "the lead's face").not.toBeNull();
    expect(dot(main), "Main has no status dot").toBeUndefined();
    expect(main!.textContent).toContain("Sable · where you talk to the project");
    expect(main!.getAttribute("aria-current")).toBe("true");
    expect(row("Launch date")?.getAttribute("aria-current"), "a thread that is not open is not current").toBeNull();
  });
  it("RB3b the open row, and only it, carries the selected background (design B5)", async () => {
    await open();
    expect(row("Main")?.getAttribute("aria-current"), "Main is the open row").toBe("true");
    expect(row("Main")?.className, "the current row carries the selected background").toContain("bg-(--sel)");
    expect(row("Launch date")?.className, "a row that is not open has no selected background").not.toContain("bg-(--sel)");
  });
});

describe("RB4 every other row leads with one status dot of its group's status", () => {
  it("waiting, working, done and the queued hand-off each carry their own dot", async () => {
    await open();
    const want: Array<[string, string]> = [["Launch date", "waiting"], ["Short drama outline", "waiting"], ["Cover brief", "working"], ["Bible fixes", "done"], ["Handed work to Karl", "queued"]];
    for (const [title, status] of want) {
      const el = row(title);
      expect(el, `row ${title}`).toBeTruthy();
      expect(el!.querySelectorAll("[data-status]"), `${title} has one dot`).toHaveLength(1);
      expect(dot(el), `${title} dot`).toBe(status);
      expect(el!.closest("section")?.getAttribute("aria-label"), `${title} sits in its group`).toBe(LABEL[status]);
    }
    await act(async () => { row("Bible fixes")!.click(); }); await flush();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "switchGroupTask", groupId: "proj1", threadId: "room-t1" });
  });
});

describe("RB5 a group heading is its label and a separate count badge", () => {
  it("counts the rows under it, and the waiting badge is the amber one", async () => {
    await open();
    for (const [status, label, count] of [["waiting", "Waiting for you", 2], ["working", "Working", 1], ["queued", "Queued", 1], ["done", "Done", 1]] as const) {
      const section = group(label);
      expect(section, `group ${status}`).not.toBeNull();
      const heading = section!.querySelector("h3");
      const badge = heading?.querySelector<HTMLElement>("[data-count]");
      expect(badge?.textContent, `${status} count badge`).toBe(String(count));
      expect(heading?.textContent?.replace(badge?.textContent ?? "", "").trim(), `${status} label`).toBe(label);
      expect(section!.querySelectorAll("[data-status]"), `${status} rows, one dot each`).toHaveLength(count);
      expect(badge?.dataset.count, `${status} badge tone`).toBe(status === "waiting" ? "waiting" : "plain");
    }
  });
});
