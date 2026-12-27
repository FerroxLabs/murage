// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE33 (MAIN-RULING :21293), mounted: the workspace pane beside the chat. The server refuses a read or a save with
// 409 root-changed, "The workspace changed while it was being read. Refresh and try again." (server/workspace-files.ts:98).
// - A document that could not be read: the line names the pane's Refresh, so that Refresh reads the document again.
// - A Markdown save: the editor has no Refresh, so its line says what happened and that Save tries again, and Save does.
// Real WorkspacePaneSurface, real MarkdownEditor and DocumentSession, real workspaceApi; only fetch answers as the server would.
import { act, createElement } from "react";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { WorkspaceScopeRef } from "../../shared/workspace-files";
import { installDOMHarness, mount, settle } from "@/testing/dom-harness";
import { initialWorkspacePaneState, workspacePaneReducer, workspaceApi, type WorkspacePaneAction, type WorkspaceTabMode } from "@/lib/workspace-pane";
import { WorkspacePaneSurface } from "./WorkspacePane";

const SERVER = "The workspace changed while it was being read. Refresh and try again.";
const SAVE_LINE = "File not saved: the workspace folder changed while saving. Your changes are still here; save again.";
const scope: WorkspaceScopeRef = { botId: "research", threadId: "task" };
const REV = "rev-1", REV2 = "rev-2";
let clean: () => void;
beforeEach(() => { clean = installDOMHarness(); });
afterEach(() => clean());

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

async function open(mode: WorkspaceTabMode, transport: ReturnType<typeof server>) {
  const actions: WorkspacePaneAction[] = [{ type: "show" }, { type: "open", scope, relativePath: "notes.md", mode }];
  const pane = actions.reduce(workspacePaneReducer, initialWorkspacePaneState);
  const view = mount(createElement(WorkspacePaneSurface, { scope, pane, dispatch: () => {}, labelForScope: () => "Research bot", api: transport.api, narrow: false, probeMs: 60_000 }));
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
const docError = (root: HTMLElement) => root.querySelector('[data-testid="workspace-document-error"]')?.textContent ?? null;

it("a document the server refused as changed-while-read is read again by the pane's Refresh the line names", async () => {
  const transport = server([refused, readOk("Hello from the folder")]);
  const root = await open("preview", transport);
  expect(docError(root)).toBe(SERVER);
  await click(button(root, "Refresh"));
  expect(transport.calls.read).toBe(2);
  expect(docError(root)).toBeNull();
  expect(root.textContent).toContain("Hello from the folder");
});

it("Refresh leaves a document that loaded alone (no second read under an open file)", async () => {
  const transport = server([readOk("Loaded once")]);
  const root = await open("preview", transport);
  expect(root.textContent).toContain("Loaded once");
  await click(button(root, "Refresh"));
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
  await click(button(root, "Save this version"));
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
