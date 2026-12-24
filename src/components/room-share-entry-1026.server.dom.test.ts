// @vitest-environment jsdom
// q1026-excerpts (MAIN-RULING r168 F2, DESIGN-PROJECTS-1026 r4 8.1): the "Use private excerpts..." link above the composer is removed
// from the screen in 1.0.26; nothing in its place. The real GroupView talks to a booted Murage server through the app's own api() (only
// the transport base URL is pointed at the booted server), for every kind of chat GroupView draws with a composer: a project and a room.
// A bot's own share request card (RoomShareCard) is not touched.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { initialState, type AppState } from "../state/store";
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

const posixOnly = describe.skipIf(process.platform === "win32");
const realFetch = globalThis.fetch;
let server: VerificationServer, headers: Record<string, string>, roomId = "", seeded = "", restore: () => void;
const roster = async () => await (await realFetch(`${server.info.url}/api/bots?messages=0`, { headers })).json() as { bots: AppState["bots"]; groups: AppState["groups"] };
const flush = async () => { for (let i = 0; i < 8; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const composer = () => document.querySelector("textarea");
const entry = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((el) => /private excerpts/i.test(el.textContent ?? ""));

posixOnly("q1026-excerpts through the booted server", () => {
  beforeAll(async () => {
    seeded = mkdtempSync(join(tmpdir(), "excerpts-seeded-"));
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
    ` }).catch((error: Error) => { const log = /see (\S+)$/.exec(error.message)?.[1]; throw new Error(`${error.message}\n${log ? readFileSync(log, "utf8").slice(-3000) : ""}`); });
    const proof = await (await realFetch(`${server.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    roomId = readFileSync(join(server.info.dataDir, "room-id"), "utf8");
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
    fixture.state = { ...initialState, bots, groups, instances: [], config: { features: { projectsLead: true, roomsQueue: true } } as unknown as AppState["config"] };
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  // One row per GroupView kind that draws a composer (SITES.md): the link sat in the composer dock of each.
  it.each([["a project", () => "seeded-project"], ["a room", () => roomId]])("X1 %s shows its composer with no \"Use private excerpts...\" link", async (_kind, id) => {
    const group = fixture.state.groups.find((row) => row.id === id());
    expect(group, "the server's chat is in the roster").toBeTruthy();
    mount(h(GroupView, { group: group! }));
    await flush();
    await vi.waitFor(() => { if (!composer()) throw new Error("composer not drawn yet"); }, { timeout: 5000 }).catch(() => {});
    await flush();
    expect({ composer: Boolean(composer()), link: entry()?.textContent?.trim() ?? null }, "the composer is drawn and nothing above it offers private excerpts").toEqual({ composer: true, link: null });
  });
});
