// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE33 (MAIN-RULING :21293), mounted: the workspace pane beside the chat. The server refuses a read or a save with
// 409 root-changed, "The workspace changed while it was being read. Refresh and try again." (server/workspace-files.ts:98).
// - A document that could not be read: the line names the pane's Refresh, so that Refresh reads the document again.
// - A Markdown save: the editor has no Refresh, so its line says what happened and that Save tries again, and Save does.
// Real WorkspacePaneSurface, real MarkdownEditor and DocumentSession, real workspaceApi; only fetch answers as the server would.
import { act, createElement, useReducer } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { StoreProvider, useStore, type Action } from "@/state/store";
import { createIndexedDbDraftBackend, createMarkdownDraftStore } from "@/lib/markdown-drafts";
import { fakeIndexedDb } from "@/testing/fake-indexed-db";
import type { FileRevision, WorkspaceScopeRef } from "../../shared/workspace-files";
import { cleanup, installDOMHarness, mount, settle } from "@/testing/dom-harness";
import { initialWorkspacePaneState, workspacePaneReducer, workspaceApi, type WorkspacePaneAction, type WorkspaceTabMode } from "@/lib/workspace-pane";
import { setHelpKeyHandler } from "./help/HelpHost";
import { WorkspacePaneSurface } from "./WorkspacePane";

const SERVER = "The workspace changed while it was being read. Refresh and try again.";
const SAVE_LINE = "File not saved: the workspace folder changed while saving. Your changes are still here; save again.";
const scope: WorkspaceScopeRef = { botId: "research", threadId: "task" };
const REV = "rev-1", REV2 = "rev-2";
let clean: () => void;
beforeEach(() => { clean = installDOMHarness(); });
afterEach(() => { clean(); vi.unstubAllGlobals(); });

type Answer = { status: number; body: unknown };
const refused: Answer = { status: 409, body: { code: "root-changed", error: SERVER } };
const readOk = (content: string): Answer => ({ status: 200, body: { scope, relativePath: "notes.md", revision: REV, encoding: "utf-8", bom: false, newline: "lf", bytes: content.length, modifiedAt: 1, content } });
const listOk: Answer = { status: 200, body: { scope, root: { scope, state: "ready", label: "Research" }, directory: "", directoryRevision: "d1", entries: [{ name: "notes.md", relativePath: "notes.md", kind: "file", state: "local", bytes: 5, modifiedAt: 1, revision: REV }] } };

function server(reads: Answer[], writes: Answer[] = []) {
  const calls = { read: 0, write: 0 };
  const fetchImpl = async (input: string) => {
    let answer: Answer;
    if (input.includes("/read")) answer = reads[Math.min(calls.read++, reads.length - 1)];
    else if (input.includes("/write") || input.includes("/save-version")) answer = writes[Math.min(calls.write++, writes.length - 1)];
    else answer = listOk;
    return { ok: answer.status < 300, status: answer.status, statusText: "", json: async () => answer.body };
  };
  return { calls, api: (path: string, init?: RequestInit) => workspaceApi(path, init, fetchImpl) };
}

async function open(mode: WorkspaceTabMode, transport: ReturnType<typeof server>, drafts?: ReturnType<typeof createMarkdownDraftStore>) {
  const actions: WorkspacePaneAction[] = [{ type: "show" }, { type: "open", scope, relativePath: "notes.md", mode }];
  const pane = actions.reduce(workspacePaneReducer, initialWorkspacePaneState);
  const view = mount(createElement(WorkspacePaneSurface, { scope, pane, drafts, dispatch: () => {}, labelForScope: () => "Research bot", api: transport.api, narrow: false, probeMs: 60_000 }));
  // The editor is a lazy chunk: wait for it (or the document) to land.
  for (let i = 0; i < 100 && !view.container.querySelector('[data-testid="markdown-save-error"], textarea, [data-testid="workspace-document-error"]') && !view.container.textContent?.includes("Markdown text"); i++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  }
  for (let i = 0; i < 20; i++) await settle();
  return view.container;
}
const click = async (element: HTMLElement) => { await act(async () => { element.click(); }); for (let i = 0; i < 20; i++) await settle(); };
function button(root: HTMLElement, label: string) {
  const found = [...root.querySelectorAll<HTMLButtonElement>("button")].find(item => item.getAttribute("aria-label") === label || item.textContent?.trim() === label);
  if (!found) throw new Error(`no ${label} button`);
  return found;
}
const docError = (root: HTMLElement) => root.querySelector('[data-testid="workspace-document-error"] b')?.textContent ?? null;

it("Save a copy cannot write after Edit fails to reread the document", async () => {
  const transport = server([readOk("Original"), refused, readOk("")], [refused]);
  function Pane() {
    const [pane, dispatch] = useReducer(workspacePaneReducer, actions.reduce(workspacePaneReducer, initialWorkspacePaneState));
    return createElement(WorkspacePaneSurface, { scope, pane, dispatch, labelForScope: () => "Research bot", api: transport.api, narrow: false });
  }
  const actions: WorkspacePaneAction[] = [{ type: "show" }, { type: "open", scope, relativePath: "notes.md", mode: "preview" }];
  const root = mount(createElement(Pane)).container;
  await settle();
  const openCopy = async () => {
    await click(button(root.querySelector<HTMLElement>('[data-testid="workspace-document"]')!, "More"));
    await click([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent === "Save a copy")!);
  };
  await openCopy();
  const form = () => root.querySelector<HTMLFormElement>('[data-testid="workspace-document"] form');
  expect(form()).toBeTruthy();
  await click(button(root, "Edit"));
  expect(docError(root)).toBe(SERVER);
  if (form()) await click(button(form()!, "Save a copy"));
  expect(transport.calls.write).toBe(0);
  expect(form()).toBeNull();
  await click(button(root, "Rendered"));
  if (!form()) await openCopy();
  await click(button(form()!, "Save a copy"));
  expect(transport.calls.write).toBe(1);
});

it("a document the server refused as changed-while-read is read again by the pane's Refresh the line names", async () => {
  const transport = server([refused, readOk("Hello from the folder")]);
  const root = await open("preview", transport);
  expect(docError(root)).toBe(SERVER);
  await click(button(root, "Refresh"));
  expect(transport.calls.read).toBe(2);
  expect(docError(root)).toBeNull();
  expect(root.textContent).toContain("Hello from the folder");
});

it("opens Help from More while the pane hides the floating tab", async () => {
  const root = await open("preview", server([readOk("Notes")]));
  const show = vi.fn();
  const release = setHelpKeyHandler({ isOpen: () => false, open: show, close: vi.fn() });
  try {
    await click(button(root, "More"));
    const help = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent === "Help");
    expect(help).toBeTruthy();
    await click(help!);
    expect(show).toHaveBeenCalledOnce();
  } finally { release(); }
});

it("Refresh leaves a document that loaded alone (no second read under an open file)", async () => {
  const transport = server([readOk("Loaded once")]);
  const root = await open("preview", transport);
  expect(root.textContent).toContain("Loaded once");
  // The panel's Refresh is under its own dots now that the list reads itself.
  await click(button(root, "More"));
  await click([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent === "Refresh")!);
  expect(transport.calls.read).toBe(1);
});

it("a Markdown save refused as changed-while-read keeps the text and names Save, never Refresh; Save then saves", async () => {
  const transport = server([readOk("Draft one")], [refused, { status: 200, body: { requestId: "x", scope, relativePath: "notes.md", previousRevision: REV, revision: REV2, bytes: 9, savedAt: 2 } }]);
  const root = await open("edit", transport);
  await click(button(root, "Markdown text"));
  const field = root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Markdown text"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Draft two");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(button(root, "Save"));
  expect(transport.calls.write).toBe(1);
  const line = root.querySelector('[data-testid="markdown-save-error"]')?.textContent ?? null;
  expect(line).toBe(SAVE_LINE);
  expect(root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Markdown text"]')!.value).toBe("Draft two");
  await click(button(root, "Save"));
  expect(transport.calls.write).toBe(2);
  expect(root.querySelector('[data-testid="markdown-save-error"]')).toBeNull();
});

it("Save this version refused as changed-while-read names Save, never the pane Refresh that does not retry it", async () => {
  const transport = server([readOk("Kept text")], [refused]);
  const root = await open("preview", transport);
  await click(button(root.querySelector<HTMLElement>('[data-testid="workspace-document"]')!, "More"));
  await click([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.startsWith("Save this version"))!);
  expect(transport.calls.write).toBe(1);
  const shown = [...root.querySelectorAll('[role="alert"]')].map(node => node.textContent);
  expect(shown).toEqual([SAVE_LINE]);
});

it("a removed file with an unsaved draft says the draft is shown, not what Murage last read", async () => {
  const gone: Answer = { status: 200, body: { ...(listOk.body as object), entries: [] } };
  const fetchImpl = async (input: string) => {
    const answer = input.includes("/read") ? readOk("Draft one") : gone;
    return { ok: true, status: answer.status, statusText: "", json: async () => answer.body };
  };
  const actions: WorkspacePaneAction[] = [{ type: "show" }, { type: "open", scope, relativePath: "notes.md", mode: "edit" }];
  const clean = actions.reduce(workspacePaneReducer, initialWorkspacePaneState);
  const dirty = workspacePaneReducer(clean, { type: "setDirty", id: clean.tabs[0]!.id, dirty: true });
  const missingLine = async (pane: typeof clean) => {
    const view = mount(createElement(WorkspacePaneSurface, { scope, pane, dispatch: () => {}, labelForScope: () => "Research bot", api: (path: string, init?: RequestInit) => workspaceApi(path, init, fetchImpl), narrow: false, probeMs: 30 }));
    for (let i = 0; i < 100 && !view.container.querySelector('[data-testid="workspace-document-missing"]'); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    const line = view.container.querySelector('[data-testid="workspace-document-missing"]')?.textContent;
    view.unmount();
    return line;
  };
  expect(await missingLine(clean)).toContain("What you see here is what Murage last read.");
  const draft = await missingLine(dirty);
  expect(draft).toContain("What you see here is your unsaved draft.");
  expect(draft).not.toContain("last read");
});

it("UI-08 delete then close the pane and reload leaves neither draft", async () => {
  const { factory } = fakeIndexedDb();
  vi.stubGlobal("indexedDB", factory);
  vi.stubGlobal("fetch", async () => Response.json({ ok: true }));
  const connect = () => createMarkdownDraftStore(createIndexedDbDraftBackend());
  const identity = { scope, relativePath: "notes.md" };
  const drafts = connect();
  for (const writer of ["first", "second"]) {
    const saved = await connect().preserve(identity, { baseRevision: REV as FileRevision, content: writer, draftRevision: 1, writer }, { writer, stamps: [] });
    expect(saved.ok).toBe(true);
  }
  const transport = server([readOk("On disk")]);
  const root = await open("edit", transport, drafts);
  await click(button(root, "Markdown text"));
  await act(async () => { await drafts.list(); });
  expect(root.querySelector('[data-testid="markdown-held-draft"]')).not.toBeNull();
  const field = root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Markdown text"]')!;
  expect(field.value.trim()).toBe("second");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Edited");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  let dispatch!: (action: Action) => void;
  function Probe() { dispatch = useStore().dispatch; return null; }
  renderToStaticMarkup(createElement(StoreProvider, null, createElement(Probe)));
  dispatch({ type: "deleteTask", ...scope });
  await expect.poll(async () => (await drafts.load(identity))).toEqual({ ok: true, record: null });
  cleanup(); // Closing the pane unmounts its editor and flushes pending text.
  await drafts.list();
  expect(await connect().list()).toEqual({ ok: true, records: [], bytes: 0 });
});
