// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FILESUI-1029 F11 (design memory-files-2 section 3.4), mounted: Download for a kind Murage cannot show.
import { act, createElement, useReducer } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installDOMHarness, mount, settle } from "@/testing/dom-harness";
import { initialWorkspacePaneState, workspacePaneReducer, type WorkspacePaneAction } from "@/lib/workspace-pane";
import { WorkspacePaneSurface } from "../WorkspacePane";

const saved = vi.hoisted(() => [] as Array<[Blob, string]>);
vi.mock("@/lib/save-file", async original => ({ ...(await original<typeof import("@/lib/save-file")>()), saveBlob: async (blob: Blob, name: string) => { saved.push([blob, name]); } }));
let clean: () => void, answer: () => Response, asked: string[];
const scope = { botId: "sable", threadId: "task" };
beforeEach(() => {
  clean = installDOMHarness(); saved.length = 0; asked = [];
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", async (url: string) => { if (!String(url).includes("/workspace-files/download")) return new Response("{}", { status: 404 }); asked.push(String(url)); return answer(); });
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1500);
});
afterEach(() => { clean(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const file = (name: string) => ({ name, relativePath: `in/${name}`, kind: "file", state: "local", bytes: 5, modifiedAt: 1, revision: "r1.abcdefghij5" });
const api = async (path: string) => path.includes("/root") ? { scope, state: "ready", label: "Sable", managed: true } : path.startsWith("/api/artifacts") ? { items: [], total: 0 } : { entries: [file("photos.zip")], incomplete: false };
const wait = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); }); for (let i = 0; i < 10; i++) await settle(); };
async function press() {
  const start = [{ type: "show" }, { type: "open", scope, relativePath: "in/photos.zip", id: "z" }].reduce((state, action) => workspacePaneReducer(state, action as WorkspacePaneAction), initialWorkspacePaneState);
  function Fixture() { const [pane, dispatch] = useReducer(workspacePaneReducer, start); return createElement(WorkspacePaneSurface, { scope, pane, dispatch, labelForScope: () => "Sable", api, probeMs: 60_000 }); }
  const view = mount(createElement(Fixture)).container; await wait();
  const button = [...view.querySelectorAll<HTMLButtonElement>('[data-testid="workspace-document"] button')].find(item => item.textContent === "Download")!;
  await act(async () => { button.click(); }); await wait();
  return view;
}

it("saves the file's own bytes under its own name", async () => {
  answer = () => new Response(new Uint8Array([80, 75, 0, 255]));
  await press();
  expect(new URL(asked[0]!, "http://fixture").searchParams.get("path")).toBe("in/photos.zip");
  expect(saved).toHaveLength(1);
  expect([saved[0]![1], saved[0]![0].size]).toEqual(["photos.zip", 4]);
});
it("says why when it could not, and saves nothing", async () => {
  answer = () => new Response(JSON.stringify({ error: "This file changed while it was being read. Try again." }), { status: 409 });
  expect((await press()).querySelector('[data-testid="workspace-document"] [role="alert"]')!.textContent).toContain("This file changed while it was being read.");
  answer = () => { throw new TypeError("offline"); };
  expect((await press()).querySelector('[data-testid="workspace-document"] [role="alert"]')!.textContent).toBe("The file couldn’t be downloaded. Try again.");
  expect(saved).toHaveLength(0);
});

it("the file row downloads directly and offers its native actions under More", async () => {
  answer = () => new Response(new Uint8Array([5, 6, 7]));
  const nativeAction = vi.fn(async () => {});
  const pane = workspacePaneReducer(initialWorkspacePaneState, { type: "show" });
  const view = mount(createElement(WorkspacePaneSurface, { scope, pane, dispatch: () => {}, labelForScope: () => "Sable", api, nativeAction })).container;
  await wait();
  const button = (label: string) => view.querySelector<HTMLButtonElement>(`[aria-label="${label}: photos.zip"]`);
  expect(button("Download")).toBeTruthy();
  await act(async () => { button("Download")!.click(); }); await wait();
  expect(saved.map(([blob, name]) => [blob.size, name])).toEqual([[3, "photos.zip"]]);
  expect(button("More")).toBeTruthy();
  await act(async () => { button("More")!.click(); });
  const open = document.querySelector<HTMLElement>('[role="menuitem"][data-menu-key="open"]');
  expect(open?.textContent).toBe("Open in app");
  await act(async () => { open!.click(); });
  expect(nativeAction).toHaveBeenCalledWith(scope, file("photos.zip"), "open");
});

it("a cut Markdown reply offers neither blank Source nor an empty download", async () => {
  const { workspaceApi } = await import("@/lib/workspace-pane");
  const pane = workspacePaneReducer(initialWorkspacePaneState, { type: "open", scope, relativePath: "in/notes.md", id: "m" });
  const view = mount(createElement(WorkspacePaneSurface, { scope, pane, dispatch: () => {}, labelForScope: () => "Sable",
    api: path => path.includes("/read") ? workspaceApi(path, {}, async () => new Response('{"content":"half')) : api(path) })).container;
  await wait();
  const doc = view.querySelector('[data-testid="workspace-document"]')!;
  expect(doc.querySelector('[role="alert"]')?.textContent).toContain("could not be read");
  expect(doc.querySelector('[data-testid="workspace-source-preview"], [data-testid="workspace-markdown-preview"]')).toBeNull();
  expect([...doc.querySelectorAll("button")].map(b => b.textContent)).not.toContain("Download");
  expect(saved).toHaveLength(0);
});

it("a short blob is never saved", async () => {
  answer = () => new Response("short", { headers: { "content-length": "12" } });
  const view = await press();
  expect(saved).toHaveLength(0);
  expect(view.querySelector('[data-testid="workspace-document"] [role="alert"]')?.textContent).toContain("couldn’t be downloaded");
});
