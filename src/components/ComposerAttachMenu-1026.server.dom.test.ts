// @vitest-environment jsdom
// q1026-pillsui UI-SIDEBAR-PILLS-1222 4.4 / acceptance B6 (board 06, MAIN 15:39Z): where a room offers private excerpts, the composer
// paperclip opens a two-item menu (Add a file / Add from a private chat); everywhere else it stays a one-click file picker. The real
// GroupView and Composer talk to a booted Murage server through the app's own api() (harness as room-share-entry-1026).
// A bot's own share request card (RoomShareCard) is not touched.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { initialState, type AppState } from "../state/store";
import { setDraftSubject } from "../lib/drafts";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";

const fixture = vi.hoisted(() => ({ state: {} as AppState, dispatch: vi.fn() }));
vi.mock("@/state/store", async (original) => ({
  ...(await original<typeof import("../state/store")>()),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch, refreshInstances: vi.fn(async () => {}), refreshAfterKey: vi.fn() }),
  useStoreActions: () => ({ dispatch: fixture.dispatch }),
  useStoreSelector: (select: (state: AppState) => unknown) => select(fixture.state),
  useStoreSnapshot: () => () => fixture.state,
}));
vi.mock("./CallControls", () => ({ CallBarStrip: () => null, GroupCallButton: () => null, CallOverlaySlot: () => null, CallOverlay: () => null, CallButton: () => null, CallStatus: () => null }));
vi.mock("./ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./PendingApprovalQueue", () => ({ PendingApprovalQueue: () => null }));
vi.mock("./PushToTalk", () => ({ PushToTalk: () => null, browserPushToTalkFacts: () => ({}) }));
const { GroupView } = await import("./GroupView");
const { Composer } = await import("./Composer");

const posixOnly = describe.skipIf(process.platform === "win32");
const realFetch = globalThis.fetch;
let server: VerificationServer, headers: Record<string, string>, roomId = "", offRoomId = "", seeded = "", restore: () => void;
const roster = async () => await (await realFetch(`${server.info.url}/api/bots?messages=0`, { headers })).json() as { bots: AppState["bots"]; groups: AppState["groups"] };
const flush = async () => { for (let i = 0; i < 8; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };

posixOnly("q1026-pillsui paperclip menu through the booted server", () => {
  beforeAll(async () => {
    seeded = mkdtempSync(join(tmpdir(), "attachmenu-seeded-"));
    server = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const {Store}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/store.ts")).href)});
      const store=new Store(()=>({instanceId:'verification',model:'sonnet'}));
      const {database}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/database.ts")).href)});
      const {createProjectRows}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/project-new.ts")).href)});
      const {materializeProjectCreation}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/project-migration.ts")).href)});
      const lead=store.createBot({name:'Lead fixture'},{seedMessages:false});
      createProjectRows(database(),{clientId:'seeded-project',purpose:'Seeded fixture',name:'Seeded fixture',mode:'chat',members:[lead.id],leadBotId:lead.id,folder:${JSON.stringify(seeded)}},[{id:lead.id,name:lead.name}],1);
      materializeProjectCreation(store,'seeded-project');
      const room=store.createGroup('Fixture room',[lead.id],false,undefined,{completed:true});
      fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR,'room-id'),room.id);
      const off=store.createGroup('Memory off room',[lead.id],false,undefined,{completed:true});
      const {ensureScope}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/memory/policy.ts")).href)});
      database().prepare("INSERT INTO memory_scope_bindings VALUES('memory-owner-settings',?,'owner','owner',0,'granted',?) ON CONFLICT(id) DO UPDATE SET intent=excluded.intent")
        .run(ensureScope('conversation','direct'),JSON.stringify({excludedThreadIds:[off.threadId]}));
      fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR,'off-room-id'),off.id);
    ` }).catch((error: Error) => { const log = /see (\S+)$/.exec(error.message)?.[1]; throw new Error(`${error.message}\n${log ? readFileSync(log, "utf8").slice(-3000) : ""}`); });
    const proof = await (await realFetch(`${server.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    roomId = readFileSync(join(server.info.dataDir, "room-id"), "utf8");
    offRoomId = readFileSync(join(server.info.dataDir, "off-room-id"), "utf8");
    restore = installDOMHarness();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value() {} });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value() {} });
  }, 90000);
  afterAll(async () => {
    restore?.(); Reflect.deleteProperty(HTMLElement.prototype, "scrollTo"); Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    await server?.close(); if (seeded) rmSync(seeded, { recursive: true, force: true });
  });
  beforeEach(async () => {
    vi.clearAllMocks();
    window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => realFetch(typeof input === "string" && input.startsWith("/") ? `${server.info.url}${input}` : input, init));
    const { bots, groups } = await roster();
    fixture.state = { ...initialState, bots, groups, instances: [], config: { profile: { subject: "owner" }, features: { projectsLead: true, roomsQueue: true } } as unknown as AppState["config"] };
    localStorage.clear();
    setDraftSubject("owner");
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  const clip = () => document.querySelector<HTMLButtonElement>('button[aria-label="Attach a file"]');
  const items = () => [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')];
  const lookFor = () => document.querySelector<HTMLInputElement>('input[aria-label="What to look for"]');
  const press = async (target: Element, key: string) => { await act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); }); };
  const click = async (target: Element) => { await act(async () => { (target as HTMLElement).click(); }); await flush(); };
  const mountRoom = async (id: string) => {
    const group = fixture.state.groups.find((row) => row.id === id);
    expect(group, "the server's chat is in the roster").toBeTruthy();
    mount(h(GroupView, { group: group! }));
    await flush();
    await vi.waitFor(() => { if (!clip()) throw new Error("paperclip not drawn yet"); }, { timeout: 5000 }).catch(() => {});
    // The room asks the server whether there is anything to add from a private chat; the menu follows its answer.
    const offered = await (await realFetch(`${server.info.url}/api/groups/${id}/room-shares`, { headers })).json() as { botIds?: string[] };
    if (offered.botIds?.length !== 0) await vi.waitFor(async () => { await flush(); if (clip()?.getAttribute("aria-haspopup") !== "menu") throw new Error("menu not offered yet"); }, { timeout: 5000 }).catch(() => {});
    await flush();
  };
  const picked = () => {
    const spy = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (this: HTMLInputElement) { if (this.type !== "file") throw new Error("not the file input"); });
    return spy;
  };

  it.each([["a project", () => "seeded-project"], ["a room", () => roomId]])("B6.1 %s: the paperclip opens Add a file / Add from a private chat on item 1", async (_kind, id) => {
    await mountRoom(id());
    const files = picked();
    expect(clip()?.disabled, "the paperclip is usable").toBe(false);
    await click(clip()!);
    expect({ popup: clip()?.getAttribute("aria-haspopup") ?? null, expanded: clip()?.getAttribute("aria-expanded") ?? null, items: items().map((el) => el.textContent), focus: document.activeElement === items()[0], picker: files.mock.calls.length },
      "one click opens the menu, not the file picker").toEqual({ popup: "menu", expanded: "true", items: ["Add a fileFrom this computer", "Add from a private chatPick parts of a private chat to share here"], focus: true, picker: 0 });
    files.mockRestore();
  });

  it("B6.2 Add a file opens the same file picker", async () => {
    await mountRoom(roomId);
    const files = picked();
    await click(clip()!);
    expect(items().length, "the paperclip opened its two-item menu").toBe(2);
    await click(items()[0]!);
    expect({ picker: files.mock.calls.length, menu: items().length }, "item 1 clicks the composer's file input and closes the menu").toEqual({ picker: 1, menu: 0 });
    files.mockRestore();
  });

  it("B6.3 Add from a private chat opens the room-share picker, and Find reaches the server", async () => {
    await mountRoom(roomId);
    await click(clip()!);
    expect(items().length, "the paperclip opened its two-item menu").toBe(2);
    await press(items()[0]!, "ArrowDown");
    expect(document.activeElement, "ArrowDown moves to item 2").toBe(items()[1]);
    await click(items()[1]!);
    await vi.waitFor(() => { if (!lookFor()) throw new Error("picker not drawn yet"); }, { timeout: 5000 }).catch(() => {});
    expect({ picker: Boolean(lookFor()), focus: document.activeElement === lookFor(), menu: items().length }, "the picker opens with its search field focused").toEqual({ picker: true, focus: true, menu: 0 });
    const asks: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const reply = await realFetch(typeof input === "string" && input.startsWith("/") ? `${server.info.url}${input}` : input, init);
      if (String(input).endsWith("/room-shares")) asks.push(`${init?.method} ${reply.status}`);
      return reply;
    });
    const input = lookFor()!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "fixture words"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    const find = [...document.querySelectorAll<HTMLButtonElement>("button")].find((el) => el.textContent === "Find")!;
    await click(find);
    await vi.waitFor(() => { if (!asks.length) throw new Error("no ask yet"); }, { timeout: 5000 }).catch(() => {});
    await flush();
    expect({ asks, answered: Boolean(document.querySelector('[role="status"]')?.textContent) || !lookFor() }, "Find posts to the room-share route and shows its answer").toEqual({ asks: ["POST 200"], answered: true });
  });

  it("a room with memory off, where the server refuses every ask, keeps the one-click file picker (ASK-12-22-5)", async () => {
    const refused = await realFetch(`${server.info.url}/api/groups/${offRoomId}/room-shares`, { method: "POST", headers, body: JSON.stringify({ botId: fixture.state.groups.find((row) => row.id === offRoomId)!.memberIds[0], query: "fixture" }) });
    expect(refused.status, "set-up: the server refuses here").toBe(403);
    await mountRoom(offRoomId);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await flush();
    const files = picked();
    await click(clip()!);
    expect({ popup: clip()?.getAttribute("aria-haspopup") ?? null, picker: files.mock.calls.length, menu: items().length }).toEqual({ popup: null, picker: 1, menu: 0 });
    files.mockRestore();
  });

  it("B6.4 Escape closes the menu and gives focus back to the paperclip", async () => {
    await mountRoom(roomId);
    await click(clip()!);
    expect(items().length, "the paperclip opened its two-item menu").toBe(2);
    await press(items()[0]!, "Escape");
    expect({ menu: items().length, focus: document.activeElement === clip(), expanded: clip()?.getAttribute("aria-expanded") }, "closed, focus on the paperclip").toEqual({ menu: 0, focus: true, expanded: "false" });
  });

  it("B6.5 guard: a direct chat keeps the one-click file picker", async () => {
    const bot = fixture.state.bots[0]!;
    mount(h(Composer, { bot }));
    await flush();
    const files = picked();
    await click(clip()!);
    expect({ popup: clip()?.getAttribute("aria-haspopup") ?? null, picker: files.mock.calls.length, menu: items().length }, "no menu, the file picker opens at once").toEqual({ popup: null, picker: 1, menu: 0 });
    files.mockRestore();
  });
});
