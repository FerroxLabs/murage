// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FILESUI-1029 F3 (design memory-files-2, 3.4 and 5): an opened file as approved. Its head says what the file is, how big and when;
// its buttons follow the kind and what this place can do; the web page preview says scripts are off; "About this file" says only
// what the folder knows. Real WorkspacePaneSurface and workspaceApi; only the server's answers and the desktop bridge are fixtures.
import { act, createElement, useReducer } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceEntry, WorkspaceScopeRef } from "../../../shared/workspace-files";
import { installDOMHarness, mount, settle } from "@/testing/dom-harness";
import { initialWorkspacePaneState, workspaceApi, workspacePaneReducer, type WorkspacePaneAction, type WorkspacePaneState } from "@/lib/workspace-pane";
import { changedWhen, fileWhen, showInFolderKey, type WorkspaceNativeAction } from "@/lib/files-view";
import { WorkspacePaneSurface } from "../WorkspacePane";

const scope: WorkspaceScopeRef = { botId: "research", threadId: "task" };
let clean: () => void;
beforeEach(() => { clean = installDOMHarness(); });
afterEach(() => { clean(); vi.unstubAllGlobals(); });

const file = (name: string, bytes: number, ago = 14 * 60_000): WorkspaceEntry => ({ name: name.split("/").pop()!, relativePath: name, kind: "file", state: "local", bytes, modifiedAt: Date.now() - ago, revision: "r1.abcdefghij" as never });

/** A folder with one file, answered as the server would. */
function folder(entry: WorkspaceEntry, content = "text", refusal?: { code: string; error: string }) {
  const asked: string[] = [];
  const now = { entry };
  const fetchImpl = async (input: string) => {
    asked.push(input);
    const ok = (body: unknown) => ({ ok: true, status: 200, statusText: "", json: async () => body });
    if (input.includes("/root")) return ok({ scope, state: "ready", label: "research", managed: true, displayPath: "/home/research" });
    if (input.includes("/read")) return refusal ? { ok: false, status: 413, statusText: "", json: async () => refusal } : ok({ scope, relativePath: entry.relativePath, revision: now.entry.revision, encoding: "utf-8", bom: false, newline: "lf", bytes: now.entry.bytes, modifiedAt: now.entry.modifiedAt, content });
    if (input.includes("/list")) return ok({ entries: [now.entry], incomplete: false });
    return { ok: false, status: 404, statusText: "", json: async () => ({ error: "none" }) };
  };
  return { asked, now, api: (path: string, init?: RequestInit) => workspaceApi(path, init, fetchImpl) };
}

async function open(server: ReturnType<typeof folder>, options: { mode?: "preview" | "edit"; native?: WorkspaceNativeAction; probeMs?: number } = {}) {
  const start = ([{ type: "show" }, { type: "open", id: "t1", scope, relativePath: server.now.entry.relativePath, mode: options.mode }] as WorkspacePaneAction[]).reduce(workspacePaneReducer, initialWorkspacePaneState);
  const seen: { pane: WorkspacePaneState } = { pane: start };
  function Host() {
    const [pane, dispatch] = useReducer(workspacePaneReducer, start);
    seen.pane = pane;
    return createElement(WorkspacePaneSurface, { scope, pane, dispatch, labelForScope: () => "Sable · this task", botName: () => "Sable", api: server.api, narrow: false, nativeAction: options.native, probeMs: options.probeMs ?? 60_000 });
  }
  const view = mount(createElement(Host));
  for (let i = 0; i < 30; i++) await settle();
  return { root: view.container.querySelector<HTMLElement>('[data-testid="workspace-document"]')!, seen };
}
const click = async (element: Element) => { await act(async () => { (element as HTMLElement).click(); }); for (let i = 0; i < 20; i++) await settle(); };
const words = (root: ParentNode) => [...root.querySelectorAll(".fl-doc-head .fl-bar button")].map(button => button.getAttribute("aria-label") ?? button.textContent);
const button = (root: ParentNode, name: string) => [...root.querySelectorAll<HTMLButtonElement>("button")].find(item => (item.getAttribute("aria-label") ?? item.textContent) === name)!;
const menu = async (root: ParentNode) => { await click(button(root, "More")); return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]; };
const native = () => { const calls: string[] = []; return { calls, act: (async (_scope, entry, action) => { calls.push(`${action} ${entry.relativePath}`); }) as WorkspaceNativeAction }; };

describe("the head of an opened file", () => {
  it("says the kind, the size and when it changed", async () => {
    const { root } = await open(folder(file("launch-day-plan.md", 3174)));
    expect(root.querySelector("h3")!.textContent).toBe("launch-day-plan.md");
    expect(root.querySelector('[data-testid="workspace-document-facts"]')!.textContent).toBe("Document · 3.1 KB · changed 14 min ago");
  });

  it("follows the disk: a file changed since the look gets its new size and time", async () => {
    const server = folder(file("notes.txt", 100));
    const { root } = await open(server, { probeMs: 20 });
    server.now.entry = { ...file("notes.txt", 2048, 0), revision: "r2.abcdefghij" as never };
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 80)); });
    expect(root.querySelector('[data-testid="workspace-document-facts"]')!.textContent).toBe("Text · 2 KB · changed just now");
  });

  it("offers on this computer Open in app, Download, Show in folder, Keep open and More; each does what it says", async () => {
    const desktop = native();
    const { root, seen } = await open(folder(file("site/report.html", 9830), "<h1>Hi</h1>"), { native: desktop.act });
    expect(words(root)).toEqual(["Open in app", "Download", "Show in folder", "Keep open", "More"]);
    await click(button(root, "Open in app"));
    await click(button(root, "Show in folder"));
    expect(desktop.calls).toEqual(["open site/report.html", "reveal site/report.html"]);
    await click(button(root, "Keep open"));
    expect(seen.pane.tabs[0]!.pinned).toBe(true);
    await click(button(root, "Kept open"));
    expect(seen.pane.tabs[0]!.pinned).toBe(false);
  });

  it("offers off the computer only what works there", async () => {
    const { root } = await open(folder(file("report.html", 9830), "<h1>Hi</h1>"));
    expect(words(root)).toEqual(["Download", "Keep open", "More"]);
    expect(root.querySelector('[role="note"]')!.textContent).toBe("Protected preview: scripts and outside content are off.");
  });

  it("names the folder the way each system does", () => {
    expect([showInFolderKey("darwin"), showInFolderKey("win32"), showInFolderKey("linux"), showInFolderKey(undefined)])
      .toEqual(["workspacePane.showInFinder", "workspacePane.showInExplorer", "filesWorkspace.showInFolder", "filesWorkspace.showInFolder"]);
  });
});

describe("the menu follows the kind", () => {
  it("a web page can save this version; a document can also be edited and copied", async () => {
    const page = await open(folder(file("report.html", 10), "<p>x</p>"));
    expect((await menu(page.root)).map(item => item.dataset.menuKey)).toEqual(["version"]);
    clean(); clean = installDOMHarness();
    const doc = await open(folder(file("plan.md", 10), "# Plan"));
    const items = await menu(doc.root);
    expect(items.map(item => item.dataset.menuKey)).toEqual(["edit", "version", "copy"]);
    expect(document.activeElement).toBe(items[0]);
    await act(async () => { items[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    expect(document.activeElement).toBe(items[1]);
    await act(async () => { items[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(button(doc.root, "More"));
    await click((await menu(doc.root))[0]!);
    expect(doc.seen.pane.tabs[0]!.mode).toBe("edit");
  });

  it("a kind Murage can't show has the two ways out as buttons, its Download and no menu", async () => {
    const desktop = native();
    const { root } = await open(folder(file("deck.pptx", 5000)), { native: desktop.act });
    expect(words(root)).toEqual(["Open in app", "Download", "Show in folder", "Keep open"]);
    const middle = root.querySelector(".fl-mid")!;
    expect(middle.textContent).toContain("Murage can't show this kind of file here");
    expect([...middle.querySelectorAll("button")].map(item => item.textContent)).toEqual(["Open in app", "Show in folder"]);
  });

  it("a file too large to read can still be opened in its app, as its sentence says", async () => {
    const desktop = native();
    const { root } = await open(folder(file("export.csv", 9_000_000), "", { code: "too-large", error: "too large" }), { native: desktop.act });
    const problem = root.querySelector('[data-testid="workspace-document-error"]')!;
    expect(problem.textContent).toContain("larger than the preview limit");
    await click(button(problem, "Open in app"));
    expect(desktop.calls).toEqual(["open export.csv"]);
  });
});

describe("previews and facts", () => {
  it("a web page is shown with scripts off, and the line above it says so and what shows the full page", async () => {
    const { root } = await open(folder(file("report.html", 10), "<h1>Hi</h1><script>window.x=1</script>"), { native: native().act });
    expect(root.querySelector('[role="note"]')!.textContent).toBe("Protected preview: scripts and outside content are off. Open in app shows the full page.");
    const frame = root.querySelector("iframe")!;
    expect(frame.getAttribute("sandbox")).toBe("");
    expect(frame.srcdoc).not.toContain("<script");
  });

  it("a document switches between Rendered, Source and Edit in one place", async () => {
    const { root, seen } = await open(folder(file("plan.md", 10), "# Plan"));
    const views = [...root.querySelectorAll<HTMLButtonElement>(".fl-views button")];
    expect(views.map(item => `${item.textContent} ${item.getAttribute("aria-pressed")}`)).toEqual(["Rendered true", "Source false", "Edit false"]);
    await click(views[1]!);
    expect(root.querySelector('[data-testid="workspace-source-preview"]')!.textContent).toBe("# Plan");
    await click(views[2]!);
    expect(seen.pane.tabs[0]!.mode).toBe("edit");
  });

  it("About this file has the full name, where it is, size, date and that it is the live file; no author", async () => {
    const server = folder(file("drafts/launch-day-plan.md", 3174));
    const { root } = await open(server);
    expect(server.asked.filter(path => path.includes("/root"))).toHaveLength(1); // the list's own
    await click(button(root, "About this file"));
    const rows = [...root.querySelectorAll('[data-testid="workspace-about"] > div')].map(row => [row.querySelector("dt")!.textContent, row.querySelector("dd")!.textContent]);
    expect(rows[0]).toEqual(["File name", "launch-day-plan.md"]);
    expect(rows[1]).toEqual(["Where", "Sable's folder / drafts/home/research"]);
    expect(rows[2]).toEqual(["Size", "3.1 KB"]);
    expect(rows[3]![1]).toMatch(/^(Today|Yesterday) /);
    expect(rows[4]).toEqual(["This copy", "The file Sable is working on. Save a version to keep it as it is now."]);
    expect(rows).toHaveLength(5);
  });
});

it("says when in words: minutes, the time today, yesterday, the weekday, the day", () => {
  const now = new Date(2026, 11, 26, 14, 6).getTime(), at = (...parts: [number, number, number, number, number]) => new Date(...parts).getTime();
  expect(fileWhen(now - 20_000, now)).toBe("Just now");
  expect(fileWhen(now - 120_000, now)).toBe("2 min ago");
  expect(fileWhen(at(2026, 11, 26, 9, 5), now)).toMatch(/^9:05|^09:05/);
  expect(fileWhen(at(2026, 11, 25, 23, 0), now)).toBe("Yesterday");
  expect(changedWhen(at(2026, 11, 25, 23, 0), now)).toBe("changed yesterday");
  expect(fileWhen(at(2026, 11, 21, 9, 0), now)).toBe("Monday");
  expect(fileWhen(at(2026, 11, 11, 9, 0), now)).toMatch(/11/);
});

it("opens a CSV as columns and rows in the document", async () => {
  const { root } = await open(folder(file("items.csv", 20), "Name,Qty\nTea,2\n"));
  expect([...root.querySelectorAll("th, td")].map(cell => cell.textContent)).toEqual(["Name", "Qty", "Tea", "2"]);
});
