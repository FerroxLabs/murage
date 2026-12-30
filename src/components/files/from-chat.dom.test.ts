// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FILESUI-1029 F6 (design memory-files-2 section 3.4), mounted: "From this chat" above the folder. Real panel; server is a fixture.
import { act, createElement, useReducer } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installDOMHarness, mount, settle } from "@/testing/dom-harness";
import { initialWorkspacePaneState, workspacePaneReducer } from "@/lib/workspace-pane";
import type { WorkspaceScopeRef } from "../../../shared/workspace-files";
import { WorkspacePaneSurface } from "../WorkspacePane";

const at = Date.now() - 60_000;
let clean: () => void, items: object[], asked: string[], fail: boolean, hold: Promise<void> | undefined, change: (scope: WorkspaceScopeRef) => void;
const sable = { botId: "sable", threadId: "task" }, moss = { botId: "moss", threadId: "m" };
const file = (relativePath: string) => ({ name: relativePath.split("/").pop()!, relativePath, kind: "file", state: "local", bytes: 5, modifiedAt: at, revision: "r1.abcdefghij5" });
const made = (relativePath: string, more: object = {}) => ({ id: relativePath, name: relativePath.split("/").pop(), filename: relativePath.split("/").pop(), relativePath, createdAt: at, runId: "run", sourceState: "current", ...more });
beforeEach(() => {
  clean = installDOMHarness(); localStorage.removeItem("murage-files-opened"); localStorage.removeItem("murage-files-above"); asked = []; fail = false; hold = undefined;
  items = [made("drafts/reply-2026.html", { name: "Late delivery reply" }), made("plan.md"), made("lost.md")];
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1500);
});
afterEach(() => { clean(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const api = async (path: string) => {
  asked.push(path);
  if (path.startsWith("/api/artifacts")) { if (fail) throw new Error("no answer"); if (path.includes("botId=moss")) await hold; return { items: path.includes("botId=sable") ? items : [], total: items.length }; }
  if (path.includes("/root")) return { scope: sable, state: "ready", label: "Sable", managed: true, displayPath: "/home/sable" };
  if (path.includes("/read")) return { scope: sable, relativePath: "x", revision: "r1.abcdefghij5", encoding: "utf-8", bom: false, newline: "lf", bytes: 5, modifiedAt: 1, content: "Hello" };
  return { entries: path.includes("drafts") ? [file("drafts/reply-2026.html")] : [{ name: "drafts", relativePath: "drafts", kind: "directory", state: "local" }, file("plan.md"), file("notes.md")], incomplete: false };
};
const wait = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); }); for (let i = 0; i < 10; i++) await settle(); };
async function show() {
  const start = workspacePaneReducer(initialWorkspacePaneState, { type: "show" });
  function Fixture() {
    const [pane, dispatch] = useReducer(workspacePaneReducer, start), [scope, setScope] = useReducer((_: WorkspaceScopeRef, next: WorkspaceScopeRef) => next, sable);
    change = setScope;
    return createElement(WorkspacePaneSurface, { scope, pane, dispatch, labelForScope: () => "Sable", api, probeMs: 60_000 });
  }
  const view = mount(createElement(Fixture)); await wait(); return view.container;
}
const group = (at: ParentNode) => at.querySelector<HTMLElement>('[data-testid="workspace-from-chat"]');
const rows = (at: ParentNode | null) => [...(at?.querySelectorAll('[data-testid="workspace-row-name"]') ?? [])].map(row => row.textContent);
const click = async (element: Element | null | undefined) => { await act(async () => { (element as HTMLElement).click(); }); await wait(); };

describe("From this chat", () => {
  it("lists what the bot made and is still there, by its readable name over the exact one, and not a second time below", async () => {
    const view = await show();
    expect(rows(group(view))).toEqual(["reply-2026.html", "plan.md"]);
    expect(group(view)!.querySelector(".fl-name")!.textContent).toBe("Late delivery reply");
    expect(rows(view).filter(name => name === "plan.md")).toHaveLength(1);
    expect(rows(view)).toContain("notes.md");
    expect(rows(view)).not.toContain("lost.md");
    expect(asked.find(path => path.startsWith("/api/artifacts"))).toContain("threadId=task");
  });
  it("a file nobody opened says New, and no longer once it was opened", async () => {
    const view = await show(), marks = () => [...group(view)!.querySelectorAll(".fl-mark")].map(mark => mark.textContent);
    expect(marks()).toEqual(["New", "New"]);
    await click(group(view)!.querySelector('button[aria-label="Open plan.md"]'));
    await click(view.querySelector('[data-testid="workspace-pane-list"]'));
    expect(marks()).toEqual(["New"]);
  });
  it("an opened file says its readable name with the exact file name under it", async () => {
    const view = await show();
    await click(group(view)!.querySelector("button"));
    const head = view.querySelector('[data-testid="workspace-document"] h3')!;
    expect(head.textContent).toBe("Late delivery reply");
    expect(head.parentElement!.textContent).toContain("reply-2026.html");
  });
  it("another chat never shows this one's rows", async () => {
    const view = await show();
    expect(group(view)).not.toBeNull();
    // The other chat's answer is still on its way: its panel is empty of this one's files, not waiting to be.
    hold = new Promise<void>(() => {});
    await act(async () => { change(moss); }); await wait();
    expect(asked.some(path => path.startsWith("/api/artifacts") && path.includes("botId=moss"))).toBe(true);
    expect(group(view)).toBeNull();
  });
  it("nothing made here, or no answer: only the folder, complete", async () => {
    items = [];
    const none = await show();
    expect(group(none)).toBeNull();
    expect(rows(none)).toContain("plan.md");
    fail = true;
    const down = await show();
    expect(group(down)).toBeNull();
    expect(rows(down)).toContain("plan.md");
  });
});

it("the opening fit includes the chat rows even when their answer arrives last", async () => {
  let finish!: () => void;
  const waiting = new Promise<void>(resolve => { finish = resolve; });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    if (this.dataset.testid === "workspace-add") return this.dataset.form === "tall" ? 176 : 76;
    return group(this) ? 550 : 300;
  });
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.closest(".fl-list")?.querySelector('[data-form="tall"]') ? 500 : 600;
  });
  const pane = workspacePaneReducer(initialWorkspacePaneState, { type: "show" });
  const view = mount(createElement(WorkspacePaneSurface, { scope: sable, pane, dispatch: () => {}, labelForScope: () => "Sable", canAdd: true,
    api: async path => { if (path.startsWith("/api/artifacts")) await waiting; return api(path); } })).container;
  await wait();
  const form = () => view.querySelector<HTMLElement>('[data-testid="workspace-add"]')?.dataset.form;
  expect(form()).toBe("tall");
  await act(async () => { finish(); }); await wait();
  expect(rows(group(view))).toHaveLength(2);
  expect(form()).toBe("low");
});

it("shows a sent file once in its chat and clears it on a switch", async () => {
  items = [];
  const pane = workspacePaneReducer(initialWorkspacePaneState, { type: "show" });
  const onSource = vi.fn();
  const panel = (scope: WorkspaceScopeRef) => createElement(WorkspacePaneSurface, {
    onSource,
    scope, pane, dispatch: () => {}, labelForScope: () => "Files",
    api: async path => path.includes("/root") ? { scope, state: "ready", label: "Files",
      sentFiles: scope === sable ? [{ name: "figures.zip", messageId: "sent" }] : [] } : api(path),
  });
  const view = mount(panel(sable));
  await wait();
  const before = rows(view.container).filter(name => name === "figures.zip");
  await act(async () => group(view.container)?.querySelector("button")?.click());
  view.rerender(panel(moss));
  await wait();
  expect([before, onSource.mock.calls, view.container.textContent?.includes("figures.zip")]).toEqual([["figures.zip"], [[sable, "sent"]], false]);
});

it("shows the newest five sent files then more without losing their source", async () => {
  items = [];
  const sentFiles = Array.from({ length: 7 }, (_, i) => ({ name: `note-${7 - i}.txt`, messageId: String(7 - i) }));
  const onSource = vi.fn();
  const view = mount(createElement(WorkspacePaneSurface, {
    scope: sable, pane: workspacePaneReducer(initialWorkspacePaneState, { type: "show" }),
    dispatch: () => {}, labelForScope: () => "Files", onSource,
    api: async path => path.includes("/root") ? { scope: sable, state: "ready", label: "Files", ...(!path.includes("sentLimit=") ? { sentFiles: sentFiles.slice(0, 5), moreSent: true } : { sentFiles }) } : api(path),
  }));
  await wait();
  const names = sentFiles.map(file => file.name);
  expect(rows(group(view.container))).toEqual(names.slice(0, 5));
  const more = () => [...view.container.querySelectorAll("button")].find(button => button.textContent === "Show more files");
  expect(more()).toBeDefined();
  await click(more());
  expect(rows(group(view.container))).toEqual(names);
  expect(more()).toBeUndefined();
  await click(group(view.container)?.querySelector("li:last-child button"));
  expect(onSource).toHaveBeenCalledWith(sable, "1");
});
