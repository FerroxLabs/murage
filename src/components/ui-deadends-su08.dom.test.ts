// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// SU08 (SWEEP-1210 uideadend): the real Files page lists a saved file; its card offers Delete, which after the owner confirms sends
// DELETE /api/artifacts/<id> and reads the list again. Only the store's HTTP answers are fixtures.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";

const fixture = vi.hoisted(() => ({ calls: [] as Array<{ path: string; method: string }>, deleted: false, id: "0f0e0d0c-0b0a-4908-8706-050403020100" }));
const ID = fixture.id;
vi.mock("@/state/store", async (original) => {
  const real = await original<typeof import("@/state/store")>();
  const artifact = { id: fixture.id, name: "wrong file", filename: "wrong file.txt", kind: "text", mime: "text/plain", bytes: 5, sha256: "a".repeat(64), createdAt: 1, botId: "bot", botName: "Ada", threadId: "thread", runId: "run", relativePath: "wrong.txt", sourceState: "current", savedState: "available", sourceConversationAvailable: true };
  return {
    ...real,
    api: vi.fn(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET"; fixture.calls.push({ path: path.split("?")[0], method });
      if (method === "DELETE") { fixture.deleted = true; return { deleted: true }; }
      if (path.startsWith("/api/artifacts?") || path === "/api/artifacts") return { items: fixture.deleted ? [] : [artifact], total: fixture.deleted ? 0 : 1, page: 0, pageSize: 25 };
      return {};
    }),
    useStore: () => ({ state: { ...real.initialState, bots: [] }, dispatch: vi.fn() }),
    useStoreSelector: (select: (state: unknown) => unknown) => select({ ...real.initialState, bots: [] }),
  };
});
import { Files } from "./Files";

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => { cleanup(); await settle(); vi.unstubAllGlobals(); });

it("SU08: a saved file's card in Files has Delete; confirming sends DELETE for that file and the list is read again", async () => {
  vi.stubGlobal("confirm", vi.fn(() => true));
  mount(h(Files, { bots: [] })); await settle(); await settle();
  expect(document.querySelector(`[data-artifact-id="${ID}"]`), "the saved file is listed").not.toBeNull();
  const del = [...document.querySelectorAll(`[data-artifact-id="${ID}"] button`)].find((node) => node.textContent === "Delete") as HTMLButtonElement | undefined;
  expect(del, "a Delete on the saved file's card").toBeDefined();
  const listsBefore = fixture.calls.filter((call) => call.path === "/api/artifacts" && call.method === "GET").length;
  await act(async () => { del!.click(); }); await settle(); await settle();
  expect(fixture.calls.filter((call) => call.method === "DELETE")).toEqual([{ path: `/api/artifacts/${ID}`, method: "DELETE" }]);
  expect(fixture.calls.filter((call) => call.path === "/api/artifacts" && call.method === "GET").length).toBeGreaterThan(listsBefore);
  expect(document.querySelector(`[data-artifact-id="${ID}"]`)).toBeNull();
});
