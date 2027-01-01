// @vitest-environment jsdom
// Owners: Sources + Files drop + Memory drop on the project page's Context, and the one project-folder rule of the
// project routes = q1026-proj-sources; the project page and its search box = q1026-proj-ui; rulings + ledger = MAIN
// (MAIN-RULING board :21524 on QUESTION :21480, ledger P06 P07). OPEN NO-OWNER none.
// The real GroupView talks to a booted Murage server through the app's own api(); only the transport base URL is pointed
// at the booted server (and a jsdom File is handed to it as bytes). Each project is made by the real New-project route
// (POST /api/projects), so its folder lives only in its work roots and the room has no folder of its own.
// C1 Context shows Sources with + Add, its first row the folder the project saves to, the same folder the server lists.
// C2 a file dropped on Sources is copied into that folder and listed as a source, on the server and in the panel.
// C3 a file dropped on Context's Memory reaches the memory-drop route once.
// C4 a file dropped on Context's Files lands in the project's folder (work_roots[0]) and says where.
// C5 a project with no folder refuses a Files drop with the server's own line, and nothing is written.
import { existsSync, mkdirSync, renameSync, writeFileSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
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
let server: VerificationServer, headers: Record<string, string>, leadId = "", restore: () => void;
const dirs: string[] = [];
let calls: Array<{ method: string; path: string }> = [];
/** What the server answered the memory-drop route (its line, or its refusal), read off the real response. */
let memoryAnswers: Array<{ kept?: number; line?: string; undo?: unknown; error?: string }> = [];
const remote = async (method: string, path: string, body?: unknown) => (await realFetch(`${server.info.url}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).json() as Promise<any>;
const flush = async () => { for (let i = 0; i < 8; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const panel = () => document.querySelector<HTMLElement>('aside[aria-label="Side panel"]');
const sources = () => panel()?.querySelector<HTMLElement>('section[aria-label="Sources"]');
const button = (name: string, root: ParentNode | null | undefined) => [...(root?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((el) => el.textContent?.trim() === name);
const bytes = (blob: Blob) => new Promise<ArrayBuffer>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result as ArrayBuffer); reader.onerror = reject; reader.readAsArrayBuffer(blob); });
/** A project made by the real New-project route; its folder, when given, is kept only as its first work root. */
const newProject = async (name: string, folder?: string) => {
  const made = await remote("POST", "/api/projects", { clientId: `ctx-${name}-${Date.now()}`, purpose: `Fixture ${name}`, mode: "chat", members: [leadId], leadBotId: leadId, ...(folder ? { folder } : {}) });
  expect(made.group?.id, `setup: project made: ${JSON.stringify(made).slice(0, 300)}`).toBeTruthy();
  expect({ cwd: made.group.cwd, roots: (made.settings?.workRoots ?? []).map((root: { path: string }) => root.path) }, "setup: the folder is only a work root").toEqual({ cwd: undefined, roots: folder ? [realpathSync(folder)] : [] });
  return made.group.id as string;
};
/** The project's page through GroupView, Context open. */
const openPage = async (id: string) => {
  const { bots, groups } = await remote("GET", "/api/bots?messages=0") as { bots: AppState["bots"]; groups: AppState["groups"] };
  fixture.state = { ...fixture.state, bots, groups };
  mount(h(GroupView, { group: groups.find((row) => row.id === id)! }));
  await flush();
  const tab = [...(panel()?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])].find((el) => el.textContent?.trim() === "Context");
  if (tab) { await act(async () => { tab.click(); }); await flush(); }
};
/** Drops files on a zone the way the browser does; a page without the zone fails at the witness's own expect. */
const drop = async (zone: Element | null | undefined, files: File[]) => {
  if (!zone) return;
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { items: files.map((file) => ({ kind: "file", webkitGetAsEntry: () => ({ name: file.name, isFile: true, isDirectory: false }), getAsFile: () => file })), files } });
  await act(async () => { zone.dispatchEvent(event); });
  await flush();
};
const folderFor = (name: string) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), `ctx-${name}-`))); dirs.push(dir); return dir; };

posixOnly("q1026-proj-sources: Sources, Files and Memory drops on the project page's Context, through the booted server", () => {
  beforeAll(async () => {
    server = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const {Store}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/store.ts")).href)});
      const store=new Store(()=>({instanceId:'verification',model:'sonnet'}));
      const lead=store.createBot({name:'Lead fixture'},{seedMessages:false});
      fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR,'lead-id'),lead.id);
    ` }).catch((error: Error) => { const log = /see (\S+)$/.exec(error.message)?.[1]; throw new Error(`${error.message}\n${log ? readFileSync(log, "utf8").slice(-3000) : ""}`); });
    const proof = await (await realFetch(`${server.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    leadId = readFileSync(join(server.info.dataDir, "lead-id"), "utf8");
    restore = installDOMHarness();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value() {} });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value() {} });
  }, 90000);
  afterAll(async () => {
    restore?.(); Reflect.deleteProperty(HTMLElement.prototype, "scrollTo"); Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    await server?.close(); for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    vi.clearAllMocks();
    calls = [];
    memoryAnswers = [];
    window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    // The app's own api() goes to the booted server; nothing answers in its place.
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof input !== "string" || !input.startsWith("/")) return realFetch(input, init);
      calls.push({ method: init?.method ?? "GET", path: input.split("?")[0]! });
      const body = init?.body instanceof window.Blob ? await bytes(init.body) : init?.body;
      const response = await realFetch(`${server.info.url}${input}`, { ...init, body });
      if (input.endsWith("/project/memory-drop")) memoryAnswers.push(await response.clone().json());
      return response;
    });
    fixture.state = { ...initialState, bots: [], groups: [], instances: [], config: { features: { projectsLead: true, roomsQueue: true } } as unknown as AppState["config"] };
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it("C1 Context shows Sources with + Add, its first row the folder the project saves to, as the server lists it", async () => {
    const folder = folderFor("c1");
    const id = await newProject("c1", folder);
    await openPage(id);
    await vi.waitFor(() => { if (!sources()?.querySelector("[data-source]")) throw new Error("not listed yet"); }, { timeout: 5000 }).catch(() => {});
    const listed = (await remote("GET", `/api/groups/${id}/project/sources`)).sources as Array<{ path?: string; savesHere?: boolean }>;
    const firstRow = sources()?.querySelector("[data-source]")?.textContent ?? "";
    expect({ add: Boolean(button("Add", sources())), firstRow: firstRow.includes(`${basename(folder)} Saves here`), server: listed.find((row) => row.savesHere)?.path },
      "Sources on Context: + Add, and the Saves here row is the project's folder on the page and on the server").toEqual({ add: true, firstRow: true, server: folder });
  }, 60000);

  it("C2 a file dropped on Sources is copied into the project folder and listed as a source", async () => {
    const folder = folderFor("c2");
    const id = await newProject("c2", folder);
    await openPage(id);
    await drop(sources()?.querySelector('[data-drop="sources"]'), [new File(["field notes"], "field-notes.txt")]);
    await vi.waitFor(() => { if (!sources()?.textContent?.includes("Copied in as a reference")) throw new Error("not listed yet"); }, { timeout: 5000 }).catch(() => {});
    const listed = ((await remote("GET", `/api/groups/${id}/project/sources`)).sources as Array<{ kind: string; name: string }>).filter((row) => row.kind === "file").map((row) => row.name);
    expect({ listed, onDisk: existsSync(join(folder, "field-notes.txt")), shown: [...(sources()?.querySelectorAll("[data-source]") ?? [])].some((row) => row.textContent?.includes("field-notes.txt")) },
      "the dropped file is in the project folder, a source on the server and a row in Sources").toEqual({ listed: ["field-notes.txt"], onDisk: true, shown: true });
  }, 60000);

  it("C3 a file dropped on Context's Memory reaches the memory-drop route once", async () => {
    const id = await newProject("c3", folderFor("c3"));
    await openPage(id);
    const memory = panel()?.querySelector('section[aria-label="Memory"] [data-drop="memory"]');
    await drop(memory, [new File(["The launch is on the 14th."], "stand-notes.txt")]);
    // "Loading" is a status too: the list behind the zone is still being read, which is not the drop's answer.
    await vi.waitFor(() => { if (![...(memory?.querySelectorAll('[role="status"], [role="alert"]') ?? [])].some((note) => note.textContent !== "Loading")) throw new Error("no answer yet"); }, { timeout: 30000, interval: 300 }).catch(() => {});
    // The zone shows the route's own answer word for word (FABLE :21619 M4: any alert, e.g. a client-side failure, passed before),
    // and that answer is the route reading the file (every read answers kept + line), not refusing it (r20 self-review M1: a refusal shown as an alert passed too); what is kept and its Undo are MD-W1/W2/W7's (server/project-memory-drop-1026.boot.test.ts).
    const said = memoryAnswers.map((answer) => `${answer.line ?? ""}${answer.undo ? " · Undo" : ""}`);
    expect({ sent: calls.filter((call) => call.path.endsWith("/project/memory-drop")), answers: memoryAnswers.map((answer) => ({ read: typeof answer.kept === "number" && typeof answer.line === "string" && answer.line.length > 0, error: answer.error ?? null })), shown: memory?.querySelector('[role="status"]')?.textContent ?? null },
      "Context's Memory takes the drop and shows the line the server's memory-drop route answered").toEqual({ sent: [{ method: "POST", path: `/api/groups/${id}/project/memory-drop` }], answers: [{ read: true, error: null }], shown: said[0] ?? "(no answer)" });
  }, 60000);

  it("C4 a file dropped on Context's Files lands in the project's folder (its first work root) and says where", async () => {
    const folder = folderFor("c4");
    const id = await newProject("c4", folder);
    await openPage(id);
    const files = panel()?.querySelector('section[aria-label="Files"] [data-drop="files"]');
    await drop(files, [new File(["chapter one"], "chapter-1.md")]);
    await vi.waitFor(() => { if (!existsSync(join(folder, "chapter-1.md"))) throw new Error("not there yet"); }, { timeout: 5000 }).catch(() => {});
    expect({ written: existsSync(join(folder, "chapter-1.md")) ? readFileSync(join(folder, "chapter-1.md"), "utf8") : null, says: files?.querySelector('[role="status"]')?.textContent ?? null },
      "the file is in work_roots[0] and Files says so").toEqual({ written: "chapter one", says: `Copied 1 file into ${basename(folder)}` });
  }, 60000);

  it("C5 a project with no folder refuses a Files drop with the server's line, and nothing is written", async () => {
    const id = await newProject("c5");
    await openPage(id);
    const files = panel()?.querySelector('section[aria-label="Files"] [data-drop="files"]');
    await drop(files, [new File(["x"], "stray.md")]);
    await vi.waitFor(() => { if (!files?.querySelector('[role="alert"]')) throw new Error("no answer yet"); }, { timeout: 5000 }).catch(() => {});
    expect({ refused: files?.querySelector('[role="alert"]')?.textContent ?? null, sent: calls.filter((call) => call.path.endsWith("/project/files")).map((call) => call.method), dataDirHasIt: readdirSync(server.info.dataDir, { recursive: true }).some((entry) => String(entry).endsWith("stray.md")) },
      "Files takes the drop, the server refuses it and nothing lands").toEqual({ refused: "stray.md: Pick a folder for this project first.", sent: ["PUT"], dataDirHasIt: false });
  }, 60000);

  it("C9 the owner can still browse the saved path after replacing its directory", async () => {
    const parent = folderFor("c9");
    const folder = join(parent, "work");
    mkdirSync(folder);
    const id = await newProject("c9", folder);
    renameSync(folder, join(parent, "previous"));
    mkdirSync(folder);
    writeFileSync(join(folder, "plan.txt"), "replacement folder");
    const path = `/api/groups/${id}/project/files`;
    const listing = await remote("GET", `${path}?view=tree`);
    const preview = await remote("GET", `${path}?view=preview&path=plan.txt`);
    const scoped = await realFetch(`${server.info.url}${path}?view=preview&path=plan.txt`);
    const scopedBody = await scoped.text();
    expect({
      files: listing.entries?.map((row: { name: string }) => row.name),
      revises: listing.entries?.some((row: { revision?: string }) => row.revision !== undefined),
      preview: preview.content, scopedRead: scoped.ok || scopedBody.includes("replacement folder"),
    }, "the owner sees the current saved path with no file revision scan or unproved preview").toEqual({
      files: ["plan.txt"], revises: false, preview: "replacement folder", scopedRead: false,
    });
  }, 60000);
});
