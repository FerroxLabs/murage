// @vitest-environment jsdom
// q1026-proj-ui P09 Move (design r4 :145, 6.7 b :279; prototype threadMenu moveT; MAIN-RULING :22499). Owners: the menu entry, its
// refusal line and this witness = q1026-proj-ui; the move route and its own witness (server/project-thread-move-1026-api.test.ts) =
// q1026-proj-core. The real StoreProvider and GroupView run against a booted Murage server through the app's own api() and event
// stream; the owner opens a thread, presses ⋯ > "→ Move to <project>", and the server's lists are read back.
// M1 the thread is listed under the other project and gone from this one, same thread id; the page says "Moved to <project>" and is
//    back on Main (not on the project's newest other thread), whose own menu offers no Move (the server's "Main stays in its project").
// M2 the move is undone the same way (MAIN-RULING :22586, :22650): quay > docks through the menu, then on docks the same thread's
//    menu offers "Move to quay"; it is listed under quay again and gone from docks, same thread id, and docks says "Moved to quay".
// R1-R3 one row per refusal the menu can reach: the other project is closed, the thread is owed an answer, the thread's bot is not
//    in the other project. Each shows the server's own sentence in the menu and the thread stays where it was.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { act, createElement as h, useEffect } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { StoreProvider, useStore } from "../state/store";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";

vi.mock("./CallControls", () => ({ CallBarStrip: () => null, GroupCallButton: () => null, CallOverlaySlot: () => null, CallOverlay: () => null, CallButton: () => null, CallStatus: () => null }));
vi.mock("./ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./PendingApprovalQueue", () => ({ PendingApprovalQueue: () => null }));
vi.mock("./PushToTalk", () => ({ PushToTalk: () => null, browserPushToTalkFacts: () => ({}) }));
const { GroupView } = await import("./GroupView");

const posixOnly = describe.skipIf(process.platform === "win32");
const transport = globalThis.fetch;
let server: VerificationServer, headers: Record<string, string>, folder = "", restore: () => void, lead = "", second = "";
const remote = async (method: string, path: string, body?: unknown) => (await transport(`${server.info.url}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).json() as Promise<any>;
type Room = { id: string; threadId: string; tasks?: Array<{ threadId: string; title: string }> };
const rooms = async () => (await remote("GET", "/api/bots?messages=0")).groups as Room[];
// the projects whose task list holds a thread with this id, read from the server
const listedIn = async (threadId: string) => (await rooms()).filter((room) => (room.tasks ?? []).some((task) => task.threadId === threadId)).map((room) => room.id).sort();
const settle = async (check: () => boolean | Promise<boolean>, ms = 15000) => {
  const end = Date.now() + ms;
  while (!(await check()) && Date.now() < end) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
};
const button = (name: string | RegExp) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((el) => typeof name === "string" ? el.textContent?.trim() === name || el.getAttribute("aria-label") === name : name.test(el.textContent ?? ""));
const press = async (el: HTMLElement | undefined) => { if (el) await act(async () => { el.click(); }); };
const moveEntries = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] button')].map((el) => el.textContent?.trim() ?? "").filter((text) => /Move to/.test(text));
const panelRow = (title: string) => [...document.querySelectorAll<HTMLButtonElement>("aside button")].some((el) => (el.textContent ?? "").startsWith(title));

// The browser's EventSource, read over the real transport (TaskPickerFlow.dom.test.ts does the same).
class BrowserEvents {
  onopen: (() => void) | null = null; onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  controller = new AbortController();
  static all: BrowserEvents[] = [];
  constructor(url: string) { BrowserEvents.all.push(this); void this.read(url); }
  async read(url: string) {
    try {
      const response = await transport(new URL(url, server.info.url), { signal: this.controller.signal });
      this.onopen?.();
      const reader = response.body!.getReader(), decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let end: number;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          const id = block.split("\n").find((line) => line.startsWith("id: "))?.slice(4) ?? "";
          for (const line of block.split("\n")) if (line.startsWith("data: ")) this.onmessage?.({ data: line.slice(6), lastEventId: id });
        }
      }
    } catch (error) { if (!this.controller.signal.aborted) throw error; }
  }
  close() { this.controller.abort(); }
}

// Opened the way the sidebar opens a room: the store's own select, which loads the room's rows.
function Page({ id }: { id: string }) {
  const { state, dispatch } = useStore();
  const group = state.groups.find((row) => row.id === id);
  useEffect(() => { if (group) dispatch({ type: "select", id }); }, [Boolean(group)]);
  return group && !group.messagesUnloaded ? h(GroupView, { group }) : null;
}
const openPage = async (id: string) => {
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => transport(typeof input === "string" && input.startsWith("/") ? `${server.info.url}${input}` : input, init));
  vi.stubGlobal("EventSource", BrowserEvents);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  mount(h(StoreProvider, null, h(Page, { id })));
  await settle(() => Boolean(document.querySelector('header[aria-label="Project"]')));
  console.log("PAGE_EVIDENCE", JSON.stringify({ header: Boolean(document.querySelector('header[aria-label="Project"]')), text: document.body.textContent?.slice(0, 300) }));
};

posixOnly("q1026-proj-ui P09 Move to <project> through the real store and the booted server", () => {
  beforeAll(async () => {
    folder = mkdtempSync(join(tmpdir(), "proj-ui-move-"));
    server = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const {Store}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/store.ts")).href)});
      const store=new Store(()=>({instanceId:'verification',model:'sonnet'}));
      const {database}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/database.ts")).href)});
      const {createProjectRows}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/project-new.ts")).href)});
      const {materializeProjectCreation}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/project-migration.ts")).href)});
      const {setProjectClosed}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/project-settings.ts")).href)});
      const lead=store.createBot({name:'Lead fixture'},{seedMessages:false});
      const second=store.createBot({name:'Second fixture'},{seedMessages:false});
      for (const [id,purpose,members] of [['quay','Sort the quay notes',[lead,second]],['docks','Count the docks',[lead]],['shut','Old harbour survey',[lead]]]) {
        createProjectRows(database(),{clientId:id,purpose,name:id,mode:'chat',members:members.map((bot)=>bot.id),leadBotId:lead.id,folder:${JSON.stringify(folder)}},members.map((bot)=>({id:bot.id,name:bot.name})),1);
        materializeProjectCreation(store,id);
      }
      setProjectClosed(database(),{groupId:'shut',at:Date.now()});
      fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR,'bot-ids'),JSON.stringify([lead.id,second.id]));
    ` }).catch((error: Error) => { const log = /see (\S+)$/.exec(error.message)?.[1]; throw new Error(`${error.message}\n${log ? readFileSync(log, "utf8").slice(-3000) : ""}`); });
    const proof = await (await transport(`${server.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    await remote("PATCH", "/api/config", { features: { roomsQueue: true, projectsLead: true } });
    [lead, second] = JSON.parse(readFileSync(join(server.info.dataDir, "bot-ids"), "utf8")) as string[];
    // no bot may start a real engine turn in this fixture
    for (const bot of [lead, second]) await remote("PATCH", `/api/bots/${bot}`, { computer: "off", browser: false, composio: false });
    restore = installDOMHarness();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value() {} });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value() {} });
    window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  }, 120000);
  afterAll(async () => {
    restore?.(); Reflect.deleteProperty(HTMLElement.prototype, "scrollTo"); Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    await server?.close(); if (folder) rmSync(folder, { recursive: true, force: true });
  });
  const leave = () => { cleanup(); BrowserEvents.all.forEach((source) => source.close()); BrowserEvents.all = []; vi.unstubAllGlobals(); };
  afterEach(() => { leave(); localStorage.clear(); });

  // a thread made on the server, opened the way the owner opens it (its row in the Threads panel), then its ⋯ menu
  const openRowMenu = async (id: string, title: string, thread: string) => {
    await openPage(id);
    await settle(() => panelRow(title));
    await press([...document.querySelectorAll<HTMLButtonElement>("aside button")].find((el) => (el.textContent ?? "").startsWith(title)));
    await settle(async () => (await rooms()).find((room) => room.id === id)?.threadId === thread);
    await settle(() => Boolean(button("← Main")), 5000);
    await press(button("Thread menu"));
  };
  const openThreadMenu = async (title: string, botId: string) => {
    const made = await remote("POST", "/api/groups/quay/tasks", { title, botId });
    const thread = made.task?.threadId as string;
    expect(thread, "a thread on the server").toBeTruthy();
    await openRowMenu("quay", title, thread);
    return thread;
  };

  it("M1 ⋯ > Move to docks: the thread is listed under docks and gone from quay, same id; Moved to docks; back on Main, whose menu offers no Move", async () => {
    const main = (await rooms()).find((room) => room.id === "quay")!.threadId;
    // a second thread, so the newest thread left after the move is not Main
    await remote("POST", "/api/groups/quay/tasks", { title: "Tide chart", botId: lead });
    const thread = await openThreadMenu("Pier log", lead);
    const offered = moveEntries().sort();
    await press(button("→ Move to docks"));
    let listed: string[] = [];
    await settle(async () => (listed = await listedIn(thread)).join() === "docks");
    await settle(() => !panelRow("Pier log") && Boolean(document.querySelector('nav [role="status"]')), 8000);
    const status = document.querySelector('nav [role="status"]')?.textContent ?? null;
    let open = "";
    await settle(async () => (open = (await rooms()).find((room) => room.id === "quay")!.threadId) === main, 8000);
    await settle(() => !button("← Main"), 5000);
    await press(button("Thread menu"));
    expect({ offered, listed, panel: panelRow("Pier log"), status, open: open === main ? "Main" : open, mainOffers: moveEntries() }, "the move, read from the server and the page").toEqual({
      offered: ["→ Move to docks", "→ Move to shut"], listed: ["docks"], panel: false, status: "Moved to docks", open: "Main", mainOffers: [],
    });
  }, 60000);

  it("M2 ⋯ > Move to docks, then on docks the same thread's ⋯ > Move to quay: listed under quay again and gone from docks, same id; Moved to quay", async () => {
    const thread = await openThreadMenu("Ferry times", lead);
    await press(button("→ Move to docks"));
    let there: string[] = [];
    await settle(async () => (there = await listedIn(thread)).join() === "docks");
    leave();
    // the way back, from the other project's page, the same way: its Threads panel row, then ⋯
    await openRowMenu("docks", "Ferry times", thread);
    const offered = moveEntries().sort();
    await press(button("→ Move to quay"));
    let back: string[] = [];
    await settle(async () => (back = await listedIn(thread)).join() === "quay");
    await settle(() => !panelRow("Ferry times") && Boolean(document.querySelector('nav [role="status"]')), 8000);
    // a server refusal of the way back stays in the menu in the server's words (a finding for q1026-proj-core, not worked around here)
    const refusal = document.querySelector('[role="menu"] [role="alert"]')?.textContent ?? null;
    const status = document.querySelector('nav [role="status"]')?.textContent ?? null, panel = panelRow("Ferry times");
    leave();
    await openPage("quay");
    await settle(() => panelRow("Ferry times"), 8000);
    expect({ there, offered, refusal, back, panel, status, quay: panelRow("Ferry times") }, "there and back, read from the server and both pages").toEqual({
      there: ["docks"], offered: ["→ Move to quay", "→ Move to shut"], refusal: null, back: ["quay"], panel: false, status: "Moved to quay", quay: true,
    });
  }, 150000);

  // one row per refusal reason the menu reaches (server/index.ts move route); Main is M1's mainOffers. R2 runs last: its live ask stays
  const refusals: Array<[string, string, () => string, string, (thread: string) => void]> = [
    ["R1 the other project is closed", "Survey copy", () => lead, "→ Move to shut", () => {}],
    ["R3 the thread's bot is not in the other project", "Second's draft", () => second, "→ Move to docks", () => {}],
    ["R2 the thread is owed an answer (a live ask returns to it)", "Owed reply", () => lead, "→ Move to docks", (thread) => {
      const db = new DatabaseSync(join(server.info.dataDir, "messages.db"));
      try {
        db.prepare(`INSERT INTO room_requests (id, root_id, group_id, target_thread_id, verb, from_kind, from_bot_id, to_bot_id, origin, root_thread_id, audience_fingerprint,
          not_owner_audience, unattended, return_thread_id, return_bot_id, admission_key, state, created_at) VALUES ('m-ask', 'm-ask', 'quay', 'project-quay', 'ask', 'bot', ?, ?, 'server', 'project-quay', 'fixture', 0, 0, ?, ?, 'm-ask', 'waiting_bot', ?)`)
          .run(lead, lead, thread, lead, Date.now());
      } finally { db.close(); }
    }],
  ];
  const sentence: Record<string, string> = {
    "R1 the other project is closed": "a thread moves only between two open projects",
    "R2 the thread is owed an answer (a live ask returns to it)": "this thread is working, queued or waiting on you: finish that first",
    "R3 the thread's bot is not in the other project": "that thread's bot is not in the other project",
  };
  it.each(refusals)("%s: the menu shows the server's sentence and the thread stays in quay", async (row, title, bot, entry, hold) => {
    const thread = await openThreadMenu(title, bot());
    hold(thread);
    await press(button(entry));
    await settle(() => Boolean(document.querySelector('[role="menu"] [role="alert"]')), 8000);
    expect({ refusal: document.querySelector('[role="menu"] [role="alert"]')?.textContent ?? null, listed: await listedIn(thread), panel: panelRow(title) }, row).toEqual({
      refusal: sentence[row], listed: ["quay"], panel: true,
    });
  }, 60000);
});
