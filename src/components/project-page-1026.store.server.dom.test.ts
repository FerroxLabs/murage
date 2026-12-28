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
import { Sidebar } from "./Sidebar";

vi.mock("./CallControls", () => ({ CallBarStrip: () => null, GroupCallButton: () => null, CallOverlaySlot: () => null, CallOverlay: () => null, CallButton: () => null, CallStatus: () => null }));
vi.mock("./ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./PendingApprovalQueue", () => ({ PendingApprovalQueue: () => null }));
vi.mock("./PushToTalk", () => ({ PushToTalk: () => null, browserPushToTalkFacts: () => ({}) }));
const { GroupView } = await import("./GroupView");

const posixOnly = describe.skipIf(process.platform === "win32");
const transport = globalThis.fetch;
let server: VerificationServer, headers: Record<string, string>, folder = "", restore: () => void;
const remote = async (method: string, path: string, body?: unknown) => (await transport(`${server.info.url}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).json() as Promise<any>;
const roomOf = async (id: string) => ((await remote("GET", "/api/bots")).groups as Array<{ id: string; memberIds: string[]; defaultResponder: { kind: string; botId?: string }; threadId: string; messages: Array<{ role: string; text: string }>; tasks?: Array<{ threadId: string; title: string; createdAt: number }> }>).find((group) => group.id === id)!;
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
  static offline = false;
  constructor(url: string) { BrowserEvents.all.push(this); if (!BrowserEvents.offline) void this.read(url); }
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
const connectStore = (fetcher = transport) => {
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => fetcher(typeof input === "string" && input.startsWith("/") ? `${server.info.url}${input}` : input, init));
  vi.stubGlobal("EventSource", BrowserEvents);
};
const openPage = async (id: string, fetcher = transport) => {
  connectStore(fetcher);
  const page = mount(h(StoreProvider, null, h(Page, { id })));
  await settle(() => Boolean(document.querySelector('header[aria-label="Project"]')));
  console.log("PAGE_EVIDENCE", JSON.stringify({ header: Boolean(document.querySelector('header[aria-label="Project"]')), text: document.body.textContent?.slice(0, 300) }));
  return page;
};

posixOnly("q1026-proj-ui through the real store and the booted server", () => {
  beforeAll(async () => {
    folder = mkdtempSync(join(tmpdir(), "proj-ui-store-"));
    server = await launchVerificationServer(process.env, undefined, { separateHome: true, instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const {Store}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/store.ts")).href)});
      const store=new Store(()=>({instanceId:'verification',model:'sonnet'}));
      const {database}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/database.ts")).href)});
      const {createProjectRows}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/project-new.ts")).href)});
      const {materializeProjectCreation}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/project-migration.ts")).href)});
      store.createBot({name:'Extra fixture'},{seedMessages:false});
      store.createBot({name:'Current fixture'},{seedMessages:false});
      const lead=store.createBot({name:'Lead fixture'},{seedMessages:false});
      for (const [id,purpose] of [['tap-project','Chart the old lighthouse'],['rename-project','Sort the harbour notes'],['crumb-project','Map the tide tables'],['panel-new-project','Count the moorings'],['menu-new-project','Log the ferry times'],['archive-project','Archive fixture'],['roster-project','Roster fixture']]) {
        createProjectRows(database(),{clientId:id,purpose,name:id,mode:'chat',members:[lead.id],leadBotId:lead.id,folder:${JSON.stringify(folder)}},[{id:lead.id,name:lead.name}],1);
        materializeProjectCreation(store,id);
      }
      for (const id of ['move-source-loaded', 'move-source-late', 'move-target-loaded', 'move-target-late']) {
        createProjectRows(database(),{clientId:id,purpose:id,name:id,mode:'chat',members:[lead.id],leadBotId:lead.id,folder:${JSON.stringify(folder)}},[{id:lead.id,name:lead.name}],1);
        materializeProjectCreation(store,id);
        const room = store.group(id);
        room.tasks = [...Array.from({ length: 60 }, (_, i) => ({ threadId: id + '-' + i, title: (id.includes('source') ? 'Chart ' : 'Map ') + i, createdAt: 61 - i })), ...room.tasks];
        store.patchGroup(id,{name:id});
        store.switchGroupTask(id, id.endsWith('late') && id.includes('source') ? id + '-58' : 'project-' + id);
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
  afterEach(() => { cleanup(); BrowserEvents.all.forEach((source) => source.close()); BrowserEvents.all = []; BrowserEvents.offline = false; vi.unstubAllGlobals(); localStorage.clear(); });

  it.each(["the bot's chat", "a project after the bot's chat"])("proposes and saves the most recent direct bot from %s", async (entry) => {
    const { members } = await remote("GET", "/api/projects/new-options");
    expect(members[0]?.name).toBe("Lead fixture");
    connectStore();
    mount(h(StoreProvider, null, h(Sidebar, { open: true, onClose: () => {} })));
    const currentBot = () => document.querySelector<HTMLButtonElement>('[data-sidebar-select][aria-label^="Current fixture"]');
    await settle(() => Boolean(currentBot()));
    await press(currentBot()!);
    expect(currentBot()?.getAttribute("aria-pressed")).toBe("true");
    if (entry.startsWith("a project")) {
      expect(button(/archive-project/)).toBeDefined();
      await press(button(/archive-project/));
    }
    await press(button("New or share"));
    await settle(() => Boolean(button(/^New project/)));
    await press(button(/^New project/));
    await settle(() => button("Create project")?.disabled === false);
    const form = document.querySelector<HTMLFormElement>("#project-new-form")!;
    const lead = form.querySelector("fieldset:last-child")!;
    const proposed = [lead.querySelector(".lk-row-title")?.textContent, lead.querySelector(".lk-row-meta")?.textContent];
    const input = form.querySelector("input")!;
    const purpose = entry.startsWith("a project") ? "Sort the chart drawer" : "Arrange the chart drawer";
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, purpose);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press(button("Create project"));
    await settle(() => !document.querySelector("#project-new-form"));
    const { bots, groups } = await remote("GET", "/api/bots");
    const group = groups.find((candidate: { bulletin: string }) => candidate.bulletin === purpose);
    expect(group, "the submitted dialog created a project").toBeDefined();
    const project = await remote("GET", `/api/groups/${group.id}/project`);
    const bot = bots.find((candidate: { name: string }) => candidate.name === "Current fixture");
    expect({ proposed, lead: project?.settings.leadBotId, members: group?.memberIds }).toEqual({
      proposed: ["Current fixture answers", "Add more bots later"], lead: bot.id, members: [bot.id],
    });
  }, 60000);

  async function editRoutingRoom(width = 1440) {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("innerWidth", width);
    const { bots } = await remote("GET", "/api/bots");
    const idOf = (name: string) => bots.find((bot: { name: string }) => bot.name === name).id as string;
    const a = idOf("Lead fixture"), b = idOf("Current fixture"), c = idOf("Extra fixture");
    const { group } = await remote("POST", "/api/groups", { name: "Routing room", memberIds: width === 390 ? [a, b, c] : [a, b],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: a } } });
    const patches: Promise<Response>[] = [], bodies: unknown[] = [];
    connectStore((input, init) => {
      if (init?.method !== "PATCH" || !String(input).endsWith("/api/groups/" + group.id)) return transport(input, init);
      bodies.push(JSON.parse(String(init.body)));
      const response = transport(input, init);
      patches.push(response);
      return response;
    });
    mount(h(StoreProvider, null, h(Page, { id: group.id })));
    await settle(() => Boolean(button("Details for Routing room")));
    if (width === 1440) {
      await press(button("Details for Routing room"));
      await press(button("Add a bot"));
    }
    const saved = async () => {
      await act(async () => { await Promise.all(patches); });
      return roomOf(group.id);
    };
    return { a, b, c, group, saved, bodies };
  }

  const manage = () => press(document.querySelector<HTMLButtonElement>('header [aria-label^="Manage members:"]')!);
  const modal = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label^="Manage members of"]')!;
  const tick = (name: string, root: ParentNode = document) =>
    [...root.querySelectorAll("label")].find(label => label.textContent?.includes(name))!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  const radio = (value: string) => document.querySelector<HTMLInputElement>(`input[type="radio"][value="${value}"]`)!;
  const header = () => button("Default responder")!;
  const makeLead = async (root: ParentNode) => {
    await press(root.querySelector<HTMLButtonElement>('button[aria-label="Current fixture"]')!);
    expect(button("Make lead")).toBeDefined();
    await press(button("Make lead"));
  };

  it.each(["header", "Details", "Manage members"])("applies the responder immediately with %s first", async first => {
    const { b, saved, bodies } = await editRoutingRoom();
    const mentions = { kind: "mentions" }, lead = { kind: "member", botId: b };
    const chooseMentions = async () => {
      if (first === "Details") return press(radio("mentions"));
      await press(header());
      await press(button("Only when mentioned"));
    };
    const leadFirst = first === "Manage members";
    if (!leadFirst) await chooseMentions();
    await manage();
    await makeLead(modal());
    const beforeSave = (await saved()).defaultResponder;
    await press(button(/^Save ·/));
    if (leadFirst) await chooseMentions();
    const expected = leadFirst ? mentions : lead;
    expect((await saved()).defaultResponder).toEqual(expected);
    expect(header().textContent).toBe(leadFirst ? "Only when mentioned" : "Lead: Current fixture");
    expect(radio(leadFirst ? "mentions" : "member:" + b).checked).toBe(true);
    expect(beforeSave).toEqual(lead);
    expect(button("Save members")?.disabled).toBe(true);
    expect(bodies).toEqual((leadFirst ? [lead, mentions] : [mentions, lead]).map(defaultResponder => ({ defaultResponder })));
    if (leadFirst) {
      const box = document.querySelector<HTMLTextAreaElement>('textarea[aria-label^="Message "]')!;
      const text = "A quiet note";
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
        box.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
      await settle(async () => (await saved()).messages.some(row => row.text === text));
      expect((await saved()).messages.map(row => row.text)).toEqual([text]);
    }
  });

  it.each(["Manage members", "Details"])("%s saves members only and offers Make lead after Save", async entry => {
    const { a, b, c, saved, bodies } = await editRoutingRoom();
    await press(tick("Extra fixture"));
    await manage();
    expect(tick("Extra fixture", modal()).checked).toBe(true);
    expect(modal().querySelector('button[aria-label="Extra fixture"]')).toBeNull();
    expect(radio("member:" + c)).toBeNull();
    await makeLead(modal());
    if (entry === "Details") {
      await press(tick("Extra fixture", modal()));
      await press(button("Cancel"));
      expect(tick("Extra fixture").checked).toBe(true);
    }
    expect((await saved()).defaultResponder).toEqual({ kind: "member", botId: b });
    await press(button(entry === "Details" ? "Save members" : /^Save ·/));
    expect((await saved()).memberIds).toEqual([a, b, c]);
    expect(bodies).toEqual([{ defaultResponder: { kind: "member", botId: b } }, { memberIds: [a, b, c] }]);
    await manage();
    await press(modal().querySelector<HTMLButtonElement>('button[aria-label="Extra fixture"]')!);
    await press(button("Make lead"));
    await press(button("Cancel"));
    expect((await saved()).defaultResponder).toEqual({ kind: "member", botId: c });
  });

  it.each(["mentions", "everyone", "another bot", "Make lead"])("Details applies %s without saving pending membership", async last => {
    const { a, b, c, saved } = await editRoutingRoom();
    await press(tick("Extra fixture"));
    if (last === "Make lead") await press(radio("mentions"));
    await makeLead(document);
    expect((await saved()).defaultResponder).toEqual({ kind: "member", botId: b });
    const expected = last === "Make lead" ? { kind: "member", botId: b } : last === "another bot" ? { kind: "member", botId: a } : { kind: last };
    const value = expected.botId ? "member:" + expected.botId : expected.kind;
    if (last !== "Make lead") await press(radio(value));
    expect(await saved()).toMatchObject({ defaultResponder: expected, memberIds: [a, b] });
    expect(radio(value).checked).toBe(true);
    await press(button("Save members"));
    expect(await saved()).toMatchObject({ defaultResponder: expected, memberIds: [a, b, c] });
  });

  it("keeps the saved lead visible until Save and excludes unchecked bots from both menus", async () => {
    const { a, b, saved } = await editRoutingRoom();
    await press(tick("Lead fixture"));
    expect(header().textContent).toBe("Lead: Lead fixture");
    expect(radio("member:" + a).checked).toBe(true);
    expect(radio("member:" + a).disabled).toBe(true);
    await press(radio("member:" + b));
    await press(header());
    expect(button("Lead: Lead fixture")?.getAttribute("aria-disabled")).toBe("true");
    await press(header());
    await press(button("Save members"));
    expect(await saved()).toMatchObject({ memberIds: [b], defaultResponder: { kind: "member", botId: b } });
  });

  it("shows Everyone responds after Save on the unticked lead in Manage members alone at 390", async () => {
    const { a, b, c, saved, bodies } = await editRoutingRoom(390);
    await manage();
    const lead = tick("Lead fixture", modal());
    await press(lead);
    const hint = lead.closest("label")!.textContent;
    expect(modal().querySelector('button[aria-label="Lead fixture"]')).toBeNull();
    expect((await saved()).defaultResponder).toEqual({ kind: "member", botId: a });
    expect(bodies).toEqual([]);
    await press(button(/^Save ·/));
    expect(await saved()).toMatchObject({ memberIds: [b, c], defaultResponder: { kind: "everyone" } });
    expect(hint).toContain("Everyone responds after Save");
    expect(bodies).toEqual([{ memberIds: [b, c] }]);
    await settle(() => header().textContent === "Everyone responds");
    expect(header().textContent).toBe("Everyone responds");
  });

  it("the server falls back to Everyone when a members-only change removes the lead", async () => {
    const { b, c, group } = await editRoutingRoom(390);
    await remote("PATCH", "/api/groups/" + group.id, { memberIds: [b, c] });
    expect(await roomOf(group.id)).toMatchObject({ memberIds: [b, c], defaultResponder: { kind: "everyone" } });
  });

  it("reverts a refused responder change with one error and keeps the membership edit", async () => {
    BrowserEvents.offline = true;
    const { a, b, group, saved, bodies } = await editRoutingRoom();
    await remote("PATCH", "/api/groups/" + group.id, { memberIds: [a] });
    await press(tick("Extra fixture"));
    await press(radio("member:" + b));
    expect((await saved()).defaultResponder).toEqual({ kind: "member", botId: a });
    expect(bodies).toEqual([{ defaultResponder: { kind: "member", botId: b } }]);
    await settle(() => Boolean(button("Dismiss error")));
    expect(header().textContent).toBe("Lead: Lead fixture");
    expect(radio("member:" + a).checked).toBe(true);
    expect(tick("Extra fixture").checked).toBe(true);
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(1);
  });

  it("applies Make lead in Project settings immediately to Main", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    const { bots } = await remote("GET", "/api/bots");
    const id = "lead-settings-fixture";
    const members = ["Lead fixture", "Current fixture"].map(name => bots.find((bot: { name: string }) => bot.name === name).id);
    await remote("POST", "/api/projects", { clientId: id, purpose: "Map the harbour", mode: "chat", members, leadBotId: members[0] });
    await openPage(id);
    await press(button("Project settings"));
    await settle(() => Boolean(button("Members")));
    await press(button("Members"));
    await settle(() => button("Make lead")?.disabled === false);
    await press(button("Make lead"));
    await settle(() => Boolean(button("Current fixture answers")));
    expect((await remote("GET", `/api/groups/${id}/project`)).settings.leadBotId).toBe(members[1]);
    expect(button("Current fixture answers")).toBeDefined();
  });

  it("uses the saved roster and responder together when the live update is delayed", async () => {
    BrowserEvents.offline = true;
    const { a, b, c, saved } = await editRoutingRoom();
    await press(tick("Lead fixture"));
    await press(tick("Extra fixture"));
    const release = Promise.withResolvers<void>();
    const send = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PATCH") await release.promise;
      return send(input, init);
    });
    await manage();
    await press(button(/^Save ·/));
    const pending = { lead: header().textContent, newCandidate: !!radio("member:" + c) };
    release.resolve();
    await settle(() => Boolean(radio("member:" + c)));
    expect(await saved()).toMatchObject({ memberIds: [b, c], defaultResponder: { kind: "everyone" } });
    expect(header().textContent).toBe("Everyone responds");
    expect(radio("everyone").checked).toBe(true);
    expect(radio("member:" + a)).toBeNull();
    expect(radio("member:" + c).disabled).toBe(false);
    expect(pending).toEqual({ lead: "Lead: Lead fixture", newCandidate: false });
  });

  it("archives from Project settings and renders the closed project", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    await openPage("archive-project");
    await press(button("Project settings"));
    await settle(() => Boolean(button("Archive")));
    const path = "/api/groups/archive-project/project";
    expect((await remote("GET", path)).lifecycle).toBe("open");
    expect(button("Archive")).toBeDefined();
    await press(button("Archive"));
    await settle(() => !button("Archive"));
    const project = await remote("GET", path);
    expect({ lifecycle: project.lifecycle, closed: project.settings.closedAt !== null, reopen: Boolean(button("Reopen")) }).toEqual({
      lifecycle: "closed", closed: true, reopen: true,
    });
  }, 60000);

  it("keeps both Members additions when the first save is slow", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const replies = [Promise.withResolvers<number>(), Promise.withResolvers<number>()];
    let edits = 0;
    await openPage("roster-project", async (input, init) => {
      if (init?.method !== "PATCH" || !String(input).endsWith("/api/groups/roster-project")) return transport(input, init);
      const request = edits++;
      if (request === 0) {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      const response = await transport(input, init);
      replies[request]?.resolve(response.status);
      return response;
    });
    await press(button("Project settings"));
    await settle(() => Boolean(button("Members")));
    await press(button("Members"));
    const picker = () => document.querySelector<HTMLSelectElement>("#project-settings-add")!;
    const choose = (id: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(picker(), id);
      picker().dispatchEvent(new Event("change", { bubbles: true }));
    });
    const option = (label: string) => Array.from(picker().options).find((row) => row.textContent === label)!.value;
    const first = option("Current fixture"), second = option("Extra fixture");
    await choose(first);
    await press(button("Add"));
    await firstStarted.promise;
    try {
      if (!picker().disabled) await choose(second);
      if (button("Add")?.disabled) {
        releaseFirst.resolve();
        expect(await replies[0]!.promise).toBe(200);
        await settle(() => !picker().disabled);
        await choose(second);
      }
      await press(button("Add"));
      expect(await replies[1]!.promise).toBe(200);
    } finally {
      releaseFirst.resolve();
    }
    expect(await replies[0]!.promise).toBe(200);
    const { groups } = await remote("GET", "/api/bots?messages=0");
    const roster = groups.find((group: { id: string }) => group.id === "roster-project").memberIds;
    expect(roster).toEqual(expect.arrayContaining([first, second]));
  }, 60000);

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

  it("P08 suggestions start on; one member's switch turns them off and back on from Project settings", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    const { bots } = await remote("GET", "/api/bots");
    const lead = bots.find((bot: { name: string }) => bot.name === "Lead fixture");
    const teammate = bots.find((bot: { name: string }) => bot.name === "Current fixture");
    const id = "member-suggestions-fixture";
    await remote("POST", "/api/projects", {
      clientId: id, purpose: "Chart the coast", mode: "chat", members: [lead.id, teammate.id], leadBotId: lead.id,
    });
    await openPage(id);
    const openMembers = async () => {
      await press(button("Project settings"));
      await settle(() => Boolean(button("Members")));
      await press(button("Members"));
    };
    const rowSwitch = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"][aria-label="Project settings"] [role="switch"]')]
      .find((item) => item.closest("label")?.parentElement?.textContent?.includes(name));
    const saved = async () => {
      const { bots: current } = await remote("GET", "/api/bots?messages=0");
      return [lead, teammate].map(({ id: botId }) => current.find((bot: { id: string }) => bot.id === botId)?.suggestNextSteps);
    };
    await openMembers();
    expect([rowSwitch(lead.name), rowSwitch(teammate.name)].map((item) => item?.getAttribute("aria-checked"))).toEqual(["true", "true"]);
    await press(rowSwitch(lead.name));
    await settle(() => rowSwitch(lead.name)?.getAttribute("aria-checked") === "false");
    expect(await saved()).toEqual([false, undefined]);
    await press(button("Close settings"));
    await openMembers();
    expect(rowSwitch(lead.name)?.getAttribute("aria-checked")).toBe("false");
    expect(rowSwitch(teammate.name)?.getAttribute("aria-checked")).toBe("true");
    await press(rowSwitch(lead.name));
    await settle(() => rowSwitch(lead.name)?.getAttribute("aria-checked") === "true");
    expect(await saved()).toEqual([true, undefined]);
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

  it("S11a New thread in the Threads panel starts a new thread in the project, on the server, and opens it", async () => {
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

  it("S11b ⋯ > New thread on Main starts a new thread in the project, on the server, and opens it", async () => {
    const held = await startsNewThread("menu-new-project", async () => {
      await settle(() => Boolean(button("Thread menu")), 5000);
      await press(button("Thread menu"));
      return [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] button')].find((el) => named.test(el.textContent ?? ""));
    });
    expect(held, "a new thread from Main's menu: on the server, open, shown").toEqual({ threads: 1, open: true, shown: true });
  }, 60000);
  it.each(["loaded", "late"])("P09 moves an older project thread with the source page %s and no stream", async timing => {
    const source = `move-source-${timing}`, destination = `move-target-${timing}`;
    const moved = source + "-58";
    const title = "Chart 58";
    const other = "Chart 59";
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    BrowserEvents.offline = true;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let olderHeld = false;
    const page = await openPage(source, async (input, init) => {
      const response = await transport(input, init);
      if (timing === "late" && String(input).startsWith(server.info.url + `/api/groups/${source}/tasks?before=`) && !olderHeld) {
        const captured = await response.clone().json() as { tasks: { threadId: string }[] };
        expect(captured.tasks.some(task => task.threadId === moved)).toBe(true);
        olderHeld = true;
        await gate;
      }
      return response;
    });
    const picker = () => button("Project threads");
    const list = () => document.querySelector('[role="dialog"][aria-label="Project threads"]');
    const rows = () => [...(list()?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
    const nav = (name: string) => rows().find(el => el.querySelector(".truncate")?.textContent === name);
    const older = () => rows().find(el => el.textContent === "Show older");
    const selected = (room: string) => roomOf(room).then(group => group.threadId);
    try {
      await press(picker());
      expect(older()).toBeDefined();
      await press(older());
      if (timing === "loaded") {
        await settle(() => Boolean(nav(title) && nav(other)), 3000);
        expect(nav(title)).toBeDefined();
        expect(nav(other)).toBeDefined();
        await press(nav(title));
      } else {
        await settle(() => olderHeld, 3000);
        expect(olderHeld).toBe(true);
        await press(picker());
      }
      await settle(async () => await selected(source) === moved, 3000);
      expect(await selected(source)).toBe(moved);
      await press(button("Thread menu"));
      await press(button("Move to " + destination));
      await settle(async () => await selected(source) === "project-" + source, 5000);
      expect(await selected(source)).toBe("project-" + source);
      const target = await transport(server.info.url + `/api/groups/${destination}/tasks/${moved}`, { headers });
      expect(target.status).toBe(200);
    } finally {
      await act(async () => { release(); });
    }

    if (!list()) await press(picker());
    await settle(() => !older()?.disabled, 3000);
    expect(list()).toBeTruthy();
    expect.soft(nav(title), "source chat picker after the Move and older page").toBeUndefined();
    if (timing === "loaded") expect(nav(other), "unrelated older source chat").toBeDefined();

    page.rerender(h(StoreProvider, null, h(Page, { id: destination, key: destination })));
    const movedRow = () => [...document.querySelectorAll<HTMLButtonElement>("aside button")].find(el => el.querySelector(".truncate")?.textContent === title);
    await settle(() => Boolean(movedRow()), 3000);
    expect(movedRow(), "destination Threads shows the moved older chat without paging").toBeDefined();
    await press(movedRow());
    await settle(async () => await selected(destination) === moved, 3000);
    expect(await selected(destination)).toBe(moved);
  }, 60000);

  it("explains which pending work Archive cancels before the owner presses it", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    const { DatabaseSync } = await import("node:sqlite");
    const { insertRoomRequest, roomRequestById } = await import("../../server/project-records");
    const { members: [lead] } = await remote("GET", "/api/projects/new-options");
    const { group } = await remote("POST", "/api/projects", {
      clientId: "archive-pending-fixture", purpose: "Sort unfinished work", mode: "chat", members: [lead.id], leadBotId: lead.id,
    });
    const db = new DatabaseSync(join(server.info.dataDir, "messages.db"), { timeout: 5000 });
    try {
      const request = insertRoomRequest(db, {
        groupId: group.id, verb: "room_turn", fromKind: "murage", admissionKey: "archive-pending-fixture",
        toBotId: lead.id, targetThreadId: group.threadId, now: Date.now(), state: "waiting_owner",
      })!;
      await openPage(group.id);
      await press(button("Project settings"));
      await settle(() => Boolean(button("Archive")));
      const archive = button("Archive")!;
      expect(roomRequestById(db, request)?.state).toBe("waiting_owner");
      const notice = document.getElementById(archive.getAttribute("aria-describedby") ?? "");
      const effects = notice && getComputedStyle(notice).display !== "none" ? notice.textContent : undefined;
      await press(archive);
      await settle(() => !button("Archive"));
      const project = await remote("GET", `/api/groups/${group.id}/project`);
      expect({ effects, work: roomRequestById(db, request)?.state, lifecycle: project.lifecycle }).toEqual({
        effects: "It leaves the sidebar. You can bring it back. Open cards and requests will be cancelled. Running work will be interrupted and routines will be paused.",
        work: "cancelled",
        lifecycle: "closed",
      });
    } finally {
      db.close();
    }
  }, 60000);

});
