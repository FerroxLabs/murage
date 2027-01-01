// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// D5 (1.0.25, MAIN ruling): a folder is trusted once per install and Settings lists it with a revoke. The shipped Computer & browser
// page, driven as an owner drives it: the list comes from GET /api/folder-trust?saved=1, Forget sends DELETE key= and the list is read again.
import "@/lib/settings-copy";
import { createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { initialState } from "@/state/store";
import { resetSettingsModeForTest, setSettingsMode } from "@/lib/settings-mode";
import ComputerPage from "./settings/pages/ComputerPage";
import { SavedFolderTrust } from "./SavedFolderTrust";

const row = (key: string, over: object = {}) => ({ key, folder: key, decision: "trust", consent: 2, source: "card", decidedAt: 1, onPath: false, ...over });
const fixture = vi.hoisted(() => ({
  records: [] as Array<Record<string, unknown>>,
  calls: [] as Array<{ path: string; method: string }>,
  failList: false,
}));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: { ...initialState, bots: [] }, dispatch: vi.fn() }),
  useStoreSelector: <T,>(select: (state: typeof initialState) => T) => select({ ...initialState, bots: [] }),
  api: vi.fn(async (path: string, init?: { method?: string }) => {
    const method = init?.method ?? "GET";
    fixture.calls.push({ path, method });
    if (path.startsWith("/api/folder-trust?saved=1")) {
      if (fixture.failList) throw new Error("down");
      return { records: fixture.records, recordsNext: null, recordsTotal: fixture.records.length, recordsRevision: `r${fixture.records.length}` };
    }
    if (path.startsWith("/api/folder-trust?key=") && method === "DELETE") {
      const key = decodeURIComponent(path.slice("/api/folder-trust?key=".length));
      fixture.records = fixture.records.filter((record) => record.key !== key);
      return { ok: true };
    }
    throw new Error("No network in the saved folder trust fixture");
  }),
}));
vi.mock("@/lib/use-surface", () => ({ useSurfaceState: () => ({ desktop: true, confirmed: true }), useDesktopSurface: () => true }));

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => { resetSettingsModeForTest(); setSettingsMode("advanced"); fixture.records = []; fixture.calls = []; fixture.failList = false; });
afterEach(() => { cleanup(); vi.clearAllMocks(); localStorage.clear(); resetSettingsModeForTest(); });

const rows = () => [...document.querySelectorAll<HTMLElement>('[data-testid="saved-folder-trust"] [data-testid="folder-trust-record"]')].map((el) => el.dataset.folderTrustKey);
const forgetButton = (key: string) => document.querySelector<HTMLButtonElement>(`[data-testid="saved-folder-trust"] [data-folder-trust-key="${key}"] [data-testid="folder-trust-record-forget"]`);

describe("D5 Settings lists every folder answer with a Forget", () => {
  it("the Computer & browser page carries the list: one row per stored answer, newest read from the server", async () => {
    fixture.records = [row("/work/one"), row("/work/two", { decision: "reject", consent: undefined })];
    mount(h(ComputerPage, { page: "computer", mode: "advanced", desktop: true, cloud: false, anchor: null }));
    await vi.waitFor(() => expect(rows()).toEqual(["/work/one", "/work/two"]), { timeout: 3000 });
    expect(document.querySelector('[data-testid="saved-folder-trust"] [data-testid="folder-trust-records"] .font-medium')?.textContent).toBe("Folders you decided on");
    expect(fixture.calls.filter((call) => call.path === "/api/folder-trust?saved=1")).toHaveLength(1);
  });

  it("Forget sends DELETE key= for exactly that row, reads the list again, and the row is gone", async () => {
    fixture.records = [row("/work/one"), row("/work/two")];
    mount(h(SavedFolderTrust, { phone: false }));
    await vi.waitFor(() => expect(rows()).toEqual(["/work/one", "/work/two"]), { timeout: 3000 });
    forgetButton("/work/one")!.click();
    await vi.waitFor(() => expect(rows()).toEqual(["/work/two"]), { timeout: 3000 });
    expect(fixture.calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual([`/api/folder-trust?key=${encodeURIComponent("/work/one")}`]);
    expect(fixture.calls.filter((call) => call.path === "/api/folder-trust?saved=1")).toHaveLength(2);
  });

  it("with no answers it draws nothing, and a list that cannot be read draws nothing either, never a made-up row", async () => {
    mount(h(SavedFolderTrust, { phone: false }));
    await vi.waitFor(() => expect(fixture.calls.filter((call) => call.path === "/api/folder-trust?saved=1")).toHaveLength(1), { timeout: 3000 });
    await settle();
    expect(document.querySelector('[data-testid="saved-folder-trust"]')).toBeNull();
    cleanup();
    fixture.failList = true; fixture.records = [row("/work/one")];
    mount(h(SavedFolderTrust, { phone: false }));
    await vi.waitFor(() => expect(fixture.calls.filter((call) => call.path === "/api/folder-trust?saved=1")).toHaveLength(2), { timeout: 3000 });
    await settle();
    expect(document.querySelector('[data-testid="saved-folder-trust"]')).toBeNull();
  });

  it("a phone shows nothing and asks for nothing: folder decisions are made on the computer", async () => {
    fixture.records = [row("/work/one")];
    mount(h(SavedFolderTrust, { phone: true }));
    await settle();
    expect(document.querySelector('[data-testid="saved-folder-trust"]')).toBeNull();
    expect(fixture.calls).toEqual([]);
  });
});
