// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MEMFILESSMALL-1028 F1 (design memory-files-2 section 8): a file row says what it is, how big and when; a long name keeps its start
// and its ending; a search row still shows its folder; an entry that cannot be read keeps its reason. Real WorkspaceTree; only the
// server's answers are fixtures.
import { act, createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceEntry, WorkspaceScopeRef } from "../../shared/workspace-files";
import { installDOMHarness, mount, settle } from "@/testing/dom-harness";
import { WorkspaceTree } from "./WorkspacePane";

let clean: () => void;
beforeEach(() => { clean = installDOMHarness(); });
afterEach(() => clean());

const scope: WorkspaceScopeRef = { botId: "research", threadId: "task" };
const long = "harbor and pine late delivery reply for the December orders.html";
const at = Date.UTC(2020, 2, 5, 12);
const entries: WorkspaceEntry[] = [
  { name: "drafts", relativePath: "drafts", kind: "directory", state: "local", modifiedAt: at },
  { name: long, relativePath: long, kind: "file", state: "local", bytes: 9830, modifiedAt: at, revision: "r1.abcdefghij" as never },
  { name: "plan.md", relativePath: "plan.md", kind: "file", state: "local", bytes: 1536, modifiedAt: at, revision: "r1.abcdefghij" as never },
  { name: "shortcut", relativePath: "shortcut", kind: "link", state: "unsupported" },
  { name: "bare.txt", relativePath: "bare.txt", kind: "file", state: "local", revision: "r1.abcdefghij" as never },
];
const api = async (path: string) => path.includes("/root") ? { scope, state: "ready", label: "Research" }
  : path.includes("/search") ? { query: "plan", entries: [{ ...entries[2], relativePath: "reports/2026/plan.md" }], incomplete: false, scanned: 4 }
  : { entries, incomplete: false };

async function tree() {
  const view = mount(createElement(WorkspaceTree, { scope, api, refreshToken: 0, onOpen: () => {} }));
  for (let i = 0; i < 10; i++) await settle();
  return view.container;
}
const row = (root: HTMLElement, path: string) => root.querySelector<HTMLElement>(`li[data-workspace-path="${path}"]`)!;
const described = (button: Element) => (button.getAttribute("aria-describedby") ?? "").split(" ").map(id => document.getElementById(id)?.textContent ?? "").join(" ");

it("F1: a file row shows its kind, size and date; a folder row is its name and the arrow, as approved for the Files panel", async () => {
  const root = await tree();
  expect(row(root, long).textContent).toContain("Web page · 9.6 KB · ");
  expect(row(root, long).textContent).toContain("2020");
  expect(row(root, "plan.md").textContent).toContain("Document · 1.5 KB · ");
  expect(row(root, "drafts").textContent).toBe("drafts");
  expect(row(root, "drafts").querySelector("button")!.getAttribute("aria-label")).toBe("Open folder drafts");
});

it("F1: a long name keeps its start and ending, copies as one name, and the button says the full name and the facts", async () => {
  const root = await tree();
  const name = row(root, long).querySelector('[data-testid="workspace-row-name"]')!;
  expect(name.textContent).toBe(long);
  expect(name.querySelector('[data-part="end"]')!.textContent).toMatch(/\.html$/);
  const open = row(root, long).querySelector("button")!;
  expect(open.getAttribute("aria-label")).toBe(`Open ${long}`);
  expect(open.title).toContain(long);
  expect(described(open)).toContain("Web page · 9.6 KB");
});

it("F1: an entry that cannot be read keeps its reason, and a row without size or date draws without them", async () => {
  const root = await tree();
  expect(row(root, "shortcut").textContent).toContain("Link. Murage never follows or opens links.");
  expect(row(root, "shortcut").textContent).not.toMatch(/ KB| B ·/);
  expect(row(root, "bare.txt").textContent).toBe("bare.txtText");
});

it("F1: a search row still shows its folder", async () => {
  const root = await tree();
  const input = root.querySelector<HTMLInputElement>('input[type="search"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "plan");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { root.querySelector("form")!.requestSubmit(); });
  for (let i = 0; i < 10; i++) await settle();
  const found = row(root, "reports/2026/plan.md");
  expect(found.textContent).toContain("reports/2026/");
  expect(found.textContent).toContain("plan.md");
  expect(found.textContent).toContain("Document · 1.5 KB");
});

// Who is shown the rows (design section 4). The real pane, its real gate and the real surface answer: only the store and the server's
// answers are fixtures.
const asked = vi.hoisted(() => [] as string[]);
vi.mock("@/state/store", () => ({
  useStore: () => ({ state: { bots: [{ id: "research", name: "Research", threadId: "task", tasks: [] }], groups: [], config: {}, workspacePane: { open: true, section: "files", tabs: [], activeTabId: null, compact: false, width: 440, filesRequest: null, closeRequest: null } }, dispatch: () => {} }),
}));
vi.mock("@/lib/use-ensure-task", () => ({ useEnsureTask: () => {} }));

it.each([["the computer", "desktop", true], ["a Cloud owner's paired phone", "desktop", false], ["a chat-only Cloud browser", "remote", false], ["a guest", "remote", false]])("F1: %s gets the file rows it got before", async (_caller, surface, computer) => {
  vi.resetModules();
  asked.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = String(input);
    if (path.startsWith("/api/config")) return Response.json({ surface, computer });
    if (path.startsWith("/api/workspace-files")) asked.push(path);
    return Response.json(await api(path));
  }));
  const { WorkspacePane } = await import("./WorkspacePane");
  const view = mount(createElement(WorkspacePane, { bot: { id: "research", threadId: "task" } as never }));
  for (let i = 0; i < 40; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  const rows = view.container.querySelectorAll("li[data-workspace-path]").length;
  if (surface === "desktop") expect(rows).toBe(entries.length);
  else expect([view.container.innerHTML, asked]).toEqual(["", []]);
  view.unmount();
  vi.unstubAllGlobals();
});
