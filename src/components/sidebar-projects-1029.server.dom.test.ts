// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.29, files and moves in the sidebar with two windows: the real Sidebar on a booted server, real files on disk and a
// real link. "The other window" is a second owner's window that asks the server itself; this one has not heard of it yet. (Two
// windows on one computer in a real browser: src/e2e/sidebar-projects-windows.human.spec.ts.)
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { act, createElement as h, useSyncExternalStore } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { initialState } from "../state/store";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { resetSidebarDensityState } from "../lib/sidebar-preferences";

const fixture = vi.hoisted(() => ({ state: {} as Record<string, any>, listeners: new Set<() => void>(), dispatch: vi.fn() }));
vi.mock("../lib/updater", () => ({ useUpdaterState: () => ({ status: "idle", version: "fixture" }) }));
vi.mock("../lib/use-surface", async (original) => ({ ...await original<typeof import("../lib/use-surface")>(), useDesktopSurface: () => true }));
vi.mock("./Avatar", async (original) => ({ ...await original<typeof import("./Avatar")>(), BotAvatar: () => null }));
vi.mock("../state/store", async (original) => ({
  ...await original<typeof import("../state/store")>(),
  useStore: () => ({ state: useSyncExternalStore((cb) => { fixture.listeners.add(cb); return () => fixture.listeners.delete(cb); }, () => fixture.state), dispatch: fixture.dispatch }),
  useStoreIfAny: () => ({ state: fixture.state, dispatch: fixture.dispatch }), useStoreActions: () => ({ dispatch: fixture.dispatch }),
}));
const { Sidebar } = await import("./Sidebar");

const realFetch = globalThis.fetch;
let server: VerificationServer, headers: Record<string, string>, botId = "", work = "", n = 0, restore: () => void;
/** The other window. */
const other = async (method: string, path: string, body?: unknown) => {
  const response = await realFetch(`${server.info.url}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
};
/** Runs after a copy was answered, by its name. */
let after: Record<string, () => Promise<void> | void> = {};
/** A file whose bytes come one part at a time. */
let slow: Record<string, ReadableStream<Uint8Array>> = {};
const read = (file: string) => {
  try { return readFileSync(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
};
const list = (dir: string) => existsSync(dir) ? (readdirSync(dir, { recursive: true }) as string[]).map(String).sort() : null;
const bytes = (blob: Blob) => new Promise<ArrayBuffer>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result as ArrayBuffer); reader.onerror = reject; reader.readAsArrayBuffer(blob); });
const settle = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise((done) => setTimeout(done, 1)); }); };
const quiet = (ms: number) => act(async () => { await new Promise((done) => setTimeout(done, ms)); });
/** A link to a folder; Windows lets anybody make a junction. */
const link = (to: string, at: string) => symlinkSync(to, at, process.platform === "win32" ? "junction" : "dir");
/** The drops waiting on the computer. */
const waiting = () => list(join(server.info.dataDir, "tmp", "project-drops"))?.filter((name) => /^[0-9a-f-]{36}$/.test(name)) ?? [];
/** This window hears nothing from the computer any more. */
let offline = false;
const prove = async () => { headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": ((await (await realFetch(`${server.info.url}/api/desktop-secret`)).json()) as { secret: string }).secret }; };
const until = async (what: () => unknown) => { for (let i = 0; i < 400 && !(await what()); i++) await act(async () => { await new Promise((done) => setTimeout(done, 25)); }); expect(await what()).toBeTruthy(); };
const folderFor = (name: string) => { const dir = join(work, `${name}-${++n}`); mkdirSync(dir); return dir; };
const project = async (name: string, folder?: string) => {
  const made = await other("POST", "/api/projects", { clientId: `side-${name.replaceAll(" ", "-")}-${++n}`, purpose: name, mode: "bots", members: [botId], leadBotId: null, ...(folder ? { folder } : {}) });
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  return made.body.group.id as string;
};
const useFolder = async (id: string, folder: string) => {
  const { settings } = (await other("GET", `/api/groups/${id}/project`)).body;
  expect((await other("PUT", `/api/groups/${id}/project/work-roots`, { expectedRevision: settings.revision, roots: [{ path: folder }] })).status).toBe(200);
};
/** This window: it reads the list once and is told of nothing after that. */
const openWindow = async () => {
  const { bots, groups, sidebarProjectOrder } = (await other("GET", "/api/bots?messages=0")).body;
  fixture.state = { ...initialState, activeView: "today", bots, groups, sidebarProjectOrder };
  resetSidebarDensityState();
  mount(h(Sidebar, { open: true, onClose: vi.fn() }));
  await act(async () => { await import("./SidebarProject"); });
  await settle();
};
const block = (id: string) => document.querySelector<HTMLElement>(`[data-sidebar-project="${id}"]`)!;
const bar = () => document.querySelector(".sb-bar")?.textContent ?? null;
const leaf = (name: string, text: string) => ({ isFile: true, isDirectory: false, name, file: (done: (file: File) => void) => done(new File([text], name)) });
const dir = (name: string, inside: unknown[]) => ({ isFile: false, isDirectory: true, name, createReader: () => { const rest = [inside, []]; return { readEntries: (done: (entries: unknown[]) => void) => done(rest.shift()!) }; } });
const carried = (files: Record<string, string>, folders: unknown[] = []) => {
  const items = [...Object.entries(files).map(([name, text]) => ({ kind: "file", type: "text/plain", getAsFile: () => new File([text], name), webkitGetAsEntry: () => null })),
    ...folders.map((entry) => ({ kind: "file", type: "", getAsFile: () => null, webkitGetAsEntry: () => entry }))];
  return { types: ["Files"], items, files: [], dropEffect: "none", setDragImage: vi.fn(), setData: vi.fn(), getData: () => "" };
};
/** Drops loose files ("a.txt": text) and folders on a project's row, as the browser reports it. */
const drop = async (id: string, files: Record<string, string>, folders: unknown[] = []) => {
  const dataTransfer = carried(files, folders);
  for (const type of ["dragover", "drop"]) act(() => { block(id).dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { dataTransfer, clientX: 0, clientY: 0 })); });
  await settle();
};
/** The bar's 8 seconds are over: it is gone, or it says what did not arrive. */
const gone = async (said: string | null = null) => { await quiet(7_800); await until(() => bar() === said); };
const copied = () => until(() => bar() && !bar()!.startsWith("Copying"));
const undo = async () => { const button = document.querySelector<HTMLElement>("[data-sidebar-undo]"); expect(button).toBeTruthy(); act(() => button!.click()); await until(() => bar() !== "Undoing…"); };

describe("projects in the sidebar, two windows and real files", () => {
  beforeAll(async () => {
    work = realpathSync.native(mkdtempSync(join(tmpdir(), "side-projects-")));
    server = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { join } from "node:path";
      const data = process.env.MURAGE_DATA_DIR, read = fs.readFileSync, statfs = fs.statfsSync;
      if (fs.existsSync(join(data, "unreadable-log"))) {
        const log = read(join(data, "unreadable-log"), "utf8");
        fs.readFileSync = (path, ...args) => {
          if (path === log) throw Object.assign(new Error("unavailable"), { code: "EIO" });
          return read(path, ...args);
        };
      }
      if (fs.existsSync(join(data, "low-start"))) {
        const { dataDirLeasePaths } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "electron", "data-dir-lease.mjs")).href)});
        const { canonicalDataDir } = dataDirLeasePaths(data);
        fs.statfsSync = (path, options) => {
          const disk = statfs(path, options);
          return path === canonicalDataDir ? { ...disk, bavail: options?.bigint ? 0n : 0 } : disk;
        };
      }
      if (fs.existsSync(join(data, "later"))) {
        const now = Date.now;
        Date.now = () => now() + 26 * 3600000;
      }
      const linkFile = fs.linkSync, crash = join(data, "crash-link");
      fs.linkSync = (from, to) => {
        if (!fs.existsSync(crash) || !String(to).endsWith(read(crash, "utf8"))) return linkFile(from, to);
        if (String(to).endsWith("after.txt")) linkFile(from, to);
        process.exit(83);
      };
      syncBuiltinESMExports();
    ` });
    await prove();
    const model = (await other("GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "verification").models.options[0].id;
    botId = (await other("POST", "/api/bots", { name: "Wren", modelSelection: { instanceId: "verification", model } })).body.bot.id;
    restore = installDOMHarness();
  }, 90_000);
  afterAll(async () => { restore?.(); await server?.close(); if (work) rmSync(work, { recursive: true, force: true }); });
  beforeEach(() => {
    after = {}; slow = {}; offline = false;
    fixture.listeners.clear();
    fixture.dispatch.mockReset().mockImplementation((action: any) => {
      if (action.type === "sidebarProjectOrder") fixture.state = { ...fixture.state, sidebarProjectOrder: action.projects };
      if (action.type === "groupPatched") fixture.state = { ...fixture.state, groups: fixture.state.groups.map((group: any) => group.id === action.group.id ? { ...group, section: action.group.section } : group) };
      act(() => fixture.listeners.forEach((listener) => listener()));
    });
    // The app's own api() goes to the booted server; nothing answers in its place.
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof input !== "string" || !input.startsWith("/")) return realFetch(input, init);
      if (offline) throw new TypeError("Failed to fetch");
      const name = init?.method === "PUT" ? new URL(input, "http://x").searchParams.get("path") : null;
      const body = name && slow[name] ? slow[name] : init?.body instanceof window.Blob ? await bytes(init.body) : init?.body;
      const response = await realFetch(`${server.info.url}${input}`, { ...init, body, headers: { ...headers, ...init?.headers as Record<string, string>, "x-murage-surface-secret": headers["x-murage-surface-secret"]! }, ...(name && slow[name] ? { duplex: "half" } : {}) } as RequestInit);
      if (name && response.ok) await after[name]?.();
      return response;
    });
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); document.body.replaceChildren(); });

  it("Undo: the copies are present while the bar offers it, and nothing behind a link is touched by it", async () => {
    const outer = folderFor("outer"), folder = join(outer, "Book"), away = join(work, `away-${n}`);
    mkdirSync(folder); writeFileSync(join(folder, "mine.txt"), "mine");
    const id = await project("undo leaves it", folder);
    await openWindow();
    await drop(id, { "a.txt": "a" }, [dir("Brief", [leaf("b.md", "b")])]);
    await copied();
    expect([bar(), list(folder)]).toEqual(["Copied 2 filesUndo", ["Brief", join("Brief", "b.md"), "a.txt", "mine.txt"]]);
    // The folder above it is moved, and its old name is a link to where it went.
    renameSync(outer, away); link(away, outer);
    writeFileSync(join(folder, "a.txt"), "a");
    await undo();
    expect([bar(), list(join(away, "Book")), read(join(folder, "a.txt"))]).toEqual(["Couldn’t remove a.txt, Brief/b.md. Check the project folder.", ["Brief", join("Brief", "b.md"), "a.txt", "mine.txt"], "a"]);
    await quiet(500);
    expect([list(join(away, "Book")), waiting()]).toEqual([["Brief", join("Brief", "b.md"), "a.txt", "mine.txt"], []]);
  }, 60_000);

  it("B what the project's folder holds before Undo it holds after it, also when the folder above was moved and linked back", async () => {
    const outer = folderFor("above"), folder = join(outer, "Book"), away = join(work, `above-away-${n}`);
    mkdirSync(folder);
    const id = await project("undo through a link", folder);
    await openWindow();
    await drop(id, { "a.txt": "a" }, [dir("Brief", [leaf("b.md", "b")])]);
    await copied();
    mkdirSync(join(folder, "Brief"), { recursive: true });
    for (const name of ["a.txt", join("Brief", "b.md")]) if (read(join(folder, name)) === null) writeFileSync(join(folder, name), name[0] === "a" ? "a" : "b"); // the same names and bytes, whoever put them there
    renameSync(outer, away); link(away, outer);
    const before = list(join(away, "Book"));
    await undo();
    expect(list(join(away, "Book"))).toEqual(before);
  }, 60_000);

  it("the bar closed: every file is in the folder, a taken name gets a number, and nothing waits any more", async () => {
    const folder = folderFor("placed"), id = await project("placed", folder);
    writeFileSync(join(folder, "a.txt"), "mine"); mkdirSync(join(folder, "Brief"));
    await openWindow();
    await drop(id, { "a.txt": "theirs" }, [dir("Brief", [leaf("b.md", "b"), dir("Old", [leaf("c.md", "c")])])]);
    await copied();
    expect(list(folder)).toEqual(["Brief", join("Brief", "Old"), join("Brief", "Old", "c.md"), join("Brief", "b.md"), "a (2).txt", "a.txt"]);
    await gone();
    await until(() => read(join(folder, "Brief", "Old", "c.md")) === "c" && !waiting().length);
    expect(list(folder)).toEqual(["Brief", join("Brief", "Old"), join("Brief", "Old", "c.md"), join("Brief", "b.md"), "a (2).txt", "a.txt"]);
    expect([read(join(folder, "a.txt")), read(join(folder, "a (2).txt")), bar(), waiting()]).toEqual(["mine", "theirs", null, []]);
  }, 60_000);

  it("A another window changes the project's folder between two files: the first copy stays put and the bar names both missing files", async () => {
    const first = folderFor("first"), second = folderFor("second"), id = await project("one place", first);
    after["a.txt"] = () => useFolder(id, second);
    await openWindow();
    await drop(id, { "a.txt": "a", "b.txt": "b", "c.txt": "c" });
    await copied();
    expect([list(first), list(second), document.querySelector("[data-sidebar-undo]")]).toEqual([["a.txt"], [], null]);
    expect(bar()).toBe("Copied 1 of 3 files: a.txt. b.txt, c.txt: The project's folder was changed meanwhile, so copying stopped.");
    expect((await other("DELETE", `/api/groups/${id}`)).status).toBe(200);
    expect(waiting()).toEqual([]);
  }, 60_000);

  it("A the folder is changed during the last upload: the file reaches neither folder", async () => {
    const first = folderFor("first"), second = folderFor("second"), id = await project("last upload", first);
    let push!: ReadableStreamDefaultController<Uint8Array>;
    slow["b.txt"] = new ReadableStream<Uint8Array>({ start(controller) { push = controller; } });
    await openWindow();
    await drop(id, { "a.txt": "a", "b.txt": "" });
    push.enqueue(new TextEncoder().encode("half "));
    await until(() => readdirSync(first).some(name => name.startsWith(".murage-drop-") && read(join(first, name)) === "half "));
    await useFolder(id, second);
    push.enqueue(new TextEncoder().encode("a file")); push.close();
    await copied();
    expect([list(first), list(second)]).toEqual([["a.txt"], []]);
    expect(bar()).toContain("The project's folder was changed meanwhile, so copying stopped.");
    expect((await other("DELETE", `/api/groups/${id}`)).status).toBe(200);
    expect(waiting()).toEqual([]);
  }, 60_000);

  it("A another folder that stands at the saved path when the files are dropped gets nothing", async () => {
    const folder = folderFor("saved"), id = await project("another folder", folder);
    renameSync(folder, `${folder}-moved`); mkdirSync(folder);
    await openWindow();
    await drop(id, { "b.txt": "b" });
    await copied();
    expect([list(folder), list(`${folder}-moved`), waiting()]).toEqual([[], [], []]);
    expect(bar()).toBe("b.txt: The project folder is missing or changed. Pick it again.");
  }, 60_000);

  it("A another folder put at the saved path while the bar is shown gets nothing, and the file is named and kept", async () => {
    const folder = folderFor("picked"), id = await project("swapped folder", folder), swap = () => { renameSync(folder, `${folder}-moved`); mkdirSync(folder); };
    await openWindow();
    await drop(id, { "a.txt": "a" });
    await copied();
    swap();
    await undo();
    expect(bar()).toBe("Couldn’t remove a.txt. Check the project folder.");
    expect([list(folder), list(`${folder}-moved`), waiting()]).toEqual([[], ["a.txt"], []]);
    expect((await other("DELETE", `/api/groups/${id}`)).status).toBe(200);
    expect(waiting()).toEqual([]);
  }, 60_000);

  it("A Sources lists what was placed and nothing else: a file of the same name in the new folder does not become one", async () => {
    const first = folderFor("first"), second = folderFor("second"), id = await project("sources", first);
    const sources = async () => ((await other("GET", `/api/groups/${id}/project/sources`)).body.sources as any[]).filter((entry) => entry.kind === "file").map((entry) => entry.path);
    const { SourcesSection } = await import("./ChannelDetailsPanel");
    const group = (await other("GET", "/api/bots?messages=0")).body.groups.find((entry: any) => entry.id === id);
    fixture.state = { ...initialState, activeView: "today", bots: [], groups: [group] };
    mount(h(SourcesSection, { group, folder: first }));
    const onto = async (files: Record<string, string>) => { act(() => { document.querySelector('[data-drop="sources"]')!.dispatchEvent(Object.assign(new Event("drop", { bubbles: true, cancelable: true }), { dataTransfer: carried(files) })); }); await until(() => document.querySelector('[data-drop="sources"] [role="alert"], [data-drop="sources"] [role="status"]')); };
    writeFileSync(join(first, "x.txt"), "mine");
    await onto({ "x.txt": "x" });
    expect([await sources(), list(first)]).toEqual([["x (2).txt"], ["x (2).txt", "x.txt"]]);
    writeFileSync(join(second, "a.txt"), "theirs");
    after["a.txt"] = () => useFolder(id, second);
    await onto({ "a.txt": "a", "b.txt": "b" });
    await until(() => document.querySelector('[data-drop="sources"] [role="alert"]'));
    expect([await sources(), list(second)]).toEqual([["x (2).txt"], ["a.txt"]]);
    expect((await other("DELETE", `/api/groups/${id}`)).status).toBe(200);
    expect(waiting()).toEqual([]);
  }, 60_000);

  it("the drop goes to the row under the pointer when it is let go, also after the list moved under it", async () => {
    const one = folderFor("one"), two = folderFor("two"), [first, second] = [await project("Held over", one), await project("Let go on", two)];
    await openWindow();
    const dataTransfer = carried({ "a.txt": "a" });
    act(() => { block(first).dispatchEvent(Object.assign(new Event("dragover", { bubbles: true, cancelable: true }), { dataTransfer, clientX: 5, clientY: 5 })); });
    // The list scrolled: the browser still names the old row, the pointer is over the other one.
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => block(second).querySelector("[data-sb-kind]") });
    try { act(() => { block(first).dispatchEvent(Object.assign(new Event("drop", { bubbles: true, cancelable: true }), { dataTransfer, clientX: 5, clientY: 5 })); }); }
    finally { Reflect.deleteProperty(document, "elementFromPoint"); }
    await copied(); await gone();
    await until(() => read(join(one, "a.txt")) || read(join(two, "a.txt")));
    expect([list(one), list(two)]).toEqual([[], ["a.txt"]]);
  }, 60_000);

  it("C deleting a project ends its drops first, also one still arriving", async () => {
    const folder = folderFor("running"), id = await project("still copying", folder);
    let push!: ReadableStreamDefaultController<Uint8Array>;
    slow["big.bin"] = new ReadableStream<Uint8Array>({ start(controller) { push = controller; } });
    await openWindow();
    await drop(id, { "a.txt": "a", "big.bin": "" });
    push.enqueue(new TextEncoder().encode("half "));
    await until(() => readdirSync(folder).some(name => name.startsWith(".murage-drop-") && read(join(folder, name)) === "half "));
    expect((await other("DELETE", `/api/groups/${id}`)).status).toBe(200);
    expect([list(folder), waiting()]).toEqual([["a.txt"], []]); // settled by the time the deletion is answered
    push.enqueue(new TextEncoder().encode("a file")); push.close();
    await copied();
    expect(bar()).toBe("Copied 1 of 2 files: a.txt. big.bin: The project was deleted, so copying stopped.");
  }, 60_000);

  it("C an Undo pressed while the project is deleted takes nothing out of its folder, during the deletion or after it", async () => {
    const next = folderFor("undone"), again = await project("undo and delete", next);
    await openWindow();
    await drop(again, { "c.txt": "c".repeat(4_000_000) });
    await copied();
    renameSync(join(next, "c.txt"), join(work, "original.txt"));
    writeFileSync(join(next, "c.txt"), "c".repeat(4_000_000)); // the same name and bytes, whoever put it there
    act(() => document.querySelector<HTMLElement>("[data-sidebar-undo]")!.click());
    expect((await other("DELETE", `/api/groups/${again}`)).status).toBe(200);
    await quiet(500);
    expect([list(next), waiting()]).toEqual([["c.txt"], []]);
  }, 60_000);

  it("a message in one of its chats, or its files opened, while the bar is shown: the drop is placed first", async () => {
    const folder = folderFor("message"), id = await project("a message", folder);
    await openWindow();
    await drop(id, { "a.txt": "a" });
    await copied();
    expect(list(folder)).toEqual(["a.txt"]);
    expect((await other("POST", `/api/groups/${id}/messages`, { text: "look at a.txt" })).status).toBeLessThan(300);
    expect(list(folder)).toEqual(["a.txt"]);
    writeFileSync(join(folder, "a.txt"), "reviewed");
    await undo();
    expect([bar(), list(folder)]).toEqual(["Couldn’t remove a.txt. Check the project folder.", ["a.txt"]]);
    await drop(id, { "b.txt": "b" });
    await until(() => [...document.querySelectorAll(".sb-bar")].some(row => row.textContent === "Copied 1 fileUndo"));
    const listed = await other("GET", `/api/groups/${id}/project/files?view=tree`);
    expect(listed.body.entries.map((entry: any) => entry.name).sort()).toEqual(["a.txt", "b.txt"]);
  }, 60_000);

  it("closing a window and restarting never publishes a second copy, even with no connection", async () => {
    const folder = folderFor("restart"), id = await project("restart", folder);
    await openWindow();
    await drop(id, { "a.txt": "a" }); await copied();
    expect([list(folder), waiting()]).toEqual([["a.txt"], []]);
    offline = true; cleanup(); await server.restart(); await prove(); offline = false;
    await openWindow(); await quiet(300);
    expect([bar(), list(folder), read(join(folder, "a.txt")), waiting()]).toEqual([null, ["a.txt"], "a", []]);
  }, 90_000);

  it("O1 picking the same folder renews only that selection after a replacement", async () => {
    const folder = folderFor("picked-again"), id = await project("pick again", folder);
    renameSync(folder, folder + "-old"); mkdirSync(folder);
    await openWindow();
    await drop(id, { "refused.txt": "no" }); await copied();
    const refusal = bar();
    cleanup();
    const { addProjectFolders } = await import("../lib/project-drop");
    await addProjectFolders(id, [folder]);
    await openWindow();
    await drop(id, { "ok.txt": "yes" }); await copied();
    expect([refusal, bar(), read(join(folder, "ok.txt")), list(folder), list(folder + "-old")]).toEqual(["refused.txt: The project folder is missing or changed. Pick it again.", "Copied 1 fileUndo", "yes", ["ok.txt"], []]);
  }, 60_000);

  it("A1 Undo while storage is away names the file and cannot publish on reconnect", async () => {
    const folder = folderFor("detach"), id = await project("detach", folder);
    await openWindow();
    await drop(id, { "travel.txt": "copy" }); await copied();
    const cache = join(server.info.dataDir, "tmp", "project-drops");
    if (existsSync(cache)) renameSync(cache, cache + "-away");
    renameSync(folder, folder + "-away");
    await undo();
    const answer = bar();
    renameSync(folder + "-away", folder);
    if (existsSync(cache + "-away")) renameSync(cache + "-away", cache);
    const before = list(folder);
    cleanup(); await server.restart(); await prove();
    await quiet(300);
    expect([answer, before, list(folder), read(join(folder, "travel.txt"))]).toEqual(["Couldn’t remove travel.txt. Check the project folder.", ["travel.txt"], ["travel.txt"], "copy"]);
  }, 90_000);

  it("A2 a restart with an unreadable old drop log preserves its only copy", async () => {
    const folder = folderFor("unreadable"), id = await project("unreadable", folder);
    await openWindow();
    await drop(id, { "draft.txt": "draft" }); await copied();
    offline = true; cleanup(); await server.stop(); offline = false;
    const dir = join(server.info.dataDir, "tmp", "project-drops", waiting()[0] ?? crypto.randomUUID());
    mkdirSync(dir, { recursive: true });
    if (!existsSync(join(dir, "log"))) {
      writeFileSync(join(dir, "log"), "{}");
      writeFileSync(join(dir, "0"), "draft");
    }
    const fault = join(server.info.dataDir, "unreadable-log");
    writeFileSync(fault, join(dir, "log"));
    await server.restart(); await prove();
    await quiet(300);
    rmSync(fault);
    expect([read(join(dir, "0")), existsSync(join(dir, "log")), read(join(folder, "draft.txt"))]).toEqual(["draft", true, "draft"]);
    rmSync(dir, { recursive: true });
  }, 90_000);

  it("A3 names and bytes never wait on the data drive, even during the last PUT", async () => {
    const folder = folderFor("private"), id = await project("private", folder);
    let push!: ReadableStreamDefaultController<Uint8Array>;
    slow["private.md"] = new ReadableStream({ start(controller) { push = controller; } });
    await openWindow();
    await drop(id, { "first.md": "one", "private.md": "" });
    push.enqueue(new TextEncoder().encode("partial"));
    await until(() => readdirSync(folder).some(name => name.startsWith(".murage-drop-") && read(join(folder, name)) === "partial") || waiting().some(name => read(join(server.info.dataDir, "tmp", "project-drops", name, "1")) === "partial"));
    const during = [bar(), waiting().length, read(join(folder, "first.md")), read(join(folder, "private.md")), list(folder)?.filter(name => name.startsWith(".murage-drop-")).length];
    push.close(); await copied();
    expect([during, bar(), waiting(), read(join(folder, "private.md"))]).toEqual([["Copying 2 files…", 0, "one", null, 1], "Copied 2 filesUndo", [], "partial"]);
  }, 60_000);

  it("A4 low-disk start and Files GET leave old pending bytes exactly where they were", async () => {
    const folder = folderFor("low"), id = await project("low", folder);
    await openWindow();
    await drop(id, { "pending.txt": "pending" }); await copied();
    offline = true; cleanup(); await server.stop(); offline = false;
    const marker = join(server.info.dataDir, "low-start");
    const legacy = join(server.info.dataDir, "tmp", "project-drops", crypto.randomUUID());
    const st = lstatSync(folder, { bigint: true });
    const root = { path: folder, dev: String(st.dev), ino: String(st.ino), born: String(st.birthtimeNs) };
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, "0"), "held");
    writeFileSync(join(legacy, "log"), [{ owner: id, root }, { get: 0, path: "held.txt", total: 1 }, { got: 0, bytes: 4 }].map(row => JSON.stringify(row)).join("\n") + "\n");
    writeFileSync(marker, "");
    const before = [list(folder), waiting()];
    try {
      await server.restart(); await prove();
      const mode = (await other("GET", "/api/health")).body.diskLow?.mode;
      const boot = [list(folder), waiting()];
      const get = await other("GET", `/api/groups/${id}/project/files?view=tree`);
      const put = await realFetch(`${server.info.url}/api/groups/${id}/project/files?path=extra.txt&drop=new`, { method: "PUT", headers: { ...headers, "content-type": "application/octet-stream" }, body: "extra" });
      expect([mode, get.status, put.status, boot, [list(folder), waiting()]]).toEqual(["read-only", 200, 503, before, before]);
    } finally { rmSync(marker); rmSync(legacy, { recursive: true, force: true }); await server.restart(); await prove(); }
  }, 90_000);

  it("A5 Copied stays true if the window closes and the drive is unplugged for a day", async () => {
    const folder = folderFor("offline"), id = await project("offline", folder);
    await openWindow();
    await drop(id, { "notes.txt": "notes" }); await copied();
    const confirmed = bar();
    renameSync(folder, folder + "-offline");
    offline = true; cleanup();
    await server.stop();
    await server.restart(); await prove(); await quiet(300); await server.stop();
    const marker = join(server.info.dataDir, "later");
    writeFileSync(marker, "");
    await server.restart(); await prove();
    await quiet(300);
    rmSync(marker);
    expect([confirmed, read(join(folder + "-offline", "notes.txt")), waiting()]).toEqual(["Copied 1 fileUndo", "notes", []]);
  }, 90_000);

  it("Undo reports changed and missing names and only removes the unchanged numbered copy", async () => {
    const folder = folderFor("changes"), id = await project("changes", folder);
    writeFileSync(join(folder, "a.txt"), "mine");
    await openWindow();
    await drop(id, { "a.txt": "copy", "edited.txt": "old", "gone.txt": "lost", "new.txt": "same" });
    await copied();
    await quiet(20);
    writeFileSync(join(folder, "edited.txt"), "new");
    if (existsSync(join(folder, "gone.txt"))) renameSync(join(folder, "gone.txt"), join(folder, "moved.txt"));
    if (existsSync(join(folder, "new.txt"))) renameSync(join(folder, "new.txt"), join(folder, "kept.txt"));
    writeFileSync(join(folder, "new.txt"), "same");
    await undo();
    expect([bar(), list(folder), read(join(folder, "a.txt")), read(join(folder, "edited.txt")), read(join(folder, "new.txt"))]).toEqual([
      "1 file removed. Couldn’t remove edited.txt, gone.txt, new.txt. Check the project folder.",
      ["a.txt", "edited.txt", "kept.txt", "moved.txt", "new.txt"], "mine", "new", "same",
    ]);
  }, 60_000);

  it("C deletion between two files keeps the finished copy and stops the next one", async () => {
    const folder = folderFor("between"), id = await project("between", folder);
    after["first.txt"] = async () => { expect((await other("DELETE", `/api/groups/${id}`)).status).toBe(200); };
    await openWindow();
    await drop(id, { "first.txt": "one", "second.txt": "two" }); await copied();
    expect([bar(), list(folder), read(join(folder, "first.txt")), waiting()]).toEqual([
      "Copied 1 of 2 files: first.txt. second.txt: The project was deleted, so copying stopped.", ["first.txt"], "one", [],
    ]);
  }, 60_000);

  it("crash before and after the final link never replays a file or removes an unverified temporary name", async () => {
    const folder = folderFor("crash"), id = await project("crash", folder);
    const marker = join(server.info.dataDir, "crash-link");
    for (const step of ["before", "after"]) {
      const file = step + ".txt";
      writeFileSync(marker, file);
      const response = await realFetch(`${server.info.url}/api/groups/${id}/project/files?path=${file}`, {
        method: "PUT", headers: { ...headers, "content-type": "application/octet-stream" }, body: step,
      }).catch(() => null);
      expect(response).toBeNull();
      rmSync(marker);
      const hidden = readdirSync(folder).find(name => name.startsWith(".murage-drop-") && read(join(folder, name)) === step)!;
      expect(hidden).toBeTruthy();
      if (step === "before") writeFileSync(join(folder, hidden), "owner edit");
      else {
        renameSync(join(folder, hidden), join(folder, "saved"));
        writeFileSync(join(folder, hidden), "owner replacement");
      }
      const before = list(folder);
      await server.restart(); await prove();
      await other("GET", `/api/groups/${id}/project/files?view=tree`);
      expect([list(folder), read(join(folder, hidden)), read(join(folder, file)), waiting()]).toEqual([
        before, step === "before" ? "owner edit" : "owner replacement", step === "before" ? null : step, [],
      ]);
    }
  }, 90_000);

  const key = (id: string) => act(() => { block(id).querySelector('[data-sb-kind="project"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", altKey: true, bubbles: true, cancelable: true })); });
  const orderNow = async () => (await other("GET", "/api/bots?messages=0")).body.sidebarProjectOrder as string[];

  it("D Undo of a new place changes nothing once another window moved a project, and says so", async () => {
    const [one, two, three] = [await project("One"), await project("Two"), await project("Three")];
    await other("POST", "/api/sidebar-sections", { projects: [one, two, three] });
    await openWindow();
    key(three);
    await until(() => document.querySelector("[data-sidebar-undo]"));
    await other("POST", "/api/sidebar-sections", { projects: [two, one, three] });
    await undo();
    expect(await orderNow()).toEqual([two, one, three]);
    expect(bar()).toBe("The order was changed meanwhile. Nothing was undone.");
  }, 60_000);

  it("D Undo of a move to a team changes nothing once another window moved the project on, or changed the order", async () => {
    const [one, two] = [await project("First"), await project("Second")], order = [one, two];
    const section = async () => (await other("GET", "/api/bots?messages=0")).body.groups.find((group: any) => group.id === two).section ?? null;
    await other("PATCH", `/api/bots/${botId}`, { section: "Studio" });
    await other("POST", "/api/sidebar-sections", { projects: order });
    for (const meanwhile of [() => other("PATCH", `/api/groups/${two}`, { section: "Sales" }), async () => other("POST", "/api/sidebar-sections", { projects: [await project("Fresh"), one] })]) {
      expect((await other("PATCH", `/api/groups/${two}`, { section: null })).status).toBe(200);
      await other("POST", "/api/sidebar-sections", { projects: order });
      await openWindow();
      const dataTransfer = { types: [], items: [], files: [], effectAllowed: "all", dropEffect: "none", setData: vi.fn(), getData: () => "", setDragImage: vi.fn() };
      const fire = (at: Element, type: string) => act(() => { at.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { dataTransfer, clientX: 0, clientY: 0 })); });
      fire(block(two).querySelector('[draggable="true"]')!, "dragstart"); await settle();
      const studio = document.querySelector('[data-sidebar-section-id="section:Studio"]')!;
      fire(studio, "dragover"); fire(studio, "drop");
      await until(() => document.querySelector("[data-sidebar-undo]"));
      expect(await section()).toBe("Studio");
      await meanwhile();
      const held = [await section(), await orderNow()];
      await undo();
      expect([await section(), await orderNow()]).toEqual(held);
      expect(bar()).toBe("The order was changed meanwhile. Nothing was undone.");
      cleanup();
    }
  }, 60_000);
});
