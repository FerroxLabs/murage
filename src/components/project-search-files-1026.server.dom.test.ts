// @vitest-environment jsdom
// Owners: file names in "Search this project" (the files half of the header search and its route GET
// /api/groups/:id/project/files) = q1026-proj-sources; the search box, its thread/message/memory halves = q1026-proj-ui;
// rulings + ledger = MAIN (ledger P09 "file-name search = q1026-proj-sources", design r4 6.7 (d) and its row "Search a word
// that is in a thread, a memory and a file name"). OPEN NO-OWNER none.
// The real GroupView talks to a booted Murage server through the app's own api(); only the transport base URL is pointed
// at the booted server. Two projects, each made by createProjectRows with its own folder (as the create route does).
// F1 the header box finds this project's message, its memory AND the file whose name holds the word, as "File · <folder>", and no
//    file of the other project, no hidden or node_modules file, nothing behind a link; picking the file opens Context.
// F2 the route answers only names in the project's own folder, whatever the case, never contents, never through a link.
// F3 (ASTRA b8268f71f2 High 2, design r4 6.7 (d) row "a word that is in a thread, a memory and a file name") one word
//    finds the project's memory and its file even when twelve messages hold it too: the one 12-row cap keeps both.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
let server: VerificationServer, headers: Record<string, string>, mine = "", other = "", outside = "", restore: () => void;
const remote = async (method: string, path: string, body?: unknown) => (await realFetch(`${server.info.url}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).json() as Promise<any>;
const files = async (group: string, q: string) => (await remote("GET", `/api/groups/${group}/project/files?q=${encodeURIComponent(q)}`)).files;
const flush = async () => { for (let i = 0; i < 8; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const panel = () => document.querySelector<HTMLElement>('aside[aria-label="Side panel"]');
const results = () => document.querySelector('[role="listbox"][aria-label="Search results"]');

posixOnly("q1026-proj-sources: file names in Search this project, through the booted server", () => {
  beforeAll(async () => {
    mine = mkdtempSync(join(tmpdir(), "proj-search-mine-"));
    other = mkdtempSync(join(tmpdir(), "proj-search-other-"));
    outside = mkdtempSync(join(tmpdir(), "proj-search-outside-"));
    mkdirSync(join(mine, "notes")); writeFileSync(join(mine, "notes", "harbour-map-1902.pdf"), "map");
    mkdirSync(join(mine, ".cache")); writeFileSync(join(mine, ".cache", "harbour-hidden.txt"), "x");
    mkdirSync(join(mine, "node_modules", "pkg"), { recursive: true }); writeFileSync(join(mine, "node_modules", "pkg", "harbour-dep.js"), "x");
    writeFileSync(join(mine, "plain.txt"), "the harbour is only in this file's words");
    writeFileSync(join(outside, "harbour-outside.txt"), "x");
    symlinkSync(outside, join(mine, "linked"));
    symlinkSync(join(outside, "harbour-outside.txt"), join(mine, "harbour-link.txt"));
    writeFileSync(join(other, "harbour-other-project.txt"), "x");
    server = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const {Store}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/store.ts")).href)});
      const store=new Store(()=>({instanceId:'verification',model:'sonnet'}));
      const {database}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/database.ts")).href)});
      const {createProjectRows}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/project-new.ts")).href)});
      const {materializeProjectCreation}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/project-migration.ts")).href)});
      const lead=store.createBot({name:'Lead fixture'},{seedMessages:false});
      for (const [id,folder] of [['search-mine',${JSON.stringify(mine)}],['search-other',${JSON.stringify(other)}]]) {
        createProjectRows(database(),{clientId:id,purpose:'Fixture '+id,name:'Fixture '+id,mode:'chat',members:[lead.id],leadBotId:lead.id,folder},[{id:lead.id,name:lead.name}],1);
        materializeProjectCreation(store,id);
      }
    ` }).catch((error: Error) => { const log = /see (\S+)$/.exec(error.message)?.[1]; throw new Error(`${error.message}\n${log ? readFileSync(log, "utf8").slice(-3000) : ""}`); });
    const proof = await (await realFetch(`${server.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    restore = installDOMHarness();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value() {} });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value() {} });
  }, 90000);
  afterAll(async () => {
    restore?.(); Reflect.deleteProperty(HTMLElement.prototype, "scrollTo"); Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    await server?.close(); for (const dir of [mine, other, outside]) if (dir) rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    vi.clearAllMocks();
    window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    // The app's own api() and its desktop proof go to the booted server; nothing answers in its place.
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => realFetch(typeof input === "string" && input.startsWith("/") ? `${server.info.url}${input}` : input, init));
    const { bots, groups } = await remote("GET", "/api/bots?messages=0") as { bots: AppState["bots"]; groups: AppState["groups"] };
    fixture.state = { ...initialState, bots, groups, instances: [], config: { features: { projectsLead: true, roomsQueue: true } } as unknown as AppState["config"] };
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it("F1 the header search finds this project's message and its file by name, nothing of the other project, hidden, node_modules or behind a link; the file opens Context", async () => {
    await remote("POST", "/api/groups/search-mine/messages", { text: "The harbour plan is due Friday." }); await rememberInProject("search-mine", "Harbour dues fall due on the 1st.");
    const { groups } = await remote("GET", "/api/bots?messages=0") as { groups: AppState["groups"] };
    fixture.state = { ...fixture.state, groups };
    mount(h(GroupView, { group: groups.find((row) => row.id === "search-mine")! }));
    await flush();
    await act(async () => document.querySelector<HTMLButtonElement>('header button[aria-label="Search this project"]')!.click());
    const input = document.querySelector<HTMLInputElement>('header input[aria-label="Search this project"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    const options = () => [...(results()?.querySelectorAll('[role="option"]') ?? [])].map((el) => el.textContent ?? "");
    // Typed again until the message is indexed (the message half is not this lane's and is there on the pre-fix build too).
    await vi.waitFor(async () => {
      if (input) { await act(async () => { setter.call(input, ""); input.dispatchEvent(new Event("input", { bubbles: true })); }); await act(async () => { setter.call(input, "harbour"); input.dispatchEvent(new Event("input", { bubbles: true })); }); await flush(); }
      if (!options().some((text) => text.includes("harbour plan"))) throw new Error("message not found yet");
    }, { timeout: 15000, interval: 500 }).catch(() => {});
    expect(options().some((text) => text.includes("harbour plan")), "setup: the project's message is found (proj-ui half)").toBe(true);
    expect({ memory: options().filter((text) => text.includes("Harbour dues")), files: options().filter((text) => /\.(pdf|txt|js)/.test(text)) }, "one word: the project's memory, and its file by name with its folder; nothing else named harbour").toEqual({ memory: ["Harbour dues fall due on the 1st.Memory"], files: ["harbour-map-1902.pdfFiles · notes"] });
    const file = [...(results()?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? [])].find((el) => el.textContent?.startsWith("harbour-map-1902.pdf"));
    await act(async () => { file?.click(); }); await flush();
    expect(panel()?.querySelector('[role="tab"][aria-selected="true"]')?.textContent, "picking the file opens Context, where Files is").toBe("Context");
  }, 60000);

  it("F3 one word finds the project's memory and its file next to twelve matching messages: the 12-row cap keeps both", async () => {
    for (let i = 1; i <= 12; i++) await remote("POST", "/api/groups/search-mine/messages", { text: `Harbour log entry ${i}.` });
    let room = "";
    await vi.waitFor(async () => { room = (await remote("GET", "/api/memory/status")).scopes?.find((item: { kind: string; ownerKey: string }) => item.kind === "room" && item.ownerKey === "search-mine")?.id ?? ""; if (!room) throw new Error("no partition yet"); }, { timeout: 30000, interval: 500 });
    const kept = (await remote("POST", "/api/memory/action", { action: "remember", actionId: "proj-sources-f3-remember", text: "Harbour fees are paid on the 3rd." })).record as { id: string; version: number };
    await remote("POST", "/api/memory/action", { action: "promote", id: kept.id, version: kept.version, scopeId: room });
    // Setup, the same with or without the fix: the message search already answers a full box (12) of this project's
    // messages, so the box below is full whatever ran before (FABLE :21619 M1: F3 run alone saw 10-11 rows).
    await vi.waitFor(async () => { const page = await remote("GET", "/api/search?view=chats&q=harbour&group=search-mine&limit=12") as { hits?: unknown[] }; if ((page.hits?.length ?? 0) < 12) throw new Error("messages not indexed yet"); }, { timeout: 30000, interval: 500 });
    const { groups } = await remote("GET", "/api/bots?messages=0") as { groups: AppState["groups"] };
    fixture.state = { ...fixture.state, groups };
    mount(h(GroupView, { group: groups.find((row) => row.id === "search-mine")! }));
    await flush();
    await act(async () => document.querySelector<HTMLButtonElement>('header button[aria-label="Search this project"]')!.click());
    const input = document.querySelector<HTMLInputElement>('header input[aria-label="Search this project"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    const options = () => [...(results()?.querySelectorAll('[role="option"]') ?? [])].map((el) => el.textContent ?? "");
    // Typed again until the messages are indexed (the message half is not this lane's and is there on the pre-fix build too).
    await vi.waitFor(async () => {
      if (input) { await act(async () => { setter.call(input, ""); input.dispatchEvent(new Event("input", { bubbles: true })); }); await act(async () => { setter.call(input, "harbour"); input.dispatchEvent(new Event("input", { bubbles: true })); }); await flush(); }
      if (options().filter((text) => /Harbour log entry/.test(text)).length < 8) throw new Error("messages not found yet");
    }, { timeout: 20000, interval: 500 }).catch(() => {});
    expect(options().filter((text) => /Harbour log entry/.test(text)).length, "setup: the messages fill the box (proj-ui half)").toBeGreaterThanOrEqual(8);
    expect({ rows: options().length, memory: options().filter((text) => text.includes("Harbour fees are paid")), file: options().filter((text) => /\.(pdf|txt|js)/.test(text)) },
      "twelve rows, and among them the project's memory and its file").toEqual({ rows: 12, memory: ["Harbour fees are paid on the 3rd.Memory"], file: ["harbour-map-1902.pdfFiles · notes"] });
  }, 90000);

  it("F2 the route answers names in the project's own folder only, whatever the case, never contents, never through a link", async () => {
    expect(await files("search-mine", "harbour"), "only notes/harbour-map-1902.pdf: not hidden, not node_modules, not a link, not plain.txt's words").toEqual(["notes/harbour-map-1902.pdf"]);
    expect(await files("search-mine", "HARBOUR"), "the same, whatever the case").toEqual(["notes/harbour-map-1902.pdf"]);
    expect(await files("search-other", "harbour"), "the other project finds only its own file").toEqual(["harbour-other-project.txt"]);
    expect(await files("search-mine", ".."), "a path word finds nothing").toEqual([]);
    expect(await files("search-mine", ""), "no words, no files").toEqual([]);
  });
});

/** Keeps a line in the project's own memory (its room scope, which the project's first turn opens), as the owner's
 * remember + copy to the project does (MAIN-RULING :21524 (e): one memory hit in F1). */
async function rememberInProject(groupId: string, text: string) {
  let room = "";
  await vi.waitFor(async () => { room = (await remote("GET", "/api/memory/status")).scopes?.find((item: { kind: string; ownerKey: string }) => item.kind === "room" && item.ownerKey === groupId)?.id ?? ""; if (!room) throw new Error("no partition yet"); }, { timeout: 30000, interval: 500 });
  const kept = (await remote("POST", "/api/memory/action", { action: "remember", actionId: `proj-sources-${groupId}-${text.length}`, text })).record as { id: string; version: number };
  await remote("POST", "/api/memory/action", { action: "promote", id: kept.id, version: kept.version, scopeId: room });
}
