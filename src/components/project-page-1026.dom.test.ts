// @vitest-environment jsdom
// q1026-proj-ui witnesses (1.0.26 projects overhaul, prototype PROJECTS-PROTOTYPE-1209 + MAIN-RULING D6/D4-revised):
// the real GroupView for a project, mounted as the app mounts it. Only external I/O (the api boundary, answering in the
// shapes the server routes return), the call surfaces and the chat header are replaced.
// W1 the project page is one header row + chat + a Threads | Context panel, with no Board / Overview / Activity tab and
//    no strip / Details drop-down; W2 the gear opens one settings dialog (General, Members, Memory, Usage, Advanced);
// W3 Memory lists the project partition's memories (room scope of the project's channel) and Forget sends the
//    record forget and the memory leaves the list; W4 Context shows the instructions, the folder that saves and the memory.
// W6 Delete in settings goes through the room's typed-name confirmation with its deletion preview and promises nothing
//    the server does not do; W7 New project is the prototype's one step (What's it for?, Sources, Starts with, Create).
// W8 (ledger P02) with roomsQueue off the project page is not available, and the project channel shows its chat: no
//    Overview | Chat tabs and no old project home, even when Overview was the remembered tab.
// W9 (Astra :19668) Context > Files names the project's work folder, the one New project saves to, when the channel has none.
// W10 (ledger P02, Astra :19718) no route opens the retired Details modal for a project: neither the header's Details
//    button nor the ... menu's "Channel details", with roomsQueue off or before setup is done; a plain channel keeps both.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { initialState, type AppState, type Bot, type Group } from "../state/store";
import { asAnswer } from "../state/answer-tag";
import { resetProjectTabsForTest, saveProjectTab } from "../lib/project-tab";
import { refreshProject } from "../lib/use-project";
import { projectEvents } from "../lib/project-events";

type Call = { path: string; body: Record<string, unknown> | null };
const fixture = vi.hoisted(() => ({
  state: {} as AppState, dispatch: vi.fn(), calls: [] as Call[],
  memories: [] as Array<Record<string, unknown>>,
  project: null as Record<string, unknown> | null,
  requestPage: (_path: string) => ({ requests: [] }) as unknown,
}));
const PROJECT = {
  lifecycle: "open", settings: { groupId: "proj1", mode: "ongoing", leadBotId: "sable", parts: {}, runState: "running", closedAt: null, endedAt: null, revision: 3, workProfile: "auto-in-roots", parallelCards: 3 },
  brief: null, goal: null, budgets: [], strip: { line: "", needsYou: 0, usage: { workMs: 0, input: 0, output: 0, tokensReported: true, charge: null } },
  sinceYouLeft: { messages: 0, cards: 0, decisions: 0 }, revision: 3,
};
const { api: realApi } = await vi.importActual<typeof import("../state/store")>("../state/store");
async function fakeApi(path: string, init?: { method?: string; body?: string }) {
  const body = init?.body ? JSON.parse(init.body) as Record<string, unknown> : null;
  fixture.calls.push({ path, body });
  if (path === "/api/groups/proj1" && init?.method === "PATCH") {
    const group = asAnswer({ ...fixture.state.groups[0], ...body });
    return asAnswer({ group });
  }
  if (path === "/api/groups/proj1/project") return fixture.project ?? PROJECT;
  if (path.startsWith("/api/groups/proj1/requests?")) return fixture.requestPage(path);
  if (path === "/api/memory/status") return { scopes: [{ id: "scope-room-other", kind: "room", ownerKey: "other" }, { id: "scope-room-proj1", kind: "room", ownerKey: "proj1" }] };
  if (path === "/api/memory/action" && body?.action === "list") return { records: body.scopeId === "scope-room-proj1" ? fixture.memories.filter((row) => !body.query || String(row.text).toLowerCase().includes(String(body.query).toLowerCase())) : [{ id: "foreign", version: 1, text: "FOREIGN ROOM MEMORY" }] };
  if (path === "/api/projects/new-options") return { members: [{ id: "karl", name: "Karl" }, { id: "sable", name: "Sable" }], chief: { id: "sable", name: "Sable" } };
  if (path === "/api/projects" && init?.method === "POST") { const group = asAnswer({ id: "proj-new", name: "Lisbon book launch", memberIds: ["sable"] }); return asAnswer({ group }); }
  if (path === "/api/memory/action" && body?.action === "forget") { fixture.memories = fixture.memories.filter((row) => row.id !== body.id); return { ok: true }; }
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
const { default: NewProjectDialog } = await import("./NewProjectDialog");

const bot = (id: string, name: string) => ({ id, name, threadId: `t-${id}`, color: "blue", title: name, description: "", notifications: false, unread: false, activity: "idle", busy: false, tasks: [], modelSelection: { instanceId: "engine", model: "m" }, messages: [] }) as unknown as Bot;
const project = (): Group => ({
  id: "proj1", name: "Lighthouse Books", threadId: "room-main", memberIds: ["sable", "karl"], defaultResponder: { kind: "member", botId: "sable" },
  bulletin: "A world bible for a story series.\n\nKarl edits.", unread: false, setupCompletedAt: 1, messages: [], section: "", createdAt: 1, cwd: "/fixture/Books/Lighthouse",
  channelProject: { goal: "A world bible for a story series.", status: "active" },
  // Served order: the server prepends a new or moved-in thread (server/store.ts:3433,3492), so Main, the oldest, is last (shared/project.ts:56).
  tasks: [{ threadId: "room-t2", title: "Short drama outline", createdAt: 3, projectStatus: "waiting" }, { threadId: "room-t1", title: "Bible fixes", createdAt: 2, projectStatus: "done" }, { threadId: "room-main", title: "Chat", createdAt: 1 }],
} as unknown as Group);

let restore: () => void;
beforeAll(() => {
  restore = installDOMHarness();
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value() {} });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value() {} });
});
afterAll(() => { restore(); Reflect.deleteProperty(HTMLElement.prototype, "scrollTo"); Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView"); });
beforeEach(() => {
  vi.clearAllMocks(); localStorage.clear(); resetProjectTabsForTest(); fixture.calls = []; fixture.project = null;
  fixture.requestPage = () => ({ requests: [] });
  fixture.memories = [
    { id: "m1", version: 4, scopeId: "scope-room-proj1", kind: "fact", text: "The wiki uses plain-text cross-references.", assertion: "owner-statement", state: "active", ownerPinned: false, validFrom: 1, validTo: null, chat: { threadId: "room-main", name: "Main" }, bot: null, scopeKind: "room" },
    { id: "m2", version: 2, scopeId: "scope-room-proj1", kind: "fact", text: "Canon fixes go in world/CHANGES.md first.", assertion: "assistant-inference", state: "active", ownerPinned: false, validFrom: 1, validTo: null, chat: { threadId: "room-t1", name: "Bible fixes" }, bot: { id: "karl", name: "Karl" }, scopeKind: "room" },
  ];
  window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { headers: { "Content-Type": "application/json" } })));
  const group = project();
  fixture.state = { ...initialState, bots: [bot("sable", "Sable"), bot("karl", "Karl (Developmental Editor)"), bot("boris", "Boris")], groups: [group], instances: [],
    config: { features: { projectsLead: true, roomsQueue: true } } as unknown as AppState["config"] };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const flush = async () => { for (let i = 0; i < 8; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const open = async () => { mount(h(GroupView, { group: fixture.state.groups[0] })); await flush(); };
// text is trimmed: a thread row leads with a face or a dot (q1026-rightbarui), whose markup is whitespace only
const button = (name: string | RegExp, root: ParentNode = document) => [...root.querySelectorAll<HTMLButtonElement>("button")].find((el) => typeof name === "string" ? el.textContent?.trim() === name || el.getAttribute("aria-label") === name : name.test(el.textContent?.trim() ?? ""));
const click = async (el: HTMLElement | undefined) => { expect(el, "control to press").toBeTruthy(); await act(async () => { el!.click(); }); await flush(); };
const panel = () => document.querySelector<HTMLElement>('aside[aria-label="Side panel"]');
// Opens Context when the page has one; a page without it fails at the witness's own behavioural expect instead of here.
const openContext = async () => { const tab = panel() ? button("Context", panel()!) : undefined; if (tab) { await act(async () => { tab.click(); }); await flush(); } };
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Project settings"]');
// Presses a control when the page has it; a page without it fails at the witness's own behavioural expect instead of here.
const press = async (el: HTMLElement | undefined) => { if (el) { await act(async () => { el.click(); }); await flush(); } };
const openSettings = async () => {
  await press(button("Project settings"));
  await vi.waitFor(() => { if (!dialog()) throw new Error("no dialog yet"); }, { timeout: 3000 }).catch(() => {});
};
const settingsTab = async (name: string) => { const nav = dialog()?.querySelector("nav"); await press(nav ? button(name, nav) : undefined); };

describe("W1 the project page: one header row, the chat, Threads | Context", () => {
  const queued = { id: "request-1", verb: "ask", state: "queued", toBotId: "sable" };
  const refreshRequests = async () => { await act(async () => projectEvents.replayGap()); await flush(); };

  it("keeps genuine queued hand-offs when no row in the response can be read", async () => {
    fixture.requestPage = () => ({ requests: [queued] });
    await open();
    expect(panel()?.textContent).toContain("Handed work to Sable");
    fixture.requestPage = () => ({ requests: [{ id: "r" }] });
    await refreshRequests();
    expect(panel()?.textContent).toContain("Handed work to Sable");

    fixture.requestPage = () => ({ requests: [] });
    await refreshRequests();
    expect(panel()?.textContent).not.toContain("Queued");
  });

  it("renders the valid hand-off only when a response contains a bogus teammate", async () => {
    fixture.requestPage = () => ({ requests: [queued, { ...queued, id: "", toBotId: {} }] });
    await open();
    expect(panel()?.textContent).toContain("Handed work to Sable");
    expect(panel()?.textContent).not.toContain("Handed work to a teammate");
  });

  it("shows a later hand-off when a full page ends with an unusable request ID", async () => {
    const notes = Array.from({ length: 99 }, (_, index) => ({ ...queued, id: `note-${index}`, verb: "owner_send" }));
    fixture.requestPage = (path) => new URLSearchParams(path.split("?")[1]).get("after") === "note-98"
      ? { requests: [queued] }
      : { requests: [...notes, { verb: "owner_send", state: "queued", toBotId: null }] };
    await open();
    expect(panel()?.textContent).toContain("Handed work to Sable");
  });

  it("clears the cancelled hand-off after retrying a truncated final refresh in an idle room", async () => {
    fixture.requestPage = () => ({ requests: [queued] });
    await open();
    expect(panel()?.textContent).toContain("Handed work to Sable");

    const fetch = vi.mocked(globalThis.fetch);
    const readQueue = vi.fn()
      .mockResolvedValueOnce(new Response('{"requests":[', { headers: { "Content-Type": "application/json" } }))
      .mockResolvedValueOnce(Response.json({ requests: [] }));
    fetch.mockImplementation(async (path) => String(path).startsWith("/api/groups/proj1/requests?")
      ? readQueue()
      : new Response("{}", { status: 404 }));
    fixture.requestPage = () => realApi("/api/groups/proj1/requests?open=1&limit=100");

    await act(async () => {
      projectEvents.replayGap();
      await Promise.resolve();
    });
    expect(panel()?.textContent).toContain("Handed work to Sable");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)); });
    expect(panel()?.textContent).not.toContain("Queued");
    expect(readQueue).toHaveBeenCalledTimes(2);
  });

  it("has no Board, Overview or Activity tab and no strip, and shows the Threads panel with Main first", async () => {
    await open();
    const tabs = [...document.querySelectorAll('[role="tab"]')].map((el) => el.textContent?.trim());
    for (const gone of ["Board", "Overview", "Activity", "Files", "Memory"]) expect(tabs, `old tab ${gone}`).not.toContain(gone);
    expect(document.querySelector('[aria-label="Usage details"]'), "the old strip").toBeNull();
    expect(document.querySelector('[aria-label="Project views"]'), "the old tab bar").toBeNull();
    expect(document.querySelectorAll("h1")).toHaveLength(1);
    expect(document.querySelector("h1")!.textContent).toBe("Lighthouse Books");
    expect(panel(), "the side panel").not.toBeNull();
    expect([...panel()!.querySelectorAll('[role="tab"]')].map((el) => el.textContent)).toEqual(["Threads", "Context"]);
    const rows = [...panel()!.querySelectorAll('[role="tabpanel"] button')].map((el) => el.textContent?.trim() ?? "");
    expect(rows[1]).toMatch(/^Main/);
    expect(rows.findIndex((row) => row.startsWith("Short drama outline"))).toBeLessThan(rows.findIndex((row) => row.startsWith("Bible fixes")));
    await click(button("Bible fixes", panel()!) ?? button(/^Bible fixes/, panel()!));
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "switchGroupTask", groupId: "proj1", threadId: "room-t1" });
    expect(document.querySelector('[aria-label="Details for Lighthouse Books"]'), "the old Details button").toBeNull();
    expect(document.querySelector('[aria-label="Find in conversation"]'), "find kept in the one header row").not.toBeNull();
  });
});

describe("W2 the gear opens one project settings dialog", () => {
  it("lists General, Members, Memory, Usage and Advanced, and General saves name and instructions to the channel", async () => {
    await open();
    await openSettings();
    expect([...(dialog()?.querySelectorAll("nav button") ?? [])].map((el) => el.textContent), "one settings dialog with its sections").toEqual(["General", "Members", "Memory", "Usage", "Advanced"]);
    const name = dialog()!.querySelector<HTMLInputElement>("#project-settings-name")!;
    expect(name.value).toBe("Lighthouse Books");
    // Save with nothing edited writes nothing: another device's newer name or instructions stay (1.0.27).
    const saves = () => fixture.calls.filter((call) => call.path === "/api/groups/proj1");
    await click(button("Save", dialog()!));
    expect(saves()).toEqual([]);
    const was = "A world bible for a story series.\n\nKarl edits.";
    const body = { name: "Lighthouse Library", bulletin: `${was}\n\nMay checks.` };
    const type = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!;
      await act(async () => { setter.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true })); });
    };
    await type(name, body.name);
    await type(dialog()!.querySelector<HTMLTextAreaElement>("#project-settings-instructions")!, body.bulletin);
    await click(button("Save", dialog()!));
    expect(saves()).toEqual([{ path: "/api/groups/proj1", body: { ...body, expectedBulletin: was } }]);
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "groupPatched", group: { id: "proj1", ...body } }));
  });
});

describe("W3 Memory shows the project partition and Forget removes a memory", () => {
  it("lists only this project's memories with where they came from, and Forget sends the record forget", async () => {
    await open();
    await openSettings();
    await settingsTab("Memory");
    const list = () => dialog()?.querySelector('ul[aria-label="Memory"]');
    expect({ listsProject: (list()?.textContent ?? "").includes("The wiki uses plain-text cross-references."), listsOtherRoom: (dialog()?.textContent ?? "").includes("FOREIGN ROOM MEMORY") }, "Memory lists only this project's memories").toEqual({ listsProject: true, listsOtherRoom: false });
    expect(list()!.textContent).toContain("Karl, in Bible fixes");
    expect(dialog()!.textContent).not.toContain("FOREIGN ROOM MEMORY");
    const row = [...list()!.querySelectorAll("li")].find((li) => li.textContent?.includes("Canon fixes"))!;
    await click(button("Forget", row));
    expect(fixture.calls.some((call) => call.body?.action === "forget" && call.body.kind === "record" && call.body.id === "m2" && call.body.revision === 2)).toBe(true);
    expect(list()!.textContent).not.toContain("Canon fixes");
    expect(dialog()!.textContent).toContain("Memory forgotten. Recalled information that depends on it has been cleared.");
  });
});

describe("W4 Context: instructions, the folder that saves, memory", () => {
  it("shows the first instructions line, the project folder labelled Saves here, and the memory count", async () => {
    await open();
    await openContext();
    const text = panel()?.textContent ?? "";
    expect(text, "Context shows the first instructions line").toContain("A world bible for a story series.");
    expect(text).not.toContain("Karl edits.");
    expect(text).toContain("Lighthouse");
    expect(text).toContain("Saves here");
    expect(text).toContain("Memory · 2");
  });
});

describe("W5 Make lead changes the project's lead (settings.leadBotId), which routes replies", () => {
  it("sends the project settings lead patch with the current revision, not a channel default-responder patch", async () => {
    await open();
    await openSettings();
    await settingsTab("Members");
    const row = [...(dialog()?.querySelectorAll("div") ?? [])].find((el) => el.textContent?.startsWith("Karl (Developmental Editor)") && el.querySelector("button"));
    await press(row ? button("Make lead", row) : undefined);
    const lead = fixture.calls.find((call) => call.path === "/api/groups/proj1/project/settings");
    expect(lead?.body, "the lead patch").toEqual({ expectedRevision: 3, leadBotId: "karl" });
    expect(fixture.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "patchGroup", patch: expect.objectContaining({ defaultResponder: expect.anything() }) }));
  });
});

describe("W2b General saves what the owner typed", () => {
  it("an edited name and instructions are what the save sends", async () => {
    await open();
    await openSettings();
    const type = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!;
      await act(async () => { setter.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true })); });
    };
    const name = dialog()?.querySelector<HTMLInputElement>("#project-settings-name");
    const instructions = dialog()?.querySelector<HTMLTextAreaElement>("#project-settings-instructions");
    if (name) await type(name, "Lighthouse Series");
    if (instructions) await type(instructions, "Keep the bible consistent.");
    const box = dialog();
    await press(box ? button("Save", box) : undefined);
    expect(fixture.calls).toContainEqual({ path: "/api/groups/proj1", body: { name: "Lighthouse Series", bulletin: "Keep the bible consistent.", expectedBulletin: "A world bible for a story series.\n\nKarl edits." } });
  });
});

describe("W6 Delete from project settings uses the deletion preview and the typed-name confirmation", () => {
  it("opens the room's ConfirmDelete with its preview, promises no memory purge, and deletes only after the name is typed", async () => {
    await open();
    await openSettings();
    const box = dialog();
    await press(box ? button("Delete…", box) : undefined);
    const confirm = document.querySelector<HTMLElement>('[role="dialog"][aria-labelledby="confirm-delete-title"]');
    expect(confirm, "the typed-name delete confirmation").not.toBeNull();
    expect(dialog(), "settings closed under the confirmation").toBeNull();
    expect(fixture.calls.some((call) => call.path === "/api/deletion-preview?groupId=proj1"), "the deletion preview was asked").toBe(true);
    expect(document.body.textContent, "no promise the server does not keep").not.toMatch(/project memory/i);
    expect(fixture.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "deleteGroup" }));
    const input = confirm!.querySelector<HTMLInputElement>("input")!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => { setter.call(input, "Lighthouse Books"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    await click(button(/^Delete /, confirm!));
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "deleteGroup", groupId: "proj1" });
  });
});

describe("W7 New project is one step: What's it for?, Sources, Starts with, Create project", () => {
  it("creates a chat-mode project led by one bot, named from what it is for, saving in the picked folder", async () => {
    const pickFolder = vi.fn(async () => "/fixture/Books/Lisbon");
    vi.stubGlobal("muragebox", { pickFolder });
    const onClose = vi.fn();
    mount(h(NewProjectDialog, { onClose }));
    await flush();
    const form = document.querySelector<HTMLFormElement>("#project-new-form")!;
    const labels = [...form.querySelectorAll("label, legend")].map((el) => el.textContent ?? "");
    expect(labels.some((text) => text.startsWith("What's it for?")), "What's it for? field").toBe(true);
    expect(form.querySelector('input[type="date"], input[type="number"], select, input[type="checkbox"]'), "no deadline, budget, mode, member or goal controls").toBeNull();
    expect(form.textContent).toContain("Sable answers");
    expect(form.textContent).toContain("Add more bots later");
    await click(button("Add folder", form));
    expect(form.textContent).toContain("/fixture/Books/Lisbon");
    expect(form.textContent).toContain("Saves here");
    const what = form.querySelector<HTMLInputElement>("input")!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => { setter.call(what, "Plan the Lisbon book launch"); what.dispatchEvent(new Event("input", { bubbles: true })); });
    await click(button("Create project"));
    const created = fixture.calls.find((call) => call.path === "/api/projects");
    expect(created?.body, "the create body").toMatchObject({ purpose: "Plan the Lisbon book launch", name: "Lisbon book launch", mode: "chat", members: ["sable"], leadBotId: "sable", folder: "/fixture/Books/Lisbon" });
    expect(created?.body).not.toHaveProperty("goal");
    const sent = fixture.dispatch.mock.calls.map(([action]) => action as { type: string; group?: { id: string }; id?: string });
    const patched = sent.findIndex((action) => action.type === "groupPatched" && action.group?.id === "proj-new");
    expect(patched, "the created room enters the store").toBeGreaterThanOrEqual(0);
    expect(sent.findIndex((action) => action.type === "select" && action.id === "proj-new"), "then it is opened").toBeGreaterThan(patched);
    expect(onClose).toHaveBeenCalled();
  });
});

describe("W8 (P02) with roomsQueue off a project channel shows no Overview tab and no old project home", () => {
  it("opens on the chat even when Overview was the remembered tab", async () => {
    fixture.state = { ...fixture.state, config: { features: { projectsLead: true, roomsQueue: false } } as unknown as AppState["config"] };
    saveProjectTab("proj1", "overview");
    await open();
    const tabs = [...document.querySelectorAll('[role="tab"]')].map((el) => el.textContent?.trim());
    expect(tabs, "the old Overview | Chat tabs").not.toContain("Overview");
    expect(document.querySelector("#project-goal-heading, #project-status-heading, #project-team-heading"), "the old project home").toBeNull();
    expect(document.querySelector('[data-testid="chat-scroll"]'), "the chat").not.toBeNull();
  });
});

describe("W9 Context > Files names the folder the project saves to", () => {
  it("shows the project's work folder, not 'No shared folder', when the channel has no folder of its own", async () => {
    fixture.project = { ...PROJECT, settings: { ...PROJECT.settings, workRoots: [{ path: "/fixture/Books/Lisbon", dev: "1", ino: "2" }] } };
    const group = { ...fixture.state.groups[0], cwd: undefined } as Group;
    fixture.state = { ...fixture.state, groups: [group] };
    // The project read is held per project for the app's life (use-project.ts); re-read it as a project event would.
    await act(async () => { await refreshProject("proj1"); });
    await open();
    await openContext();
    // One behavioural read: on a build without Context > Files this is the line that fails, not a missing control.
    const files = document.querySelector<HTMLElement>('aside[aria-label="Side panel"] section[aria-label="Files"]')?.textContent ?? "";
    expect({ namesWorkFolder: files.includes("Lisbon"), saysNoSharedFolder: files.includes("No shared folder") }, "Context > Files names the work folder").toEqual({ namesWorkFolder: true, saysNoSharedFolder: false });
  });
  it("names the work folder in Files' own path box when the channel's folder is a different one", async () => {
    fixture.project = { ...PROJECT, settings: { ...PROJECT.settings, workRoots: [{ path: "/fixture/Books/Lisbon", dev: "1", ino: "2" }] } };
    await act(async () => { await refreshProject("proj1"); });
    await open();
    await openContext();
    const box = document.querySelector<HTMLElement>('aside[aria-label="Side panel"] section[aria-label="Files"] div[title]');
    expect(box?.getAttribute("title"), "the folder Files names").toBe("/fixture/Books/Lisbon");
  });
});

describe("W10 (P02) the Details modal is not reachable for a project from any header route", () => {
  const rows: Array<{ name: string; features: Record<string, boolean>; patch: Record<string, unknown>; project: boolean }> = [
    { name: "project, roomsQueue off", features: { projectsLead: true, roomsQueue: false }, patch: {}, project: true },
    { name: "project, setup not done", features: { projectsLead: true, roomsQueue: true }, patch: { setupCompletedAt: null }, project: true },
    { name: "plain channel keeps Details", features: { projectsLead: true, roomsQueue: false }, patch: { channelProject: undefined }, project: false },
  ];
  for (const row of rows) {
    it(row.name, async () => {
      const group = { ...fixture.state.groups[0], ...row.patch } as Group;
      fixture.state = { ...fixture.state, groups: [group], config: { features: row.features } as unknown as AppState["config"] };
      await open();
      await click(button("More actions for Lighthouse Books"));
      const menu = document.querySelector<HTMLElement>('[role="menu"][aria-label="More actions for Lighthouse Books"]');
      expect(menu, "the ... menu").not.toBeNull();
      expect(button(/^Delete /, menu!), "the menu still deletes").toBeTruthy();
      const routes = [button("Details for Lighthouse Books"), button("Channel details", menu!)].filter(Boolean);
      expect(routes.length, "header routes to the Details modal").toBe(row.project ? 0 : 2);
    });
  }
});

// W11 (ledger P09 D10d, prototype searchPop): "Search this project" in the header finds this project's threads, its
// messages (the message search limited to this project's channel, chats view) and its memories; a hit opens its thread.
describe("W11 Search this project", () => {
  const searches: string[] = [];
  beforeEach(async () => {
    searches.length = 0;
    const { api } = await import("@/state/store");
    vi.mocked(api).mockImplementation(async (path: string, init?: RequestInit) => {
      if (!path.startsWith("/api/search")) return fakeApi(path, init as { method?: string; body?: string });
      searches.push(path);
      const params = new URLSearchParams(path.split("?")[1]);
      // The route answers the whole desktop unless asked for this project's channel in the chats view, and the channel filter
      // also answers a member's own desk thread (server/chat-list.ts place.groupId), which is not one of the project's threads.
      const scoped = params.get("view") === "chats" && params.get("group") === "proj1";
      const hits = scoped ? [{ threadId: "room-t1", messageId: "x1", snippet: "Canon rename for the faction" }, { threadId: "t-sable", messageId: "x2", snippet: "Canon draft on Sable's own desk" }] : [{ threadId: "t-boris", messageId: "x9", snippet: "Canon notes in Boris's own chat" }];
      return { hits: hits.filter((hit) => hit.snippet.toLowerCase().includes(String(params.get("q")).toLowerCase())) };
    });
  });
  afterEach(async () => { const { api } = await import("@/state/store"); vi.mocked(api).mockImplementation(fakeApi as never); });
  const search = async (value: string) => {
    const input = document.querySelector<HTMLInputElement>('header input[aria-label="Search this project"]');
    if (input) { const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!; await act(async () => { setter.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); }); await flush(); }
  };
  const results = () => [...document.querySelectorAll<HTMLElement>('[role="listbox"][aria-label="Search results"] button, [role="listbox"][aria-label="Search results"] p')].map((el) => el.textContent?.trim());

  // One behaviour per case, so a build without the box fails each case at its own expect (NEW-ENTRY-POINT base RED, :19558).
  it("lists this project's message and memory hits and nothing from other chats or members' desks", async () => {
    await open();
    await search("canon");
    expect(results(), "the project's hits").toEqual(["Canon rename for the factionIn Bible fixes", "Canon fixes go in world/CHANGES.md first.Memory"]);
  });

  it("a hit opens its thread", async () => {
    await open();
    await search("canon");
    await press(button(/^Canon rename for the faction/));
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "switchGroupTask", groupId: "proj1", threadId: "room-t1" });
  });

  it("finds a thread by its title", async () => {
    await open();
    await search("drama");
    expect(results(), "the thread hit").toEqual(["Short drama outlineThread"]);
  });

  it("says when nothing matches", async () => {
    await open();
    await search("zzqx");
    expect(results(), "the empty result").toEqual(["No matches in this project"]);
  });
});

// W12 (ledger P09 D10e, P01 prototype, design 4.2): Main of a new project shows "Good first steps for this project", three
// starters made from what it is for with no model call; a tap sends it as the owner's message in Main. Guards G12c/G12d:
// they go once the owner has said anything, and a thread other than Main has none.
describe("W12 starters on Main of a new project", () => {
  const starters = () => [...document.querySelectorAll('section[aria-label="Good first steps for this project"] button')].map((el) => el.textContent);
  const withMessages = (threadId: string, messages: Array<{ role: string; text: string }>) => {
    const group = { ...fixture.state.groups[0], threadId, messages: messages.map((row, index) => ({ id: `w12-${index}`, kind: "text", createdAt: index + 1, ...row })) } as unknown as Group;
    fixture.state = { ...fixture.state, groups: [group] };
  };
  it("lists the three starters, the first made from what the project is for", async () => {
    await open();
    expect(starters(), "the starters").toEqual(["Make a plan for: A world bible for a story series.", "Look through the sources and tell me what is there", "Remember the key dates for this project"]);
  });
  it("a tap sends the starter as the owner's message in Main", async () => {
    await open();
    await press(button("Look through the sources and tell me what is there"));
    expect(fixture.dispatch.mock.calls.map(([action]) => action).filter((action) => (action as { type: string }).type === "sendGroup"), "the send").toEqual([
      expect.objectContaining({ type: "sendGroup", groupId: "proj1", text: "Look through the sources and tell me what is there", threadId: "room-main", mode: "chat" })]);
  });
  it("G12c stay after the lead's greeting and go once the owner has said anything", async () => {
    withMessages("room-main", [{ role: "bot", text: "Ready. Pick a first step." }]);
    await open();
    const greeted = starters().length;
    cleanup();
    withMessages("room-main", [{ role: "bot", text: "Ready. Pick a first step." }, { role: "user", text: "Start with the map." }]);
    await open();
    expect({ greeted, afterOwner: starters().length }, "shown after a bot line only, gone after the owner's").toEqual({ greeted: 3, afterOwner: 0 });
  });
  it("W12e a second tap does not send the starter again", async () => {
    await open();
    const chip = button("Remember the key dates for this project");
    await press(chip);
    await press(chip);
    expect(fixture.dispatch.mock.calls.filter(([action]) => (action as { type: string }).type === "sendGroup").length, "sends").toBe(1);
  });
  it("G12d a thread other than Main has no starters", async () => {
    withMessages("room-t1", []);
    await open();
    expect(starters(), "no starters on a thread").toEqual([]);
  });
});

// W13 (ledger P09 D10b, prototype threadMenu): the ⋯ menu of the open thread. On a thread, Rename is typed in place and
// goes through the room's own task rename (store renameGroupTask -> PATCH /api/groups/:id/tasks/:threadId); on Main it
// offers New thread and Project settings.
describe("W13 the thread menu", () => {
  const items = () => [...document.querySelectorAll('[role="menu"][aria-label="Thread menu"] [role="menuitem"]')].map((el) => el.textContent);
  it("on a thread, Rename typed in place renames that thread", async () => {
    fixture.state = { ...fixture.state, groups: [{ ...fixture.state.groups[0], threadId: "room-t1" }] };
    await open();
    await press(button("Thread menu"));
    await press(button(/Rename/));
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Thread name"]');
    if (input) {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      await act(async () => { setter.call(input, "  Canon fixes  "); input.dispatchEvent(new Event("input", { bubbles: true })); });
      await act(async () => { input.form!.requestSubmit(); });
      await flush();
    }
    expect(fixture.dispatch.mock.calls.map(([action]) => action).filter((action) => (action as { type: string }).type === "renameGroupTask"), "the rename").toEqual([
      { type: "renameGroupTask", groupId: "proj1", threadId: "room-t1", title: "Canon fixes" }]);
  });
  it("on Main, it offers New thread and Project settings, and New thread starts one", async () => {
    await open();
    await press(button("Thread menu"));
    expect(items(), "Main's menu").toEqual(["＋ New thread", "⚙ Project settings"]);
    await press(button("＋ New thread", document.querySelector('[role="menu"]')!));
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "newGroupTask", groupId: "proj1" });
  });
  it("W13c a click away closes the menu", async () => {
    await open();
    await press(button("Thread menu"));
    const opened = items().length;
    await act(async () => { document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    await flush();
    expect({ opened, after: items().length }, "open, then closed by a click away").toEqual({ opened: 2, after: 0 });
  });
});

// W14 (ledger P01, design 4.1, prototype crumb): the thin line under the header says where you are and carries the ⋯
// menu. On Main it names the lead and how many other threads there are; on a thread "← Main / <thread> · <status>", and
// ← Main goes back to Main through the room's own thread switch (store switchGroupTask -> POST /api/groups/:id/tasks/:threadId).
describe("W14 the where-you-are line", () => {
  const crumb = () => document.querySelector<HTMLElement>('nav[aria-label="Where you are"]');
  const words = () => crumb()?.textContent?.replace("⋯", "").trim() ?? "";
  it("W14a on Main it says Main, who coordinates and how many other threads", async () => {
    await open();
    expect(words(), "the line on Main").toBe("Main · Sable coordinates · 2 other threads");
  });
  it("W14b on a thread it says ← Main / the thread · its status, and ← Main goes back to Main", async () => {
    fixture.state = { ...fixture.state, groups: [{ ...fixture.state.groups[0], threadId: "room-t2" }] };
    await open();
    await press(crumb() ? button("← Main", crumb()!) : undefined);
    expect({ words: words(), back: fixture.dispatch.mock.calls.map(([action]) => action).filter((action) => (action as { type: string }).type === "switchGroupTask") }, "the line on a thread, and ← Main").toEqual({
      words: "← Main/Short drama outline· Waiting for you", back: [{ type: "switchGroupTask", groupId: "proj1", threadId: "room-main" }] });
  });
  it("W14c the ⋯ menu sits on that line", async () => {
    await open();
    expect(Boolean(crumb()?.querySelector('[aria-label="Thread menu"]')), "the thread menu on the where-you-are line").toBe(true);
  });
  it("W14d one other thread is said in the singular", async () => {
    const group = fixture.state.groups[0];
    // the served order is newest first with Main last (server/store.ts:3433), so keep Main and the one before it
    fixture.state = { ...fixture.state, groups: [{ ...group, tasks: group.tasks!.slice(-2) }] };
    await open();
    expect(words(), "the line with one other thread").toBe("Main · Sable coordinates · 1 other thread");
  });
  it("W14e with no lead it names no one", async () => {
    fixture.state = { ...fixture.state, groups: [{ ...fixture.state.groups[0], memberIds: [], defaultResponder: { kind: "none" } } as unknown as Group] };
    await open();
    expect(words(), "the line on Main with no lead").toBe("Main · 2 other threads");
  });
});

// W15 (1.0.26 P01bs, Sean :33223, superseding the opt-in of MAIN :32155/:32157): several threads at once is on for everyone with no
// switch, so a room that works or waits on a card holds no "+ New thread" (menu or panel) and no thread row, and a config an
// older 1.0.26 build served with projectsConcurrentThreads false changes nothing. The server keeps one speaker per thread.
describe("W15 several threads at once for everyone: a busy room holds nothing", () => {
  const busy = (over: Partial<Group>, stored?: boolean) => {
    const base = fixture.state.groups[0];
    fixture.state = { ...fixture.state, groups: [{ ...base, threadId: "project-proj1", ...over }],
      config: { features: { projectsLead: true, roomsQueue: true, ...(stored === undefined ? {} : { projectsConcurrentThreads: stored }) } } as unknown as AppState["config"] };
  };
  const working = (stored?: boolean) => busy({ working: true, busyBotId: "karl", tasks: [
    { threadId: "project-proj1", title: "Chat", createdAt: 1, projectStatus: "idle" },
    { threadId: "room-t1", title: "Bible fixes", createdAt: 2, projectStatus: "working" },
    { threadId: "room-t2", title: "Short drama outline", createdAt: 3, projectStatus: "idle" }] }, stored);
  const carded = (stored?: boolean) => busy({ tasks: [
    { threadId: "project-proj1", title: "Chat", createdAt: 1, projectStatus: "idle" },
    { threadId: "room-t1", title: "Bible fixes", createdAt: 2, projectStatus: "done" },
    { threadId: "room-t2", title: "Short drama outline", createdAt: 3, projectStatus: "waiting" }] }, stored);
  const tabpanel = () => panel()?.querySelector<HTMLElement>('[role="tabpanel"]') ?? undefined;
  const newInPanel = () => tabpanel() ? button("New thread", tabpanel()!) : undefined;
  const rowOf = (title: RegExp) => tabpanel() ? button(title, tabpanel()!) : undefined;
  const read = (el: HTMLElement | undefined) => el && { held: el.getAttribute("aria-disabled") === "true", focusable: !(el as HTMLButtonElement).disabled };
  const actions = (type: string) => fixture.dispatch.mock.calls.map(([action]) => action).filter((action) => (action as { type: string }).type === type);
  const menuNew = async () => { await press(button("Thread menu")); const menu = document.querySelector<HTMLElement>('[role="menu"]'); return menu ? button(/New thread/, menu) : undefined; };
  const free = { held: false, focusable: true };

  it("W15s with no status from the server, only the thread that works reads Working, not the open Main beside it", async () => {
    const { threadStatus } = await import("./ProjectPage");
    const tasks = [{ threadId: "project-proj1", title: "Chat", createdAt: 1 }, { threadId: "room-t1", title: "Bible fixes", createdAt: 2 }];
    const over = { working: true, busyBotId: null, tasks };
    busy({ ...over, workingThreads: { "room-t1": { botId: "karl", startedAt: 1 } } });
    const idle = threadStatus(fixture.state.groups[0], tasks[0]!);
    busy({ ...over, workingThreads: { "project-proj1": { botId: null, startedAt: null } } });
    expect({ idle, own: threadStatus(fixture.state.groups[0], tasks[0]!) }).toEqual({ idle: "idle", own: "working" });
  });

  it.each([["no stored setting", undefined], ["a stored OFF", false]] as const)("W15a while a thread works (%s): New and every row stay free and go through", async (_name, stored) => {
    working(stored);
    await open();
    expect([read(newInPanel()), read(rowOf(/^Main/)), read(rowOf(/^Short drama outline/)), read(rowOf(/^Bible fixes/))], "nothing held").toEqual([free, free, free, free]);
    await click(newInPanel());
    await click(rowOf(/^Short drama outline/));
    const fromMenu = await menuNew();
    expect(read(fromMenu), "the menu's New").toEqual(free);
    await click(fromMenu);
    expect({ news: actions("newGroupTask").length, switches: actions("switchGroupTask") }, "New twice and the idle thread opened").toEqual({
      news: 2, switches: [{ type: "switchGroupTask", groupId: "proj1", threadId: "room-t2" }] });
  });
  it.each([["no stored setting", undefined], ["a stored OFF", false]] as const)("W15b while a card waits on the owner (%s): the other threads still open", async (_name, stored) => {
    carded(stored);
    await open();
    expect([read(newInPanel()), read(rowOf(/^Main/)), read(rowOf(/^Bible fixes/)), read(rowOf(/^Short drama outline/))], "nothing held").toEqual([free, free, free, free]);
    await click(rowOf(/^Bible fixes/));
    expect(actions("switchGroupTask"), "a thread without the card opened").toEqual([{ type: "switchGroupTask", groupId: "proj1", threadId: "room-t1" }]);
  });
  it.each([["no stored setting", undefined], ["a stored OFF", false]] as const)("W15f while a card waits on the owner (%s): the thread menu's New is free and starts one", async (_name, stored) => {
    carded(stored);
    await open();
    const fromMenu = await menuNew();
    expect(read(fromMenu), "the menu's New").toEqual(free);
    await click(fromMenu);
    expect(actions("newGroupTask"), "New sent from the menu").toEqual([{ type: "newGroupTask", groupId: "proj1" }]);
  });
});
