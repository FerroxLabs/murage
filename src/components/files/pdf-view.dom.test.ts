// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FILESUI-1029 F10, an opened PDF in the pane with a stand-in reader: what is said when it cannot be shown, and when it is read again.
import { act, createElement, useReducer } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installDOMHarness, mount, settle } from "@/testing/dom-harness";
import { initialWorkspacePaneState, workspacePaneReducer, type WorkspacePaneAction } from "@/lib/workspace-pane";
import type { PdfFile } from "@/lib/pdf-document";
import { WorkspacePaneSurface } from "../WorkspacePane";

const reader = vi.hoisted(() => ({ open: async (_data: Uint8Array): Promise<unknown> => { throw new Error("broken"); }, TookTooLong: class extends Error {} }));
vi.mock("@/lib/pdf-document", () => ({ TookTooLong: reader.TookTooLong, within: <T>(work: Promise<T>) => work, openPdf: (data: Uint8Array) => reader.open(data) }));
await import("./PdfView");
let clean: () => void, reads: number, closed: number, size: number;
const scope = { botId: "sable", threadId: "task" };
beforeEach(() => {
  clean = installDOMHarness(); reads = 0; closed = 0; size = 5;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", async (url: string) => { if (!String(url).includes("/workspace-files/download")) return new Response("{}", { status: 404 }); reads++; return new Response(new Uint8Array(5), { headers: { "content-length": String(size) } }); });
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1500);
});
afterEach(() => { clean(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const api = async (path: string) => path.includes("/root") ? { scope, state: "ready", label: "Sable", managed: true } : path.startsWith("/api/artifacts") ? { items: [], total: 0 }
  : { entries: [{ name: "invoice.pdf", relativePath: "in/invoice.pdf", kind: "file", state: "local", bytes: 5, modifiedAt: 1, revision: "r1.abcdefghij5" }], incomplete: false };
const wait = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); }); for (let i = 0; i < 10; i++) await settle(); };
const pdf = (draw: () => Promise<unknown>): PdfFile => ({ pages: 2, page: async () => ({ width: 600, height: 800, draw: draw as never }), close: () => { closed++; } });
const drawing = async () => ({ canvas: document.createElement("canvas"), text: document.createElement("div"), links: [] });
async function open() {
  const start = [{ type: "show" }, { type: "open", scope, relativePath: "in/invoice.pdf", id: "z" }].reduce((state, action) => workspacePaneReducer(state, action as WorkspacePaneAction), initialWorkspacePaneState);
  function Fixture() { const [pane, dispatch] = useReducer(workspacePaneReducer, start); return createElement(WorkspacePaneSurface, { scope, pane, dispatch, labelForScope: () => "Sable", api, probeMs: 60_000, nativeAction: async () => {} }); }
  const view = mount(createElement(Fixture)).container; await wait();
  return { view, shown: () => view.querySelector(".fl-view")! };
}
const buttons = (view: ParentNode) => [...view.querySelectorAll("button")].map(button => button.textContent);

it("shows its pages, and Refresh reads the file again", async () => {
  reader.open = async () => pdf(drawing);
  const { view, shown } = await open();
  expect([...shown().querySelectorAll('[role="group"]')].map(page => [page.getAttribute("aria-label"), page.querySelectorAll("canvas").length])).toEqual([["Page 1 of 2", 1], ["Page 2 of 2", 1]]);
  expect(reads).toBe(1);
  await act(async () => { view.querySelector<HTMLButtonElement>('header [aria-label="More"]')!.click(); }); await settle();
  await act(async () => { document.querySelector<HTMLButtonElement>('[role="menuitem"][data-menu-key="refresh"]')!.click(); }); await wait();
  expect([reads, closed]).toEqual([2, 1]);
});
it("a file the reader refuses says so in one sentence and leaves the ways out", async () => {
  reader.open = async () => { throw new Error("broken"); };
  const { shown } = await open();
  expect(shown().querySelector("b")!.textContent).toBe("Murage can't show this PDF here");
  expect(buttons(shown())).toContain("Open in app");
});
it("a file that turned out larger than the limit is not read", async () => {
  size = 200 * 1024 * 1024; reader.open = async () => { throw new Error("must not be asked"); };
  const { shown } = await open();
  expect(shown().textContent).toContain("This file is larger than the preview limit.");
  expect(buttons(shown())).toContain("Open in app");
});
it("one page that cannot be drawn says so on that page; one that never finishes ends the preview", async () => {
  let page = 0;
  reader.open = async () => pdf(() => (page++ ? drawing() : Promise.reject(new Error("bad page"))));
  const some = await open();
  expect([...some.shown().querySelectorAll('[role="group"]')].map(item => item.querySelector('[role="alert"]')?.textContent)).toEqual(["Murage can't show this page", undefined]);
  reader.open = async () => pdf(() => Promise.reject(new reader.TookTooLong()));
  const none = await open();
  expect(none.shown().querySelector("b")!.textContent).toBe("Murage can't show this PDF here");
  expect(closed).toBeGreaterThan(0);
});

it("a later page that never arrives ends the preview too", async () => {
  const file = pdf(drawing);
  reader.open = async () => ({ ...file, page: (number: number) => number === 1 ? file.page(number) : Promise.reject(new Error("deadline missing")) });
  const deadline = await import("@/lib/pdf-document");
  const limit = vi.spyOn(deadline, "within").mockImplementation(async work => {
    try { return await work; } catch { throw new reader.TookTooLong(); }
  });
  const { shown } = await open();
  expect(shown().textContent).toContain("Murage can't show this PDF here");
  expect(limit).toHaveBeenCalled();
});
