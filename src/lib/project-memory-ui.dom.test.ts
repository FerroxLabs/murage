// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The project page's Forget when a bot's notebook could not be cleaned: the server answers 503 MEMORY_NOTEBOOK_NOT_CLEANED after the memory
// itself is gone (server/memory/settings.ts forgetInNotebooks), so the page may not show the code. Every other answer keeps its own words.
import { act, createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", () => ({ api }));

import { installDOMHarness, mount, settle } from "@/testing/dom-harness";
import { useProjectMemories, type ProjectMemories } from "./project-memory-ui";
import en from "@/locales/en.json";

let clean: () => void;
beforeEach(() => { clean = installDOMHarness(); api.mockReset(); });
afterEach(() => clean());

const record = { id: "r-1", version: 1, scopeId: "sc-1", kind: "fact", text: "The team meets on Tuesday", state: "active" };

async function forgetAnswering(code: string, gone = false) {
  let pressed = false;
  api.mockImplementation(async (path: string, init?: { body?: string }) => {
    if (path === "/api/memory/status") return { scopes: [{ id: "sc-1", kind: "room", ownerKey: "g-1" }] };
    if (JSON.parse(init?.body ?? "{}").action === "list") return { records: pressed && gone ? [] : [record] };
    pressed = true;
    throw Object.assign(new Error(code), { status: 503, body: { error: code } });
  });
  let memory!: ProjectMemories;
  function Page() { memory = useProjectMemories("g-1"); return createElement("p", { role: "alert" }, memory.error); }
  const view = mount(createElement(Page));
  await settle(); await settle();
  await act(async () => { await memory.forget(memory.records![0]!); });
  await settle();
  return { text: view.container.textContent, listed: memory.records!.length };
}

it("says that the memory is forgotten and a notebook is left, not the server's code", async () => {
  expect(await forgetAnswering("MEMORY_NOTEBOOK_NOT_CLEANED", true)).toEqual({ text: en["memoryReview.error.notebookNotCleaned"], listed: 0 });
});

it("keeps the words of any other answer", async () => {
  expect(await forgetAnswering("The evidence for this memory is no longer available.")).toEqual({ text: "The evidence for this memory is no longer available.", listed: 1 });
});
