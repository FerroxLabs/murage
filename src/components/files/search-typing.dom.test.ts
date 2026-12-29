// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FILESUI-1029 F2 (design memory-files-2 section 3, picture f-search), mounted: the search box searches while you type.
import { act, createElement, useReducer } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installDOMHarness, mount, settle } from "@/testing/dom-harness";
import { initialWorkspacePaneState, workspacePaneReducer, type WorkspacePaneState } from "@/lib/workspace-pane";
import { WorkspacePaneSurface } from "../WorkspacePane";

let clean: () => void, asked: URLSearchParams[], held: Map<string, () => void>, state: WorkspacePaneState;
const scope = { botId: "sable", threadId: "task" };
const row = (relativePath: string, more: object = {}) => ({ name: relativePath.split("/").pop()!, relativePath, kind: "file", state: "local", bytes: 5, modifiedAt: 1, ...more });
beforeEach(() => {
  clean = installDOMHarness(); asked = []; held = new Map();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1500);
});
afterEach(() => { clean(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const api = async (path: string) => {
  const query = new URLSearchParams(path.split("?")[1]);
  if (path.startsWith("/api/artifacts")) return { items: [], total: 0 };
  if (path.includes("/root")) return { scope, state: "ready", label: "Sable", managed: true, displayPath: "/home/sable" };
  if (path.includes("/search")) {
    asked.push(query); const word = query.get("query")!;
    if (word === "slow") await new Promise<void>(resolve => held.set(word, resolve));
    // Without a revision, as the server answers this search.
    return { query: word, entries: word === "none" ? [] : [row(`drafts/${word}.md`), row("link.md", { kind: "link", state: "unsupported" })], incomplete: false, scanned: 9 };
  }
  if (path.includes("/read")) return { scope, relativePath: "x", revision: "r1.abcdefghij5", encoding: "utf-8", bom: false, newline: "lf", bytes: 5, modifiedAt: 1, content: "Hello" };
  return { entries: [row("plan.md", { revision: "r1.abcdefghij5" })], incomplete: false };
};
const wait = async (ms = 30) => { await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); }); for (let i = 0; i < 10; i++) await settle(); };
async function show(request = api) {
  function Fixture() {
    const [pane, dispatch] = useReducer(workspacePaneReducer, workspacePaneReducer(initialWorkspacePaneState, { type: "show" }));
    state = pane;
    return createElement(WorkspacePaneSurface, { scope, pane, dispatch, labelForScope: () => "Sable", api: request, probeMs: 60_000 });
  }
  const view = mount(createElement(Fixture)).container; await wait(); return view;
}
const box = (view: ParentNode) => view.querySelector<HTMLInputElement>('input[type="search"]')!;
const type = async (view: ParentNode, words: string) => { await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box(view), words); box(view).dispatchEvent(new Event("input", { bubbles: true })); }); };
const names = (view: ParentNode) => [...view.querySelectorAll('[data-testid="workspace-row-name"]')].map(item => item.textContent);

it("one search when the typing pauses, not one for every key, and without reading the files", async () => {
  const view = await show();
  for (const words of ["r", "re", "rep", "report"]) { await type(view, words); await act(async () => { await new Promise(resolve => setTimeout(resolve, 15)); }); }
  expect(asked).toHaveLength(0);
  await wait(350);
  expect(asked.map(query => [query.get("query"), query.get("revisions")])).toEqual([["report", "0"]]);
  expect(names(view)).toEqual(["report.md", "link.md"]);
  expect(view.querySelector('[data-testid="workspace-search-count"]')!.textContent).toBe("2 matches");
  expect(view.querySelector("h4")!.textContent).toBe("2 names match “report”");
});
it("Enter searches at once, once", async () => {
  const view = await show();
  await type(view, "report");
  await act(async () => { box(view).form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(asked).toHaveLength(1);
  await wait(350);
  expect(asked).toHaveLength(1);
});
it("a late answer to an earlier word never replaces the later one's", async () => {
  const view = await show();
  await type(view, "slow"); await wait(350);
  await type(view, "report"); await wait(350);
  expect(names(view)).toContain("report.md");
  await act(async () => { held.get("slow")!(); }); await wait();
  expect(names(view)).toContain("report.md");
  expect(names(view)).not.toContain("slow.md");
});
it("an emptied box is the folder again at once, and a pause that was running starts no search", async () => {
  const view = await show();
  await type(view, "report"); await wait(350);
  await type(view, "rep"); await type(view, "");
  await wait(350);
  expect(names(view)).toEqual(["plan.md"]);
  expect(asked).toHaveLength(1);
});
it("a match opens although it came without a revision; what cannot be opened still says so", async () => {
  const view = await show();
  await type(view, "report"); await wait(350);
  expect(view.querySelector('[data-workspace-path="link.md"] button')).toBeNull();
  await act(async () => { view.querySelector<HTMLElement>('button[aria-label="Open report.md"]')!.click(); }); await wait();
  expect(state.tabs.map(tab => tab.relativePath)).toEqual(["drafts/report.md"]);
});

it("Back to folders clears the search and returns to the folder searched", async () => {
  const view = await show(async path => {
    if (!path.includes("/list")) return api(path);
    const inside = new URLSearchParams(path.split("?")[1]).get("directory") === "drafts";
    return { entries: [inside ? row("drafts/plan.md") : row("drafts", { kind: "directory" })], incomplete: false };
  });
  const click = async (selector: string) => {
    await act(async () => view.querySelector<HTMLButtonElement>(selector)!.click());
    await wait();
  };
  await click('[data-workspace-path="drafts"] button.fl-hit');
  expect(names(view)).toEqual(["plan.md"]);
  await type(view, "report"); await wait(350);
  expect(names(view)).toContain("report.md");
  await click('button[aria-label="Back to folders"]');
  expect(box(view).value).toBe("");
  expect(names(view)).toEqual(["plan.md"]);
});
