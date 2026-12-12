// @vitest-environment jsdom
// q1026-proj-ui real-store leg (Astra pre-check r10: the new write paths need the booted server, not a dispatch spy).
// The real StoreProvider and the real GroupView run against a booted Murage server through the app's own api() and
// its own event stream; only the browser transport is pointed at the server, and the call surfaces are replaced.
// S6 (P09 D10e) a tap on a starter puts the owner's message in the project's Main on the server;
// S7 (P09 D10b) ⋯ > Rename on a thread renames that thread on the server.
// S10 (P01 design 4.1) ← Main on the where-you-are line takes the owner from a thread back to Main on the server.
// S11 (ledger C10, customer 2 on 1.0.25: "cannot create a new chat in Projects") the owner starts a new thread from the project
// page, from the Threads panel (a) and from Main's ⋯ menu (b): the server holds a second thread, open, and the page shows it.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
let server: VerificationServer, headers: Record<string, string>, folder = "", restore: () => void;
const remote = async (method: string, path: string, body?: unknown) => (await transport(`${server.info.url}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).json() as Promise<any>;
const roomOf = async (id: string) => ((await remote("GET", "/api/bots")).groups as Array<{ id: string; threadId: string; messages: Array<{ role: string; text: string }>; tasks?: Array<{ threadId: string; title: string; createdAt: number }> }>).find((group) => group.id === id)!;
const settle = async (check: () => boolean | Promise<boolean>, ms = 15000) => {
  const end = Date.now() + ms;
  while (!(await check()) && Date.now() < end) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
};
const button = (name: string | RegExp) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((el) => typeof name === "string" ? el.textContent?.trim() === name || el.getAttribute("aria-label") === name : name.test(el.textContent ?? ""));
const press = async (el: HTMLElement | undefined) => { if (el) await act(async () => { el.click(); }); };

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
  mount(h(StoreProvider, null, h(Page, { id })));
  await settle(() => Boolean(document.querySelector('header[aria-label="Project"]')));
  console.log("PAGE_EVIDENCE", JSON.stringify({ header: Boolean(document.querySelector('header[aria-label="Project"]')), text: document.body.textContent?.slice(0, 300) }));
};

posixOnly("q1026-proj-ui through the real store and the booted server", () => {
  beforeAll(async () => {
    folder = mkdtempSync(join(tmpdir(), "proj-ui-store-"));
    server = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const {Store}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/store.ts")).href)});
      const store=new Store(()=>({instanceId:'verification',model:'sonnet'}));
      const {database}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/database.ts")).href)});
      const {createProjectRows}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/project-new.ts")).href)});
      const {materializeProjectCreation}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/project-migration.ts")).href)});
      const lead=store.createBot({name:'Lead fixture'},{seedMessages:false});
      for (const [id,purpose] of [['tap-project','Chart the old lighthouse'],['rename-project','Sort the harbour notes'],['crumb-project','Map the tide tables'],['panel-new-project','Count the moorings'],['menu-new-project','Log the ferry times']]) {
        createProjectRows(database(),{clientId:id,purpose,name:id,mode:'chat',members:[lead.id],leadBotId:lead.id,folder:${JSON.stringify(folder)}},[{id:lead.id,name:lead.name}],1);
        materializeProjectCreation(store,id);
      }
      fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR,'lead-id'),lead.id);
    ` }).catch((error: Error) => { const log = /see (\S+)$/.exec(error.message)?.[1]; throw new Error(`${error.message}\n${log ? readFileSync(log, "utf8").slice(-3000) : ""}`); });
    const proof = await (await transport(`${server.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    // The project page is the roomsQueue surface (src/lib/project-client.ts projectSurfaceEnabled); the server holds the flags.
    await remote("PATCH", "/api/config", { features: { roomsQueue: true, projectsLead: true } });
    // The lead must not start a real engine turn in this fixture.
    await remote("PATCH", `/api/bots/${readFileSync(join(server.info.dataDir, "lead-id"), "utf8")}`, { computer: "off", browser: false, composio: false });
    restore = installDOMHarness();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value() {} });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value() {} });
    window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  }, 120000);
  afterAll(async () => {
    restore?.(); Reflect.deleteProperty(HTMLElement.prototype, "scrollTo"); Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    await server?.close(); if (folder) rmSync(folder, { recursive: true, force: true });
  });
  afterEach(() => { cleanup(); BrowserEvents.all.forEach((source) => source.close()); BrowserEvents.all = []; vi.unstubAllGlobals(); localStorage.clear(); });

  it("S6 a tap on a starter puts the owner's message in the project's Main on the server", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    const main = (await roomOf("tap-project")).threadId;
    await openPage("tap-project");
    await settle(() => Boolean(button("Look through the sources and tell me what is there")));
    await press(button("Look through the sources and tell me what is there"));
    const owner = async () => (await roomOf("tap-project")).messages.filter((row) => row.role === "user").map((row) => row.text);
    let held: string[] = [];
    await settle(async () => (held = await owner()).length > 0);
    expect({ held, thread: (await roomOf("tap-project")).threadId }, "the owner's message in Main, on the server").toEqual({ held: ["Look through the sources and tell me what is there"], thread: main });
  }, 60000);

  it("S7 ⋯ > Rename on a thread renames that thread on the server", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    const made = await remote("POST", "/api/groups/rename-project/tasks", { title: "Harbour notes" });
    const thread = made.task?.threadId ?? made.threadId ?? (await roomOf("rename-project")).tasks?.find((task) => task.title === "Harbour notes")?.threadId;
    expect(thread, "a second thread on the server").toBeTruthy();
    await openPage("rename-project");
    // Open the thread the way the owner does: its row in the Threads panel.
    await settle(() => Boolean(button(/^Harbour notes/)));
    await press(button(/^Harbour notes/));
    await press(button("Thread menu"));
    await press(button(/Rename/));
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Thread name"]');
    if (input) {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      await act(async () => { setter.call(input, "Harbour map notes"); input.dispatchEvent(new Event("input", { bubbles: true })); });
      await act(async () => { input.form!.requestSubmit(); });
    }
    const title = async () => (await roomOf("rename-project")).tasks?.find((task) => task.threadId === thread)?.title;
    let held: string | undefined;
    await settle(async () => (held = await title()) === "Harbour map notes");
    expect(held, "the thread's title on the server").toBe("Harbour map notes");
  }, 60000);

  it("S10 ← Main on the where-you-are line takes the owner from a thread back to Main on the server", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    const main = (await roomOf("crumb-project")).threadId;
    const made = await remote("POST", "/api/groups/crumb-project/tasks", { title: "Tide tables" });
    const thread = made.task?.threadId ?? made.threadId ?? (await roomOf("crumb-project")).tasks?.find((task) => task.title === "Tide tables")?.threadId;
    expect(thread && thread !== main, "a second thread on the server").toBe(true);
    await openPage("crumb-project");
    // Open the thread the way the owner does: its row in the Threads panel; the server then holds it as the open thread.
    await settle(() => Boolean(button(/^Tide tables/)));
    await press(button(/^Tide tables/));
    let opened = "";
    await settle(async () => (opened = (await roomOf("crumb-project")).threadId) === thread);
    await settle(() => Boolean(button("← Main")), 5000);
    await press(button("← Main"));
    let back = "";
    await settle(async () => (back = (await roomOf("crumb-project")).threadId) === main, 8000);
    expect({ opened, back }, "the thread opened, then ← Main, on the server").toEqual({ opened: thread, back: main });
  }, 60000);

  // C10: the owner's way in is a control the project page shows that names a new thread or chat; the outcome is read from
  // the server (a second thread, open) and from the page (it shows that thread).
  const startsNewThread = async (id: string, reach: () => Promise<HTMLButtonElement | undefined>) => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    const before = await roomOf(id);
    await openPage(id);
    await press(await reach());
    let after = before;
    await settle(async () => (after = await roomOf(id)).threadId !== before.threadId && (after.tasks ?? []).length > (before.tasks ?? []).length);
    await settle(() => Boolean(button("← Main")), 5000);
    return {
      threads: (after.tasks ?? []).length - (before.tasks ?? []).length,
      open: after.threadId !== before.threadId && (after.tasks ?? []).some((task) => task.threadId === after.threadId),
      shown: Boolean(button("← Main")),
    };
  };
  const named = /^\W*New (thread|chat|conversation)/i;

  it("S11a ＋ New thread in the Threads panel starts a new thread in the project, on the server, and opens it", async () => {
    // On the 1.0.26 page only the Threads panel's own button counts; a page without that header (1.0.25) is searched whole.
    const inPanel = () => document.querySelector('header[aria-label="Project"]')
      ? [...document.querySelectorAll<HTMLButtonElement>("aside button")].find((el) => named.test(el.textContent ?? ""))
      : button(named);
    const held = await startsNewThread("panel-new-project", async () => {
      await settle(() => Boolean(inPanel()), 5000);
      // Not opened: the conversation chooser (TaskPicker "Chat list", titled "Switch chat"). 1.0.25's only New chat is inside it
      // and does start a thread there; C10's owner found no way to, so the witness asks for a control the page itself shows.
      const found = inPanel();
      console.log("C10_REACH", JSON.stringify({ found: found?.textContent?.trim() ?? null, disabled: found?.disabled ?? null }));
      return found;
    });
    expect(held, "a new thread from the project page: on the server, open, shown").toEqual({ threads: 1, open: true, shown: true });
  }, 60000);

  it("S11b ⋯ > ＋ New thread on Main starts a new thread in the project, on the server, and opens it", async () => {
    const held = await startsNewThread("menu-new-project", async () => {
      await settle(() => Boolean(button("Thread menu")), 5000);
      await press(button("Thread menu"));
      return [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] button')].find((el) => named.test(el.textContent ?? ""));
    });
    expect(held, "a new thread from Main's menu: on the server, open, shown").toEqual({ threads: 1, open: true, shown: true });
  }, 60000);
});
