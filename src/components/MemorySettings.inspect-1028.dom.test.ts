// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// murage #59: Inspect opens the details at the memory it was pressed on and moves the focus there; Refresh says what it does.
// Only the HTTP boundary (`api`) is a fixture.
import { act, createElement } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

const { api, groups } = vi.hoisted(() => ({ api: vi.fn(), groups: [] as { id: string; threadId: string; name: string }[] }));
vi.mock("@/state/store", () => ({ api, useStore: () => ({ state: { bots: [], groups, appSettingsAnchor: null, config: {} }, dispatch: vi.fn() }) }));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => true }));

import { cleanup, installDOMHarness, mount, settle } from "@/testing/dom-harness";
import { en } from "@/locales";
import { MemorySettings } from "./MemorySettings";

const record = (id: string) => ({ id, version: 1, scopeId: "scope-1", kind: "fact", text: `Fact ${id}`, assertion: "owner-statement", state: "active", ownerPinned: false, validFrom: 1_700_000_000_000, validTo: null });
const status = {
  mode: "active", configuration: { mode: "active", excludedThreadIds: [] }, model: { state: "ready", bundled: true, downloadSizeMB: 1 },
  runtime: { indexing: false, indexNote: null }, records: { candidate: 0, active: 3, archived: 0, superseded: 0, deleted: 0 }, recordsMore: {},
  backlog: { pending: 0, leased: 0, deferred: 0, failed: 0, oldestQueuedAt: null }, deletion: { pending: 0 }, scopes: [{ id: "scope-1", kind: "shared", ownerKey: "", label: "Shared notes" }],
  extractor: "none", capabilities: {},
};
let restore: () => void, seen: Element[] = [], calls: string[] = [];
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

async function open() {
  seen = []; calls = [];
  Element.prototype.scrollIntoView = function () { seen.push(this); };
  api.mockImplementation(async (path: string, init?: { body?: string }) => {
    if (path === "/api/memory/status") return status;
    const body = init?.body ? JSON.parse(init.body) : {};
    calls.push(body.action);
    if (body.action === "inspect") return { record: record(body.id), evidence: [], lineage: [] };
    if (body.action === "humans") return { people: [], bindings: [] };
    if (path === "/api/memory/action") return { records: ["one", "two", "three"].map(record), conflicts: [], review: [] };
    return {};
  });
  const view = mount(createElement(MemorySettings, {}));
  await settle(); await settle(); await settle();
  const door = named(view.container, en["memorySettings.openMemory"]);
  if (door) await press(door);
  return { page: view.container as HTMLElement, reload: async () => { view.rerender(createElement(MemorySettings, { refreshToken: 1 })); await settle(); await settle(); } };
}
const named = (root: ParentNode, label: string) => [...root.querySelectorAll("button")].find(button => button.textContent === label);
const press = async (button: HTMLElement) => { button.focus(); act(() => button.click()); await settle(); await settle(); };
const row = (root: ParentNode, id: string) => root.querySelector<HTMLElement>(`[data-memory-id=${id}]`)!;

it("Inspect opens the details at that memory, in view and with the focus; Close gives the focus back", async () => {
  const { page } = await open();
  for (const id of ["one", "two"]) {
    const inspect = named(row(page, id), en["memorySettings.inspect"])!;
    await press(inspect);
    const details = page.querySelector<HTMLElement>("[data-memory-detail-id]")!;
    expect(details.dataset.memoryDetailId).toBe(id);
    expect(row(page, id).nextElementSibling?.contains(details) || row(page, id).contains(details), "the details open at the memory that was pressed").toBe(true);
    expect(document.activeElement).toBe(details);
    expect(seen.at(-1)).toBe(details);
    await press(named(details, en["memoryReview.closeDetails"])!);
    expect(page.querySelector("[data-memory-detail-id]")).toBeNull();
    expect(document.activeElement).toBe(inspect);
  }
});

it("a list that reloads under open details keeps them with what was typed, and leaves the focus where the owner is", async () => {
  const { page, reload } = await open();
  await press(named(row(page, "one"), en["memorySettings.inspect"])!);
  const details = page.querySelector("[data-memory-detail-id=one]");
  const search = page.querySelector<HTMLInputElement>("form input")!;
  search.focus();
  api.mockImplementation(async (_path: string, init?: { body?: string }) => JSON.parse(init!.body!).action === "humans" ? { people: [], bindings: [] } : { records: [record("three")] });
  await reload();
  expect(row(page, "one")).toBeNull();
  expect(page.querySelector("[data-memory-detail-id=one]"), "the open details stay, not a new copy without the draft").toBe(details);
  expect(document.activeElement).toBe(search);
});

it("Refresh says that it only loads the page again, and so does its answer", async () => {
  const { page } = await open();
  const refresh = named(page, "Reload this list")!;
  expect(refresh).toBeTruthy();
  calls = [];
  await press(refresh);
  expect(page.textContent).toContain("The list is up to date. No memory was changed.");
  expect(calls.filter(action => !["list", "search", "humans"].includes(action))).toEqual([]);
});

it("DAYFIX13a Memory shows the room name instead of a conversation key", async () => {
  const saved = status.scopes;
  const threadId = "thread-sample";
  groups.push({ id: "room", threadId, name: "Reading room" });
  status.scopes = [{ id: "scope-1", kind: "conversation", ownerKey: threadId, label: threadId }];
  try {
    const { page } = await open();
    expect(page.textContent).not.toContain(threadId);
    expect(page.querySelector("option[value='scope-1']")?.textContent).toContain("Reading room");
  } finally { groups.length = 0; status.scopes = saved; }
});
