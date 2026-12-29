// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FILESUI-1029 F5 (design memory-files-2 sections 3.2, 3.3, 3.6, 3.7 and 5), mounted: Files as its own panel. The list or one file,
// the way back, the tabs, the full page, the panel over a narrow chat, the messages, and the keys. Real reducer; server is a fixture.
import { act, createElement, useReducer } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceEntry } from "../../../shared/workspace-files";
import { installDOMHarness, mount, press, settle } from "@/testing/dom-harness";
import { initialWorkspacePaneState, workspacePaneReducer, type WorkspacePaneAction, type WorkspacePaneState } from "@/lib/workspace-pane";
import { setChatListDocked } from "@/lib/chat-list-mode";
import { WorkspacePaneSurface, type WorkspacePaneSurfaceProps } from "../WorkspacePane";

let clean: () => void, resized: Array<() => void>, width: number;
const scope = { botId: "sable", threadId: "task" }, moss = { botId: "moss", threadId: "m" };
const entry = (name: string, kind: "file" | "directory" = "file"): WorkspaceEntry => ({ name, relativePath: name, kind, state: "local", bytes: 5, modifiedAt: 1_800_000_000_000, revision: "r1.abcdefghij5" as never });
let root: Record<string, unknown>, refuse: number | null, entries: WorkspaceEntry[];
beforeEach(() => {
  clean = installDOMHarness(); resized = []; width = 1500; vi.stubGlobal("innerWidth", width); refuse = null;
  localStorage.removeItem("murage-files-above");
  root = { state: "ready", label: "Sable", managed: true, displayPath: "/home/sable" };
  entries = [entry("drafts", "directory"), entry("plan.md"), entry("notes.md"), entry("prices.csv")];
  vi.stubGlobal("ResizeObserver", class { constructor(callback: () => void) { resized.push(callback); } observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(() => width);
});
afterEach(() => { clean(); setChatListDocked(false); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const api = async (path: string) => {
  if (refuse) throw Object.assign(new Error("Not found"), { status: refuse });
  if (path.includes("/root")) return { scope, ...root };
  if (path.includes("/read")) return { scope, relativePath: "x", revision: "r1.abcdefghij5", encoding: "utf-8", bom: false, newline: "lf", bytes: 5, modifiedAt: 1_800_000_000_000, content: "Hello" };
  return { entries, incomplete: false };
};
let state: WorkspacePaneState;
const older = vi.fn();
async function show(actions: WorkspacePaneAction[] = [], props: Partial<WorkspacePaneSurfaceProps> = {}) {
  const start = [{ type: "show" } as WorkspacePaneAction, ...actions].reduce(workspacePaneReducer, initialWorkspacePaneState);
  function Fixture() {
    const [pane, dispatch] = useReducer(workspacePaneReducer, start);
    state = pane;
    return createElement("main", null, createElement(WorkspacePaneSurface, { scope, pane, dispatch, labelForScope: of => (of.botId === "sable" ? "Sable · Launch day plan" : "Moss · Invoices"), botName: of => (of.botId === "sable" ? "Sable" : "Moss"), api, probeMs: 60_000, canAdd: true, onOpenFiles: older, memory: createElement("p", null, "What Sable remembers"), ...props }));
  }
  const view = mount(createElement(Fixture));
  await wait();
  return view.container;
}
const wait = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); }); for (let i = 0; i < 10; i++) await settle(); };
const click = async (element: Element | null | undefined) => { await act(async () => { (element as HTMLElement).click(); }); await wait(); };
const find = (at: ParentNode, name: string) => [...at.querySelectorAll<HTMLElement>("button")].find(item => (item.getAttribute("aria-label") ?? item.textContent) === name);
const id = (at: ParentNode, name: string) => at.querySelector<HTMLElement>(`[data-testid="${name}"]`);
const menu = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
const pick = async (at: ParentNode, name: string) => { await click(find(at, "More")); await click(menu().find(item => item.textContent === name)); };
const visible = (element: Element | null | undefined) => Boolean(element) && !element!.closest("[hidden]");
const open = (relativePath: string, more: object = {}): WorkspacePaneAction => ({ type: "open", scope, relativePath, id: relativePath, ...more });
const panel = (at: ParentNode) => id(at, "workspace-pane")!;
const over = async (at: number) => { width = at; vi.stubGlobal("innerWidth", at); await act(async () => { window.dispatchEvent(new Event("resize")); resized.forEach(callback => callback()); }); await wait(); };

describe("the list, and one file in its place", () => {
  it("opening a file puts it where the list was; ‹ Files brings the list back where it was, and the file stays open", async () => {
    const view = await show();
    expect(visible(id(view, "workspace-add"))).toBe(true);
    await click(find(view, "Open plan.md"));
    expect(visible(id(view, "workspace-document"))).toBe(true);
    expect(visible(id(view, "workspace-pane-files"))).toBe(false);
    expect(id(view, "workspace-pane-tabs")).toBeNull();
    await click(id(view, "workspace-pane-list"));
    expect(visible(id(view, "workspace-pane-files"))).toBe(true);
    expect(id(view, "workspace-document")).toBeNull();
    expect(state.tabs.map(tab => tab.relativePath)).toEqual(["plan.md"]);
    await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
    expect(document.activeElement).toBe(find(view, "Open plan.md"));
  });

  it("no box while a file is open, and a drop then adds nothing", async () => {
    const view = await show([open("plan.md")]);
    expect(id(view, "workspace-add")).toBeNull();
    const event = Object.assign(new Event("dragover", { bubbles: true, cancelable: true }), { dataTransfer: { types: ["Files"], files: [], dropEffect: "" } });
    await act(async () => { id(view, "workspace-document")!.dispatchEvent(event); });
    expect(event.dataTransfer.dropEffect).toBe("none");
  });

  it("Show files above keeps the list in a fold over the file, without the box, and this window remembers it", async () => {
    const view = await show([open("plan.md")]);
    await pick(view, "Show files above");
    expect(visible(id(view, "workspace-pane-files"))).toBe(true);
    expect(visible(id(view, "workspace-document"))).toBe(true);
    expect(id(view, "workspace-add")).toBeNull();
    expect(id(view, "workspace-pane-list")).toBeNull();
    expect(localStorage.getItem("murage-files-above")).toBe("1");
    await pick(view, "Hide files");
    expect(visible(id(view, "workspace-pane-files"))).toBe(false);
  });
});

it("the panel is the one region called Files, also with a file open and the list above it", async () => {
  const view = await show([open("plan.md")]);
  await pick(view, "Show files above");
  expect([...view.querySelectorAll('[role="region"][aria-label="Files"], section[aria-label="Files"]')]).toEqual([panel(view)]);
});

describe("tabs", () => {
  it("names a single open document from the other chat", async () => {
    const view = await show([open("plan.md")], { scope: moss });
    expect(visible(id(view, "workspace-document"))).toBe(true);
    expect(view.querySelector('[role="tab"]')?.getAttribute("aria-label") ?? "").toMatch(/plan.md.*Sable · Launch day plan/);
  });

  it("are drawn once a second file is open, with the kept one marked and another bot's file named", async () => {
    const view = await show([open("plan.md", { pin: true }), { type: "open", scope: moss, relativePath: "invoice.pdf", id: "t2" }]);
    const tabs = [...view.querySelectorAll('[data-testid="workspace-tab"]')];
    expect(tabs.map(tab => tab.textContent)).toEqual(["plan.md", "invoice.pdf· Moss"]);
    expect(tabs.map(tab => tab.getAttribute("data-preview"))).toEqual([null, "true"]);
  });

  it("in the list they stay only where the list does not lead to them: another bot's file, or unsaved text", async () => {
    const own = await show([open("plan.md", { pin: true }), open("notes.md", { pin: true }), { type: "showList" }]);
    expect(id(own, "workspace-pane-tabs")).toBeNull();
    const dirty = await show([open("plan.md", { pin: true }), { type: "setDirty", id: "plan.md", dirty: true }, { type: "showList" }]);
    expect(dirty.querySelectorAll('[data-testid="workspace-tab"]')).toHaveLength(1);
    const foreign = await show([{ type: "open", scope: moss, relativePath: "invoice.pdf", id: "t2" }, { type: "showList" }]);
    await click(foreign.querySelector('[role="tab"]'));
    expect(state.activeTabId).toBe("t2");
  });

  it("a tab with unsaved text still asks before it closes", async () => {
    const view = await show([open("plan.md", { pin: true }), open("notes.md", { pin: true }), { type: "setDirty", id: "plan.md", dirty: true }]);
    await click(find(view, "Close plan.md"));
    expect(id(view, "workspace-pane-close-question")!.textContent).toContain("plan.md has unsaved changes");
    expect(state.tabs).toHaveLength(2);
  });
});

describe("how much room there is", () => {
  it.each([false, true])("Files keeps room for chat with the list docked=%s, covering the whole chat below 560", async docked => {
    setChatListDocked(docked);
    const view = await show();
    await over(1080);
    expect(panel(view).dataset.layout).toBe("rail");
    expect(panel(view).style.width).toBe(docked ? "440px" : "360px");
    await over(1079);
    expect(panel(view).dataset.layout).toBe(docked ? "rail" : "over");
    expect(find(view, "Back to chat")).toBeUndefined();
    await over(960);
    expect(panel(view).dataset.layout).toBe(docked ? "rail" : "over");
    if (docked) expect(panel(view).style.width).toBe("360px");
    await over(959);
    expect(panel(view).dataset.layout).toBe("over");
    await over(600);
    expect(panel(view).dataset.layout).toBe("over");
    await over(560);
    expect(panel(view).dataset.layout).toBe("over");
    expect(find(view, "Back to chat")).toBeUndefined();
    await over(559);
    expect(panel(view).dataset.layout).toBe("compact");
    await click(find(view, "Back to chat"));
    expect(panel(view).hidden).toBe(true);
    expect(state.open).toBe(true);
  });

  it("the full page has the list and the file side by side, whose files they are, and a way back beside the chat", async () => {
    const view = await show([open("plan.md")]);
    await click(find(view, "Open as a full page"));
    expect(panel(view).dataset.layout).toBe("expanded");
    expect(visible(id(view, "workspace-pane-files")) && visible(id(view, "workspace-document")) && visible(id(view, "workspace-add"))).toBe(true);
    expect(visible(id(view, "workspace-pane-tabs"))).toBe(true);
    expect(id(view, "workspace-pane-scope")!.textContent).toBe("Sable · Launch day plan");
    expect(find(view, "Keep open")!.textContent).toBe("Keep open");
    await click(find(view, "Show beside the chat"));
    expect(panel(view).dataset.layout).toBe("rail");
  });
});

describe("what the old head held is still there", () => {
  it("Refresh, Memory and Help are under the dots, with the All bots’ saved files link at the foot", async () => {
    const view = await show();
    await click(find(view, "More"));
    expect(menu().map(item => item.textContent)).toEqual(["Show files above", "Refresh", "Memory", "Help"]);
    await click(menu()[2]);
    expect(panel(view).textContent).toContain("What Sable remembers");
    expect(panel(view).getAttribute("aria-label")).toBe("Memory");
    await pick(view, "Files");
    await click(find(view, "All bots’ saved files"));
    expect(older).toHaveBeenCalledWith(scope);
  });
});

describe("when there is nothing to list", () => {
  it.each([
    ["no-dedicated-workspace", "This older chat has no folder of its own", ["All bots’ saved files"]],
    ["remote", "These files are on another computerThey can't be read from here, and nothing can be added from here.", ["All bots’ saved files"]],
    ["unavailable", "Murage can't find this chat's folder right now", ["Try again", "All bots’ saved files"]],
  ])("%s has its own message and ways out", async (kind, words, buttons) => {
    root = { state: kind, label: "Sable", managed: false };
    const view = await show();
    const message = id(view, "workspace-pane-state")!;
    expect(message.textContent).toContain(words);
    expect(message.textContent).not.toContain("Older versions");
    expect(message.querySelector("p")?.textContent).toContain("All bots’ saved files");
    expect([...message.querySelectorAll("button")].map(item => item.textContent)).toEqual(buttons);
    expect(id(view, "workspace-add")).toBeNull();
    expect(view.querySelector('input[type="search"]')).toBeNull();
  });

  it("Try again brings the list back once the folder is there", async () => {
    root = { state: "unavailable", label: "Sable", managed: true };
    const view = await show();
    root = { state: "ready", label: "Sable", managed: true, displayPath: "/home/sable" };
    await click(find(view, "Try again"));
    expect(find(view, "Open plan.md")).toBeTruthy();
    expect(id(view, "workspace-pane-state")).toBeNull();
  });

  it.each([403, 404])("a caller the server refuses (%i) reads where files are managed, and no name, count or box", async status => {
    refuse = status;
    const view = await show();
    expect(id(view, "workspace-pane-state")!.textContent).toBe("Files are managed in the Murage app on your computer");
    expect(view.querySelectorAll("li, [data-testid=workspace-add], input")).toHaveLength(0);
  });

  it("another failure says so, with Try again", async () => {
    refuse = 500;
    const view = await show();
    expect(view.querySelector('[role="alert"]')!.textContent).toBe("This folder could not be read.Not foundTry again");
  });
});

describe("keys", () => {
  it("Down from the search goes through the rows, Home and End to the ends, typing back to the search", async () => {
    const view = await show(), search = view.querySelector<HTMLInputElement>('input[type="search"]')!;
    search.focus();
    await act(async () => { press("ArrowDown"); });
    expect(document.activeElement).toBe(find(view, "Open folder drafts"));
    await act(async () => { press("ArrowDown"); });
    expect(document.activeElement).toBe(find(view, "Open plan.md"));
    await act(async () => { press("End"); });
    expect(document.activeElement).toBe(find(view, "Open prices.csv"));
    await act(async () => { press("Home"); });
    expect(document.activeElement).toBe(find(view, "Open folder drafts"));
    await act(async () => { press("p"); });
    expect(document.activeElement).toBe(search);
  });

  it("Escape goes back to the list, then closes the panel; never out of a field", async () => {
    const view = await show([open("plan.md")]);
    find(view, "Keep open")!.focus();
    await act(async () => { press("Escape"); });
    await wait();
    expect(state).toMatchObject({ open: true, activeTabId: null });
    view.querySelector<HTMLInputElement>('input[type="search"]')!.focus();
    await act(async () => { press("Escape"); });
    expect(state.open).toBe(true);
    find(view, "Open plan.md")!.focus();
    await act(async () => { press("Escape"); });
    expect(state.open).toBe(false);
  });

  it("Cmd or Ctrl F puts the cursor in the search", async () => {
    const view = await show();
    find(view, "Open plan.md")!.focus();
    await act(async () => { press("f", document.activeElement!, { ctrlKey: true }); });
    expect(document.activeElement).toBe(view.querySelector('input[type="search"]'));
  });
});

it("the folder and search are empty on a chat change until its list arrives", async () => {
  const view = await show();
  expect(view.textContent).toContain("plan.md");
  // The pane remains mounted when the selected chat changes.
  const next = mount(createElement(WorkspacePaneSurface, { scope, pane: state, dispatch: () => {}, labelForScope: () => "Sable", api, canAdd: true }));
  await wait();
  expect(next.container.textContent).toContain("plan.md");
  next.rerender(createElement(WorkspacePaneSurface, { scope: moss, pane: state, dispatch: () => {}, labelForScope: () => "Moss", api: () => new Promise<never>(() => {}), canAdd: true }));
  await wait();
  expect(next.container.textContent).not.toContain("plan.md");
  expect(id(next.container, "workspace-add")).toBeNull();
});

it("a refused list leaves no root name, rows, search or upload controls", async () => {
  const view = await show([], { api: path => path.includes("/root") ? api(path) : Promise.reject(Object.assign(new Error("Not found"), { status: 403 })) });
  expect(view.textContent).toContain("Files are managed in the Murage app on your computer");
  expect(view.querySelectorAll("li, [data-testid=workspace-add], input")).toHaveLength(0);
});

it("Cmd or Ctrl O opens the focused file and Enter reveals it, without opening a tab", async () => {
  const nativeAction = vi.fn(async () => {});
  const view = await show([], { nativeAction });
  const row = view.querySelector<HTMLElement>('[data-workspace-path="plan.md"] button')!;
  for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
    await act(async () => { press("o", row, modifier); press("Enter", row, modifier); });
  }
  expect(nativeAction.mock.calls).toEqual(["open", "reveal", "open", "reveal"].map(action => [scope, entries[1], action]));
  expect(state.tabs).toHaveLength(0);
});

it("a deleted subfolder has its own message and a way up", async () => {
  const view = await show([], { api: path => path.includes("directory=drafts") ? Promise.reject(Object.assign(new Error("gone"), { status: 404, code: "not-found" })) : api(path) });
  await click(find(view, "Open folder drafts"));
  expect(view.textContent).toContain("Folder no longer available");
  expect(id(view, "workspace-add")).toBeNull();
  await click(find(view, "Sable's folder"));
  expect(find(view, "Open plan.md")).toBeTruthy();
});

it("a partial empty listing says it could not finish", async () => {
  const view = await show([], { api: path => path.includes("/root") ? api(path) : Promise.resolve({ entries: [], incomplete: true }) });
  expect(view.textContent).toContain("some items here are not shown");
  expect(view.textContent).not.toContain("This folder is empty");
});

it.each(["navigate", "unreadable"])("a folder stays named without any read or upload (%s)", async mode => {
  const view = await show();
  const createReader = vi.fn(() => {
    if (mode === "unreadable") throw new Error("unreadable");
    return { readEntries: vi.fn() };
  });
  const item = { kind: "file", getAsFile: () => null, webkitGetAsEntry: () => ({ isDirectory: true, name: "papers", createReader }) };
  const event = Object.assign(new Event("drop", { bubbles: true, cancelable: true }), { dataTransfer: { types: ["Files"], items: [item] } });
  const put = vi.fn();
  vi.stubGlobal("XMLHttpRequest", class { open = put; });
  await act(async () => { panel(view).dispatchEvent(event); });
  if (mode === "navigate") await click(find(view, "Open folder drafts"));
  await wait();
  expect(put).not.toHaveBeenCalled();
  expect(createReader).not.toHaveBeenCalled();
  expect(view.querySelector('[role="alert"]')?.textContent ?? "").toContain("Folders can’t be added yet. Left out papers");
  expect(view.textContent).not.toContain("papers could not be read.");
  await click(find(view, "Take off the list: papers"));
  expect(view.textContent).not.toContain("papers");
});
