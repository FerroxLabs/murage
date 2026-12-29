// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// @vitest-environment jsdom
// Sources (D7) and drops (D8) in the real details panel (Files tab, project room): the Sources list, the Add
// menu (native folder picker, Copy into project) and drops of files AND folders onto Files and Sources.
// The server is a small in-memory stand-in for GET /project/sources, GET /project, PUT /project/work-roots and
// PUT /project/files; those routes are witnessed on a booted server in server/project-sources-api.test.ts.
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { asAnswer } from "@/state/answer-tag";
import type { Group } from "@/state/store";

type Put = { path: string; body: unknown };
const fixture = vi.hoisted(() => ({ api: vi.fn(), state: { bots: [], config: null }, dispatch: vi.fn() }));
vi.mock("@/state/store", async importOriginal => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: fixture.api,
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }),
  useStoreIfAny: () => ({ state: fixture.state, dispatch: fixture.dispatch }),
}));
vi.mock("@/components/Avatar", () => ({ BotAvatar: () => null, EmberAvatar: () => null }));
vi.mock("@/components/LayerSurface", () => ({ LayerSurface: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/lib/focus-trap", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/focus-trap")>(), useFocusTrap: () => null }));

import { ChannelDetailsPanel } from "./ChannelDetailsPanel";
import { insideFileDropZone } from "@/lib/file-drop-zone";

const group = { id: "proj-a", name: "Book", bulletin: "", memberIds: [], cwd: "/w/Book", channelProject: { kind: "project" }, defaultResponder: { kind: "everyone" } } as unknown as Group;
type Stored = { path: string; dev: string; ino: string; label: string; addedAt: number };
// Apps some member bot can open (server: botOpensApp over the project's members).
const canOpen = new Set(["notion"]);
let root: Root, host: HTMLDivElement, roots: Stored[], revision: number, present: Set<string>, refs: Array<Record<string, string>>, refusal = "";
// GET /project returns the stored shape (project-tables.ts rootShape); PUT /project/work-roots takes {path, label} only (.strict()).
const stored = (path: string, label?: string): Stored => ({ path, dev: "64769", ino: String(path.length), label: label ?? path.split("/").at(-1)!, addedAt: 1 });
const puts: Put[] = [];
const putsTo = (suffix: string) => puts.filter(put => put.path.includes(suffix));
const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise(done => setTimeout(done, 0)); }); };
const button = (text: string) => [...host.querySelectorAll<HTMLButtonElement>(text === "Add" ? '[aria-label="Sources"] button' : "button")].find(b => b.textContent?.includes(text) || b.getAttribute("aria-label") === text);
const press = async (text: string) => { await act(async () => { const target = button(text); expect(target, text).toBeDefined(); target!.click(); }); await settle(); };
const text = (role: string) => [...host.querySelectorAll(`[aria-label="Sources"] [role="${role}"], [data-drop="files"] [role="${role}"]`)].map(node => node.textContent);

const fileEntry = (name: string) => ({ isFile: true, isDirectory: false, name, file: (done: (file: File) => void) => done(new File([name], name)) });
const folderEntry = (name: string, children: unknown[]) => ({ isFile: false, isDirectory: true, name, createReader: () => { let given = false; return { readEntries: (done: (e: unknown[]) => void) => { done(given ? [] : children); given = true; } }; } });
const item = (entry: { name: string }) => ({ kind: "file", webkitGetAsEntry: () => entry, getAsFile: () => new File([], entry.name) });
async function drop(target: string, ...entries: Array<{ name: string }>) {
  const zone = host.querySelector(`[data-drop="${target}"]`);
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { items: entries.map(item), files: [] } });
  await act(async () => { zone?.dispatchEvent(event); });
  await settle();
}

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  roots = [stored("/w/Research")]; revision = 3; present = new Set(["keep.md"]); refs = []; refusal = ""; puts.length = 0;
  Object.defineProperty(window, "muragebox", { configurable: true, value: { pickFolder: async () => "/w/Notes", getPathForFile: (file: File) => file.name === "Refs" ? "/w/Refs" : "" } });
  fixture.api.mockReset().mockImplementation(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method === "PATCH" && path === "/api/groups/proj-a") return asAnswer({ group: { ...group, ...JSON.parse(String(init!.body)) } });
    if (method === "GET" && path.endsWith("/project/sources")) return { sources: [{ id: "saves-here", name: "Book", path: "/w/Book", savesHere: true }, ...roots.map((root, i) => ({ id: `folder-${i}`, kind: "folder", name: root.label, path: root.path, savesHere: false })),
      // the reference rows as GET /project/sources lists them (server/project-sources.ts projectSources)
      ...refs.map((ref, i) => ref.kind === "link" ? { id: `ref-${i}`, kind: "link", name: ref.label ?? ref.url, url: ref.url } : ref.kind === "app" ? { id: `ref-${i}`, kind: "app", name: ref.label, toolkit: ref.toolkit, openable: canOpen.has(ref.toolkit) } : { id: `ref-${i}`, kind: "file", name: ref.path, path: ref.path })] };
    if (method === "PUT" && path.endsWith("/project/sources")) {
      const body = JSON.parse(String(init!.body)); puts.push({ path, body });
      if (Object.keys(body).some(key => key !== "sources" && key !== "previous")) throw new Error("Sources can be links (https), connected apps or files in the project folder.");
      refs = body.sources; return { sources: [] };
    }
    // the owner's connected apps as GET /api/connectors/connected answers (server/index.ts connectedPanelInventory)
    if (method === "GET" && path.startsWith("/api/connectors/connected")) return { configured: true, credentialStore: "ok", known: true, revalidating: false,
      services: { notion: { connected: true }, dropbox: { connected: false }, github: { connected: true } }, apps: { notion: { slug: "notion", label: "Notion" }, github: { slug: "github", label: "GitHub" } } };
    if (method === "GET" && path.endsWith("/project")) return { settings: { revision, workRoots: roots, workProfile: "auto-in-roots" } };
    if (method === "PUT" && path.endsWith("/project/work-roots")) {
      const body = JSON.parse(String(init!.body)); puts.push({ path, body });
      if (body.roots.some((root: object) => Object.keys(root).some(key => key !== "path" && key !== "label"))) throw new Error("Invalid project request fields.");
      roots = body.roots.map((root: { path: string; label?: string }) => stored(root.path, root.label)); revision += 1;
      return { settings: { revision, workRoots: roots } };
    }
    if (method === "PUT" && path.includes("/project/files?path=")) {
      const relative = new URL(path, "http://x").searchParams.get("path")!; puts.push({ path, body: relative });
      if (refusal && relative === "two.md") throw new Error(refusal);
      const name = present.has(relative) ? relative.replace(".", " (2).") : relative;
      present.add(name);
      return { path: name, bytes: 1, drop: "d1" };
    }
    return {};
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(createElement(ChannelDetailsPanel, { group, onClose: () => {}, triggerRef: { current: null }, initialSection: "files" })));
  await settle();
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); Reflect.deleteProperty(window, "muragebox"); });

it("U1 Sources lists the project folder first as Saves here, then the added folder", async () => {
  const rows = [...host.querySelectorAll('[aria-label="Sources"] [data-source]')].map(row => [row.textContent?.includes("Saves here"), row.textContent?.replace(" Saves here", "").replace("✕", "").replace(/\/w\/\w+$/, "")]);
  for (const row of host.querySelectorAll("[data-source]")) expect(row.querySelector("svg")).toBeTruthy();
  expect(rows).toEqual([[true, "Book"], [false, "Research"]]);
});

it("U2 Add > Use original folder opens the native picker and adds the folder to the project's work roots", async () => {
  await press("Add");
  await press("Use original folder");
  expect(putsTo("/work-roots").map(put => put.body)).toEqual([{ expectedRevision: 3, roots: [{ path: "/w/Research", label: "Research" }, { path: "/w/Notes" }] }]);
  expect(text("status")).toEqual(["Added. Bots work there without asking."]);
});

it.each(["Sources", "Working folder"])("an explicit repeat pick from %s renews only the first slot", async where => {
  roots = [stored("/w/Notes"), stored("/w/Research")];
  if (where === "Sources") {
    await press("Add"); await press("Use original folder");
  } else {
    await act(async () => root.unmount()); root = createRoot(host);
    await act(async () => root.render(createElement(ChannelDetailsPanel, { group, onClose: () => {}, triggerRef: { current: null } })));
    await press("Change");
  }
  expect(putsTo("/work-roots").map(put => put.body)).toEqual([{ expectedRevision: 3, repicked: "/w/Notes", roots: [{ path: "/w/Notes", label: "Notes" }, { path: "/w/Research", label: "Research" }] }]);
});

it("U4 Add > Copy into project copies the chosen files into the project folder", async () => {
  await press("Add");
  await press("Copy into project");
  const chooser = host.querySelector<HTMLInputElement>('[aria-label="Sources"] input[type="file"]');
  if (chooser) { Object.defineProperty(chooser, "files", { configurable: true, value: [new File(["a"], "a.md")] }); await act(async () => { chooser.dispatchEvent(new Event("change", { bubbles: true })); }); await settle(); }
  expect(putsTo("/project/files?").map(put => put.body)).toEqual(["a.md"]);
  expect(text("status")).toEqual(["Copied 1 file into Book"]);
});

it("U5 a folder dropped onto Files is copied in with its subfolders", async () => {
  await drop("files", folderEntry("Drafts", [folderEntry("2026", [fileEntry("ch1.md")]), fileEntry("notes.md")]));
  expect(putsTo("/project/files?").map(put => put.body)).toEqual(["Drafts/2026/ch1.md", "Drafts/notes.md"]);
  expect(text("status")).toEqual(["Copied 2 files into Book"]);
});

it("U6 a drop onto Files goes on past a name already in the folder, and a refusal of the folder is said", async () => {
  await drop("files", fileEntry("keep.md"), fileEntry("after.md"));
  expect([putsTo("/project/files?").map(put => put.body), text("status"), [...present]]).toEqual([["keep.md", "after.md"], ["Copied 2 files into Book"], ["keep.md", "keep (2).md", "after.md"]]);
  refusal = "Choose a file inside the project folder.";
  await drop("files", fileEntry("one.md"), fileEntry("two.md"));
  expect([text("status"), text("alert")]).toEqual([["Copied 1 file into Book"], ["two.md: Choose a file inside the project folder."]]);
});

it("U7 onto Sources a dropped folder is added where it is and a dropped file is copied in", async () => {
  await drop("sources", folderEntry("Refs", [fileEntry("r.md")]), fileEntry("x.pdf"));
  expect(putsTo("/work-roots").map(put => put.body)).toEqual([{ expectedRevision: 3, roots: [{ path: "/w/Research", label: "Research" }, { path: "/w/Refs" }] }]);
  expect(putsTo("/project/files?").map(put => put.body)).toEqual(["x.pdf"]);
  expect(text("status")).toEqual(["Added as sources. Folders are worked on in place; files are copied in."]);
});

it("U8 ✕ Remove source takes the added folder off the list through the work-roots route; the project folder has no ✕", async () => {
  await press("Remove source");
  expect([putsTo("/work-roots").map(put => put.body), host.querySelectorAll('[aria-label="Sources"] [aria-label="Remove source"]').length]).toEqual([[{ expectedRevision: 3, roots: [] }], 0]);
});

it("U9 Add > A link stores the link through the sources route and says bots read it when they need it", async () => {
  await press("Add"); await press("A link");
  const input = host.querySelector<HTMLInputElement>('[aria-label="Link address"]');
  if (input) await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "https://example.com/guide"); input.dispatchEvent(new Event("input", { bubbles: true })); });
  await press("Add link");
  expect([putsTo("/project/sources").map(put => put.body), text("status")]).toEqual([[{ previous: [], sources: [{ kind: "link", url: "https://example.com/guide" }] }], ["Added. Bots read the page when they need it."]]);
});

it("U10 a file dropped on Sources is copied in and listed as a file source", async () => {
  await drop("sources", fileEntry("x.pdf"));
  // The computer adds it to the list, by the name it gave it; the page sends no names of its own.
  expect([putsTo("/project/files").map(put => [put.body, put.path.endsWith("&sources=1")]), putsTo("/project/sources")]).toEqual([[["x.pdf", true]], []]);
});

it("U11 ✕ on a link removes only that reference, through the sources route, and leaves the folders alone", async () => {
  refs = [{ kind: "link", url: "https://example.com/a" }, { kind: "file", path: "x.pdf" }];
  await act(async () => root.unmount()); root = createRoot(host);
  await act(async () => root.render(createElement(ChannelDetailsPanel, { group, onClose: () => {}, triggerRef: { current: null }, initialSection: "files" }))); await settle();
  const row = host.querySelector('[aria-label="Sources"] [data-source="ref-0"] [aria-label="Remove source"]') as HTMLButtonElement | null;
  await act(async () => { row?.click(); }); await settle();
  expect([putsTo("/project/sources").map(put => put.body), putsTo("/work-roots").length]).toEqual([[{ previous: [{ kind: "link", url: "https://example.com/a" }, { kind: "file", path: "x.pdf" }], sources: [{ kind: "file", path: "x.pdf" }] }], 0]);
});

it("U12 Add > From a connected app lists only the connected apps and stores the chosen one as a read-only reference", async () => {
  await press("Add"); await press("From a connected app");
  const offered = [...host.querySelectorAll('[aria-label="From a connected app"] button')].map(node => {
    expect(node.querySelector("svg")).toBeTruthy();
    return node.textContent?.trim();
  });
  const notion = [...host.querySelectorAll<HTMLButtonElement>('[aria-label="From a connected app"] button')].find(node => node.textContent?.includes("Notion"));
  await act(async () => { notion?.click(); }); await settle();
  expect([offered, putsTo("/project/sources").map(put => put.body), text("status")]).toEqual([["NotionConnected", "GitHubConnected"],
    [{ previous: [], sources: [{ kind: "app", toolkit: "notion", label: "Notion" }] }], ["Added as a reference the bots can read. Writing back follows that app's own rules."]]);
});

it("U14 a drop on Files or Sources is that zone's own: the chat's window-wide drop handler skips it, so nothing is added twice", async () => {
  const seen: boolean[] = [];
  const chat = (event: Event) => seen.push(insideFileDropZone(event.target));   // ComposerAttachments.tsx onDrop's own test
  window.addEventListener("drop", chat);
  try { await drop("files", fileEntry("a.md")); await drop("sources", folderEntry("Refs", [])); }
  finally { window.removeEventListener("drop", chat); }
  expect(seen).toEqual([true, true]);
});

it("U17 an app no bot on the project can open says so with Connect; an app a bot can open does not", async () => {
  refs = [{ kind: "app", toolkit: "notion", label: "CyberPunk refs" }, { kind: "app", toolkit: "slack", label: "Team chat" }];
  await act(async () => root.render(createElement(ChannelDetailsPanel, { group: { ...group, id: "proj-u17" } as Group, onClose: () => {}, triggerRef: { current: null }, initialSection: "files" })));
  await settle();
  const rows = [...host.querySelectorAll('[aria-label="Sources"] [data-source^="ref-"]')].map(row => [row.textContent?.split("·")[0], row.textContent?.includes("No bot on this project can open this yet"), row.querySelector('button[data-settings-address="app"]')?.textContent ?? null]);
  for (const row of host.querySelectorAll('[data-source^="ref-"]')) expect(row.querySelector("svg")).toBeTruthy();
  expect(rows).toEqual([["CyberPunk refsnotion ", false, null], ["Team chatslack ", true, "Connect"]]);
});

it("U18 every drop target says what dropping will do: Files and Sources each carry their own line (design r4 6.5)", async () => {
  const says = (target: string) => [...host.querySelectorAll(`[data-drop="${target}"] p`)].map(node => node.textContent).filter(line => line?.startsWith("Drop "));
  expect({ files: says("files"), sources: says("sources") }).toEqual({
    files: ["Drop files or folders here to add them to the project folder"], sources: ["Drop files or folders here to add them as sources"],
  });
});

it("distinguishes using the original folder from copying files before choosing", async () => {
  await press("Add");
  expect(button("Use original folder")?.disabled).toBe(false);
  expect(button("Copy into project")?.disabled).toBe(false);
  expect(puts).toEqual([]);
});
