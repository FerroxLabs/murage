// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// @vitest-environment jsdom
// Owners: the Memory drop target (this view) and its route = q1026-proj-sources; the memory store and Forget = q1026-l3memcore.
// The Memory drop (design r4 6.5, ledger P07) in the real details panel (Memory tab, project room): a dropped file goes to
// POST /project/memory-drop, "Reading <file>…" shows while it is read, then the line the server answers with Undo, and the list
// shows the new items. The server is a small in-memory stand-in answering as the route does; the route itself is witnessed on a
// booted server in server/project-memory-drop-1026.boot.test.ts (MD-W1..W13).
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Group } from "@/state/store";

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

const project = { id: "proj-m", name: "Book", bulletin: "", memberIds: [], cwd: "/w/Book", channelProject: { kind: "project" }, defaultResponder: { kind: "everyone" } } as unknown as Group;
const ITEMS = ["Ana Ruiz runs the fair stand on Saturdays.", "The fair stand opens at 9 and closes at 3."];
const UNDO = { action: "forget", kind: "source", id: "src-drop-1" };
let root: Root, host: HTMLDivElement, records: string[], drops: unknown[], forgets: unknown[], answer: () => Promise<unknown>;
const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise(done => setTimeout(done, 0)); }); };
const shown = (role: string) => [...host.querySelectorAll(`[data-drop="memory"] [role="${role}"]`)].map(node => node.textContent);
const listedNow = () => [...host.querySelectorAll('[data-drop="memory"] p.whitespace-pre-wrap')].map(node => node.textContent);

const fileEntry = (name: string, text = "stand notes") => ({ entry: { isFile: true, isDirectory: false, name }, file: new File([text], name) });
const folderEntry = (name: string) => ({ entry: { isFile: false, isDirectory: true, name }, file: new File([], name) });
async function drop(...dropped: Array<{ entry: { name: string }; file: File }>) {
  const zone = host.querySelector('[data-drop="memory"]');
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { items: dropped.map(({ entry, file }) => ({ kind: "file", webkitGetAsEntry: () => entry, getAsFile: () => file })), files: [] } });
  await act(async () => { zone?.dispatchEvent(event); });
}
async function render(group: Group) {
  await act(async () => root.render(createElement(ChannelDetailsPanel, { group, onClose: () => {}, triggerRef: { current: null }, initialSection: "memory" })));
  await settle();
}

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  records = []; drops = []; forgets = [];
  // as the route answers a kept drop (server/index.ts POST /project/memory-drop)
  answer = async () => { records = [...ITEMS]; return { kept: 2, line: "Read and remembered", source: "From stand-notes.txt, dropped by you", undo: UNDO, items: ITEMS }; };
  fixture.api.mockReset().mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === "/api/memory/status") return { mode: "active", scopes: [{ id: "room-m", kind: "room", ownerKey: "proj-m", label: "Book" }] };
    if (path === "/api/memory/action") {
      const body = JSON.parse(String(init!.body));
      if (body.action === "list") return { records: records.map((text, i) => ({ id: `r${i}`, version: 1, text })) };
      if (body.action === "forget") { forgets.push(body); records = []; return {}; }
    }
    if (path.endsWith("/project/memory-drop") && init?.method === "POST") { drops.push({ path, body: JSON.parse(String(init.body)) }); return answer(); }
    return {};
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await render(project);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); Reflect.deleteProperty(window, "muragebox"); });

it("UM1 a file dropped on Memory is sent to the memory-drop route once, reads 'Reading <file>…', then the server's line with Undo and the new items", async () => {
  // set only once the route is asked; on a build with no Memory drop it stays unset and the comparison below is what fails
  let release: (() => void) | undefined;
  const held = answer;
  answer = () => new Promise(done => { release = () => done(held()); });
  await drop(fileEntry("stand-notes.txt", "Ana runs the stand"));
  await settle();
  const reading = [...host.querySelectorAll('[data-drop="memory"] [aria-live="polite"]')].map(node => node.textContent);
  await act(async () => release?.()); await settle();
  expect({ drops, reading, status: shown("status"), listed: listedNow(), alert: shown("alert") }).toEqual({
    drops: [{ path: "/api/groups/proj-m/project/memory-drop", body: { name: "stand-notes.txt", text: "Ana runs the stand" } }],
    reading: ["Reading stand-notes.txt…"], status: ["Read and remembered · Undo"], listed: ITEMS, alert: [],
  });
});

it("UM2 a folder dropped on Memory is refused in one line and nothing is sent", async () => {
  await drop(folderEntry("Drafts"), fileEntry("a.txt")); await settle();
  expect({ drops, alert: shown("alert"), status: shown("status") }).toEqual({ drops: [], alert: ["Drop a file, or add the folder as a source"], status: [] });
});

it("UM3 Undo sends the drop's own Forget (the source the server returned) and the items leave the list", async () => {
  await drop(fileEntry("stand-notes.txt")); await settle();
  const before = listedNow();
  const undo = [...host.querySelectorAll<HTMLButtonElement>('[data-drop="memory"] [role="status"] button')].find(node => node.textContent === "Undo");
  await act(async () => { undo?.click(); }); await settle();
  expect({ before, forgets, after: listedNow(), status: shown("status") }).toEqual({ before: ITEMS, forgets: [UNDO], after: [], status: [] });
});

it("UM4 in the desktop app the drop sends the file's real path, never its text", async () => {
  Object.defineProperty(window, "muragebox", { configurable: true, value: { getPathForFile: (file: File) => `/home/owner/${file.name}` } });
  await drop(fileEntry("stand-notes.txt")); await settle();
  expect(drops).toEqual([{ path: "/api/groups/proj-m/project/memory-drop", body: { path: "/home/owner/stand-notes.txt" } }]);
});

it("UM5 a drop that keeps nothing shows the server's line with no Undo; a refusal shows its one line", async () => {
  answer = async () => ({ kept: 0, line: "Nothing was remembered from stand-notes.txt" });
  await drop(fileEntry("stand-notes.txt")); await settle();
  const nothing = { status: shown("status"), listed: listedNow() };
  answer = async () => { throw new Error("Turn memory on to keep lines."); };
  await drop(fileEntry("stand-notes.txt")); await settle();
  expect({ nothing, refused: { alert: shown("alert"), status: shown("status") } }).toEqual({
    nothing: { status: ["Nothing was remembered from stand-notes.txt"], listed: [] },
    refused: { alert: ["Turn memory on to keep lines."], status: [] },
  });
});

it("UM6 Memory says what dropping will do and the drop is its own: the chat's window-wide drop handler skips it", async () => {
  const seen: boolean[] = [];
  const chat = (event: Event) => seen.push(insideFileDropZone(event.target));   // ComposerAttachments.tsx onDrop's own test
  window.addEventListener("drop", chat);
  try { await drop(fileEntry("stand-notes.txt")); await settle(); }
  finally { window.removeEventListener("drop", chat); }
  expect({ seen, says: host.querySelector('[data-drop="memory"]')?.textContent?.includes("Drop a file here to remember what's in it") }).toEqual({ seen: [true], says: true });
});

it("UM7 a room that is not a project has no Memory drop target", async () => {
  await render({ ...project, id: "room-plain", channelProject: undefined } as unknown as Group);
  expect(host.querySelectorAll('[data-drop="memory"]').length).toBe(0);
});

it("UM8 two files dropped at once: one intake each, in order, and each keeps its own line and Undo; Undo of the first forgets only its own source", async () => {
  let n = 0;
  answer = async () => { n += 1; records = [...records, `item ${n}`]; return { kept: 1, line: "Read and remembered", undo: { ...UNDO, id: `src-drop-${n}` } }; };
  await drop(fileEntry("a.txt", "A"), fileEntry("b.txt", "B")); await settle();
  const lines = shown("status");
  const first = [...host.querySelectorAll<HTMLButtonElement>('[data-drop="memory"] [role="status"] button')][0];
  await act(async () => { first?.click(); }); await settle();
  expect({ sent: drops.map(sent => (sent as { body: { name: string } }).body.name), lines, forgets, left: shown("status") }).toEqual({
    sent: ["a.txt", "b.txt"], lines: ["Read and remembered · Undo", "Read and remembered · Undo"], forgets: [{ ...UNDO, id: "src-drop-1" }], left: ["Read and remembered · Undo"],
  });
});

it("UM9 Memory highlights while something is over it", async () => {
  const zone = host.querySelector('[data-drop="memory"]');
  const before = zone?.className.includes("outline-dashed");
  await act(async () => { const over = new Event("dragover", { bubbles: true, cancelable: true }); zone?.dispatchEvent(over); });
  expect({ before, over: host.querySelector('[data-drop="memory"]')?.className.includes("outline-dashed") }).toEqual({ before: false, over: true });
});


it("Choose file reads into this project's memory and keeps its own Undo", async () => {
  const zone = host.querySelector('[data-drop="memory"]')!;
  const choose = [...zone.querySelectorAll("button")].find(node => node.textContent === "Choose file");
  const input = zone.querySelector<HTMLInputElement>('input[type="file"]');
  const opened = vi.fn();
  input?.addEventListener("click", opened);
  await act(async () => choose?.click());
  expect(opened).toHaveBeenCalledOnce();
  Object.defineProperty(input!, "files", { value: [fileEntry("notes.txt", "Use a blue cover").file] });
  await act(async () => { input!.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
  expect(drops).toEqual([{ path: "/api/groups/proj-m/project/memory-drop", body: { name: "notes.txt", text: "Use a blue cover" } }]);
  expect(listedNow()).toEqual(ITEMS);
  await act(async () => [...zone.querySelectorAll("button")].find(node => node.textContent === "Undo")?.click());
  await settle();
  expect(forgets).toEqual([UNDO]);
});
