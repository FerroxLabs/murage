// @vitest-environment jsdom
// q1026-proj-ui real-server leg (MAIN-RULING 1.0.26 projects: witnesses through the real server route). The real
// NewProjectDialog and the real GroupView talk to a booted Murage server through the app's own api(): only the
// transport base URL is pointed at the booted server. The store state is the server's own roster answer.
// S1 New project creates, on the server, a chat-mode project named from what it is for, led by the one bot, saving
//    in the picked folder; S2 the page for a project the server created with a folder (createProjectRows, as the
//    create route does) is one header row with the Threads | Context panel (Main first) and Context names that folder;
// S5 (P09 D10e) a project the server just created shows, on Main, the starters made from the purpose the server holds.
// S3 settings > Memory lists what the server's project partition (the room scope of the project) holds, and Forget
//    removes it from the server.
// S8 (P05 Add, on the P16 server save) "+ Add memory" on the page's Context opens settings > Memory; Add keeps the owner's
//    line in the project's partition on the server, once, and in no other scope (not the owner's general preferences).
// S9 (P05 Add) a project closed on the server while its settings are open: Add shows the server's refusal and nothing is
//    written anywhere, never a "Remembered" notice.
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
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
const { default: NewProjectDialog } = await import("./NewProjectDialog");

const posixOnly = describe.skipIf(process.platform === "win32");
const realFetch = globalThis.fetch;
let server: VerificationServer, headers: Record<string, string>, leadId = "", folder = "", seeded = "", restore: () => void;
const remote = async (method: string, path: string, body?: unknown) => (await realFetch(`${server.info.url}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).json() as Promise<any>;
const KINDS = ["fact", "self-trait", "relation", "commitment", "concern", "checkpoint", "episode", "evidence"];
const partition = async (groupId: string) => {
  const scope = (await remote("GET", "/api/memory/status")).scopes?.find((item: { kind: string; ownerKey: string }) => item.kind === "room" && item.ownerKey === groupId);
  return scope ? ((await remote("POST", "/api/memory/action", { action: "list", scopeId: scope.id, state: "active", kinds: KINDS })).records ?? []) as Array<{ id: string; text: string; kind: string }> : [];
};
/** Every scope holding a memory with these words, in any state (read-only from the server's own database). */
const holders = async (text: string) => {
  const db = new DatabaseSync(join(server.info.dataDir, "messages.db"), { readOnly: true });
  try { db.exec("PRAGMA busy_timeout=10000"); return (db.prepare("SELECT scope_id FROM memory_records WHERE text=?").all(text) as Array<{ scope_id: string }>).map((row) => row.scope_id); } finally { db.close(); }
};
/** The project's close time as the server wrote it (read-only, only to wait for the background close). */
const closedAt = (groupId: string) => {
  const db = new DatabaseSync(join(server.info.dataDir, "messages.db"), { readOnly: true });
  try { db.exec("PRAGMA busy_timeout=10000"); return (db.prepare("SELECT closed_at FROM project_settings WHERE group_id=?").get(groupId) as { closed_at: number | null } | undefined)?.closed_at ?? null; } finally { db.close(); }
};
const roomOf = async (groupId: string) => ((await remote("GET", "/api/memory/status")).scopes ?? []).find((item: { kind: string; ownerKey: string }) => item.kind === "room" && item.ownerKey === groupId)?.id as string | undefined;
/** A project made through the real create route, with its partition (room scope) in place. */
const newProject = async (name: string) => {
  const made = await remote("POST", "/api/projects", { clientId: `proj-ui-add-${name}-${Date.now()}`, purpose: `Fixture ${name}`, mode: "chat", members: [leadId], leadBotId: leadId });
  const group = made.group as { id: string };
  expect(group?.id, `setup: project made: ${JSON.stringify(made).slice(0, 300)}`).toBeTruthy();
  let room: string | undefined;
  await vi.waitFor(async () => { room = await roomOf(group.id); if (!room) throw new Error("no partition yet"); }, { timeout: 30000, interval: 500 });
  return { id: group.id, room: room! };
};
const typeInto = async (el: HTMLInputElement | null | undefined, value: string) => {
  if (!el) return;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { setter.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true })); }); await flush();
};
const roster = async () => await remote("GET", "/api/bots?messages=0") as { bots: AppState["bots"]; groups: AppState["groups"] };
const flush = async () => { for (let i = 0; i < 8; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const button = (name: string | RegExp, root: ParentNode = document) => [...root.querySelectorAll<HTMLButtonElement>("button")].find((el) => typeof name === "string" ? el.textContent?.trim() === name || el.getAttribute("aria-label") === name : name.test(el.textContent ?? ""));
const click = async (el: HTMLElement | undefined) => { expect(el, "control to press").toBeTruthy(); await act(async () => { el!.click(); }); await flush(); };
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Project settings"]');
const panel = () => document.querySelector<HTMLElement>('aside[aria-label="Side panel"]');
// Presses a control when the page has it; a page without it fails at the witness's own behavioural expect instead of here.
const press = async (el: HTMLElement | undefined) => { if (el) { await act(async () => { el.click(); }); await flush(); } };
const openContext = async () => { const p = panel(); await press(p ? button("Context", p) : undefined); };

posixOnly("q1026-proj-ui through the booted server", () => {
  beforeAll(async () => {
    folder = mkdtempSync(join(tmpdir(), "proj-ui-saves-"));
    seeded = mkdtempSync(join(tmpdir(), "proj-ui-seeded-"));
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
    await server?.close(); for (const dir of [folder, seeded]) if (dir) rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    vi.clearAllMocks();
    window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    // The app's own api() and its desktop proof go to the booted server; nothing answers in its place.
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => realFetch(typeof input === "string" && input.startsWith("/") ? `${server.info.url}${input}` : input, init));
    const { bots, groups } = await roster();
    fixture.state = { ...initialState, bots, groups, instances: [], config: { features: { projectsLead: true, roomsQueue: true } } as unknown as AppState["config"] };
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it("A15 S1 New project: the server holds a chat-mode project named from what it is for, led by the one bot, saving in the picked folder", async () => {
    vi.stubGlobal("muragebox", { pickFolder: vi.fn(async () => folder) });
    const before = new Set((await roster()).groups.map((group) => group.id));
    mount(h(NewProjectDialog, { onClose: vi.fn() }));
    await vi.waitFor(() => { if (!document.querySelector("#project-new-form")?.textContent?.includes("Lead fixture")) throw new Error("options not loaded"); }, { timeout: 10000 }).catch(() => {});
    const form = document.querySelector<HTMLFormElement>("#project-new-form")!;
    await click(button("Add folder", form));
    const what = form.querySelector<HTMLInputElement | HTMLTextAreaElement>("input:not([type]), input[type=text], textarea")!;
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(what), "value")!.set!;
    await act(async () => { setter.call(what, "Plan the Lisbon book launch"); what.dispatchEvent(new Event("input", { bubbles: true })); });
    for (const box of form.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) if (!box.checked) await click(box);
    await click(button(/^Create( project)?$/));
    let created: AppState["groups"][number] | undefined;
    await vi.waitFor(async () => { created = (await roster()).groups.find((group) => !before.has(group.id)); if (!created) throw new Error("not created yet"); }, { timeout: 10000 }).catch(() => {});
    expect(created, "Create reached the server and made a project").toBeTruthy();
    const project = await remote("GET", `/api/groups/${created!.id}/project`);
    // The create route keeps chat mode as a "conversation" project with its board (server/project-new.ts createProjectRows).
    expect(project.settings, "chat mode, led by the one bot").toMatchObject({ mode: "conversation", parts: { board: true, review: true, digest: false }, leadBotId: leadId });
    expect(created!.name, "named from what it is for").toBe("Lisbon book launch");
    expect(created!.memberIds).toEqual([leadId]);
    expect(project.settings.workRoots.map((root: { path: string }) => root.path), "saves in the picked folder").toEqual([realpathSync(folder)]);
    expect(fixture.dispatch.mock.calls.some(([action]) => (action as { type: string; id?: string }).type === "select" && (action as { id?: string }).id === created!.id), "the created project is opened").toBe(true);
  });

  it("H106 sources help describes file changes on supported engines", async () => {
    mount(h(NewProjectDialog, { onClose: vi.fn() }));
    await flush();
    expect(document.querySelector("#project-new-form fieldset")?.textContent).toContain(
      "Bots can change files in these folders without asking you when their engine supports it. Add more folders, or Drive and Notion, any time.",
    );
  });

  it("H106 project work-profile confirmation describes file changes on supported engines", async () => {
    const group = fixture.state.groups.find(row => row.id === "seeded-project")!;
    const path = `/api/groups/${group.id}/project`;
    const initial = await remote("GET", path);
    await remote("PATCH", `${path}/work-profile`, { expectedRevision: initial.settings.revision, workProfile: "ask" });
    const project = await remote("GET", path);
    const { default: ProjectSettingsDialog } = await import("./ProjectSettingsDialog");
    mount(h(ProjectSettingsDialog, { group, members: fixture.state.bots, project, initialTab: "advanced",
      onClose: vi.fn(), onContext: vi.fn(), onDelete: vi.fn() }));
    await click(button("Ask before every change"));
    await vi.waitFor(async () => expect((await remote("GET", path)).settings.workProfile).toBe("auto-in-roots"), { timeout: 5000 });
    await flush();
    expect(dialog()?.querySelector('[role="status"]')?.textContent).toBe(
      "Bots can change files in the folder without asking you when their engine supports it.",
    );
  });

  it("S2 a server-created project: one header row, Threads | Context with Main first, and Context names the folder it saves to", async () => {
    const group = fixture.state.groups.find((row) => row.id === "seeded-project");
    expect(group, "the seeded project on the server").toBeTruthy();
    mount(h(GroupView, { group: group! }));
    await flush();
    const name = seeded.split(/[\\/]/).pop()!;
    const folderChip = () => [...document.querySelectorAll<HTMLButtonElement>('header button')].find(el =>
      el.getAttribute("aria-label") === name && el.title === seeded && Boolean(el.querySelector("svg")));
    await vi.waitFor(() => expect(folderChip()).toBeTruthy(), { timeout: 5000 });
    const seen = {
      headerRows: document.querySelectorAll("h1").length,
      oldBoardTab: [...document.querySelectorAll('[role="tab"]')].some((el) => el.textContent?.trim() === "Board"),
      sideTabs: [...(panel()?.querySelectorAll('[role="tab"]') ?? [])].map((el) => el.textContent),
      mainListed: [...(panel()?.querySelectorAll('[role="tabpanel"] button') ?? [])].some((el) => /^Main/.test(el.textContent?.trim() ?? "")),
      folderChip: Boolean(folderChip()),
      contextSavesHere: false,
    };
    await click(folderChip());
    expect(panel()?.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Context");
    await openContext();
    seen.contextSavesHere = (panel()?.querySelector('section[aria-label="Sources"]')?.textContent ?? "").includes(`${name} Saves here`);
    // One behavioural read of the page the server's project gets; a page without the side panel fails here, not at a missing control.
    expect(seen, "one header row, Threads | Context with Main, the folder chip, and Context names the folder the server saves to").toEqual({ headerRows: 1, oldBoardTab: false, sideTabs: ["Threads", "Context"], mainListed: true, folderChip: true, contextSavesHere: true });
  });

  it("S3 Memory lists what the server's project partition holds, and Forget removes it there", async () => {
    await remote("PATCH", `/api/bots/${leadId}`, { computer: "off", browser: false, composio: false });
    // A turn in the project's own chat opens its partition (the room scope); the owner keeps a line and copies it there.
    await remote("POST", "/api/groups/seeded-project/messages", { text: "The launch date is the 14th." });
    let room = "";
    await vi.waitFor(async () => { room = (await remote("GET", "/api/memory/status")).scopes?.find((item: { kind: string; ownerKey: string }) => item.kind === "room" && item.ownerKey === "seeded-project")?.id ?? ""; if (!room) throw new Error("no partition yet"); }, { timeout: 30000, interval: 500 }).catch(() => {});
    const kept = (await remote("POST", "/api/memory/action", { action: "remember", actionId: "proj-ui-remember-1", text: "Canon fixes go in world/CHANGES.md first." })).record as { id: string; version: number };
    const copied = await remote("POST", "/api/memory/action", { action: "promote", id: kept.id, version: kept.version, scopeId: room });
    let held: Awaited<ReturnType<typeof partition>> = [];
    await vi.waitFor(async () => { held = (await partition("seeded-project")).filter((record) => record.text.includes("CHANGES.md")); if (!held.length) throw new Error(JSON.stringify(copied).slice(0, 300)); }, { timeout: 10000, interval: 300 });
    expect(held.length, "the project's partition holds the copied line").toBeGreaterThan(0);
    const { groups } = await roster();
    fixture.state = { ...fixture.state, groups };
    mount(h(GroupView, { group: groups.find((row) => row.id === "seeded-project")! }));
    await flush();
    await press(button("Project settings"));
    await vi.waitFor(() => { if (!dialog()) throw new Error("no dialog yet"); }, { timeout: 3000 }).catch(() => {});
    const nav = dialog()?.querySelector("nav");
    await press(nav ? button("Memory", nav) : undefined);
    const list = () => dialog()?.querySelector('ul[aria-label="Memory"]');
    await vi.waitFor(() => { if (!list()?.textContent?.includes(held[0]!.text)) throw new Error("not listed yet"); }, { timeout: 5000 }).catch(() => {});
    // A build without Project settings > Memory fails here, at what the owner sees, not at a missing control.
    expect(list()?.textContent ?? "", "Project settings > Memory lists the server's project memory").toContain(held[0]!.text);
    const row = [...list()!.querySelectorAll("li")].find((li) => li.textContent?.includes(held[0]!.text))!;
    await click(button("Forget", row));
    expect((await partition("seeded-project")).map(record => record.id)).toContain(held[0]!.id);
    await click(button("Forget this?", row));
    await vi.waitFor(async () => { if ((await partition("seeded-project")).some((record) => record.id === held[0]!.id)) throw new Error("still held"); }, { timeout: 5000 }).catch(() => {});
    expect((await partition("seeded-project")).map((record) => record.id), "forgotten on the server").not.toContain(held[0]!.id);
    expect(list()?.textContent ?? "", "and gone from the list").not.toContain(held[0]!.text);
  }, 60000);

  it("H130-project Forget names the remaining safety copy after reloading the project", async () => {
    const project = await newProject("safety");
    const { groups } = await roster();
    const group = groups.find(row => row.id === project.id)!;
    const { default: ProjectSettingsDialog } = await import("./ProjectSettingsDialog");
    const place = join(server.info.dataDir, "memcore.db.corrupt-1740000000000");
    const text = "The project uses blue covers.";
    await remote("POST", "/api/memory/action", { action: "remember", actionId: "project-safety-copy", text, scopeId: project.room });
    expect((await partition(group.id)).map(row => row.text)).toContain(text);
    writeFileSync(place, text);
    try {
      mount(h(ProjectSettingsDialog, { group, members: fixture.state.bots, project: null, initialTab: "memory",
        onClose: vi.fn(), onContext: vi.fn(), onDelete: vi.fn() }));
      await vi.waitFor(() => expect(dialog()?.querySelector("li")?.textContent).toContain(text), { timeout: 5000 });
      const row = dialog()!.querySelector("li")!;
      await click(button("Forget", row));
      await vi.waitFor(() => expect(button("Forget this?", row)).toBeTruthy(), { timeout: 5000 });
      await click(button("Forget this?", row));
      await vi.waitFor(() => expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain(place), { timeout: 5000 });
      expect(button("Forget")).toBeUndefined();
      expect(button("Forget this?")).toBeUndefined();
      expect(dialog()!.textContent).not.toContain(text);
      expect(await partition(group.id)).toEqual([]);
      const shown = dialog()?.textContent ?? "";
      expect({ pending: shown.includes("A forget isn't finished"), named: shown.includes(place),
        finished: shown.includes("Forgotten.") || shown.includes("Forgotten wherever") || shown.includes("Memory forgotten."), kept: readFileSync(place, "utf8") }, "H130-project")
        .toEqual({ pending: true, named: true, finished: false, kept: text });
    } finally { rmSync(place, { force: true }); }
  }, 60000);

  it("S4 Search this project finds a message the server holds in the project's chat, through the real message search", async () => {
    await remote("POST", "/api/groups/seeded-project/messages", { text: "The harbour map uses the 1902 survey." });
    const { groups } = await roster();
    fixture.state = { ...fixture.state, groups };
    mount(h(GroupView, { group: groups.find((row) => row.id === "seeded-project")! }));
    await flush();
    const results = () => document.querySelector('[role="listbox"][aria-label="Search results"]')?.textContent ?? "";
    await act(async () => document.querySelector<HTMLButtonElement>('header button[aria-label="Search this project"]')!.click());
    const input = document.querySelector<HTMLInputElement>('header input[aria-label="Search this project"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    // Typed again until the message is indexed; a build without the box fails at the expect, not here.
    await vi.waitFor(async () => {
      if (input) { await act(async () => { setter.call(input, ""); input.dispatchEvent(new Event("input", { bubbles: true })); }); await act(async () => { setter.call(input, "1902 survey"); input.dispatchEvent(new Event("input", { bubbles: true })); }); await flush(); }
      if (!results().includes("1902 survey")) throw new Error("not found yet");
    }, { timeout: 10000, interval: 500 }).catch(() => {});
    expect(results(), "the project's message, found on the server").toMatch(/1902 survey.*In /);
  }, 30000);

  it("S5 Main of a project the server created shows the starters made from the purpose it holds", async () => {
    // Made here through the route, not at boot: S3 and H130 Forget first, and a brief from before a Forget is withheld (server/index.ts groupInstructions).
    const made = await remote("POST", "/api/projects", { clientId: `proj-ui-starter-${Date.now()}`, purpose: "Map the harbour district", mode: "chat", members: [leadId], leadBotId: leadId });
    const id = (made.group as { id?: string } | undefined)?.id;
    const { groups } = await remote("GET", "/api/bots") as { groups: AppState["groups"] };
    const group = groups.find((row) => row.id === id);
    expect(group, "the server's new project, with its messages loaded").toMatchObject({ id });
    fixture.state = { ...fixture.state, groups };
    mount(h(GroupView, { group: group! }));
    await flush();
    const starters = [...document.querySelectorAll('section[aria-label="Good first steps for this project"] button')].map((el) => el.textContent);
    expect(starters, "the starters, the first from the server's purpose").toEqual(["Make a plan for: Map the harbour district", "Look through the sources and tell me what is there", "Remember the key dates for this project"]);
  });

  it("S8 + Add memory on the page opens settings > Memory, and Add keeps the line in the project's partition on the server, once and nowhere else", async () => {
    const project = await newProject("add");
    const { groups } = await roster();
    fixture.state = { ...fixture.state, groups };
    mount(h(GroupView, { group: groups.find((row) => row.id === project.id)! }));
    await flush();
    await openContext();
    const memoryCard = panel()?.querySelector<HTMLElement>('section[aria-label="Memory"]');
    await press(memoryCard ? button("+ Add memory", memoryCard) : undefined);
    await vi.waitFor(() => { if (!dialog()?.querySelector("#project-memory-add")) throw new Error("no Add box yet"); }, { timeout: 5000 }).catch(() => {});
    const text = "The print proofs come back on the 3rd; Ines signs them off.";
    await typeInto(dialog()?.querySelector<HTMLInputElement>("#project-memory-add"), text);
    // Add is live only once the partition's list has loaded (records !== null): a press before that is a no-op, so wait for it as the
    // owner would (S8 red alone 6/6 on a cold server, the button still disabled at the press).
    const add = () => dialog() ? button("Add", dialog()!) : undefined;
    await expect.poll(() => add()?.disabled, { message: "the Add button is live once the project's list has loaded", timeout: 20000, interval: 100 }).toBe(false);
    await press(add());
    // One comparison, on the server row: kept in the project's partition only (a build without Add keeps nothing; a save without the
    // project scope is not kept here).
    await expect.poll(() => holders(text), { message: "the server keeps the line in this project's partition only", timeout: 20000, interval: 300 }).toEqual([project.room]);
    const list = () => dialog()?.querySelector('ul[aria-label="Memory"]');
    await vi.waitFor(() => { if (!list()?.textContent?.includes(text)) throw new Error("not listed yet"); }, { timeout: 5000 }).catch(() => {});
    expect({ listed: list()?.textContent?.includes(text) ?? false, notice: dialog()?.querySelector('[role="status"]')?.textContent ?? null, box: dialog()?.querySelector<HTMLInputElement>("#project-memory-add")?.value ?? null },
      "the list shows it, the notice says so and the box is empty again").toEqual({ listed: true, notice: "Remembered for this project", box: "" });
    expect(await holders(text), "still once, in this project's partition only").toEqual([project.room]);
  }, 90000);

  it("S9 Add in a project the server has closed shows the server's refusal and writes nothing anywhere", async () => {
    const project = await newProject("closed");
    const { groups } = await roster();
    fixture.state = { ...fixture.state, groups };
    mount(h(GroupView, { group: groups.find((row) => row.id === project.id)! }));
    await flush();
    await press(button("Project settings"));
    await vi.waitFor(() => { if (!dialog()) throw new Error("no dialog yet"); }, { timeout: 3000 }).catch(() => {});
    const nav = dialog()?.querySelector("nav");
    await press(nav ? button("Memory", nav) : undefined);
    await vi.waitFor(() => { if (!dialog()?.querySelector('ul[aria-label="Memory"], p.text-ink-secondary')) throw new Error("not loaded yet"); }, { timeout: 5000 }).catch(() => {});
    // The project closes on the server while its settings are open (the close finishes in the background).
    await remote("POST", `/api/groups/${project.id}/project/close`, {});
    await vi.waitFor(() => { if (closedAt(project.id) == null) throw new Error("not closed yet"); }, { timeout: 60000, interval: 300 });
    const text = "Fixture line for a project that is closed.";
    await typeInto(dialog()?.querySelector<HTMLInputElement>("#project-memory-add"), text);
    await press(dialog() ? button("Add", dialog()!) : undefined);
    await vi.waitFor(() => { if (!dialog()?.querySelector('[role="alert"]')) throw new Error("no answer yet"); }, { timeout: 5000 }).catch(() => {});
    expect({ written: await holders(text), alert: dialog()?.querySelector('[role="alert"]')?.textContent ?? null, notice: dialog()?.querySelector('[role="status"]')?.textContent ?? null },
      "refused: nothing written, the refusal shown, no Remembered notice").toEqual({ written: [], alert: "This project can't keep new memories right now. Nothing was saved.", notice: null });
  }, 120000);
});
